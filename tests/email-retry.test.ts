import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../src/lib/types';

/**
 * The confirmation e-mail did not go out (the e-mail service refused it, Gmail's daily limit…): the
 * owner is told at once, with the reason and the guest's phone, and the site tries again by itself.
 */

const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.test-email-retry-'));
process.env.DATA_DIR = dataDir;
process.env.EMAIL_WEBHOOK_URL = 'https://hook.eu1.make.com/scenario-test';
after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.EMAIL_WEBHOOK_URL;
});

const MIN = 60_000;

test('a confirmation that does not go out: the owner is told once, the site tries again', async () => {
  const { buildSeed } = await import('../src/server/db/seed');
  const db: DB = buildSeed(new Date());
  db.settings.hotel.email = '';
  const b = db.bookings.find((x) => x.status === 'confirmed' && x.roomId)!;
  Object.assign(b, { demo: false, simulated: false, code: 'LA-MARCO', guest: { ...b.guest, firstName: 'Marco', lastName: 'Ferrari', email: 'marco@ferrari-mail.it', phone: '+39 333 000 1111' } });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(db));

  // the Make scenario: refuses (Gmail's limit) until told otherwise
  let answer: 'quota' | 'ok' = 'quota';
  const posted: string[] = [];
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    posted.push((JSON.parse(init.body) as { template: string }).template);
    return answer === 'ok' ? new Response(JSON.stringify({ ok: true }), { status: 200 }) : new Response(JSON.stringify({ ok: false, error: 'limite giornaliero di Gmail' }), { status: 422 });
  }) as typeof fetch;

  const { readDb, mutate } = await import('../src/server/db/store');
  const { queueEmail, retryEmails, failedTries } = await import('../src/server/events');
  const email = mutate((d) => queueEmail(d, 'conferma', b.guest.email, { booking: d.bookings.find((x) => x.id === b.id)!, room: null }));
  const mail = () => readDb().outbox.find((e) => e.id === email.id)!;
  // the first try runs right after the write
  for (let i = 0; i < 100 && mail().status !== 'failed'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(mail().status, 'failed');
  assert.equal(mail().error, 'Make.com: limite giornaliero di Gmail');
  assert.equal(failedTries(mail()), 1);

  const told = () => readDb().notifications.filter((n) => n.type === 'email_non_inviata');
  assert.equal(told().length, 1);
  assert.equal(told()[0]!.title, 'Email di conferma della prenotazione non inviata · LA-MARCO');
  assert.match(told()[0]!.body, /marco@ferrari-mail\.it/);
  assert.match(told()[0]!.body, /limite giornaliero di Gmail/);
  assert.match(told()[0]!.body, /\+39 333 000 1111/);
  assert.equal(told()[0]!.href, `/admin/prenotazioni?id=${b.id}`);

  const created = Date.parse(mail().createdAt);
  // too early for the second try
  assert.equal(await retryEmails(created + 2 * MIN), 'niente da reinviare');
  // second try after 5 minutes: still refused, the tries are written in the error, the owner is not told twice
  assert.equal(await retryEmails(created + 6 * MIN), '0 inviate su 1');
  assert.equal(mail().error, 'Make.com: limite giornaliero di Gmail (tentativo 2 di 4)');
  assert.equal(failedTries(mail()), 2);
  assert.equal(told().length, 1);
  // not again before 35 minutes
  assert.equal(await retryEmails(created + 20 * MIN), 'niente da reinviare');
  // third try: Gmail accepts it
  answer = 'ok';
  assert.equal(await retryEmails(created + 36 * MIN), '1 inviate su 1');
  assert.equal(mail().status, 'sent');
  assert.equal(mail().error, null);
  assert.equal(await retryEmails(created + 300 * MIN), 'niente da reinviare');

  // an e-mail that keeps failing stops after 4 tries; one older than a day is left to the owner
  answer = 'quota';
  const other = mutate((d) => queueEmail(d, 'rimborso', b.guest.email, { booking: d.bookings.find((x) => x.id === b.id)!, room: null, extra: { amount: 50 } }));
  const otherMail = () => readDb().outbox.find((e) => e.id === other.id)!;
  for (let i = 0; i < 100 && otherMail().status !== 'failed'; i++) await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.parse(otherMail().createdAt);
  await retryEmails(t0 + 6 * MIN);
  await retryEmails(t0 + 36 * MIN);
  await retryEmails(t0 + 211 * MIN);
  assert.equal(failedTries(otherMail()), 4);
  const before = posted.length;
  await retryEmails(t0 + 600 * MIN);
  assert.equal(posted.length, before, 'no fifth try');
  assert.equal(told().length, 2, 'the refund e-mail was announced once too');

  // the access codes expire in minutes: never sent again later
  const code = mutate((d) => queueEmail(d, 'codice_accesso', b.guest.email, { booking: d.bookings.find((x) => x.id === b.id)!, room: null, extra: { code: '123456', lang: 'en' } }));
  for (let i = 0; i < 100 && readDb().outbox.find((e) => e.id === code.id)!.status !== 'failed'; i++) await new Promise((r) => setTimeout(r, 10));
  const sentBefore = posted.length;
  await retryEmails(Date.parse(code.createdAt) + 6 * MIN);
  assert.equal(posted.length, sentBefore);
});

test('a message from the contact page shows the latest booking of whoever wrote', async () => {
  const { readDb, mutate } = await import('../src/server/db/store');
  const { guestBookingLine } = await import('../src/server/events');
  const b = readDb().bookings.find((x) => x.code === 'LA-MARCO')!;
  const line = guestBookingLine(readDb(), ' Marco@Ferrari-Mail.it ');
  assert.match(line, /^\nPrenotazione LA-MARCO: /);
  assert.match(line, /confermata/);
  assert.match(line, /email di conferma inviata$/);
  // the confirmation did not leave: said plainly
  mutate((d) => {
    const e = d.outbox.find((x) => x.bookingId === b.id && x.template === 'conferma')!;
    Object.assign(e, { status: 'failed', error: 'x' });
  });
  assert.match(guestBookingLine(readDb(), 'marco@ferrari-mail.it'), /email di conferma NON partita$/);
  // somebody without bookings
  // whoever has no booking at all is flagged ("I paid but…" from someone the site never saw)
  assert.equal(guestBookingLine(readDb(), 'nessuno@ferrari-mail.it'), '\nNessuna prenotazione sul sito con questa email');
});
