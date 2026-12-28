import { describe, expect, it } from 'vitest';
import { parseIbkrActivityCsv, parseIbkrFlexXml } from '@danero/importers';
import { createPgliteDb, type Db } from '@/db';
import { user } from '@/db/schema';
import { importParsed } from '@/lib/import-service';
import { undoImportBatch } from '@/lib/import-undo';
import { loadTransactions } from '@/lib/portfolio';
import { ACTIVITY_STATEMENT_CSV } from '../../../packages/importers/test/fixtures/ibkr-activity';

/**
 * Tentýž účet IBKR z CSV výpisu Activity Statement i z Flex Query
 * (`lib/ibkr-two-sources.ts`). Objednávku plněnou na víckrát dedupe nesrovná:
 * výpis má celou objednávku, Flex její plnění. Uložilo se obojí, kusy i nabývací
 * cena se zdvojily a import mlčel.
 */

/** Fixtura výpisu nese mimo jiné nákup 5 ks MSFT za 400 USD dne 5. 3. 2024. */
const fill = (id: number, quantity: number, day = '20240305'): string =>
  `<Trade currency="USD" assetCategory="STK" symbol="MSFT" description="MICROSOFT CORP" isin="US5949181045" tradeID="${id}" tradeDate="${day}" dateTime="${day};123045" settleDateTarget="20240307" quantity="${quantity}" tradePrice="400" proceeds="${-400 * quantity}" taxes="0" ibCommission="-1" ibCommissionCurrency="USD" buySell="BUY" transactionID="9${id}" levelOfDetail="EXECUTION" />`;

const flexOf = (account: string, ...trades: string[]) =>
  parseIbkrFlexXml(`<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="danero" type="AF">
  <FlexStatements count="1">
    <FlexStatement accountId="${account}" fromDate="20240101" toDate="20241231" period="LastYear" whenGenerated="20250102;230000">
      <Trades>${trades.join('')}</Trades>
    </FlexStatement>
  </FlexStatements>
</FlexQueryResponse>`);

/** Flex téhož účtu, jaký má fixtura výpisu. */
const flex = (...trades: string[]) => flexOf('U7000001', ...trades);

const statement = () => parseIbkrActivityCsv(ACTIVITY_STATEMENT_CSV);

async function freshDb(): Promise<Db> {
  const db = await createPgliteDb();
  await db.insert(user).values({ id: 'u1', name: 'Dva zdroje', email: 'ibkr-dva-zdroje@priklad.test' });
  return db;
}

