import { TakeawayService } from './takeaway.service';
import { assertPosOrderMutationAllowed } from './online-order-policy';
import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  PaymentStatus,
  Prisma,
  ReservationStatus,
  ServeStatus,
  SessionStatus,
  TableStatus,
} from '@prisma/client';
import {
  AddOrderItemsDto,
  CancelOrderItemDto,
  RemakeOrderItemDto,
  GetHandoffItemsDto,
  MergeDiningTableDto,
  SplitOrderSessionDto,
  TransferDiningTableDto,
  UpdateOrderItemStatusDto,
} from './dto';
import {
  type ExtendedPrismaClient,
  PRISMA_SERVICE_TOKEN,
} from '../../common/prisma/prisma.service';
import { assertActiveEmployee } from '../../common/prisma/employee.util';
import { UNRESOLVED_PAYMENT_ATTEMPT_STATUSES } from '../../common/consts/payment-attempt-statuses';
import { ORDER_EVENTS } from './events/order.events';
import { OrderPolicyService } from './order-policy.service';
import type {
  ExtendedPrismaTransactionClient,
  KitchenPrintSplit,
  OpenSessionInput,
  OrderEventBase,
  OrderEventPayloadMap,
  SplittableOrderItem,
} from '../../common/types';
import { InventoryConsumptionService } from '../inventory/services/inventory-consumption.service';
import {
  RESERVATION_CHECK_IN_EARLY_MS,
  RESERVATION_NO_SHOW_GRACE_MS,
  reservationCheckInWindow,
} from '../../common/consts/reservation';
import { CashierShiftLedgerService } from '../cashier-shifts/cashier-shift-ledger.service';
import { OutboxService } from '../durable/outbox.service';
import { IdempotencyService } from '../durable/idempotency.service';
import { runSerializableTransaction as executeSerializableTransaction } from '../../common/prisma/transaction.util';
import { KitchenRoutingService } from '../kitchen/kitchen-routing.service';
import { PrintingService } from '../printing/printing.service';
import { PaginationUtilService } from '../../common/utils/pagination-util/pagination-util.service';
import {
  ORDER_MENU_ITEM_SELECT,
  readSelectedOptions,
  resolveMenuSelection,
  type SelectedMenuOption,
} from '../menu/menu-option-selection';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @Inject(PRISMA_SERVICE_TOKEN)
    private readonly prisma: ExtendedPrismaClient,
    private readonly outbox: OutboxService,
    private readonly orderPolicy: OrderPolicyService,
    private readonly inventoryConsumption: InventoryConsumptionService,
    private readonly cashierShiftLedger: CashierShiftLedgerService,
    private readonly kitchenRouting: KitchenRoutingService,
    private readonly pagination: PaginationUtilService,
    private readonly takeaway: TakeawayService,
    private readonly idempotency: IdempotencyService,
    private readonly printing: PrintingService,
  ) {}

  private readonly orderSessionInclude = {
    onlineOrderRequest: { select: { id: true } },
    table: true,
    employee: {
      select: {
        id: true,
        fullName: true,
      },
    },
    shift: true,
    orderItems: {
      include: {
        menuItem: true,
        originalRemake: {
          select: { id: true, replacementItemId: true, reason: true },
        },
        replacementRemake: {
          select: { id: true, originalItemId: true, reason: true },
        },
      },
      orderBy: {
        createdAt: 'asc' as const,
      },
    },
  } as const;

  private readonly orderSessionListSelect = {
    id: true,
    sessionStatus: true,
    guestCount: true,
    createdAt: true,
    updatedAt: true,
    table: {
      select: {
        id: true,
        name: true,
        status: true,
      },
    },
    employee: {
      select: {
        id: true,
        fullName: true,
      },
    },
    _count: {
      select: {
        orderItems: true,
      },
    },
  } as const;

  private createEventBase(
    affectedTableIds: Array<string | null | undefined>,
  ): OrderEventBase {
    return {
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      affectedTableIds: [
        ...new Set(
          affectedTableIds.filter((tableId): tableId is string =>
            Boolean(tableId),
          ),
        ),
      ],
    };
  }

  private success(message: string) {
    return {
      success: true,
      message,
    };
  }

  private runSerializableTransaction<T>(
    callback: (tx: ExtendedPrismaTransactionClient) => Promise<T>,
  ): Promise<T> {
    return executeSerializableTransaction(this.prisma, callback, {
      loggerContext: 'Orders transaction',
    });
  }

  async openSession(
    { tableId, employeeId, guestCount }: OpenSessionInput,
    idempotencyKey: string,
  ) {
    return this.idempotency.execute(
      {
        employeeId,
        operation: 'orders.sessions.open',
        key: idempotencyKey,
        request: { tableId: tableId ?? null, guestCount: guestCount ?? null },
      },
      (tx) => this.createOrderSession(tx, { tableId, employeeId, guestCount }),
    );
  }

  async checkInReservation(reservationId: number, employeeId: string) {
    const result = await this.runSerializableTransaction(async (tx) => {
      const now = new Date();
      const reservation = await tx.reservation.findUnique({
        where: { id: reservationId },
      });
      if (!reservation) {
        throw new NotFoundException(
          `Reservation with ID ${reservationId} not found.`,
        );
      }
      if (
        reservation.status !== ReservationStatus.PENDING ||
        reservation.orderSessionId !== null
      ) {
        throw new ConflictException('Reservation is no longer pending.');
      }

      const checkInOpensAt = new Date(
        reservation.startsAt.getTime() - RESERVATION_CHECK_IN_EARLY_MS,
      );
      const checkInClosesAt = new Date(
        reservation.startsAt.getTime() + RESERVATION_NO_SHOW_GRACE_MS,
      );
      if (now < checkInOpensAt) {
        throw new BadRequestException(
          'Check-in opens 30 minutes before the reservation.',
        );
      }
      if (now >= checkInClosesAt) {
        throw new ConflictException('The reservation check-in window closed.');
      }

      const session = await this.createOrderSession(
        tx,
        {
          tableId: reservation.tableId,
          employeeId,
          guestCount: reservation.guestCount,
        },
        true,
      );
      const checkedIn = await tx.reservation.updateMany({
        where: {
          id: reservationId,
          status: ReservationStatus.PENDING,
          orderSessionId: null,
        },
        data: {
          status: ReservationStatus.ARRIVED,
          checkedInAt: now,
          orderSessionId: session.id,
        },
      });
      if (checkedIn.count !== 1) {
        throw new ConflictException('Reservation status has changed.');
      }

      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'RESERVATION_CHECKED_IN',
          details: {
            reservationId,
            orderSessionId: session.id,
            tableId: reservation.tableId,
          },
        },
      });

      return {
        reservation: {
          id: reservation.id,
          status: ReservationStatus.ARRIVED,
          checkedInAt: now,
          orderSessionId: session.id,
        },
        orderSession: session,
      };
    });

    return result;
  }

  private async createOrderSession(
    tx: ExtendedPrismaTransactionClient,
    { tableId, employeeId, guestCount }: OpenSessionInput,
    isReservationCheckIn = false,
  ) {
    await assertActiveEmployee(tx, employeeId);
    const shiftId = await this.cashierShiftLedger.findOpenShiftId(
      tx,
      employeeId,
    );

    const table = tableId
      ? await tx.diningTable.findFirst({
          where: { id: tableId, deletedAt: null },
          select: { id: true, name: true, status: true },
        })
      : null;

    if (tableId) {
      if (!table) {
        throw new NotFoundException(
          `Dining table with ID ${tableId} not found.`,
        );
      }

      const claimedTable = await tx.diningTable.updateMany({
        where: {
          id: tableId,
          deletedAt: null,
          status: isReservationCheckIn
            ? { in: [TableStatus.EMPTY, TableStatus.RESERVED] }
            : TableStatus.EMPTY,
          ...(!isReservationCheckIn && {
            reservations: { none: reservationCheckInWindow(new Date()) },
          }),
        },
        data: { status: TableStatus.OCCUPIED },
      });
      if (claimedTable.count !== 1) {
        throw new BadRequestException({
          code: 'DINING_TABLE_UNAVAILABLE',
          message: `Table '${table.name}' is occupied or held for a reservation.`,
        });
      }
    }

    const session = await tx.orderSession.create({
      data: {
        tableId: tableId ?? null,
        employeeId,
        guestCount,
        shiftId,
      },
      include: this.orderSessionInclude,
    });
    await this.enqueueOrderEvent(
      tx,
      ORDER_EVENTS.SESSION_OPENED,
      'OrderSession',
      session.id,
      {
        ...this.createEventBase([session.tableId]),
        sessionId: session.id,
        tableId: session.tableId,
        employeeId: session.employeeId,
        shiftId: session.shiftId,
      },
    );
    return session;
  }

  async getActiveSessions() {
    return this.prisma.orderSession.findMany({
      where: {
        sessionStatus: SessionStatus.ACTIVE,
      },
      select: this.orderSessionListSelect,
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  async getHandoffItems(query: GetHandoffItemsDto) {
    const where: Prisma.OrderItemWhereInput = {
      serveStatus: ServeStatus.READY,
      orderSession: {
        is: {
          tableId: null,
          sessionStatus: { not: SessionStatus.CANCELLED },
        },
      },
      OR: [
        { orderSession: { is: { onlineOrderRequest: { is: null } } } },
        { replacementRemake: { isNot: null } },
      ],
    };
    const totalItems = await this.prisma.orderItem.count({ where });
    const paging = this.pagination.paging({ ...query, totalItems });
    const items = await this.prisma.orderItem.findMany({
      where,
      skip: paging.skip,
      take: paging.itemPerPage,
      orderBy: [{ readyAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      select: {
        id: true,
        quantity: true,
        readyAt: true,
        orderSessionId: true,
        replacementRemake: {
          select: { id: true, originalItemId: true, reason: true },
        },
        menuItem: { select: { name: true } },
        kitchenTicketItem: {
          select: {
            ticket: {
              select: {
                sequence: true,
                station: { select: { code: true } },
              },
            },
          },
        },
      },
    });
    return paging.format(
      items.map(({ kitchenTicketItem, ...item }) => ({
        ...item,
        ticketNumber: kitchenTicketItem
          ? `${kitchenTicketItem.ticket.station.code}-${kitchenTicketItem.ticket.sequence}`
          : null,
      })),
    );
  }

  handoffWithPickupCode(
    invoiceId: string,
    code: string,
    itemId: string,
    employeeId: string,
  ) {
    return this.changeItemStatus(itemId, employeeId, ServeStatus.SERVED, true, {
      invoiceId,
      code,
    });
  }

  async getSessionById(id: string) {
    const session = await this.prisma.orderSession.findUnique({
      where: { id },
      include: {
        ...this.orderSessionInclude,
        orderItems: {
          ...this.orderSessionInclude.orderItems,
          include: {
            ...this.orderSessionInclude.orderItems.include,
            invoice: {
              select: {
                invoiceNumber: true,
                paymentStatus: true,
                paymentAttempts: {
                  where: {
                    status: { in: UNRESOLVED_PAYMENT_ATTEMPT_STATUSES },
                  },
                  orderBy: { createdAt: 'desc' },
                  take: 1,
                  select: { provider: true },
                },
              },
            },
          },
        },
      },
    });

    if (!session) {
      throw new NotFoundException(`Order session with ID ${id} not found.`);
    }

    return session;
  }

  async addOrderItems(
    orderSessionId: string,
    { items, idempotencyKey }: AddOrderItemsDto,
    employeeId: string,
  ) {
    if (!idempotencyKey || !employeeId) {
      throw new BadRequestException(
        'Order submission requires an idempotency key and an authenticated employee.',
      );
    }
    return this.idempotency.execute(
      {
        employeeId,
        operation: 'orders.add-items',
        key: idempotencyKey,
        request: { orderSessionId, items },
      },
      async (tx) => {
        await assertActiveEmployee(tx, employeeId);
        const result = await this.addOrderItemsInTransaction(
          tx,
          orderSessionId,
          items,
        );
        return result.session;
      },
    );
  }

  async createOnlineTakeawaySession(
    tx: ExtendedPrismaTransactionClient,
    employeeId: string,
    items: AddOrderItemsDto['items'],
    quotes: Array<{
      unitPrice: Prisma.Decimal;
      selectedOptions: SelectedMenuOption[];
    }>,
    pickupAt?: Date,
  ) {
    const session = await this.createOrderSession(tx, { employeeId });
    await this.addOrderItemsInTransaction(
      tx,
      session.id,
      items,
      quotes,
      pickupAt,
    );
    await this.inventoryConsumption.reserveSession(tx, session.id);
    return session.id;
  }

  private async addOrderItemsInTransaction(
    tx: ExtendedPrismaTransactionClient,
    orderSessionId: string,
    items: AddOrderItemsDto['items'],
    quotes?: Array<{
      unitPrice: Prisma.Decimal;
      selectedOptions: SelectedMenuOption[];
    }>,
    pickupAt?: Date,
  ) {
    const menuItemIds = [...new Set(items.map((item) => item.menuItemId))];
    const session = await tx.orderSession.findUnique({
      where: { id: orderSessionId },
      include: { onlineOrderRequest: { select: { id: true } } },
    });
    if (!session) {
      throw new NotFoundException(
        `Order session with ID ${orderSessionId} not found.`,
      );
    }

    this.orderPolicy.assertActiveSession(
      session.sessionStatus,
      'Cannot add items to an inactive order session.',
    );
    if (session.onlineOrderRequest) {
      throw new ConflictException(
        'Accepted online orders cannot be changed in POS.',
      );
    }

    const menuItems = await tx.menuItem.findMany({
      where: {
        id: { in: menuItemIds },
        deletedAt: null,
        isAvailable: true,
        category: { deletedAt: null },
        OR: [
          { kitchenStationId: null },
          { kitchenStation: { is: { isActive: true, deletedAt: null } } },
        ],
      },
      select: ORDER_MENU_ITEM_SELECT,
    });

    if (menuItems.length !== menuItemIds.length) {
      throw new NotFoundException(
        'One or more menu items were not found or are unavailable.',
      );
    }

    const menuItemsById = new Map(
      menuItems.map((menuItem) => [menuItem.id, menuItem]),
    );

    if (quotes && quotes.length !== items.length) {
      throw new ConflictException(
        'Online order quote does not match its items.',
      );
    }
    const planned = items.map((item, index) => {
      const menuItem = menuItemsById.get(item.menuItemId);
      if (!menuItem) {
        throw new NotFoundException(
          `Menu item with ID ${item.menuItemId} not found.`,
        );
      }
      const selection = resolveMenuSelection(menuItem, item.optionIds);
      const quote = quotes?.[index];
      if (
        quote &&
        (!quote.unitPrice.equals(selection.unitPrice) ||
          JSON.stringify(quote.selectedOptions) !==
            JSON.stringify(selection.selectedOptions))
      ) {
        throw new ConflictException(
          'Menu price or options changed since the order was placed.',
        );
      }
      return { id: randomUUID(), item, ...selection };
    });

    const createdItems = await tx.orderItem.createManyAndReturn({
      data: planned.map(({ id, item, unitPrice, selectedOptions }) => {
        return {
          id,
          orderSessionId,
          menuItemId: item.menuItemId,
          quantity: item.quantity,
          priceAtTime: unitPrice,
          note: item.note,
          selectedOptions,
          recipeSnapshottedAt: new Date(),
        };
      }),
      select: {
        id: true,
        menuItemId: true,
        quantity: true,
        note: true,
        selectedOptions: true,
      },
    });

    const recipeRows = planned.flatMap(({ id, recipe }) =>
      recipe.map(({ inventoryItemId, quantityPerItem }) => ({
        orderItemId: id,
        inventoryItemId,
        quantityPerItem,
      })),
    );
    if (recipeRows.length > 0) {
      await tx.orderItemRecipeIngredient.createMany({ data: recipeRows });
    }

    const kitchenTickets = await this.kitchenRouting.createTickets(tx, {
      orderSessionId,
      menuItems,
      orderItems: createdItems,
      pickupAt,
    });

    const updatedSession = await tx.orderSession.findUnique({
      where: { id: orderSessionId },
      include: this.orderSessionInclude,
    });

    if (updatedSession) {
      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.ITEMS_ADDED,
        'OrderSession',
        updatedSession.id,
        {
          ...this.createEventBase([updatedSession.tableId]),
          sessionId: updatedSession.id,
          tableId: updatedSession.tableId,
          orderItemIds: createdItems.map((item) => item.id),
          kitchenTicketIds: kitchenTickets.map((ticket) => ticket.id),
          newTickets: kitchenTickets.map(({ stationId, availableAt }) => ({
            stationId,
            availableAt: availableAt.toISOString(),
          })),
        },
      );
    }

    return {
      session: updatedSession,
      orderItemIds: createdItems.map((item) => item.id),
    };
  }

  updateItemStatus(
    id: string,
    employeeId: string,
    { serveStatus }: UpdateOrderItemStatusDto,
  ) {
    return this.changeItemStatus(id, employeeId, serveStatus, false);
  }

  handoffItem(id: string, employeeId: string) {
    return this.changeItemStatus(id, employeeId, ServeStatus.SERVED, true);
  }

  remakeItem(
    originalItemId: string,
    employeeId: string,
    dto: RemakeOrderItemDto,
  ) {
    const request = { originalItemId, reason: dto.reason };
    const requestHash = createHash('sha256')
      .update(JSON.stringify(request))
      .digest('hex');
    return this.idempotency
      .execute(
        {
          employeeId,
          operation: 'order-item.remake',
          key: dto.idempotencyKey,
          request,
        },
        async (tx) => {
          await assertActiveEmployee(tx, employeeId);
          const replay = await tx.orderRemake.findUnique({
            where: {
              requestedById_idempotencyKey: {
                requestedById: employeeId,
                idempotencyKey: dto.idempotencyKey,
              },
            },
            include: { replacementItem: true },
          });
          if (replay) {
            if (replay.requestHash !== requestHash)
              throw new ConflictException(
                'Idempotency key was used for a different remake.',
              );
            return replay;
          }
          const original = await tx.orderItem.findUnique({
            where: { id: originalItemId },
            include: {
              orderSession: true,
              invoice: true,
              originalRemake: true,
              replacementRemake: true,
              recipeIngredients: true,
              ingredientSnapshots: true,
              menuItem: {
                include: { kitchenStation: { include: { printDevice: true } } },
              },
            },
          });
          if (!original) throw new NotFoundException('Order item not found.');
          if (
            !original.isPaid ||
            original.serveStatus !== ServeStatus.SERVED ||
            original.invoice?.paymentStatus !== PaymentStatus.PAID ||
            original.orderSession.sessionStatus === SessionStatus.CANCELLED ||
            (original.orderSession.tableId !== null &&
              original.orderSession.sessionStatus !== SessionStatus.ACTIVE)
          ) {
            throw new ConflictException(
              'Only a handed-off item on a paid invoice can be remade.',
            );
          }
          if (original.originalRemake || original.replacementRemake)
            throw new ConflictException(
              'This order line has already been remade.',
            );
          const station = original.menuItem.kitchenStation;
          if (
            original.menuItem.deletedAt ||
            !station ||
            station.deletedAt ||
            !station.isActive
          ) {
            throw new ConflictException(
              'An active menu item and kitchen station are required.',
            );
          }
          if (
            !original.recipeSnapshottedAt &&
            original.ingredientSnapshots.length === 0
          ) {
            throw new ConflictException(
              'The original recipe snapshot is unavailable.',
            );
          }
          const recipe = original.recipeSnapshottedAt
            ? original.recipeIngredients
            : original.ingredientSnapshots;
          const replacement = await tx.orderItem.create({
            data: {
              orderSessionId: original.orderSessionId,
              menuItemId: original.menuItemId,
              quantity: original.quantity,
              priceAtTime: 0,
              isPaid: true,
              note: `Remake: ${dto.reason}`,
              selectedOptions: readSelectedOptions(original.selectedOptions),
              recipeSnapshottedAt: new Date(),
              recipeIngredients: {
                create: recipe.map((ingredient) => ({
                  inventoryItemId: ingredient.inventoryItemId,
                  quantityPerItem: ingredient.quantityPerItem,
                })),
              },
            },
          });
          const remake = await tx.orderRemake.create({
            data: {
              originalItemId,
              replacementItemId: replacement.id,
              requestedById: employeeId,
              reason: dto.reason,
              idempotencyKey: dto.idempotencyKey,
              requestHash,
            },
            include: { replacementItem: true },
          });
          await this.inventoryConsumption.recordWaste(tx, {
            orderItemId: originalItemId,
            employeeId,
            reason: dto.reason,
          });
          const tickets = await this.kitchenRouting.createTickets(tx, {
            orderSessionId: original.orderSessionId,
            menuItems: [original.menuItem],
            orderItems: [replacement],
          });
          await tx.actionLog.create({
            data: {
              employeeId,
              actionType: 'ORDER_ITEM_REMADE',
              details: {
                remakeId: remake.id,
                originalItemId,
                replacementItemId: replacement.id,
                invoiceId: original.invoiceId,
                quantity: original.quantity,
                reason: dto.reason,
              },
            },
          });
          await this.enqueueOrderEvent(
            tx,
            ORDER_EVENTS.ITEMS_ADDED,
            'OrderRemake',
            remake.id,
            {
              ...this.createEventBase([original.orderSession.tableId]),
              sessionId: original.orderSessionId,
              tableId: original.orderSession.tableId,
              orderItemIds: [replacement.id],
              kitchenTicketIds: tickets.map(({ id }) => id),
              newTickets: tickets.map(({ stationId, availableAt }) => ({
                stationId,
                availableAt: availableAt.toISOString(),
              })),
            },
          );
          return remake;
        },
      )
      .catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          Array.isArray(error.meta?.target) &&
          error.meta.target.includes('originalItemId')
        ) {
          throw new ConflictException(
            'This order line has already been remade.',
          );
        }
        throw error;
      });
  }

  private async changeItemStatus(
    id: string,
    employeeId: string,
    serveStatus: ServeStatus,
    handoffOnly: boolean,
    pickup?: { invoiceId: string; code: string },
  ) {
    const result = await this.runSerializableTransaction(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const item = await tx.orderItem.findUnique({
        where: { id },
        include: {
          orderSession: {
            include: { onlineOrderRequest: { select: { id: true } } },
          },
          kitchenTicketItem: {
            select: { ticket: { select: { availableAt: true } } },
          },
          menuItem: true,
          replacementRemake: { select: { id: true } },
          invoice: {
            select: {
              paymentStatus: true,
              createdAt: true,
              pickupCodeVersion: true,
              pickupCodeIssuedAt: true,
            },
          },
        },
      });

      if (!item) {
        throw new NotFoundException(`Order item with ID ${id} not found.`);
      }

      if (
        item.orderSession.sessionStatus === SessionStatus.CANCELLED ||
        (item.orderSession.sessionStatus === SessionStatus.COMPLETED &&
          !item.invoiceId &&
          !item.replacementRemake)
      ) {
        throw new BadRequestException(
          'Cannot update item status in this order session.',
        );
      }
      if (item.serveStatus === ServeStatus.CANCELLED) {
        throw new BadRequestException('Cannot change a cancelled order item.');
      }
      if (
        serveStatus === ServeStatus.SERVED &&
        item.orderSession.onlineOrderRequest &&
        !item.replacementRemake &&
        !pickup
      ) {
        throw new ConflictException(
          'Online orders must be paid and collected through the pickup flow.',
        );
      }
      if (
        pickup &&
        (item.invoiceId !== pickup.invoiceId ||
          !item.isPaid ||
          item.invoice?.paymentStatus !== PaymentStatus.PAID ||
          !this.takeaway.verifyPickupCode(
            pickup.invoiceId,
            pickup.code,
            item.invoice,
          ))
      ) {
        throw new ConflictException('Pickup is no longer available.');
      }
      if (
        handoffOnly &&
        item.serveStatus !== ServeStatus.READY &&
        item.serveStatus !== ServeStatus.SERVED
      ) {
        throw new ConflictException('Order item is not ready for handoff.');
      }
      if (
        serveStatus === ServeStatus.SERVED &&
        item.orderSession.tableId !== null &&
        item.serveStatus !== ServeStatus.READY &&
        item.serveStatus !== ServeStatus.SERVED
      ) {
        throw new BadRequestException(
          'Table items must be ready before delivery.',
        );
      }

      if (item.serveStatus === serveStatus) {
        return {
          item,
          updatedItem: item,
          inventoryMovements: [],
          changed: false,
        };
      }

      this.orderPolicy.assertServeStatusTransition(
        item.serveStatus,
        serveStatus,
      );

      if (
        serveStatus === ServeStatus.COOKING &&
        item.kitchenTicketItem?.ticket.availableAt &&
        item.kitchenTicketItem.ticket.availableAt > new Date()
      ) {
        throw new ConflictException('Scheduled preparation is not due yet.');
      }

      const updateResult = await tx.orderItem.updateMany({
        where: {
          id,
          serveStatus: item.serveStatus,
          orderSession: {
            is: {
              sessionStatus: item.orderSession.sessionStatus,
            },
          },
          ...(pickup && item.invoice
            ? {
                invoiceId: pickup.invoiceId,
                isPaid: true,
                invoice: {
                  is: {
                    paymentStatus: PaymentStatus.PAID,
                    pickupCodeVersion: item.invoice.pickupCodeVersion,
                    pickupCodeIssuedAt: item.invoice.pickupCodeIssuedAt,
                  },
                },
              }
            : {}),
        },
        data: {
          serveStatus,
          ...(serveStatus === ServeStatus.READY ? { readyAt: new Date() } : {}),
        },
      });

      if (updateResult.count !== 1) {
        throw new ConflictException(
          'Order item was changed by another operation. Please refresh and try again.',
        );
      }

      const inventoryMovements =
        serveStatus === ServeStatus.COOKING
          ? await this.inventoryConsumption.consumeOrderItem(tx, item)
          : [];

      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'ORDER_ITEM_STATUS_UPDATED',
          details: {
            orderItemId: id,
            previousStatus: item.serveStatus,
            currentStatus: serveStatus,
            ...(pickup ? { pickupCodeVerified: true } : {}),
            inventoryMovements: inventoryMovements.map((movement) => ({
              inventoryItemId: movement.inventoryItemId,
              transactionId: movement.transactionId,
              quantity: movement.quantity.toString(),
              stockAfter: movement.stockAfter.toString(),
            })),
          },
        },
      });

      const updatedItem = await tx.orderItem.findUnique({
        where: { id },
        include: {
          menuItem: true,
        },
      });

      if (!updatedItem) {
        throw new NotFoundException(`Order item with ID ${id} not found.`);
      }

      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.ITEM_STATUS_UPDATED,
        'OrderItem',
        updatedItem.id,
        {
          ...this.createEventBase([item.orderSession.tableId]),
          orderItemId: updatedItem.id,
          orderSessionId: item.orderSessionId,
          tableId: item.orderSession.tableId,
          previousStatus: item.serveStatus,
          currentStatus: updatedItem.serveStatus,
          isServed: updatedItem.serveStatus === ServeStatus.SERVED,
        },
      );

      return { item, updatedItem, inventoryMovements, changed: true };
    });

    return result.updatedItem;
  }

  async cancelItem(
    id: string,
    employeeId: string,
    { reason }: CancelOrderItemDto,
  ) {
    const result = await this.runSerializableTransaction(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const item = await tx.orderItem.findUnique({
        where: { id },
        include: {
          orderSession: {
            include: { onlineOrderRequest: { select: { id: true } } },
          },
          replacementRemake: { select: { id: true } },
        },
      });

      if (!item) {
        throw new NotFoundException(`Order item with ID ${id} not found.`);
      }

      if (!item.replacementRemake) {
        assertPosOrderMutationAllowed(item.orderSession.onlineOrderRequest);
        this.orderPolicy.assertNoPaidOrInvoicedItems(
          [item],
          'Cannot cancel a paid or invoiced order item.',
        );
        this.orderPolicy.assertActiveSession(
          item.orderSession.sessionStatus,
          'Cannot cancel item in an inactive order session.',
        );
      } else if (
        item.orderSession.sessionStatus === SessionStatus.CANCELLED ||
        item.serveStatus === ServeStatus.SERVED
      ) {
        throw new ConflictException(
          'Cannot cancel a handed-off remake or a cancelled session.',
        );
      }

      if (item.serveStatus === ServeStatus.CANCELLED) {
        throw new BadRequestException('Order item is already cancelled.');
      }

      const wasPrepared =
        item.serveStatus === ServeStatus.COOKING ||
        item.serveStatus === ServeStatus.READY ||
        item.serveStatus === ServeStatus.SERVED;
      if (wasPrepared && !reason) {
        throw new BadRequestException(
          'A cancellation reason is required for a prepared order item.',
        );
      }

      const note = reason
        ? [item.note, `Cancel reason: ${reason}`].filter(Boolean).join('\n')
        : item.note;

      const updateResult = await tx.orderItem.updateMany({
        where: {
          id,
          isPaid: item.replacementRemake ? true : false,
          invoiceId: null,
          serveStatus: item.serveStatus,
          orderSession: {
            is: {
              sessionStatus: item.orderSession.sessionStatus,
            },
          },
        },
        data: {
          serveStatus: ServeStatus.CANCELLED,
          note,
        },
      });

      if (updateResult.count !== 1) {
        throw new ConflictException(
          'Order item was changed by another operation. Please refresh and try again.',
        );
      }

      await this.inventoryConsumption.releaseReservations(tx, [id]);
      await this.printing.cancelKitchenItems(
        tx,
        [id],
        employeeId,
        reason ?? 'Order item cancelled.',
      );
      const wasteRecords =
        wasPrepared && reason
          ? await this.inventoryConsumption.recordWaste(tx, {
              orderItemId: id,
              employeeId,
              reason,
            })
          : [];

      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'ORDER_ITEM_CANCELLED',
          details: {
            orderItemId: id,
            previousStatus: item.serveStatus,
            reason: reason ?? null,
            waste: wasteRecords.map((waste) => ({
              inventoryItemId: waste.inventoryItemId,
              wasteId: waste.id,
              quantity: waste.quantity.toString(),
            })),
          },
        },
      });

      const updatedItem = await tx.orderItem.findUnique({
        where: { id },
        include: {
          menuItem: true,
        },
      });

      if (!updatedItem) {
        throw new NotFoundException(`Order item with ID ${id} not found.`);
      }

      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.ITEM_STATUS_UPDATED,
        'OrderItem',
        updatedItem.id,
        {
          ...this.createEventBase([item.orderSession.tableId]),
          orderItemId: updatedItem.id,
          orderSessionId: item.orderSessionId,
          tableId: item.orderSession.tableId,
          previousStatus: item.serveStatus,
          currentStatus: updatedItem.serveStatus,
          isServed: false,
        },
      );

      return { item, updatedItem };
    });

    return result.updatedItem;
  }

  async cancelSession(id: string, employeeId: string, reason: string) {
    const updatedSession = await this.runSerializableTransaction(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const session = await tx.orderSession.findUnique({
        where: { id },
        include: {
          orderItems: true,
          onlineOrderRequest: { select: { id: true } },
        },
      });

      if (!session) {
        throw new NotFoundException(`Order session with ID ${id} not found.`);
      }

      this.orderPolicy.assertActiveSession(
        session.sessionStatus,
        'Order session is already inactive.',
      );

      if (session.onlineOrderRequest) {
        throw new ConflictException(
          'Cancel online orders through online order management to release pickup capacity and update the customer request.',
        );
      }

      this.orderPolicy.assertNoPaidOrInvoicedItems(
        session.orderItems,
        'Cannot cancel an order session that contains paid or invoiced items.',
      );
      this.orderPolicy.assertNoProcessedItems(
        session.orderItems,
        'Cannot cancel session. Some items are already cooking or served. Please cancel them individually first.',
      );

      await tx.orderItem.updateMany({
        where: {
          orderSessionId: id,
          isPaid: false,
          invoiceId: null,
        },
        data: {
          serveStatus: ServeStatus.CANCELLED,
        },
      });

      const sessionUpdate = await tx.orderSession.updateMany({
        where: { id, sessionStatus: SessionStatus.ACTIVE },
        data: {
          sessionStatus: SessionStatus.CANCELLED,
        },
      });

      if (sessionUpdate.count !== 1) {
        throw new ConflictException(
          'Order session was changed by another operation. Please refresh and try again.',
        );
      }

      const itemIds = session.orderItems
        .filter((item) => item.serveStatus !== ServeStatus.CANCELLED)
        .map((item) => item.id);
      await this.inventoryConsumption.releaseReservations(tx, itemIds);
      await this.printing.cancelKitchenItems(tx, itemIds, employeeId, reason);

      if (session.tableId) {
        await tx.diningTable.updateMany({
          where: { id: session.tableId },
          data: { status: TableStatus.EMPTY },
        });
      }

      const updatedSession = await tx.orderSession.findUnique({
        where: { id },
        include: this.orderSessionInclude,
      });

      if (!updatedSession) {
        throw new NotFoundException(`Order session with ID ${id} not found.`);
      }

      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'ORDER_SESSION_CANCELLED',
          details: { orderSessionId: id, tableId: session.tableId, reason },
        },
      });
      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.SESSION_CANCELLED,
        'OrderSession',
        updatedSession.id,
        {
          ...this.createEventBase([updatedSession.tableId]),
          sessionId: updatedSession.id,
          tableId: updatedSession.tableId,
        },
      );

      return updatedSession;
    });

    return updatedSession;
  }

  async transferTable(
    { sourceOrderSessionId, fromTableId, toTableId }: TransferDiningTableDto,
    employeeId: string,
  ) {
    const result = await this.runSerializableTransaction(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const fromTable = await tx.diningTable.findUnique({
        where: { id: fromTableId, deletedAt: null },
      });

      if (!fromTable) {
        throw new NotFoundException(
          `Dining table with ID ${fromTableId} not found.`,
        );
      }

      const toTable = await tx.diningTable.findUnique({
        where: { id: toTableId, deletedAt: null },
      });

      if (!toTable) {
        throw new NotFoundException(
          `Dining table with ID ${toTableId} not found.`,
        );
      }

      if (toTable.status !== TableStatus.EMPTY) {
        throw new BadRequestException(
          `Target table '${toTable.name}' is currently ${toTable.status}.`,
        );
      }

      const activeSession = await tx.orderSession.findFirst({
        where: {
          id: sourceOrderSessionId,
          tableId: fromTableId,
          sessionStatus: SessionStatus.ACTIVE,
        },
      });

      if (!activeSession) {
        throw new ConflictException(
          'Source session changed. Refresh the table before transferring.',
        );
      }

      const existingDestinationSession = await tx.orderSession.findFirst({
        where: {
          tableId: toTableId,
          sessionStatus: SessionStatus.ACTIVE,
        },
      });

      if (existingDestinationSession) {
        throw new ConflictException(
          `Dining table '${toTable.name}' already has an active order session.`,
        );
      }

      const claimedDestinationTable = await tx.diningTable.updateMany({
        where: {
          id: toTableId,
          deletedAt: null,
          status: TableStatus.EMPTY,
          reservations: { none: reservationCheckInWindow(new Date()) },
        },
        data: { status: TableStatus.OCCUPIED },
      });

      if (claimedDestinationTable.count !== 1) {
        throw new ConflictException({
          code: 'DINING_TABLE_UNAVAILABLE',
          message: `Table '${toTable.name}' is occupied or held for a reservation.`,
        });
      }

      const sessionUpdate = await tx.orderSession.updateMany({
        where: {
          id: activeSession.id,
          tableId: fromTableId,
          sessionStatus: SessionStatus.ACTIVE,
        },
        data: { tableId: toTableId },
      });

      if (sessionUpdate.count !== 1) {
        throw new ConflictException(
          'Order session was moved or closed by another operation. Please refresh and try again.',
        );
      }

      await tx.diningTable.updateMany({
        where: { id: fromTableId, status: TableStatus.OCCUPIED },
        data: { status: TableStatus.EMPTY },
      });

      const movedItems = await tx.orderItem.findMany({
        where: { orderSessionId: activeSession.id },
        select: { id: true },
      });
      await this.printing.moveKitchenItems(tx, {
        employeeId,
        destinationSessionId: activeSession.id,
        destinationTableName: toTable.name,
        orderItemIds: movedItems.map(({ id }) => id),
      });

      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'ORDER_TABLE_TRANSFERRED',
          details: { orderSessionId: activeSession.id, fromTableId, toTableId },
        },
      });
      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.SESSION_TABLE_TRANSFERRED,
        'OrderSession',
        activeSession.id,
        {
          ...this.createEventBase([fromTableId, toTableId]),
          sessionId: activeSession.id,
          fromTableId,
          toTableId,
        },
      );

      return {
        response: this.success('Table transferred successfully.'),
        sessionId: activeSession.id,
      };
    });

    this.logger.log(
      `Session ${result.sessionId} transferred from ${fromTableId} to ${toTableId}`,
    );

    return result.response;
  }

  async mergeTables(
    {
      sourceTableIds,
      destinationTableId,
      sourceOrderSessionIds,
      destinationOrderSessionId,
    }: MergeDiningTableDto,
    employeeId: string,
  ) {
    const uniqueSourceTableIds = [...new Set(sourceTableIds)];

    const result = await this.runSerializableTransaction(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const targetSession = await tx.orderSession.findFirst({
        where: {
          id: destinationOrderSessionId,
          tableId: destinationTableId,
          sessionStatus: SessionStatus.ACTIVE,
        },
        include: {
          table: { select: { name: true } },
          orderItems: {
            select: {
              isPaid: true,
              invoiceId: true,
            },
          },
        },
      });

      if (!targetSession) {
        throw new ConflictException(
          'Destination session changed. Refresh the tables before merging.',
        );
      }

      const sourceSessions = await tx.orderSession.findMany({
        where: {
          id: { in: sourceOrderSessionIds },
          tableId: { in: uniqueSourceTableIds },
          sessionStatus: SessionStatus.ACTIVE,
        },
        include: {
          orderItems: {
            select: {
              id: true,
              isPaid: true,
              invoiceId: true,
            },
          },
        },
      });

      if (sourceSessions.length !== uniqueSourceTableIds.length) {
        throw new ConflictException(
          'Source sessions changed. Refresh the tables before merging.',
        );
      }

      const sourceSessionIds = sourceSessions.map((session) => session.id);
      const involvedItems = [
        ...targetSession.orderItems,
        ...sourceSessions.flatMap((session) => session.orderItems),
      ];

      this.orderPolicy.assertNoPaidOrInvoicedItems(
        involvedItems,
        'Cannot merge tables when any involved session contains paid or invoiced items.',
      );
      if (!targetSession.table) {
        throw new ConflictException('Destination table no longer exists.');
      }

      await tx.orderItem.updateMany({
        where: {
          orderSessionId: { in: sourceSessionIds },
          isPaid: false,
          invoiceId: null,
        },
        data: { orderSessionId: targetSession.id },
      });

      const sessionUpdate = await tx.orderSession.updateMany({
        where: {
          id: { in: sourceSessionIds },
          sessionStatus: SessionStatus.ACTIVE,
        },
        data: { sessionStatus: SessionStatus.COMPLETED },
      });

      if (sessionUpdate.count !== sourceSessionIds.length) {
        throw new ConflictException(
          'One or more source sessions were changed by another operation. Please refresh and try again.',
        );
      }

      await tx.diningTable.updateMany({
        where: { id: { in: uniqueSourceTableIds } },
        data: { status: TableStatus.EMPTY },
      });

      await this.printing.moveKitchenItems(tx, {
        employeeId,
        destinationSessionId: targetSession.id,
        destinationTableName: targetSession.table.name,
        orderItemIds: sourceSessions.flatMap((session) =>
          session.orderItems.map(({ id }) => id),
        ),
      });

      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'ORDER_TABLES_MERGED',
          details: {
            targetSessionId: targetSession.id,
            destinationTableId,
            sourceSessionIds,
            sourceTableIds: uniqueSourceTableIds,
          },
        },
      });
      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.SESSIONS_MERGED,
        'OrderSession',
        targetSession.id,
        {
          ...this.createEventBase([
            ...uniqueSourceTableIds,
            destinationTableId,
          ]),
          targetSessionId: targetSession.id,
          destinationTableId,
          sourceSessionIds,
          sourceTableIds: uniqueSourceTableIds,
        },
      );

      return {
        response: this.success('Tables merged successfully.'),
        targetSessionId: targetSession.id,
        sourceSessionIds,
      };
    });

    this.logger.log(
      `Merged sessions [${result.sourceSessionIds.join(', ')}] into ${result.targetSessionId}`,
    );

    return result.response;
  }

  async splitTable(
    {
      sourceOrderSessionId,
      destinationTableId,
      itemsToMove,
    }: SplitOrderSessionDto,
    employeeId: string,
  ) {
    const orderItemIds = itemsToMove.map((item) => item.orderItemId);
    const uniqueOrderItemIds = [...new Set(orderItemIds)];

    if (uniqueOrderItemIds.length !== orderItemIds.length) {
      throw new BadRequestException('Duplicate order items are not allowed.');
    }

    const result = await this.runSerializableTransaction(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const destTable = await tx.diningTable.findUnique({
        where: { id: destinationTableId, deletedAt: null },
      });

      if (!destTable) {
        throw new NotFoundException(
          `Dining table with ID ${destinationTableId} not found.`,
        );
      }

      if (destTable.status !== TableStatus.EMPTY) {
        throw new BadRequestException('Destination table is not available.');
      }

      const sourceSession = await tx.orderSession.findUnique({
        where: { id: sourceOrderSessionId },
        include: { onlineOrderRequest: { select: { id: true } } },
      });

      if (
        !sourceSession ||
        sourceSession.sessionStatus !== SessionStatus.ACTIVE
      ) {
        throw new BadRequestException(
          'Source session is not active or does not exist.',
        );
      }

      if (sourceSession.onlineOrderRequest)
        throw new ConflictException(
          'Accepted online orders cannot be split into another session.',
        );
      const existingDestinationSession = await tx.orderSession.findFirst({
        where: {
          tableId: destinationTableId,
          sessionStatus: SessionStatus.ACTIVE,
        },
      });

      if (existingDestinationSession) {
        throw new ConflictException(
          'Destination table already has an active order session.',
        );
      }

      const dbItems = (await tx.orderItem.findMany({
        where: {
          id: { in: uniqueOrderItemIds },
        },
      })) as SplittableOrderItem[];

      if (dbItems.length !== uniqueOrderItemIds.length) {
        throw new NotFoundException('One or more order items were not found.');
      }

      const dbItemsById = new Map(dbItems.map((item) => [item.id, item]));

      for (const payloadItem of itemsToMove) {
        const dbItem = dbItemsById.get(payloadItem.orderItemId);

        if (!dbItem) {
          throw new NotFoundException(
            `Item ${payloadItem.orderItemId} not found.`,
          );
        }

        if (dbItem.orderSessionId !== sourceOrderSessionId) {
          throw new BadRequestException(
            `Item ${payloadItem.orderItemId} does not belong to the source session.`,
          );
        }

        if (dbItem.isPaid || dbItem.invoiceId) {
          throw new BadRequestException(
            'Cannot split a paid or invoiced order item.',
          );
        }

        if (dbItem.serveStatus === ServeStatus.CANCELLED) {
          throw new BadRequestException('Cannot split a cancelled order item.');
        }

        if (dbItem.quantity !== payloadItem.expectedOriginalQuantity) {
          throw new ConflictException(
            `Data sync error for item ${dbItem.menuItemId}. Expected ${payloadItem.expectedOriginalQuantity} but found ${dbItem.quantity}. Please refresh the POS screen.`,
          );
        }

        if (payloadItem.quantityToMove > dbItem.quantity) {
          throw new BadRequestException(
            'Cannot move more items than originally ordered.',
          );
        }

        if (
          payloadItem.quantityToMove < dbItem.quantity &&
          dbItem.serveStatus !== ServeStatus.PENDING
        ) {
          throw new BadRequestException(
            'Processed order items can only be moved as a whole line.',
          );
        }
      }

      const claimedDestinationTable = await tx.diningTable.updateMany({
        where: {
          id: destinationTableId,
          deletedAt: null,
          status: TableStatus.EMPTY,
          reservations: { none: reservationCheckInWindow(new Date()) },
        },
        data: { status: TableStatus.OCCUPIED },
      });

      if (claimedDestinationTable.count !== 1) {
        throw new ConflictException({
          code: 'DINING_TABLE_UNAVAILABLE',
          message: 'Destination table is occupied or held for a reservation.',
        });
      }

      const newDestSession = await tx.orderSession.create({
        data: {
          tableId: destinationTableId,
          sessionStatus: SessionStatus.ACTIVE,
          employeeId: sourceSession.employeeId,
          shiftId: sourceSession.shiftId,
        },
      });

      const printMoves: KitchenPrintSplit['moves'] = [];
      const wholeItemIds: string[] = [];
      for (const payloadItem of itemsToMove) {
        const dbItem = dbItemsById.get(payloadItem.orderItemId);

        if (!dbItem) continue;

        if (payloadItem.quantityToMove === dbItem.quantity) {
          const moveResult = await tx.orderItem.updateMany({
            where: {
              id: dbItem.id,
              orderSessionId: sourceOrderSessionId,
              quantity: payloadItem.expectedOriginalQuantity,
              isPaid: false,
              invoiceId: null,
              serveStatus: dbItem.serveStatus,
            },
            data: { orderSessionId: newDestSession.id },
          });

          if (moveResult.count !== 1) {
            throw new ConflictException(
              `Item ${dbItem.id} was changed by another operation. Please refresh and try again.`,
            );
          }
          wholeItemIds.push(dbItem.id);
        } else {
          const quantityUpdate = await tx.orderItem.updateMany({
            where: {
              id: dbItem.id,
              orderSessionId: sourceOrderSessionId,
              quantity: payloadItem.expectedOriginalQuantity,
              isPaid: false,
              invoiceId: null,
              serveStatus: dbItem.serveStatus,
            },
            data: { quantity: dbItem.quantity - payloadItem.quantityToMove },
          });

          if (quantityUpdate.count !== 1) {
            throw new ConflictException(
              `Item ${dbItem.id} was changed by another operation. Please refresh and try again.`,
            );
          }

          const movedItem = await tx.orderItem.create({
            data: {
              orderSessionId: newDestSession.id,
              menuItemId: dbItem.menuItemId,
              quantity: payloadItem.quantityToMove,
              priceAtTime: dbItem.priceAtTime,
              note: dbItem.note,
              selectedOptions: readSelectedOptions(dbItem.selectedOptions),
              recipeSnapshottedAt: dbItem.recipeSnapshottedAt,
              serveStatus: dbItem.serveStatus,
            },
            select: { id: true },
          });
          printMoves.push({
            orderItemId: dbItem.id,
            movedOrderItemId: movedItem.id,
            originalQuantity: dbItem.quantity,
            quantityToMove: payloadItem.quantityToMove,
          });

          if (dbItem.recipeSnapshottedAt) {
            const recipe = await tx.orderItemRecipeIngredient.findMany({
              where: { orderItemId: dbItem.id },
              select: { inventoryItemId: true, quantityPerItem: true },
            });
            if (recipe.length > 0) {
              await tx.orderItemRecipeIngredient.createMany({
                data: recipe.map((ingredient) => ({
                  orderItemId: movedItem.id,
                  ...ingredient,
                })),
              });
            }
          }

          const ticketItem = await tx.kitchenTicketItem.findUnique({
            where: { orderItemId: dbItem.id },
          });
          if (ticketItem) {
            await tx.kitchenTicketItem.update({
              where: { id: ticketItem.id },
              data: {
                quantity: dbItem.quantity - payloadItem.quantityToMove,
              },
            });
            await tx.kitchenTicketItem.create({
              data: {
                ticketId: ticketItem.ticketId,
                orderItemId: movedItem.id,
                itemName: ticketItem.itemName,
                quantity: payloadItem.quantityToMove,
                note: ticketItem.note,
                selectedOptions: readSelectedOptions(
                  ticketItem.selectedOptions,
                ),
              },
            });
          }
        }
      }

      await this.printing.splitKitchenItems(tx, {
        employeeId,
        destinationSessionId: newDestSession.id,
        destinationTableName: destTable.name,
        moves: printMoves,
      });
      await this.printing.moveKitchenItems(tx, {
        employeeId,
        destinationSessionId: newDestSession.id,
        destinationTableName: destTable.name,
        orderItemIds: wholeItemIds,
      });
      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'ORDER_TABLE_SPLIT',
          details: {
            sourceSessionId: sourceSession.id,
            newSessionId: newDestSession.id,
            sourceTableId: sourceSession.tableId,
            destinationTableId,
            itemsToMove,
          },
        },
      });
      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.SESSION_SPLIT,
        'OrderSession',
        sourceSession.id,
        {
          ...this.createEventBase([sourceSession.tableId, destinationTableId]),
          sourceSessionId: sourceSession.id,
          newSessionId: newDestSession.id,
          sourceTableId: sourceSession.tableId,
          destinationTableId,
        },
      );

      return {
        response: this.success('Table split successfully.'),
        sourceSessionId: sourceSession.id,
        sourceTableId: sourceSession.tableId,
        newSessionId: newDestSession.id,
      };
    });

    this.logger.log(
      `Split items from session ${result.sourceSessionId} to new session ${result.newSessionId}`,
    );

    return result.response;
  }

  async completeSession(id: string, employeeId: string) {
    return this.runSerializableTransaction(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const session = await tx.orderSession.findUnique({
        where: { id },
        select: {
          tableId: true,
          sessionStatus: true,
          orderItems: { select: { isPaid: true, serveStatus: true } },
        },
      });
      if (!session) throw new NotFoundException('Order session not found.');
      if (!session.tableId) {
        throw new ConflictException(
          'Only dine-in sessions can release a table.',
        );
      }
      if (session.sessionStatus === SessionStatus.COMPLETED) {
        return this.success('Order session already completed.');
      }
      if (
        session.sessionStatus !== SessionStatus.ACTIVE ||
        session.orderItems.some(
          (item) =>
            item.serveStatus !== ServeStatus.CANCELLED &&
            (!item.isPaid || item.serveStatus !== ServeStatus.SERVED),
        )
      ) {
        throw new ConflictException({
          code: 'ORDER_SESSION_NOT_COMPLETE',
          message:
            'All non-cancelled items must be paid and served before releasing the table.',
        });
      }
      const updated = await tx.orderSession.updateMany({
        where: { id, sessionStatus: SessionStatus.ACTIVE },
        data: { sessionStatus: SessionStatus.COMPLETED },
      });
      const table = await tx.diningTable.updateMany({
        where: { id: session.tableId, status: TableStatus.OCCUPIED },
        data: { status: TableStatus.EMPTY },
      });
      if (updated.count !== 1 || table.count !== 1) {
        throw new ConflictException(
          'Session or table changed. Refresh before retrying.',
        );
      }
      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'ORDER_SESSION_COMPLETED',
          details: { orderSessionId: id, tableId: session.tableId },
        },
      });
      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.SESSION_COMPLETED,
        'OrderSession',
        id,
        {
          ...this.createEventBase([session.tableId]),
          sessionId: id,
          tableId: session.tableId,
        },
      );
      return this.success('Order session completed and table released.');
    });
  }

  async clearTable(
    tableId: string,
    expectedOrderSessionId: string | null,
    employeeId: string,
    reason: string,
  ) {
    const result = await this.runSerializableTransaction(async (tx) => {
      await assertActiveEmployee(tx, employeeId);
      const table = await tx.diningTable.findUnique({
        where: { id: tableId },
      });

      if (!table) {
        throw new NotFoundException(
          `Dining table with ID ${tableId} not found.`,
        );
      }

      const activeSession = await tx.orderSession.findFirst({
        where: { tableId, sessionStatus: SessionStatus.ACTIVE },
        include: { orderItems: true },
      });

      if ((activeSession?.id ?? null) !== expectedOrderSessionId) {
        throw new ConflictException(
          'Table session changed. Refresh before clearing.',
        );
      }

      if (activeSession) {
        this.orderPolicy.assertNoPaidOrInvoicedItems(
          activeSession.orderItems,
          'Cannot clear table because it contains paid or invoiced items.',
        );
        this.orderPolicy.assertNoProcessedItems(
          activeSession.orderItems,
          'Cannot clear table. Some items are already cooking or served. Please cancel them individually first.',
        );

        await tx.orderItem.updateMany({
          where: {
            orderSessionId: activeSession.id,
            isPaid: false,
            invoiceId: null,
          },
          data: { serveStatus: ServeStatus.CANCELLED },
        });

        const sessionUpdate = await tx.orderSession.updateMany({
          where: {
            id: activeSession.id,
            sessionStatus: SessionStatus.ACTIVE,
          },
          data: { sessionStatus: SessionStatus.CANCELLED },
        });

        if (sessionUpdate.count !== 1) {
          throw new ConflictException(
            'Order session was changed by another operation. Please refresh and try again.',
          );
        }
        const itemIds = activeSession.orderItems
          .filter((item) => item.serveStatus !== ServeStatus.CANCELLED)
          .map((item) => item.id);
        await this.inventoryConsumption.releaseReservations(tx, itemIds);
        await this.printing.cancelKitchenItems(tx, itemIds, employeeId, reason);
      }

      await tx.diningTable.updateMany({
        where: { id: tableId },
        data: { status: TableStatus.EMPTY },
      });

      await tx.actionLog.create({
        data: {
          employeeId,
          actionType: 'ORDER_TABLE_CLEARED',
          details: {
            tableId,
            cancelledSessionId: activeSession?.id ?? null,
            reason,
          },
        },
      });
      await this.enqueueOrderEvent(
        tx,
        ORDER_EVENTS.TABLE_CLEARED,
        'DiningTable',
        tableId,
        {
          ...this.createEventBase([tableId]),
          tableId,
          cancelledSessionId: activeSession?.id ?? null,
        },
      );

      return {
        response: this.success('Table cleared and session cancelled.'),
        cancelledSessionId: activeSession?.id ?? null,
      };
    });

    return result.response;
  }

  private enqueueOrderEvent<K extends keyof OrderEventPayloadMap>(
    tx: ExtendedPrismaTransactionClient,
    eventName: K,
    aggregateType: string,
    aggregateId: string,
    payload: OrderEventPayloadMap[K],
  ) {
    return this.outbox.enqueue(tx, {
      topic: 'order',
      eventName,
      aggregateType,
      aggregateId,
      payload,
    });
  }
}
