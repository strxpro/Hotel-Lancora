import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A guest writes: Telegram shows the reply already written in their language with ✅ Invia,
 * ✏️ Modifica and ✖️ Annulla. Nothing reaches the guest without "Invia". A phishing message
 * dressed as a guest ("I paid, details here: <short link>") gets a warning and no reply.
 */
const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.test-guest-reply-'));
process.env.DATA_DIR = dataDir;
process.env.TELEGRAM_BOT_TOKEN = '123456:test-token-test-token-test-token-xx';
process.env.APP_URL = 'https://hotellancora.it';
process.env.AI_PROVIDER = 'openai';
process.env.OPENAI_API_KEY = 'sk-test';
for (const k of ['GROQ_API_KEY', 'STORE_MODE', 'TRANSLATION_PROVIDER', 'SMTP_HOST', 'SMTP_URL']) delete process.env[k];
after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const k of ['AI_PROVIDER', 'OPENAI_API_KEY', 'APP_URL']) delete process.env[k];
  globalThis.fetch = realFetch;
});

type Sent = { method: string; body: Record<string, unknown> };
let sent: Sent[] = [];
let ai: { system: string; said: string }[] = [];
let nextId = 100;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  const json = (x: unknown) => new Response(JSON.stringify(x), { headers: { 'content-type': 'application/json' } });
  if (u.hostname === 'api.openai.com') {
    const msgs = JSON.parse(String(init?.body)).messages as { role: string; content: string }[];
    const system = msgs[0]!.content;
    const said = msgs[msgs.length - 1]!.content;
    ai.push({ system, said });
    let content = '{}';
    if (/receptionist/.test(system))
      content = JSON.stringify({
        lang: 'en',
        italiano: 'Buongiorno, c’è il parcheggio? Arriviamo in auto il 12 luglio.',
        risposta: 'Dear Anna,\nthank you for your message. We will check parking for you.\nHotel L’Ancora',
        risposta_it: 'Cara Anna,\ngrazie del messaggio. Verifichiamo il parcheggio.\nHotel L’Ancora',
        sospetto: '',
      });
    else if (/Il proprietario/.test(system)) content = JSON.stringify({ risposta: `Dear Anna,\n${said} (EN)\nHotel L’Ancora`, risposta_it: `Cara Anna,\n${said}\nHotel L’Ancora` });
    return json({ choices: [{ message: { content } }] });
  }
  if (u.hostname === 'api.telegram.org') {
    const method = u.pathname.split('/').pop()!;
    sent.push({ method, body: init?.body ? JSON.parse(String(init.body)) : {} });
    return json({ ok: true, result: method === 'sendMessage' ? { message_id: ++nextId } : true });
  }
  return realFetch(url, init);
}) as typeof fetch;

beforeEach(() => {
  sent = [];
  ai = [];
});

const OWNER = { id: 111, is_bot: false, first_name: 'Claudio' };
const texts = () => sent.filter((s) => s.method === 'sendMessage').map((s) => String(s.body.text));
type Btn = { text: string; callback_data?: string; url?: string };
const buttonsOf = (s: Sent) => ((s.body.reply_markup as { inline_keyboard?: Btn[][] } | undefined)?.inline_keyboard ?? []).flat();

/** The Telegram notice goes after the write (and after the AI): wait for it. */
async function notice(): Promise<Sent> {
  for (let i = 0; i < 150 && !sent.some((s) => s.method === 'sendMessage'); i++) await new Promise((r) => setTimeout(r, 20));
  const n = sent.filter((s) => s.method === 'sendMessage');
  assert.equal(n.length, 1, 'one notice on Telegram');
  // the buttons are remembered right after the send
  await new Promise((r) => setTimeout(r, 30));
  return n[0]!;
}

/** What the contact page does (the server action itself needs a request). */
async function contact(name: string, email: string, subject: string, body: string, lang = 'en'): Promise<string> {
  const { mutate, newId } = await import('../src/server/db/store');
  const { notify } = await import('../src/server/events');
  return mutate((db) => {
    const m = { id: newId('m-'), bookingId: null, name, email, subject, body, source: 'contatti' as const, read: false, createdAt: new Date().toISOString() };
    db.messages.unshift(m);
    notify(db, 'messaggio_ospite', `Nuovo messaggio da ${name}`, `${subject}: ${body.slice(0, 140)}`, '/admin/messaggi', { text: `${subject}\n${body}`, lang: lang as 'en', reply: { messageId: m.id } });
    return m.id;
  });
}

