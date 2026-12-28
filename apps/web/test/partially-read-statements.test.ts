import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPgliteDb, type Db } from '@/db';
import {
  auditLog,
  brokerAccounts,
  failedImports,
  importBatches,
  transactions,
  user,
} from '@/db/schema';
import { encryptSecret } from '@/lib/crypto';
import { rejectCase, retryCase } from '@/lib/failed-import-review';
import { failedImportResolvedEmail } from '@/lib/email';
import {
  casesForBatches,
  keepUnreadStatement,
  listOpenCases,
  MAX_OPEN_PARTIAL_CASES,
  resolveCase,
} from '@/lib/failed-imports';
import { syncIbkr } from '@/lib/ibkr-sync';
import { isPartiallyRead } from '@/lib/import-issues';
import { importFileIsolated } from '@/lib/import-service';
import { undoImportBatch } from '@/lib/import-undo';
import { syncTrading212 } from '@/lib/t212-sync';
import { IBKR_MOCK_CREDENTIALS, makeIbkrMockFetch } from './ibkr-mock';
import { makeMockFetch, MOCK_CREDENTIALS } from './t212-mock';

/**
 * Výpis přečtený jen zčásti: parser ho načetl, ale jsou v něm řádky, které
 * nezná. Originál si necháme stejně jako u nepřečteného — a výsledek importu
 * přitom zůstává uživateli vidět i s možností ho vrátit.
 */

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;

const HEADER =
  'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total),Withholding tax,Currency (Withholding tax),Notes,ID';
const buy = (id: string): string =>
  `Market buy,2024-06-10 14:30:02,US0378331005,AAPL,Apple Inc,100,185.50,USD,,,,,,,,,${id}`;
const unknown = (id: string, type = 'Kouzelná operace'): string =>
  `${type},2024-06-11 10:00:00,US0378331005,AAPL,Apple Inc,1,1,USD,,,,,,,,,${id}`;
const BAD_DATE = 'Market buy,tohle-neni-datum,US0378331005,AAPL,Apple Inc,1,1,USD,,,,,,,,,SPATNE';
/** Převod kusů parser zná a vědomě ho nezaúčtuje. */
const TRANSFER = 'Transfer in,2024-06-12 10:00:00,US0378331005,AAPL,Apple Inc,3,30.00,USD,,,,,,,,,PREVOD';
const statement = (...rows: string[]): ArrayBuffer => bytes([HEADER, ...rows].join('\n'));

let emailLog: string;

const emails = (): Array<{ to: string; subject: string; text: string }> =>
  existsSync(emailLog)
    ? readFileSync(emailLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { to: string; subject: string; text: string })
        // text je zalomený na šířku řádku — věty se hledají v nezalomeném
        .map((message) => ({ ...message, text: message.text.replace(/\s+/g, ' ') }))
    : [];
const alerts = () => emails().filter((message) => message.to === 'provoz@example.test');
const userEmails = () => emails().filter((message) => message.to === 'test@danero.cz');

async function freshDb(): Promise<Db> {
  const db = await createPgliteDb();
  await db.insert(user).values({ id: 'u1', name: 'Test', email: 'test@danero.cz' });
  return db;
}

const caseRow = async (db: Db, caseId: string) =>
  (await db.select().from(failedImports).where(eq(failedImports.id, caseId)))[0];
const batchRows = (db: Db) => db.select().from(importBatches).where(eq(importBatches.userId, 'u1'));

beforeEach(() => {
  emailLog = join(mkdtempSync(join(tmpdir(), 'danero-partial-')), 'emails.log');
  process.env.DANERO_EMAIL_LOG = emailLog;
  process.env.DANERO_ALERT_EMAIL = 'provoz@example.test';
});

afterEach(() => {
  delete process.env.DANERO_EMAIL_LOG;
  delete process.env.DANERO_ALERT_EMAIL;
});

