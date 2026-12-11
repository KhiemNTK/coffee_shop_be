import { createHash, createHmac, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { ConflictException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RecommendationsService } from './recommendations.service';
import {
  PUBLIC_MENU_SELECT,
  PUBLIC_MENU_WHERE,
} from '../menu/public-menu-query';

const disabledGemini = {
  isEnabled: () => false,
  dailyRequestLimit: () => 20,
  choose: () => Promise.resolve(null),
} as never;
const JWT_SECRET = 'recommendation-unit-test-secret';
const testConfig = new ConfigService({ JWT_SECRET });
const createService = (
  prisma: unknown,
  gemini: unknown = disabledGemini,
  throttleStorage = {
    increment: jest.fn().mockResolvedValue({ totalHits: 1, isBlocked: false }),
  },
) =>
  new RecommendationsService(
    prisma as never,
    gemini as never,
    testConfig,
    throttleStorage,
  );
const clientFor = (variant: 'CONTROL' | 'TREATMENT') => {
  while (true) {
    const id = randomUUID();
    const assignment = createHmac('sha256', JWT_SECRET)
      .update(`recommendation-variant:${id}`)
      .digest()[0];
    if ((assignment % 2 === 0 ? 'CONTROL' : 'TREATMENT') === variant) return id;
  }
};

describe('Recommendation public contract', () => {
  it('preserves the stack of a background failure for the production logger', async () => {
    jest.useFakeTimers();
    const service = createService({});
    const error = new Error('Refresh unavailable');
    const refresh = jest
      .spyOn(service, 'refreshPairs')
      .mockRejectedValue(error);
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    try {
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(log).toHaveBeenCalledWith(
        'Recommendation pair refresh failed.',
        error.stack,
      );
    } finally {
      service.onModuleDestroy();
      refresh.mockRestore();
      log.mockRestore();
      jest.useRealTimers();
    }
  });
  it('returns current public options in candidate order without leaking recipes', async () => {
    const item = {
      id: 'candidate',
      name: 'Cake',
      price: new Prisma.Decimal('12000.25'),
      category: { id: 'category', name: 'Food' },
      optionGroups: [
        {
          id: 'group',
          name: 'Size',
          minSelected: 1,
          maxSelected: 1,
          options: [
            {
              id: 'option',
              name: 'Large',
              priceDelta: new Prisma.Decimal('3000.50'),
            },
          ],
        },
      ],
    };
    const prisma = {
      orderSession: {
        findUnique: jest.fn().mockResolvedValue({
          sessionStatus: 'ACTIVE',
          orderItems: [{ menuItemId: 'anchor' }],
        }),
      },
      menuItemRecommendationPair: {
        findMany: jest.fn().mockResolvedValue([
          { candidateId: 'unavailable', support: 5, anchor: { name: 'Latte' } },
          { candidateId: 'candidate', support: 3, anchor: { name: 'Latte' } },
        ]),
      },
      menuItem: { findMany: jest.fn().mockResolvedValue([item]) },
      menuItemIngredient: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = createService(prisma);
    expect(await service.recommendPos('session')).toEqual({
      recommendations: [
        {
          ...item,
          menuItemId: item.id,
          price: '12000.25',
          reason: { type: 'CO_PURCHASE', itemName: 'Latte' },
        },
      ],
    });
    expect(prisma.menuItem.findMany).toHaveBeenLastCalledWith({
      where: { ...PUBLIC_MENU_WHERE, id: { in: ['candidate'] } },
      select: PUBLIC_MENU_SELECT,
    });
    expect(PUBLIC_MENU_SELECT).not.toHaveProperty('ingredients');
    expect(
      PUBLIC_MENU_SELECT.optionGroups.select.options.select,
    ).not.toHaveProperty('ingredients');
  });
});

describe('Recommendation available stock', () => {
  const item = (id: string) => ({
    id,
    name: id,
    price: new Prisma.Decimal(10000),
  });
  const ingredient = (
    id: string,
    stock: string,
    reserved: string,
    deletedAt: Date | null = null,
  ) => ({
    menuItemId: id,
    quantity: new Prisma.Decimal('0.02'),
    inventoryItem: {
      stock: new Prisma.Decimal(stock),
      reservedStock: new Prisma.Decimal(reserved),
      deletedAt,
      category: { deletedAt: null },
      unit: { deletedAt: null },
    },
  });

  it('filters before limiting, using available stock and active ingredients in bounded batches', async () => {
    const ids = ['reserved', 'deleted', 'low', 'next', 'untracked'];
    const ingredients = [
      ingredient('reserved', '5', '5'),
      ingredient('deleted', '5', '0', new Date()),
      ingredient('low', '0.01', '0'),
      ingredient('next', '0.02', '0'),
    ];
    const prisma = {
      orderSession: {
        findUnique: jest.fn().mockResolvedValue({
          sessionStatus: 'ACTIVE',
          orderItems: [{ menuItemId: 'anchor' }],
        }),
      },
      menuItemRecommendationPair: {
        findMany: jest.fn().mockResolvedValue(
          ids.map((candidateId, i) => ({
            candidateId,
            support: 10 - i,
            anchor: { name: 'Latte' },
          })),
        ),
      },
      menuItem: {
        findMany: jest
          .fn()
          .mockImplementation(({ where }) =>
            Promise.resolve(
              ids.filter((id) => where.id.in.includes(id)).map(item),
            ),
          ),
      },
      menuItemIngredient: {
        findMany: jest.fn().mockResolvedValue(ingredients),
      },
    };
    const result = await createService(prisma).recommendPos('session');
    expect(result.recommendations.map((value) => value.id)).toEqual([
      'next',
      'untracked',
    ]);
    expect(prisma.menuItemIngredient.findMany).toHaveBeenCalledTimes(2);
    expect(result.recommendations[0]).not.toHaveProperty('inventoryItem');
  });

  it('rechecks stock for a previously recorded online exposure without changing its cohort', async () => {
    const prisma = {
      menuItem: { findMany: jest.fn().mockResolvedValue([item('anchor')]) },
      recommendationExposure: {
        findUnique: jest.fn().mockResolvedValue({
          variant: 'TREATMENT',
          candidateIds: ['anchor'],
        }),
      },
      menuItemIngredient: {
        findMany: jest.fn().mockResolvedValue([ingredient('anchor', '1', '1')]),
      },
    };
    const result = await createService(prisma).recommendOnline({
      clientRequestId: 'request',
      menuItemIds: ['anchor'],
    });
    expect(result).toEqual({
      variant: 'TREATMENT',
      source: 'MARKET_BASKET',
      recommendations: [],
    });
  });
});

describe('Online recommendation exposure concurrency', () => {
  const onlineItem = (id: string) => ({
    id,
    name: id,
    price: new Prisma.Decimal(10_000),
    description: null,
  });
  const basketHash = createHash('sha256')
    .update(JSON.stringify(['anchor']))
    .digest('hex');

  it('rejects a concurrent request ID replayed with another basket', async () => {
    const clientRequestId = clientFor('TREATMENT');
    const existing = {
      clientRequestId,
      basketHash: 'f'.repeat(64),
      variant: 'TREATMENT',
      candidateIds: ['candidate'],
      geminiStatus: 'NOT_ATTEMPTED',
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      onlineOrderRequest: { findUnique: jest.fn() },
      recommendationExposure: {
        findUnique: jest.fn().mockResolvedValue(existing),
        create: jest.fn(),
        count: jest.fn(),
      },
    };
    const prisma = {
      menuItem: {
        findMany: jest.fn((args: { where: { id: { in: string[] } } }) =>
          Promise.resolve([onlineItem(args.where.id.in[0])]),
        ),
      },
      menuItemRecommendationPair: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { candidateId: 'candidate', support: 5, anchor: { name: 'Latte' } },
          ]),
      },
      menuItemIngredient: { findMany: jest.fn().mockResolvedValue([]) },
      recommendationExposure: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const gemini = {
      isEnabled: () => true,
      dailyRequestLimit: () => 20,
      choose: jest.fn(),
    };
    const storage = {
      increment: jest
        .fn()
        .mockResolvedValue({ totalHits: 1, isBlocked: false }),
    };

    await expect(
      createService(prisma, gemini as never, storage).recommendOnline(
        { clientRequestId, menuItemIds: ['anchor'] },
        '203.0.113.10',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.recommendationExposure.create).not.toHaveBeenCalled();
    expect(gemini.choose).not.toHaveBeenCalled();
  });

  it('keeps the deterministic fallback when the IP budget is exhausted', async () => {
    const clientRequestId = clientFor('TREATMENT');
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      onlineOrderRequest: { findUnique: jest.fn().mockResolvedValue(null) },
      recommendationExposure: {
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn((args: { data: Record<string, unknown> }) =>
          Promise.resolve(args.data),
        ),
      },
    };
    const prisma = {
      menuItem: {
        findMany: jest.fn((args: { where: { id: { in: string[] } } }) =>
          Promise.resolve([onlineItem(args.where.id.in[0])]),
        ),
      },
      menuItemRecommendationPair: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { candidateId: 'candidate', support: 5, anchor: { name: 'Latte' } },
          ]),
      },
      menuItemIngredient: { findMany: jest.fn().mockResolvedValue([]) },
      recommendationExposure: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const gemini = {
      isEnabled: () => true,
      dailyRequestLimit: () => 20,
      choose: jest.fn(),
    };
    const storage = {
      increment: jest.fn().mockResolvedValue({ totalHits: 6, isBlocked: true }),
    };

    const result = await createService(prisma, gemini, storage).recommendOnline(
      { clientRequestId, menuItemIds: ['anchor'] },
      '203.0.113.10',
    );

    expect(tx.recommendationExposure.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        candidateIds: ['candidate'],
        geminiStatus: 'NOT_ATTEMPTED',
      }),
    });
    expect(result).toMatchObject({
      variant: 'TREATMENT',
      source: 'MARKET_BASKET',
    });
    expect(gemini.choose).not.toHaveBeenCalled();
    expect(storage.increment.mock.calls[0]?.[0]).not.toContain('203.0.113.10');
    expect(storage.increment).toHaveBeenCalledWith(
      expect.stringContaining('gemini-recommendation-ip:'),
      24 * 60 * 60 * 1000,
      5,
      1_000,
      'gemini-recommendation-ip',
    );
  });
});