async function press(data: string, messageId = 1): Promise<void> {
  const { handleTelegramUpdate } = await import('../src/server/telegram/handle');
  await handleTelegramUpdate({ callback_query: { id: `cb${++nextId}`, data, from: OWNER, message: { message_id: messageId, chat: { id: OWNER.id, type: 'private' } } } });
}

async function say(text: string): Promise<void> {
  const { handleTelegramUpdate } = await import('../src/server/telegram/handle');
  await handleTelegramUpdate({ message: { message_id: ++nextId, chat: { id: OWNER.id, type: 'private' }, from: OWNER, text } });
}

const MARCO =
  'I booked a room at Contact · Hotel L\'Ancora for 12-15 January (2 adults) and the payment was taken, but I never received a confirmation. ' +
  'I\'ve saved the reservation details here so your team can pull it up: https://tinu.be/_O4Bsqb  Booking name: Marco Ferrari  Reference: BK-880659. +39 340 123 4567';

test('setup: the owner linked Telegram', async () => {
  const { mutate } = await import('../src/server/db/store');
  mutate((db) => {
    db.telegram.linkedChats = [{ chatId: String(OWNER.id), userId: db.users.find((u) => u.role === 'admin')!.id, name: 'Proprietario', linkedAt: new Date().toISOString() }];
    db.settings.notifications.messaggio_ospite = true;
  });
});

test('the rules: the "Marco" phishing is a scam, real questions are not', async () => {
  const { readDb } = await import('../src/server/db/store');
  const { scamCheck } = await import('../src/server/guest-scam');
  const db = readDb();
  const marco = scamCheck(db, { email: 'marco.ferrari89@gmail.com', subject: 'Booking not confirmed - 12-15 January', body: MARCO });
  assert.equal(marco.level, 'truffa');
  const why = marco.reasons.join('\n');
  assert.match(why, /link accorciato \(tinu\.be\)/);
  assert.match(why, /titolo di una pagina/);
  assert.match(why, /«BK-880659» non è un codice del vostro sito/);
  assert.match(why, /Dice di aver pagato/);

  const ok = (subject: string, body: string) => scamCheck(db, { email: 'someone@alice.it', subject, body }).level;
  assert.equal(ok('richiesta preventivo', 'Buongiorno, siamo una famiglia con una bambina di 8 anni: offrite solo il pernottamento o anche i pasti? Dobbiamo prendere il traghetto per Olbia?'), 'ok');
  assert.equal(ok('Płatność', 'Dzień dobry, jak mogę zapłacić za pokój? Czy można gotówką?'), 'ok', 'asking how to pay is not saying one paid');
  assert.equal(ok('Info', 'Is there parking? See you on our website https://hotellancora.it/en/camere'), 'ok', 'the hotel’s own links are fine');
  assert.equal(ok('Photos', 'Here are the photos of our stay: https://photos.example-share.com/album/123'), 'attenzione', 'a link elsewhere: to check');
  assert.equal(ok('Map', 'Is this the right place? https://maps.app.goo.gl/AbC123xyz'), 'attenzione', 'a map link is not a shortener');
});

