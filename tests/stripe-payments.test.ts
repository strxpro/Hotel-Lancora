import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type Stripe from 'stripe';
import type { DB } from '../src/lib/types';

/**
 * "Disponibile 0,72 € on Stripe, 0 € in the panel": Pagamenti lists what Stripe really received,
 * each payment with its booking, and flags the ones the panel does not know (a booking deleted
 * after it was paid, a payment never recorded, a payment made outside the site).
 */
const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.test-stripe-pays-'));
process.env.DATA_DIR = dataDir;
process.env.STRIPE_SECRET_KEY = `sk_test_${'x'.repeat(30)}`;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const pi = (id: string, o: { amount: number; meta?: Record<string, string>; email?: string; name?: string; refunded?: number; dest?: string; status?: string }) =>
  ({
    id,
    object: 'payment_intent',
    created: Math.floor(Date.now() / 1000) - 3600,
    amount: o.amount,
    amount_received: o.amount,
    currency: 'eur',
    status: o.status ?? 'succeeded',
    metadata: o.meta ?? {},
    receipt_email: null,
    transfer_data: o.dest ? { destination: o.dest } : null,
    latest_charge: { id: `ch_${id}`, amount_refunded: o.refunded ?? 0, billing_details: { email: o.email ?? null, name: o.name ?? null } },
  }) as unknown as Stripe.PaymentIntent;

test('each Stripe payment with its booking, the unknown ones flagged', async () => {
  const { buildSeed } = await import('../src/server/db/seed');
  const db: DB = buildSeed(new Date());
  const b = db.bookings.find((x) => x.status === 'confirmed')!;
  Object.assign(b, { code: 'LA-OK1', guest: { ...b.guest, firstName: 'Anna', lastName: 'Bianchi' } });
  db.payments.push({ id: 'pay-x', bookingId: b.id, amount: 300, kind: 'full', provider: 'stripe', status: 'succeeded', reference: 'pi_ok', createdAt: new Date().toISOString() });
  const other = db.bookings.find((x) => x.status === 'confirmed' && x.id !== b.id)!;
  other.code = 'LA-NOREC';
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(db));

  const { stripe } = await import('../src/server/payments/stripe');
  let calls = 0;
  const list = [
    pi('pi_ok', { amount: 30000, meta: { bookingId: b.id, code: 'LA-OK1' }, email: 'anna@example.it', name: 'Anna Bianchi' }),
    pi('pi_norec', { amount: 12000, meta: { bookingId: other.id, code: 'LA-NOREC' } }),
    pi('pi_gone', { amount: 45000, meta: { bookingId: 'b-deleted', code: 'LA-GONE' }, email: 'marco@ferrari-mail.it', name: 'Marco Ferrari', refunded: 0 }),
    pi('pi_test', { amount: 100, email: 'owner@hotel.it' }),
    pi('pi_failed', { amount: 5000, status: 'requires_payment_method' }),
  ];
  (stripe().paymentIntents as unknown as { list: unknown }).list = async (params: { expand?: string[] }, opts: { timeout?: number }) => {
    calls++;
    assert.deepEqual(params.expand, ['data.latest_charge']);
    assert.ok(opts.timeout && opts.timeout <= 8000, 'never waits long for Stripe');
    return { data: list };
  };

  const { readDb } = await import('../src/server/db/store');
  const { stripePayments } = await import('../src/server/payments/stripe-payments');
  const r = (await stripePayments(readDb()))!;
  assert.equal(r.mode, 'test');
  const by = Object.fromEntries(r.list.map((p) => [p.id, p]));
  assert.equal(r.list.length, 4, 'only payments that went through');
  assert.equal(by.pi_ok!.state, 'ok');
  assert.equal(by.pi_ok!.code, 'LA-OK1');
  assert.equal(by.pi_ok!.guest, 'Anna Bianchi');
  assert.equal(by.pi_ok!.amount, 300);
  assert.equal(by.pi_norec!.state, 'not_recorded');
  assert.equal(by.pi_gone!.state, 'booking_gone');
  assert.equal(by.pi_gone!.code, 'LA-GONE');
  assert.equal(by.pi_gone!.email, 'marco@ferrari-mail.it');
  assert.equal(by.pi_test!.state, 'no_booking');
  assert.equal(by.pi_test!.amount, 1);

  // Stripe is asked once every few minutes; the panel's side is read every time
  const { mutate } = await import('../src/server/db/store');
  mutate((d) => void d.payments.push({ id: 'pay-y', bookingId: other.id, amount: 120, kind: 'full', provider: 'stripe', status: 'succeeded', reference: 'pi_norec', createdAt: new Date().toISOString() }));
  const again = (await stripePayments(readDb()))!;
  assert.equal(calls, 1);
  assert.equal(again.list.find((p) => p.id === 'pi_norec')!.state, 'ok');
});

test('with a connected account only the payments sent to it; Stripe down is said, not thrown', async () => {
  const { readDb, mutate } = await import('../src/server/db/store');
  const { ofThisHotel, stripePayments } = await import('../src/server/payments/stripe-payments');
  mutate((d) => void Object.assign(d.settings.stripeConnect, { accountId: 'acct_hotel', simulated: false, direct: false }));
  const db = readDb();
  assert.equal(ofThisHotel(db, pi('a', { amount: 100, dest: 'acct_hotel' })), true);
  assert.equal(ofThisHotel(db, pi('b', { amount: 100, dest: 'acct_other' })), false);
  assert.equal(ofThisHotel(db, pi('c', { amount: 100 })), false);

  const { stripe } = await import('../src/server/payments/stripe');
  (stripe().paymentIntents as unknown as { list: unknown }).list = async () => {
    throw new Error('Stripe down');
  };
  const r = (await stripePayments(readDb(), Date.now() + 10 * 60_000))!;
  assert.deepEqual(r.list, []);
  assert.match(r.error!, /Stripe down/);
});
