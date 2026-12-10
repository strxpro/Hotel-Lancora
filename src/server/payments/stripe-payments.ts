import 'server-only';
import type Stripe from 'stripe';
import type { DB } from '@/lib/types';
import { stripe, stripeMode } from './stripe';

/**
 * The card payments Stripe really received, next to the panel's own records: who paid, how much,
 * for which booking. It answers "Stripe has money the panel does not show" (a test payment, a
 * booking deleted after it was paid, a payment the site never heard of) without opening Stripe.
 * Read-only calls, cached a few minutes, never more than a few seconds of waiting.
 */
export interface StripePayment {
  id: string;
  at: string;
  amount: number;
  refunded: number;
  name: string | null;
  email: string | null;
  /** what the panel knows about it */
  state: 'ok' | 'not_recorded' | 'booking_gone' | 'no_booking';
  bookingId: string | null;
  code: string | null;
  guest: string | null;
}

export interface StripePayments {
  mode: 'test' | 'live';
  list: StripePayment[];
  error?: string;
}

const g = globalThis as unknown as { __lancoraStripePays?: { key: string; at: number; pis: Stripe.PaymentIntent[]; error?: string } };
const TTL = 3 * 60_000;
const DAYS = 90;
const ASK = { timeout: 6000, maxNetworkRetries: 0 };

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => (timer = setTimeout(() => rej(new Error('Stripe non risponde (timeout)')), ms)))]).finally(() => clearTimeout(timer));
}

/** One payment as the owner reads it (pure: the panel's data and what Stripe returned). */
export function readPayment(db: DB, pi: Stripe.PaymentIntent): StripePayment {
  const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  const bookingId = pi.metadata?.bookingId || null;
  const code = pi.metadata?.code || null;
  const b = (bookingId && db.bookings.find((x) => x.id === bookingId)) || (code && db.bookings.find((x) => x.code === code)) || null;
  const recorded = db.payments.some((p) => p.reference === pi.id && p.status === 'succeeded');
  const state: StripePayment['state'] = b ? (recorded ? 'ok' : 'not_recorded') : bookingId || code ? 'booking_gone' : 'no_booking';
  return {
    id: pi.id,
    at: new Date(pi.created * 1000).toISOString(),
    amount: (pi.amount_received || pi.amount) / 100,
    refunded: (charge?.amount_refunded ?? 0) / 100,
    name: charge?.billing_details?.name?.trim() || null,
    email: charge?.billing_details?.email?.trim() || pi.receipt_email || null,
    state,
    bookingId: b?.id ?? null,
    code: b?.code ?? code,
    guest: b ? `${b.guest.firstName} ${b.guest.lastName}`.trim() : null,
  };
}

/** Only this hotel's payments: with a connected account, the ones sent to it. */
export function ofThisHotel(db: DB, pi: Stripe.PaymentIntent): boolean {
  if (pi.status !== 'succeeded' || pi.currency !== 'eur') return false;
  const c = db.settings.stripeConnect;
  const dest = c.accountId && !c.simulated && !c.direct ? c.accountId : null;
  if (!dest) return true;
  const to = pi.transfer_data?.destination;
  return (typeof to === 'string' ? to : to?.id) === dest;
}

export async function stripePayments(db: DB, now = Date.now()): Promise<StripePayments | null> {
  const mode = stripeMode();
  if (mode === 'off') return null;
  const c = db.settings.stripeConnect;
  const key = `${mode}:${c.accountId ?? ''}:${c.direct ? 'd' : ''}`;
  // Stripe's answer is kept a few minutes; the panel's side (bookings, payments) is read every time
  const show = (pis: Stripe.PaymentIntent[], error?: string): StripePayments => ({ mode, list: pis.filter((pi) => ofThisHotel(db, pi)).map((pi) => readPayment(db, pi)), ...(error ? { error } : {}) });
  const hit = g.__lancoraStripePays;
  if (hit && hit.key === key && now - hit.at < TTL) return show(hit.pis, hit.error);
  try {
    const res = await withTimeout(
      stripe().paymentIntents.list({ limit: 30, created: { gte: Math.floor((now - DAYS * 86400_000) / 1000) }, expand: ['data.latest_charge'] }, ASK),
      7000,
    );
    g.__lancoraStripePays = { key, at: now, pis: res.data };
    return show(res.data);
  } catch (e) {
    const error = (e as Error).message.slice(0, 160);
    g.__lancoraStripePays = { key, at: now - TTL + 60_000, pis: [], error }; // try Stripe again in a minute
    return show([], error);
  }
}
