# Danero — instrukce pro vývoj

Český SaaS hlídač daní z investic (konkurence Taxomatu). Uživatel „Jan" je OSVČ
v paušálním režimu, obchoduje přes Trading212 — je zároveň první testovací uživatel.

## Architektura (monorepo, pnpm + Turborepo, TypeScript)

- `packages/shared` — kanonický model transakcí (Zod v4), Decimal peníze, ISO datumy
- `packages/engine` — **čistý daňový engine bez I/O**; implementuje pravidla
  **R-01…R-15 z `docs/02-danova-pravidla.md`** (závazná specifikace! testy na ně odkazují)
- `packages/importers` — parsery brokerů → kanonický model, dedupe (FNV obsahu),
  T212 API klient, rekonciliace pozic
- `apps/web` — Next.js 16 App Router, Tailwind v4, Better Auth (+2FA), Drizzle;
  lokálně PGlite v `.data/` (migrace při startu), produkčně Postgres přes `DATABASE_URL`

Klíčový invariant: transakce v DB jsou zdroj pravdy, každý výpočet je čistá funkce
a jde reprodukovat od nuly. Engine nikdy nevidí formát brokera.

## Příkazy

```bash
pnpm dev                          # dev server :3000 (obsazený port: PORT=3001)
pnpm build && pnpm typecheck && pnpm test && pnpm lint   # musí být zelené před commitem
pnpm --filter @danero/web db:generate   # nová Drizzle migrace po změně schema.ts
```

Reálná anonymizovaná data Jana: `packages/importers/test/fixtures/real/*.csv`
(gitignored) — `real.test.ts` je automaticky testuje; používej je k verifikaci.

## Pravidla (závazná)

1. **Jazyk: česky mluvíme na uživatele, anglicky programujeme.**
   - **Česky:** všechno, co člověk čte — UI texty, chybové hlášky, e-maily,
     dokumentace, komentáře v kódu, popisy testů (`it('…')`), commit messages.
     A taky dvě věci, které vypadají jako kód, ale uživatel je vidí:
     **URL aplikačních stránek** (`/prihlaseni`, `/zapomenute-heslo`) a
     **`name` atributy formulářových polí** (`heslo`, `jmeno`, `kod`).
   - **Anglicky:** všechny identifikátory bez výjimky — proměnné, funkce, typy,
     sloupce v DB, klíče v JSON odpovědích, interní API routy (`/api/cron/*`),
     názvy souborů, podpříkazy skriptů, id jobů a vstupů v GitHub Actions.
   - **Když váháš:** přečte to uživatel → česky. Zpracovává to stroj → anglicky.
   - ⚠️ Ověřeno bolestí (5. 8. 2026): do kódu se vloudily identifikátory jako
     `hranice`, `smazane`, `akce`, `udrzba` a musely se plošně přepisovat.
     Zbytek repozitáře je důsledně anglický — drž to.
2. **Daňová logika jen podle docs/02** — každé pravidlo má ID R-xx; nové pravidlo
   nejdřív doplň do docs/02 (se zdrojem: paragraf, pokyn GFŘ), pak implementuj,
   testy odkazují na R-xx. Sporné výklady = konfigurační přepínač: **default bezpečný**,
   ale aplikace spočítá a ukáže, co by výhodnější výklad znamenal (+ poctivé riziko).
3. **Žádný daňový žargon v UI bez vysvětlení** jednou větou. Neptej se uživatele na
   nic, co jde zjistit z dat (např. W-8BEN detekujeme ze srážek).
4. **Nikdy nevyžaduj manuální kroky od Jana** během vývoje — všechno ověřuj
   automatizovaně (unit, E2E, curl na běžící instanci, reálné fixtury). Ptej se ho
   jen na produktová rozhodnutí nebo věci vyžadující jeho účty/klíče.
5. **Workflow každého uzavřeného celku**: implementace → testy (unit + E2E kde dává
   smysl) → ověření na běžící lokální instanci → `/code-review` a oprava nálezů →
   případný refaktoring → zelená pipeline → commit na main (česky, věcně).
6. Peníze **výhradně Decimal** (nikdy number), DB `numeric`/string. Datumy ISO stringy.
7. Bezpečnost: broker klíče jen read-only + AES-256-GCM (lib/crypto.ts), žádné
   secrety v kódu (produkce = env, dev = vygenerované v `.data/`), tenancy přes
   userId v každém dotazu.
8. **Identifikace provozovatele NIKDY do kódu** — jméno, IČO, adresa, e-mail
   i telefon jdou z `DANERO_OPERATOR_*` / `DANERO_CONTACT_*` (`lib/contact.ts`).
   Repozitář je veřejný a pod AGPL: cizí self-hoster nemá vozit Janovu
   identitu a hlavně **jednou commitnutá adresa z historie nezmizí** ani po
   přestěhování. Kvůli tomu se 10. 8. 2026 přepisovala historie (148 commitů,
   force push) — podruhé už to nepůjde levně, až budou forky. Hlídá to strážný
   test v `test/email-legal.test.ts` a `/api/health` (`operatorContact`).
   **Vědomá výjimka (9. 10. 2026):** kontakt původního projektu a vlastník
   značky v dokumentech repozitáře (`SECURITY.md`, `CONTRIBUTING.md`,
   `TRADEMARK.md`, příjemce DMARC v `docs/08`, šablona issue) zůstávají — patří
   k projektu, ne k instanci, a strážný test proto soubory `.md` neprochází.
   Do kódu aplikace (`app`, `lib`, `components`), fixtur a testů výjimka neplatí.

## Známé zrady (ověřeno provozem — neobjevuj znovu)

