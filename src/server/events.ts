import 'server-only';
import { emailTransport } from './integrations';
import { sendEmail } from './email/transport';
import type { AppNotification, Booking, DB, EmailTemplate, Locale, NotificationType, OutboxEmail } from '@/lib/types';
import { afterCommit, mutate, newId } from './db/store';
import { NOTICE_HEADING, renderEmail, type EmailContext } from './email/templates';
import { escapeHtml, sendMessage, telegramConfigured, type InlineButton } from './telegram/api';
import { diffDays, fmtDate } from '@/lib/dates';
import { money } from '@/lib/utils';

export function audit(db: DB, actor: string, action: string, entity: string, entityId: string | null, details: string): void {
  db.audit.unshift({ id: newId('a-'), at: new Date().toISOString(), actor, action, entity, entityId, details });
  if (db.audit.length > 800) db.audit.length = 800;
}

const ICON: Record<NotificationType, string> = {
  nuova_prenotazione: '🛎',
  nuovo_pagamento: '💶',
  prenotazione_cancellata: '✖️',
  nuovo_arrivo: '🧳',
  partenza_oggi: '👋',
  pagamento_non_completato: '⚠️',
  camera_da_controllare: '🧹',
  errore_sincronizzazione: '🔌',
  messaggio_ospite: '✉️',
  report_giornaliero: '📊',
  email_non_inviata: '📭',
};

export const NOTIFICATION_LABELS: Record<NotificationType, string> = {
  nuova_prenotazione: 'Nuova prenotazione',
  nuovo_pagamento: 'Nuovo pagamento',
  prenotazione_cancellata: 'Prenotazione cancellata',
  nuovo_arrivo: 'Nuovo arrivo',
  partenza_oggi: 'Partenza di oggi',
  pagamento_non_completato: 'Pagamento non completato',
  camera_da_controllare: 'Camera da controllare',
  errore_sincronizzazione: 'Errore sincronizzazione',
  messaggio_ospite: 'Messaggio ospite',
  report_giornaliero: 'Report della giornata',
  email_non_inviata: 'Email non inviata',
};

