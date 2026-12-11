import { Prisma } from '@prisma/client';
import type {
  BusinessInsightAnalysis,
  BusinessInsightSnapshot,
  BusinessInsightSuggestions,
} from '../../common/types';

type Metric = BusinessInsightSnapshot['metrics'][number];
const change = (metric: Metric) =>
  new Prisma.Decimal(metric.value).minus(metric.previousValue);

function comparison(metric: Metric) {
  const direction = change(metric).comparedTo(0);
  if (direction > 0) return 'tăng so với kỳ so sánh';
  if (direction < 0) return 'giảm so với kỳ so sánh';
  return 'không thay đổi so với kỳ so sánh';
}

export function buildBusinessInsightAnalysis(
  snapshot: BusinessInsightSnapshot,
  suggestions?: BusinessInsightSuggestions,
): BusinessInsightAnalysis {
  const metrics = new Map(
    snapshot.metrics.map((metric) => [metric.key, metric]),
  );
  const invoices = metrics.get('paidInvoiceCount');
  const limitations = [
    'Doanh số theo ngày tạo hóa đơn. Tiền hoàn được tính đến lúc chốt số liệu, kể cả khoản hoàn sau khi kỳ kết thúc.',
    'Hao hụt theo ngày ghi nhận. Lợi nhuận gộp là số ước tính trước chi phí vận hành.',
  ];

  if (invoices && new Prisma.Decimal(invoices.value).isZero()) {
    return {
      summary: 'Kỳ này chưa có hóa đơn đã thanh toán.',
      findings: [
        {
          title: 'Hóa đơn đã thanh toán',
          kind: 'OBSERVATION',
          detail: 'Số hóa đơn đã thanh toán trong kỳ bằng 0.',
          metricKeys: [invoices.key],
          action:
            'Chọn một ngày đã kết thúc hoặc một khoảng có giao dịch để so sánh.',
        },
      ],
      limitations,
    };
  }

  const receipts = metrics.get('netReceipts');
  const sold = metrics.get('soldItemCount');
  const costed = metrics.get('itemsWithCostSnapshot');
  const zeroCost = metrics.get('zeroCostSnapshotCount');
  const costsReliable =
    sold &&
    costed &&
    zeroCost &&
    new Prisma.Decimal(costed.value).gte(sold.value) &&
    new Prisma.Decimal(costed.previousValue).gte(sold.previousValue) &&
    new Prisma.Decimal(zeroCost.value).isZero() &&
    new Prisma.Decimal(zeroCost.previousValue).isZero();
  if (!costsReliable)
    limitations.push(
      'Dữ liệu chi phí còn thiếu hoặc có giá trị bằng 0. Cần kiểm tra trước khi đánh giá lợi nhuận.',
    );

  const profit = costsReliable
    ? metrics.get('estimatedGrossProfit')
    : undefined;
  const refunds = metrics.get('refundAmount');
  const discounts = metrics.get('discountAmount');
  const supporting = [invoices, refunds, discounts, profit].filter(
    (metric): metric is Metric => Boolean(metric),
  );
  const summary = receipts
    ? `Thực thu sau hoàn tiền ${comparison(receipts)}.`
    : 'Đã tổng hợp số liệu của kỳ báo cáo.';
  const findings: BusinessInsightAnalysis['findings'] = [];
  if (receipts) {
    findings.push({
      title: 'Thực thu sau hoàn tiền',
      kind: 'OBSERVATION',
      detail:
        'Số hóa đơn, giảm giá và tiền hoàn giúp tách thay đổi về lượng đơn khỏi thay đổi về số tiền thực thu.',
      metricKeys: [receipts.key, ...supporting.map((metric) => metric.key)],
      action:
        refunds && change(refunds).gt(0)
          ? 'Mở danh sách giao dịch hoàn tiền thành công và đối chiếu với hóa đơn trong kỳ.'
          : 'Mở báo cáo doanh số theo ngày hoặc giờ và kiểm tra khung giờ có số hóa đơn thay đổi.',
    });
  }

  let largestChange: Metric | undefined;
  for (const metric of snapshot.metrics) {
    if (
      !metric.key.startsWith('category.') ||
      !metric.key.endsWith('.sales') ||
      change(metric).isZero()
    )
      continue;
    if (!largestChange || change(metric).abs().gt(change(largestChange).abs()))
      largestChange = metric;
  }
  if (largestChange) {
    const quantity = metrics.get(
      largestChange.key.replace(/\.sales$/, '.quantity'),
    );
    findings.push({
      title: 'Danh mục cần xem trước',
      kind: 'OBSERVATION',
      detail: `Doanh số trước giảm giá của danh mục dưới đây ${comparison(largestChange)}. Đây là mức biến động lớn nhất trong các danh mục có trong bảng chi tiết.`,
      metricKeys: [largestChange.key, ...(quantity ? [quantity.key] : [])],
      action:
        'Đối chiếu số lượng bán và giá bán theo món trong danh mục ở hai kỳ.',
    });
  }

  return {
    summary,
    findings: [...findings, ...(suggestions?.findings ?? [])].slice(0, 3),
    limitations: [...limitations, ...(suggestions?.limitations ?? [])],
  };
}
