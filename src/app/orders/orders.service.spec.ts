import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { OrdersService } from './orders.service';
import { TakeawayService } from './takeaway.service';
import { PRISMA_SERVICE_TOKEN } from '../../common/prisma/prisma.service';
import { OutboxService } from '../durable/outbox.service';
import { IdempotencyService } from '../durable/idempotency.service';
import {
  Prisma,
  PaymentStatus,
  ServeStatus,
  SessionStatus,
  TableStatus,
} from '@prisma/client';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { OrderPolicyService } from './order-policy.service';
import { InventoryConsumptionService } from '../inventory/services/inventory-consumption.service';
import { CashierShiftLedgerService } from '../cashier-shifts/cashier-shift-ledger.service';
import { KitchenRoutingService } from '../kitchen/kitchen-routing.service';
import { PrintingService } from '../printing/printing.service';
import { PaginationUtilService } from '../../common/utils/pagination-util/pagination-util.service';

describe('OrdersService', () => {
  let service: OrdersService;
  let takeaway: TakeawayService;
  let prisma: any;
  let tx: any;
  let outbox: { enqueue: jest.Mock };
  let idempotency: { execute: jest.Mock };
  let inventoryConsumption: {
    consumeOrderItem: jest.Mock;
    recordWaste: jest.Mock;
    reserveSession: jest.Mock;
    releaseReservations: jest.Mock;
  };
  let cashierShiftLedger: { findOpenShiftId: jest.Mock };
  let kitchenRouting: { createTickets: jest.Mock };
  let printing: {
    cancelKitchenItems: jest.Mock;
    splitKitchenItems: jest.Mock;
    moveKitchenItems: jest.Mock;
  };

  describe('completeSession', () => {
    beforeEach(() => {
      tx.orderSession.findUnique.mockResolvedValue({
        tableId: 'table-id',
        sessionStatus: SessionStatus.ACTIVE,
        orderItems: [{ isPaid: true, serveStatus: ServeStatus.SERVED }],
      });
      tx.orderSession.updateMany.mockResolvedValue({ count: 1 });
      tx.diningTable.updateMany.mockResolvedValue({ count: 1 });
    });

    it('releases a paid and served table with transactional audit and outbox', async () => {
      await service.completeSession('session-id', 'employee-id');
      expect(tx.diningTable.updateMany).toHaveBeenCalledWith({
        where: { id: 'table-id', status: TableStatus.OCCUPIED },
        data: { status: TableStatus.EMPTY },
      });
      expect(tx.actionLog.create).toHaveBeenCalledTimes(1);
      expect(outbox.enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ eventName: 'order.session.completed' }),
      );
    });

    it.each([
      { isPaid: false, serveStatus: ServeStatus.SERVED },
      { isPaid: true, serveStatus: ServeStatus.COOKING },
      { isPaid: true, serveStatus: ServeStatus.READY },
    ])(
      'rejects unfinished item %j without changing the table',
      async (item) => {
        tx.orderSession.findUnique.mockResolvedValue({
          tableId: 'table-id',
          sessionStatus: SessionStatus.ACTIVE,
          orderItems: [item],
        });
        await expect(
          service.completeSession('session-id', 'employee-id'),
        ).rejects.toThrow(ConflictException);
        expect(tx.diningTable.updateMany).not.toHaveBeenCalled();
      },
    );

    it('does not release a reused table when the old completion is replayed', async () => {
      tx.orderSession.findUnique.mockResolvedValue({
        tableId: 'table-id',
        sessionStatus: SessionStatus.COMPLETED,
      });
      await service.completeSession('session-id', 'employee-id');
      expect(tx.diningTable.updateMany).not.toHaveBeenCalled();
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('rejects cancellation, takeaway, and concurrent table changes', async () => {
      tx.orderSession.findUnique.mockResolvedValueOnce({
        tableId: 'table-id',
        sessionStatus: SessionStatus.CANCELLED,
      });
      await expect(
        service.completeSession('session-id', 'employee-id'),
      ).rejects.toThrow(ConflictException);
      tx.orderSession.findUnique.mockResolvedValueOnce({
        tableId: null,
        sessionStatus: SessionStatus.ACTIVE,
      });
      await expect(
        service.completeSession('session-id', 'employee-id'),
      ).rejects.toThrow(ConflictException);
      tx.diningTable.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.completeSession('session-id', 'employee-id'),
      ).rejects.toThrow(ConflictException);
      expect(tx.actionLog.create).not.toHaveBeenCalled();
    });
  });

  beforeEach(async () => {
    idempotency = { execute: jest.fn() };
    tx = {
      employee: {
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue({ id: 'employee-id' }),
      },
      cashierShift: {
        findUnique: jest.fn(),
      },
      diningTable: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn(),
      },
      reservation: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      orderSession: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      orderItem: {
        create: jest.fn(),
        createManyAndReturn: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      kitchenTicketItem: {
        findUnique: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
      },
      menuItem: {
        findMany: jest.fn(),
      },
      actionLog: {
        create: jest.fn(),
      },
      invoice: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      takeawayFeedback: {
        createMany: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        updateMany: jest.fn(),
      },
    };

    prisma = {
      $transaction: jest.fn((callback: (transactionClient: any) => unknown) =>
        callback(tx),
      ),
      orderSession: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
      },
      orderItem: {
        count: jest.fn(),
        findMany: jest.fn(),
      },
      invoice: { findUnique: jest.fn() },
      takeawayFeedback: {
        groupBy: jest.fn(),
        count: jest.fn(),
        findMany: jest.fn(),
      },
    };

    idempotency.execute.mockImplementation((_input, callback) => callback(tx));
    outbox = { enqueue: jest.fn() };
    inventoryConsumption = {
      consumeOrderItem: jest.fn().mockResolvedValue([]),
      recordWaste: jest.fn().mockResolvedValue([]),
      reserveSession: jest.fn().mockResolvedValue(undefined),
      releaseReservations: jest.fn().mockResolvedValue(undefined),
    };
    cashierShiftLedger = {
      findOpenShiftId: jest.fn().mockResolvedValue(null),
    };
    kitchenRouting = {
      createTickets: jest.fn().mockResolvedValue([]),
    };
    printing = {
      cancelKitchenItems: jest.fn(),
      splitKitchenItems: jest.fn(),
      moveKitchenItems: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        TakeawayService,
        {
          provide: PrintingService,
          useValue: printing,
        },
        { provide: IdempotencyService, useValue: idempotency },
        {
          provide: PRISMA_SERVICE_TOKEN,
          useValue: prisma,
        },
        {
          provide: OutboxService,
          useValue: outbox,
        },
        OrderPolicyService,
        {
          provide: InventoryConsumptionService,
          useValue: inventoryConsumption,
        },
        {
          provide: CashierShiftLedgerService,
          useValue: cashierShiftLedger,
        },
        {
          provide: KitchenRoutingService,
          useValue: kitchenRouting,
        },
        PaginationUtilService,
        {
          provide: ConfigService,
          useValue: {
            getOrThrow: jest
              .fn()
              .mockReturnValue('test-pickup-secret-at-least-32-chars'),
          },
        },
      ],
    }).compile();

    service = module.get<OrdersService>(OrdersService);
    takeaway = module.get(TakeawayService);
  });

  it('does not cancel an online session outside the online order workflow', async () => {
    tx.orderSession.findUnique.mockResolvedValue({
      id: 'session-id',
      sessionStatus: SessionStatus.ACTIVE,
      orderItems: [],
      onlineOrderRequest: { id: 'request-id' },
    });
    await expect(
      service.cancelSession('session-id', 'employee-id', 'Customer cancelled'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.orderSession.updateMany).not.toHaveBeenCalled();
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('reuses durable idempotency with trusted actor and session scope when submitting items', async () => {
    const items = [{ menuItemId: 'menu-item-id', quantity: 1 }];
    const snapshot = { id: 'session-id', orderItems: [] };
    idempotency.execute.mockResolvedValue(snapshot);

    await expect(
      service.addOrderItems(
        'session-id',
        {
          items,
          idempotencyKey: 'order-retry-key',
        },
        'employee-id',
      ),
    ).resolves.toBe(snapshot);
    expect(idempotency.execute).toHaveBeenCalledWith(
      {
        employeeId: 'employee-id',
        operation: 'orders.add-items',
        key: 'order-retry-key',
        request: { orderSessionId: 'session-id', items },
      },
      expect.any(Function),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects skipping directly from pending to served', async () => {
    tx.employee.findFirst.mockResolvedValue({ id: 'employee-id' });
    tx.orderItem.findUnique.mockResolvedValue({
      id: 'order-item-id',
      isPaid: false,
      invoiceId: null,
      serveStatus: ServeStatus.PENDING,
      orderSession: { sessionStatus: SessionStatus.ACTIVE },
    });

    await expect(
      service.updateItemStatus('order-item-id', 'employee-id', {
        serveStatus: ServeStatus.SERVED,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(inventoryConsumption.consumeOrderItem).not.toHaveBeenCalled();
  });

  it('does not bypass durable idempotency for an internal caller without a key or actor', async () => {
    const items = [{ menuItemId: 'menu-item-id', quantity: 1 }];
    await expect(
      service.addOrderItems('session-id', { items } as never, 'employee-id'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.addOrderItems(
        'session-id',
        { items, idempotencyKey: 'valid-retry-key' },
        undefined as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(idempotency.execute).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('consumes inventory once when an item starts cooking', async () => {
    const pendingItem = {
      id: 'order-item-id',
      menuItemId: 'menu-item-id',
      quantity: 2,
      isPaid: false,
      invoiceId: null,
      serveStatus: ServeStatus.PENDING,
      orderSessionId: 'session-id',
      orderSession: {
        sessionStatus: SessionStatus.ACTIVE,
        tableId: 'table-id',
      },
      menuItem: { id: 'menu-item-id', name: 'Latte' },
    };
    const movement = {
      inventoryItemId: 'inventory-id',
      transactionId: 'transaction-id',
      type: 'EXPORT',
      quantity: new Prisma.Decimal('0.5'),
      stockAfter: new Prisma.Decimal('9.5'),
    };
    tx.orderItem.findUnique
      .mockResolvedValueOnce(pendingItem)
      .mockResolvedValueOnce({
        ...pendingItem,
        serveStatus: ServeStatus.COOKING,
      });
    tx.orderItem.updateMany.mockResolvedValue({ count: 1 });
    inventoryConsumption.consumeOrderItem.mockResolvedValue([movement]);

    const result = await service.updateItemStatus(
      'order-item-id',
      'employee-id',
      { serveStatus: ServeStatus.COOKING },
    );

    expect(inventoryConsumption.consumeOrderItem).toHaveBeenCalledWith(
      tx,
      pendingItem,
    );
    expect(tx.actionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actionType: 'ORDER_ITEM_STATUS_UPDATED',
        }),
      }),
    );
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(result.serveStatus).toBe(ServeStatus.COOKING);
  });

  it('does not mutate status, consume stock or publish before scheduled release', async () => {
    tx.orderItem.findUnique.mockResolvedValue({
      id: 'order-item-id',
      serveStatus: ServeStatus.PENDING,
      orderSession: { sessionStatus: SessionStatus.ACTIVE, tableId: null },
      kitchenTicketItem: {
        ticket: { availableAt: new Date(Date.now() + 60_000) },
      },
    });
    await expect(
      service.updateItemStatus('order-item-id', 'employee-id', {
        serveStatus: ServeStatus.COOKING,
      }),
    ).rejects.toThrow('Scheduled preparation is not due yet.');
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(inventoryConsumption.consumeOrderItem).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('treats a repeated cooking status request as a no-op', async () => {
    const cookingItem = {
      id: 'order-item-id',
      menuItemId: 'menu-item-id',
      quantity: 1,
      isPaid: false,
      invoiceId: null,
      serveStatus: ServeStatus.COOKING,
      orderSessionId: 'session-id',
      orderSession: {
        sessionStatus: SessionStatus.ACTIVE,
        tableId: 'table-id',
      },
      menuItem: { id: 'menu-item-id', name: 'Latte' },
    };
    tx.orderItem.findUnique.mockResolvedValue(cookingItem);

    await expect(
      service.updateItemStatus('order-item-id', 'employee-id', {
        serveStatus: ServeStatus.COOKING,
      }),
    ).resolves.toEqual(cookingItem);

    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(inventoryConsumption.consumeOrderItem).not.toHaveBeenCalled();
    expect(tx.actionLog.create).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('marks a paid item READY after its session has completed', async () => {
    const item = {
      id: 'order-item-id',
      menuItemId: 'menu-item-id',
      quantity: 1,
      isPaid: true,
      invoiceId: 'invoice-id',
      serveStatus: ServeStatus.COOKING,
      orderSessionId: 'session-id',
      orderSession: {
        sessionStatus: SessionStatus.COMPLETED,
        tableId: null,
      },
    };
    tx.orderItem.findUnique
      .mockResolvedValueOnce(item)
      .mockResolvedValueOnce({ ...item, serveStatus: ServeStatus.READY });
    tx.orderItem.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.updateItemStatus(item.id, 'employee-id', {
      serveStatus: ServeStatus.READY,
    });

    expect(result.serveStatus).toBe(ServeStatus.READY);
    expect(tx.orderItem.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        serveStatus: ServeStatus.COOKING,
        orderSession: { is: { sessionStatus: SessionStatus.COMPLETED } },
      }),
      data: { serveStatus: ServeStatus.READY, readyAt: expect.any(Date) },
    });
    expect(inventoryConsumption.consumeOrderItem).not.toHaveBeenCalled();
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
  });

  it('rejects table delivery before the kitchen marks an item ready', async () => {
    const item = {
      id: 'order-item-id',
      isPaid: false,
      invoiceId: null,
      serveStatus: ServeStatus.COOKING,
      orderSessionId: 'session-id',
      orderSession: {
        sessionStatus: SessionStatus.ACTIVE,
        tableId: 'table-id',
      },
    };
    tx.orderItem.findUnique.mockResolvedValueOnce(item);

    await expect(
      service.updateItemStatus(item.id, 'employee-id', {
        serveStatus: ServeStatus.SERVED,
      }),
    ).rejects.toThrow('Table items must be ready before delivery.');
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(inventoryConsumption.consumeOrderItem).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'marks a dine-in item READY without delivering it (paid: %s)',
    async (isPaid) => {
      const item = {
        id: 'order-item-id',
        isPaid,
        invoiceId: isPaid ? 'invoice-id' : null,
        serveStatus: ServeStatus.COOKING,
        orderSessionId: 'session-id',
        orderSession: {
          sessionStatus: SessionStatus.ACTIVE,
          tableId: 'table-id',
        },
      };
      tx.orderItem.findUnique
        .mockResolvedValueOnce(item)
        .mockResolvedValueOnce({ ...item, serveStatus: ServeStatus.READY });
      tx.orderItem.updateMany.mockResolvedValue({ count: 1 });

      await expect(
        service.updateItemStatus('order-item-id', 'employee-id', {
          serveStatus: ServeStatus.READY,
        }),
      ).resolves.toMatchObject({ serveStatus: ServeStatus.READY });
      expect(tx.orderItem.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ serveStatus: ServeStatus.COOKING }),
        data: { serveStatus: ServeStatus.READY, readyAt: expect.any(Date) },
      });
      expect(inventoryConsumption.consumeOrderItem).not.toHaveBeenCalled();
      expect(outbox.enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          payload: expect.objectContaining({
            isServed: false,
            currentStatus: ServeStatus.READY,
            tableId: 'table-id',
          }),
        }),
      );
    },
  );

  it.each([false, true])(
    'delivers a READY table item only once (paid: %s)',
    async (isPaid) => {
      const item = {
        id: 'order-item-id',
        isPaid,
        invoiceId: isPaid ? 'invoice-id' : null,
        serveStatus: ServeStatus.READY,
        orderSessionId: 'session-id',
        orderSession: {
          sessionStatus: SessionStatus.ACTIVE,
          tableId: 'table-id',
        },
      };
      const delivered = { ...item, serveStatus: ServeStatus.SERVED };
      tx.orderItem.findUnique
        .mockResolvedValueOnce(item)
        .mockResolvedValue(delivered);
      tx.orderItem.updateMany.mockResolvedValue({ count: 1 });
      await service.handoffItem(item.id, 'employee-id');
      await service.handoffItem(item.id, 'employee-id');
      expect(tx.orderItem.updateMany).toHaveBeenCalledTimes(1);
      expect(inventoryConsumption.consumeOrderItem).not.toHaveBeenCalled();
      expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it('hands off a READY takeaway item without consuming inventory again', async () => {
    const item = {
      id: 'order-item-id',
      isPaid: true,
      invoiceId: 'invoice-id',
      serveStatus: ServeStatus.READY,
      orderSessionId: 'session-id',
      orderSession: {
        sessionStatus: SessionStatus.COMPLETED,
        tableId: null,
      },
    };
    tx.orderItem.findUnique
      .mockResolvedValueOnce(item)
      .mockResolvedValueOnce({ ...item, serveStatus: ServeStatus.SERVED });
    tx.orderItem.updateMany.mockResolvedValue({ count: 1 });

    await service.handoffItem(item.id, 'employee-id');

    expect(inventoryConsumption.consumeOrderItem).not.toHaveBeenCalled();
    expect(tx.orderItem.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ serveStatus: ServeStatus.READY }),
      data: { serveStatus: ServeStatus.SERVED },
    });
  });

  it('does not hand off an item that is still cooking', async () => {
    tx.orderItem.findUnique.mockResolvedValue({
      id: 'order-item-id',
      invoiceId: 'invoice-id',
      serveStatus: ServeStatus.COOKING,
      orderSession: {
        sessionStatus: SessionStatus.COMPLETED,
        tableId: null,
      },
    });

    await expect(
      service.handoffItem('order-item-id', 'employee-id'),
    ).rejects.toThrow('Order item is not ready for handoff.');
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
  });

  describe('takeaway pickup code', () => {
    const invoice = {
      createdAt: new Date(),
      paymentStatus: PaymentStatus.PAID as PaymentStatus,
      pickupCodeVersion: 0 as number | null,
      pickupCodeIssuedAt: null as Date | null,
      orderSession: { tableId: null, sessionStatus: SessionStatus.COMPLETED },
      orderItems: [
        {
          id: 'item-id',
          quantity: 1,
          serveStatus: ServeStatus.PENDING as ServeStatus,
          isPaid: true,
          menuItem: { name: 'Latte' },
        },
      ],
    };
    let currentInvoice: typeof invoice;

    beforeEach(() => {
      currentInvoice = { ...invoice };
      prisma.invoice.findUnique.mockImplementation(() =>
        Promise.resolve(currentInvoice),
      );
      tx.invoice.findUnique.mockImplementation(() =>
        Promise.resolve(currentInvoice),
      );
      tx.invoice.updateMany.mockImplementation(
        ({ data }: { data: Partial<typeof invoice> }) => {
          currentInvoice = { ...currentInvoice, ...data };
          return Promise.resolve({ count: 1 });
        },
      );
    });

    it('issues a stable code and exposes only paid takeaway status', async () => {
      const first = await takeaway.issuePickupCode('invoice-id', 'employee-id');
      const second = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      expect(first).toEqual(second);
      expect(currentInvoice.pickupCodeVersion).toBe(1);
      expect(tx.invoice.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.actionLog.create).toHaveBeenCalledWith({
        data: {
          employeeId: 'employee-id',
          actionType: 'PICKUP_CODE_ISSUED',
          details: { invoiceId: 'invoice-id' },
        },
      });
      expect(first.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
      await expect(
        takeaway.getPickupStatus('invoice-id', first.code),
      ).resolves.toEqual({
        invoiceId: 'invoice-id',
        status: 'PREPARING',
        expiresAt: first.expiresAt,
        feedback: null,
        items: [
          {
            id: 'item-id',
            name: 'Latte',
            quantity: 1,
            serveStatus: ServeStatus.PENDING,
          },
        ],
      });

      currentInvoice = {
        ...currentInvoice,
        orderItems: [
          { ...invoice.orderItems[0], serveStatus: ServeStatus.READY },
        ],
      };
      await expect(
        takeaway.getPickupStatus('invoice-id', first.code),
      ).resolves.toMatchObject({ status: 'READY' });
    });

    it('rejects a wrong code without changing business state', async () => {
      await expect(
        takeaway.getPickupStatus('invoice-id', 'A'.repeat(43)),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.invoice.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    });

    it.each([
      PaymentStatus.UNPAID,
      PaymentStatus.PARTIALLY_REFUNDED,
      PaymentStatus.REFUNDED,
      PaymentStatus.VOIDED,
    ])('does not issue a code for a %s invoice', async (paymentStatus) => {
      currentInvoice = { ...currentInvoice, paymentStatus };
      await expect(
        takeaway.issuePickupCode('invoice-id', 'employee-id'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(tx.invoice.updateMany).not.toHaveBeenCalled();
    });

    it('expires 72 hours after issuance and can issue a new code', async () => {
      const first = await takeaway.issuePickupCode('invoice-id', 'employee-id');
      currentInvoice = {
        ...currentInvoice,
        pickupCodeIssuedAt: new Date(Date.now() - 73 * 60 * 60 * 1000),
      };
      await expect(
        takeaway.getPickupStatus('invoice-id', first.code),
      ).rejects.toBeInstanceOf(NotFoundException);
      const second = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      expect(second.code).not.toBe(first.code);
      expect(currentInvoice.pickupCodeVersion).toBe(2);
    });

    it('keeps an unexpired legacy code until rotation', async () => {
      currentInvoice = {
        ...currentInvoice,
        pickupCodeVersion: null,
        pickupCodeIssuedAt: null,
      };
      const legacy = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      expect(tx.invoice.updateMany).not.toHaveBeenCalled();
      await expect(
        takeaway.getPickupStatus('invoice-id', legacy.code),
      ).resolves.toMatchObject({ status: 'PREPARING' });

      const rotated = await takeaway.rotatePickupCode(
        'invoice-id',
        legacy.code,
        'employee-id',
      );
      expect(rotated.code).not.toBe(legacy.code);
      await expect(
        takeaway.getPickupStatus('invoice-id', legacy.code),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        takeaway.getPickupStatus('invoice-id', rotated.code),
      ).resolves.toMatchObject({ status: 'PREPARING' });
    });

    it('rotates, revokes and reissues only the current code', async () => {
      const first = await takeaway.issuePickupCode('invoice-id', 'employee-id');
      const rotated = await takeaway.rotatePickupCode(
        'invoice-id',
        first.code,
        'employee-id',
      );
      expect(rotated.code).not.toBe(first.code);
      await expect(
        takeaway.rotatePickupCode('invoice-id', first.code, 'employee-id'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(currentInvoice.pickupCodeVersion).toBe(2);
      await expect(
        takeaway.getPickupStatus('invoice-id', first.code),
      ).rejects.toBeInstanceOf(NotFoundException);

      await expect(
        takeaway.revokePickupCode('invoice-id', rotated.code, 'employee-id'),
      ).resolves.toEqual({ revoked: true });
      await expect(
        takeaway.getPickupStatus('invoice-id', rotated.code),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        takeaway.revokePickupCode('invoice-id', rotated.code, 'employee-id'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tx.invoice.updateMany).toHaveBeenCalledTimes(3);

      const reissued = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      expect(reissued.code).not.toBe(rotated.code);
      expect(currentInvoice.pickupCodeVersion).toBe(4);
      expect(tx.actionLog.create).toHaveBeenCalledWith({
        data: {
          employeeId: 'employee-id',
          actionType: 'PICKUP_CODE_REVOKED',
          details: { invoiceId: 'invoice-id' },
        },
      });
    });

    it('does not issue a code for an inactive employee', async () => {
      tx.employee.findFirst.mockResolvedValue(null);
      await expect(
        takeaway.issuePickupCode('invoice-id', 'employee-id'),
      ).rejects.toThrow('Employee is inactive or not found.');
      expect(tx.invoice.findUnique).not.toHaveBeenCalled();
    });

    it('does not audit or return a code after a concurrent change', async () => {
      const { code } = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      tx.actionLog.create.mockClear();
      tx.invoice.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        takeaway.rotatePickupCode('invoice-id', code, 'employee-id'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tx.actionLog.create).not.toHaveBeenCalled();
    });

    it('hands off only a paid item from the matching invoice once', async () => {
      const { code } = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      tx.actionLog.create.mockClear();
      const item = {
        id: 'item-id',
        invoiceId: 'invoice-id',
        isPaid: true,
        serveStatus: ServeStatus.READY,
        orderSessionId: 'session-id',
        orderSession: {
          tableId: null,
          sessionStatus: SessionStatus.COMPLETED,
        },
        invoice: {
          paymentStatus: PaymentStatus.PAID,
          createdAt: invoice.createdAt,
          pickupCodeVersion: currentInvoice.pickupCodeVersion,
          pickupCodeIssuedAt: currentInvoice.pickupCodeIssuedAt,
        },
      };
      tx.orderItem.findUnique
        .mockResolvedValueOnce(item)
        .mockResolvedValueOnce({ ...item, serveStatus: ServeStatus.SERVED });
      tx.orderItem.updateMany.mockResolvedValue({ count: 1 });

      await service.handoffWithPickupCode(
        'invoice-id',
        code,
        'item-id',
        'employee-id',
      );
      expect(tx.orderItem.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          invoiceId: 'invoice-id',
          isPaid: true,
          invoice: {
            is: {
              paymentStatus: PaymentStatus.PAID,
              pickupCodeVersion: currentInvoice.pickupCodeVersion,
              pickupCodeIssuedAt: currentInvoice.pickupCodeIssuedAt,
            },
          },
        }),
        data: { serveStatus: ServeStatus.SERVED },
      });

      tx.orderItem.findUnique.mockResolvedValue({
        ...item,
        serveStatus: ServeStatus.SERVED,
      });
      await service.handoffWithPickupCode(
        'invoice-id',
        code,
        'item-id',
        'employee-id',
      );
      expect(tx.orderItem.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.actionLog.create).toHaveBeenCalledTimes(1);
      expect(tx.actionLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          details: expect.objectContaining({ pickupCodeVerified: true }),
        }),
      });
    });

    it('rejects a valid code paired with an item from another invoice', async () => {
      const { code } = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      tx.orderItem.findUnique.mockResolvedValue({
        id: 'item-id',
        invoiceId: 'another-invoice-id',
        isPaid: true,
        serveStatus: ServeStatus.READY,
        orderSession: {
          tableId: null,
          sessionStatus: SessionStatus.COMPLETED,
        },
        invoice: {
          paymentStatus: PaymentStatus.PAID,
          createdAt: invoice.createdAt,
          pickupCodeVersion: currentInvoice.pickupCodeVersion,
          pickupCodeIssuedAt: currentInvoice.pickupCodeIssuedAt,
        },
      });

      await expect(
        service.handoffWithPickupCode(
          'invoice-id',
          code,
          'item-id',
          'employee-id',
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    });

    it('rejects a refunded item even with a previously valid code', async () => {
      const { code } = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      tx.orderItem.findUnique.mockResolvedValue({
        id: 'item-id',
        invoiceId: 'invoice-id',
        isPaid: true,
        serveStatus: ServeStatus.READY,
        orderSession: {
          tableId: null,
          sessionStatus: SessionStatus.COMPLETED,
        },
        invoice: {
          paymentStatus: PaymentStatus.REFUNDED,
          createdAt: invoice.createdAt,
          pickupCodeVersion: currentInvoice.pickupCodeVersion,
          pickupCodeIssuedAt: currentInvoice.pickupCodeIssuedAt,
        },
      });

      await expect(
        service.handoffWithPickupCode(
          'invoice-id',
          code,
          'item-id',
          'employee-id',
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    });

    it('requires collection and a valid code before accepting feedback', async () => {
      const { code } = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      const input = { invoiceId: 'invoice-id', code, rating: 5 };
      await expect(
        takeaway.submitTakeawayFeedback(input),
      ).rejects.toBeInstanceOf(ConflictException);
      currentInvoice = {
        ...currentInvoice,
        orderItems: currentInvoice.orderItems.map((item) => ({
          ...item,
          serveStatus: ServeStatus.SERVED,
        })),
      };
      await expect(
        takeaway.submitTakeawayFeedback({ ...input, code: 'A'.repeat(43) }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(tx.takeawayFeedback.createMany).not.toHaveBeenCalled();
    });

    it('makes identical feedback retries idempotent and rejects changes', async () => {
      const { code } = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      currentInvoice = {
        ...currentInvoice,
        orderItems: currentInvoice.orderItems.map((item) => ({
          ...item,
          serveStatus: ServeStatus.SERVED,
        })),
      };
      const stored = {
        id: 'feedback-id',
        rating: 5,
        comment: 'Great',
        createdAt: new Date(),
      };
      tx.takeawayFeedback.createMany.mockResolvedValue({ count: 0 });
      tx.takeawayFeedback.findUniqueOrThrow.mockResolvedValue(stored);
      const input = {
        invoiceId: 'invoice-id',
        code,
        rating: 5,
        comment: ' Great ',
      };
      await expect(takeaway.submitTakeawayFeedback(input)).resolves.toEqual(
        stored,
      );
      await expect(takeaway.submitTakeawayFeedback(input)).resolves.toEqual(
        stored,
      );
      expect(tx.takeawayFeedback.createMany).toHaveBeenCalledWith({
        data: {
          invoiceId: 'invoice-id',
          rating: 5,
          comment: 'Great',
        },
        skipDuplicates: true,
      });
      await expect(
        takeaway.submitTakeawayFeedback({ ...input, rating: 1 }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('denies feedback after the invoice is refunded', async () => {
      const { code } = await takeaway.issuePickupCode(
        'invoice-id',
        'employee-id',
      );
      currentInvoice = {
        ...currentInvoice,
        paymentStatus: PaymentStatus.REFUNDED,
        orderItems: currentInvoice.orderItems.map((item) => ({
          ...item,
          serveStatus: ServeStatus.SERVED,
        })),
      };
      await expect(
        takeaway.submitTakeawayFeedback({
          invoiceId: 'invoice-id',
          code,
          rating: 5,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('summarizes ratings with one grouped query and lists minimal fields', async () => {
      prisma.takeawayFeedback.groupBy.mockResolvedValue([
        { rating: 4, _count: { _all: 1 } },
        { rating: 5, _count: { _all: 1 } },
      ]);
      const summary = await takeaway.getTakeawayFeedbackSummary({
        from: undefined,
        to: undefined,
      });
      expect(summary).toMatchObject({
        total: 2,
        averageRating: 4.5,
        ratings: [
          { rating: 1, count: 0 },
          { rating: 2, count: 0 },
          { rating: 3, count: 0 },
          { rating: 4, count: 1 },
          { rating: 5, count: 1 },
        ],
      });
      expect(prisma.takeawayFeedback.groupBy).toHaveBeenCalledTimes(1);

      prisma.takeawayFeedback.count.mockResolvedValue(1);
      prisma.takeawayFeedback.findMany.mockResolvedValue([
        { id: 'feedback-id' },
      ]);
      const list = await takeaway.getTakeawayFeedback({
        from: undefined,
        to: undefined,
        page: 1,
        itemPerPage: 20,
        rating: 5,
      });
      expect(list).toMatchObject({
        totalItems: 1,
        list: [{ id: 'feedback-id' }],
      });
      expect(prisma.takeawayFeedback.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ rating: 5 }),
          select: expect.objectContaining({
            invoice: { select: { invoiceNumber: true } },
          }),
        }),
      );
    });

    it('lists only unresolved low ratings oldest first', async () => {
      prisma.takeawayFeedback.count.mockResolvedValue(1);
      prisma.takeawayFeedback.findMany.mockResolvedValue([
        { id: 'feedback-id' },
      ]);
      const page = await takeaway.getOpenTakeawayFeedbackCases({
        page: 1,
        itemPerPage: 20,
      });
      expect(page).toMatchObject({
        totalItems: 1,
        list: [{ id: 'feedback-id' }],
      });
      expect(prisma.takeawayFeedback.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { rating: { lte: 2 }, resolvedAt: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      );
    });

    it('resolves low feedback once with an audit entry and idempotent retry', async () => {
      const stored = {
        id: 'feedback-id',
        invoiceId: 'invoice-id',
        rating: 1,
        resolvedAt: null as Date | null,
        resolutionNote: null as string | null,
        resolvedById: null as string | null,
      };
      tx.takeawayFeedback.findUnique.mockImplementation(() => ({ ...stored }));
      tx.takeawayFeedback.updateMany.mockImplementation(({ data }: any) => {
        Object.assign(stored, data);
        return { count: 1 };
      });
      const input = {
        resolutionNote: 'Discussed at closing shift',
        customerReply: 'We contacted you and resolved the preparation issue.',
      };
      const resolved = await takeaway.resolveTakeawayFeedback(
        stored.id,
        'employee-id',
        input,
      );
      expect(resolved).toMatchObject({
        id: stored.id,
        resolvedById: 'employee-id',
        resolutionNote: input.resolutionNote,
        customerReply: input.customerReply,
      });
      expect(tx.actionLog.create).toHaveBeenCalledWith({
        data: {
          employeeId: 'employee-id',
          actionType: 'TAKEAWAY_FEEDBACK_RESOLVED',
          details: { feedbackId: stored.id, invoiceId: stored.invoiceId },
        },
      });
      await expect(
        takeaway.resolveTakeawayFeedback(stored.id, 'employee-id', input),
      ).resolves.toEqual(resolved);
      expect(tx.takeawayFeedback.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.actionLog.create).toHaveBeenCalledTimes(1);
      await expect(
        takeaway.resolveTakeawayFeedback(stored.id, 'employee-id', {
          ...input,
          customerReply: 'A different public commitment',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        takeaway.resolveTakeawayFeedback(stored.id, 'employee-id', {
          resolutionNote: 'Different reason',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects missing, high-rated, inactive, and concurrently resolved feedback', async () => {
      tx.takeawayFeedback.findUnique.mockResolvedValue(null);
      await expect(
        takeaway.resolveTakeawayFeedback('missing', 'employee-id', {
          resolutionNote: 'Checked',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      tx.takeawayFeedback.findUnique.mockResolvedValue({
        id: 'feedback-id',
        rating: 5,
        resolvedAt: null,
      });
      await expect(
        takeaway.resolveTakeawayFeedback('feedback-id', 'employee-id', {
          resolutionNote: 'Checked',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      tx.takeawayFeedback.findUnique.mockResolvedValue({
        id: 'feedback-id',
        invoiceId: 'invoice-id',
        rating: 1,
        resolvedAt: null,
      });
      tx.takeawayFeedback.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        takeaway.resolveTakeawayFeedback('feedback-id', 'employee-id', {
          resolutionNote: 'Checked',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(tx.actionLog.create).not.toHaveBeenCalled();
      tx.employee.findFirst.mockResolvedValue(null);
      await expect(
        takeaway.resolveTakeawayFeedback('feedback-id', 'employee-id', {
          resolutionNote: 'Checked',
        }),
      ).rejects.toThrow('Employee is inactive or not found.');
    });
  });

  it('lists READY non-online items for staff handoff with ticket numbers', async () => {
    const readyAt = new Date();
    prisma.orderItem.count.mockResolvedValue(1);
    prisma.orderItem.findMany.mockResolvedValue([
      {
        id: 'order-item-id',
        quantity: 2,
        readyAt,
        orderSessionId: 'session-id',
        orderSession: { table: null },
        menuItem: { name: 'Latte' },
        kitchenTicketItem: {
          ticket: { sequence: 42, station: { code: 'BAR' } },
        },
      },
    ]);

    const page = await service.getHandoffItems({
      page: 1,
      itemPerPage: 20,
    });

    expect(prisma.orderItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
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
        },
        take: 20,
      }),
    );
    expect(page.list[0]).toMatchObject({
      id: 'order-item-id',
      ticketNumber: 'BAR-42',
      readyAt,
    });
    expect(page.list[0]).not.toHaveProperty('kitchenTicketItem');
  });

  it('rejects cancelling one original online-order line without changing stock or waste', async () => {
    tx.orderItem.findUnique.mockResolvedValue({
      id: 'item-id',
      serveStatus: ServeStatus.READY,
      isPaid: false,
      invoiceId: null,
      orderSession: {
        sessionStatus: SessionStatus.ACTIVE,
        onlineOrderRequest: { id: 'request-id' },
      },
    });
    await expect(
      service.cancelItem('item-id', 'employee-id', { reason: 'Wrong drink' }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'ONLINE_ORDER_PICKUP_REQUIRED' },
    });
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(inventoryConsumption.recordWaste).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('rejects cancelling a paid order item', async () => {
    tx.orderItem.findUnique.mockResolvedValue({
      id: 'order-item-id',
      isPaid: true,
      invoiceId: null,
      serveStatus: ServeStatus.PENDING,
      orderSessionId: 'session-id',
      orderSession: {
        sessionStatus: SessionStatus.ACTIVE,
        tableId: 'table-id',
      },
    });

    await expect(
      service.cancelItem('order-item-id', 'employee-id', {
        reason: 'Wrong item',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('requires a reason before cancelling a prepared item', async () => {
    tx.orderItem.findUnique.mockResolvedValue({
      id: 'order-item-id',
      isPaid: false,
      invoiceId: null,
      serveStatus: ServeStatus.COOKING,
      orderSessionId: 'session-id',
      orderSession: {
        sessionStatus: SessionStatus.ACTIVE,
        tableId: 'table-id',
      },
    });

    await expect(
      service.cancelItem('order-item-id', 'employee-id', {}),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(inventoryConsumption.recordWaste).not.toHaveBeenCalled();
  });

  it('records waste when cancelling a prepared item', async () => {
    const cookingItem = {
      id: 'order-item-id',
      isPaid: false,
      invoiceId: null,
      note: null,
      serveStatus: ServeStatus.COOKING,
      orderSessionId: 'session-id',
      orderSession: {
        sessionStatus: SessionStatus.ACTIVE,
        tableId: 'table-id',
      },
    };
    tx.orderItem.findUnique
      .mockResolvedValueOnce(cookingItem)
      .mockResolvedValueOnce({
        ...cookingItem,
        serveStatus: ServeStatus.CANCELLED,
      });
    tx.orderItem.updateMany.mockResolvedValue({ count: 1 });
    inventoryConsumption.recordWaste.mockResolvedValue([
      {
        id: 'waste-id',
        inventoryItemId: 'inventory-id',
        quantity: new Prisma.Decimal('0.5'),
      },
    ]);

    await service.cancelItem('order-item-id', 'employee-id', {
      reason: 'Customer changed order',
    });

    expect(inventoryConsumption.recordWaste).toHaveBeenCalledWith(tx, {
      orderItemId: 'order-item-id',
      employeeId: 'employee-id',
      reason: 'Customer changed order',
    });
    expect(printing.cancelKitchenItems).toHaveBeenCalledWith(
      tx,
      ['order-item-id'],
      'employee-id',
      'Customer changed order',
    );
    expect(tx.actionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionType: 'ORDER_ITEM_CANCELLED' }),
      }),
    );
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
  });

  it('only adds active and available menu items to an order', async () => {
    tx.orderSession.findUnique.mockResolvedValue({
      id: 'session-id',
      sessionStatus: SessionStatus.ACTIVE,
    });
    tx.menuItem.findMany.mockResolvedValue([]);

    await expect(
      service.addOrderItems(
        'session-id',
        {
          idempotencyKey: 'unavailable-menu-key',
          items: [{ menuItemId: 'menu-item-id', quantity: 1 }],
        },
        'employee-id',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(tx.menuItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ['menu-item-id'] },
          deletedAt: null,
          isAvailable: true,
        }),
      }),
    );
    expect(tx.orderItem.createManyAndReturn).not.toHaveBeenCalled();
  });

  it('stores new-ticket station and release snapshots in the same order outbox transaction', async () => {
    const availableAt = new Date(Date.now() + 60_000);
    tx.orderSession.findUnique.mockResolvedValue({
      id: 'session-id',
      tableId: 'table-id',
      sessionStatus: SessionStatus.ACTIVE,
    });
    tx.menuItem.findMany.mockResolvedValue([
      {
        id: 'menu-item-id',
        name: 'Coffee',
        price: new Prisma.Decimal(25000),
        ingredients: [],
        optionGroups: [],
      },
    ]);
    tx.orderItem.createManyAndReturn.mockResolvedValue([
      {
        id: 'item-id',
        menuItemId: 'menu-item-id',
        quantity: 1,
        selectedOptions: [],
      },
    ]);
    kitchenRouting.createTickets.mockResolvedValue([
      { id: 'ticket-id', stationId: 'station-id', availableAt },
    ]);
    await service.addOrderItems(
      'session-id',
      {
        idempotencyKey: 'new-ticket-key',
        items: [{ menuItemId: 'menu-item-id', quantity: 1 }],
      },
      'employee-id',
    );
    expect(outbox.enqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventName: 'order.items.added',
        payload: expect.objectContaining({
          kitchenTicketIds: ['ticket-id'],
          newTickets: [
            { stationId: 'station-id', availableAt: availableAt.toISOString() },
          ],
        }),
      }),
    );
  });

  it('does not open a session when the table cannot be claimed', async () => {
    tx.employee.findUnique.mockResolvedValue({ id: 'employee-id' });
    tx.diningTable.findFirst.mockResolvedValue({
      id: 'table-id',
      name: 'A1',
      status: TableStatus.EMPTY,
    });
    tx.diningTable.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.openSession(
        {
          tableId: 'table-id',
          employeeId: 'employee-id',
          guestCount: 2,
        },
        'open-key',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.orderSession.create).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('attaches the employee open shift without accepting a client shift ID', async () => {
    cashierShiftLedger.findOpenShiftId.mockResolvedValue('shift-id');
    tx.orderSession.create.mockImplementation(({ data }: any) => ({
      id: 'session-id',
      ...data,
    }));

    await service.openSession(
      {
        employeeId: 'employee-id',
        guestCount: 1,
      },
      'open-key',
    );

    expect(cashierShiftLedger.findOpenShiftId).toHaveBeenCalledWith(
      tx,
      'employee-id',
    );
    expect(tx.orderSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ shiftId: 'shift-id' }),
      }),
    );
  });

  it('opens through the existing idempotency transaction with a canonical payload', async () => {
    const session = {
      id: 'session-id',
      tableId: 'table-id',
      employeeId: 'employee-id',
      shiftId: null,
    };

    tx.employee.findUnique.mockResolvedValue({ id: 'employee-id' });
    tx.diningTable.findFirst.mockResolvedValue({
      id: 'table-id',
      name: 'A1',
      status: TableStatus.EMPTY,
    });
    tx.diningTable.updateMany.mockResolvedValue({ count: 1 });
    tx.orderSession.findFirst.mockResolvedValue(null);
    tx.orderSession.create.mockResolvedValue(session);

    await expect(
      service.openSession(
        {
          tableId: 'table-id',
          employeeId: 'employee-id',
          guestCount: 2,
        },
        'open-key',
      ),
    ).resolves.toEqual(session);

    expect(idempotency.execute).toHaveBeenCalledWith(
      {
        employeeId: 'employee-id',
        operation: 'orders.sessions.open',
        key: 'open-key',
        request: { tableId: 'table-id', guestCount: 2 },
      },
      expect.any(Function),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
  });

  it('checks in a reservation and opens its order session atomically', async () => {
    const session = {
      id: 'session-id',
      tableId: 'table-id',
      employeeId: 'employee-id',
      shiftId: null,
    };
    tx.reservation.findUnique.mockResolvedValue({
      id: 1,
      tableId: 'table-id',
      guestCount: 3,
      startsAt: new Date(Date.now() + 5 * 60 * 1000),
      endsAt: new Date(Date.now() + 65 * 60 * 1000),
      status: 'PENDING',
      orderSessionId: null,
      table: { id: 'table-id', name: 'A1', status: TableStatus.EMPTY },
    });
    tx.diningTable.findFirst.mockResolvedValue({
      id: 'table-id',
      name: 'A1',
      status: TableStatus.EMPTY,
    });
    tx.diningTable.updateMany.mockResolvedValue({ count: 1 });
    tx.orderSession.create.mockResolvedValue(session);
    tx.reservation.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.checkInReservation(1, 'employee-id');

    expect(result.orderSession).toBe(session);
    expect(tx.reservation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'ARRIVED',
          orderSessionId: 'session-id',
        }),
      }),
    );
    expect(tx.actionLog.create).toHaveBeenCalledTimes(1);
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
  });

  it('rejects merging sessions that contain paid items', async () => {
    tx.orderSession.findFirst.mockResolvedValue({
      id: 'target-session-id',
      orderItems: [],
    });
    tx.orderSession.findMany.mockResolvedValue([
      {
        id: 'source-session-id',
        orderItems: [{ isPaid: true, invoiceId: null }],
      },
    ]);

    await expect(
      service.mergeTables(
        {
          sourceTableIds: ['source-table-id'],
          destinationTableId: 'destination-table-id',
          sourceOrderSessionIds: ['source-session-id'],
          destinationOrderSessionId: 'target-session-id',
        },
        'employee-id',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(tx.orderSession.updateMany).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('does not transfer a newer customer from a reused source table', async () => {
    tx.diningTable.findUnique
      .mockResolvedValueOnce({ id: 'source-table', name: 'A1' })
      .mockResolvedValueOnce({
        id: 'target-table',
        name: 'A2',
        status: TableStatus.EMPTY,
      });
    tx.orderSession.findFirst.mockResolvedValue(null);
    await expect(
      service.transferTable(
        {
          fromTableId: 'source-table',
          toTableId: 'target-table',
          sourceOrderSessionId: 'old-session',
        },
        'employee-id',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.orderSession.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'old-session',
        tableId: 'source-table',
        sessionStatus: SessionStatus.ACTIVE,
      },
    });
    expect(tx.diningTable.updateMany).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('does not merge into a newer destination session', async () => {
    tx.orderSession.findFirst.mockResolvedValue(null);
    await expect(
      service.mergeTables(
        {
          sourceTableIds: ['A1'],
          destinationTableId: 'A2',
          sourceOrderSessionIds: ['source'],
          destinationOrderSessionId: 'old-target',
        },
        'employee-id',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.orderSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'old-target',
          tableId: 'A2',
          sessionStatus: SessionStatus.ACTIVE,
        },
      }),
    );
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
  });

  it('does not cancel a newer customer when clearing a reused table', async () => {
    tx.diningTable.findUnique.mockResolvedValue({ id: 'table-id' });
    tx.orderSession.findFirst.mockResolvedValue({
      id: 'new-session',
      orderItems: [],
    });
    await expect(
      service.clearTable(
        'table-id',
        'old-session',
        'employee-id',
        'Customer cancelled',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.clearTable('table-id', null, 'employee-id', 'Customer cancelled'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.orderItem.updateMany).not.toHaveBeenCalled();
    expect(tx.orderSession.updateMany).not.toHaveBeenCalled();
    expect(tx.diningTable.updateMany).not.toHaveBeenCalled();
  });

  it('clears kitchen print jobs and releases reservations before publishing a cleared table', async () => {
    tx.diningTable.findUnique.mockResolvedValue({ id: 'table-id' });
    tx.orderSession.findFirst.mockResolvedValue({
      id: 'session-id',
      orderItems: [
        { id: 'pending', serveStatus: ServeStatus.PENDING, isPaid: false },
        { id: 'cancelled', serveStatus: ServeStatus.CANCELLED, isPaid: false },
      ],
    });
    tx.orderSession.updateMany.mockResolvedValue({ count: 1 });
    await service.clearTable(
      'table-id',
      'session-id',
      'employee-id',
      'Customer left',
    );
    expect(inventoryConsumption.releaseReservations).toHaveBeenCalledWith(tx, [
      'pending',
    ]);
    expect(printing.cancelKitchenItems).toHaveBeenCalledWith(
      tx,
      ['pending'],
      'employee-id',
      'Customer left',
    );
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
  });

  it('rejects splitting an item that does not belong to the source session', async () => {
    tx.diningTable.findUnique.mockResolvedValue({
      id: 'destination-table-id',
      status: TableStatus.EMPTY,
    });
    tx.orderSession.findUnique.mockResolvedValue({
      id: 'source-session-id',
      employeeId: 'employee-id',
      shiftId: 'shift-id',
      sessionStatus: SessionStatus.ACTIVE,
    });
    tx.orderSession.findFirst.mockResolvedValue(null);
    tx.orderItem.findMany.mockResolvedValue([
      {
        id: 'order-item-id',
        orderSessionId: 'another-session-id',
        isPaid: false,
        invoiceId: null,
        serveStatus: ServeStatus.PENDING,
        quantity: 2,
      },
    ]);

    await expect(
      service.splitTable(
        {
          sourceOrderSessionId: 'source-session-id',
          destinationTableId: 'destination-table-id',
          itemsToMove: [
            {
              orderItemId: 'order-item-id',
              quantityToMove: 1,
              expectedOriginalQuantity: 2,
            },
          ],
        },
        'employee-id',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.diningTable.updateMany).not.toHaveBeenCalled();
    expect(tx.orderSession.create).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('rejects partially splitting a processed item', async () => {
    tx.diningTable.findUnique.mockResolvedValue({
      id: 'destination-table-id',
      status: TableStatus.EMPTY,
    });
    tx.orderSession.findUnique.mockResolvedValue({
      id: 'source-session-id',
      employeeId: 'employee-id',
      shiftId: 'shift-id',
      sessionStatus: SessionStatus.ACTIVE,
    });
    tx.orderSession.findFirst.mockResolvedValue(null);
    tx.orderItem.findMany.mockResolvedValue([
      {
        id: 'order-item-id',
        menuItemId: 'menu-item-id',
        orderSessionId: 'source-session-id',
        isPaid: false,
        invoiceId: null,
        serveStatus: ServeStatus.COOKING,
        quantity: 2,
      },
    ]);

    await expect(
      service.splitTable(
        {
          sourceOrderSessionId: 'source-session-id',
          destinationTableId: 'destination-table-id',
          itemsToMove: [
            {
              orderItemId: 'order-item-id',
              quantityToMove: 1,
              expectedOriginalQuantity: 2,
            },
          ],
        },
        'employee-id',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.diningTable.updateMany).not.toHaveBeenCalled();
    expect(tx.orderSession.create).not.toHaveBeenCalled();
  });
});
