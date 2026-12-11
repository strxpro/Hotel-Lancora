import 'server-only';
import type { DB } from '@/lib/types';

/**
 * Messages that only look like guests: the phishing that reaches small hotels through the contact
 * form ("I paid but got no confirmation, the details are here: <short link>"). Plain rules, no AI:
 * they work without any key and they never send the message anywhere.
 *
 *  - truffa: a strong sign (a shortened link, the hotel's name copied from the title of a page of the
 *    site), or two weaker ones. Telegram proposes no reply: the owner is told not to open the links.
 *  - attenzione: one weaker sign (an external link, a booking code that is not the hotel's, a payment
 *    that is not in the panel). The reply is proposed anyway, with the note.
 */
export interface ScamCheck {
  level: 'ok' | 'attenzione' | 'truffa';
  /** in Italian, one sentence each: what looks wrong */
  reasons: string[];
}

/** Services that hide where a link goes. */
const SHORTENERS = new Set([
  'bit.ly', 'bitly.com', 'tinyurl.com', 'tinu.be', 't.co', 'goo.gl', 'is.gd', 'v.gd', 'cutt.ly', 'rb.gy', 'shorturl.at', 'shorturl.com',
  'tiny.cc', 'tiny.one', 'ow.ly', 'rebrand.ly', 't.ly', 's.id', 'buff.ly', 'surl.li', 'u.to', 'clck.ru', 'qrco.de', 'bl.ink', 'short.io',
  'shor.by', 'urlz.fr', 'gg.gg', 'x.co', 'lnkd.in', 'did.li', '2.gy', 'tr.ee', 'shrtco.de', 'cli.re', 'n9.cl', 'tiny.pl', 'shorturl.gg',
  'linktr.ee', 'qr.ae', 'snip.ly', 'urlr.me', 'kurzelinks.de', 'tny.im', 'chilp.it', 'shrinke.me', 'adf.ly', 'ouo.io', 'href.li',
]);
/** Short links that belong to a map, not to a stranger. */
const MAP_LINKS = /^(maps\.app\.goo\.gl|goo\.gl\/maps)/;

const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"'()[\]]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,12}\/[^\s<>"'()[\]]*/gi;

