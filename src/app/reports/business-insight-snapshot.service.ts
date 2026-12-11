import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  PRISMA_SERVICE_TOKEN,
  type ExtendedPrismaClient,
} from '../../common/prisma/prisma.service';
import type { BusinessInsightSnapshot } from '../../common/types';
import { queryProfitability } from './profitability.query';
import { queryInsightBreakdown } from './business-insight-breakdown.query';

@Injectable()
export class BusinessInsightSnapshotService {
  constructor(
    @Inject(PRISMA_SERVICE_TOKEN) private readonly prisma: ExtendedPrismaClient,
  ) {}

  async capture(from: string, to: string): Promise<BusinessInsightSnapshot> {
    const period = { from: new Date(from), to: new Date(to) };
    const duration = period.to.getTime() - period.from.getTime();
    const previousDay = duration < 86_400_000;
    const offset = previousDay ? 86_400_000 : duration;
    const previous = {
      from: new Date(period.from.getTime() - offset),
      to: new Date(period.to.getTime() - offset),
    };
    const asOf = new Date();
    return this.prisma.$transaction(
      async (tx) => {
        const current = await queryProfitability(tx, period, asOf);
        const prior = await queryProfitability(tx, previous, asOf);
        const breakdown = await queryInsightBreakdown(tx, period, previous);
        const definitions = [
          ['paidInvoiceCount', 'Hóa đơn đã thanh toán', 'COUNT'],
          ['grossSales', 'Doanh số trước giảm giá', 'VND'],
          ['discountAmount', 'Giảm giá', 'VND'],
          ['refundCount', 'Giao dịch hoàn tiền thành công', 'COUNT'],
          ['refundAmount', 'Tiền đã hoàn', 'VND'],
          ['netReceipts', 'Thực thu sau hoàn tiền', 'VND'],
          [
            'estimatedNetSalesExTax',
            'Doanh thu thuần ước tính chưa VAT',
            'VND',
          ],
          ['ingredientCost', 'Chi phí nguyên liệu đã chế biến', 'VND'],
          ['wasteCost', 'Chi phí hao hụt', 'VND'],
          ['estimatedGrossProfit', 'Lợi nhuận gộp ước tính', 'VND'],
          ['soldItemCount', 'Số dòng món đã bán', 'COUNT'],
          ['itemsWithCostSnapshot', 'Dòng món có dữ liệu chi phí', 'COUNT'],
          ['zeroCostSnapshotCount', 'Dòng món có chi phí bằng 0', 'COUNT'],
        ] as const;
        return {
          schemaVersion: 2,
          asOf: asOf.toISOString(),
          currentPeriod: {
            from: period.from.toISOString(),
            to: period.to.toISOString(),
          },
          comparisonPeriod: {
            from: previous.from.toISOString(),
            to: previous.to.toISOString(),
          },
          timeZone: 'Asia/Ho_Chi_Minh',
          comparisonBasis: previousDay
            ? 'PREVIOUS_DAY_SAME_WINDOW'
            : 'PREVIOUS_EQUAL_DURATION',
          basis: {
            sales: 'INVOICE_CREATED_AT',
            refunds: 'COHORT_REFUNDS_AS_OF_SNAPSHOT',
            waste: 'WASTE_CREATED_AT',
          },
          metrics: [
            ...definitions.map(([key, label, unit]) => ({
              key,
              label,
              unit,
              value: String(current[key]),
              previousValue: String(prior[key]),
            })),
            ...breakdown,
          ],
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: 2_000,
        timeout: 10_000,
      },
    );
  }
}
