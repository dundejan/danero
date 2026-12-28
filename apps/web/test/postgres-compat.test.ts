import { and, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { brokerIdKey } from '@danero/importers';
import type { Db } from '@/db';
import * as schema from '@/db/schema';
import {
  appRateLimits,
  auditLog,
  brokerAccounts,
  failedImports,
  fxRates,
  importBatches,
  instrumentPrices,
  jobs,
  notificationPrefs,
  notifications,
  session,
  taxpayerProfiles,
  taxYearSettings,
  transactions,
  user,
  verification,
} from '@/db/schema';
import { logAudit, pruneAuditLog } from '@/lib/audit';
import { fetchCnbYear, loadCnbRateProvider } from '@/lib/cnb';
import { importCsvText, importFileIsolated, loadImportState } from '@/lib/import-service';
import {
  loadPlatformBatches,
  loadPlatformStats,
  PLATFORM_PAGE,
  platformRequest,
} from '@/lib/import-overview';
import {
  deleteAlias,
  importsUsingIsin,
  loadAliases,
  ownTickerIsins,
  saveAliases,
  storedUnderAliases,
  updateAlias,
} from '@/lib/instrument-aliases';
import { T212_HEADER } from '../../../packages/importers/test/fixtures/t212';
import {
  enqueueSyncJob,
  processPendingJobs,
  pruneJobs,
  recoverStaleJobs,
} from '@/lib/jobs';
import { processUserNotifications } from '@/lib/notifications';
import { getProfile, loadTransactions, pinTaxYear } from '@/lib/portfolio';
import { upsertInstrumentPrices } from '@/lib/prices';
import { checkRateLimit, pruneRateLimits, releaseRateLimit } from '@/lib/rate-limit';
import {
  pruneImportBatches,
  pruneNotifications,
  pruneSessions,
  pruneVerifications,
} from '@/lib/retention';

/**
 * Kompatibilita s PRODUKČNÍM Postgresem.
 *
 * Zbytek testů běží na PGlite, které je tolerantnější než postgres.js — a přesně
 * proto 6. 8. 2026 prošel do produkce rozbitý import: `Date` v syrovém `sql`
 * fragmentu driver odmítne, PGlite ne. Tenhle soubor jede proti opravdovému
 * Postgresu, aby se to už neopakovalo.
 *
 * Pokrývané produkční cesty: import výpisu, načtení transakcí, fronta jobů
 * (včetně souběhu na parciálním unikátním indexu), notifikační digest, denní
 * úklid, kurzy ČNB, ceny instrumentů, fixace roku a kaskádové smazání účtu.
 *
 * Bez `TEST_DATABASE_URL` se LOKÁLNĚ přeskočí (stačí:
 * `docker run -d -p 55433:5432 -e POSTGRES_PASSWORD=test postgres:17-alpine`).
 * V CI se přeskočit nesmí: kdyby proměnná z workflow nebo z `passThroughEnv`
 * v `turbo.json` vypadla, zůstala by pipeline zelená bez jediného testu na
 * ostrém Postgresu — a řádek „skipped" by si mezi ostatními nikdo nevšiml.
 * Proto tam soubor bez ní spadne jedním testem, který říká proč.
 */
const URL = process.env.TEST_DATABASE_URL;
const popis = URL ? describe : describe.skip;

/** `CI` nastavuje GitHub Actions (i většina ostatních) na „true"; „false" a „0" bereme jako vypnuto. */
const CI_FLAG = (process.env.CI ?? '').trim().toLowerCase();
const RUNS_IN_CI = CI_FLAG !== '' && CI_FLAG !== 'false' && CI_FLAG !== '0';

if (!URL && RUNS_IN_CI) {
  describe('pojistka: postgres-compat se v CI nesmí přeskočit', () => {
    it('TEST_DATABASE_URL je v CI nastavená', () => {
      expect.fail(
        'V CI chybí TEST_DATABASE_URL, takže by se testy proti opravdovému Postgresu ' +
          'potichu přeskočily. Zkontroluj službu postgres a proměnnou v .github/workflows/ci.yml ' +
          'a `passThroughEnv` úlohy test v turbo.json. Workflow, které Postgres mít nemá, ' +
          'musí tenhle soubor z běhu vyloučit.',
      );
    });
  });
}

popis('kompatibilita s produkčním Postgresem', () => {
  let db: Db;

  beforeAll(async () => {
    const client = postgres(URL!, { max: 1, prepare: false });
    db = drizzle(client, { schema }) as unknown as Db;
    const { migrate } = await import('drizzle-orm/postgres-js/migrator');
    await migrate(drizzle(client), { migrationsFolder: 'db/migrations' });
  }, 60_000);

  /** Vlastní uživatel na test — souběžné běhy si tak nelezou do zelí. */
  let seq = 0;
  async function makeUser(): Promise<string> {
    seq += 1;
    const id = `pg-${Date.now()}-${seq}`;
    await db.insert(user).values({ id, name: 'PG', email: `${id}@danero.cz` });
    await db.insert(taxpayerProfiles).values({ userId: id, regime: 'PAUSAL' });
    return id;
  }

  /**
   * Dávka, do které si test může uložit transakce ručně. Od migrace 0042 má
   * `transactions.batch_id` cizí klíč (K5-08), takže řádek bez dávky databáze
   * odmítne — a to je celý smysl té pojistky.
   */
  async function makeBatch(userId: string, broker: string, id = crypto.randomUUID()) {
    await db.insert(importBatches).values({
      id,
      userId,
      broker,
      filename: 'fixture.csv',
      added: 0,
      duplicates: 0,
      errorCount: 0,
      skippedCount: 0,
      warningCount: 0,
      issues: { errors: [], skipped: [], warnings: [] },
    });
    return id;
  }


  /**
   * A2-3-06 + B-3-2: migrace 0031 přepisuje eToro derivátům klíč instrumentu na
   * `CFD:<ticker>` a 0032 přepočítává `dedupe_key` všech uložených transakcí na
   * sémantický tvar. Obě sahají na týž sloupec, takže se testují jako řetěz —
   * rozhodující je stav PO obou. Bez přepočtu by se tytéž řádky při dalším
   * importu téhož výpisu uložily podruhé.
   *
   * Hash v migracích je ruční port `fnv1a64` do PL/pgSQL, takže tenhle test
   * porovnává výsledek migrace se skutečným klíčem z TypeScriptu.
   */
  it('migrace 0031 + 0032: eToro derivát dostane klíč CFD: a sedící dedupe_key', async () => {
    const userId = await makeUser();
    const { dedupeKey } = await import('@danero/importers');
    const { TransactionSchema } = await import('@danero/shared');

    const puvodni = TransactionSchema.parse({
      type: 'SELL',
      id: 'etoro-2400000011-open',
      isin: 'BTC',
      ticker: 'BTC',
      assetClass: 'DERIVATIVE',
      settlementStyle: 'MARGIN',
      quantity: '1',
      pricePerShare: '150',
      currency: 'USD',
      tradeDate: '2024-04-01',
      settlementDate: '2024-04-01',
    });
    await makeBatch(userId, 'etoro', `davka-0031-${userId}`);
    await db.insert(transactions).values({
      userId,
      dedupeKey: dedupeKey('etoro', puvodni),
      batchId: `davka-0031-${userId}`,
      broker: 'etoro',
      type: 'SELL',
      txDate: '2024-04-01',
      isin: 'BTC',
      payload: JSON.parse(JSON.stringify(puvodni)) as unknown,
    });

    const { readFileSync } = await import('node:fs');
    // stejně jako migrátor: soubor se dělí na `--> statement-breakpoint`,
    // driver víc příkazů v jednom dotazu nepřijme
    for (const soubor of [
      '0031_etoro_derivative_isin.sql',
      '0032_semantic_dedupe_key.sql',
    ]) {
      const migrace = readFileSync(`db/migrations/${soubor}`, 'utf8');
      for (const prikaz of migrace.split('--> statement-breakpoint')) {
        if (prikaz.trim() !== '') await db.execute(sql.raw(prikaz));
      }
    }

    const [radek] = await db
      .select()
      .from(transactions)
      .where(and(eq(transactions.userId, userId), eq(transactions.batchId, `davka-0031-${userId}`)));

    expect(radek!.isin).toBe('CFD:BTC');
    expect((radek!.payload as { isin: string }).isin).toBe('CFD:BTC');

    // klíč musí sedět na to, co by spočítal importér po opravě parseru —
    // jinak by se řádek při dalším importu uložil podruhé
    const poOprave = TransactionSchema.parse({ ...puvodni, isin: 'CFD:BTC' });
    expect(radek!.dedupeKey).toBe(dedupeKey('etoro', poOprave));
  });

  /** Dvě dávky insertu (chunk = 500) + jedna transakce s extrémní přesností. */
  function csvRows(count: number): string {
    const lines = ['type,date,isin,ticker,quantity,price,currency,note'];
    for (let i = 0; i < count; i += 1) {
      lines.push(
        `BUY,2024-03-11,US${String(i % 40).padStart(9, '0')}5,T${i % 40},1.000000001,123456789.123456789,USD,b${i}`,
      );
    }
    return lines.join('\n');
  }

  it('rate limit počítá a po vypršení okna se resetuje', { timeout: 30_000 }, async () => {
    const key = `test:${Date.now()}`;
    expect(await checkRateLimit(db, key, { max: 2, windowMs: 60_000 })).toBe(true);
    expect(await checkRateLimit(db, key, { max: 2, windowMs: 60_000 })).toBe(true);
    expect(await checkRateLimit(db, key, { max: 2, windowMs: 60_000 })).toBe(false);

    // posuň okno do minulosti → další request musí začít od nuly. Právě tahle
    // větev (CASE s porovnáním časů) padala na produkci: Date v syrovém sql
    await db
      .update(appRateLimits)
      .set({ resetAt: new Date(Date.now() - 1000) })
      .where(eq(appRateLimits.key, key));

    expect(await checkRateLimit(db, key, { max: 2, windowMs: 60_000 })).toBe(true);
    const [row] = await db
      .select({ count: appRateLimits.count, resetAt: appRateLimits.resetAt })
      .from(appRateLimits)
      .where(eq(appRateLimits.key, key));
    expect(row?.count).toBe(1);
    // nové okno se posunulo do budoucnosti
    expect(row!.resetAt.getTime()).toBeGreaterThan(Date.now());
  });

  /**
   * K5-02: potvrzení objednávky si běh „zabere" limitem s `max: 1`. Dvě
   * souběžné instance nad touž událostí ze Stripu si obě přečtou prázdný stav
   * dřív, než ta první zapíše — řádek v databázi ochrání unikátní index, ale
   * e-mail odešel dvakrát. Zámek proto stojí na atomickém upsertu limitu
   * a tady se měří tak, jak to na PGlite (jediné spojení) změřit nejde.
   */
  it('claim potvrzení: ze dvou spojení projde právě jedno', { timeout: 30_000 }, async () => {
    const key = `confirm:${Date.now()}:report:pi_1`;
    const other = drizzle(postgres(URL!, { max: 1, prepare: false }), {
      schema,
    }) as unknown as Db;
    const claim = { max: 1, windowMs: 30 * 24 * 60 * 60_000 };

    const vysledky = await Promise.all([
      checkRateLimit(db, key, claim),
      checkRateLimit(other, key, claim),
    ]);
    expect(vysledky.filter(Boolean)).toHaveLength(1);

    // neodeslaný e-mail claim vrací, ať ho doručí opakovaný webhook
    await releaseRateLimit(db, key);
    expect(await checkRateLimit(other, key, claim)).toBe(true);
  });

  it('stav importu čte id z payloadu i na ostrém Postgresu', { timeout: 30_000 }, async () => {
    // `payload ->> 'id'` je syrový SQL fragment — PGlite je tolerantnější než
    // produkční driver, takže tenhle dotaz patří sem (viz „známé zrady“).
    const userId = `u-${Date.now()}`;
    await db.insert(user).values({ id: userId, name: 'PG', email: `${userId}@danero.cz` });
    await db.insert(transactions).values({
      userId,
      dedupeKey: `etoro|${Date.now()}|1`,
      batchId: await makeBatch(userId, 'etoro'),
      broker: 'etoro',
      type: 'BUY',
      txDate: '2026-01-15',
      isin: 'US0378331005',
      payload: { id: 'etoro-42-open', type: 'BUY' },
    });

    const state = await loadImportState(db, userId);
    expect(state.keys.size).toBe(1);
    expect(state.brokerIds.has(brokerIdKey('etoro', { type: 'BUY', id: 'etoro-42-open' }))).toBe(true);
  });

  it('dividendě uložené bez ISIN se po doplnění číselníku ISIN doplní i přes postgres.js (L14-02)', {
    timeout: 30_000,
  }, async () => {
    // UPDATE s `jsonb_set(…, to_jsonb($1::text))` a poddotazem `NOT EXISTS` je
    // syrový fragment s parametry — PGlite ho bere, o driveru to nic neříká.
    const userId = await makeUser();
    const statement = [
      '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"',
      '"05/02/2025","Qualified Dividend","ZZTA","ZETA TEST CORP","","","","$20.00"',
      '"03/03/2025","Buy","ZZTA","ZETA TEST CORP","40","$70.00","","-$2800.00"',
    ].join('\n');
    const upload = () =>
      importFileIsolated(db, userId, 'schwab.csv', new TextEncoder().encode(statement).buffer as ArrayBuffer);

    expect((await upload()).added).toBe(1);
    await saveAliases(db, userId, [{ broker: 'schwab', symbol: 'ZZTA', isin: 'US0000000018' }]);
    const second = await upload();
    expect(second.added).toBe(1);
    expect(second.duplicates).toBe(1);

    const dividends = await db
      .select()
      .from(transactions)
      .where(and(eq(transactions.userId, userId), eq(transactions.type, 'DIVIDEND')));
    expect(dividends).toHaveLength(1);
    expect(dividends[0]!.isin).toBe('US0000000018');
    expect(dividends[0]!.payload).toMatchObject({ isin: 'US0000000018', gross: '20' });
    expect((await upload()).added).toBe(0);
  });

  it('seznam doplněných údajů: importy pod ISIN, změna a smazání záznamu (L23-02)', {
    timeout: 30_000,
  }, async () => {
    // `selectDistinct` + spojení s dávkami + řazení podle času — na PGlite
    // projde leccos, co postgres.js odmítne
    const userId = await makeUser();
    const statement = [
      '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"',
      '"05/02/2025","Qualified Dividend","ZZTB","ZETA TEST CORP","","","","$20.00"',
      '"03/03/2025","Buy","ZZTB","ZETA TEST CORP","40","$70.00","","-$2800.00"',
    ].join('\n');
    await saveAliases(db, userId, [{ broker: 'schwab', symbol: 'ZZTB', isin: 'US0000000018' }]);
    const summary = await importFileIsolated(
      db,
      userId,
      'schwab.csv',
      new TextEncoder().encode(statement).buffer as ArrayBuffer,
    );
    expect(summary.added).toBe(2);

    const imports = await importsUsingIsin(db, userId, 'schwab', 'US0000000018');
    expect(imports.map((item) => item.id)).toEqual([summary.batchId]);
    expect(imports[0]!.createdAt).toBeInstanceOf(Date);
    expect(
      await updateAlias(db, userId, { broker: 'schwab', symbol: 'ZZTB', isin: 'US0378331005' }),
    ).toMatchObject({ outcome: 'in-use' });
    expect(await deleteAlias(db, userId, 'schwab', 'ZZTB')).toMatchObject({ outcome: 'in-use' });

    await saveAliases(db, userId, [{ broker: 'tastytrade', symbol: 'ZZTB', isin: 'US0000000018' }]);
    expect(
      await updateAlias(db, userId, { broker: 'tastytrade', symbol: 'ZZTB', isin: 'US0378331005' }),
    ).toEqual({ outcome: 'ok' });
    expect(await deleteAlias(db, userId, 'tastytrade', 'ZZTB')).toEqual({ outcome: 'ok' });
    expect(await deleteAlias(db, userId, 'tastytrade', 'ZZTB')).toEqual({ outcome: 'missing' });
  });

  it('vestavěný číselník ISIN: doplněná dvojice se uloží bez přepisu uživatelova záznamu', {
    timeout: 30_000,
  }, async () => {
    // hromadný insert s `on conflict do nothing` na složeném klíči
    const userId = await makeUser();
    await saveAliases(db, userId, [{ broker: 'schwab', symbol: 'PEP', isin: 'US0378331005' }]);
    const statement = [
      '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"',
      '"03/03/2025","Buy","KO","COCA COLA CO","40","$70.00","","-$2800.00"',
      '"03/04/2025","Buy","PEP","PEPSICO INC","1","$150.00","","-$150.00"',
    ].join('\n');
    const summary = await importFileIsolated(
      db,
      userId,
      'schwab.csv',
      new TextEncoder().encode(statement).buffer as ArrayBuffer,
    );

    expect(summary.added).toBe(2);
    expect(summary.filled.map((item) => item.symbol)).toEqual(['KO']);
    const stored = await db
      .select({ isin: transactions.isin })
      .from(transactions)
      .where(eq(transactions.userId, userId));
    expect(stored.map((row) => row.isin).sort()).toEqual(['US0378331005', 'US1912161007']);
  });

  it('ISIN z vlastních obchodů a stav pro historii: jsonb ->> a selectDistinct přes postgres.js', {
    timeout: 30_000,
  }, async () => {
    const userId = await makeUser();
    const t212 = [
      T212_HEADER,
      'Market buy,2024-01-10 14:30:02,US02079K1079,GOOG,Alphabet C,2,140.00,USD,0.0435,,,6500.00,CZK,,,,EOF9101,1.00,CZK',
    ].join('\n');
    const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
    await importFileIsolated(db, userId, 't212.csv', encode(t212));
    expect(await ownTickerIsins(db, userId)).toEqual(
      new Map([['GOOG', { isin: 'US02079K1079', broker: 'trading212' }]]),
    );

    const schwab = [
      '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"',
      '"03/03/2025","Buy","GOOG","ALPHABET INC CLASS C","3","$170.00","","-$510.00"',
    ].join('\n');
    const summary = await importFileIsolated(db, userId, 'schwab.csv', encode(schwab));
    expect(summary.filled).toEqual([
      expect.objectContaining({ symbol: 'GOOG', source: 'own', sourceBroker: 'trading212' }),
    ]);
    const stored = await storedUnderAliases(db, userId, await loadAliases(db, userId));
    expect(stored('schwab', 'GOOG', 'trade', [summary.batchId])).toBe(true);
    expect(stored('schwab', 'GOOG', 'trade', ['jina-davka'])).toBe(false);
    expect(stored('schwab', 'GOOG', 'dividend', [summary.batchId])).toBe(false);
  });

  it('historie po platformách: count/min/max a row_number přes postgres.js', {
    timeout: 30_000,
  }, async () => {
    const userId = await makeUser();
    const t212 = [
      T212_HEADER,
      'Market buy,2024-01-10 14:30:02,US02079K1079,GOOG,Alphabet C,2,140.00,USD,0.0435,,,6500.00,CZK,,,,EOF9101,1.00,CZK',
      'Market buy,2025-03-04 14:30:02,US02079K1079,GOOG,Alphabet C,1,170.00,USD,0.0435,,,4000.00,CZK,,,,EOF9102,1.00,CZK',
    ].join('\n');
    const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
    await importFileIsolated(db, userId, 't212.csv', encode(t212));
    for (let index = 0; index < PLATFORM_PAGE + 2; index += 1) await makeBatch(userId, 'trading212');

    const [stats] = await loadPlatformStats(db, userId);
    // count() je v Postgresu bigint — driver ho vrací jako text, mapovat se musí na číslo
    expect(stats).toMatchObject({
      broker: 'trading212',
      batchCount: PLATFORM_PAGE + 3,
      txCount: 2,
      firstTxDate: '2024-01-10',
      lastTxDate: '2025-03-04',
    });
    expect(stats!.lastImportAt).toBeInstanceOf(Date);

    const firstPage = await loadPlatformBatches(db, userId, null);
    expect(firstPage).toHaveLength(PLATFORM_PAGE);
    expect(firstPage[0]!.createdAt).toBeInstanceOf(Date);
    const all = await loadPlatformBatches(
      db,
      userId,
      platformRequest({ platforma: 'trading212', historie: '50' }),
    );
    expect(all).toHaveLength(PLATFORM_PAGE + 3);
  });

  it('záchrana zaseknutých jobů projde bez chyby driveru', { timeout: 30_000 }, async () => {
    const userId = `u-${Date.now()}`;
    await db.insert(user).values({ id: userId, name: 'PG', email: `${userId}@danero.cz` });
    const davno = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await db.insert(jobs).values({
      id: `j-${Date.now()}`,
      userId,
      type: 'SYNC_T212',
      dedupeKey: `d-${Date.now()}`,
      status: 'running',
      payload: {},
      startedAt: davno,
      createdAt: davno,
    });

    expect(await recoverStaleJobs(db)).toBeGreaterThanOrEqual(1);
  });

  it(
    'kurzy ČNB: duplicitní (den, měna) v jedné dávce neshodí upsert (G-5)',
    { timeout: 30_000 },
    async () => {
      // ČNB umí mít měnu v hlavičce dvakrát. Bez deduplikace vrátí Postgres
      // „ON CONFLICT DO UPDATE command cannot affect row a second time“
      // a celý fx cron umře — PGlite tuhle chybu nehlásí stejně, proto test tady.
      const text = ['Datum|1 EUR|1 EUR|1 USD', '02.01.1999|25,120|25,120|22,510'].join('\n');
      const fetchImpl: typeof fetch = (async () =>
        new Response(text, { status: 200 })) as typeof fetch;

      await expect(fetchCnbYear(db, 1999, fetchImpl)).resolves.toBe(2);

      const stored = await db
        .select({ currency: fxRates.currency, rate: fxRates.rate })
        .from(fxRates)
        .where(eq(fxRates.day, '1999-01-02'));
      expect(stored).toHaveLength(2);
    },
  );

  it('neúspěšná migrace vypíše celou chybu včetně SQLSTATE (M-4)', { timeout: 60_000 }, async () => {
    // `drizzle-kit migrate` po selhání vypsal 250 B logu bez jediného vodítka —
    // db/migrate.mjs musí ukázat SQLSTATE, hlášku i dotaz, na kterém to spadlo
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const dir = mkdtempSync(join(tmpdir(), 'danero-migrate-'));
    mkdirSync(join(dir, 'meta'), { recursive: true });
    writeFileSync(join(dir, '0000_rozbita.sql'), 'CREATE TABLE "x" ("a" nonexistent_type);');
    writeFileSync(
      join(dir, 'meta/_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'postgresql',
        entries: [{ idx: 0, version: '7', when: 1, tag: '0000_rozbita', breakpoints: true }],
      }),
    );

    // vlastní prázdná databáze — jinak by drizzle migraci s when=1 přeskočil
    const client = postgres(URL!, { max: 1, prepare: false });
    const name = `mig_test_${Date.now()}`;
    await client.unsafe(`CREATE DATABASE ${name}`);
    const target = new global.URL(URL!);
    target.pathname = `/${name}`;

    let output = '';
    let failed = false;
    try {
      execFileSync('node', ['db/migrate.mjs', dir], {
        env: { ...process.env, DATABASE_URL: target.toString() },
        // bez tohohle propadne stderr skriptu do výpisu testů
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const err = error as { stdout: Buffer; stderr: Buffer };
      failed = true;
      output = `${err.stdout}${err.stderr}`;
    } finally {
      await client.unsafe(`DROP DATABASE IF EXISTS ${name}`);
      await client.end();
    }

    expect(failed).toBe(true);
    expect(output).toContain('42704'); // SQLSTATE: undefined_object
    expect(output).toContain('nonexistent_type');
    expect(output).toContain('Migrace SELHALA');
  });

  it('stav databáze projde i nad čerstvou, nezmigrovanou databází (G-M1)', {
    timeout: 60_000,
  }, async () => {
    // V .github/workflows/migrate.yml běží `db/status.mjs` jako krok „Stav
    // před" PŘED migrací. Dokud padal na chybějící `drizzle.__drizzle_migrations`,
    // workflow nad novou databází skončil dřív, než se k migraci vůbec dostal —
    // bootstrap přes CI tedy nebyl možný.
    const { execFileSync } = await import('node:child_process');

    const client = postgres(URL!, { max: 1, prepare: false });
    const name = `status_test_${Date.now()}`;
    await client.unsafe(`CREATE DATABASE ${name}`);
    const target = new global.URL(URL!);
    target.pathname = `/${name}`;

    let output = '';
    let failed = false;
    try {
      output = String(
        execFileSync('node', ['db/status.mjs'], {
          env: { ...process.env, DATABASE_URL: target.toString() },
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      );
    } catch (error) {
      const err = error as { stdout: Buffer; stderr: Buffer };
      failed = true;
      output = `${err.stdout}${err.stderr}`;
    } finally {
      await client.unsafe(`DROP DATABASE IF EXISTS ${name}`);
      await client.end();
    }

    expect(failed).toBe(false);
    expect(output).toContain('tabulek:              0');
    expect(output).toContain('databáze ještě nebyla migrovaná');
    // a nesmí to být pád driveru přeposlaný do CI logu
    expect(output).not.toContain('PostgresError');
  });

  it(
    'import výpisu: dvě dávky insertu, jsonb payload i opakovaný import',
    { timeout: 60_000 },
    async () => {
      const userId = await makeUser();
      const csv = csvRows(600); // > chunk 500 → dva inserty, druhý musí navázat

      const first = await importCsvText(db, userId, 'vypis.csv', csv);
      expect(first.added).toBe(600);
      // idempotence: týž soubor podruhé nesmí přidat ani řádek (PK userId+dedupeKey)
      const second = await importCsvText(db, userId, 'vypis.csv', csv);
      expect(second.added).toBe(0);
      expect(second.duplicates).toBe(600);

      // jsonb → Zod → Decimal: postgres.js vrací jsonb jako objekt, PGlite taky —
      // ale peníze musí projít TAM I ZPĚT bez ztráty jediné číslice
      const txs = await loadTransactions(db, userId);
      expect(txs).toHaveLength(600);
      const buy = txs[0]!;
      if (buy.type !== 'BUY') throw new Error('první transakce má být BUY');
      expect(buy.pricePerShare.toString()).toBe('123456789.123456789');
      expect(buy.quantity.toString()).toBe('1.000000001');

      // dávka importu i audit záznam vzniknou (obojí je součást téže cesty)
      const batches = await db
        .select()
        .from(importBatches)
        .where(eq(importBatches.userId, userId));
      expect(batches).toHaveLength(2);
      const audit = await db.select().from(auditLog).where(eq(auditLog.userId, userId));
      expect(audit).toHaveLength(2);
    },
  );

  it(
    'fronta jobů: souběžný enqueue na parciálním unikátním indexu a zpracování',
    { timeout: 60_000 },
    async () => {
      const userId = await makeUser();
      const accountId = `acc-${userId}`;
      await db.insert(brokerAccounts).values({
        id: accountId,
        userId,
        broker: 'trading212',
        credentialsEncrypted: 'nepodstatné',
      });

      // dvě spojení = skutečný souběh; index jobs_active_unique_idx smí pustit
      // jen jeden aktivní job a druhý enqueue musí unique_violation přežít
      const other = drizzle(postgres(URL!, { max: 1, prepare: false }), {
        schema,
      }) as unknown as Db;
      const [a, b] = await Promise.all([
        enqueueSyncJob(db, userId, accountId, 't212-sync'),
        enqueueSyncJob(other, userId, accountId, 't212-sync'),
      ]);
      expect(a.id).toBe(b.id);
      const active = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.userId, userId), eq(jobs.dedupeKey, accountId)));
      expect(active).toHaveLength(1);

      // zpracování: účet má neplatný klíč, takže job skončí chybou — podstatné
      // je, že se claimne, dojde do koncového stavu a nezůstane viset v running
      await processPendingJobs(db);
      const [finished] = await db.select().from(jobs).where(eq(jobs.id, a.id));
      expect(['success', 'error']).toContain(finished!.status);
      expect(finished!.finishedAt).not.toBeNull();
    },
  );

  it('digest notifikací: claim před odesláním a timestamptz okna', { timeout: 60_000 }, async () => {
    const userId = await makeUser();
    await db.insert(notifications).values({
      userId,
      dedupeKey: 'limit|100k|EXCEEDED|2026',
      type: 'LIMIT_EXCEEDED',
      title: 'Prolomen limit',
      body: 'test',
    });

    const sent: string[] = [];
    const target = { id: userId, email: `${userId}@danero.cz` };
    const send = async (message: { subject: string }) => void sent.push(message.subject);

    const first = await processUserNotifications(db, target, { send, today: '2026-08-07' });
    expect(first.emailed).toBe(1);
    // druhý běh téhož dne (ruční re-trigger nebo dvojí doručení cronu) už nesmí
    // poslat nic — claim je zapsaný v emailedAt
    const again = await processUserNotifications(db, target, { send, today: '2026-08-07' });
    expect(again.emailed).toBe(0);
    expect(sent).toHaveLength(1);

    const pending = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, userId), isNull(notifications.emailedAt)));
    expect(pending).toHaveLength(0);

    // lastDigestAt je timestamptz — round-trip musí sedět na milisekundu
    const [prefs] = await db
      .select()
      .from(notificationPrefs)
      .where(eq(notificationPrefs.userId, userId));
    expect(prefs!.lastDigestAt?.toISOString()).toBe('2026-08-07T00:00:00.000Z');
  });

  it('týdenní souhrn používání (K11): počty a okna týdne přes postgres.js', {
    timeout: 60_000,
  }, async () => {
    const { computeUsageSummary } = await import('@/lib/usage-summary');
    // týden daleko v budoucnu: databáze je sdílená s ostatními testy a jejich
    // účty vznikají „teď“, takže do tohohle okna nespadne nic cizího. Jen účty
    // z předchozího běhu téhož testu: lokální databáze mezi běhy zůstává.
    await db
      .delete(user)
      .where(
        and(
          gte(user.createdAt, new Date('2031-01-05T00:00:00Z')),
          lt(user.createdAt, new Date('2031-01-13T00:00:00Z')),
        ),
      );
    const userId = await makeUser();
    await db
      .update(user)
      .set({ emailVerified: true, createdAt: new Date('2031-01-07T12:00:00Z') })
      .where(eq(user.id, userId));
    const batchId = await makeBatch(userId, 'xtb');
    await db
      .update(importBatches)
      .set({ createdAt: new Date('2031-01-08T12:00:00Z') })
      .where(eq(importBatches.id, batchId));
    await db.insert(transactions).values({
      userId,
      dedupeKey: `xtb|souhrn|${userId}`,
      batchId,
      broker: 'xtb',
      type: 'BUY',
      txDate: '2030-12-01',
      payload: {},
    });

    const summary = await computeUsageSummary(db, new Date('2031-01-13T01:30:00Z'));

    expect(summary).toMatchObject({
      signups: 1,
      signupsVerified: 1,
      signupsWithData: 1,
      imports: 1,
    });
    expect(typeof summary.accounts).toBe('number');
    expect(summary.accounts).toBeGreaterThanOrEqual(1);
    expect(summary.accountsWithData).toBeGreaterThanOrEqual(1);
  });

  it('denní úklid: audit, rate limity i joby se smažou a podruhé nemají co', {
    timeout: 60_000,
  }, async () => {
    const userId = await makeUser();
    const stary = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    await db
      .insert(auditLog)
      .values({ id: `al-${userId}`, userId, type: 'LOGIN', createdAt: stary });
    await db
      .insert(appRateLimits)
      .values({ key: `rl-${userId}`, count: 1, resetAt: stary });
    // dva joby na týž klíč: nejnovější zůstává (nese resume plného syncu)
    await db.insert(jobs).values([
      {
        id: `j1-${userId}`,
        userId,
        type: 't212-sync',
        dedupeKey: `k-${userId}`,
        status: 'success',
        createdAt: stary,
      },
      {
        id: `j2-${userId}`,
        userId,
        type: 't212-sync',
        dedupeKey: `k-${userId}`,
        status: 'success',
        createdAt: new Date(stary.getTime() + 1000),
      },
    ]);

    // tabulky, které do 8. 8. 2026 neuklízel nikdo (G-R1) — mažou se přes
    // `IN (poddotaz LIMIT …)`, což je konstrukce, kterou PGlite spolkne vždycky
    await db.insert(session).values({
      id: `s-${userId}`,
      userId,
      token: `tok-${userId}`,
      expiresAt: stary,
    });
    await db.insert(verification).values({
      id: `v-${userId}`,
      identifier: `reset:${userId}`,
      value: 'token',
      expiresAt: stary,
    });
    await db.insert(importBatches).values({
      id: `ib-${userId}`,
      userId,
      broker: 'trading212',
      filename: 'stary.csv',
      added: 1,
      duplicates: 0,
      errorCount: 0,
      skippedCount: 0,
      warningCount: 0,
      issues: {},
      createdAt: stary,
    });

    expect(await pruneAuditLog(db)).toBeGreaterThanOrEqual(1);
    expect(await pruneRateLimits(db)).toBeGreaterThanOrEqual(1);
    expect(await pruneJobs(db)).toBeGreaterThanOrEqual(1);
    expect(await pruneSessions(db)).toBeGreaterThanOrEqual(1);
    expect(await pruneVerifications(db)).toBeGreaterThanOrEqual(1);
    expect(await pruneImportBatches(db)).toBeGreaterThanOrEqual(1);
    expect(await pruneNotifications(db)).toBeGreaterThanOrEqual(0);

    const zbylo = await db.select().from(jobs).where(eq(jobs.userId, userId));
    expect(zbylo).toHaveLength(1);
    expect(zbylo[0]!.id).toBe(`j2-${userId}`);
    expect(await db.select().from(session).where(eq(session.userId, userId))).toHaveLength(0);
    expect(
      await db.select().from(importBatches).where(eq(importBatches.userId, userId)),
    ).toHaveLength(0);
    // druhý běh téže údržby už nemá co mazat (idempotence cronu)
    expect(await pruneAuditLog(db)).toBe(0);
    expect(await pruneSessions(db)).toBe(0);
    expect(await pruneImportBatches(db)).toBe(0);
    const audit = await db.select().from(auditLog).where(eq(auditLog.userId, userId));
    expect(audit).toHaveLength(0);
  });

  it('kurzy ČNB: numeric se vrátí jako string bez ztráty přesnosti', {
    timeout: 60_000,
  }, async () => {
    const text = ['Datum|1 USD|100 JPY|1000 IDR', '02.01.1998|22,123456|15,987654|1,5074'].join(
      '\n',
    );
    const fetchImpl: typeof fetch = (async () =>
      new Response(text, { status: 200 })) as typeof fetch;
    await fetchCnbYear(db, 1998, fetchImpl);

    const [row] = await db
      .select()
      .from(fxRates)
      .where(and(eq(fxRates.day, '1998-01-02'), eq(fxRates.currency, 'USD')));
    // numeric přes postgres.js MUSÍ přijít jako string — number by tiše ořezal
    // přesnost a s ním i každý přepočet, který ten kurz použije
    // (numeric(18,10) doplní hodnotu nulami na deklarovaný scale)
    expect(typeof row!.rate).toBe('string');
    expect(row!.rate).toBe('22.1234560000');

    const provider = await loadCnbRateProvider(db, 1998, 1998);
    expect(provider.getRate('USD', '1998-01-02')?.toString()).toBe('22.123456');
    // Kotace za 100/1000 se normalizuje na jednotku a desetinná místa přibývají:
    // 15,987654 / 100 = 0,15987654 a 1,5074 / 1000 = 0,0015074. Do 7. 8. 2026 byl
    // sloupec numeric(18,6) a obě hodnoty se tiše ZAOKROUHLILY (0,159877 a
    // 0,001507) — u kotace za 1000 to je chyba v desetinách procenta. Reálný
    // kurzovní lístek ČNB má 3 desetinná místa, takže se to zatím nedělo, ale
    // scale 6 na to stačil přesně na doraz (IDR: 1,507/1000 = 0,001507).
    expect(provider.getRate('JPY', '1998-01-02')?.toString()).toBe('0.15987654');
    expect(provider.getRate('IDR', '1998-01-02')?.toString()).toBe('0.0015074');
  });

  it('ceny instrumentů a fixace roku: upsert na složeném klíči', {
    timeout: 60_000,
  }, async () => {
    const userId = await makeUser();
    const asOf = new Date('2026-08-07T09:00:00Z');
    expect(
      await upsertInstrumentPrices(
        db,
        userId,
        'trading212',
        [
          { isin: 'US0000000015', price: '123.456', currency: 'USD' },
          // GBX se převádí na GBP dělením stem — ověřuje se i tady, protože
          // hodnota jde do numeric/text sloupce a musí přežít round-trip
          { isin: 'GB0000000015', price: '250', currency: 'GBX' },
        ],
        asOf,
      ),
    ).toBe(2);
    // druhý sync tytéž ISINy přepíše, nezdvojí
    await upsertInstrumentPrices(
      db,
      userId,
      'trading212',
      [{ isin: 'US0000000015', price: '130.5', currency: 'USD' }],
      asOf,
    );
    const prices = await db
      .select()
      .from(instrumentPrices)
      .where(eq(instrumentPrices.userId, userId));
    expect(prices).toHaveLength(2);
    expect(prices.find((p) => p.isin === 'US0000000015')!.price).toBe('130.5');
    expect(prices.find((p) => p.isin === 'GB0000000015')!.price).toBe('2.5');

    // R-05c: fixace konfigurace roku — onConflictDoNothing().returning() na
    // složeném primárním klíči, dvakrát za sebou nesmí přepsat ani spadnout
    const profile = (await getProfile(db, userId))!;
    await pinTaxYear(db, profile, 2024, 2026);
    await pinTaxYear(
      db,
      { ...profile, matchingMethod: 'LIFO', fxMethod: 'CNB_DAILY', limit100kStrict: false },
      2024,
      2026,
    );
    const pinned = await db
      .select()
      .from(taxYearSettings)
      .where(eq(taxYearSettings.userId, userId));
    expect(pinned).toHaveLength(1);
    // text i boolean musí přežít round-trip přes postgres.js (ne jen PGlite)
    expect(pinned[0]).toMatchObject({
      matchingMethod: 'FIFO',
      fxMethod: 'UNIFIED',
      limit100kStrict: true,
    });
  });

  it('smazání účtu odnese kaskádou všechna navázaná data', { timeout: 60_000 }, async () => {
    const userId = await makeUser();
    await importCsvText(
      db,
      userId,
      'x.csv',
      ['type,date,isin,ticker,quantity,price,currency,note', 'BUY,2024-01-02,US0000000015,A,1,10,USD,x'].join(
        '\n',
      ),
    );
    await db.insert(brokerAccounts).values({
      id: `acc-del-${userId}`,
      userId,
      broker: 'trading212',
      credentialsEncrypted: 'x',
    });
    await db.insert(notifications).values({
      userId,
      dedupeKey: 'x',
      type: 'LIMIT_EXCEEDED',
      title: 't',
      body: 'b',
    });

    await db.delete(user).where(eq(user.id, userId));

    for (const [label, rows] of [
      ['transactions', await db.select().from(transactions).where(eq(transactions.userId, userId))],
      ['import_batches', await db.select().from(importBatches).where(eq(importBatches.userId, userId))],
      ['audit_log', await db.select().from(auditLog).where(eq(auditLog.userId, userId))],
      ['broker_accounts', await db.select().from(brokerAccounts).where(eq(brokerAccounts.userId, userId))],
      ['notifications', await db.select().from(notifications).where(eq(notifications.userId, userId))],
      ['taxpayer_profiles', await db.select().from(taxpayerProfiles).where(eq(taxpayerProfiles.userId, userId))],
    ] as const) {
      expect(rows, `po smazání účtu zůstaly řádky v ${label}`).toHaveLength(0);
    }
  });

  it('health endpoint: počet migrací se přečte i přes postgres.js', {
    timeout: 60_000,
  }, async () => {
    // /api/health je jediná cesta, kterou vidí monitoring — a jako jediná
    // používá `db.transaction()` se `SET LOCAL statement_timeout`. Dosud se
    // testovala jen na PGlite; postgres.js má vlastní tvar výsledku (pole řádků
    // místo objektu s `rows`), takže právě tady by se rozdíl driverů schoval.
    const journal = (await import('@/db/migrations/meta/_journal.json')).default;
    const vysledek = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = 4000`);
      return tx.execute(sql`SELECT count(*)::int AS applied FROM drizzle.__drizzle_migrations`);
    });
    const rows = (
      Array.isArray(vysledek) ? vysledek : ((vysledek as { rows?: unknown[] }).rows ?? [])
    ) as Array<{ applied?: number | string }>;
    expect(Number(rows[0]?.applied ?? 0)).toBe(journal.entries.length);
  });

  /**
   * K6a-02: závěr syncu píše `lastSyncedAt` syrovým `case … is not distinct
   * from …` fragmentem. Datum v syrovém SQL je přesně ta věc, kterou PGlite
   * spolkne a postgres.js odmítne („Received an instance of Date"), takže
   * compare-and-set musí projít i tudy.
   */
  it('finishBrokerSync: compare-and-set na lastSyncedAt', { timeout: 60_000 }, async () => {
    const userId = await makeUser();
    const { finishBrokerSync } = await import('@/lib/broker-sync');
    const { encryptSecret } = await import('@/lib/crypto');
    const accountId = `pg-acc-${userId}`;
    await db.insert(brokerAccounts).values({
      id: accountId,
      userId,
      broker: 'trading212',
      credentialsEncrypted: encryptSecret('{"keyId":"a","secret":"b"}'),
      lastSyncedAt: new Date('2026-06-01T10:00:00Z'),
    });
    const account = (
      await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId))
    )[0]!;
    const now = new Date('2026-07-07T12:00:00Z');

    // shoda se startovní hodnotou → čas se posune
    await finishBrokerSync(db, account, null, 0, now);
    let [row] = await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId));
    expect(row!.lastSyncedAt?.toISOString()).toBe(now.toISOString());

    // vrácení importu mezitím vynulovalo → zápis se NESMÍ prosadit
    await db
      .update(brokerAccounts)
      .set({ lastSyncedAt: null })
      .where(eq(brokerAccounts.id, accountId));
    await finishBrokerSync(db, account, null, 0, new Date('2026-07-08T12:00:00Z'));
    [row] = await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId));
    expect(row!.lastSyncedAt).toBeNull();

    // a plný sync z nuly se uzavře normálně (startovní hodnota je null)
    const zNuly = (
      await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId))
    )[0]!;
    await finishBrokerSync(db, zNuly, null, 0, now);
    [row] = await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId));
    expect(row!.lastSyncedAt?.toISOString()).toBe(now.toISOString());
  });

  it('logAudit zapíše i bez detailu a čte se seřazeně', { timeout: 30_000 }, async () => {
    const userId = await makeUser();
    await logAudit(db, userId, 'LOGIN');
    await logAudit(db, userId, 'IMPORT', 'x.csv (universal): 1 nových');
    const rows = await db.select().from(auditLog).where(eq(auditLog.userId, userId));
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.detail === null)).toBe(true);
  });

  /* ── Atomicita importu (K5-08) ─────────────────────────────────────────── */

  /**
   * Spojení se zabíjí ZEVNITŘ Postgresu: trigger nad `import_batches` pošle
   * vlastnímu backendu `pg_terminate_backend`. Padne tím přesně mezi zápisem
   * transakcí a zápisem dávky, tedy v jediném okamžiku, kde tahle vada žije.
   *
   * Schválně to není vyhozená výjimka z mocku: ta nedokáže nic o tom, co
   * databáze doopravdy zapsala. Rozdíl mezi „řádky jsou v tabulce“ a „řádky se
   * vrátily rollbackem“ pozná jen skutečný pád spojení.
   */
  const KILL_FUNCTION =
    'create or replace function danero_test_kill() returns trigger language plpgsql as $kill$ ' +
    'begin perform pg_terminate_backend(pg_backend_pid()); return new; end $kill$';

  async function armKill(table: 'import_batches' | 'transactions'): Promise<void> {
    await db.execute(sql.raw(KILL_FUNCTION));
    await db.execute(
      sql.raw(
        `create trigger danero_test_kill before insert on ${table} ` +
          'for each row execute function danero_test_kill()',
      ),
    );
  }

  async function disarmKill(table: 'import_batches' | 'transactions'): Promise<void> {
    await db.execute(sql.raw(`drop trigger if exists danero_test_kill on ${table}`));
    await db.execute(sql.raw('drop function if exists danero_test_kill()'));
  }

  /** Transakce uživatele, ke kterým v historii NENÍ dávka — osiřelé řádky. */
  async function orphanCount(userId: string): Promise<number> {
    const rows = await db
      .select({ dedupeKey: transactions.dedupeKey })
      .from(transactions)
      .where(
        and(
          eq(transactions.userId, userId),
          sql`not exists (select 1 from import_batches b where b.id = ${transactions.batchId})`,
        ),
      );
    return rows.length;
  }

  /**
   * K5-08: výpadek databáze uprostřed importu nesmí nechat transakce bez dávky.
   *
   * Naměřeno v auditu na zabitém spojení: 2 transakce v databázi, 0 dávek —
   * a protože je dedupe obsahový, opakované nahrání téhož výpisu hlásilo
   * „0 nových, 2 duplicity“. Data tedy zůstala v daňovém výpočtu (portfolio
   * čte `transactions` bez vazby na dávky), uživatel je neviděl v historii
   * a vrátit je nešlo — `undoImportAction` maže podle existující dávky.
   *
   * Součástí je i past PGlite × Postgres: kdyby audit běžel na vnějším `db`,
   * na produkčním poolu by se commitnul MIMO transakci a řádek „x.csv: 2 nových“
   * by přežil rollback. Na PGlite (jedno spojení) by o tom testy mlčely.
   */
  it(
    'K5-08: zabité spojení uprostřed importu nenechá osiřelé transakce ani audit',
    { timeout: 60_000 },
    async () => {
      const userId = await makeUser();
      // produkční tvar poolu podle db/index.ts (`postgres(url, { prepare: false })`)
      const client = postgres(URL!, { prepare: false, max: 10 });
      const pool = drizzle(client, { schema }) as unknown as Db;
      const csv = csvRows(2);
      const data = new TextEncoder().encode(csv).buffer as ArrayBuffer;

      try {
        await armKill('import_batches');
        // Zotavovací větev v `runIsolated` chce zapsat dávku taky, takže padne
        // znovu a výjimka vyleze ven — přesně jak to změřil ověřovatel.
        await expect(importFileIsolated(pool, userId, 'vypis.csv', data)).rejects.toThrow();
      } finally {
        await disarmKill('import_batches');
      }

      expect(await orphanCount(userId)).toBe(0);
      expect(
        await db.select().from(transactions).where(eq(transactions.userId, userId)),
      ).toHaveLength(0);
      expect(
        await db.select().from(importBatches).where(eq(importBatches.userId, userId)),
      ).toHaveLength(0);
      // audit uvnitř transakce: řádek o importu nesmí přežít jeho rollback
      expect(await db.select().from(auditLog).where(eq(auditLog.userId, userId))).toHaveLength(0);
      // výpadek databáze není vada souboru — nic se neschovává k rozboru
      expect(
        await db.select().from(failedImports).where(eq(failedImports.userId, userId)),
      ).toHaveLength(0);

      // a hlavně: opakované nahrání to musí spravit, ne hlásit duplicity
      const znovu = await importFileIsolated(pool, userId, 'vypis.csv', data);
      expect(znovu.added).toBe(2);
      expect(znovu.duplicates).toBe(0);
      await client.end({ timeout: 1 });
    },
  );

  /**
   * Druhé okno téhož pádu: spojení umře až při zápisu transakcí, tedy potom,
   * co je dávka na disku. Osiřet nemá co, ale v historii nesmí zbýt prázdná
   * dávka vedle chybové, kterou zapíše `runIsolated` — uživatel by u jednoho
   * nahrání viděl dva řádky a jeden z nich beze slova vysvětlení.
   */
  it(
    'K5-08: zabité spojení při zápisu transakcí nenechá v historii prázdnou dávku',
    { timeout: 60_000 },
    async () => {
      const userId = await makeUser();
      const client = postgres(URL!, { prepare: false, max: 10 });
      const pool = drizzle(client, { schema }) as unknown as Db;
      const data = new TextEncoder().encode(csvRows(2)).buffer as ArrayBuffer;

      try {
        await armKill('transactions');
        // zotavovací větev nemá co ukládat, takže dojde až k chybové dávce
        const summary = await importFileIsolated(pool, userId, 'vypis.csv', data);
        expect(summary.added).toBe(0);
        // výpadek databáze není vada souboru (K5-08, levná půlka)
        expect(summary.errors[0]!.message).toContain('databáze');
        expect(summary.unrecognized).not.toBe(true);
      } finally {
        await disarmKill('transactions');
      }

      expect(await orphanCount(userId)).toBe(0);
      expect(
        await db.select().from(transactions).where(eq(transactions.userId, userId)),
      ).toHaveLength(0);
      const batches = await db
        .select()
        .from(importBatches)
        .where(eq(importBatches.userId, userId));
      expect(batches).toHaveLength(1);
      expect(batches[0]!.errorCount).toBe(1);

      const znovu = await importFileIsolated(pool, userId, 'vypis.csv', data);
      expect(znovu.added).toBe(2);
      await client.end({ timeout: 1 });
    },
  );

  it(
    'výpis přečtený jen zčásti: úschova, přestěhování případu i vrácení importu',
    { timeout: 60_000 },
    async () => {
      const { keepUnreadStatement } = await import('@/lib/failed-imports');
      const { undoImportBatch } = await import('@/lib/import-undo');
      const userId = await makeUser();
      const cases = () => db.select().from(failedImports).where(eq(failedImports.userId, userId));
      // celý počet sloupců: kratší poslední řádek je pro parser useknutý přenos
      const line = (...cells: string[]): string =>
        cells.concat(Array(T212_HEADER.split(',').length - cells.length).fill('')).join(',');
      const csv = [
        T212_HEADER,
        line('Market buy', '2026-06-10 14:30:02', 'US0378331005', 'AAPL', 'Apple Inc', '100', '185.50', 'USD'),
        line('Kouzelná operace', '2026-06-11 10:00:00'),
      ].join('\n');
      const data = new TextEncoder().encode(csv).buffer as ArrayBuffer;

      const first = await importFileIsolated(db, userId, 't212-api-2026.csv', data);
      expect(first).toMatchObject({ added: 1, partiallyRead: true, keptForReview: true });
      await db
        .update(failedImports)
        .set({ source: 'sync' })
        .where(eq(failedImports.userId, userId));

      // další den: delší export téhož roku → týž případ s novým obsahem
      const longer = new TextEncoder().encode(`${csv}\n`).buffer as ArrayBuffer;
      const next = await importCsvText(db, userId, 't212-api-2026.csv', `${csv}\n`);
      await keepUnreadStatement(db, {
        userId,
        summary: next,
        filename: 't212-api-2026.csv',
        data: longer,
        fallbackReason: 'x',
        source: 'sync',
      });
      const [moved, ...others] = await cases();
      expect(others).toHaveLength(0);
      expect(moved).toMatchObject({ batchId: next.batchId, byteSize: longer.byteLength });

      // transakce drží první dávka; její vrácení vezme i přestěhovaný případ
      expect(await undoImportBatch(db, userId, first.batchId)).toMatchObject({ count: 1 });
      expect(await cases()).toHaveLength(0);
    },
  );

  /**
   * Přeměření záporného závěru č. 2 z auditu po změně pořadí zápisů.
   *
   * O souběhu pořád rozhoduje `onConflictDoNothing` okamžitě (proto se import
   * nezabaluje do transakce — ta by druhého držela až do commitu prvního).
   * Výsledek: transakce právě jednou, dvě dávky v historii a součet přidaných
   * přesně tolik, kolik má výpis řádků.
   */
  it(
    'K5-08: dva souběžné importy téhož výpisu uloží transakce právě jednou',
    { timeout: 60_000 },
    async () => {
      const userId = await makeUser();
      const csv = csvRows(50);
      const a = postgres(URL!, { prepare: false, max: 10 });
      const b = postgres(URL!, { prepare: false, max: 10 });
      const dbA = drizzle(a, { schema }) as unknown as Db;
      const dbB = drizzle(b, { schema }) as unknown as Db;

      const [first, second] = await Promise.all([
        importCsvText(dbA, userId, 'soubeh.csv', csv),
        importCsvText(dbB, userId, 'soubeh.csv', csv),
      ]);
      await Promise.all([a.end(), b.end()]);

      expect(first.added + second.added).toBe(50);
      expect(first.duplicates + second.duplicates).toBe(50);
      expect(
        await db.select().from(transactions).where(eq(transactions.userId, userId)),
      ).toHaveLength(50);
      expect(
        await db.select().from(importBatches).where(eq(importBatches.userId, userId)),
      ).toHaveLength(2);
      expect(await orphanCount(userId)).toBe(0);
    },
  );

  /**
   * Migrace 0042 uklízí, co napáchala stará verze: transakce, kterým dávka
   * chybí, ji dostanou dopočítanou (drží pořád `batch_id` té mrtvé), a teprve
   * pak se stav zamkne cizím klíčem. V produkci takových řádků 43 leželo,
   * takže migrace na nich NESMÍ spadnout — a druhý běh (obnova ze zálohy,
   * ruční spuštění) taky ne.
   */
  it('migrace 0042: osiřelé transakce dostanou dávku a druhý běh nemá co (K5-08)', {
    timeout: 60_000,
  }, async () => {
    const userId = await makeUser();
    const { readFileSync } = await import('node:fs');
    const migrace = readFileSync(
      'db/migrations/0042_orphan_transactions_batch_fk.sql',
      'utf8',
    );
    const spustit = async () => {
      for (const prikaz of migrace.split('--> statement-breakpoint')) {
        if (prikaz.trim() !== '') await db.execute(sql.raw(prikaz));
      }
    };
    const mrtvaDavka = `mrtva-${userId}`;

    try {
      // stav před migrací: cizí klíč ještě není a v datech leží osiřelé řádky
      await db.execute(
        sql.raw(
          'alter table "transactions" drop constraint "transactions_batch_id_import_batches_id_fk"',
        ),
      );
      await db.insert(transactions).values(
        [1, 2].map((i) => ({
          userId,
          dedupeKey: `trading212|osirely|${i}`,
          batchId: mrtvaDavka,
          broker: 'trading212',
          type: 'BUY',
          txDate: '2024-03-11',
          isin: 'US0378331005',
          payload: { id: `osirely-${i}`, type: 'BUY' },
        })),
      );
      expect(await orphanCount(userId)).toBe(2);

      await spustit();
      const [dopoctena] = await db
        .select()
        .from(importBatches)
        .where(eq(importBatches.id, mrtvaDavka));
      expect(dopoctena!.userId).toBe(userId);
      expect(dopoctena!.added).toBe(2);
      expect(await orphanCount(userId)).toBe(0);

      // druhý běh: žádná nová dávka a cizí klíč se nepokusí založit podruhé
      await spustit();
      expect(
        await db.select().from(importBatches).where(eq(importBatches.userId, userId)),
      ).toHaveLength(1);
      expect(await orphanCount(userId)).toBe(0);
    } finally {
      // ať se cizí klíč vrátí i po případném pádu uprostřed testu
      await spustit();
    }

    // a od téhle chvíle osiřelý řádek databáze prostě nepustí
    await expect(
      db.insert(transactions).values({
        userId,
        dedupeKey: 'trading212|osirely|3',
        batchId: `neexistujici-${userId}`,
        broker: 'trading212',
        type: 'BUY',
        txDate: '2024-03-11',
        isin: 'US0378331005',
        payload: { id: 'osirely-3', type: 'BUY' },
      }),
    ).rejects.toThrow();
  });

  /**
   * L14-01, R-07b: migrace 0045 přičítá uloženým dividendám Trading 212 srážku
   * k brutto a přepočítává `dedupe_key`. Sem patří kvůli tomu, co PGlite
   * neprověří: `trim_scale`, regulární výraz nad klíčem a ruční port hashe
   * běží na opravdovém serveru přes postgres.js, a DRUHÝ běh jede nad daty
   * z prvního (bez značky `grossFromNet` by srážku přičetl znovu).
   */
  it('migrace 0045: brutto dividend T212 se zvedne o srážku jednou, klíče sedí na parser (L14-01)', {
    timeout: 60_000,
  }, async () => {
    const userId = await makeUser();
    const batchId = await makeBatch(userId, 'trading212');
    const { dedupeTransactions, parseTrading212Csv } = await import('@danero/importers');
    const { TransactionSchema } = await import('@danero/shared');
    const { readFileSync } = await import('node:fs');

    // smyšlený výpis: součet s koncovou nulou (33,20), celé číslo (10) dvakrát
    // v témže dni, zlomkové kusy a dividenda bez srážky
    const statement = [
      'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total),Withholding tax,Currency (Withholding tax),Notes,ID',
      'Dividend (Dividend),2025-03-14 09:00:00,US0000000001,ZZTA,Zeta Test Corp,40,0.7055,USD,,,,25.90,EUR,4.98,USD,,',
      'Dividend (Dividend),2025-06-02 09:00:00,US0000000003,ZZTC,Gamma Test Inc,10,0.85,USD,,,,7.80,EUR,1.5,USD,,',
      'Dividend (Dividend),2025-06-02 09:00:00,US0000000003,ZZTC,Gamma Test Inc,10,0.85,USD,,,,7.80,EUR,1.5,USD,,',
      'Dividend (Dividend),2025-07-01 09:00:00,IE0000000004,ZZTD,Delta Test ETF,5,0.3,EUR,,,,1.50,EUR,,,,',
      'Dividend (Dividend),2025-09-15 09:00:00,US0000000001,ZZTA,Zeta Test Corp,0.1234567,0.44625,USD,,,,0.05,EUR,0.01,USD,,',
    ].join('\n');
    const parsedNow = parseTrading212Csv(statement).transactions;
    const expected = dedupeTransactions('trading212', parsedNow).fresh;
    // stav před opravou parseru: brutto bez srážky, žádná značka
    const legacy = dedupeTransactions(
      'trading212',
      parsedNow.map((tx) => {
        if (tx.type !== 'DIVIDEND') return tx;
        const raw = JSON.parse(JSON.stringify(tx)) as Record<string, unknown>;
        delete raw.grossFromNet;
        raw.gross = tx.gross.minus(tx.withholdingTax).toString();
        return TransactionSchema.parse(raw);
      }),
    ).fresh;
    await db.insert(transactions).values(
      legacy.map(({ tx, key }) => ({
        userId,
        dedupeKey: key,
        batchId,
        broker: 'trading212',
        type: tx.type,
        txDate: tx.type === 'DIVIDEND' ? tx.date : '',
        isin: tx.type === 'DIVIDEND' ? (tx.isin ?? null) : null,
        payload: JSON.parse(JSON.stringify(tx)) as unknown,
      })),
    );

    const migration = readFileSync(
      'db/migrations/0045_t212_dividend_gross_from_net.sql',
      'utf8',
    );
    const run = async () => {
      for (const statementSql of migration.split('--> statement-breakpoint')) {
        if (statementSql.trim() !== '') await db.execute(sql.raw(statementSql));
      }
    };
    const stored = async () =>
      (await db.select().from(transactions).where(eq(transactions.userId, userId))).sort((a, b) =>
        a.dedupeKey.localeCompare(b.dedupeKey),
      );

    await run();
    const afterFirst = await stored();
    expect(afterFirst.map((r) => r.dedupeKey)).toEqual(expected.map((row) => row.key).sort());
    const byKey = new Map(afterFirst.map((r) => [r.dedupeKey, r.payload as Record<string, unknown>]));
    for (const { tx, key } of expected) {
      if (tx.type !== 'DIVIDEND') continue;
      expect(byKey.get(key)!.gross).toBe(tx.gross.toString());
      expect(byKey.get(key)!.grossFromNet).toBe(tx.withholdingTax.gt(0) ? true : undefined);
    }

    // druhý běh nad daty z prvního: nic se nepohne
    await run();
    expect(await stored()).toEqual(afterFirst);

    // a opakované nahrání téhož výpisu po migraci nepřidá ani jednu dividendu
    const again = await importCsvText(db, userId, 't212-znovu.csv', statement);
    expect(again.added).toBe(0);
    expect(again.duplicates).toBe(parsedNow.length);
  });

  /**
   * Revize R7 (M3): migrace 0047 přidává řádkům nastavení pořadí posledního
   * odeslání formuláře a uložení je podle něj podmíněné. Sem patří kvůli tomu,
   * co PGlite neprověří: podmínka `ON CONFLICT … DO UPDATE … WHERE` s `IS
   * DISTINCT FROM` a parametry jde přes postgres.js, a o pořadí dvou souběžných
   * odeslání rozhoduje zámek řádku na opravdovém serveru.
   */
  it('migrace 0047 + pořadí odeslání: starší odeslání téhož formuláře nepřepíše novější', {
    timeout: 60_000,
  }, async () => {
    const { readFileSync } = await import('node:fs');
    const { saveNotificationPrefs, saveProfile } = await import('@/app/(app)/nastaveni/save');
    const { profileFormEntries, notificationFormEntries } = await import(
      '@/app/(app)/nastaveni/form-state'
    );
    const { BASELINE_FIELD, CHANGED_FIELD, encodeBaseline, SUBMISSION_FIELD } = await import(
      '@/lib/form-baseline'
    );
    const { getNotificationPrefs } = await import('@/lib/notifications');

    // druhý běh migrace nad hotovým schématem nesmí spadnout ani nic změnit
    const migration = readFileSync('db/migrations/0047_save_order.sql', 'utf8');
    for (let run = 0; run < 2; run++) {
      for (const statementSql of migration.split('--> statement-breakpoint')) {
        if (statementSql.trim() !== '') await db.execute(sql.raw(statementSql));
      }
    }

    const userId = await makeUser();
    const submission = (
      rendered: Array<[string, string]>,
      changes: Record<string, string>,
      mark?: string,
    ): FormData => {
      const data = new FormData();
      data.append(BASELINE_FIELD, encodeBaseline(rendered));
      for (const name of Object.keys(changes)) data.append(CHANGED_FIELD, name);
      for (const [name, value] of rendered) if (!(name in changes)) data.append(name, value);
      for (const [name, value] of Object.entries(changes)) data.append(name, value);
      if (mark !== undefined) data.append(SUBMISSION_FIELD, mark);
      return data;
    };
    const matching = async () => (await getProfile(db, userId))!.matchingMethod;

    // ── profil: novější odeslání dorazilo první, starší po něm nic nezapíše ──
    const panel = profileFormEntries(await getProfile(db, userId));
    expect((await saveProfile(userId, submission(panel, { parovani: 'FIFO' }, 'pg-a.2'), db)).ok).toBe(true);
    expect((await saveProfile(userId, submission(panel, { parovani: 'LIFO' }, 'pg-a.1'), db)).ok).toBe(true);
    expect(await matching()).toBe('FIFO');
    const [marked] = await db.select().from(taxpayerProfiles).where(eq(taxpayerProfiles.userId, userId));
    expect(marked).toMatchObject({ saveInstance: 'pg-a', saveSequence: 2 });

    // běžné pořadí, jiný formulář a odeslání bez pořadí zapisují jako dřív
    await saveProfile(userId, submission(panel, { parovani: 'LIFO' }, 'pg-a.3'), db);
    expect(await matching()).toBe('LIFO');
    await saveProfile(userId, submission(panel, { parovani: 'MAX_PROFIT' }, 'pg-b.1'), db);
    expect(await matching()).toBe('MAX_PROFIT');
    await saveProfile(userId, submission(panel, { parovani: 'MAX_LOSS' }), db);
    expect(await matching()).toBe('MAX_LOSS');

    // ── souběh: obě odeslání naráz, na pořadí příchodu nezáleží ──────────────
    for (let round = 0; round < 5; round++) {
      const base = 10 + round * 2;
      const older = submission(panel, { parovani: 'LIFO' }, `pg-c.${base}`);
      const newer = submission(panel, { parovani: 'FIFO' }, `pg-c.${base + 1}`);
      const racing = round % 2 === 0 ? [older, newer] : [newer, older];
      await Promise.all(racing.map((form) => saveProfile(userId, form, db)));
      expect(await matching(), `kolo ${round}`).toBe('FIFO');
    }

    // ── upozornění: řádek teprve vzniká novějším odesláním ───────────────────
    const prefsPanel = notificationFormEntries(await getNotificationPrefs(db, userId));
    await saveNotificationPrefs(userId, submission(prefsPanel, { 'frekvence-emailu': 'DAILY' }, 'pg-u.2'), db);
    await saveNotificationPrefs(userId, submission(prefsPanel, { 'frekvence-emailu': 'WEEKLY' }, 'pg-u.1'), db);
    expect((await getNotificationPrefs(db, userId)).emailFrequency).toBe('DAILY');
    await saveNotificationPrefs(userId, submission(prefsPanel, { 'frekvence-emailu': 'WEEKLY' }, 'pg-u.3'), db);
    expect((await getNotificationPrefs(db, userId)).emailFrequency).toBe('WEEKLY');
  });
});
