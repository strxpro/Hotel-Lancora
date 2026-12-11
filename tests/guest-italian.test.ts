import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A guest writes in their own language (Polish, English…): the notice on Telegram carries the
 * original and, under it, the Italian translation. Italian stays as it is; with the translator down
 * the owner still gets the notice, with the guest's own words.
 */
const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.test-guest-italian-'));
process.env.DATA_DIR = dataDir;
process.env.TELEGRAM_BOT_TOKEN = '123456:test-token-test-token-test-token-xx';
process.env.TRANSLATION_PROVIDER = 'mymemory';
for (const k of ['GROQ_API_KEY', 'AI_PROVIDER', 'STORE_MODE']) delete process.env[k];
after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.TRANSLATION_PROVIDER;
  globalThis.fetch = realFetch;
});

let telegram: string[] = [];
let asked: string[] = [];
let translatorDown = false;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  const json = (x: unknown) => new Response(JSON.stringify(x), { headers: { 'content-type': 'application/json' } });
  if (u.hostname === 'api.mymemory.translated.net') {
    const pair = u.searchParams.get('langpair')!;
    asked.push(pair);
    if (translatorDown) return json({ responseStatus: 429, responseData: { translatedText: '' } });
    return json({ responseStatus: 200, responseData: { translatedText: `Buongiorno, posso arrivare prima? [${pair}]` } });
  }
  // the AI: Dutch in, Italian out (and "it" for a message already in Italian). A message to answer is
  // translated together with the reply it proposes (one call), the others with the translator.
  if (u.hostname === 'api.openai.com') {
    const msgs = JSON.parse(String(init?.body)).messages as { role: string; content: string }[];
    const said = msgs[msgs.length - 1]!.content;
    asked.push(`ai:${said}`);
    const dutch = /parkeerplaats/.test(said);
    const content = /receptionist/.test(msgs[0]!.content)
      ? JSON.stringify({ lang: dutch ? 'nl' : 'it', italiano: dutch ? 'Buongiorno, c’è un parcheggio vicino all’hotel?' : '', risposta: dutch ? 'Goedemorgen, ja: er is parkeergelegenheid vlakbij.' : 'Grazie a lei, a presto!', risposta_it: dutch ? 'Buongiorno, sì: c’è un parcheggio vicino.' : '', sospetto: '' })
      : dutch ? JSON.stringify({ lang: 'nl', text: 'Buongiorno, c’è un parcheggio vicino all’hotel?' }) : JSON.stringify({ lang: 'it', text: '' });
    return json({ choices: [{ message: { content } }] });
  }
  if (u.hostname === 'api.telegram.org') {
    const body = init?.body ? (JSON.parse(String(init.body)) as { text?: string }) : {};
    if (body.text) telegram.push(body.text);
    return json({ ok: true, result: { message_id: 1 } });
  }
  return realFetch(url, init);
}) as typeof fetch;

beforeEach(() => {
  telegram = [];
  asked = [];
  translatorDown = false;
});

/** The Telegram send runs after the write (and after the translation): wait for it. */
async function sent(): Promise<string> {
  for (let i = 0; i < 100 && !telegram.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(telegram.length, 1, 'one notice on Telegram');
  return telegram[0]!;
}

let bookingId = '';
test('setup: the owner linked Telegram', async () => {
  const { mutate } = await import('../src/server/db/store');
  mutate((db) => {
    db.telegram.linkedChats = [{ chatId: '111', userId: db.users.find((u) => u.role === 'admin')!.id, name: 'Proprietario', linkedAt: new Date().toISOString() }];
    db.settings.notifications.messaggio_ospite = true;
    const b = db.bookings.find((x) => x.status === 'confirmed')!;
    b.guest.lang = 'pl';
    bookingId = b.id;
  });
});

test('a message in Polish from the guest area: original + Italian on Telegram', async () => {
  const { postMessage } = await import('../src/server/booking-care');
  postMessage(bookingId, 'guest', 'Dzień dobry, czy mogę przyjechać wcześniej?', 'Ospite');
  const text = await sent();
  assert.match(text, /Dzień dobry, czy mogę przyjechać wcześniej\?/, 'the guest’s own words stay');
  assert.match(text, /🇮🇹 <b>In italiano<\/b> <i>\(dal polacco\)<\/i>:\nBuongiorno, posso arrivare prima\? \[pl\|it\]/);
  assert.deepEqual(asked, ['pl|it']);
});

test('Italian stays as it is: no translation asked, nothing added', async () => {
  const { postMessage } = await import('../src/server/booking-care');
  postMessage(bookingId, 'guest', 'Buongiorno, arriviamo verso le 18.', 'Ospite');
  const text = await sent();
  assert.doesNotMatch(text, /In italiano/);
  assert.deepEqual(asked, []);
});

test('an English note on the contact page (language of the page as a hint)', async () => {
  const { mutate } = await import('../src/server/db/store');
  const { notify } = await import('../src/server/events');
  mutate((db) => notify(db, 'messaggio_ospite', 'Nuovo messaggio da Marco', 'Booking: please confirm my room', '/admin/messaggi', { text: 'Booking\nPlease confirm my room, I paid yesterday.', lang: 'en' }));
  const text = await sent();
  assert.match(text, /\(dall’inglese\)/);
  assert.deepEqual(asked, ['en|it']);
});

test('translator down: the notice still goes out, with the original only', async () => {
  translatorDown = true;
  const { postMessage } = await import('../src/server/booking-care');
  postMessage(bookingId, 'guest', 'Dzień dobry, mamy pytanie o parking.', 'Ospite');
  const text = await sent();
  assert.match(text, /mamy pytanie o parking/);
  assert.doesNotMatch(text, /In italiano/);
});

test('with the AI connected: any language (here Dutch), and Italian left alone', async () => {
  process.env.AI_PROVIDER = 'openai';
  process.env.OPENAI_API_KEY = 'sk-test';
  try {
    const { postMessage } = await import('../src/server/booking-care');
    postMessage(bookingId, 'guest', 'Goedemorgen, is er een parkeerplaats bij het hotel?', 'Ospite');
    const text = await sent();
    assert.match(text, /🇮🇹 <b>In italiano<\/b> <i>\(dall’olandese\)<\/i>:\nBuongiorno, c’è un parcheggio vicino all’hotel\?/);

    telegram = [];
    postMessage(bookingId, 'guest', 'Grazie mille, a presto!', 'Ospite');
    assert.doesNotMatch(await sent(), /In italiano/);
    assert.equal(asked.filter((a) => a.startsWith('ai:')).length, 2);
  } finally {
    delete process.env.AI_PROVIDER;
    delete process.env.OPENAI_API_KEY;
  }
});