function hostOf(link: string): { host: string; path: string } {
  const bare = link.replace(/^https?:\/\//i, '').replace(/[.,;:!?]+$/, '');
  const slash = bare.indexOf('/');
  const host = (slash < 0 ? bare : bare.slice(0, slash)).toLowerCase().replace(/^www\./, '').replace(/:\d+$/, '');
  return { host, path: slash < 0 ? '' : bare.slice(slash) };
}

/** The hotel's own addresses: links to them are fine. */
function ownHosts(): string[] {
  const list = ['hotellancora.it', 'hotellancora.vercel.app'];
  try {
    if (process.env.APP_URL) list.push(new URL(process.env.APP_URL).hostname.replace(/^www\./, ''));
  } catch {
    /* an address that is not a URL: only the known ones */
  }
  return list;
}
const isOwn = (host: string, own: string[]) => own.some((o) => host === o || host.endsWith(`.${o}`));

/** A short host with a random-looking path: the shape of a shortened link even when the service is new. */
const looksShort = (host: string, path: string) => host.length <= 9 && /^[a-z0-9]{1,5}\.[a-z]{2,4}$/.test(host) && /^\/[\w-]{4,12}\/?$/.test(path) && /\d|[A-Z_]/.test(path);

/** Someone who says they already paid (not a question about how to pay), in the languages guests write in. */
const PAID = /\b(?:i|we)\s+(?:have\s+|had\s+)?(?:already\s+)?paid\b|\bpayment\s+(?:was|has\s+been|had\s+been)\s+(?:taken|made|charged|processed|debited|deducted)|\b(?:was|were|been|got)\s+charged\b|\bcharged\s+(?:my|our|me|us)\b|\bho\s+(?:già\s+|gia\s+)?pagato|\babbiamo\s+(?:già\s+|gia\s+)?pagato|\bpagamento\s+(?:è|e)\s+stato|\baddebitat|\bprelevat|zap[łl]aci(?:[łl]em|[łl]am|li[śs]my|[łl]y[śs]my)|\bpobra(?:no|li)\b|obci[ąa][żz]on|\b(?:habe|haben)\s+(?:bereits\s+|schon\s+)?(?:bezahlt|gezahlt)|\babgebucht|\b(?:j['’]ai|nous\s+avons)\s+(?:déjà\s+)?pay[ée]|\bd[ée]bit[ée]|\bpr[ée]lev[ée]|\b(?:he|hemos)\s+(?:ya\s+)?pagado|\bme\s+(?:han\s+)?cobrado/i;
/** "Reference: XX-123456", "booking number ABC123"…: a code the guest gives to be looked up. */
const REFERENCE = /\b(?:reference|ref|booking|reservation|confirmation|codice(?:\s+di)?\s+prenotazione|numero\s+(?:di\s+)?prenotazione|riferimento|numer\s+rezerwacji|kod\s+rezerwacji|buchungsnummer|buchungscode|r[ée]f[ée]rence|num[ée]ro\s+de\s+r[ée]servation|referencia|n[uú]mero\s+de\s+reserva)(?:\s*(?:number|no\.?|nr\.?|id|code|#))?\s*[:#.]?\s*([A-Z0-9][A-Z0-9-]{3,20})\b/gi;

/**
 * What looks wrong in a message to the hotel. `email` is the sender's address: a guest who says they
 * paid has a booking with it; `when` is when the message arrived (the bookings made before it count).
 */
export function scamCheck(db: DB, m: { email: string; subject: string; body: string; createdAt?: string }): ScamCheck {
  const text = `${m.subject}\n${m.body}`;
  const strong: string[] = [];
  const weak: string[] = [];
  const own = ownHosts();

  const links = [...text.matchAll(LINK)].map((x) => hostOf(x[0])).filter((l) => l.host.includes('.') && !/@/.test(l.host));
  const short = links.find((l) => !MAP_LINKS.test(l.host + l.path) && (SHORTENERS.has(l.host) || looksShort(l.host, l.path)));
  if (short) strong.push(`Contiene un link accorciato (${short.host}): nasconde il sito vero, di solito una pagina che ruba password o installa virus.`);
  else {
    const out = links.find((l) => !isOwn(l.host, own));
    if (out) weak.push(`Contiene un link a un altro sito (${out.host}): aprilo solo se sei sicuro di chi scrive.`);
  }

  // "a room at Contact · Hotel L'Ancora": the title of the page, copied by a program that fills in forms
  const name = db.settings.hotel.name.trim();
  const nameRe = name ? name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[’'`]/g, "['’`]?").replace(/\s+/g, '\\s*') : '';
  const titled = nameRe && (new RegExp(`[\\p{L}\\p{N}]\\s*[·•|]\\s*${nameRe}`, 'iu').test(text) || new RegExp(`${nameRe}\\s*[·•|]\\s*[\\p{L}]`, 'iu').test(text));
  if (titled) strong.push('Il nome dell’hotel è scritto come il titolo di una pagina del sito (es. «Contact · Hotel L’Ancora»): un messaggio fatto in automatico, non da una persona.');

  // the first code with letters and digits (a portal's number has only digits: never flagged)
  const ref = [...text.matchAll(REFERENCE)].map((x) => x[1]!.toUpperCase()).find((c) => /[A-Z]/.test(c) && /\d/.test(c));
  if (ref) {
    const ours = /^LA-[A-Z0-9]{5}$/.test(ref);
    const known = db.bookings.some((b) => b.code.toUpperCase() === ref || (b.otaRef ?? '').toUpperCase() === ref);
    if (!known) weak.push(ours ? `Il codice ${ref} non esiste nel pannello.` : `Il codice «${ref}» non è un codice del vostro sito (i vostri sono come LA-7Q24N) e non è nel pannello.`);
  }

  const email = m.email.trim().toLowerCase();
  const booked = email && db.bookings.some((b) => b.guest.email.trim().toLowerCase() === email);
  if (PAID.test(text) && !booked) weak.push('Dice di aver pagato, ma con la sua email non c’è nessuna prenotazione né pagamento nel pannello.');

  const reasons = [...strong, ...weak];
  const level = strong.length || weak.length >= 2 ? 'truffa' : weak.length ? 'attenzione' : 'ok';
  return { level, reasons };
}

/**
 * Links of a suspicious message made harmless for Telegram (which turns them into links one tap away):
 * "https://tinu.be/x" → "hxxps://tinu[.]be/x". The owner still reads where they point.
 */
export function defangLinks(text: string): string {
  return text.replace(LINK, (l) => l.replace(/^http/i, 'hxxp').replace(/\./g, '[.]'));
}