describe('ruční nahrání', () => {
  it('výpis s neznámým typem se načte, originál si necháme a provozovatel se to dozví', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const summary = await importFileIsolated(
      db,
      'u1',
      't212.csv',
      statement(BAD_DATE, buy('A1'), unknown('X1'), unknown('X2')),
    );

    expect(summary).toMatchObject({ added: 1, partiallyRead: true, keptForReview: true });
    expect(summary.unrecognized).toBeUndefined();
    const [batch] = await batchRows(db);
    expect(isPartiallyRead(batch!.issues)).toBe(true);

    const [item] = await listOpenCases(db);
    // jen to, co neznáme, a každé znění jednou — vadné datum do důvodu nepatří
    expect(item!.reason).toBe(
      'Neznámý typ transakce "Kouzelná operace" — nahlaš nám ho, doplníme podporu.',
    );
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]!.subject).toContain('výpis jsme přečetli jen zčásti (t212.csv)');
    expect(alerts()[0]!.text).toContain('Kouzelná operace');
    // obsah výpisu do e-mailu nepatří
    expect(alerts()[0]!.text).not.toContain('185.50');
  });

  it('jiné chyby důvodem k úschově nejsou', { timeout: 30_000 }, async () => {
    const db = await freshDb();
    const summary = await importFileIsolated(
      db,
      'u1',
      't212.csv',
      statement(buy('A1'), BAD_DATE, TRANSFER),
    );
    expect(summary.errors).toHaveLength(2);
    expect(summary.partiallyRead).toBeUndefined();
    expect(summary.keptForReview).toBeUndefined();
    expect(await listOpenCases(db)).toHaveLength(0);
  });

  it('nepřečtený výpis se za částečně přečtený nevydává', { timeout: 30_000 }, async () => {
    const db = await freshDb();
    const summary = await importFileIsolated(db, 'u1', 't212.csv', statement(unknown('X1')));
    expect(summary.unrecognized).toBe(true);
    expect(summary.partiallyRead).toBeUndefined();
    const [batch] = await batchRows(db);
    expect(isPartiallyRead(batch!.issues)).toBe(false);
    expect(alerts()[0]!.subject).toContain('nepřečetli jsme výpis');
  });

  it('částečně přečtené výpisy nevytlačí místo pro nepřečtené', { timeout: 60_000 }, async () => {
    const db = await freshDb();
    const kept: boolean[] = [];
    for (let i = 0; i <= MAX_OPEN_PARTIAL_CASES; i += 1) {
      const summary = await importFileIsolated(
        db,
        'u1',
        `rok-${i}.csv`,
        statement(buy(`A${i}`), unknown(`X${i}`)),
      );
      kept.push(summary.keptForReview ?? false);
    }
    expect(kept).toEqual([true, true, true, false]);

    const unread = await importFileIsolated(db, 'u1', 'cizi.csv', bytes('Den;Titul\n1;CEZ'));
    expect(unread.keptForReview).toBe(true);
    // a provozovatel se o něm dozví — částečné mají vlastní denní limit
    expect(alerts().at(-1)!.subject).toContain('nepřečetli jsme výpis (cizi.csv)');
  });

  it('tři nepřečtené výpisy naopak nebrání uschovat částečně přečtený', { timeout: 60_000 }, async () => {
    const db = await freshDb();
    for (const i of [1, 2, 3]) {
      await importFileIsolated(db, 'u1', `cizi-${i}.csv`, bytes(`Den;Titul\n${i};CEZ`));
    }
    const summary = await importFileIsolated(db, 'u1', 't212.csv', statement(buy('A1'), unknown('X1')));
    expect(summary.keptForReview).toBe(true);
  });

  it('vrácením importu zmizí i uschovaný originál — doimport by ho nahrál zpátky', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const data = statement(buy('A1'), unknown('X1'));
    const summary = await importFileIsolated(db, 'u1', 't212.csv', data);
    expect(await undoImportBatch(db, 'u1', summary.batchId)).toMatchObject({ count: 1 });
    expect(await db.select().from(failedImports)).toHaveLength(0);

    // a znovu nahraný výpis si necháme zase
    expect((await importFileIsolated(db, 'u1', 't212.csv', data)).keptForReview).toBe(true);
  });

  it('smaže ho i tehdy, když se případ mezitím přestěhoval k novější dávce', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const data = statement(buy('A1'), unknown('X1'));
    const first = await importFileIsolated(db, 'u1', 't212.csv', data);
    const second = await importFileIsolated(db, 'u1', 't212.csv', data);
    expect((await listOpenCases(db))[0]!.batchId).toBe(second.batchId);
    // jiný výpis se vrácením nedotkne
    await importFileIsolated(db, 'u1', 'jiny.csv', statement(buy('B1'), unknown('Y1')));

    // transakce drží první dávka — vrací se tedy ona
    await undoImportBatch(db, 'u1', first.batchId);
    expect((await listOpenCases(db)).map((item) => item.filename)).toEqual(['jiny.csv']);
  });
});

