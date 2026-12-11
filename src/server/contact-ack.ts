import 'server-only';
import type { DB, GuestMessage, Locale } from '@/lib/types';
import { queueEmail } from './events';
import { scamCheck } from './guest-scam';

/** One "message received" per address a day: the form cannot be used to fill someone's inbox. */
const EVERY_MS = 24 * 60 * 60_000;

/**
 * The automatic "we received your message, we answer soon" (with the useful pages of the site) to
 * whoever writes from the contact page, in the language of the page they wrote from. Not to messages
 * that look like scams (they would learn that someone reads the mailbox), not to the hotel itself,
 * at most once a day per address. true when it was queued.
 */
export function acknowledgeContact(db: DB, m: Pick<GuestMessage, 'name' | 'email' | 'subject' | 'body' | 'createdAt'>, lang: Locale): boolean {
  const to = m.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return false;
  if (to === db.settings.hotel.email.trim().toLowerCase()) return false;
  if (scamCheck(db, m).level === 'truffa') return false;
  const since = Date.now() - EVERY_MS;
  if (db.outbox.some((e) => e.template === 'messaggio_ricevuto' && e.to.trim().toLowerCase() === to && Date.parse(e.createdAt) > since)) return false;
  queueEmail(db, 'messaggio_ricevuto', m.email, { booking: null, room: null, extra: { lang, name: m.name } });
  return true;
}