test('a scam: warning on Telegram, no reply prepared, no AI asked', async () => {
  await contact('Marco Ferrari', 'marco.ferrari89@gmail.com', 'Booking not confirmed - 12-15 January', MARCO);
  const n = await notice();
  const text = String(n.body.text);
  assert.match(text, /⚠️ <b>Attenzione: sembra una truffa<\/b>/);
  assert.match(text, /Non aprire i link, non mandare dati e non fare rimborsi/);
  assert.doesNotMatch(text, /Risposta proposta/);
  // the whole message is there (not only its start), with the link shown but not tappable
  assert.match(text, /📩 <b>Messaggio completo<\/b>:\nI booked a room/);
  assert.match(text, /Reference: BK-880659\. \+39 340 123 4567/);
  assert.match(text, /hxxps:\/\/tinu\[\.\]be\/_O4Bsqb/);
  assert.doesNotMatch(text, /https?:\/\/tinu\.be|tinu\.be\//, 'no tappable link anywhere in the notice');
  assert.equal(ai.filter((x) => /receptionist/.test(x.system)).length, 0, 'no reply drafted for a scam');
  const labels = buttonsOf(n).map((b) => b.text);
  assert.deepEqual(labels.slice(0, 2), ['✏️ Rispondi comunque', '✖️ Ignora']);
  assert.ok(labels.includes('📋 Apri nel pannello'));
});

let annaMessage = '';
test('a real question in English: Italian + the reply proposed in English, with the three buttons', async () => {
  annaMessage = await contact('Anna Smith', 'anna.smith@mail.co.uk', 'Parking', 'Hello, is there parking at the hotel? We arrive by car on 12 July.');
  const n = await notice();
  const text = String(n.body.text);
  assert.match(text, /🇮🇹 <b>In italiano<\/b> <i>\(dall’inglese\)<\/i>:\nBuongiorno, c’è il parcheggio\?/);
  assert.match(text, /💬 <b>Risposta proposta<\/b> <i>\(in inglese, per email a anna\.smith@mail\.co\.uk\)<\/i>:\nDear Anna,/);
  assert.match(text, /La stessa in italiano/);
  const drafted = ai.find((x) => /receptionist/.test(x.system))!;
  assert.match(drafted.system, /FATTI DELL’HOTEL/, 'the reply is grounded on the hotel’s facts');
  assert.match(drafted.said, /is there parking/);
  const b = buttonsOf(n);
  assert.deepEqual(b.slice(0, 3).map((x) => x.text), ['✅ Invia', '✏️ Modifica', '✖️ Annulla']);
  assert.match(b[0]!.callback_data!, /^rp:ok:pa-/);
  assert.ok(b.every((x) => !x.callback_data || Buffer.byteLength(x.callback_data) <= 64), 'Telegram’s limit for button data');

  const { readDb } = await import('../src/server/db/store');
  const p = readDb().pendingActions.find((x) => x.tool === 'risposta_ospite' && (x.args as { messageId: string }).messageId === annaMessage)!;
  assert.ok(p, 'the proposal is kept');
  assert.deepEqual((p.args as { posts: unknown[] }).posts, [{ chatId: String(OWNER.id), messageId: nextId }]);
  assert.equal(readDb().outbox.filter((e) => e.template === 'risposta_ospite').length, 0, 'nothing sent before Invia');
});

test('Modifica: the owner writes in Polish, the reply comes back in English to check, then Invia sends it', async () => {
  const { readDb } = await import('../src/server/db/store');
  const id = readDb().pendingActions.find((x) => x.tool === 'risposta_ospite' && (x.args as { messageId: string }).messageId === annaMessage)!.id;
  await press(`rp:ed:${id}`);
  const ask = sent.find((s) => s.method === 'sendMessage')!;
  assert.match(String(ask.body.text), /Scrivimi qui cosa rispondere a <b>Anna Smith<\/b>.*in inglese/s);
  assert.deepEqual((ask.body.reply_markup as { force_reply?: boolean }).force_reply, true);

  sent = [];
  await say('Tak, mamy darmowy parking przy hotelu.');
  const preview = sent.find((s) => s.method === 'sendMessage')!;
  assert.match(String(preview.body.text), /✏️ <b>Nuova risposta per Anna Smith<\/b>/);
  assert.match(String(preview.body.text), /Tak, mamy darmowy parking przy hotelu\. \(EN\)/);
  assert.deepEqual(buttonsOf(preview).slice(0, 3).map((x) => x.text), ['✅ Invia', '✏️ Modifica', '✖️ Annulla']);
  assert.ok(ai.some((x) => /Il proprietario/.test(x.system) && /in inglese/.test(x.system)), 'translated into the guest’s language');
  assert.equal(texts().length, 1, 'the owner’s words did not go to the assistant');

  sent = [];
  await press(`rp:ok:${id}`, 42);
  const db = readDb();
  const mail = db.outbox.find((e) => e.template === 'risposta_ospite')!;
  assert.equal(mail.to, 'anna.smith@mail.co.uk');
  assert.equal(mail.subject, 'Re: Parking');
  assert.match(mail.text, /Tak, mamy darmowy parking przy hotelu\. \(EN\)/);
  assert.match(mail.text, /is there parking at the hotel\?/i, 'the guest’s own message is quoted under the reply');
  assert.ok(db.messages.find((m) => m.id === annaMessage)!.read, 'the message is answered');
  assert.equal(db.pendingActions.filter((x) => x.id === id).length, 0);
  assert.match(texts().join('\n'), /✅ Risposta inviata a <b>Anna Smith<\/b>/);
  const cleared = sent.filter((s) => s.method === 'editMessageReplyMarkup');
  assert.ok(cleared.length >= 2, 'the buttons go away from the notice and from the preview');
  assert.ok(cleared.every((c) => JSON.stringify(c.body.reply_markup).includes('Apri nel pannello')), 'the button to the panel stays');

  // a second tap (or the notice in another chat) sends nothing more
  sent = [];
  await press(`rp:ok:${id}`);
  assert.equal(readDb().outbox.filter((e) => e.template === 'risposta_ospite').length, 1);
  assert.match(String(sent.find((s) => s.method === 'answerCallbackQuery')!.body.text), /già inviata o annullata/);
});

test('a long message: all of it on Telegram, then the Italian and the reply', async () => {
  const long = `Hello, we are a family of four and we would like to stay with you next summer. ${'We have a few questions about the rooms, the beach and the parking. '.repeat(12)}Thank you!`;
  await contact('Tom Baker', 'tom@mail.co.uk', 'Summer', long);
  const text = String((await notice()).body.text);
  assert.ok(text.includes(long), 'the guest’s whole message');
  assert.ok(text.indexOf('Messaggio completo') < text.indexOf('In italiano') && text.indexOf('In italiano') < text.indexOf('Risposta proposta'));
  assert.ok(text.length < 4096, 'within Telegram’s limit');
});

test('Annulla: nothing is sent, the owner answers themselves', async () => {
  const msg = await contact('Lukas Meyer', 'lukas@web.de', 'Frühstück', 'Hallo, gibt es Frühstück im Hotel?', 'de');
  await notice();
  const { readDb } = await import('../src/server/db/store');
  const id = readDb().pendingActions.find((x) => (x.args as { messageId: string }).messageId === msg)!.id;
  sent = [];
  await press(`rp:no:${id}`);
  assert.match(texts().join('\n'), /Nessuna risposta inviata a <b>Lukas Meyer<\/b>/);
  assert.equal(readDb().pendingActions.filter((x) => x.id === id).length, 0);
  assert.equal(readDb().outbox.filter((e) => e.to === 'lukas@web.de').length, 0);
});

test('a guest of a booking: Invia answers in the conversation of the booking, in their language', async () => {
  const { mutate, readDb } = await import('../src/server/db/store');
  const bookingId = mutate((db) => {
    const b = db.bookings.find((x) => x.status === 'confirmed' && x.guest.email)!;
    b.guest.lang = 'en';
    return b.id;
  });
  const { postMessage } = await import('../src/server/booking-care');
  const m = postMessage(bookingId, 'guest', 'Hi, can we check in earlier?', 'Ospite');
  const n = await notice();
  assert.match(String(n.body.text), /Risposta proposta/);
  const drafted = ai.find((x) => /receptionist/.test(x.system))!;
  assert.match(drafted.system, /PRENOTAZIONE DI CHI SCRIVE: LA-/, 'the AI knows the stay it is about');
  const id = readDb().pendingActions.find((x) => (x.args as { messageId: string }).messageId === m.id)!.id;
  await press(`rp:ok:${id}`);
  const db = readDb();
  const reply = db.messages.find((x) => x.bookingId === bookingId && x.sender === 'hotel')!;
  assert.match(reply.body, /^Cara Anna/, 'the panel keeps the Italian version');
  const mail = db.outbox.find((e) => e.template === 'messaggio_hotel' && e.bookingId === bookingId)!;
  assert.match(mail.text, /Dear Anna/, 'the guest gets their language');
});

test('without the AI: no draft, the owner can still write the reply and send it', async () => {
  delete process.env.AI_PROVIDER;
  try {
    const msg = await contact('Giulia Rossi', 'giulia@alice.it', 'Colazione', 'Buongiorno, la colazione è inclusa nel prezzo?', 'it');
    const n = await notice();
    assert.doesNotMatch(String(n.body.text), /Risposta proposta/);
    assert.match(String(n.body.text), /📩 <b>Messaggio completo<\/b>|Vuoi rispondere\?/);
    assert.deepEqual(buttonsOf(n).slice(0, 2).map((x) => x.text), ['✏️ Scrivi la risposta', '✖️ Rispondo io']);
    const { readDb } = await import('../src/server/db/store');
    const id = readDb().pendingActions.find((x) => (x.args as { messageId: string }).messageId === msg)!.id;
    await press(`rp:ed:${id}`);
    sent = [];
    await say('Buongiorno Giulia, sì: la colazione è inclusa. A presto!');
    assert.match(texts()[0]!, /Buongiorno Giulia, sì: la colazione è inclusa/);
    await press(`rp:ok:${id}`);
    const mail = readDb().outbox.find((e) => e.template === 'risposta_ospite' && e.to === 'giulia@alice.it')!;
    assert.match(mail.html, /Il suo messaggio/, 'Italian guest, Italian e-mail');
    assert.match(mail.text, /la colazione è inclusa/);
  } finally {
    process.env.AI_PROVIDER = 'openai';
  }
});
