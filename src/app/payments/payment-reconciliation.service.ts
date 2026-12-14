import { randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  PaymentAttemptStatus,
  PaymentProvider,
  PaymentProviderRequestStatus,
  PaymentProviderRequestType,
  PaymentReconciliationIncidentStatus,
  PaymentReconciliationIncidentType,
  PaymentRefundStatus,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import {
  PRISMA_SERVICE_TOKEN,
  type ExtendedPrismaClient,
} from '../../common/prisma/prisma.service';
import type {
  ExtendedPrismaTransactionClient,
  PaymentConfirmationSource,
} from '../../common/types';
import { PaginationUtilService } from '../../common/utils/pagination-util/pagination-util.service';
import { OutboxService } from '../durable/outbox.service';
import { InvoicesService } from '../invoices/invoices.service';
import { GetPaymentIncidentsDto, ResolvePaymentIncidentDto } from './dto';
import { VnpayService } from './vnpay.service';
import { VnpayApiException } from './vnpay-api.exception';
import { MomoService } from './momo.service';
import { PayosService, PAYOS_PAYMENT_NOTIFIED } from './payos.service';
import { DomainEventBusService } from '../durable/domain-event-bus.service';
import { runSerializableTransaction } from '../../common/prisma/transaction.util';
import { z } from 'zod';

const BATCH_SIZE = 25;
const RECONCILE_CONCURRENCY = 3;
const MAX_QUERY_ATTEMPTS = 5;
const LOCK_TIMEOUT_MS = 10 * 60 * 1_000;
const RETRY_BASE_MS = 60 * 1_000;

const ATTEMPT_INCLUDE = {
  invoice: {
    select: {
      id: true,
      invoiceNumber: true,
      paymentStatus: true,
      totalAmount: true,
    },
  },
} as const satisfies Prisma.PaymentAttemptInclude;

type AttemptView = Prisma.PaymentAttemptGetPayload<{
  include: typeof ATTEMPT_INCLUDE;
}>;

@Injectable()
export class PaymentReconciliationService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PaymentReconciliationService.name);
  private unsubscribe?: () => void;

  constructor(
    @Inject(PRISMA_SERVICE_TOKEN)
    private readonly prisma: ExtendedPrismaClient,
    private readonly paginationUtil: PaginationUtilService,
    private readonly invoicesService: InvoicesService,
    private readonly outbox: OutboxService,
    private readonly vnpay: VnpayService,
    private readonly momo: MomoService,
    private readonly payos: PayosService,
    private readonly eventBus: DomainEventBusService,
  ) {}

  onModuleInit() {
    this.unsubscribe = this.eventBus.on(
      PAYOS_PAYMENT_NOTIFIED,
      async (payload) => {
        const { paymentAttemptId, paymentLinkId } = z
          .object({
            paymentAttemptId: z.uuid(),
            paymentLinkId: z.string().regex(/^[a-f0-9]{32}$/),
          })
          .parse(payload);
        const attempt = await this.prisma.paymentAttempt.findUnique({
          where: { id: paymentAttemptId },
          select: { provider: true, status: true },
        });
        if (
          !attempt ||
          attempt.provider !== PaymentProvider.PAYOS ||
          attempt.status === PaymentAttemptStatus.REQUIRES_REVIEW
        )
          return;
        if (!(await this.claimAttempt(paymentAttemptId)))
          throw new ConflictException(
            'Payment reconciliation is already in progress.',
          );
        await this.queryProvider(paymentAttemptId, undefined, paymentLinkId);
      },
    );
  }

  onModuleDestroy() {
    this.unsubscribe?.();
  }

  async reconcileAttempt(id: string, employeeId: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { id },
      select: { id: true, provider: true },
    });
    if (!attempt) {
      throw new NotFoundException(`Payment attempt with ID ${id} not found.`);
    }
    if (attempt.provider === PaymentProvider.PAYOS) {
      this.payos.assertConfigured();
    } else if (attempt.provider === PaymentProvider.MOMO) {
      this.momo.assertConfigured();
    } else {
      this.vnpay.assertApiConfigured();
    }
    if (!(await this.claimAttempt(id))) {
      throw new ConflictException(
        'This payment attempt is already being reconciled.',
      );
    }
    const reconciled = await this.queryProvider(id, employeeId);
    return reconciled && { ...reconciled, paymentQrPayload: null };
  }

  async reconcileDue() {
    await this.recoverAbandonedRefunds();
    const due = await this.prisma.paymentAttempt.findMany({
      where: {
        status: {
          in: [PaymentAttemptStatus.PENDING, PaymentAttemptStatus.EXPIRED],
        },
        nextReconcileAt: { lte: new Date() },
        OR: [
          { reconciliationLockedAt: null },
          {
            reconciliationLockedAt: {
              lt: new Date(Date.now() - LOCK_TIMEOUT_MS),
            },
          },
        ],
      },
      orderBy: [{ nextReconcileAt: 'asc' }, { id: 'asc' }],
      take: BATCH_SIZE,
      select: { id: true, provider: true },
    });
    let claimed = 0;
    let processed = 0;
    let failed = 0;
    for (let offset = 0; offset < due.length; offset += RECONCILE_CONCURRENCY) {
      const outcomes = await Promise.all(
        due
          .slice(offset, offset + RECONCILE_CONCURRENCY)
          .map(async ({ id, provider }) => {
            let isClaimed = false;
            const startedAt = performance.now();
            try {
              isClaimed = await this.claimAttempt(id, true);
              if (!isClaimed) return 'SKIPPED';
              await this.queryProvider(id);
              return 'PROCESSED';
            } catch (error) {
              // Typed provider failures are recorded once where their request context is available.
              if (!isClaimed || !(error instanceof VnpayApiException)) {
                this.logger.error(
                  {
                    event: 'payment.reconciliation.failed',
                    provider,
                    paymentAttemptId: id,
                    failureCode: 'PAYMENT_RECONCILIATION_FAILED',
                    durationMs: Math.round(performance.now() - startedAt),
                  },
                  error instanceof Error ? error.stack : undefined,
                );
              }
              return isClaimed ? 'FAILED' : 'CLAIM_FAILED';
            }
          }),
      );
      claimed += outcomes.filter(
        (outcome) => outcome === 'PROCESSED' || outcome === 'FAILED',
      ).length;
      processed += outcomes.filter((outcome) => outcome === 'PROCESSED').length;
      failed += outcomes.filter(
        (outcome) => outcome === 'FAILED' || outcome === 'CLAIM_FAILED',
      ).length;
    }
    return { claimed, processed, failed };
  }

  async findIncidents(query: GetPaymentIncidentsDto) {
    const keyword = query.keyword?.trim();
    const matchingTypes = keyword
      ? Object.values(PaymentReconciliationIncidentType).filter((type) =>
          type.includes(keyword.toUpperCase()),
        )
      : [];
    const where: Prisma.PaymentReconciliationIncidentWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(keyword
        ? {
            OR: [
              { title: { contains: keyword, mode: 'insensitive' } },
              {
                paymentAttempt: {
                  merchantReference: { contains: keyword, mode: 'insensitive' },
                },
              },
              {
                paymentAttempt: {
                  invoice: {
                    invoiceNumber: { contains: keyword, mode: 'insensitive' },
                  },
                },
              },
              ...(matchingTypes.length
                ? [{ type: { in: matchingTypes } }]
                : []),
              ...(z.uuid().safeParse(keyword).success
                ? [
                    { id: keyword },
                    { paymentAttemptId: keyword },
                    { paymentRefundId: keyword },
                    { paymentAttempt: { invoiceId: keyword } },
                  ]
                : []),
            ],
          }
        : {}),
    };
    const totalItems = await this.prisma.paymentReconciliationIncident.count({
      where,
    });
    const paging = this.paginationUtil.paging({ ...query, totalItems });
    const incidents = await this.prisma.paymentReconciliationIncident.findMany({
      where,
      skip: paging.skip,
      take: paging.itemPerPage,
      orderBy: [{ detectedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        type: true,
        status: true,
        title: true,
        detectedAt: true,
        paymentAttemptId: true,
        paymentRefundId: true,
        resolutionNote: true,
        resolvedAt: true,
        details: true,
        paymentAttempt: {
          select: {
            id: true,
            provider: true,
            merchantReference: true,
            status: true,
            amount: true,
            invoiceId: true,
            lastReconciledAt: true,
            nextReconcileAt: true,
            reconciliationAttempts: true,
            invoice: { select: { invoiceNumber: true, paymentStatus: true } },
          },
        },
        paymentRefund: {
          select: {
            id: true,
            status: true,
            amount: true,
            updatedAt: true,
            requestedById: true,
            providerRequestId: true,
            providerTransactionNo: true,
          },
        },
        resolvedBy: { select: { id: true, fullName: true } },
      },
    });
    return paging.format(
      incidents.map(({ details, ...incident }) => ({
        ...incident,
        diagnostics: this.incidentDiagnostics(details),
      })),
    );
  }

  private incidentDiagnostics(value: unknown) {
    const object = (input: unknown): Record<string, unknown> =>
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    const details = object(value);
    const diagnostics = object(details.diagnostics);
    const response = object(details.response);
    const code = (input: unknown) =>
      (typeof input === 'string' ||
        (typeof input === 'number' && Number.isSafeInteger(input))) &&
      /^[A-Z0-9_]{1,64}$/.test(String(input))
        ? String(input)
        : null;
    const rawAmount =
      response.vnp_Amount ?? response.amount ?? details.amountPaid;
    const amount =
      typeof rawAmount === 'string'
        ? rawAmount
        : typeof rawAmount === 'number' && Number.isSafeInteger(rawAmount)
          ? String(rawAmount)
          : '';
    return {
      reasonCode: code(details.mismatch),
      failureCode: code(details.failureCode ?? diagnostics.failureCode),
      responseCode: code(
        details.responseCode ??
          response.vnp_ResponseCode ??
          diagnostics.providerResponseCode,
      ),
      transactionStatus: code(
        details.transactionStatus ?? response.vnp_TransactionStatus,
      ),
      verification: ['missing', 'invalid', 'verified'].includes(
        String(diagnostics.verification),
      )
        ? String(diagnostics.verification)
        : null,
      providerAmount: (response.vnp_Amount !== undefined
        ? /^\d{1,18}$/
        : /^\d{1,16}(?:\.\d{1,2})?$/
      ).test(amount)
        ? new Prisma.Decimal(amount)
            .div(response.vnp_Amount !== undefined ? 100 : 1)
            .toFixed(2)
        : null,
    };
  }

  async resolveIncident(
    id: string,
    employeeId: string,
    dto: ResolvePaymentIncidentDto,
  ) {
    return runSerializableTransaction(this.prisma, async (tx) => {
      const incident = await tx.paymentReconciliationIncident.findUnique({
        where: { id },
      });
      if (!incident) {
        throw new NotFoundException(
          `Payment reconciliation incident with ID ${id} not found.`,
        );
      }
      if (incident.status !== PaymentReconciliationIncidentStatus.OPEN) {
        throw new ConflictException('This incident is already closed.');
      }
      if (dto.action === 'RESOLVE') {
        const attempt = await tx.paymentAttempt.findUnique({
          where: { id: incident.paymentAttemptId },
          select: { status: true },
        });
        const refund = incident.paymentRefundId
          ? await tx.paymentRefund.findUnique({
              where: { id: incident.paymentRefundId },
              select: { status: true },
            })
          : null;
        if (
          attempt?.status === PaymentAttemptStatus.REQUIRES_REVIEW ||
          refund?.status === PaymentRefundStatus.REQUIRES_REVIEW
        ) {
          throw new ConflictException(
            'Reconcile the linked payment state before resolving this incident, or explicitly ignore it.',
          );
        }
      }
      const status =
        dto.action === 'RESOLVE'
          ? PaymentReconciliationIncidentStatus.RESOLVED
          : PaymentReconciliationIncidentStatus.IGNORED;
      const updated = await tx.paymentReconciliationIncident.update({
        where: { id, status: PaymentReconciliationIncidentStatus.OPEN },
        data: {
          status,
          resolutionNote: dto.resolutionNote,
          resolvedAt: new Date(),
          resolvedById: employeeId,
        },
      });
      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'PAYMENT_RECONCILIATION_INCIDENT_CLOSED',
          details: {
            incidentId: id,
            incidentType: incident.type,
            status,
            resolutionNote: dto.resolutionNote,
          },
        },
      });
      return updated;
    });
  }

  private async queryProvider(
    id: string,
    employeeId?: string,
    expectedPaymentLinkId?: string,
  ) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { id },
      include: ATTEMPT_INCLUDE,
    });
    if (!attempt) {
      throw new NotFoundException(`Payment attempt with ID ${id} not found.`);
    }
    const requestId = randomUUID().replaceAll('-', '');
    const input = {
      requestId,
      merchantReference: attempt.merchantReference,
      providerCreatedAt: attempt.providerCreatedAt,
      orderInfo: `Query invoice ${attempt.invoice.invoiceNumber}`,
    };
    const providerRequest = await this.prisma.paymentProviderRequest.create({
      data: {
        requestId,
        type: PaymentProviderRequestType.QUERY,
        requestPayload: this.toJson(input),
        paymentAttemptId: attempt.id,
      },
    });

    if (attempt.provider === PaymentProvider.MOMO) {
      return this.queryMomo(attempt, providerRequest.id, requestId, employeeId);
    }
    if (attempt.provider === PaymentProvider.PAYOS)
      return this.queryPayos(
        attempt,
        providerRequest.id,
        employeeId,
        expectedPaymentLinkId,
      );

    let result: Awaited<ReturnType<VnpayService['queryTransaction']>>;
    const startedAt = performance.now();
    try {
      result = await this.vnpay.queryTransaction(input);
    } catch (error) {
      const updated = await this.recordQueryFailure(
        attempt,
        providerRequest.id,
        error,
      );
      if (error instanceof VnpayApiException) {
        const log = {
          event: 'payment.reconciliation.provider_failed',
          provider: attempt.provider,
          paymentAttemptId: attempt.id,
          providerRequestId: requestId,
          failureCode: error.failureCode,
          ...error.diagnostics,
          durationMs: Math.round(performance.now() - startedAt),
          reconciliationAttempts: updated?.reconciliationAttempts,
          status: updated?.status,
          nextReconcileAt: updated?.nextReconcileAt?.toISOString() ?? null,
        };
        if (
          error.isTransient &&
          updated?.status !== PaymentAttemptStatus.REQUIRES_REVIEW
        )
          this.logger.warn(log);
        else this.logger.error(log);
        throw error;
      }
      throw new BadGatewayException('VNPay reconciliation request failed.');
    }
    try {
      await this.prisma.paymentProviderRequest.update({
        where: { id: providerRequest.id },
        data: {
          status: PaymentProviderRequestStatus.SUCCEEDED,
          requestPayload: result.request,
          responsePayload: result.response,
          responseCode: result.response.vnp_ResponseCode ?? null,
          transactionStatus: result.response.vnp_TransactionStatus ?? null,
          completedAt: new Date(),
        },
      });
      return await this.applyQueryResponse(attempt, result, employeeId);
    } catch (error) {
      await this.releaseAttempt(attempt.id);
      throw error;
    }
  }

  private async queryPayos(
    attempt: AttemptView,
    providerRequestId: string,
    employeeId?: string,
    expectedPaymentLinkId?: string,
  ) {
    let response: Awaited<ReturnType<PayosService['queryTransaction']>>;
    try {
      response = await this.payos.queryTransaction(attempt.merchantReference);
    } catch (error) {
      await this.recordQueryFailure(attempt, providerRequestId, error);
      throw new BadGatewayException('payOS reconciliation request failed.');
    }
    try {
      await this.prisma.paymentProviderRequest.update({
        where: { id: providerRequestId },
        data: {
          status: PaymentProviderRequestStatus.SUCCEEDED,
          responsePayload: this.toJson(response),
          transactionStatus: response.status,
          responseCode: '00',
          completedAt: new Date(),
        },
      });
      return await runSerializableTransaction(this.prisma, async (tx) => {
        const current = await tx.paymentAttempt.findUnique({
          where: { id: attempt.id },
          include: ATTEMPT_INCLUDE,
        });
        if (!current) throw new NotFoundException('Payment attempt not found.');
        const transactionTotal = response.transactions.reduce(
          (sum, transaction) => sum.plus(transaction.amount),
          new Prisma.Decimal(0),
        );
        if (
          current.currency !== 'VND' ||
          String(response.orderCode) !== current.merchantReference ||
          !current.amount.equals(response.amount) ||
          !current.amount.equals(current.invoice.totalAmount) ||
          response.amountPaid > response.amount ||
          response.amountRemaining !== response.amount - response.amountPaid ||
          !transactionTotal.equals(response.amountPaid) ||
          new Set(
            response.transactions.map((transaction) => transaction.reference),
          ).size !== response.transactions.length ||
          (current.providerPaymentLinkId &&
            current.providerPaymentLinkId !== response.id) ||
          (expectedPaymentLinkId && expectedPaymentLinkId !== response.id)
        ) {
          return this.markForReview(
            tx,
            current,
            PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
            'payOS link or paid amount does not match the local attempt',
            this.toJson(response),
          );
        }
        if (response.status === 'PAID') {
          if (!current.amount.equals(response.amountPaid))
            return this.markForReview(
              tx,
              current,
              PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
              'payOS marked a link paid without the exact invoice amount',
              this.toJson(response),
            );
          // A link is the capture aggregate; individual bank references remain in webhook/query records.
          return this.confirmProviderPayment(
            tx,
            current,
            response.id,
            employeeId,
            expectedPaymentLinkId ? 'WEBHOOK' : undefined,
          );
        }
        if (['CANCELLED', 'EXPIRED', 'FAILED'].includes(response.status)) {
          if (response.amountPaid > 0)
            return this.markForReview(
              tx,
              current,
              PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
              'payOS link ended after receiving a partial payment',
              this.toJson(response),
            );
          return this.confirmProviderFailure(tx, current, response.status);
        }
        return this.rescheduleOrReview(
          tx,
          current,
          PaymentReconciliationIncidentType.STALE_ATTEMPT,
          {
            provider: PaymentProvider.PAYOS,
            status: response.status,
            amountPaid: response.amountPaid,
          },
        );
      });
    } catch (error) {
      await this.releaseAttempt(attempt.id);
      throw error;
    }
  }

  private async queryMomo(
    attempt: AttemptView,
    providerRequestId: string,
    requestId: string,
    employeeId?: string,
  ) {
    let result: Awaited<ReturnType<MomoService['queryTransaction']>>;
    try {
      result = await this.momo.queryTransaction({
        requestId,
        merchantReference: attempt.merchantReference,
      });
    } catch (error) {
      await this.recordQueryFailure(attempt, providerRequestId, error);
      throw new BadGatewayException('MoMo reconciliation request failed.');
    }
    try {
      await this.prisma.paymentProviderRequest.update({
        where: { id: providerRequestId },
        data: {
          status: PaymentProviderRequestStatus.SUCCEEDED,
          requestPayload: result.request,
          responsePayload: result.response,
          responseCode: String(result.response.resultCode),
          transactionStatus: String(result.response.resultCode),
          completedAt: new Date(),
        },
      });
      return await runSerializableTransaction(this.prisma, async (tx) => {
        const current = await tx.paymentAttempt.findUnique({
          where: { id: attempt.id },
          include: ATTEMPT_INCLUDE,
        });
        if (!current)
          throw new NotFoundException(
            `Payment attempt with ID ${attempt.id} not found.`,
          );
        const response = result.response;
        if (response.resultCode === 0) {
          if (
            response.amount === undefined ||
            !current.amount.equals(response.amount) ||
            !response.transId ||
            response.transId <= 0 ||
            (current.providerTransactionNo &&
              current.providerTransactionNo !== String(response.transId))
          ) {
            return this.markForReview(
              tx,
              current,
              PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
              'MoMo transaction does not match the local payment attempt',
              { response: this.toJson(response) },
            );
          }
          return this.confirmProviderPayment(
            tx,
            current,
            String(response.transId),
            employeeId,
          );
        }
        if (this.momo.isFinalPaymentFailure(response.resultCode)) {
          return this.confirmProviderFailure(
            tx,
            current,
            String(response.resultCode),
          );
        }
        return this.rescheduleOrReview(
          tx,
          current,
          PaymentReconciliationIncidentType.STALE_ATTEMPT,
          { provider: PaymentProvider.MOMO, resultCode: response.resultCode },
        );
      });
    } catch (error) {
      await this.releaseAttempt(attempt.id);
      throw error;
    }
  }

  private applyQueryResponse(
    attempt: AttemptView,
    result: {
      request: Record<string, string>;
      response: Record<string, string>;
    },
    employeeId?: string,
  ) {
    return runSerializableTransaction(this.prisma, async (tx) => {
      const current = await tx.paymentAttempt.findUnique({
        where: { id: attempt.id },
        include: ATTEMPT_INCLUDE,
      });
      if (!current) {
        throw new NotFoundException(
          `Payment attempt with ID ${attempt.id} not found.`,
        );
      }
      const responseCode = result.response.vnp_ResponseCode ?? null;
      const transactionStatus = result.response.vnp_TransactionStatus ?? null;

      if (responseCode !== '00') {
        return this.rescheduleOrReview(
          tx,
          current,
          PaymentReconciliationIncidentType.PROVIDER_UNAVAILABLE,
          { responseCode, transactionStatus },
        );
      }
      const mismatch = this.responseMismatch(current, result.response);
      if (mismatch) {
        return this.markForReview(
          tx,
          current,
          PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
          'VNPay transaction does not match the local payment attempt',
          { mismatch, response: result.response },
        );
      }
      if (transactionStatus === '00') {
        return this.confirmProviderPayment(
          tx,
          current,
          result.response.vnp_TransactionNo,
          employeeId,
        );
      }
      if (
        transactionStatus &&
        this.vnpay.isFinalPaymentFailure(responseCode, transactionStatus)
      ) {
        return this.confirmProviderFailure(tx, current, transactionStatus);
      }
      if (['04', '07'].includes(transactionStatus ?? '')) {
        return this.markForReview(
          tx,
          current,
          PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
          'VNPay reported a reversal or suspected fraud requiring review',
          { responseCode, transactionStatus },
        );
      }
      return this.rescheduleOrReview(
        tx,
        current,
        PaymentReconciliationIncidentType.STALE_ATTEMPT,
        { responseCode, transactionStatus },
      );
    });
  }

  private async confirmProviderPayment(
    tx: ExtendedPrismaTransactionClient,
    attempt: AttemptView,
    providerTransactionNo: string | undefined,
    employeeId?: string,
    source: PaymentConfirmationSource = employeeId ? 'MANUAL' : 'SCHEDULED',
  ) {
    if (!providerTransactionNo || providerTransactionNo === '0') {
      return this.markForReview(
        tx,
        attempt,
        PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
        'Provider confirmed payment without a transaction number',
        { provider: attempt.provider },
      );
    }
    if (attempt.status === PaymentAttemptStatus.SUCCEEDED) {
      if (attempt.providerTransactionNo !== providerTransactionNo) {
        return this.markForReview(
          tx,
          attempt,
          PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
          'Provider transaction number differs from confirmed payment',
          {
            providerTransactionNo,
            confirmedTransactionNo: attempt.providerTransactionNo,
          },
        );
      }
      if (
        attempt.invoice.paymentStatus !== PaymentStatus.PAID &&
        attempt.invoice.paymentStatus !== PaymentStatus.PARTIALLY_REFUNDED &&
        attempt.invoice.paymentStatus !== PaymentStatus.REFUNDED
      ) {
        return this.markForReview(
          tx,
          attempt,
          PaymentReconciliationIncidentType.PAYMENT_STATE_CONFLICT,
          'Provider payment succeeded but invoice is not paid',
          { invoiceStatus: attempt.invoice.paymentStatus },
        );
      }
      await tx.paymentAttempt.update({
        where: { id: attempt.id, status: attempt.status },
        data: {
          lastReconciledAt: new Date(),
          nextReconcileAt: null,
          reconciliationLockedAt: null,
          reconciliationAttempts: { increment: 1 },
        },
      });
      await this.autoResolveIncidents(tx, attempt.id);
      return tx.paymentAttempt.findUnique({
        where: { id: attempt.id },
        include: ATTEMPT_INCLUDE,
      });
    }
    if (attempt.invoice.paymentStatus !== PaymentStatus.UNPAID) {
      return this.markForReview(
        tx,
        attempt,
        PaymentReconciliationIncidentType.PAYMENT_STATE_CONFLICT,
        'Provider payment succeeded after invoice state changed',
        { invoiceStatus: attempt.invoice.paymentStatus },
      );
    }

    await this.invoicesService.completeOnlinePayment(tx, {
      invoiceId: attempt.invoiceId,
      employeeId: attempt.createdById,
      shiftId: attempt.shiftId,
      closeSessionAfterPayment: attempt.closeSessionAfterPayment,
    });
    const completedAt = new Date();
    const updated = await tx.paymentAttempt.update({
      where: { id: attempt.id, status: attempt.status },
      data: {
        status: PaymentAttemptStatus.SUCCEEDED,
        providerTransactionNo,
        ...(attempt.provider === PaymentProvider.PAYOS
          ? { providerPaymentLinkId: providerTransactionNo }
          : {}),
        failureCode: null,
        completedAt,
        lastReconciledAt: completedAt,
        nextReconcileAt: null,
        reconciliationLockedAt: null,
        reconciliationAttempts: { increment: 1 },
      },
      include: ATTEMPT_INCLUDE,
    });
    await this.autoResolveIncidents(tx, attempt.id);
    await this.logReconciliation(tx, employeeId ?? attempt.createdById, {
      paymentAttemptId: attempt.id,
      result: 'SUCCEEDED',
      source,
    });
    await this.enqueue(tx, 'PAYMENT_RECONCILED', updated, {
      result: 'SUCCEEDED',
    });
    return updated;
  }

  private async confirmProviderFailure(
    tx: ExtendedPrismaTransactionClient,
    attempt: AttemptView,
    transactionStatus: string,
  ) {
    if (
      attempt.status === PaymentAttemptStatus.SUCCEEDED ||
      attempt.invoice.paymentStatus !== PaymentStatus.UNPAID
    ) {
      return this.markForReview(
        tx,
        attempt,
        PaymentReconciliationIncidentType.PROVIDER_PAYMENT_MISMATCH,
        'Provider payment failed or reversed after invoice was paid',
        { transactionStatus, invoiceStatus: attempt.invoice.paymentStatus },
      );
    }
    const completedAt = new Date();
    const updated = await tx.paymentAttempt.update({
      where: { id: attempt.id, status: attempt.status },
      data: {
        status: PaymentAttemptStatus.FAILED,
        providerTransactionNo: null,
        failureCode: `${attempt.provider}_${transactionStatus}`,
        completedAt,
        lastReconciledAt: completedAt,
        nextReconcileAt: null,
        reconciliationLockedAt: null,
        reconciliationAttempts: { increment: 1 },
      },
      include: ATTEMPT_INCLUDE,
    });
    await this.enqueue(tx, 'PAYMENT_RECONCILED', updated, {
      result: 'FAILED',
      transactionStatus,
    });
    return updated;
  }

  private async rescheduleOrReview(
    tx: ExtendedPrismaTransactionClient,
    attempt: AttemptView,
    incidentType: PaymentReconciliationIncidentType,
    details: Prisma.InputJsonObject,
  ) {
    const attempts = attempt.reconciliationAttempts + 1;
    if (attempt.status === PaymentAttemptStatus.SUCCEEDED) {
      const updated = await tx.paymentAttempt.update({
        where: { id: attempt.id, status: attempt.status },
        data: {
          lastReconciledAt: new Date(),
          nextReconcileAt: null,
          reconciliationLockedAt: null,
          reconciliationAttempts: attempts,
        },
        include: ATTEMPT_INCLUDE,
      });
      await this.openIncident(tx, {
        type: incidentType,
        deduplicationKey: `${incidentType}:${attempt.id}`,
        title: 'Confirmed payment could not be verified with provider',
        details,
        paymentAttemptId: attempt.id,
      });
      return updated;
    }
    if (attempts >= MAX_QUERY_ATTEMPTS) {
      return this.markForReview(
        tx,
        attempt,
        incidentType,
        'Payment attempt could not be reconciled automatically',
        details,
      );
    }
    return tx.paymentAttempt.update({
      where: { id: attempt.id, status: attempt.status },
      data: {
        lastReconciledAt: new Date(),
        nextReconcileAt: new Date(
          Date.now() + RETRY_BASE_MS * 2 ** (attempts - 1),
        ),
        reconciliationLockedAt: null,
        reconciliationAttempts: attempts,
      },
      include: ATTEMPT_INCLUDE,
    });
  }

  private async markForReview(
    tx: ExtendedPrismaTransactionClient,
    attempt: AttemptView,
    type: PaymentReconciliationIncidentType,
    title: string,
    details: Prisma.InputJsonObject,
  ) {
    const now = new Date();
    const updated = await tx.paymentAttempt.update({
      where: { id: attempt.id, status: attempt.status },
      data: {
        ...(attempt.status === PaymentAttemptStatus.SUCCEEDED
          ? {}
          : {
              status: PaymentAttemptStatus.REQUIRES_REVIEW,
              completedAt: null,
              failureCode: type,
            }),
        lastReconciledAt: now,
        nextReconcileAt: null,
        reconciliationLockedAt: null,
        reconciliationAttempts: { increment: 1 },
      },
      include: ATTEMPT_INCLUDE,
    });
    await this.openIncident(tx, {
      type,
      deduplicationKey: `${type}:${attempt.id}`,
      title,
      details,
      paymentAttemptId: attempt.id,
    });
    await this.enqueue(tx, 'PAYMENT_RECONCILIATION_REQUIRED', updated, {
      incidentType: type,
    });
    return updated;
  }

  private async recordQueryFailure(
    attempt: AttemptView,
    providerRequestId: string,
    error: unknown,
  ) {
    const message =
      error instanceof VnpayApiException
        ? `${error.failureCode}: ${error.message}`
        : this.errorMessage(error);
    return runSerializableTransaction(this.prisma, async (tx) => {
      await tx.paymentProviderRequest.update({
        where: { id: providerRequestId },
        data: {
          status: PaymentProviderRequestStatus.FAILED,
          errorMessage: message,
          completedAt: new Date(),
        },
      });
      const current = await tx.paymentAttempt.findUnique({
        where: { id: attempt.id },
        include: ATTEMPT_INCLUDE,
      });
      if (!current) return;
      return this.rescheduleOrReview(
        tx,
        current,
        PaymentReconciliationIncidentType.PROVIDER_UNAVAILABLE,
        {
          error: message,
          ...(error instanceof VnpayApiException
            ? {
                failureCode: error.failureCode,
                diagnostics: this.toJson(error.diagnostics),
              }
            : {}),
        },
      );
    });
  }

  private responseMismatch(
    attempt: AttemptView,
    response: Record<string, string>,
  ) {
    if (response.vnp_TxnRef !== attempt.merchantReference) {
      return 'MERCHANT_REFERENCE';
    }
    if (response.vnp_TransactionType !== '01') return 'TRANSACTION_TYPE';
    if (!/^\d+$/.test(response.vnp_Amount ?? '')) return 'AMOUNT_FORMAT';
    const amount = new Prisma.Decimal(response.vnp_Amount).div(100);
    if (!amount.equals(attempt.amount)) return 'AMOUNT';
    return null;
  }

  private claimAttempt(id: string, dueOnly = false) {
    return this.prisma.paymentAttempt
      .updateMany({
        where: {
          id,
          ...(dueOnly
            ? {
                status: {
                  in: [
                    PaymentAttemptStatus.PENDING,
                    PaymentAttemptStatus.EXPIRED,
                  ],
                },
                nextReconcileAt: { lte: new Date() },
              }
            : {}),
          OR: [
            { reconciliationLockedAt: null },
            {
              reconciliationLockedAt: {
                lt: new Date(Date.now() - LOCK_TIMEOUT_MS),
              },
            },
          ],
        },
        data: { reconciliationLockedAt: new Date() },
      })
      .then((result) => result.count === 1);
  }

  private releaseAttempt(id: string) {
    return this.prisma.paymentAttempt.updateMany({
      where: { id },
      data: { reconciliationLockedAt: null },
    });
  }

  private async recoverAbandonedRefunds() {
    const refunds = await this.prisma.paymentRefund.findMany({
      where: {
        status: PaymentRefundStatus.PROCESSING,
        reconciliationLockedAt: {
          lt: new Date(Date.now() - LOCK_TIMEOUT_MS),
        },
      },
      select: { id: true, paymentAttemptId: true },
      take: BATCH_SIZE,
    });
    for (const refund of refunds) {
      await runSerializableTransaction(this.prisma, async (tx) => {
        const updated = await tx.paymentRefund.updateMany({
          where: {
            id: refund.id,
            status: PaymentRefundStatus.PROCESSING,
            reconciliationLockedAt: {
              lt: new Date(Date.now() - LOCK_TIMEOUT_MS),
            },
          },
          data: {
            status: PaymentRefundStatus.REQUIRES_REVIEW,
            lastError: 'Provider request was interrupted before completion.',
            reconciliationLockedAt: null,
          },
        });
        if (updated.count !== 1) return;
        await tx.paymentProviderRequest.updateMany({
          where: {
            paymentRefundId: refund.id,
            status: PaymentProviderRequestStatus.PENDING,
          },
          data: {
            status: PaymentProviderRequestStatus.FAILED,
            errorMessage: 'Provider request was interrupted before completion.',
            completedAt: new Date(),
          },
        });
        await this.openIncident(tx, {
          type: PaymentReconciliationIncidentType.REFUND_STATE_MISMATCH,
          deduplicationKey: `refund-interrupted:${refund.id}`,
          title: 'Refund request was interrupted with an unknown outcome',
          details: { paymentRefundId: refund.id },
          paymentAttemptId: refund.paymentAttemptId,
          paymentRefundId: refund.id,
        });
      });
    }
  }

  private openIncident(
    tx: ExtendedPrismaTransactionClient,
    input: {
      type: PaymentReconciliationIncidentType;
      deduplicationKey: string;
      title: string;
      details: Prisma.InputJsonObject;
      paymentAttemptId: string;
      paymentRefundId?: string;
    },
  ) {
    return tx.paymentReconciliationIncident.upsert({
      where: { deduplicationKey: input.deduplicationKey },
      create: input,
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
  }

  private autoResolveIncidents(
    tx: ExtendedPrismaTransactionClient,
    paymentAttemptId: string,
  ) {
    return tx.paymentReconciliationIncident.updateMany({
      where: {
        paymentAttemptId,
        paymentRefundId: null,
        status: PaymentReconciliationIncidentStatus.OPEN,
        type: {
          in: [
            PaymentReconciliationIncidentType.STALE_ATTEMPT,
            PaymentReconciliationIncidentType.PROVIDER_UNAVAILABLE,
          ],
        },
      },
      data: {
        status: PaymentReconciliationIncidentStatus.RESOLVED,
        resolvedAt: new Date(),
        resolutionNote: 'Resolved by a successful provider reconciliation.',
      },
    });
  }

  private enqueue(
    tx: ExtendedPrismaTransactionClient,
    eventName: string,
    attempt: AttemptView,
    details: Record<string, unknown>,
  ) {
    return this.outbox.enqueue(tx, {
      topic: 'payment',
      eventName,
      aggregateType: 'PaymentAttempt',
      aggregateId: attempt.id,
      payload: {
        paymentAttemptId: attempt.id,
        invoiceId: attempt.invoiceId,
        status: attempt.status,
        ...details,
        occurredAt: new Date().toISOString(),
      },
    });
  }

  private logReconciliation(
    tx: ExtendedPrismaTransactionClient,
    employeeId: string,
    details: Prisma.InputJsonObject,
  ) {
    return tx.actionLog.create({
      data: {
        employeeId,
        actionType: 'PAYMENT_RECONCILED',
        details,
      },
    });
  }

  private toJson(value: unknown): Prisma.InputJsonObject {
    return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
  }

  private errorMessage(error: unknown) {
    return (error instanceof Error ? error.message : String(error)).slice(
      0,
      2_000,
    );
  }
}
