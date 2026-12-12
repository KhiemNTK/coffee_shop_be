import {
  OnlineOrderStatus,
  PaymentStatus,
  Prisma,
  ServeStatus,
  SessionStatus,
} from '@prisma/client';

// Shared allowlist for customer-visible feedback; never include staff resolution notes.
export const PUBLIC_TAKEAWAY_FEEDBACK_SELECT = {
  id: true,
  rating: true,
  comment: true,
  createdAt: true,
  resolvedAt: true,
  customerReply: true,
} satisfies Prisma.TakeawayFeedbackSelect;

export function customerTakeawayFeedbackWhere(
  customerId: string,
  requestId: string,
): Prisma.InvoiceWhereInput {
  return {
    paymentStatus: PaymentStatus.PAID,
    orderSession: {
      tableId: null,
      sessionStatus: { not: SessionStatus.CANCELLED },
      onlineOrderRequest: {
        id: requestId,
        customerId,
        status: OnlineOrderStatus.ACCEPTED,
        noShowAt: null,
      },
    },
    orderItems: {
      some: {},
      every: { isPaid: true, serveStatus: ServeStatus.SERVED },
    },
  };
}