- **PGlite je tolerantnější než produkční Postgres.** `Date` v syrovém `sql`
  fragmentu PGlite spolkne, ale postgres.js ho odmítne („Received an instance of
  Date") — takhle se 6. 8. 2026 dostal do produkce rozbitý import výpisů
  i hodinová záchrana jobů, protože všechny testy jedou na PGlite. Do syrového
  SQL dávej data přes `ts()` z `lib/sql.ts`. Testy citlivé na driver patří do
  `test/postgres-compat.test.ts`, který v CI běží proti opravdovému Postgresu
  (`TEST_DATABASE_URL`; lokálně stačí docker kontejner).
  **Lokálně se ten soubor bez `TEST_DATABASE_URL` přeskakuje** — po zásahu do
  importu ho před pushem pusť proti místnímu klastru (postup níž), jinak se
  o zastaralém očekávání dozvíš až z červené CI po nasazení (13. 10. 2026).
- **`db.transaction()` + pád spojení = výjimka, kterou nejde odchytit.**
  postgres.js 3.4.9 pošle po pádu spojení `ROLLBACK` do už zavřeného
  REZERVOVANÉHO spojení a spadne v `setImmediate` na `socket.write` nad `null` —
  mimo jakýkoli náš `try/catch` i mimo promise (3/3 reprodukce na ostrém
  Postgresu přes `pg_terminate_backend`; bez transakce se tentýž pád vrátí jako
  obyčejné odmítnuté promise). Import proto atomicitu NEDĚLÁ transakcí, ale
  **pořadím zápisů**: nejdřív dávka, pak transakce, nakonec oprava počtů, takže
  transakce bez dávky nevznikne ani při pádu uprostřed (K5-08) — a hlídá to
  cizí klíč `transactions.batch_id → import_batches.id` (migrace 0042, která
  osiřelým řádkům dávku nejdřív dopočítá). Kde transakci opravdu potřebujeme
  (`undoImportBatch`, uložení klíčů brokera), je to vědomý kompromis.
- **Datovou migraci pusť dvakrát, než ji commitneš.** Migrace 0032 přečíslovala
  `dedupe_key` na `<broker>|<otisk>|<pořadí>` a při druhém běhu padala na
  primárním klíči: `ORDER BY dedupe_key` je TEXTOVÉ, takže pořadí 10 leží mezi
  1 a 2 a řádku s desítkou se přidělila dvojka, kterou už měl někdo jiný.
  Chytil to až test proti opravdovému Postgresu s daty z předchozího běhu —
  na PGlite s čerstvou fixturou se to neprojeví. Druhý běh není teorie: obnova
  ze zálohy, ruční spuštění, přesun databáze. Řešení bylo omezit UPDATE jen na
  řádky se starým tvarem klíče (`NOT LIKE '%|%|%'`).
- **PL/pgSQL port `fnv1a64` XORuje CELOU UTF-16 jednotku, ne jen spodní bajt.**
  Osmibitová varianta z migrace 0031 („obsah je stejně ASCII") se u instrumentu
  s diakritikou rozešla s TypeScriptem (`ČEZ`: SQL fd99…, TS 289d…) — a `isin`
  je v modelu obyčejný string, takže si ho uživatel přes univerzální šablonu
  zapíše, jak chce.
- **Ostrý Postgres: docker na tomhle stroji JE** (ověřeno 23. 8. 2026 — `docker ps`
  i `docker images` běží; dřívější poznámka „docker tu není" byla zastaralá
  a `scripts/db.sh backup` si bez něj kontejner s `pg_dump` nepůjčí).
  ⚠️ **Publikované porty kontejneru ale z WSL nedosáhneš** (ověřeno 31. 8. 2026:
  `docker run -p 55433:5432 postgres:17` naběhne, `psql` na něj visí do timeoutu),
  takže na `TEST_DATABASE_URL` je spolehlivější lokální klastr
  (`/usr/lib/postgresql/16/bin`): `initdb -D <dir> -U postgres --auth=trust`
  a `pg_ctl -D <dir> -o "-p 5433 -k /tmp/nejaky-kratky-adresar" -l <log> -w start`.
  Dvě pasti naráz: socket delší než 107 znaků server odmítne (scratchpad na `-k`
  nestačí) a **porty nad ~15000 hlásí „Address already in use", i když nikdo
  neposlouchá** (WSL si je drží jako dynamický rozsah) — proto 5433, ne 55433.
  ⚠️ **Od 7. 11. 2026 tam serverové binárky nejsou** (zůstal jen klient, `initdb`
  chybí). Funguje test v kontejneru se sdílenou sítí:
  `docker run -d --name pg --network host -e POSTGRES_PASSWORD=test -e
  POSTGRES_DB=danero_test -e PGPORT=5433 postgres:17-alpine` a pak
  `docker run --rm --network container:pg --user $(id -u):$(id -g) -e HOME=/tmp
  -e TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:5433/danero_test
  -v $PWD:$PWD -w $PWD/apps/web mcr.microsoft.com/playwright:v1.59.1-noble node
  <cesta k vitest.mjs> run test/postgres-compat.test.ts` (cesta přes
  `readlink -f apps/web/node_modules/vitest`). Obraz musí být s glibc —
  v alpine chybí nativní rollup.
  **Nejrychlejší cesta bez dockeru i bez roota** (ověřeno 28. 12. 2026, kdy
  docker neběžel): ve scratchpadu `apt-get download postgresql-17
  postgresql-client-17`, oba balíčky rozbalit `dpkg -x <deb> <dir>` a pustit
  `initdb` a `pg_ctl` z `<dir>/usr/lib/postgresql/17/bin` podle postupu výš
  (port 5433, krátký adresář pro socket). Do systému se nic neinstaluje a test
  je hotový do půl minuty.
- **Migrace s víc příkazy se musí dělit `--> statement-breakpoint`.** Bez toho
  je drizzle pošle jako jeden prepared statement a driver odmítne
  (`cannot insert multiple commands into a prepared statement`) — spadne
  **každý test, který si zakládá databázi** (naposledy 154 najednou), takže to
  vypadá jako rozbitý svět, a přitom chybí jeden komentář. Datovou migraci,
  která přepisuje `isin` nebo jiné pole vstupující do dedupe klíče, musí
  doprovodit **přepočet `dedupe_key`** — jinak se tytéž řádky při dalším importu
  téhož výpisu uloží podruhé (vzor: `0031_etoro_derivative_isin.sql`).
- **PGlite**: jediné připojení (zámek!) — proto je auth/DB **líně inicializované**
  a `next build` se DB nesmí dotknout; `serverExternalPackages: ['@electric-sql/pglite','postgres']`
  nutné; testy s PGlite potřebují `{ timeout: 30_000 }`.
- **T212 API**: exporty mají limit ~1 dotaz/min (poll 65 s, trpělivé retry);
  prázdný rok = úplně prázdný soubor; dnešní obchody se do exportu propisují se
  zpožděním (rekonciliace může krátkodobě nesedět); klíč = pár „ID + tajný klíč",
  autentizaci (Basic vs. raw) si `resolveClient` zjišťuje sám; T212 posílá uživateli
  push notifikace o vygenerovaných dokumentech (v UI vysvětleno).
- **T212 CSV**: sloupce mapovat VÝHRADNĚ podle názvů (sada se mění); splity = pár
  řádků `Stock split close/open`; spin-off = příjem kusů s cenou 0; GBX = pence → GBP/100.
- **Broker přejmenuje sloupec a rozbije import ÚPLNĚ — a testy o tom mlčí.**
  9. 8. 2026 udělal T212 z `Time` sloupec `Time (UTC)`. Autodetekce v
  `import-service.ts` měla VLASTNÍ kopii podmínky (`headers.includes('Time')`),
  takže soubor propadl přes všechny sniffery až na univerzální šablonu a Jan
  naostro četl „Chybí povinný sloupec type“ — hlášku parseru, se kterým jeho
  soubor nemá nic společného. Platilo to pro ruční nahrání i API sync (jedna
  autodetekce). Celá sada byla přitom zelená, protože fixtury měly starý název.
  Odtud tři pravidla: (1) každý broker má **jediný sniffer** sdílený detekcí
  i parserem (`sniffTrading212Csv`, `sniffFioCsv`) — žádnou podmínku
  nekopíruj do `import-service.ts`; (2) alternativní názvy téhož sloupce patří
  do konstanty (`TRADING212_TIME_COLUMNS`) a čtou se přes `HeaderMap.getAny`;
  (3) nepoznaný soubor musí vypsat, **co v hlavičce našel**, ne hlášku cizího
  parseru — jinak je příčina z chyby neuhodnutelná. Fixtura pro nový formát
  patří i do `test/import-detect.test.ts` (routing) a do E2E uploadu.
- **Danero je od 8. 10. 2026 celé zdarma — nic neprodávej, ani omylem.**
  Platby, paywall i obchodní podmínky pro prodej na dálku jsou pryč (poslední
  stav s nimi: značka `placene-tarify`). Není to jen produktové rozhodnutí,
  drží na tom dvě věci naráz: hostovaná instance běží na **Vercel Hobby**,
  který dovoluje žádat o dary, ale ne cokoli prodávat, a podmínky 3.0 slibují,
  že se nic neúčtuje bez výslovné objednávky. Dobrovolný příspěvek
  (`lib/support.ts`, údaje jen z `DANERO_SUPPORT_*`) proto **nesmí nic
  odemykat** — hlídá to `test/support.test.ts` (kdo smí modul importovat)
  a `test/email-legal.test.ts` (veřejné texty bez cen a tarifů).
- **Vercel Hobby shodí celé nasazení, ne jen jednu funkci.** Cron častěji než
  jednou denně a `maxDuration` nad 300 s neskončí chybou za běhu, ale
  neúspěšným deployem — tedy až po pushi do main. Chytá to
  `test/hosting-limits.test.ts`. Cron se navíc spouští **kdykoli během zadané
  hodiny**, takže pořadí kurzy → sync → e-maily drží jen rozestup celých
  hodin. Co se do 300 s nevejde (plná historie T212, dlouhá fronta syncu), se
  samo přeruší a naváže v další invokaci — `SyncPaused` a `lib/cron-handoff.ts`;
  podrobnosti v `docs/08-provoz.md`, sekce „Limity Vercel funkcí".
- **Zod v4**: `.default()` bere OUTPUT hodnotu (u Decimal polí `.default(ZERO)`).
- **Better Auth**: drizzle schéma musí přesně sedět na plugin (twoFactor vyžaduje
  i `verified`, `failedVerificationCount`, `lockedUntil` — při přidávání pluginů
  čti `node_modules/better-auth/dist/plugins/*/schema.mjs`).
- **Better Auth `callbackURL`**: patří JEN k registraci (určuje, kam vede odkaz
  z ověřovacího e-mailu; bez něj vede na `/`). U přihlášení ho neposílat —
  klient na něj skočí i po ÚSPĚŠNÉM loginu a přihlášení skončí jinde, než má.
  `sendOnSignIn` z téhož důvodu nepoužíváme (cíl odkazu mu nejde předat) —
  nový odkaz posílá UI přes `sendVerificationEmail`. Nepotvrzený účet poznávej
  podle kódu `EMAIL_NOT_VERIFIED`, ne podle stavu 403: na 403 končí i neshoda
  originu (`BETTER_AUTH_URL` vs. doména) a ta by se pod tou hláškou schovala.
- **E2E e-maily**: `DANERO_EMAIL_LOG=cesta` přesměruje odesílání do souboru
  (nastavuje jen Playwright) — testy pak klikají na skutečný odkaz z e-mailu
  místo obcházení ověření. Stejný mechanismus mají unit testy (`test/auth-helpers.ts`).
- **Kurzy**: jednotné kurzy za roky 2020–2025 jsou OVĚŘENÉ z pokynů GFŘ řady D
  (`packages/engine/src/config/unifiedRates.ts`, mez drží `LAST_VERIFIED_RATE_YEAR`).
  ORIENTAČNÍ je jen běžný rok doplněný v `apps/web/lib/tax-config.ts` — pokyn za
  něj vyjde až v lednu. Výdaj se přepočítává kurzem roku nákupu!
- `pkill` nezabije `next start` — použij `fuser -k PORT/tcp`.
- Next 16 odmítne druhý `next dev` nad stejným adresářem (zámek v `distDir/dev/lock`,
  i na jiném portu) — když už dev server běží (třeba jiná session), E2E pusť
  s odděleným distDir: `NEXT_DIST_DIR=.next-e2e pnpm test:e2e`. Alternativa
  `pnpm test:e2e:prod` (build + `next start`) funguje, ale server actions v ní
  mají občasné mnohasekundové latence (lokální kuriozita `next start` + PGlite;
  produkce běží na Postgres) — sada pak flakuje na 15s expect timeoutech.
- E2E timeouty jsou těsné (15 s) — na vytíženém stroji (souběžná session, load > 5)
  sada náhodně padá; spouštěj při klidu, pády ověř rerunnem konkrétního specu.
  Totéž platí pro **unit testy webu**: při load > 10 padalo i 60 nesouvisejících
  testů (PGlite zámek), a přitom každý soubor sám prošel. Řešení není rerun
  dokola, ale `pnpm --filter @danero/web exec vitest run --no-file-parallelism`.
- Po neúspěšném syncu se nesmí nastavit `lastSyncedAt` (jinak se plná historie už nestáhne).
- **Lokalizaci čísel řeš přes `detectDecimalSeparator` nad CELÝM souborem**
  (`packages/importers/src/csv.ts`), nikdy větvením per hodnota. `1.000` je
  v holandském exportu Degira tisíc kusů a v anglickém jedna celá nula; Degiro,
  Revolut i Saxo si to každý hádaly po svém a mlčky — tisícinásobek se propsal
  do nabývací ceny i do limitů. Když soubor důkaz nedá, **řekni to varováním**,
  nehádej potichu.
- **Sniffer musí být PODMNOŽINA toho, co vyžaduje jeho parser.** Přísnější
  sniffer znamená, že soubor, který umíme přečíst, propadne na univerzální
  šablonu a uživatel čte hlášku cizího parseru. Našlo se to šestkrát naráz
  (Anycoin, Coinbase, Portu, Revolut ×2, Tastytrade) — ideálně ať obojí volá
  tutéž funkci (`findCoinbaseHeaderLine`, `detectLanguage` u Saxa).
- **Formát souboru poznávej z obsahu, ne z přípony** (`src/formats.ts`):
  tlačítko v portálu se jmenuje „XLS" a doručí XLSX, Kraken i XTB posílají ZIP,
  uživatel nahraje PDF. Prázdný soubor kontroluj po dekódování — samotné BOM
  nebo nový řádek projde kontrolou na nulovou délku a skončí jako
  „0 transakcí, 0 chyb".
  **Totéž platí o kódování** (`decodeUpload`): pozná se z bajtů, ne hádáním nad
  hlavičkou. BOM `FF FE`/`FE FF` je UTF-16, jinak `TextDecoder('utf-8',
  { fatal: true })` — validní UTF-8 se pozná PŘESNĚ, a když dekódování spadne,
  je to jednobajtové kódování (CP1250). Dřívější heuristika „je v hlavičce `�`?"
  míjela nejtišší případ: šablona v CP1250 s ASCII hlavičkou uložila `ČEZ` jako
  `?EZ` bez jediné chyby, protože se rozbil až název v datech. A dekóduj JEDNOU,
  ne zvlášť pro sniffer a pro parser.
- **Nové pole v modelu transakce se do UŽ NAIMPORTOVANÝCH dat nedostane.**
  Dedupe je obsahový (B-3-2), takže opakované nahrání téhož výpisu je duplicita
  a payload zůstane starý. Vždy to napiš do nápovědy („vrať import zpět a nahraj
  znovu") — tak to má R-07h i R-13. Do 13. 8. 2026 tam stálo „dávku smaž",
  jenže tlačítko v historii maže jen ZÁZNAM o importu a transakce nechává
  (smazat je nešlo vůbec nijak) — rada tedy nefungovala. Dnes `undoImportAction`
  smaže dávku i s jejími transakcemi.
- **Výpis, který nepřečteme, si necháváme** (`lib/failed-imports.ts`, tabulka
  `failed_imports`): originál je jediný způsob, jak formát doplnit, a bez něj
  se informace ztratí — nepoznaná hlavička není výjimka, takže o ní neví ani
  log. **Obsah souboru se ukládá celý** (base64 v `content`) — do e-mailu jde
  jen **první řádek** (ne nutně hlavička! reálné exporty začínají preambulí
  s číslem účtu), u sešitu i názvy listů, chybová hláška (ta smí citovat pár hodnot z jednoho
  řádku), e-mail uživatele
  a jeho hlášení; /soukromi to tak vyjmenovává, měň obojí naráz. Provozovateli
  chodí upozornění na `DANERO_ALERT_EMAIL`, a když není nastavená, na `DANERO_CONTACT_EMAIL`
  (běžný stav); uživatel v `/import` vidí, že se na to koukneme, a může doplnit
  platformu. Rozbor a doimport dělá `pnpm --filter @danero/web failed-imports`
  (`list`/`dump`/`retry`/`retry-all`/`reject`/`delete`). Podpříkazy, které
  posílají e-mail uživateli, si **předletově ověří prostředí** — bez
  `DANERO_OPERATOR_*` a `BETTER_AUTH_URL` se nespustí, jinak by odešla zpráva
  podepsaná „nenastaveno" s odkazem na localhost (`lib/operator-env.ts`).
  Uzavřením případu se **maže uschovaný obsah** a uzavřený případ už žádný
  podpříkaz kromě `delete` nevezme. Schovává se jen selhání, kde může být vada
  naše: nepoznaný formát **a nově i parser, který se rozeběhl a nevydal jedinou
  transakci** (přesně tak vypadal přejmenovaný sloupec T212 z 9. 8. 2026).
  Prázdný soubor, PDF ani useknutý přenos ne — to je `unrecognized: false`.
- **Necháváme si i výpis přečtený jen zčásti — ale jen kvůli neznámému řádku**
  (od 28. 12. 2026, `partiallyRead`). Rozhoduje jediný příznak `unknownRow`
  u chyby parseru: patří ke každé hlášce, která prosí o nahlášení neznámého typu
  (hlídá `unknown-row.test.ts` nad zdrojáky), a k žádné jiné — vadné datum ani vědomě
  nepodporovaný převod (`knownUnsupported`) důvodem k úschově nejsou a /soukromi
  to tak slibuje. Čtyři věci se přitom chovají jinak než u nepřečteného výpisu:
  výsledek importu zůstává v historii i s vrácením (vrácení případ smaže podle
  VÝPISU, ne podle dávky — případ se stěhuje k novějším dávkám, transakce ne); `retry` případ neuzavře, dokud ve výpisu
  zbývá jediný neznámý řádek — typ, který účtovat nechceme, proto nejdřív
  zařaď v parseru mezi přeskočené nebo `knownUnsupported`; ze synchronizace
  je na jeden výpis nejvýš jeden otevřený případ a nese vždy nejnovější verzi
  (obsah se denně liší, takže otisk nestačí; ze staré verze by doimport vrátil
  obchody, které IBKR mezitím stornoval); a z ručně nahraných smí být otevřené jen tři, ať
  zbude místo pro nepřečtené — i upozornění mají vlastní limit.
- **Z cizího výpisu se do fixtury opisuje jen ROZLOŽENÍ, nikdy čísla.**
  7. 10. 2026 přišel první cizí výpis (nový report XTB) a fixtura z něj
  převzala částky i časy skoro beze změny — „smyšlené“ byly jen tituly. Chytila
  to až revize před commitem; po pushi by to znamenalo další přepis historie
  (pravidlo 8). Opisuj názvy listů, hlavičky a tvar komentářů; účet, tituly,
  částky, kusy, časy i období vymysli, a ani do komentářů nepiš počty z jeho
  dat. Před commitem diff prohledej na jeho tickery a částky. Originál patří
  jen do scratchpadu a po vyřízení případu se maže (/soukromi).
- **Id od brokera není univerzální identifikátor události.** Jako druhá síť pod
  obsahovým dedupe (eToro a MT tutéž událost popisují dvakrát s jinak
  zaokrouhlenou cenou) se smí použít jen tam, kde je doloženě per transakce —
  seznam je v `dedupe.ts`. Degiro tam dává číslo OBJEDNÁVKY a ta se plní i pár
  dní: druhé plnění v pozdějším exportu by se zahodilo jako „už uložené".
- **Oprava parseru změní obsah řádku — a obsahový dedupe ho pak uloží podruhé.**
  Kdo má výpis nahraný z dřívějška a nahraje ho znovu, dostane opravený řádek
  VEDLE toho starého. Kde je id otiskem celého řádku nebo id řádku od brokera
  (Kraken, Revolut, Schwab, Swissquote, Tastytrade, XTB), patří broker do
  `TRANSACTION_ID_BROKERS`: řádek se neuloží a uživatel dostane radu vrátit
  starší import. Kde broker sám zpětně opravuje (IBKR), přepisuje import uložený
  řádek na místě (`applyBrokerCorrections`), ale jen u synchronizace — ručně
  nahraný soubor může být starší než uložená data. Výjimka ze sítě: dividenda
  čekající na doplnění ISIN (první verze ji spolkla, 13. 10. 2026 — chytila to
  až celá webová sada).
- **Fixtura psaná bez skutečného výpisu lže.** Audit 13. 10. 2026 našel
  smyšlené fixtury u Degira (český výpis má „Pohyb“, ne „Změna“), Fia (skutečný
  export začíná preambulí), MT5 (měna účtu je v jiné buňce) i IBKR (párové akce
  nemají společné `actionID`) — sada byla zelená a skutečný soubor se nenačetl.
  Než napíšeš nebo opravíš parser, najdi skutečný tvar: `everytrade-io/
  everytrade-plugins`, testovací výpisy Portfolio Performance,
  `dickwolff/Export-To-Ghostfolio`, cgt-calc, BittyTax. Tvary doložené cizím
  zdrojem jsou v testech `*-real-layouts.test.ts`.
- **Neraď „uprav to přes univerzální šablonu“ u řádku, který parser uložil.**
  Šablona je jiný jmenný prostor dedupe a jednotlivou transakci smazat nejde,
  takže dopsaný řádek se přičte. Poctivá rada je vrátit import zpět
  (`REENTER_VIA_TEMPLATE` v `types.ts`); hlídá to test nad zdrojáky parserů.
- **Český text nepiš přes shell heredoc.** `node - <<'EOF'` (a `cat` s českým
  obsahem) uloží diakritiku jako literální `č` escapy — v komentářích je to
  nečitelné, v šablonových řetězcích to projde testy a nikdo si toho nevšimne.
  Na české texty používej editační nástroj.
- **`apps/web` importuje POSTAVENÝ engine, ne zdroje.** Po změně v
  `packages/engine` pusť `pnpm --filter @danero/engine build`, jinak webové testy
  běží proti starému `dist` a padají na nesmyslech („Cannot read properties of
  undefined") u polí, která jsi právě přidal. Vypadá to jako chyba v testu,
  a přitom stačí přeložit.
- **`pnpm validate:epo` potřebuje `--tsconfig apps/web/tsconfig.json`** (je to
  v root `package.json`). `lib/epo.ts` importuje přes alias `@/`, a ten se
  z kořene repozitáře nerozliší — skript spadne na `Cannot find module`
  dřív, než pošle první vzorek.
- **Po zabitém E2E zůstane viset mock server na 3211.** Další běh pak skončí
  na „`http://localhost:3211/health` is already used" a vypadá to jako vada
  konfigurace. Úklid: `fuser -k 3211/tcp; fuser -k 3210/tcp`.
  ⚠️ Na 3000 i 3210 může běžet dev server jiného projektu — před zabitím ověř
  `readlink /proc/<pid>/cwd` a zabíjej jen proces z tohohle repozitáře. `pkill -f`
  podle jména (chrome, playwright, next) vezme i cizí procesy; 9. 10. 2026 takhle
  dostal SIGTERM cizí prohlížeč.
- **Produkční build ignoruje `T212_API_BASE_URL` i `IBKR_FLEX_BASE_URL`.**
  `testEnvBaseUrl` v `lib/broker-sync.ts` je při `NODE_ENV=production` schválně
  nečte (klíče nesmí odejít na cizí host), takže lokální `next start`
  s mockem brokera mluví se SKUTEČNÝM brokerem. 8. 10. 2026 tak z lokální
  instance odešlo pár dotazů se smyšleným klíčem na ostré API. Připojení brokera
  a sync zkoušej jen v dev režimu (`next dev`, E2E), nikdy na `next start`.
- **Očekávání testu neopisuj z hodnoty, kterou mění roční data.** Test kurzů ČNB
  měl natvrdo částku spočítanou orientačním kurzem běžného roku; jiná oprava
  téže noci kurz zpřesnila a test spadl, přestože obě změny byly správně.
  Očekávání odvoď z konfigurace (`tax-config.ts`, `unifiedRates.ts`) — jinak
  spadne znovu v lednu, až vyjde pokyn GFŘ.
- **Dedupe: ztracený řádek je horší než zdvojený.** Povýšení uloženého klíče
  (dividenda uložená bez ISIN, po doplnění číselníku s ISIN) první verze dělala
  jen podle data a částky — a spolkla tak shodnou výplatu JINÉHO titulu z téhož
  dne. Duplicitu uživatel vidí a opraví, chybějící dividendu ne. Kde shoda není
  jistá (chybí ticker), nech obě a napiš varování.
- **„Price / share“ u dividendy Trading 212 je ČISTÁ částka na kus**, tedy už
  po zahraniční srážce; brutto = kusy × cena + „Withholding tax“ (R-07b). Do
  8. 10. 2026 ji parser bral jako brutto a příjem z dividend vycházel nižší
  o srážku (15 % u amerických titulů). Uložená data dorovnává migrace 0045 —
  parser a migrace patří k sobě, protože brutto vstupuje do dedupe otisku.
- **`waitForLoadState('networkidle')` umí viset do limitu testu.** Test
  přístupnosti má limit 30 minut (prochází desítky stránek) a 9. 10. 2026 se
  jednou zasekl na `/portfolio` bez jediného běžícího dotazu — celá E2E sada
  pak trvala 34 minut místo 8. Opakování prošlo. Audit proto od 11. 10. 2026
  čeká na stav, který jde pojmenovat (`pageSettled` v `e2e/helpers.ts`: obsah
  dostreamoval, React naběhl, viditelné grafy se nakreslily) — s limitem 30 s
  a hláškou, co chybí. `networkidle` do E2E nevracej. Když sada přesto běží
  podezřele dlouho, podívej se do logu dřív, než doběhne limit.
- **Háček Better Authu, který zapisuje cookie, musí běžet přímo ve vnějším
  middleware.** `hooks.before`/`hooks.after` berou jediný middleware, takže je
  v `lib/auth-hooks.ts` skládáme z menších. Menší háček zabalený do vlastního
  `createAuthMiddleware` má ale vlastní hlavičky odpovědi a `ctx.setSignedCookie`
  v něm se potichu zahodí — test prošel všude, kde na cookie nezáleželo.
  Háčky s cookies jsou proto obyčejné funkce volané z `afterHooks`, každá
  v `try/catch` (výjimka po hotovém přihlášení by z něj udělala chybu 500).
  Úspěch `/verify-email` navíc z návratové hodnoty nepoznáš (s `callbackURL`
  končí přesměrováním úspěch i vypršelý odkaz) — nese ho
  `afterEmailVerification` přes `WeakMap` nad objektem požadavku.
- **Cookie „tenhle prohlížeč o odkaz požádal“ smí vzniknout jen tam, kde
  prohlížeč doložil heslo.** První verze přihlášení po ověření e-mailu ji
  vydala i formuláři „Poslat odkaz znovu“, který je bez hesla — majitel adresy,
  kterému na cizí předregistraci vypršel odkaz, si poslal nový a byl přihlášený
  do účtu s cizím heslem. Našla to až nezávislá recenze; vlastní testy chování
  zafixovaly jako záměr.
- **Během běžícího E2E nesahej do zdrojáků.** Sada jede proti `next dev`, který
  si rozpracovaný soubor hned načte: 9. 10. 2026 tak dva testy veřejných
  stránek spadly na dočasné značce v souboru, který s nimi neměl nic společného.
- **`pnpm --filter @danero/engine test` běží s pokrytím a prahem.** Nový kód
  enginu bez testu shodí sadu na prahu pokrytí, ne na padajícím testu — hláška
  je na konci výpisu. Práh je v `packages/engine/vitest.config.ts`.
- **Limit Better Authu na přihlášení se nuluje až po minutě BEZ pokusu.**
  `/sign-in/email` má strop 5 požadavků z jedné IP adresy a okno se počítá od
  posledního puštěného pokusu, ne od prvního. Test, který zkouší heslo
  v pravidelném rozestupu pod minutu (9. 10. 2026: po 13 s), tak po pátém
  pokusu dostává 429 dokola a ke stropu na adresu (10 pokusů za čtvrt hodiny,
  `lib/auth-hooks.ts`) se nedostane nikdy — vypadá to jako rozbitý zámek.
  Pokusy pouštěj po čtyřech s pauzou přes minutu.
- **`main` chrání ruleset na GitHubu** (od 9. 10. 2026; co přesně je nastavené,
  je v `docs/08-provoz.md`). Pull request se sloučí jen se zelenými joby `ci`,
  `e2e`, `dco` a `guards` — kdo job přejmenuje, musí ho přejmenovat i v rulesetu.
  Správce smí pravidla obejít, takže commit rovnou na `main` (pravidlo 5)
  funguje dál.
- **Dependabot u hlavní verze povýší jen balíček z hlášení, ne jeho sourozence.**
  Jeho pull request na Vitest 4 nechal `@vitest/coverage-v8` na trojce, CI na
  něm padala a vypadalo to jako těžká migrace — stačily dva balíčky a typy Node
  v enginu. Nepřímou závislost neopraví vůbec (běh „Dependabot Updates“ skončí
  neúspěchem); ta se řeší přepisem v `pnpm.overrides`.
- **Mutační testy měř v čisté kopii** (`git worktree add`). V pracovním
  adresáři si Stryker do pískoviště kopíruje i neverzované soubory a start pak
  trvá deset minut místo vteřiny — 10. 10. 2026 se to málem přičetlo Vitestu 4.
- **E2E, které mění pole ve formuláři s automatickým ukládáním, musí napřed
  počkat na `form[data-auto-submit="ready"]`** (helper `autoSaveForm`
  v `e2e/helpers.ts`). Změna vyslaná skriptem před hydratací (`selectOption`,
  `fill`) se ZÁMĚRNĚ neuloží: není to vstup člověka, vypadá stejně jako
  hodnota, kterou do pole po F5 vrátil prohlížeč, a tu `AutoSubmit` vrací na
  stav ze serveru (`lib/early-input.ts` pozná člověka podle důvěryhodných
  událostí). Test bez čekání tak občas „ztratí“ uložení a vypadá to jako vada
  aplikace. Skutečný vstup před hydratací hlídá `nastaveni.spec.ts`.
- **Instance Better Authu žije v `globalThis` a HMR ji nevymění.** `getAuth()`
  (`lib/auth.ts`) si ji sestaví jednou a drží v `globalThis.__daneroAuth` —
  i s háčky a konfigurací, se kterými vznikla. Úprava `lib/auth-hooks.ts`,
  `disabledPaths` nebo čehokoli v `buildAuth` se proto na běžícím dev serveru
  neprojeví: živé ověření běží proti staré instanci a oprava „nefunguje“
  (11. 10. 2026 tak spadlo první živé ověření opraveného stropu pokusů — běžel
  starý háček). Po zásahu do auth dev server restartuj.
- **WebKit z Playwrightu puštěný ve WSL lokálně nejspíš shodí celé WSL.**
  11. 10. 2026 spadl stroj dvakrát za večer, pokaždé ve chvíli, kdy jedna
  session pouštěla WebKit nad knihovnami rozbalenými do domovského adresáře
  (bez roota, tedy bez `playwright install-deps`). Příčina není doložená, jen
  pravděpodobná: v `journalctl -k -b -1` je v posledních minutách před pádem
  záplava hlášek `dxgk` (grafický ovladač WSL, `/dev/dxg`) — stovky za minutu,
  kdežto po běžném startu jich je pár desítek. Lokálně proto pouštěj jen
  Chromium z Playwrightu, headless, a pro jistotu bez grafiky
  (`env -u DISPLAY -u WAYLAND_DISPLAY LIBGL_ALWAYS_SOFTWARE=1 …`). Firefox
  a WebKit patří do kontejneru (`mcr.microsoft.com/playwright`), ne na stroj:
  `scripts/e2e-docker.sh firefox|webkit` v něm pustí dev server i prohlížeč
  a před startem si ověří, že v kontejneru `/dev/dxg` není.
  Pád vezme s sebou i `/tmp` — rozdělanou práci commituj průběžně a výkazy
  nenechávej jen ve scratchpadu.
- **Playwright srovná mezery jen u řetězce, ne u regulárního výrazu.** Texty
  aplikace jdou přes `tidy()`/`typeset()`, takže za jednopísmennou předložkou
  a uvnitř částky je pevná mezera. `getByText('Počítá se z nabývacích cen')`
  ji najde, `getByText(/Počítá se z nabývacích cen/)` ne — a spec spadne na
  textu, který na stránce prokazatelně je (11. 10. 2026 dvakrát za den). Ve
  výrazu piš `\s`, nebo hledej řetězcem s `{ exact: false }`.
- **Co stránka ukazuje podle kódu v adrese, který se hned uklízí, musí držet
  prohlížeč.** Chyba u pole, otevřený řádek, hláška v toku stránky: adresa se
  po zobrazení čistí (`ClearFeedbackUrl`) a první obnovení stránky ze serveru
  (`router.refresh()` po uložení jinde, po Zpět/Vpřed, po doběhlé synchronizaci)
  přijde už bez kódu. Na stránce Účet tak řádek s chybou zmizel uživateli pod
  rukama i s rozepsaným heslem — a stejně dopadl řádek otevřený ručně, protože
  měl `key={crypto.randomUUID()}` z každého vykreslení (12. 10. 2026). Vzor:
  `lib/action-result.ts` + `nastaveni/ucet/account-forms.tsx`; `defaultOpen`,
  nikdy řízené `open`, a klíč, který se mění jen s novým výsledkem akce.
- **Auto-save neukládá server action, ale `fetch` na `/api/settings/*`.**
  S Next 16.4 se odpověď akce uložené rychle po předchozí v prohlížeči
  nedočetla (server zapsal, spojení zůstalo viset) a fronta uložení na ni
  čekala navždy — v dev režimu i v produkčním buildu (8. 11. 2026; kvůli tomu
  produkce do té doby zůstávala na zranitelné 16.3.8). Akci pro auto-save
  nevracej. A u `fetch` čti tělo odpovědi VŽDY, i u 401: nepřečtenou odpověď
  prohlížeč nedokončí a spojení drží (`fetchSave` v `lib/leaving-request.ts`).
  Ze stejné aktualizace: Next 16.4 nestihne krok Zpět/Vpřed za 100 ms, takže
  `RefreshOnRestore` obnovuje až ve chvíli, kdy `usePathname()` dorovná adresu.
- **Auto-save neposílá odeslání vždy za sebou.** Odchod ze stránky pošle
  čekající změnu hned, souběžně s tou, která ještě běží (na Vercelu jiná
  invokace funkce) — na server můžou dorazit obráceně. Odeslání proto nese pořadí (`SUBMISSION_FIELD`)
  a řádek nastavení si pamatuje poslední (`save_instance`, `save_sequence`,
  migrace 0047); podmínka je součást zápisu. Kdo přidá další formulář
  s `AutoSubmit`, musí jeho ukládání podmínit stejně (`notSuperseded`
  v `nastaveni/save.ts`), jinak mu opožděné odeslání přepíše novější.
  A dva další poznatky z téže revize: server odmítá formulář CELÝ, takže
  odmítnuté pole nesmí zůstat v čekajícím odeslání (`withoutField`), a po
  ztracené odpovědi stránka neví, co je uložené — nevracej pole na starou
  hodnotu, zeptej se serveru (`resync` v `ui/auto-submit.tsx`).
- **Klíč mezipaměti výsledků musí nést všechno, čím se počítá — i to, co
  nevzniká v profilu.** `lib/engine-cache.ts` stál na `updatedAt` profilu, jenže
  fixace roku (R-05c) se zapisuje jinam. Dvě otevření reportu s různým
  nastavením skončila fixací jednoho a čísly druhého, dokud se profil znovu
  nezměnil (`test/report-pin-race.test.ts`).
- **E2E se na startu tváří zaseknutě přes čtyři minuty.** Spojení na zavřený
  port 127.0.0.1 se na tomhle stroji neodmítne, ale visí asi 130 s do vypršení
  (28. 12. 2026), a Playwright to před startem zkouší u obou serverů. Log je
  do té doby prázdný; nezabíjej ho. Když pak padá jeden test za druhým po 1 ms,
  chybí prohlížeč: instalace Playwrightu v jiném projektu maže z `~/.cache/ms-playwright`
  verze, na které nevede odkaz. Oprava: `pnpm exec playwright install chromium`
  v `apps/web`.
- **`net::ERR_NETWORK_CHANGED` v E2E je stroj, ne aplikace.** Když se pod WSL
  změní síťové rozhraní (co přesně ho mění, doložené není — rozhraní má několik
  dočasných adres IPv6), Chromium zahodí rozdělané požadavky i na `localhost`:
  směrovač Nextu spadne do načtení celého dokumentu, skripty se nenačtou
  a test čeká na hydrataci do limitu. 12. 10. 2026 tak jednou spadl `nastaveni.spec.ts` („formulář
  s auto-save ještě neposlouchá“); v trace je šestkrát `Failed to load
  resource: net::ERR_NETWORK_CHANGED`. Než začneš hledat vadu, otevři
  `0-trace.trace` z `test-results/…/trace.zip` a tohle v něm hledej.
- **Drizzle jmenuje v `select()`, `insert()` i `returning()` VŠECHNY sloupce
  tabulky** — i ty, které nenastavuješ (`… values ($1, default, default)`).
  Nový sloupec ve `schema.ts` tak rozbije každé čtení i zápis té tabulky,
  dokud migrace neproběhne, a migrace jede souběžně s nasazením (docs/08,
  M-5). U 0047 by spadla každá stránka aplikace (`getProfile`). Postup:
  migrace do `main` zvláštní větví napřed (docs/08), a kde to jde, pohled na
  tabulku bez nových sloupců (`db/settings-data.ts`) — sdílí objekty sloupců se
  `schema.ts`, ale leží mimo něj, aby ho `drizzle-kit` neviděl jako druhou tabulku.
- **Auto-save: server smí zahodit starší odeslání jen proto, že to pozdější
  nese jména všech nepotvrzených změn** (`pending` v `lib/save-queue.ts`).
  Stav formuláře sám nestačí — server zapisuje jen pole jmenovaná a pole lišící
  se od stavu při vykreslení, takže změna vrácená na původní hodnotu v něm
  není. A formulář vykreslený znovu uprostřed ukládání smí z odcházejícího
  odeslání převzít jen pole, která uživatel změnil; celý stav by v panelu se
  starým stavem přepsal změnu udělanou jinde (obojí revize R8, 12. 10. 2026).
- **Každý E2E scénář potřebuje vlastní e-mail napříč VŠEMI specy.** Sada jede
  nad jednou databází; druhá registrace téže adresy skončí bez přihlášení
  a test spadne na čekání na `/vitejte` — samostatně puštěný přitom projde.
  Novou adresu si před commitem vyhledej v celém `e2e/` (12. 10. 2026 kolidovaly
  dvě naráz, jedna s jiným specem).
- **E2E jedou s pevným „dneškem“** (`DANERO_NOW` v `playwright.config.ts`).
  Scénáře mají obchody z roku 2026 a čekají je v běžném roce; 1. 1. 2027 jich
  proto v CI pět spadlo při první změně po Novém roce, která s tím neměla nic
  společného. Kdo posune data ve scénářích, posune i tenhle den. A opakování
  spadlého scénáře v CI (`retries: 1`) neuspěje nikdy: registruje tutéž
  adresu podruhé a skončí čekáním na `/vitejte` — příčinu hledej v prvním pokusu.
- **Systémový čas na tomhle stroji skáče zpět.** WSL si hodiny seřizuje
  skokem: dvakrát po 0,6 s každou půlminutu (změřeno 12. 10. 2026 na stroji
  i v kontejneru, `Date.now()` proti `performance.now()`). Cokoli měří stáří
  rozdílem dvou `Date.now()`, tak občas dostane záporné číslo — poznámka
  o rozepsané částce po F5 se kvůli tomu zahazovala (`lib/leaving-draft.ts`
  dnes pár sekund „z budoucnosti“ snese). Uvnitř jedné stránky měř
  `performance.now()`; mezi stránkami počítej s tím, že čas není monotónní.
- **WebKit neumí kotvení rolování.** Když se velký kus stránky vykreslí celý
  znovu (formulář s novým `key` po uložení), Chromium a Firefox polohu
  podrží, Safari stránku vrátí na začátek. Kdo takový blok přemontovává, musí
  si polohu předat sám — vzor je `scrollHandoff` v `ui/auto-submit.tsx`.
  Chromium to nikdy neukáže; chytí to až `scripts/e2e-docker.sh webkit`.
- **Firefox a WebKit z Playwrightu mají vlastní slepá místa** (12. 10. 2026):
  se snímky DOM v záznamu se ve Firefoxu nedohydratuje stránka vrácená
  z historie (projekt `firefox` proto snímky nemá); `page.close()` v něm asi
  v 5 % případů zavře panel dřív, než odejde požadavek z `pagehide`; linuxový
  WebKit odpověď typu `application/xml` nestáhne ani jako přílohu; a snímky
  obrazovky v obou nekreslí `backdrop-filter`, takže průsvitná lišta na nich
  vypadá hůř než ve skutečnosti. Písmo v kontejneru sjednocuje skript
  (Liberation Sans) — výchozí bezpatkové písmo obrazu je čínské.
- **Skutečný ticker v testu si ISIN doplní sám.** Od 15. 10. 2026 import
  u brokerů bez ISIN doplňuje ISIN z vestavěného číselníku a z uživatelových
  obchodů u T212/IBKR (`docs/06`). Test, který čeká „symbol čeká na
  uživatele“ (formulář číselníku, chyba „doplň ISIN“), s AAPL, NVDA nebo KO
  najednou nic nečeká. Vestavěný číselník vypni
  (`vi.mock('@danero/importers/isin-directory', …)` s `builtinInstrument:
  () => undefined`, ostatní exporty nech skutečné), nebo použij smyšlený ticker.
  Pozor, mock nestačí, když si test předem nahraje výpis T212 nebo IBKR
  s týmž tickerem: symbol se pak doplní z vlastních obchodů (`ownTickerIsins`).
- **Wikidata jako zdroj ISIN je nespolehlivá.** Revize 15. 10. 2026 našla
  ve vestavěném číselníku 20 % chyb: ISIN jiného emitenta (TT → Ingersoll
  Rand, CB → stará Chubb Corp), zastaralý ISIN téže firmy (XOM), recyklované
  tickery. Do `src/isin-directory/data.ts` smí jen dvojice ověřená přes
  OpenFIGI (generátor to dělá sám) — ruční „doplnění“ záznamu z Wikidat ne.

## Stav a plán

Aplikace je funkčně kompletní (fáze F, G i H), ověřená na reálném účtu.
Od 3. 8. 2026 je kód open source (AGPL-3.0) a hostovaná služba běží na danero.cz;
od 8. 10. 2026 je **celá zdarma** jako osobní projekt (dřívější placené tarify
a jejich zdůvodnění jsou v interním repozitáři `danero-interni`,
`docs/15-open-source.md` a `docs/19-tarify.md`). Pravidla přispívání
v `CONTRIBUTING.md`.

**Plány, marketing, audity a deník žijí v privátním repozitáři `danero-interni`**
— průběh a poznámky zapisuj tam, ne sem. Rozcestník je jeho `README.md`;
prakticky potřebuješ `docs/27-zbyva-opravit.md` (akční backlog) a `docs/DENIK.md`.
Dokončená práce (staré plány, audity 1 a 2) je v `docs/archiv/`.
