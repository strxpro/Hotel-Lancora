import 'server-only';
import type Stripe from 'stripe';
import type { Booking } from '@/lib/types';
import { confirmPayment, releaseExpiredHolds } from '../bookings';
import { mutate, readDb } from '../db/store';
import { accountGone, stripe, stripeMode } from './stripe';
import { after } from 'next/server';

/**
 * A website hold paid on Stripe must never be let go as "not completed".
 *
 * Stripe tells the site about a payment with its webhook, and the confirmation page asks Stripe
 * again when the guest comes back. When neither happens (the webhook is missing or failed, the guest
 * closed the page after paying, the phone switched to the bank's app for 3-D Secure and never came
 * back) the booking stayed "waiting for payment": once the hold ran out it was released, the guest
 * got the "finish your booking" e-mail instead of the confirmation, and the money was on Stripe.
 *
 * Now every Stripe page opened for a hold is remembered with the booking, the room stays held while
 * the page is open, and before the hold is let go Stripe is asked about each page: paid → the
 * booking is confirmed (confirmation e-mail, owner told); still open or the bank still processing →
 * the room stays held; nothing paid → released as before.
 */

/** From when the hold was made: an open payment page, or Stripe not answering, never keeps the room longer. */
const MAX_HOLD_MS = 2 * 3600_000;
/** A payment the bank is still processing (e.g. a debit from the account): the room waits at most this long. */
const MAX_PROCESSING_MS = 7 * 24 * 3600_000;
/** Asked again every this often while the bank processes the payment. */
const PROCESSING_STEP_MS = 30 * 60_000;
/** One question to Stripe never holds a scheduled job for long (no automatic retry: the next round is the retry). */
const ASK = { timeout: 8000, maxNetworkRetries: 0 };
/** All the questions of one round: what is left waits for the next round (the minute job has 60 seconds). */
const ROUND_BUDGET_MS = 25_000;

/**
 * A Stripe page (payment, or the card saved for "pay at the hotel" / "pay later") was opened for this
 * hold: it is kept with the booking and the room stays held while the page is open (Stripe keeps it
 * open at least 30 minutes, longer than the usual hold), so nobody else takes the room while this
 * guest is paying. Returns the end of the hold, for the countdown on the page.
 */
export function rememberCheckout(bookingId: string, session: { id: string; expires_at: number }): string | null {
  return mutate((db) => {
    const b = db.bookings.find((x) => x.id === bookingId);
    if (!b) return null;
    if (b.status !== 'pending_payment') return b.holdExpiresAt;
    const closes = session.expires_at * 1000;
    b.checkout = [...(b.checkout ?? []).filter((c) => c.id !== session.id), { id: session.id, expiresAt: new Date(closes).toISOString() }].slice(-5);
    const until = Math.min(closes, Date.parse(b.createdAt) + MAX_HOLD_MS);
    if (b.holdExpiresAt && until > Date.parse(b.holdExpiresAt)) b.holdExpiresAt = new Date(until).toISOString();
    return b.holdExpiresAt;
  });
}

type PageState =
  | { kind: 'paid'; session: Stripe.Checkout.Session; reference: string }
  | { kind: 'card_saved'; session: Stripe.Checkout.Session }
  | { kind: 'open'; until: number }
  | { kind: 'processing' }
  | { kind: 'unpaid' };

/** What a Stripe page says about the money (read with payment_intent and setup_intent expanded). */
export function pageState(s: Stripe.Checkout.Session): PageState {
  if (s.mode === 'setup') {
    const si = s.setup_intent;
    if (si && typeof si !== 'string' && si.status === 'succeeded') return { kind: 'card_saved', session: s };
    return s.status === 'open' ? { kind: 'open', until: s.expires_at * 1000 } : { kind: 'unpaid' };
  }
  const pi = s.payment_intent;
  // the same reference the webhook and the confirmation page record: the payment is never counted twice
  if (s.payment_status === 'paid') return { kind: 'paid', session: s, reference: typeof pi === 'string' ? pi : (pi?.id ?? s.id) };
  if (s.status === 'open') return { kind: 'open', until: s.expires_at * 1000 };
  // page completed with a method the bank settles later (e.g. a debit from the account)
  if (s.status === 'complete' && pi && typeof pi !== 'string' && pi.status === 'processing') return { kind: 'processing' };
  return { kind: 'unpaid' };
}

function holdUntil(bookingId: string, until: number): void {
  mutate((db) => {
    const b = db.bookings.find((x) => x.id === bookingId);
    if (b?.status === 'pending_payment' && (!b.holdExpiresAt || Date.parse(b.holdExpiresAt) < until)) b.holdExpiresAt = new Date(until).toISOString();
  });
}

const stillWaiting = (id: string) => readDb().bookings.find((x) => x.id === id)?.status === 'pending_payment';