/** Notices about one booking of the hotel: the booking they speak of (from the link to it). */
const BOOKING_NOTICE: NotificationType[] = ['nuova_prenotazione', 'prenotazione_cancellata', 'pagamento_non_completato'];
function noticeBooking(db: DB, type: NotificationType, href: string | null): Booking | undefined {
  if (!BOOKING_NOTICE.includes(type)) return undefined;
  const id = href ? /[?&]id=([^&#]+)/.exec(href)?.[1] : undefined;
  return id ? db.bookings.find((x) => x.id === id) : undefined;
}

const HOW: Record<NonNullable<Booking['paymentMethod']>, string> = { card: 'pagata con carta', cash: 'in contanti all’arrivo', transfer: 'con bonifico', ota: 'tramite il portale' };

/**
 * The Telegram message of a booking notice, one thing per line so it reads at a glance:
 * guest, room, stay, money, contacts, requests; then what happened (cancelled, not paid…).
 */
export function bookingText(db: DB, type: NotificationType, title: string, body: string, b: Booking): string {
  const room = db.rooms.find((r) => r.id === b.roomId);
  const nights = diffDays(b.checkIn, b.checkOut);
  const people = b.adults + b.children;
  const lines = [
    `${ICON[type]} <b>${escapeHtml(title)}</b>`,
    '',
    `👤 <b>${escapeHtml(guestName(b))}</b>`,
    `🛏 ${room ? escapeHtml(`Camera ${room.number}${room.text.title && !room.text.title.includes(room.number) ? ` · ${room.text.title}` : ''}`) : 'Camera da assegnare'}`,
    `📅 ${fmtDate(b.checkIn)} → ${fmtDate(b.checkOut, 'it', { day: 'numeric', month: 'short', year: 'numeric' })} · ${nights === 1 ? '1 notte' : `${nights} notti`} · ${people === 1 ? '1 ospite' : `${people} ospiti`}`,
    `💶 ${money(b.total, 'it', 2)}${b.paymentMethod ? ` · ${HOW[b.paymentMethod]}` : ''}${b.amountPaid > 0 && b.amountPaid < b.total ? ` · versati ${money(b.amountPaid, 'it', 2)}` : ''}`,
  ];
  const contact = [b.guest.phone && `📞 ${escapeHtml(b.guest.phone)}`, b.guest.email && `✉️ ${escapeHtml(b.guest.email)}`].filter(Boolean).join('   ');
  if (contact) lines.push(contact);
  if (b.specialRequests?.trim()) lines.push(`📝 ${escapeHtml(b.specialRequests.trim().slice(0, 300))}`);
  // what happened, in the words of the notice (the guest and the dates are already above)
  const what = type === 'prenotazione_cancellata'
    ? ['Le notti sono di nuovo libere.', /rimborso € [\d.,]+/.exec(body)?.[0]?.replace('rimborso', 'Rimborso')].filter(Boolean).join(' ')
    : type === 'pagamento_non_completato'
      ? `Il pagamento non è stato concluso: le date sono di nuovo libere.${/abbiamo scritto/i.test(body) ? ' Gli abbiamo scritto un’email con il link per finire la prenotazione.' : ''}`
      : '';
  if (what) lines.push('', `<i>${escapeHtml(what)}</i>`);
  return lines.join('\n');
}

/** The button under a notice: straight to the right page of the panel (only with the site's real https address). */
function panelButton(href: string | null): InlineButton[][] | undefined {
  const base = (process.env.APP_URL || '').replace(/\/$/, '');
  if (!href || !/^https:\/\//.test(base)) return undefined;
  return [[{ text: href.startsWith('/admin/prenotazioni') ? '📋 Apri la prenotazione nel pannello' : '📋 Apri nel pannello', url: `${base}${href}` }]];
}

/** Words a guest wrote, in the language they wrote them (lang: the language of their booking or page, a hint). */
export interface GuestWords {
  text: string;
  lang?: Locale | null;
  /** the guest's message to answer: Telegram also shows a reply in their language, with Invia / Modifica / Annulla (see guest-reply) */
  reply?: { messageId: string };
}

/** The proposed reply under a notice (null: none, the notice gets only the Italian translation). */
async function replyBlock(words: GuestWords, room: number): Promise<import('./guest-reply').Proposal | null> {
  if (!words.reply) return null;
  try {
    const { replyProposal } = await import('./guest-reply');
    return await replyProposal(words.reply.messageId, words.lang ?? null, room);
  } catch (e) {
    console.warn('[risposta ospite]', (e as Error).message.slice(0, 160));
    return null;
  }
}

/** The Italian translation under a Telegram notice ("" when it is Italian already or no translator answers). */
async function italianBlock(words: GuestWords): Promise<string> {
  try {
    const { italianForOwner } = await import('./ai/italian');
    const it = await italianForOwner(words.text, words.lang);
    if (!it) return '';
    return `\n\n🇮🇹 <b>In italiano</b>${it.from ? ` <i>(${escapeHtml(it.from)})</i>` : ''}:\n${escapeHtml(it.text.slice(0, 1500))}`;
  } catch (e) {
    console.warn('[traduzione ospite]', (e as Error).message.slice(0, 160));
    return '';
  }
}

/**
 * Records an in-panel notification and, if enabled and configured, forwards it to every
 * linked Telegram chat after the database write succeeded. A booking notice (new, cancelled,
 * not paid) also goes by e-mail to the hotel's own address (see mailHotel).
 */
export function notify(db: DB, type: NotificationType, title: string, body: string, href: string | null = null, guest?: GuestWords): AppNotification {
  // a type added after the settings were saved starts switched on
  const enabled = db.settings.notifications[type] ?? true;
  const configured = telegramConfigured() && db.telegram.linkedChats.length > 0;
  const n: AppNotification = {
    id: newId('n-'),
    type,
    title,
    body,
    href,
    read: false,
    telegram: !enabled ? 'disattivato' : configured ? 'in_coda' : 'non_configurato',
    createdAt: new Date().toISOString(),
  };
  db.notifications.unshift(n);
  if (db.notifications.length > 300) db.notifications.length = 300;
  const booking = noticeBooking(db, type, href);
  mailHotel(db, type, title, body, href, booking);
  if (enabled && configured) {
    const chats = db.telegram.linkedChats.map((c) => c.chatId);
    let text = booking && !booking.demo ? bookingText(db, type, title, body, booking) : `${ICON[type]} <b>${escapeHtml(title)}</b>\n${escapeHtml(body)}`;
    const buttons = panelButton(href);
    // what the guest wrote (a message, a request, a review, the notes of a new booking), also in Italian
    const words = guest ?? (booking && type === 'nuova_prenotazione' && booking.specialRequests?.trim() ? { text: booking.specialRequests, lang: booking.guest.lang } : undefined);
    afterCommit(async () => {
      // a message to answer: the reply proposed in the guest's language (it carries the translation too)
      const proposal = words ? await replyBlock(words, 3900 - text.length) : null;
      if (proposal) {
        // a suspicious message: its links are not tappable in the start of the notice either
        if (proposal.unsafe) text = (await import('./guest-scam')).defangLinks(text);
        text += proposal.text;
      }
      else if (words?.text.trim()) text += await italianBlock(words);
      const markup = proposal ? [...proposal.buttons, ...(buttons ?? [])] : buttons;
      let status: AppNotification['telegram'] = 'inviato';
      const posts: { chatId: string; messageId: number }[] = [];
      for (const chat of chats) {
        try {
          const sent = (await sendMessage(chat, text, markup)) as { message_id?: number } | undefined;
          if (sent?.message_id) posts.push({ chatId: chat, messageId: sent.message_id });
        } catch (e) {
          status = 'errore';
          console.error('[telegram]', (e as Error).message);
        }
      }
      mutate((d) => {
        const x = d.notifications.find((k) => k.id === n.id);
        if (x) x.telegram = status;
        if (status === 'errore') d.telegram.lastError = new Date().toISOString();
        // the messages with the buttons: cleared everywhere once the reply is sent or dropped
        const p = proposal && d.pendingActions.find((k) => k.id === proposal.id);
        if (p && posts.length) p.args = { ...p.args, posts };
      });
    });
  }
  return n;
}

/**
 * A new booking, a cancellation or a booking left unpaid (the guest's contacts, to call them back),
 * by e-mail to the hotel's address (Impostazioni → Hotel), with the booking's details. Only notices
 * about one booking of the hotel (not the portals' calendars, which write to the hotel themselves),
 * never for simulations or demo data, once per booking and kind.
 */
function mailHotel(db: DB, type: NotificationType, title: string, body: string, href: string | null, b: Booking | undefined): void {
  const to = db.settings.hotel.email?.trim();
  if (!to || !b || b.simulated || b.demo) return;
  const kind = type === 'nuova_prenotazione' ? 'nuova' : type === 'prenotazione_cancellata' ? 'cancellata' : 'non_completata';
  // "nuova" is a booking made just now (new dates accepted on an old booking are not a new booking)
  if (kind === 'nuova' && Date.now() - Date.parse(b.createdAt) > 60 * 60_000) return;
  // a cancellation can be announced twice (the reason, then the cancellation itself): one e-mail is enough
  const heading = NOTICE_HEADING[kind];
  if (db.outbox.some((e) => e.template === 'avviso_hotel' && e.bookingId === b.id && e.html.includes(`>${heading}</h1>`))) return;
  const room = db.rooms.find((r) => r.id === b.roomId) ?? null;
  queueEmail(db, 'avviso_hotel', to, { booking: b, room, extra: { notice: { kind, title, body, href } } });
}

/**
 * Addresses on reserved test domains (RFC 2606/6761: example.com/.net/.org, *.example, *.invalid,
 * *.test, *.localhost) belong to demo guests: their e-mails stay in the Outbox and are never handed
 * to SMTP / Make / Cloudflare, so a demo or a test never mails anyone (and never bounces).
 */
export function isTestAddress(email: string): boolean {
  const domain = email.trim().toLowerCase().split('@')[1] ?? '';
  if (!domain) return true;
  const labels = domain.split('.');
  const tld = labels.at(-1) ?? '';
  if (['example', 'invalid', 'test', 'localhost'].includes(tld)) return true;
  return labels.length >= 2 && labels.at(-2) === 'example' && ['com', 'net', 'org'].includes(tld);
}

export function smtpConfigured(): boolean {
  return Boolean(emailTransport());
}

/** Queues an email: always stored in the outbox; really sent only when SMTP is configured. */
export function queueEmail(db: DB, template: EmailTemplate, to: string, ctx: Omit<EmailContext, 'settings'>): OutboxEmail {
  const r = renderEmail(template, { ...ctx, settings: db.settings });
  const email: OutboxEmail = {
    id: newId('em-'),
    to,
    subject: r.subject,
    template,
    html: r.html,
    text: r.text,
    bookingId: ctx.booking?.id ?? null,
    status: 'demo_outbox',
    error: null,
    createdAt: new Date().toISOString(),
    sentAt: null,
  };
  db.outbox.unshift(email);
  if (db.outbox.length > 400) db.outbox.length = 400;
  if (smtpConfigured()) afterCommit(async () => {
    await deliverEmail(email.id);
  });
  return email;
}

/** E-mails about the guest's own booking and money: the owner is told at once when one does not go out. */
const GUEST_KEY: Partial<Record<EmailTemplate, string>> = { conferma: 'conferma della prenotazione', modifica: 'modifica della prenotazione', cancellazione: 'cancellazione', rimborso: 'rimborso' };
/** Tried again by themselves: everything but campaigns (they have their own sending) and the short-lived codes. */
const NO_RETRY: EmailTemplate[] = ['campagna', 'codice_accesso'];
/** From when the e-mail was written: the 2nd try after 5 minutes, the 3rd after 35, the 4th (last) after 3 and a half hours. */
const RETRY_AT_MS = [0, 5 * 60_000, 35 * 60_000, 210 * 60_000];
const MAX_TRIES = RETRY_AT_MS.length;

/**
 * The tries made so far, kept at the end of the error the panel shows ("… (tentativo 2 di 4)"): the
 * owner sees it, and the outbox needs no new column in the tables.
 */
const TRIES = / \(tentativo (\d+) di \d+\)$/;
export function failedTries(e: Pick<OutboxEmail, 'status' | 'error'>): number {
  if (e.status !== 'failed') return 0;
  return Number(TRIES.exec(e.error ?? '')?.[1] ?? 1);
}

/**
 * E-mails that did not go out (the e-mail service did not answer, Gmail's daily limit…): tried again
 * by themselves a few times in the first hours, a few at a time. Runs every minute with the scheduled jobs.
 */
export async function retryEmails(now = Date.now()): Promise<string> {
  if (!smtpConfigured()) return 'email non collegate';
  const { readDb } = await import('./db/store');
  const due = readDb().outbox.filter((e) => {
    const tries = failedTries(e);
    return tries > 0 && tries < MAX_TRIES && !NO_RETRY.includes(e.template) && !isTestAddress(e.to) && now - Date.parse(e.createdAt) >= RETRY_AT_MS[tries]! && now - Date.parse(e.createdAt) < 24 * 3600_000;
  });
  let sent = 0;
  for (const e of due.slice(0, 5)) if ((await deliverEmail(e.id)).ok) sent++;
  return due.length ? `${sent} inviate su ${Math.min(due.length, 5)}` : 'niente da reinviare';
}

export async function deliverEmail(id: string): Promise<{ ok: boolean; error?: string }> {
  if (!smtpConfigured()) return { ok: false, error: 'Email non collegate: il messaggio resta nella Demo Outbox.' };
  const { readDb } = await import('./db/store');
  const email = readDb().outbox.find((e) => e.id === id);
  if (!email) return { ok: false, error: 'Email non trovata' };
  if (isTestAddress(email.to)) return { ok: false, error: 'Indirizzo di prova (dominio riservato): l’email resta nella Outbox e non viene spedita.' };
  try {
    const db = readDb();
    const b = email.bookingId ? db.bookings.find((x) => x.id === email.bookingId) : undefined;
    // the language the e-mail is written in: every template declares it in <html lang="…">
    const lang = /<html lang="([a-z]{2})"/.exec(email.html)?.[1] ?? 'it';
    const meta = { id: email.id, template: email.template, lang, bookingCode: b?.code ?? null, guestName: b ? `${b.guest.firstName} ${b.guest.lastName}`.trim() : null, hotel: db.settings.hotel.name };
    // a notice to the hotel answers to the guest; every other e-mail answers to the hotel
    const guest = email.template === 'avviso_hotel' ? b?.guest.email : undefined;
    const messageId = `<${email.id}.${Date.now().toString(36)}@lancora.hotel>`;
    const transport = emailTransport();
    await sendEmail({ to: email.to, subject: email.subject, html: email.html, text: email.text, unsubscribe: email.listUnsubscribe ?? null, replyTo: guest || db.settings.hotel.email, meta, messageId }, transport);
    // sent from the hotel's own Gmail to itself: make sure it is in "Posta in arrivo", unread
    if (email.template === 'avviso_hotel' && transport?.kind === 'smtp' && transport.source === 'panel') {
      const { keepInInbox } = await import('./mail/mailbox');
      await keepInInbox(email.to, messageId, { from: transport.smtp.from, to: email.to, subject: email.subject, html: email.html, text: email.text }).catch((err) => console.error('[mail] avviso in arrivo', (err as Error).message));
    }
    mutate((d) => {
      const e = d.outbox.find((x) => x.id === id);
      if (e) Object.assign(e, { status: 'sent', sentAt: new Date().toISOString(), error: null });
    });
    return { ok: true };
  } catch (err) {
    const msg = (err as Error).message;
    mutate((d) => {
      const e = d.outbox.find((x) => x.id === id);
      if (!e) return;
      const tries = failedTries(e) + 1;
      Object.assign(e, { status: 'failed', error: `${msg.slice(0, 400)}${tries > 1 ? ` (tentativo ${tries} di ${MAX_TRIES})` : ''}` });
      // the guest is waiting for it (above all the confirmation): the owner hears it now, once
      const what = GUEST_KEY[e.template];
      const b = e.bookingId ? d.bookings.find((x) => x.id === e.bookingId) : undefined;
      if (tries === 1 && what && b && !b.demo && !b.simulated) {
        notify(d, 'email_non_inviata', `Email di ${what} non inviata · ${b.code}`, `${guestName(b)} (${e.to}) non l’ha ricevuta: ${msg.slice(0, 200)}\nIl sito riprova da solo nelle prossime ore; puoi anche reinviarla dalla prenotazione o avvisare l’ospite${b.guest.phone ? ` al ${b.guest.phone}` : ''}.`, `/admin/prenotazioni?id=${b.id}`);
      }
    });
    return { ok: false, error: msg };
  }
}

const CONFIRMATION: Record<OutboxEmail['status'], string> = { sent: 'inviata', failed: 'NON partita', demo_outbox: 'rimasta nella Outbox (email non collegate)' };

/**
 * The latest booking of a guest who wrote from the site (same e-mail), in one line under the message:
 * "I paid but got no confirmation" is answered without searching (status, money received, whether the
 * confirmation left). Empty when that e-mail has no booking.
 */
export function guestBookingLine(db: DB, email: string): string {
  const mail = email.trim().toLowerCase();
  const b = db.bookings.filter((x) => !x.demo && x.guest.email.trim().toLowerCase() === mail).sort((x, y) => y.createdAt.localeCompare(x.createdAt))[0];
  // someone writing "I paid, no confirmation" with no booking at all: the owner sees it at once
  if (!b) return '\nNessuna prenotazione sul sito con questa email';
  const status = b.status === 'confirmed' ? 'confermata' : b.status === 'pending_payment' ? 'in attesa del pagamento' : 'annullata';
  const paid = b.amountPaid > 0 ? ` · pagati ${money(b.amountPaid, 'it', 2)}` : '';
  const sent = db.outbox.find((e) => e.bookingId === b.id && e.template === 'conferma');
  const confirmation = b.status !== 'confirmed' ? '' : ` · email di conferma ${sent ? CONFIRMATION[sent.status] : 'non scritta'}`;
  return `\nPrenotazione ${b.code}: ${fmtDate(b.checkIn)} → ${fmtDate(b.checkOut)} · ${status}${paid}${confirmation}`;
}

export function guestName(b: Booking): string {
  return `${b.guest.firstName} ${b.guest.lastName}`;
}