describe('doimport', () => {
  /** Částečně přečtený výpis; `learned` je obsah, jaký uvidí „opravený“ parser. */
  async function partialCase(db: Db, learned?: ArrayBuffer): Promise<string> {
    await importFileIsolated(db, 'u1', 't212.csv', statement(buy('A1'), unknown('X1')));
    const [item] = await listOpenCases(db);
    if (learned) {
      await db
        .update(failedImports)
        .set({ content: Buffer.from(learned).toString('base64') })
        .where(eq(failedImports.id, item!.id));
    }
    return item!.id;
  }

  it('dokud řádek neznáme, případ zůstává otevřený a po pokusu nezbude stopa', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const caseId = await partialCase(db);
    const auditBefore = await db.select().from(auditLog).where(eq(auditLog.userId, 'u1'));

    // bez pojistky: 0 nových, 1 duplicita → „hotovo“, e-mail a smazaný originál
    expect(await retryCase(db, caseId)).toMatchObject({
      outcome: 'unresolved',
      unrecognized: false,
      added: 0,
      reason: expect.stringContaining('Kouzelná operace') as string,
    });
    expect((await caseRow(db, caseId))!.content).not.toBeNull();
    expect(userEmails()).toHaveLength(0);
    expect(await batchRows(db)).toHaveLength(1);
    expect(await db.select().from(auditLog).where(eq(auditLog.userId, 'u1'))).toHaveLength(
      auditBefore.length,
    );
  });

  it('po opravě přibydou jen chybějící řádky a e-mail to tak řekne', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const caseId = await partialCase(db, statement(buy('A1'), buy('X1').replace('100', '7')));

    const result = await retryCase(db, caseId);
    if (result.outcome !== 'fixed') throw new Error(`čekal jsem fixed, je ${result.outcome}`);
    expect(result.summary).toMatchObject({ added: 1, duplicates: 1 });
    expect(await db.select().from(transactions)).toHaveLength(2);
    expect(await caseRow(db, caseId)).toMatchObject({ status: 'fixed', content: null });

    expect(userEmails()).toHaveLength(1);
    const [message] = userEmails();
    expect(message!.subject).toBe('Chybějící řádky z tvého výpisu jsou doplněné');
    expect(message!.text).toContain('výpis jsme nahráli znovu — přibyla 1 transakce.');
    expect(message!.text).not.toContain('nepřečetli');
  });

  it('když přibyde jen část, uloží se a případ čeká dál u nové dávky', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const caseId = await partialCase(
      db,
      statement(buy('A1'), buy('X1').replace('100', '7'), unknown('X2', 'Jiná záhada')),
    );

    expect(await retryCase(db, caseId)).toMatchObject({
      outcome: 'unresolved',
      added: 1,
      reason: expect.stringContaining('Jiná záhada') as string,
    });
    expect(await db.select().from(transactions)).toHaveLength(2);
    expect(userEmails()).toHaveLength(0);

    const newest = (await batchRows(db)).find((batch) => batch.duplicates === 1)!;
    const row = (await caseRow(db, caseId))!;
    expect(row).toMatchObject({ status: 'open', batchId: newest.id });
    expect((await casesForBatches(db, 'u1', [newest.id])).get(newest.id)?.id).toBe(caseId);
  });

  it('když na uživateli ještě něco zbývá, předmět netvrdí, že jsou řádky doplněné', () => {
    const mail = (added: number, note: string | null) =>
      failedImportResolvedEmail({ filename: 'x.csv', outcome: 'fixed', partial: true, added, note });
    expect(mail(0, 'Doplň ISIN u 1 titulu.').subject).toContain('co zbývá');
    expect(mail(3, 'Doplň ISIN u 1 titulu.').subject).toContain('co zbývá');
    expect(mail(3, null).subject).toContain('doplněné');
    // řádek, který jsme se naučili jen přeskočit, nic „nedoplnil“
    expect(mail(0, null).subject).toBe('Tvůj výpis už umíme přečíst celý');
  });

  it('zamítnutí netvrdí, že jsme výpis nepřečetli celý', { timeout: 30_000 }, async () => {
    const db = await freshDb();
    const caseId = await partialCase(db);
    await rejectCase(db, caseId, 'Je to interní přesun, na daně vliv nemá.');
    const [message] = userEmails();
    expect(message!.subject).toBe('Část tvého výpisu načíst neumíme');
    expect(message!.text).toContain('Ostatní transakce z výpisu máš uložené.');
    expect(message!.text).toContain('Je to interní přesun');
    expect(message!.text).not.toContain('nepodařilo naimportovat');
  });
});

