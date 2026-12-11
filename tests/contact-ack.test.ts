import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Whoever writes from the contact page gets at once, in the language of the page: "we received your
 * message, we answer soon", the useful pages of the site and the phone for urgent things. Never to a
 * scam, never twice a day to the same address, never words typed in the name field as a greeting.
 */
const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.test-contact-ack-'));
process.env.DATA_DIR = dataDir;
process.env.APP_URL = 'https://hotellancora.it';
for (const k of ['STORE_MODE', 'SMTP_HOST', 'SMTP_URL']) delete process.env[k];
after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.APP_URL;
});

const message = (email: string, name: string, body = 'Hello, is there parking at the hotel?') => ({ name, email, subject: 'Info', body, createdAt: new Date().toISOString() });

async function ack(m: ReturnType<typeof message>, lang: 'it' | 'en' | 'pl' | 'de' | 'fr' | 'es') {
  const { mutate } = await import('../src/server/db/store');
  const { acknowledgeContact } = await import('../src/server/contact-ack');
  return mutate((db) => acknowledgeContact(db, m, lang));
}
const sentTo = async (to: string) => (await import('../src/server/db/store')).readDb().outbox.filter((e) => e.template === 'messaggio_ricevuto' && e.to === to);

test('in the language of the page, with the name, the useful pages and the phone', async () => {
  assert.equal(await ack(message('anna.smith@mail.co.uk', 'Anna Smith'), 'en'), true);
  const [e] = await sentTo('anna.smith@mail.co.uk');
  assert.ok(e);
  assert.match(e.subject, /^We have received your message · /);
  assert.match(e.text, /Dear Anna,/);
  assert.match(e.text, /get back to you as soon as possible/);
  for (const page of ['/en/camere', '/en/esperienze', '/en/area-ospite', '/en/prenotazione']) assert.ok(e.text.includes(`https://hotellancora.it${page}`), page);
  assert.match(e.html, /href="tel:/, 'the phone is one tap away');
  assert.match(e.text, /never ask for your card details by email/);
  assert.doesNotMatch(e.text, /Hello, is there parking/, 'what the person wrote is not sent back');
});

test('Italian page: Italian e-mail, links without the language prefix', async () => {
  await ack(message('giulia@alice.it', 'Giulia Rossi', 'Buongiorno, la colazione è inclusa?'), 'it');
  const [e] = await sentTo('giulia@alice.it');
  assert.match(e!.subject, /^Abbiamo ricevuto il suo messaggio/);
  assert.match(e!.text, /Gentile Giulia,/);
  assert.ok(e!.text.includes('https://hotellancora.it/camere'));
});

test('once a day per address: the form cannot fill someone’s inbox', async () => {
  assert.equal(await ack(message('anna.smith@mail.co.uk', 'Anna Smith'), 'en'), false);
  assert.equal((await sentTo('anna.smith@mail.co.uk')).length, 1);
});

test('no confirmation to a scam', async () => {
  const body = "I booked a room at Contact · Hotel L'Ancora and the payment was taken, details here: https://tinu.be/_O4Bsqb Reference: BK-880659";
  assert.equal(await ack(message('marco.ferrari89@gmail.com', 'Marco Ferrari', body), 'en'), false);
  assert.equal((await sentTo('marco.ferrari89@gmail.com')).length, 0);
});

test('a "name" that is not a name (a link, an advert) is never written in the e-mail', async () => {
  await ack(message('someone@mail.com', 'WIN www.spam-site.com/prize'), 'pl');
  const [e] = await sentTo('someone@mail.com');
  assert.ok(e);
  assert.match(e.text, /^Dziękujemy za wiadomość\n\nDzień dobry!/);
  assert.doesNotMatch(e.text + e.html, /spam-site|WIN/);
});

test('never to the hotel’s own address or to something that is not an address', async () => {
  const { readDb } = await import('../src/server/db/store');
  assert.equal(await ack(message(readDb().settings.hotel.email.toUpperCase(), 'Hotel'), 'it'), false);
  assert.equal(await ack(message('not-an-address', 'Luca'), 'it'), false);
});

test('every language has its own text', async () => {
  const { readDb } = await import('../src/server/db/store');
  const { renderEmail } = await import('../src/server/email/templates');
  const subjects = new Set((['it', 'en', 'pl', 'de', 'fr', 'es'] as const).map((lang) => renderEmail('messaggio_ricevuto', { booking: null, room: null, settings: readDb().settings, extra: { lang, name: 'Lea' } }).subject));
  assert.equal(subjects.size, 6);
});
