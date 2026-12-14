import { createHash, randomUUID } from 'node:crypto';
import {
  ConflictException,
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PaymentAttemptStatus,
  PaymentProvider,
  PaymentReconciliationIncidentStatus,
  PaymentReconciliationIncidentType,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { UNRESOLVED_PAYMENT_ATTEMPT_STATUSES } from '../../common/consts/payment-attempt-statuses';
import {
  PRISMA_SERVICE_TOKEN,
  type ExtendedPrismaClient,
} from '../../common/prisma/prisma.service';
import { assertActiveEmployee } from '../../common/prisma/employee.util';
import { runSerializableTransaction } from '../../common/prisma/transaction.util';
import type {
  ExtendedPrismaTransactionClient,
  PaymentCallbackQuery,
} from '../../common/types';
import { PaginationUtilService } from '../../common/utils/pagination-util/pagination-util.service';
import { CashierShiftLedgerService } from '../cashier-shifts/cashier-shift-ledger.service';
import { OutboxService } from '../durable/outbox.service';
import { InvoicesService } from '../invoices/invoices.service';
import { assertPosOrderMutationAllowed } from '../orders/online-order-policy';
import { CreatePaymentAttemptDto, GetPaymentAttemptsDto } from './dto';
import { VnpayService } from './vnpay.service';
import { MomoService } from './momo.service';
import { PaymentProviderFactory } from './payment-provider.factory';
import { PayosService, PAYOS_PAYMENT_NOTIFIED } from './payos.service';

const VNPAY_RESPONSE = {
  SUCCESS: { RspCode: '00', Message: 'Confirm Success' },
  NOT_FOUND: { RspCode: '01', Message: 'Order not found' },
  ALREADY_CONFIRMED: { RspCode: '02', Message: 'Order already confirmed' },
  INVALID_AMOUNT: { RspCode: '04', Message: 'Invalid amount' },
  INVALID_SIGNATURE: { RspCode: '97', Message: 'Invalid signature' },
  UNKNOWN_ERROR: { RspCode: '99', Message: 'Unknown error' },
} as const;

const PAYMENT_ATTEMPT_INCLUDE = {
  invoice: {
    select: {
      id: true,
      invoiceNumber: true,
      totalAmount: true,
      paymentStatus: true,
    },
  },
  createdBy: { select: { id: true, fullName: true } },
  shift: { select: { id: true, status: true, openedAt: true } },
} as const satisfies Prisma.PaymentAttemptInclude;

type PaymentAttemptView = Prisma.PaymentAttemptGetPayload<{
  include: typeof PAYMENT_ATTEMPT_INCLUDE;
}>;

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @Inject(PRISMA_SERVICE_TOKEN)
    private readonly prisma: ExtendedPrismaClient,
    private readonly config: ConfigService,
    private readonly paginationUtil: PaginationUtilService,
    private readonly cashierShiftLedger: CashierShiftLedgerService,
    private readonly invoicesService: InvoicesService,
    private readonly outbox: OutboxService,
    private readonly vnpay: VnpayService,
    private readonly providers: PaymentProviderFactory,
    private readonly momo: MomoService,
    private readonly payos: PayosService,
  ) {}

  listProviders() {
    return this.providers.listProviders();
  }

  async createAttempt(
    invoiceId: string,
    employeeId: string,
    ipAddress: string,
    dto: CreatePaymentAttemptDto,
  ) {
    const provider = dto.provider ?? PaymentProvider.VNPAY;
    this.providers.get(provider).assertConfigured();
    if (provider !== PaymentProvider.VNPAY && dto.bankCode) {
      throw new BadRequestException('Only VNPay supports bankCode.');
    }
    const requestHash = this.createRequestHash(invoiceId, dto);
    const existing = await this.prisma.paymentAttempt.findUnique({
      where: {
        createdById_idempotencyKey: {
          createdById: employeeId,
          idempotencyKey: dto.idempotencyKey,
        },
      },
      include: PAYMENT_ATTEMPT_INCLUDE,
    });
    if (existing) {
      return this.resolveExistingAttempt(
        existing,
        invoiceId,
        employeeId,
        requestHash,
        ipAddress,
        dto,
      );
    }

    try {
      const attempt = await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          await assertActiveEmployee(tx, employeeId);
          const replay = await tx.paymentAttempt.findUnique({
            where: {
              createdById_idempotencyKey: {
                createdById: employeeId,
                idempotencyKey: dto.idempotencyKey,
              },
            },
            include: PAYMENT_ATTEMPT_INCLUDE,
          });
          if (replay) {
            this.assertIdempotentReplay(
              replay,
              invoiceId,
              employeeId,
              requestHash,
            );
            return replay;
          }

          const invoice = await tx.invoice.findUnique({
            where: { id: invoiceId },
            select: {
              id: true,
              invoiceNumber: true,
              totalAmount: true,
              paymentStatus: true,
              orderSession: {
                select: { onlineOrderRequest: { select: { id: true } } },
              },
            },
          });
          if (!invoice) {
            throw new NotFoundException(
              `Invoice with ID ${invoiceId} not found.`,
            );
          }
          assertPosOrderMutationAllowed(
            invoice.orderSession?.onlineOrderRequest,
          );
          if (invoice.paymentStatus !== PaymentStatus.UNPAID) {
            throw new ConflictException(
              'Only unpaid invoices can create payment attempts.',
            );
          }
          if (provider === PaymentProvider.MOMO) {
            this.momo.assertAmount(invoice.totalAmount);
          }
          if (provider === PaymentProvider.PAYOS)
            this.payos.assertAmount(invoice.totalAmount);

          const unresolved = await tx.paymentAttempt.findFirst({
            where: {
              invoiceId,
              status: {
                in: UNRESOLVED_PAYMENT_ATTEMPT_STATUSES,
              },
            },
            select: { id: true },
          });
          if (unresolved) {
            throw new ConflictException(
              'This invoice already has an unresolved payment attempt.',
            );
          }

          const shift = await this.cashierShiftLedger.requireOpenShift(
            tx,
            employeeId,
          );
          await this.invoicesService.reserveInvoiceStock(tx, invoiceId);
          const now = new Date();
          const ttlMinutes = this.config.get<number>(
            `${provider}_ATTEMPT_TTL_MINUTES`,
            15,
          );
          const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);
          const merchantReference =
            provider === PaymentProvider.PAYOS
              ? String(
                  (
                    await tx.$queryRaw<Array<{ code: bigint }>>(
                      Prisma.sql`SELECT nextval('payos_order_code_seq') AS code`,
                    )
                  )[0].code,
                )
              : this.createMerchantReference();
          const created = await tx.paymentAttempt.create({
            data: {
              provider,
              amount: invoice.totalAmount,
              merchantReference,
              idempotencyKey: dto.idempotencyKey,
              requestHash,
              closeSessionAfterPayment: dto.closeSessionAfterPayment,
              providerCreatedAt: now,
              expiresAt,
              nextReconcileAt: expiresAt,
              invoiceId,
              createdById: employeeId,
              shiftId: shift.id,
            },
            include: PAYMENT_ATTEMPT_INCLUDE,
          });
          await this.log(tx, employeeId, 'PAYMENT_ATTEMPT_CREATED', {
            paymentAttemptId: created.id,
            invoiceId,
            provider: created.provider,
            merchantReference: created.merchantReference,
            amount: created.amount.toString(),
            expiresAt: created.expiresAt.toISOString(),
          });
          return created;
        },
      );
      return this.presentAttempt(attempt, ipAddress, dto);
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        const replay = await this.prisma.paymentAttempt.findUnique({
          where: {
            createdById_idempotencyKey: {
              createdById: employeeId,
              idempotencyKey: dto.idempotencyKey,
            },
          },
          include: PAYMENT_ATTEMPT_INCLUDE,
        });
        if (replay) {
          return this.resolveExistingAttempt(
            replay,
            invoiceId,
            employeeId,
            requestHash,
            ipAddress,
            dto,
          );
        }
      }
      throw error;
    }
  }

  async findAttempts(invoiceId: string, query: GetPaymentAttemptsDto) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: { id: true },
    });
    if (!invoice) {
      throw new NotFoundException(`Invoice with ID ${invoiceId} not found.`);
    }
    const where: Prisma.PaymentAttemptWhereInput = {
      invoiceId,
      ...(query.provider ? { provider: query.provider } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    const totalItems = await this.prisma.paymentAttempt.count({ where });
    const paging = this.paginationUtil.paging({ ...query, totalItems });
    const attempts = await this.prisma.paymentAttempt.findMany({
      where,
      skip: paging.skip,
      take: paging.itemPerPage,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: PAYMENT_ATTEMPT_INCLUDE,
    });
    return paging.format(
      attempts.map((attempt) => ({
        ...attempt,
        paymentUrl: null,
        paymentQrPayload: null,
        providerPaymentLinkId: null,
      })),
    );
  }

  async findAttempt(id: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { id },
      include: PAYMENT_ATTEMPT_INCLUDE,
    });
    if (!attempt) {
      throw new NotFoundException(`Payment attempt with ID ${id} not found.`);
    }
    return {
      ...attempt,
      paymentUrl: null,
      paymentQrPayload: null,
      providerPaymentLinkId: null,
    };
  }

  async recoverPaymentLink(id: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { id },
      include: PAYMENT_ATTEMPT_INCLUDE,
    });
    if (!attempt) throw new NotFoundException('Payment attempt not found.');
    if (
      attempt.status !== PaymentAttemptStatus.PENDING ||
      attempt.expiresAt <= new Date() ||
      attempt.invoice.paymentStatus !== PaymentStatus.UNPAID ||
      !attempt.paymentUrl
    ) {
      throw new ConflictException({
        code: 'PAYMENT_LINK_UNAVAILABLE',
        message:
          'Payment link is unavailable. Check or reconcile the existing attempt; do not create another payment.',
      });
    }
    return attempt;
  }

  async handleVnpayIpn(query: PaymentCallbackQuery) {
    const verification = this.vnpay.verifyCallback(query);
    if (!verification.isValid) return VNPAY_RESPONSE.INVALID_SIGNATURE;

    const merchantReference = verification.params.vnp_TxnRef;
    const rawAmount = verification.params.vnp_Amount;
    if (!merchantReference || !/^\d+$/.test(rawAmount ?? '')) {
      return VNPAY_RESPONSE.UNKNOWN_ERROR;
    }
    const amount = new Prisma.Decimal(rawAmount).div(100);

    try {
      const result = await runSerializableTransaction(
        this.prisma,
        async (tx) => {
          const attempt = await tx.paymentAttempt.findUnique({
            where: { merchantReference },
            include: { invoice: { select: { paymentStatus: true } } },
          });
          const event = await tx.paymentWebhookEvent.create({
            data: {
              provider: PaymentProvider.VNPAY,
              payloadHash: verification.payloadHash,
              merchantReference,
              providerTransactionNo:
                verification.params.vnp_TransactionNo || null,
              responseCode: verification.params.vnp_ResponseCode || null,
              transactionStatus:
                verification.params.vnp_TransactionStatus || null,
              payload: verification.params,
              paymentAttemptId: attempt?.id,
            },
          });
          if (!attempt || attempt.provider !== PaymentProvider.VNPAY) {
            await this.completeWebhook(tx, event.id, '01');
            return { response: VNPAY_RESPONSE.NOT_FOUND, invoice: null };
          }
          const succeeded =
            verification.params.vnp_ResponseCode === '00' &&
            verification.params.vnp_TransactionStatus === '00';
          const rawProviderTransactionNo =
            verification.params.vnp_TransactionNo;
          const providerTransactionNo =
            rawProviderTransactionNo && rawProviderTransactionNo !== '0'
              ? rawProviderTransactionNo
              : null;
          if (!attempt.amount.equals(amount)) {
            if (succeeded) {
              await this.markPaymentReview(tx, attempt, {
                type: PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
                title: 'VNPay IPN amount does not match the payment attempt',
                providerTransactionNo,
                details: {
                  expectedAmount: attempt.amount.toFixed(2),
                  providerAmount: amount.toFixed(2),
                },
              });
            }
            await this.completeWebhook(tx, event.id, '04');
            return { response: VNPAY_RESPONSE.INVALID_AMOUNT, invoice: null };
          }
          if (attempt.status === PaymentAttemptStatus.SUCCEEDED) {
            if (
              succeeded &&
              providerTransactionNo !== attempt.providerTransactionNo
            ) {
              await this.markPaymentReview(tx, attempt, {
                type: PaymentReconciliationIncidentType.PAYMENT_STATE_CONFLICT,
                title: 'VNPay notification conflicts with confirmed payment',
                providerTransactionNo,
                details: {
                  confirmedTransactionNo: attempt.providerTransactionNo,
                },
              });
            }
            await this.completeWebhook(tx, event.id, '02');
            return {
              response: VNPAY_RESPONSE.ALREADY_CONFIRMED,
              invoice: null,
            };
          }
          if (attempt.status === PaymentAttemptStatus.REQUIRES_REVIEW) {
            await this.completeWebhook(tx, event.id, '02_REQUIRES_REVIEW');
            return {
              response: VNPAY_RESPONSE.ALREADY_CONFIRMED,
              invoice: null,
            };
          }
          if (attempt.invoice.paymentStatus !== PaymentStatus.UNPAID) {
            if (succeeded) {
              await this.markPaymentReview(tx, attempt, {
                type: PaymentReconciliationIncidentType.PAYMENT_STATE_CONFLICT,
                title: 'VNPay payment succeeded after invoice state changed',
                providerTransactionNo,
                details: {
                  invoiceStatus: attempt.invoice.paymentStatus,
                  responseCode: verification.params.vnp_ResponseCode ?? null,
                  transactionStatus:
                    verification.params.vnp_TransactionStatus ?? null,
                },
              });
            }
            await this.completeWebhook(
              tx,
              event.id,
              succeeded ? '02_PAYMENT_STATE_CONFLICT' : '02',
            );
            return {
              response: VNPAY_RESPONSE.ALREADY_CONFIRMED,
              invoice: null,
            };
          }

          if (succeeded && !providerTransactionNo) {
            await this.markPaymentReview(tx, attempt, {
              type: PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
              title: 'VNPay confirmed payment without a transaction number',
              providerTransactionNo: null,
              details: {
                responseCode: verification.params.vnp_ResponseCode ?? null,
                transactionStatus:
                  verification.params.vnp_TransactionStatus ?? null,
              },
            });
            await this.completeWebhook(tx, event.id, '99');
            return { response: VNPAY_RESPONSE.UNKNOWN_ERROR, invoice: null };
          }

          if (!succeeded) {
            if (
              !this.vnpay.isFinalPaymentFailure(
                verification.params.vnp_ResponseCode,
                verification.params.vnp_TransactionStatus,
              )
            ) {
              await this.markPaymentReview(tx, attempt, {
                type: PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
                title: 'VNPay notification has no definitive payment outcome',
                providerTransactionNo,
                details: {
                  responseCode: verification.params.vnp_ResponseCode ?? null,
                  transactionStatus:
                    verification.params.vnp_TransactionStatus ?? null,
                },
              });
              await this.completeWebhook(tx, event.id, 'REQUIRES_REVIEW');
              return { response: VNPAY_RESPONSE.SUCCESS, invoice: null };
            }
            const completedAt = new Date();
            await tx.paymentAttempt.update({
              where: { id: attempt.id },
              data: {
                status: PaymentAttemptStatus.FAILED,
                providerTransactionNo,
                failureCode:
                  verification.params.vnp_ResponseCode || 'UNKNOWN_FAILURE',
                completedAt,
                lastReconciledAt: completedAt,
                nextReconcileAt: null,
                reconciliationLockedAt: null,
              },
            });
            await this.completeWebhook(tx, event.id, '00');
            await this.log(tx, attempt.createdById, 'VNPAY_PAYMENT_FAILED', {
              paymentAttemptId: attempt.id,
              invoiceId: attempt.invoiceId,
              responseCode: verification.params.vnp_ResponseCode ?? null,
              transactionStatus:
                verification.params.vnp_TransactionStatus ?? null,
            });
            return { response: VNPAY_RESPONSE.SUCCESS, invoice: null };
          }

          const invoice = await this.invoicesService.completeOnlinePayment(tx, {
            invoiceId: attempt.invoiceId,
            employeeId: attempt.createdById,
            shiftId: attempt.shiftId,
            closeSessionAfterPayment: attempt.closeSessionAfterPayment,
          });
          const completedAt = new Date();
          await tx.paymentAttempt.update({
            where: { id: attempt.id },
            data: {
              status: PaymentAttemptStatus.SUCCEEDED,
              providerTransactionNo,
              failureCode: null,
              completedAt,
              lastReconciledAt: completedAt,
              nextReconcileAt: null,
              reconciliationLockedAt: null,
            },
          });
          await tx.paymentAttempt.updateMany({
            where: {
              invoiceId: attempt.invoiceId,
              id: { not: attempt.id },
              status: PaymentAttemptStatus.PENDING,
            },
            data: {
              status: PaymentAttemptStatus.FAILED,
              failureCode: 'SUPERSEDED',
              completedAt,
              lastReconciledAt: completedAt,
              nextReconcileAt: null,
              reconciliationLockedAt: null,
            },
          });
          await this.completeWebhook(tx, event.id, '00');
          await this.log(tx, attempt.createdById, 'VNPAY_PAYMENT_SUCCEEDED', {
            paymentAttemptId: attempt.id,
            invoiceId: attempt.invoiceId,
            providerTransactionNo,
            amount: attempt.amount.toString(),
          });
          return { response: VNPAY_RESPONSE.SUCCESS, invoice };
        },
      );
      return result.response;
    } catch (error) {
      if (this.isPayloadReplay(error)) {
        return VNPAY_RESPONSE.ALREADY_CONFIRMED;
      }
      this.logger.error(
        `VNPay IPN processing failed for ${merchantReference}.`,
        error instanceof Error ? error.stack : undefined,
      );
      return VNPAY_RESPONSE.UNKNOWN_ERROR;
    }
  }

  async inspectVnpayReturn(query: PaymentCallbackQuery) {
    const verification = this.vnpay.verifyCallback(query);
    const merchantReference = verification.isValid
      ? verification.params.vnp_TxnRef
      : undefined;
    const attempt = merchantReference
      ? await this.prisma.paymentAttempt.findUnique({
          where: { merchantReference },
          select: {
            id: true,
            provider: true,
            invoiceId: true,
            status: true,
            amount: true,
            completedAt: true,
          },
        })
      : null;
    return {
      signatureValid: verification.isValid,
      responseCode: verification.params.vnp_ResponseCode ?? null,
      transactionStatus: verification.params.vnp_TransactionStatus ?? null,
      attempt: attempt?.provider === PaymentProvider.VNPAY ? attempt : null,
    };
  }

  async handlePayosWebhook(raw: unknown) {
    const { data, payloadHash } = await this.payos.verifyCallback(raw);
    try {
      await runSerializableTransaction(this.prisma, async (tx) => {
        const attempt = await tx.paymentAttempt.findUnique({
          where: { merchantReference: String(data.orderCode) },
        });
        // payOS sends a signed probe while registering the webhook; it is not a local payment.
        if (!attempt || attempt.provider !== PaymentProvider.PAYOS) return;
        const event = await tx.paymentWebhookEvent.create({
          data: {
            provider: PaymentProvider.PAYOS,
            payloadHash,
            merchantReference: String(data.orderCode),
            providerTransactionNo: data.reference,
            responseCode: data.code,
            payload: data,
            paymentAttemptId: attempt.id,
          },
        });
        if (data.code !== '00') {
          await this.completeWebhook(tx, event.id, 'IGNORED');
          return;
        }
        if (
          data.currency !== 'VND' ||
          (attempt.providerPaymentLinkId &&
            attempt.providerPaymentLinkId !== data.paymentLinkId)
        ) {
          await this.markPaymentReview(tx, attempt, {
            type: PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
            title: 'payOS notification does not match the payment attempt',
            providerTransactionNo: null,
            details: {
              currency: data.currency,
              paymentLinkId: data.paymentLinkId,
            },
          });
          await this.completeWebhook(tx, event.id, 'MISMATCH');
          return;
        }
        await tx.paymentAttempt.updateMany({
          where: {
            id: attempt.id,
            status: {
              in: [PaymentAttemptStatus.PENDING, PaymentAttemptStatus.EXPIRED],
            },
          },
          data: { nextReconcileAt: new Date() },
        });
        await this.outbox.enqueue(tx, {
          topic: 'payment',
          eventName: PAYOS_PAYMENT_NOTIFIED,
          aggregateType: 'PaymentAttempt',
          aggregateId: attempt.id,
          payload: {
            paymentAttemptId: attempt.id,
            paymentLinkId: data.paymentLinkId,
          },
        });
        await this.completeWebhook(tx, event.id, 'RECONCILIATION_QUEUED');
      });
    } catch (error) {
      if (this.isPayloadReplay(error)) return;
      throw error;
    }
  }

  async inspectPayosReturn(query: PaymentCallbackQuery) {
    const paymentAttemptId = this.payos.verifyReturnState(query.state);
    const attempt = paymentAttemptId
      ? await this.prisma.paymentAttempt.findUnique({
          where: { id: paymentAttemptId },
          select: { id: true, provider: true, invoiceId: true, status: true },
        })
      : null;
    return {
      signatureValid: Boolean(paymentAttemptId),
      attempt: attempt?.provider === PaymentProvider.PAYOS ? attempt : null,
    };
  }

  async handleMomoIpn(raw: unknown) {
    const verified = this.momo.verifyCallback(raw);
    if (!verified) throw new BadRequestException('Invalid MoMo notification.');
    const { data, payloadHash } = verified;
    try {
      await runSerializableTransaction(this.prisma, async (tx) => {
        const attempt = await tx.paymentAttempt.findUnique({
          where: { merchantReference: data.orderId },
          include: {
            invoice: { select: { paymentStatus: true, invoiceNumber: true } },
          },
        });
        const event = await tx.paymentWebhookEvent.create({
          data: {
            provider: PaymentProvider.MOMO,
            payloadHash,
            merchantReference: data.orderId,
            providerTransactionNo:
              data.transId > 0 ? String(data.transId) : null,
            responseCode: String(data.resultCode),
            transactionStatus: String(data.resultCode),
            payload: data,
            paymentAttemptId: attempt?.id,
          },
        });
        if (!attempt || attempt.provider !== PaymentProvider.MOMO) {
          await this.completeWebhook(tx, event.id, 'NOT_FOUND');
          return;
        }
        const succeeded = data.resultCode === 0;
        const amount = new Prisma.Decimal(data.amount);
        const referenceMatches =
          data.extraData === '' &&
          data.orderInfo ===
            `Thanh toan hoa don ${attempt.invoice.invoiceNumber}`.slice(
              0,
              255,
            ) &&
          attempt.amount.equals(amount) &&
          attempt.currency === 'VND';
        if (!referenceMatches || (succeeded && data.transId <= 0)) {
          await this.markPaymentReview(tx, attempt, {
            type: PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
            title: 'MoMo notification does not match the payment attempt',
            providerTransactionNo:
              data.transId > 0 ? String(data.transId) : null,
            details: { resultCode: data.resultCode, amount: data.amount },
          });
          await this.completeWebhook(tx, event.id, 'MISMATCH');
          return;
        }
        if (!succeeded && !this.momo.isFinalPaymentFailure(data.resultCode)) {
          await this.completeWebhook(tx, event.id, 'PENDING');
          return;
        }
        if (attempt.status === PaymentAttemptStatus.SUCCEEDED) {
          if (
            succeeded &&
            attempt.providerTransactionNo !== String(data.transId)
          ) {
            await this.markPaymentReview(tx, attempt, {
              type: PaymentReconciliationIncidentType.PAYMENT_STATE_CONFLICT,
              title: 'MoMo notification conflicts with confirmed payment',
              providerTransactionNo:
                data.transId > 0 ? String(data.transId) : null,
              details: { resultCode: data.resultCode },
            });
          }
          await this.completeWebhook(
            tx,
            event.id,
            succeeded ? 'ALREADY_CONFIRMED' : 'STALE_FAILURE',
          );
          return;
        }
        if (attempt.status === PaymentAttemptStatus.REQUIRES_REVIEW) {
          await this.completeWebhook(tx, event.id, 'REQUIRES_REVIEW');
          return;
        }
        if (attempt.invoice.paymentStatus !== PaymentStatus.UNPAID) {
          if (succeeded) {
            await this.markPaymentReview(tx, attempt, {
              type: PaymentReconciliationIncidentType.PAYMENT_STATE_CONFLICT,
              title: 'MoMo payment succeeded after invoice state changed',
              providerTransactionNo: String(data.transId),
              details: { invoiceStatus: attempt.invoice.paymentStatus },
            });
          }
          await this.completeWebhook(tx, event.id, 'PAYMENT_STATE_CONFLICT');
          return;
        }
        const completedAt = new Date();
        if (!succeeded) {
          await tx.paymentAttempt.update({
            where: { id: attempt.id },
            data: {
              status: PaymentAttemptStatus.FAILED,
              failureCode: `MOMO_${data.resultCode}`,
              completedAt,
              lastReconciledAt: completedAt,
              nextReconcileAt: null,
              reconciliationLockedAt: null,
            },
          });
          await this.completeWebhook(tx, event.id, 'FAILED');
          return;
        }
        await this.invoicesService.completeOnlinePayment(tx, {
          invoiceId: attempt.invoiceId,
          employeeId: attempt.createdById,
          shiftId: attempt.shiftId,
          closeSessionAfterPayment: attempt.closeSessionAfterPayment,
        });
        await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            status: PaymentAttemptStatus.SUCCEEDED,
            providerTransactionNo: String(data.transId),
            failureCode: null,
            completedAt,
            lastReconciledAt: completedAt,
            nextReconcileAt: null,
            reconciliationLockedAt: null,
          },
        });
        await tx.paymentAttempt.updateMany({
          where: {
            invoiceId: attempt.invoiceId,
            id: { not: attempt.id },
            status: PaymentAttemptStatus.PENDING,
          },
          data: {
            status: PaymentAttemptStatus.FAILED,
            failureCode: 'SUPERSEDED',
            completedAt,
            nextReconcileAt: null,
          },
        });
        await this.completeWebhook(tx, event.id, 'SUCCEEDED');
        await this.log(tx, attempt.createdById, 'MOMO_PAYMENT_SUCCEEDED', {
          paymentAttemptId: attempt.id,
          invoiceId: attempt.invoiceId,
          providerTransactionNo: String(data.transId),
        });
      });
    } catch (error) {
      if (this.isPayloadReplay(error)) return;
      this.logger.error(
        `MoMo IPN processing failed for ${data.orderId}.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  async inspectMomoReturn(query: unknown) {
    const verified = this.momo.verifyCallback(query);
    const attempt = verified
      ? await this.prisma.paymentAttempt.findUnique({
          where: { merchantReference: verified.data.orderId },
          select: {
            id: true,
            provider: true,
            invoiceId: true,
            status: true,
            completedAt: true,
          },
        })
      : null;
    return {
      signatureValid: Boolean(verified),
      attempt: attempt?.provider === PaymentProvider.MOMO ? attempt : null,
    };
  }

  private async resolveExistingAttempt(
    attempt: PaymentAttemptView,
    invoiceId: string,
    employeeId: string,
    requestHash: string,
    ipAddress: string,
    dto: CreatePaymentAttemptDto,
  ) {
    this.assertIdempotentReplay(attempt, invoiceId, employeeId, requestHash);
    if (
      attempt.status === PaymentAttemptStatus.PENDING &&
      attempt.expiresAt <= new Date()
    ) {
      const completedAt = new Date();
      const expired = await this.prisma.paymentAttempt.updateMany({
        where: { id: attempt.id, status: PaymentAttemptStatus.PENDING },
        data: {
          status: PaymentAttemptStatus.EXPIRED,
          completedAt,
          nextReconcileAt: completedAt,
        },
      });
      if (expired.count !== 1) {
        const current = await this.findAttempt(attempt.id);
        return this.presentAttempt(current, ipAddress, dto);
      }
      return {
        ...attempt,
        status: PaymentAttemptStatus.EXPIRED,
        completedAt,
        nextReconcileAt: completedAt,
        paymentUrl: null,
        paymentQrPayload: null,
      };
    }
    return this.presentAttempt(attempt, ipAddress, dto);
  }

  private async presentAttempt(
    attempt: PaymentAttemptView,
    ipAddress: string,
    dto: CreatePaymentAttemptDto,
  ) {
    if (
      attempt.status !== PaymentAttemptStatus.PENDING ||
      attempt.expiresAt <= new Date() ||
      attempt.invoice.paymentStatus !== PaymentStatus.UNPAID
    )
      return { ...attempt, paymentUrl: null, paymentQrPayload: null };
    if (attempt.paymentUrl) return attempt;
    const { paymentUrl, paymentQrPayload } =
      await this.providers.createPaymentLink(attempt.provider, {
        paymentAttemptId: attempt.id,
        amount: attempt.amount,
        invoiceNumber: attempt.invoice.invoiceNumber,
        merchantReference: attempt.merchantReference,
        ipAddress,
        expiresAt: attempt.expiresAt,
        providerCreatedAt: attempt.providerCreatedAt,
        locale: dto.locale,
        bankCode: dto.bankCode,
      });
    const linkData = {
      paymentUrl,
      ...(attempt.provider === PaymentProvider.PAYOS
        ? {
            providerPaymentLinkId: this.payos.paymentLinkId(paymentUrl),
            paymentQrPayload,
          }
        : {}),
    };
    const activeWhere = {
      id: attempt.id,
      status: PaymentAttemptStatus.PENDING,
      expiresAt: { gt: new Date() },
      invoice: { paymentStatus: PaymentStatus.UNPAID },
    } satisfies Prisma.PaymentAttemptWhereInput;
    const persisted = await this.prisma.paymentAttempt.updateMany({
      where: { ...activeWhere, paymentUrl: null },
      data: linkData,
    });
    if (persisted.count === 1) return { ...attempt, ...linkData };
    if (linkData.providerPaymentLinkId && paymentQrPayload) {
      // A concurrent recovery can save the checkout URL before the signed QR arrives.
      await this.prisma.paymentAttempt.updateMany({
        where: {
          ...activeWhere,
          expiresAt: { gt: new Date() },
          providerPaymentLinkId: linkData.providerPaymentLinkId,
          paymentQrPayload: null,
        },
        data: { paymentQrPayload },
      });
    }
    const current = await this.prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: attempt.id },
      include: PAYMENT_ATTEMPT_INCLUDE,
    });
    const linkActive =
      current.status === PaymentAttemptStatus.PENDING &&
      current.expiresAt > new Date() &&
      current.invoice.paymentStatus === PaymentStatus.UNPAID;
    return linkActive
      ? current
      : { ...current, paymentUrl: null, paymentQrPayload: null };
  }

  private assertIdempotentReplay(
    attempt: {
      invoiceId: string;
      createdById: string;
      requestHash: string;
    },
    invoiceId: string,
    employeeId: string,
    requestHash: string,
  ) {
    if (
      attempt.invoiceId !== invoiceId ||
      attempt.createdById !== employeeId ||
      attempt.requestHash !== requestHash
    ) {
      throw new ConflictException(
        'Idempotency key was already used for a different payment request.',
      );
    }
  }

  private createRequestHash(invoiceId: string, dto: CreatePaymentAttemptDto) {
    return createHash('sha256')
      .update(
        JSON.stringify({
          invoiceId,
          provider: dto.provider ?? PaymentProvider.VNPAY,
          locale: dto.locale,
          bankCode: dto.bankCode ?? null,
          closeSessionAfterPayment: dto.closeSessionAfterPayment,
        }),
      )
      .digest('hex');
  }

  private createMerchantReference() {
    return `PA${randomUUID().replaceAll('-', '').toUpperCase()}`;
  }

  private completeWebhook(
    tx: ExtendedPrismaTransactionClient,
    id: string,
    processingCode: string,
  ) {
    return tx.paymentWebhookEvent.update({
      where: { id },
      data: { processingCode, processedAt: new Date() },
    });
  }

  private async markPaymentReview(
    tx: ExtendedPrismaTransactionClient,
    attempt: {
      id: string;
      invoiceId: string;
      createdById: string;
      status: PaymentAttemptStatus;
    },
    input: {
      type: PaymentReconciliationIncidentType;
      title: string;
      providerTransactionNo: string | null;
      details: Prisma.InputJsonObject;
    },
  ) {
    await tx.paymentAttempt.update({
      where: { id: attempt.id },
      data: {
        ...(attempt.status === PaymentAttemptStatus.SUCCEEDED
          ? {}
          : {
              status: PaymentAttemptStatus.REQUIRES_REVIEW,
              providerTransactionNo: input.providerTransactionNo,
              failureCode: input.type,
              completedAt: null,
            }),
        nextReconcileAt: null,
        reconciliationLockedAt: null,
      },
    });
    await tx.paymentReconciliationIncident.upsert({
      where: { deduplicationKey: `${input.type}:${attempt.id}` },
      create: {
        type: input.type,
        deduplicationKey: `${input.type}:${attempt.id}`,
        title: input.title,
        details: input.details,
        paymentAttemptId: attempt.id,
      },
      update: {
        status: PaymentReconciliationIncidentStatus.OPEN,
        title: input.title,
        details: input.details,
        detectedAt: new Date(),
        resolvedAt: null,
        resolvedById: null,
        resolutionNote: null,
      },
    });
    await this.outbox.enqueue(tx, {
      topic: 'payment',
      eventName: 'PAYMENT_RECONCILIATION_REQUIRED',
      aggregateType: 'PaymentAttempt',
      aggregateId: attempt.id,
      payload: {
        paymentAttemptId: attempt.id,
        invoiceId: attempt.invoiceId,
        incidentType: input.type,
        occurredAt: new Date().toISOString(),
      },
    });
    await this.log(tx, attempt.createdById, 'PAYMENT_RECONCILIATION_REQUIRED', {
      paymentAttemptId: attempt.id,
      invoiceId: attempt.invoiceId,
      incidentType: input.type,
    });
  }

  private async log(
    tx: ExtendedPrismaTransactionClient,
    employeeId: string,
    actionType: string,
    details: Prisma.InputJsonObject,
  ) {
    await tx.actionLog.create({ data: { employeeId, actionType, details } });
  }

  private isUniqueViolation(error: unknown) {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }

  private isPayloadReplay(error: unknown) {
    if (!this.isUniqueViolation(error)) return false;
    const target = (error as Prisma.PrismaClientKnownRequestError).meta?.target;
    return (
      (Array.isArray(target) && target.includes('payloadHash')) ||
      target === 'PaymentWebhookEvent_payloadHash_key'
    );
  }
}
