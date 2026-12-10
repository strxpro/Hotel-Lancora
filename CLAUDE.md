# Hotel L'Ancora — note per Claude

- **Sito in produzione, finito e usato da ospiti veri: https://hotellancora.it** (anche hotellancora.vercel.app).
  Ogni modifica deve essere sicura: niente da rompere, niente da riscrivere senza motivo.
- `main` e `vercel` = produzione (Vercel pubblica da lì). Prima di portarci qualcosa: `npx tsc --noEmit -p .`,
  `npm test` e `npm run build` tutti verdi; solo fast-forward, mai force-push; poi controllare lo stato del deploy
  (`gh api repos/strxpro/Hotel-Lancora/commits/<sha>/status`).
- **Mai cancellare dati** (prenotazioni, ospiti, messaggi, pagamenti), né in locale né nel database online.
- Il proprietario scrive in polacco: rispondere in polacco, semplice. Pannello, codice e commit sono in italiano.
- Dati: un solo documento JSON (`data/db.json` in locale, Supabase `hotel_state` online con `STORE_MODE=cloud`);
  le tabelle Supabase sono solo un'esportazione (`src/server/db/tables.ts`): evitare nuove colonne SQL.
- Nei file `'use server'` ogni export è un'azione pubblica: gli helper vanno in altri moduli.
- Prova locale del pannello: `SITE_LOCK=off DEMO_MODE=true SESSION_SECRET=… DATA_DIR=<cartella temporanea> npx next dev`
  (mai sulla cartella `data/` vera); `next dev` crea `AGENTS.md`: non va committato.