/**
 * One hold that ran out: true when it may be let go (Stripe says nothing was paid and no page is
 * still open), false when it was confirmed now or must stay held a little longer.
 */
async function settleHold(b: Booking, now: number): Promise<boolean> {
  // Stripe is no longer connected: nobody to ask (a payment that still arrives is recognised by confirmPayment)
  if (stripeMode() === 'off') return true;
  const tooOld = now - Date.parse(b.createdAt) > MAX_HOLD_MS;
  const states: PageState[] = [];
  for (const page of [...(b.checkout ?? [])].reverse()) {
    try {
      const s = await stripe().checkout.sessions.retrieve(page.id, { expand: ['payment_intent', 'setup_intent'] }, ASK);
      if (s.metadata?.bookingId === b.id) states.push(pageState(s));
    } catch (e) {
      // a page of other keys (test ↔ live): Stripe does not know it, so nothing was paid there
      if (accountGone(e)) continue;
      console.error(`[stripe] ${b.code}: pagamento non verificato, riprovo al prossimo giro:`, (e as Error).message);
      return tooOld;
    }
  }

  const paid = states.find((x) => x.kind === 'paid');
  if (paid) {
    const { completeCardSession } = await import('./card');
    try {
      confirmPayment(b.id, { amount: (paid.session.amount_total ?? 0) / 100, provider: stripeMode() === 'live' ? 'stripe' : 'stripe_test', reference: paid.reference });
    } catch (e) {
      console.error(`[stripe] ${b.code}: conferma non riuscita:`, (e as Error).message);
      return tooOld;
    }
    // the card stays with the booking, as when the webhook confirms it
    await completeCardSession(paid.session.id, b.id);
    console.log(`[stripe] ${b.code}: pagato su Stripe senza avviso: prenotazione confermata ora`);
    return false;
  }
  const saved = states.find((x) => x.kind === 'card_saved');
  if (saved) {
    const { completeCardSession } = await import('./card');
    const r = await completeCardSession(saved.session.id, b.id);
    // confirmed now; when Stripe could not be read the next round tries again
    if (r === 'skipped') return tooOld;
    return stillWaiting(b.id);
  }

  const open = states.filter((x): x is Extract<PageState, { kind: 'open' }> => x.kind === 'open');
  const processing = states.some((x) => x.kind === 'processing');
  if (open.length || processing) {
    const limit = Date.parse(b.createdAt) + (processing ? MAX_PROCESSING_MS : MAX_HOLD_MS);
    if (now >= limit) return true;
    const until = Math.max(...open.map((o) => o.until), processing ? now + PROCESSING_STEP_MS : 0);
    holdUntil(b.id, Math.min(until, limit));
    return false;
  }
  return true;
}

/**
 * The holds with a Stripe page whose time ran out: each is asked to Stripe. Returns the ones that may
 * be let go (nothing paid, no page open). Holds without a Stripe page are not touched here.
 */
export async function settleExpiredCardHolds(now = Date.now()): Promise<string[]> {
  const due = readDb().bookings.filter((b) => b.status === 'pending_payment' && b.checkout?.length && b.holdExpiresAt && Date.parse(b.holdExpiresAt) <= now);
  const free: string[] = [];
  const started = Date.now();
  for (const b of due) {
    if (Date.now() - started > ROUND_BUDGET_MS) break;
    if (await settleHold(b, now)) free.push(b.id);
  }
  return free;
}

/**
 * Frees the holds whose time ran out, after asking Stripe about the ones that opened a payment page.
 * Every minute (scheduled job or the server's own timer) and when Stripe says a payment page closed;
 * the panel and the booking page start it in the background (sweepHoldsSoon), never waiting for Stripe.
 */
export function sweepHolds(): Promise<number> {
  // one round at a time on this server: a second call (another page, the timer) joins the running one
  const g = globalThis as typeof globalThis & { __lancoraSweep?: Promise<number> | null };
  if (g.__lancoraSweep) return g.__lancoraSweep;
  const round = (async () => {
    let checked: string[] = [];
    try {
      checked = await settleExpiredCardHolds();
    } catch (e) {
      console.error('[prenotazioni] verifica dei pagamenti su Stripe:', (e as Error).message);
    }
    return releaseExpiredHolds({ checked });
  })().finally(() => {
    g.__lancoraSweep = null;
  });
  g.__lancoraSweep = round;
  return round;
}

/**
 * For pages (panel, booking page): the holds without a Stripe page go now, the ones with a page are
 * asked to Stripe once the page has been sent (`after`, kept alive by the host), so a slow Stripe
 * never slows the page. An expired hold already counts as free for availability in the meantime.
 */
export function sweepHoldsSoon(): void {
  releaseExpiredHolds();
  const job = () => sweepHolds().then(() => undefined);
  try {
    after(job);
  } catch {
    // outside a request (scripts, tests)
    void job().catch((e) => console.error('[prenotazioni]', (e as Error).message));
  }
}