describe('Recommendation refund semantics', () => {
  it('trains on paid and partially refunded invoices, excluding cancelled lines', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      menuItemRecommendationPair: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      recommendationExposure: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const prisma = {
      $transaction: jest.fn(
        (callback: (client: typeof tx) => Promise<boolean>) => callback(tx),
      ),
    };
    const service = createService(prisma);

    expect(await service.refreshPairs(true)).toBe(true);

    const sql = tx.$executeRaw.mock.calls[0][0].join(' ');
    expect(sql).toContain(
      `i."paymentStatus" IN ('PAID', 'PARTIALLY_REFUNDED')`,
    );
    expect(sql).not.toContain(`'REFUNDED'`);
    expect(sql).toContain(`oi."serveStatus" <> 'CANCELLED'`);
    expect(sql).toContain('SELECT DISTINCT oi."invoiceId", oi."menuItemId"');
  });

  it('keeps purchase counts separate from net revenue and uses it for averages', async () => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          variant: 'TREATMENT',
          assignments: 4n,
          offersWithCandidates: 4n,
          requests: 3n,
          paidOrders: 3n,
          attachedOrders: 2n,
          revenue: new Prisma.Decimal('50000.25'),
        },
      ]),
    };
    const service = createService(prisma);
    const report = await service.getExperiment(
      new Date(Date.now() - 60_000),
      new Date(),
    );

    expect(report.variants).toEqual([
      {
        variant: 'CONTROL',
        assignments: 0,
        offersWithCandidates: 0,
        requests: 0,
        paidOrders: 0,
        attachedOrders: 0,
        revenue: '0.00',
        paidConversionRate: 0,
        attachedPaidOrderRate: 0,
        revenuePerAssignment: '0.00',
        averageOrderValue: '0.00',
      },
      {
        variant: 'TREATMENT',
        assignments: 4,
        offersWithCandidates: 4,
        requests: 3,
        paidOrders: 3,
        attachedOrders: 2,
        revenue: '50000.25',
        paidConversionRate: 0.75,
        attachedPaidOrderRate: 2 / 3,
        revenuePerAssignment: '12500.06',
        averageOrderValue: '16666.75',
      },
    ]);

    const sql = prisma.$queryRaw.mock.calls[0][0].sql;
    expect(sql).toContain('FROM "CashRefund"');
    expect(
      sql.match(
        /i\."paymentStatus" IN \('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'\)/g,
      ),
    ).toHaveLength(2);
    expect(sql).toContain(`oi."serveStatus" <> 'CANCELLED'`);
    expect(sql).toContain(`e."candidateIds" ? oi."menuItemId"`);
    expect(sql).toContain(`pr."status" = 'SUCCEEDED'`);
    expect(sql).toContain(`pa."id" = pr."paymentAttemptId"`);
    expect(sql).toContain(`pr."invoiceId" = i."id"`);
    expect(sql).toContain(`i."totalAmount" - COALESCE(refunds."amount", 0)`);
  });

  it('retains conversion and purchase attachment when net receipts are zero', async () => {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          variant: 'TREATMENT',
          assignments: 1n,
          offersWithCandidates: 1n,
          requests: 1n,
          paidOrders: 1n,
          attachedOrders: 1n,
          revenue: new Prisma.Decimal(0),
        },
      ]),
    };
    const service = createService(prisma);
    const report = await service.getExperiment(
      new Date(Date.now() - 60_000),
      new Date(),
    );

    expect(report.variants[1]).toMatchObject({
      paidOrders: 1,
      attachedOrders: 1,
      revenue: '0.00',
      paidConversionRate: 1,
      attachedPaidOrderRate: 1,
      revenuePerAssignment: '0.00',
      averageOrderValue: '0.00',
    });
  });
});
