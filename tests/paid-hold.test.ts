import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Booking, DB } from '../src/lib/types';

/**
 * "I booked, the payment was taken, but I never received a confirmation." The guest paid on Stripe,
 * the webhook never reached the site and the guest did not come back to the confirmation page: the
 * hold ran out and the booking was released as "not completed" (with the "finish your booking"
 * e-mail). Before a hold that opened a Stripe page is let go, Stripe is asked about it now.
 */

const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.test-paid-hold-'));
process.env.DATA_DIR = dataDir;
process.env.STRIPE_SECRET_KEY = `sk_test_${'x'.repeat(30)}`;
delete process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const MIN = 60_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const unix = (ms: number) => Math.floor((Date.now() + ms) / 1000);
const CARD = { id: 'pm_1', type: 'card', customer: 'cus_1', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 } };

test('a hold paid on Stripe is confirmed, never released, even without the webhook', async () => {
  const { buildSeed } = await import('../src/server/db/seed');
  const db: DB = buildSeed(new Date());
  db.settings.payments.allowCashAtHotel = true;
  const room = db.rooms[0]!;
  const base = db.bookings[0]!;
  let month = 1;
  const hold = (id: string, over: Partial<Booking> = {}): Booking => {
    month++;
    return {
      ...structuredClone(base),
      id,
      code: `LA-${id.toUpperCase()}`,
      token: `tok-${id}-${'t'.repeat(20)}`,
      roomId: room.id,
      guest: { firstName: 'Marco', lastName: 'Ferrari', email: `${id}@ferrari-mail.it`, phone: '+39 333 000 1111', lang: 'en' },
      checkIn: `2031-${String(month).padStart(2, '0')}-12`,
      checkOut: `2031-${String(month).padStart(2, '0')}-15`,
      total: 300,
      discount: 0,
      amountPaid: 0,
      status: 'pending_payment',
      source: 'sito',
      demo: false,
      simulated: false,
      card: null,
      chargePlan: null,
      paymentMethod: undefined,
      cancelledAt: null,
      createdAt: at(-25 * MIN),
      holdExpiresAt: at(-1 * MIN),
      checkout: [{ id: `cs_test_${id}X${'0'.repeat(12)}`, expiresAt: at(-1 * MIN) }],
      ...over,
    };
  };
  db.bookings.push(
    // paid on Stripe: no webhook, the guest closed the page
    hold('paid'),
    // still on Stripe's page (it closes in 4 minutes)
    hold('open'),
    // left the page without paying
    hold('gone'),
    // Stripe did not answer
    hold('down'),
    // Stripe did not answer, and the hold is from 3 hours ago
    hold('olddown', { createdAt: at(-180 * MIN) }),
    // paid with a method the bank settles later
    hold('sepa'),
    // "pay at the hotel" with a guarantee card: the card was saved
    hold('guar'),
    // no Stripe page at all (cash flow abandoned): released as before
    hold('plain', { checkout: undefined }),
  );
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(db));

  const sessions: Record<string, unknown> = {
    paid: { mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 30000, payment_intent: { id: 'pi_paid', status: 'succeeded', customer: 'cus_1', payment_method: CARD } },
    open: { mode: 'payment', status: 'open', payment_status: 'unpaid', expires_at: unix(4 * MIN), payment_intent: null },
    gone: { mode: 'payment', status: 'expired', payment_status: 'unpaid', payment_intent: null },
    sepa: { mode: 'payment', status: 'complete', payment_status: 'unpaid', payment_intent: { id: 'pi_sepa', status: 'processing' } },
    guar: { mode: 'setup', status: 'complete', metadata: { purpose: 'guarantee' }, setup_intent: { status: 'succeeded', customer: 'cus_1', payment_method: CARD } },
  };
  const { stripe } = await import('../src/server/payments/stripe');
  const s = stripe() as unknown as { checkout: { sessions: { retrieve: unknown } } };
  const asked: string[] = [];
  s.checkout.sessions.retrieve = async (sid: string) => {
    const id = /^cs_test_([a-z]+)X/.exec(sid)![1]!;
    asked.push(id);
    if (id === 'down' || id === 'olddown') throw new Error('connect ETIMEDOUT api.stripe.com');
    const x = sessions[id] as Record<string, unknown>;
    return { id: sid, expires_at: unix(-1 * MIN), ...x, metadata: { bookingId: id, ...((x.metadata as object) ?? {}) } };
  };

  const { readDb } = await import('../src/server/db/store');
  const one = (id: string) => readDb().bookings.find((b) => b.id === id)!;
  const mails = (id: string) => readDb().outbox.filter((e) => e.bookingId === id).map((e) => e.template);
  const notices = (id: string) => readDb().notifications.filter((n) => n.body.includes(`LA-${id.toUpperCase()}`) || n.title.includes(`LA-${id.toUpperCase()}`)).map((n) => n.title);

  // the old sweep alone (no question to Stripe) never lets a hold with a Stripe page go
  const { releaseExpiredHolds } = await import('../src/server/bookings');
  releaseExpiredHolds();
  assert.equal(one('paid').status, 'pending_payment');
  assert.equal(one('plain').status, 'cancelled', 'a hold without a Stripe page is released as before');

  const { sweepHolds } = await import('../src/server/payments/hold-check');
  await sweepHolds();

  // paid: confirmed, the money recorded, the confirmation e-mail to the guest, no "not completed"
  assert.equal(one('paid').status, 'confirmed');
  assert.equal(one('paid').amountPaid, 300);
  assert.equal(one('paid').paymentMethod, 'card');
  assert.equal(one('paid').card?.last4, '4242', 'the card stays with the booking, as with the webhook');
  assert.deepEqual(mails('paid').filter((t) => t !== 'avviso_hotel'), ['conferma']);
  assert.ok(notices('paid').includes('Nuova prenotazione dal sito · LA-PAID'));
  assert.ok(!notices('paid').some((t) => /non complet/i.test(t)));
  // the webhook arriving late changes nothing (same Stripe payment id)
  const { confirmPayment } = await import('../src/server/bookings');
  const pays = readDb().payments.length;
  confirmPayment('paid', { amount: 300, provider: 'stripe_test', reference: 'pi_paid' });
  assert.equal(readDb().payments.length, pays);
  assert.equal(readDb().outbox.filter((e) => e.bookingId === 'paid' && e.template === 'conferma').length, 1);

  // still paying: the room stays held until Stripe closes the page
  assert.equal(one('open').status, 'pending_payment');
  assert.ok(Date.parse(one('open').holdExpiresAt!) > Date.now() + 3 * MIN);
  assert.deepEqual(mails('open'), []);

  // left without paying: released, with the "finish your booking" e-mail, as before
  assert.equal(one('gone').status, 'cancelled');
  assert.deepEqual(mails('gone'), ['prenotazione_da_finire']);
  assert.ok(notices('gone').some((t) => /non completat/i.test(t)), 'the owner hears about the abandoned checkout');

  // Stripe did not answer: kept for the next round; after 2 hours it goes anyway
  assert.equal(one('down').status, 'pending_payment');
  assert.deepEqual(mails('down'), []);
  assert.equal(one('olddown').status, 'cancelled');

  // the bank is still processing the payment: the room stays held, asked again later
  assert.equal(one('sepa').status, 'pending_payment');
  assert.ok(Date.parse(one('sepa').holdExpiresAt!) > Date.now() + 20 * MIN);

  // guarantee card saved on Stripe's page: the cash booking is confirmed
  assert.equal(one('guar').status, 'confirmed');
  assert.equal(one('guar').paymentMethod, 'cash');
  assert.ok(mails('guar').includes('conferma'));

  // the next minute: only the holds still waiting are asked again
  asked.length = 0;
  await sweepHolds();
  assert.deepEqual(asked.sort(), ['down']);
});