describe('synchronizace', () => {
  async function account(db: Db, broker: 'ibkr' | 'trading212', credentials: string) {
    await db.insert(brokerAccounts).values({
      id: 'acc',
      userId: 'u1',
      broker,
      credentialsEncrypted: encryptSecret(credentials),
    });
    return (await db.select().from(brokerAccounts))[0]!;
  }

  it('IBKR: na jeden výpis je jeden případ s nejnovější verzí', { timeout: 60_000 }, async () => {
    const db = await freshDb();
    const row = await account(db, 'ibkr', IBKR_MOCK_CREDENTIALS);
    const syncOn = (day: string, unknownCashTypes: string[]) =>
      syncIbkr(db, row, {
        // čas vygenerování ve výpisu dělá z každého dne jiný obsah
        fetchImpl: makeIbkrMockFetch({ unknownCashTypes, whenGenerated: day }).fetchImpl,
        now: new Date(`${day}T06:00:00Z`),
        pollIntervalMs: 5,
      });

    await syncOn('2026-07-08', ['Magic Fee']);
    await syncOn('2026-07-09', ['Magic Fee']);
    const [item, ...others] = await listOpenCases(db);
    expect(others).toHaveLength(0);
    expect(item).toMatchObject({ source: 'sync', reportedPlatform: 'Interactive Brokers' });
    expect(alerts()).toHaveLength(1);
    // případ se drží nejnovější dávky, u té o něm uživatel čte
    const [latest] = await db
      .select()
      .from(importBatches)
      .where(
        and(eq(importBatches.userId, 'u1'), eq(importBatches.filename, 'ibkr-flex-2026-07-09.xml')),
      );
    expect(item!.batchId).toBe(latest!.id);
    expect(item!.filename).toBe('ibkr-flex-2026-07-09.xml');
    const stored = async (caseId: string) =>
      Buffer.from((await caseRow(db, caseId))!.content!, 'base64').toString('utf8');
    expect(await stored(item!.id)).toContain('whenGenerated="20260709;');

    // další neznámý typ patří do téhož případu, ale ozvat se musíme
    await syncOn('2026-07-09', ['Magic Fee', 'Second Fee']);
    expect(await listOpenCases(db)).toHaveLength(1);
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]!.text).toContain('Second Fee');

    // zamítnutý typ zůstává tichý, nový typ se ozve
    await resolveCase(db, item!.id, { status: 'rejected' });
    await syncOn('2026-07-10', ['Magic Fee']);
    expect(await listOpenCases(db)).toHaveLength(0);
    await syncOn('2026-07-11', ['Magic Fee', 'Another Mystery']);
    expect(await listOpenCases(db)).toHaveLength(1);
    expect(alerts()).toHaveLength(3);

    // co jsme uzavřeli jako opravené a nepřečteme znovu, je nová vada
    await resolveCase(db, (await listOpenCases(db))[0]!.id, { status: 'fixed' });
    await syncOn('2026-07-12', ['Magic Fee', 'Another Mystery']);
    expect(await listOpenCases(db)).toHaveLength(1);
  });

  it('Trading 212: každý rok má svůj případ, opakovaná synchronizace žádný nepřidá', {
    timeout: 60_000,
  }, async () => {
    const db = await freshDb();
    const row = await account(db, 'trading212', MOCK_CREDENTIALS);
    const sync = () =>
      syncTrading212(db, row, {
        fetchImpl: makeMockFetch({ unknownRowYears: [2024, 2026] }).fetchImpl,
        now: new Date('2026-07-07T12:00:00Z'),
        pollIntervalMs: 5,
      });
    await sync();
    await sync();
    const cases = await listOpenCases(db);
    expect(cases.map((item) => item.filename).sort()).toEqual([
      't212-api-2024.csv',
      't212-api-2026.csv',
    ]);
    expect(await db.select().from(transactions)).not.toHaveLength(0);
  });

  /** Výsledek importu staženého výpisu, jak ho dostane úschova. */
  async function keepSynced(
    db: Db,
    options: { filename: string; content: string; cause: string; unread?: boolean },
  ): Promise<string | null> {
    const batchId = crypto.randomUUID();
    await db.insert(importBatches).values({
      id: batchId,
      userId: 'u1',
      broker: 'trading212',
      filename: options.filename,
      added: 0,
      duplicates: 0,
      errorCount: 1,
      skippedCount: 0,
      warningCount: 0,
      issues: options.unread ? {} : { partiallyRead: true },
    });
    return keepUnreadStatement(db, {
      userId: 'u1',
      summary: {
        batchId,
        errors: [{ line: 2, message: options.cause, unknownRow: true }],
        ...(options.unread ? { unrecognized: true } : { partiallyRead: true }),
      },
      filename: options.filename,
      data: bytes(options.content),
      fallbackReason: 'x',
      source: 'sync',
      platform: 'Trading 212',
    });
  }

  it('roční export v případu se obnovuje na nejnovější — uzavřený rok už nestáhneme', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const file = { filename: 't212-api-2026.csv', cause: 'Neznámý typ „A“.' };
    const caseId = await keepSynced(db, { ...file, content: 'březen' });
    expect(await keepSynced(db, { ...file, content: 'březen a červen' })).toBe(caseId);
    const [item] = await listOpenCases(db);
    const { loadOpenCase } = await import('@/lib/failed-imports');
    const stored = await loadOpenCase(db, item!.id);
    expect(new TextDecoder().decode(stored!.data)).toBe('březen a červen');
    expect(stored!.byteSize).toBe(stored!.data.byteLength);
  });

  it('delší historie Trading 212 si nechá všechny roky, ne jen tři', { timeout: 30_000 }, async () => {
    const db = await freshDb();
    for (const year of [2021, 2022, 2023, 2024, 2025, 2026]) {
      expect(
        await keepSynced(db, {
          filename: `t212-api-${year}.csv`,
          content: `export ${year}`,
          cause: 'Neznámý typ „A“.',
        }),
      ).not.toBeNull();
    }
    expect(await listOpenCases(db)).toHaveLength(6);
    // a ruční nahrání tím o své místo nepřijde
    const upload = await importFileIsolated(db, 'u1', 'cizi.csv', bytes('Den;Titul\n1;CEZ'));
    expect(upload.keptForReview).toBe(true);
  });

  it('částečně přečtený výpis nezakryje den, kdy z něj nemáme vůbec nic', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const cause = 'Neznámý typ hotovostního pohybu „Magic Fee“.';
    const partialId = await keepSynced(db, {
      filename: 'ibkr-flex-2026-07-08.xml',
      content: 'den 1',
      cause,
    });
    await resolveCase(db, partialId!, { status: 'rejected' });
    const unreadId = await keepSynced(db, {
      filename: 'ibkr-flex-2026-07-09.xml',
      content: 'den 2',
      cause,
      unread: true,
    });
    expect(unreadId).not.toBeNull();
    expect(unreadId).not.toBe(partialId);
    expect(alerts().at(-1)!.subject).toContain('nepřečetli jsme výpis');
  });

  it('otevřený případ, ze kterého výpis přestal jít číst úplně, se ozve znovu', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const cause = 'Neznámý typ hotovostního pohybu „Magic Fee“.';
    const day = (n: number, unread = false) =>
      keepSynced(db, {
        filename: `ibkr-flex-2026-07-0${n}.xml`,
        content: `den ${n}`,
        cause,
        unread,
      });
    const caseId = await day(1);
    await day(2);
    expect(alerts()).toHaveLength(1);
    expect(await day(3, true)).toBe(caseId);
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]!.subject).toContain('nepřečetli jsme výpis');
  });

  it('obnovení obsahu posouvá retenci, slíbenou lhůtu nepřečteného výpisu ne', {
    timeout: 30_000,
  }, async () => {
    const db = await freshDb();
    const old = new Date('2026-01-01T00:00:00Z');
    const refresh = async (unread: boolean) => {
      const filename = unread ? 't212-api-2025.csv' : 't212-api-2026.csv';
      const file = { filename, cause: 'Neznámý typ „A“.', unread };
      const caseId = (await keepSynced(db, { ...file, content: `${filename} 1` }))!;
      await db.update(failedImports).set({ createdAt: old }).where(eq(failedImports.id, caseId));
      await keepSynced(db, { ...file, content: `${filename} 2` });
      return (await caseRow(db, caseId))!.createdAt.getTime();
    };
    expect(await refresh(false)).toBeGreaterThan(old.getTime());
    expect(await refresh(true)).toBe(old.getTime());
  });

  it('nedoručené upozornění se zkusí znovu při další synchronizaci', { timeout: 30_000 }, async () => {
    const db = await freshDb();
    const cause = 'Neznámý typ „A“.';
    await keepSynced(db, { filename: 'ibkr-flex-2026-07-08.xml', content: 'den 1', cause });
    expect(alerts()).toHaveLength(1);
    // takhle vypadá případ, jehož první e-mail neodešel (výpadek, denní limit)
    await db.update(failedImports).set({ notifiedAt: null });
    await keepSynced(db, { filename: 'ibkr-flex-2026-07-09.xml', content: 'den 2', cause });
    await keepSynced(db, { filename: 'ibkr-flex-2026-07-10.xml', content: 'den 3', cause });
    expect(alerts()).toHaveLength(2);
  });
});
