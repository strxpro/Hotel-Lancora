import Link from 'next/link';
import { AlertTriangle, Check, CircleHelp } from 'lucide-react';
import type { StripePayment, StripePayments } from '@/server/payments/stripe-payments';
import { fmtDate, todayISO } from '@/lib/dates';
import { cn, money } from '@/lib/utils';
import { Badge, Card } from './ui';

const WARN = new Set<StripePayment['state']>(['not_recorded', 'booking_gone']);

function what(p: StripePayment): React.ReactNode {
  const code = p.code ?? '';
  const link = (text: string) => (p.bookingId ? <Link href={`/admin/prenotazioni?id=${p.bookingId}`} className="underline decoration-gold underline-offset-2">{text}</Link> : text);
  switch (p.state) {
    case 'ok':
      return <>{link(code)}{p.guest ? ` · ${p.guest}` : ''}</>;
    case 'not_recorded':
      return <>Pagato su Stripe ma non segnato nella prenotazione {link(code)}: aprila e controlla l’incasso.</>;
    case 'booking_gone':
      return <>La prenotazione {code} non c’è più nel pannello: registrala di nuovo oppure rimborsa da Stripe.</>;
    default:
      return 'Nessuna prenotazione collegata: pagamento fatto fuori dal sito (per esempio una prova o un link di Stripe).';
  }
}

/** Pagamenti: what Stripe really received in the last 90 days, each with the booking it belongs to. */
export function StripePaymentsCard({ data }: { data: StripePayments }) {
  const warn = data.list.filter((p) => WARN.has(p.state)).length;
  return (
    <Card
      className="mt-4"
      padded={false}
      title="Pagamenti con carta su Stripe"
      action={warn ? <Badge tone="red">Da controllare · {warn}</Badge> : data.mode === 'test' ? <Badge tone="gold">Prova</Badge> : null}
    >
      <p className="border-b border-line px-5 py-3 text-xs leading-relaxed text-mist">
        Quello che Stripe ha ricevuto negli ultimi 90 giorni, con la prenotazione di ognuno. Stripe trattiene le sue commissioni: per questo il saldo “Disponibile” è un po’ più basso dei pagamenti.
      </p>
      {data.error ? (
        <p className="px-5 py-4 text-sm text-mist">Stripe non risponde in questo momento: riapri la pagina tra un minuto.</p>
      ) : !data.list.length ? (
        <p className="px-5 py-4 text-sm text-mist">Nessun pagamento con carta su Stripe negli ultimi 90 giorni.</p>
      ) : (
        <ul className="thin-scroll max-h-[26rem] divide-y divide-line overflow-auto">
          {data.list.map((p) => {
            const bad = WARN.has(p.state);
            const Icon = p.state === 'ok' ? Check : bad ? AlertTriangle : CircleHelp;
            return (
              <li key={p.id} className={cn('flex items-start gap-3 px-5 py-3.5', bad && 'bg-terracotta/[0.05]')}>
                <span className={cn('mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full', p.state === 'ok' ? 'bg-sage/15 text-sage' : bad ? 'bg-terracotta/10 text-terracotta' : 'bg-sand-2 text-mist')}>
                  <Icon className="h-3.5 w-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate text-sm font-semibold text-navy">{p.name || p.email || 'Ospite senza nome'}</p>
                    <p className="shrink-0 text-sm font-semibold tabular-nums text-navy">{money(p.amount, 'it', 2)}</p>
                  </div>
                  <p className="mt-0.5 text-xs text-mist [overflow-wrap:anywhere]">
                    {fmtDate(todayISO(new Date(p.at)), 'it', { day: 'numeric', month: 'short', year: 'numeric' })}
                    {p.name && p.email ? ` · ${p.email}` : ''}
                    {p.refunded > 0 ? ` · rimborsati ${money(p.refunded, 'it', 2)}` : ''}
                  </p>
                  <p className={cn('mt-1 text-xs leading-relaxed', bad ? 'text-terracotta' : 'text-navy/80')}>{what(p)}</p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