test('opening a Stripe page keeps the room held while it is open (never beyond 2 hours)', async () => {
  const { readDb, mutate } = await import('../src/server/db/store');
  const { rememberCheckout } = await import('../src/server/payments/hold-check');
  const b = structuredClone(readDb().bookings.find((x) => x.id === 'paid')!);
  Object.assign(b, { id: 'fresh', code: 'LA-FRESH', token: `tok-fresh-${'t'.repeat(20)}`, status: 'pending_payment', amountPaid: 0, checkIn: '2032-03-01', checkOut: '2032-03-03', createdAt: at(0), holdExpiresAt: at(20 * MIN), checkout: undefined });
  mutate((db) => void db.bookings.push(b));
  const find = () => readDb().bookings.find((x) => x.id === 'fresh')!;

  // Stripe keeps its page open 30 minutes: the hold follows
  const until = rememberCheckout('fresh', { id: 'cs_test_fresh1', expires_at: unix(30 * MIN) });
  assert.equal(until, find().holdExpiresAt);
  assert.ok(Math.abs(Date.parse(until!) - (Date.now() + 30 * MIN)) < 2000);
  assert.deepEqual(find().checkout?.map((c) => c.id), ['cs_test_fresh1']);
  // never shorter
  rememberCheckout('fresh', { id: 'cs_test_fresh2', expires_at: unix(10 * MIN) });
  assert.ok(Math.abs(Date.parse(find().holdExpiresAt!) - (Date.now() + 30 * MIN)) < 2000);
  // never beyond 2 hours from the booking
  rememberCheckout('fresh', { id: 'cs_test_fresh3', expires_at: unix(24 * 60 * MIN) });
  assert.ok(Math.abs(Date.parse(find().holdExpiresAt!) - (Date.parse(find().createdAt) + 120 * MIN)) < 2000);
  assert.deepEqual(find().checkout?.map((c) => c.id), ['cs_test_fresh1', 'cs_test_fresh2', 'cs_test_fresh3']);

  // a confirmed booking is not touched
  const confirmed = readDb().bookings.find((x) => x.id === 'paid')!;
  rememberCheckout('paid', { id: 'cs_test_other', expires_at: unix(60 * MIN) });
  assert.equal(readDb().bookings.find((x) => x.id === 'paid')!.holdExpiresAt, confirmed.holdExpiresAt);
  assert.ok(!readDb().bookings.find((x) => x.id === 'paid')!.checkout?.some((c) => c.id === 'cs_test_other'));
});
