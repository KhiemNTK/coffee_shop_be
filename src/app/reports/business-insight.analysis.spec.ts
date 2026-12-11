import type { BusinessInsightSnapshot } from '../../common/types';
import { BusinessInsightAnalysisSchema } from './business-insight.schema';
import { buildBusinessInsightAnalysis } from './business-insight.analysis';

const snapshot: BusinessInsightSnapshot = {
  schemaVersion: 2,
  asOf: '2026-10-10T02:00:00Z',
  currentPeriod: { from: '2026-10-09T17:00:00Z', to: '2026-10-10T02:00:00Z' },
  comparisonPeriod: {
    from: '2026-10-08T17:00:00Z',
    to: '2026-10-09T02:00:00Z',
  },
  timeZone: 'Asia/Ho_Chi_Minh',
  comparisonBasis: 'PREVIOUS_DAY_SAME_WINDOW',
  basis: {
    sales: 'INVOICE_CREATED_AT',
    refunds: 'COHORT_REFUNDS_AS_OF_SNAPSHOT',
    waste: 'WASTE_CREATED_AT',
  },
  metrics: [
    {
      key: 'netReceipts',
      label: 'Thuc thu',
      unit: 'VND',
      value: '9007199254740992.01',
      previousValue: '9007199254740992.00',
    },
    {
      key: 'paidInvoiceCount',
      label: 'Hoa don',
      unit: 'COUNT',
      value: '10',
      previousValue: '10',
    },
    {
      key: 'estimatedGrossProfit',
      label: 'Loi nhuan gop',
      unit: 'VND',
      value: '-0.01',
      previousValue: '0.00',
    },
    {
      key: 'soldItemCount',
      label: 'Dong mon',
      unit: 'COUNT',
      value: '10',
      previousValue: '10',
    },
    {
      key: 'itemsWithCostSnapshot',
      label: 'Chi phi',
      unit: 'COUNT',
      value: '10',
      previousValue: '10',
    },
    {
      key: 'zeroCostSnapshotCount',
      label: 'Chi phi khong',
      unit: 'COUNT',
      value: '0',
      previousValue: '0',
    },
  ],
};

describe('deterministic business observations', () => {
  it('computes the receipts trend without floating-point rounding', () => {
    const result = buildBusinessInsightAnalysis(snapshot);
    expect(result.summary).toBe(
      'Thực thu sau hoàn tiền tăng so với kỳ so sánh.',
    );
    expect(result.findings[0].metricKeys).toContain('estimatedGrossProfit');
    expect(
      result.findings.every((finding) => finding.kind === 'OBSERVATION'),
    ).toBe(true);
    expect(BusinessInsightAnalysisSchema.safeParse(result).success).toBe(true);
  });

  it.each(['itemsWithCostSnapshot', 'zeroCostSnapshotCount'])(
    'does not claim profit efficiency when current or previous %s is unreliable',
    (key) => {
      const result = buildBusinessInsightAnalysis({
        ...snapshot,
        metrics: snapshot.metrics.map((metric) =>
          metric.key === key
            ? {
                ...metric,
                previousValue: key === 'itemsWithCostSnapshot' ? '9' : '1',
              }
            : metric,
        ),
      });
      expect(
        result.findings.some((finding) =>
          finding.metricKeys.includes('estimatedGrossProfit'),
        ),
      ).toBe(false);
      expect(result.limitations.join(' ')).toContain(
        'Dữ liệu chi phí còn thiếu hoặc có giá trị bằng 0',
      );
    },
  );

  it('keeps unverified model text out of the authoritative summary and observations', () => {
    const result = buildBusinessInsightAnalysis(snapshot, {
      findings: [
        {
          title: 'Gia thuyet',
          kind: 'HYPOTHESIS',
          detail: 'Co the nhu cau dang giam.',
          metricKeys: ['paidInvoiceCount'],
          action: 'Kiem tra nhu cau.',
        },
      ],
      limitations: ['Chua xac nhan nguyen nhan.'],
    });
    expect(result.summary).not.toContain('nhu cau');
    expect(result.summary).toBe(
      'Thực thu sau hoàn tiền tăng so với kỳ so sánh.',
    );
    expect(result.findings.at(-1)?.kind).toBe('HYPOTHESIS');
    expect(BusinessInsightAnalysisSchema.safeParse(result).success).toBe(true);
  });

  it('collapses an empty period to one observation with a next step', () => {
    const result = buildBusinessInsightAnalysis({
      ...snapshot,
      metrics: snapshot.metrics.map((metric) =>
        metric.key === 'paidInvoiceCount' ? { ...metric, value: '0' } : metric,
      ),
    });
    expect(result.summary).toBe('Kỳ này chưa có hóa đơn đã thanh toán.');
    expect(result.findings.map((finding) => finding.metricKeys)).toEqual([
      ['paidInvoiceCount'],
    ]);
    expect(BusinessInsightAnalysisSchema.safeParse(result).success).toBe(true);
  });

  it('uses the largest absolute category sales change and its quantity evidence', () => {
    const result = buildBusinessInsightAnalysis({
      ...snapshot,
      metrics: [
        ...snapshot.metrics,
        {
          key: 'category.tea.sales',
          label: 'Trà',
          unit: 'VND',
          value: '90',
          previousValue: '100',
        },
        {
          key: 'category.coffee.sales',
          label: 'Cà phê',
          unit: 'VND',
          value: '50',
          previousValue: '100',
        },
        {
          key: 'category.coffee.quantity',
          label: 'Cà phê',
          unit: 'COUNT',
          value: '2',
          previousValue: '4',
        },
      ],
    });
    expect(result.findings[1]).toMatchObject({
      kind: 'OBSERVATION',
      metricKeys: ['category.coffee.sales', 'category.coffee.quantity'],
    });
    expect(result.findings[1].detail).toContain('giảm so với kỳ so sánh');
  });
});