describe('IBKR: tentýž účet z výpisu i z Flex Query', { timeout: 30_000 }, () => {
  it('výpis po Flexu: objednávka plněná na víckrát se ohlásí jako zdvojená', async () => {
    const db = await freshDb();
    const first = await importParsed(db, 'u1', 'flex.xml', flex(fill(810000001, 3), fill(810000002, 2)));
    expect(first.added).toBe(2);
    expect(first.crossBroker).toEqual([]);

    const second = await importParsed(db, 'u1', 'vypis.csv', statement());
    expect(second.crossBroker).toHaveLength(1);
    // jen MSFT z 5. 3. 2024 — ostatní obchody výpisu ve Flexu nejsou
    expect(second.crossBroker[0]).toMatch(/^1 obchod od Interactive Brokers/);
    expect(second.crossBroker[0]).toContain('Vrať tenhle import zpět');
    expect(second.crossBroker[0]).not.toContain('dva různé účty');
  });

  it('Flex po výpisu: ohlásí se stejně', async () => {
    const db = await freshDb();
    expect((await importParsed(db, 'u1', 'vypis.csv', statement())).crossBroker).toEqual([]);
    const second = await importParsed(db, 'u1', 'flex.xml', flex(fill(810000001, 3), fill(810000002, 2)));
    expect(second.crossBroker[0]).toMatch(/^2 obchody od Interactive Brokers/);
    // výpis byl první, takže obchody přeskočené z Flexu drží jen on
    expect(second.crossBroker[0]).toContain('Vrať zpět import výpisu Activity Statement');
    expect(second.crossBroker[0]).toContain('znovu nahraj nebo synchronizuj');
  });

  it('po radě z varování zůstane každý obchod právě jednou', async () => {
    const db = await freshDb();
    // KO: objednávka splněná naráz (Flex ji přeskočí), MSFT: plněná na dvakrát
    const both = () =>
      flex(
        fill(810000001, 3),
        fill(810000002, 2),
        '<Trade currency="USD" assetCategory="STK" symbol="KO" description="COCA-COLA CO/THE" isin="US1912161007" tradeID="810000003" tradeDate="20240122" dateTime="20240122;100500" settleDateTarget="20240124" quantity="40" tradePrice="58" proceeds="-2320" taxes="0" ibCommission="-5" ibCommissionCurrency="USD" buySell="BUY" transactionID="9810000003" levelOfDetail="EXECUTION" />',
      );
    const first = await importParsed(db, 'u1', 'vypis.csv', statement());
    const second = await importParsed(db, 'u1', 'flex.xml', both());
    expect({ added: second.added, duplicates: second.duplicates }).toEqual({ added: 2, duplicates: 1 });

    await undoImportBatch(db, 'u1', first.batchId);
    const again = await importParsed(db, 'u1', 'flex.xml', both());
    expect(again.crossBroker).toEqual([]);
    const buys = (await loadTransactions(db, 'u1')).filter((tx) => tx.type === 'BUY');
    expect(buys.map((tx) => `${tx.isin} ${tx.quantity.toString()}`).sort()).toEqual([
      'US1912161007 40',
      'US5949181045 2',
      'US5949181045 3',
    ]);
  });

  it('zakryté číslo účtu: jiné viditelné číslice jsou jiný účet, shodné nechá rozhodnout uživatele', async () => {
    const masked = (account: string) => {
      const parsed = statement();
      return { ...parsed, transactions: parsed.transactions.map((tx) => ({ ...tx, account })) };
    };
    for (const [account, warnings] of [
      ['U***0002', 0],
      ['U***0001', 1],
    ] as const) {
      const db = await freshDb();
      await importParsed(db, 'u1', 'flex.xml', flex(fill(810000001, 3), fill(810000002, 2)));
      const second = await importParsed(db, 'u1', 'vypis.csv', masked(account));
      expect(second.crossBroker, account).toHaveLength(warnings);
      if (warnings > 0) expect(second.crossBroker[0]).toContain('dva různé účty');
    }
  });

  it('nečitelné číslo účtu totožnost nedoloží: varuje, ale připustí dva účty', async () => {
    const db = await freshDb();
    await importParsed(db, 'u1', 'flex.xml', flex(fill(810000001, 3), fill(810000002, 2)));
    const parsed = statement();
    const second = await importParsed(db, 'u1', 'vypis.csv', {
      ...parsed,
      transactions: parsed.transactions.map((tx) => ({ ...tx, account: `${'A'.repeat(2_000)}!` })),
    });
    expect(second.crossBroker[0]).toContain('dva různé účty');
  });

  it('jiné období ani jiný účet varování nespustí', async () => {
    const otherDay = await freshDb();
    await importParsed(otherDay, 'u1', 'vypis.csv', statement());
    const later = await importParsed(otherDay, 'u1', 'flex.xml', flex(fill(810000001, 3, '20250310')));
    expect(later.added).toBe(1);
    expect(later.crossBroker).toEqual([]);

    const otherAccount = await freshDb();
    await importParsed(otherAccount, 'u1', 'vypis.csv', statement());
    const second = await importParsed(otherAccount, 'u1', 'flex.xml', flexOf('U7000002', fill(810000001, 3)));
    expect(second.added).toBe(1);
    expect(second.crossBroker).toEqual([]);
  });

  it('opakované nahrání téhož výpisu nehlásí nic', async () => {
    const db = await freshDb();
    await importParsed(db, 'u1', 'vypis.csv', statement());
    const again = await importParsed(db, 'u1', 'vypis.csv', statement());
    expect(again.added).toBe(0);
    expect(again.crossBroker).toEqual([]);
  });
});
