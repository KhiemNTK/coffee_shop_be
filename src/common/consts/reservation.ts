import { ReservationStatus, type Prisma } from '@prisma/client';

export const RESERVATION_CHECK_IN_EARLY_MS = 30 * 60 * 1000;
export const RESERVATION_NO_SHOW_GRACE_MS = 15 * 60 * 1000;
export const RESERVATION_NO_SHOW_SCAN_INTERVAL_MS = 60 * 1000;
export function reservationCheckInWindow(
  now: Date,
): Prisma.ReservationWhereInput {
  return {
    status: ReservationStatus.PENDING,
    orderSessionId: null,
    startsAt: {
      lte: new Date(now.getTime() + RESERVATION_CHECK_IN_EARLY_MS),
      gt: new Date(now.getTime() - RESERVATION_NO_SHOW_GRACE_MS),
    },
  };
}

export function isReservationWithinCheckInWindow(
  startsAt: Date,
  now = new Date(),
): boolean {
  const untilStart = startsAt.getTime() - now.getTime();
  return (
    untilStart <= RESERVATION_CHECK_IN_EARLY_MS &&
    untilStart > -RESERVATION_NO_SHOW_GRACE_MS
  );
}
