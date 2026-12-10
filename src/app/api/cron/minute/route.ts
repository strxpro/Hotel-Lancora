import { cronDenied, runJobs } from '@/server/cron/auth';
import { sweepHolds } from '@/server/payments/hold-check';
import { retryEmails } from '@/server/events';
import { expireCardRequests } from '@/server/booking-care';
import { dailyTick } from '@/server/daily';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Every minute (what the server's own timers did on the computer):
 * free the rooms of unpaid holds (Stripe asked first: a guest who paid is confirmed), cancel bookings
 * whose "new card" deadline passed, e-mails that did not go out tried again, morning messages, rooms
 * to prepare, the evening report.
 */
export async function GET(req: Request) {
  const denied = cronDenied(req);
  if (denied) return denied;
  return runJobs({
    holds: () => sweepHolds(),
    emails: () => retryEmails(),
    cards: () => expireCardRequests(),
    day: () => dailyTick(),
  });
}
