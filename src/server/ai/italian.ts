import 'server-only';
import type { Locale } from '@/lib/types';
import { getProvider, parseJsonLoose } from './provider';
import { translateFields } from './content';
import { translationsMode } from '../integrations';
import { detectLang } from '../assistant/extras';
import { normIt } from '../assistant/dates-it';

/** "dal polacco": the languages guests write in most, by ISO code (others: no name, only the text). */
export const FROM: Record<string, string> = {
  en: 'dall’inglese', pl: 'dal polacco', de: 'dal tedesco', fr: 'dal francese', es: 'dallo spagnolo', pt: 'dal portoghese',
  nl: 'dall’olandese', ru: 'dal russo', uk: 'dall’ucraino', cs: 'dal ceco', sk: 'dallo slovacco', sv: 'dallo svedese',
  da: 'dal danese', no: 'dal norvegese', fi: 'dal finlandese', hu: 'dall’ungherese', ro: 'dal rumeno', el: 'dal greco',
  tr: 'dal turco', ja: 'dal giapponese', zh: 'dal cinese', ko: 'dal coreano', ar: 'dall’arabo', he: 'dall’ebraico', ca: 'dal catalano',
};

export interface Italian {
  text: string;
  /** "dal polacco", when the language is known */
  from: string | null;
  /** the language the guest wrote in (ISO 639-1), when known */
  lang?: string | null;
}

/** Words only an Italian sentence has (MyMemory needs to know the language it starts from). */
const ITALIAN = new Set(['buongiorno', 'buonasera', 'ciao', 'salve', 'grazie', 'vorrei', 'vorremmo', 'possiamo', 'posso', 'arriviamo', 'arrivo', 'prenotazione', 'notte', 'notti', 'anche', 'perche', 'abbiamo', 'siamo', 'sono', 'della', 'delle', 'degli', 'nella', 'sulla', 'quando', 'cosa', 'molto', 'gentile', 'cordiali', 'saluti', 'che', 'gli', 'stanza', 'domani', 'oggi', 'verso', 'ancora']);
export const looksItalian = (text: string) => normIt(text).split(/[^a-z]+/).some((w) => ITALIAN.has(w));

const same = (a: string, b: string) => a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * What a guest wrote (any language), in Italian for the owner's Telegram. null when it is already
 * Italian, when no translator is connected, or when the translator fails or takes longer than `ms`:
 * the owner then reads the guest's own words, as before.
 */
export async function italianForOwner(raw: string, hint?: Locale | null, ms = 8000): Promise<Italian | null> {
  const text = raw.replace(/\r/g, '').trim().slice(0, 1200);
  if (text.replace(/[^\p{L}]/gu, '').length < 2) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((ok) => (timer = setTimeout(() => ok(null), ms)));
  try {
    return await Promise.race([translate(text, hint ?? null), late]);
  } catch (e) {
    console.warn('[traduzione ospite]', (e as Error).message.slice(0, 160));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function translate(text: string, hint: Locale | null): Promise<Italian | null> {
  const provider = getProvider();
  if (provider) {
    const raw = await provider.complete(
      [
        {
          role: 'system',
          content: [
            'Traduci in italiano il messaggio che un ospite ha scritto a un piccolo hotel in Sardegna. Può essere in qualsiasi lingua.',
            'Traduci fedelmente: stesso senso e tono, stessi a capo. Lascia invariati nomi, date, numeri, codici di prenotazione, email, telefoni e link. Non rispondere al messaggio e non aggiungere nulla.',
            'Rispondi solo con JSON {"lang": codice ISO 639-1 della lingua originale, "text": la traduzione italiana}. Se il messaggio è già in italiano rispondi {"lang":"it","text":""}.',
          ].join('\n'),
        },
        { role: 'user', content: text },
      ],
      { json: true, temperature: 0.1, maxTokens: 1200 },
    );
    const j = parseJsonLoose<{ lang?: unknown; text?: unknown }>(raw);
    const lang = typeof j?.lang === 'string' ? j.lang.trim().toLowerCase().slice(0, 2) : '';
    const it = typeof j?.text === 'string' ? j.text.trim() : '';
    if (lang === 'it' || !it || same(it, text)) return null;
    return { text: it, from: FROM[lang] ?? null, lang: /^[a-z]{2}$/.test(lang) ? lang : null };
  }
  if (translationsMode() === 'mymemory') {
    // MyMemory needs the language it starts from: read from the words, else the guest's language
    const guess = detectLang(text);
    const source = guess !== 'it' ? guess : hint && hint !== 'it' && !looksItalian(text) ? hint : null;
    if (!source) return null;
    const t = await translateFields({ text }, 'it', source);
    const it = t?.text?.trim() ?? '';
    if (!it || same(it, text)) return null;
    return { text: it, from: FROM[source] ?? null, lang: source };
  }
  return null;
}
