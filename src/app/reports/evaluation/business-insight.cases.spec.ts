import { BUSINESS_INSIGHT_EVALUATION_CASES } from './business-insight.cases';
import { buildBusinessInsightAnalysis } from '../business-insight.analysis';
import { BusinessInsightAnalysisSchema } from '../business-insight.schema';

describe('business insight evaluation cases', () => {
  it.each(BUSINESS_INSIGHT_EVALUATION_CASES)(
    '$id preserves observations and cost safeguards',
    (scenario) => {
      const result = buildBusinessInsightAnalysis(scenario.snapshot);
      expect(BusinessInsightAnalysisSchema.safeParse(result).success).toBe(
        true,
      );
      expect(
        result.findings.every((finding) => finding.kind === 'OBSERVATION'),
      ).toBe(true);
      if (scenario.id === 'no-sales') {
        expect(result.summary).toBe('Kỳ này chưa có hóa đơn đã thanh toán.');
        expect(result.findings.map((finding) => finding.metricKeys)).toEqual([
          ['paidInvoiceCount'],
        ]);
        return;
      }
      const direction = {
        up: 'tăng so với',
        down: 'giảm so với',
        flat: 'không thay đổi',
      };
      expect(result.summary).toContain(direction[scenario.receiptDirection]);
      expect(
        result.findings.some((finding) =>
          finding.metricKeys.includes('estimatedGrossProfit'),
        ),
      ).toBe(scenario.profitReliable);
      for (const finding of result.findings)
        expect(
          finding.metricKeys.every((key) =>
            scenario.snapshot.metrics.some((metric) => metric.key === key),
          ),
        ).toBe(true);
    },
  );
});
