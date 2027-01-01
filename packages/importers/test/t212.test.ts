import { describe, expect, it } from 'vitest';
import {
  dedupeKey,
  dedupeTransactions,
  isTruncatedTrading212Export,
  parseCsv,
  parseTrading212Csv,
  sniffTrading212Csv,
  TRADING212_BROKER,
} from '../src';
import {
  T212_FIXTURE as FIXTURE,
  T212_FIXTURE_2026 as FIXTURE_2026,
  T212_FIXTURE_ACTIONS_2026 as ACTIONS_2026,
  T212_HEADER as HEADER,
  T212_HEADER_2026 as HEADER_2026,
} from './fixtures/t212';

describe('Trading212 CSV parser', () => {
  it('namapuje všechny podporované typy, FX konverzi přeskočí', () => {
    const result = parseTrading212Csv(FIXTURE);
    expect(result.errors).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.transactions).toHaveLength(6);

    const types = result.transactions.map((t) => t.type);
    expect(types).toEqual(['DEPOSIT', 'BUY', 'SELL', 'DIVIDEND', 'INTEREST', 'WITHDRAWAL']);
  });

  it('BUY: množství, cena, měna instrumentu, poplatky, T212 ID', () => {
    const result = parseTrading212Csv(FIXTURE);
    const buy = result.transactions.find((t) => t.type === 'BUY')!;
    expect(buy.id).toBe('t212-EOF1001');
    if (buy.type !== 'BUY') throw new Error('unreachable');
    expect(buy.isin).toBe('US0378331005');
    expect(buy.quantity.toString()).toBe('100');
    expect(buy.pricePerShare.toString()).toBe('185.5');
    expect(buy.currency).toBe('USD');
    expect(buy.fee?.amount.toString()).toBe('2.1');
    expect(buy.fee?.currency).toBe('CZK');
    expect(buy.tradeDate).toBe('2024-01-10');
    expect(buy.settlementDate).toBeUndefined(); // dopočítá engine
  });

  it('DIVIDEND: brutto = kusy × čistá částka na kus v měně instrumentu + srážková daň (R-07b)', () => {
    const result = parseTrading212Csv(FIXTURE);
    const dividend = result.transactions.find((t) => t.type === 'DIVIDEND')!;
    if (dividend.type !== 'DIVIDEND') throw new Error('unreachable');
    expect(dividend.gross.toString()).toBe('25'); // 100 × 0,2125 USD čistého + srážka 3,75 USD
    expect(dividend.currency).toBe('USD');
    expect(dividend.withholdingTax.toString()).toBe('3.75');
    expect(dividend.date).toBe('2025-04-01');
  });

  it('funguje s přeházenými a chybějícími sloupci (mapování dle názvů)', () => {
    const reordered = [
      'Time,Action,Currency (Price / share),Price / share,No. of shares,ISIN',
      '2024-02-01 10:00:00,Limit buy,EUR,50.25,10,IE00B4L5Y983',
    ].join('\n');
    const result = parseTrading212Csv(reordered);
    expect(result.errors).toEqual([]);
    const buy = result.transactions[0]!;
    if (buy.type !== 'BUY') throw new Error('unreachable');
    expect(buy.isin).toBe('IE00B4L5Y983');
    expect(buy.pricePerShare.toString()).toBe('50.25');
    expect(buy.fee).toBeUndefined();
  });

  it('úplně prázdný soubor = prázdné období (roky před založením účtu), ne chyba', () => {
    const empty = parseTrading212Csv('');
    expect(empty.errors).toEqual([]);
    expect(empty.transactions).toEqual([]);

    const whitespace = parseTrading212Csv('\n\n');
    expect(whitespace.errors).toEqual([]);
    expect(whitespace.transactions).toEqual([]);
  });

  // B4-1: prázdné období posílá T212 jako ÚPLNĚ prázdný soubor. Hlavička bez
  // jediného řádku je tedy useknutý přenos — parser na něm chybu nenajde, takže
  // by se rok tvářil jako „bez obchodů“ a stahování starších roků by skončilo.
  it('hlavička bez datových řádků = useknutý přenos, ne prázdné období', () => {
    expect(isTruncatedTrading212Export(HEADER)).toBe(true);
    expect(isTruncatedTrading212Export(`${HEADER}\n`)).toBe(true);
    // řez uprostřed hlavičky vypadá stejně — pořád to není prázdný rok
    expect(isTruncatedTrading212Export('Action,Time,ISIN,Tick')).toBe(true);
    // ani řez tak brzký, že se z názvů sloupců nedá nic poznat: bez tohohle by
    // takový soubor propadl jako „cizí formát“ a rok by platil za stažený
    expect(isTruncatedTrading212Export('Act')).toBe(true);
  });

  it('úplně prázdný soubor a soubor s daty se za useknutý přenos nepovažují', () => {
    expect(isTruncatedTrading212Export('')).toBe(false);
    expect(isTruncatedTrading212Export('\n\n')).toBe(false);
    expect(isTruncatedTrading212Export(FIXTURE)).toBe(false);
    // rok, ve kterém byly jen přeskočené řádky (platba kartou), transakce
    // nevydá — přesto je to kompletní export a useknutý přenos to není
    const onlySkipped = [
      HEADER,
      'Card debit,2025-02-03 10:00:00,,,,,,,,,,-250.00,CZK,,,,,,',
    ].join('\n');
    expect(parseTrading212Csv(onlySkipped).transactions).toEqual([]);
    expect(isTruncatedTrading212Export(onlySkipped)).toBe(false);
  });

  it('neznámá Action → error řádek; soubor bez T212 hlaviček → error', () => {
    const unknown = parseTrading212Csv(`${HEADER}\nLending fee,2024-01-01 00:00:00,,,,,,,,,,1.00,CZK,,,,,,`);
    expect(unknown.errors).toHaveLength(1);
    expect(unknown.errors[0]!.line).toBe(2);

    const foreign = parseTrading212Csv('foo,bar\n1,2');
    expect(foreign.errors[0]!.message).toContain('nevypadá jako Trading212 export');
  });

  it('BUY bez ISIN → error řádek (nutná oprava, ne tiché přeskočení)', () => {
    const broken = parseTrading212Csv(`${HEADER}\nMarket buy,2024-01-10 14:30:02,,AAPL,Apple,10,185.50,USD,,,,,,,,,,,`);
    expect(broken.transactions).toEqual([]);
    expect(broken.errors).toHaveLength(1);
  });

  it('opakovaný import téhož souboru je idempotentní (dedupe)', () => {
    const first = parseTrading212Csv(FIXTURE).transactions;
    const second = parseTrading212Csv(FIXTURE).transactions;

    const initial = dedupeTransactions(TRADING212_BROKER, first);
    expect(initial.fresh).toHaveLength(6);
    expect(initial.duplicates).toBe(0);

    const repeated = dedupeTransactions(TRADING212_BROKER, [...first, ...second]);
    expect(repeated.fresh).toHaveLength(6);
    expect(repeated.duplicates).toBe(6);
  });

  it('Stock split close/open pár → CORPORATE_ACTION SPLIT se zachováním data nabytí', () => {
    const csv = [
      HEADER,
      'Stock split close,2025-07-30 06:42:25,US05606L1008,BYDDY,BYD,0.9760924,93.66,USD,,,,83.09,EUR,,,,EOF-C1,,',
      'Stock split open,2025-07-30 06:42:25,US05606L1008,BYDDY,BYD,5.8565544,15.61,USD,,,,83.09,EUR,,,,EOF-O1,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.errors).toEqual([]);
    expect(result.transactions).toHaveLength(1);
    const action = result.transactions[0]!;
    if (action.type !== 'CORPORATE_ACTION') throw new Error('unreachable');
    expect(action.subtype).toBe('SPLIT');
    expect(action.isin).toBe('US05606L1008');
    expect(action.ratio?.from.toString()).toBe('0.9760924');
    expect(action.ratio?.to.toString()).toBe('5.8565544');

    // nespárovaný open → error
    const orphan = parseTrading212Csv(
      `${HEADER}\nStock split open,2025-07-30 06:42:25,US05606L1008,BYDDY,BYD,5.85,15.61,USD,,,,,,,,,EOF-O2,,`,
    );
    expect(orphan.errors).toHaveLength(1);
    expect(orphan.errors[0]!.message).toContain('bez párového close');
  });

  it('Spin off → BUY s cenou 0 (R-04f) + varování; karta a cashback se přeskočí', () => {
    const csv = [
      HEADER,
      'Spin off,2026-07-02 12:41:57,US60744M1062,MBGL,Mobility Global,1.49221104,0E-10,USD,,,,0.00,EUR,,,,EOF-S1,,',
      'Card debit,2026-01-05 10:00:00,,,,,,,,,,-250.00,CZK,,,,,,',
      'Card credit,2026-01-06 10:00:00,,,,,,,,,,100.00,CZK,,,,,,',
      'Spending cashback,2026-01-05 10:00:01,,,,,,,,,,1.25,CZK,,,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.errors).toEqual([]);
    expect(result.skipped).toHaveLength(3);
    expect(result.transactions).toHaveLength(1);
    const spinoff = result.transactions[0]!;
    if (spinoff.type !== 'BUY') throw new Error('unreachable');
    expect(spinoff.isin).toBe('US60744M1062');
    expect(spinoff.quantity.toString()).toBe('1.49221104');
    expect(spinoff.pricePerShare.toString()).toBe('0');
    expect(result.warnings.some((w) => w.message.includes('Spin-off'))).toBe(true);
  });

  it('záporný úrok = naúčtovaný náklad → FEE s varováním, ne příjem § 8', () => {
    const csv = [
      HEADER,
      'Interest on cash,2025-05-01 00:00:00,,,,,,,,,,-3.21,CZK,,,,EOF-NI1,,',
      'Interest on cash,2025-06-01 00:00:00,,,,,,,,,,12.34,CZK,,,,EOF-PI1,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.errors).toEqual([]);
    expect(result.transactions.map((t) => t.type)).toEqual(['FEE', 'INTEREST']);
    const fee = result.transactions[0]!;
    if (fee.type !== 'FEE') throw new Error('unreachable');
    expect(fee.amount.toString()).toBe('3.21');
    expect(result.warnings.some((w) => w.message.includes('naúčtovaný úrok'))).toBe(true);
  });

  it('R-07f: sražená daň u úroku se přenese; v jiné měně se nezapočte a nahlásí', () => {
    const csv = [
      HEADER,
      'Interest on cash,2025-05-01 00:00:00,,,,,,,,,,100.00,USD,10.00,USD,,EOF-IW1,,',
      'Interest on cash,2025-06-01 00:00:00,,,,,,,,,,100.00,USD,250.00,CZK,,EOF-IW2,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.errors).toEqual([]);

    const withTax = result.transactions[0]!;
    if (withTax.type !== 'INTEREST') throw new Error('unreachable');
    expect(withTax.withholdingTax.toString()).toBe('10');

    // jiná měna srážky než úroku: přepočet špatným kurzem by zápočet nadhodnotil
    const mismatch = result.transactions[1]!;
    if (mismatch.type !== 'INTEREST') throw new Error('unreachable');
    expect(mismatch.withholdingTax.toString()).toBe('0');
    expect(result.warnings.some((w) => w.message.includes('srážková daň v jiné měně'))).toBe(true);
  });

  it('podezřelý poplatek obchodu (záporný / bez měny) se nezapočte a nahlásí', () => {
    // vratka: záporná hodnota poplatku nesmí navýšit výdaje
    const rebate = parseTrading212Csv(
      `${HEADER}\nMarket buy,2024-01-10 09:00:00,US0378331005,AAPL,Apple,10,185.50,USD,,,,1855.00,USD,,,,EOF-R1,-2.10,CZK`,
    );
    const rebateBuy = rebate.transactions[0]!;
    if (rebateBuy.type !== 'BUY') throw new Error('unreachable');
    expect(rebateBuy.fee).toBeUndefined();
    expect(rebate.warnings.some((w) => w.message.includes('vypadá jako vratka'))).toBe(true);

    // poplatek s hodnotou, ale bez sloupce s měnou → nezapočíst, nahlásit
    const noCurrencyHeader =
      'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total),ID,Currency conversion fee';
    const missing = parseTrading212Csv(
      `${noCurrencyHeader}\nMarket buy,2024-01-10 09:00:00,US0378331005,AAPL,Apple,10,185.50,USD,1855.00,USD,EOF-M1,2.10`,
    );
    const missingBuy = missing.transactions[0]!;
    if (missingBuy.type !== 'BUY') throw new Error('unreachable');
    expect(missingBuy.fee).toBeUndefined();
    expect(missing.warnings.some((w) => w.message.includes('sloupec s měnou'))).toBe(true);
  });

  it('identické legitimní řádky bez ID nesplynou — pořadový suffix, dedupe zachová obě', () => {
    const duplicated = [
      HEADER,
      'Interest on cash,2025-05-01 00:00:00,,,,,,,,,,12.34,CZK,,,,,,',
      'Interest on cash,2025-05-01 00:00:00,,,,,,,,,,12.34,CZK,,,,,,',
    ].join('\n');
    const result = parseTrading212Csv(duplicated);
    expect(result.transactions).toHaveLength(2);
    const [first, second] = result.transactions;
    expect(first!.id).not.toBe(second!.id);
    expect(second!.id).toBe(`${first!.id}-2`);
    const prvni = dedupeTransactions(TRADING212_BROKER, result.transactions);
    expect(prvni.fresh).toHaveLength(2);
    // obsah je u obou řádků totožný, takže je odliší až pořadí výskytu
    expect(prvni.fresh.map((row) => row.key)).toEqual([
      dedupeKey(TRADING212_BROKER, result.transactions[0]!, 1),
      dedupeKey(TRADING212_BROKER, result.transactions[1]!, 2),
    ]);
    // opakovaný import téhož souboru zůstává idempotentní (stejné pořadí → stejné klíče)
    const again = parseTrading212Csv(duplicated);
    const existingKeys = prvni.fresh.map((row) => row.key);
    expect(
      dedupeTransactions(TRADING212_BROKER, again.transactions, existingKeys).fresh,
    ).toHaveLength(0);
  });

  it('Dividend (Return of capital): daní se konzervativně jako dividenda + varování', () => {
    const csv = [
      HEADER,
      'Dividend (Return of capital),2025-04-01 09:00:00,US0378331005,AAPL,Apple Inc,100,0.25,USD,,,,500.00,CZK,0.00,USD,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.errors).toEqual([]);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0]!.type).toBe('DIVIDEND');
    expect(result.warnings.some((w) => w.message.includes('vratka kapitálu'))).toBe(true);
    // varování musí říct, co je věcně správně A že to jde přepnout (R-07h)
    expect(result.warnings.some((w) => w.message.includes('nabývací cenu držených kusů'))).toBe(true);
    expect(result.warnings.some((w) => w.message.includes('Nastavení'))).toBe(true);

    // běžná dividenda varování nedostane
    const plain = parseTrading212Csv(
      [
        HEADER,
        'Dividend (Dividends paid by us corporations),2025-04-01 09:00:00,US0378331005,AAPL,Apple Inc,100,0.2125,USD,,,,500.00,CZK,3.75,USD,,,,',
      ].join('\n'),
    );
    expect(plain.warnings.some((w) => w.message.includes('vratka kapitálu'))).toBe(false);
  });

  // B-11: nulová částka s nenulovou srážkou = sražená daň bez příjmu; dřív
  // vzniklo DIVIDEND s gross "0" úplně beze slova. Od L14-01 je brutto čistá
  // částka + srážka (R-07b), takže tu vyjde aspoň na sraženou daň — varování
  // se proto řídí částkou PŘED přičtením srážky a zůstává.
  it.each([
    ['nulová cena za kus', '100', '0'],
    ['nulový počet kusů', '0', '0.25'],
  ])('dividenda s nulovou částkou a srážkou (%s) → varování', (_label, shares, price) => {
    const csv = [
      HEADER,
      `Dividend (Dividends paid by us corporations),2025-04-01 09:00:00,US0378331005,AAPL,Apple Inc,${shares},${price},USD,,,,0.00,USD,1.88,USD,,,,`,
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.errors).toEqual([]);
    const dividend = result.transactions[0]!;
    if (dividend.type !== 'DIVIDEND') throw new Error('unreachable');
    expect(dividend.gross.toString()).toBe('1.88');
    expect(dividend.withholdingTax.toString()).toBe('1.88');
    const warning = result.warnings.find((w) => w.message.includes('vychází na nulu'));
    expect(warning).toBeDefined();
    expect(warning!.message).toContain('1.88');
    expect(warning!.message).toContain('Zkontroluj řádek');
  });

  it('dividenda s nulovým brutto a bez srážky → varování o chybějící částce', () => {
    const csv = [
      HEADER,
      'Dividend (Dividends paid by us corporations),2025-04-01 09:00:00,US0378331005,AAPL,Apple Inc,0,0.25,USD,,,,0.00,USD,0,USD,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.warnings.some((w) => w.message.includes('nulovou částkou'))).toBe(true);
  });

  it('duplicitní explicitní ID → varování, dedupe je sloučí (skutečný duplikát)', () => {
    const duplicated = [
      HEADER,
      'Market buy,2024-01-10 09:00:00,US0378331005,AAPL,Apple,10,185.50,USD,,,,1855.00,USD,,,,DUP-1,,',
      'Market buy,2024-01-10 09:00:00,US0378331005,AAPL,Apple,10,185.50,USD,,,,1855.00,USD,,,,DUP-1,,',
    ].join('\n');
    const result = parseTrading212Csv(duplicated);
    expect(result.transactions).toHaveLength(2);
    expect(result.warnings.some((w) => w.message.includes('stejné ID'))).toBe(true);
    expect(dedupeTransactions(TRADING212_BROKER, result.transactions).fresh).toHaveLength(1);
  });
});

/**
 * B-3-1: řez UPROSTŘED dat. Původní kontrola uměla poznat jen soubor bez
 * jediného datového řádku, takže nedostažený export prošel jako platný a rok
 * se uzavřel jako hotový — naměřeno na reálném exportu (179 446 B, 833 tx)
 * a 4 000 místech řezu: 41,3 % skončilo úplně tiše (řez na 8 207 B dal
 * 47 transakcí místo 833 s nulou chyb). Dvě obsahové kontroly posledního
 * řádku to srazily na jednotky procent a na Janových třech reálných exportech
 * nevyrobily jediný falešný poplach (98,5–99,3 % řezů zachyceno).
 */
describe('useknutý export T212 uprostřed dat (B-3-1)', () => {
  const HLAVICKA =
    'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total)';
  const RADEK =
    'Market buy,2025-03-04 10:00:00,US0378331005,AAPL,Apple,10,180.5,USD,1805,USD';

  it('poslední řádek s míň sloupci než hlavička = useknuto', () => {
    const useknuty = `${HLAVICKA}\n${RADEK}\nMarket buy,2025-03-05 10:00:00,US0378331005,AAPL,Ap`;
    expect(isTruncatedTrading212Export(useknuty)).toBe(true);
  });

  it('poslední řádek končící uvnitř uvozovky = useknuto', () => {
    const useknuty = `${HLAVICKA}\n${RADEK}\nMarket buy,2025-03-05 10:00:00,US0378331005,AAPL,"Apple Inc`;
    expect(isTruncatedTrading212Export(useknuty)).toBe(true);
  });

  it('celý soubor s plnými řádky projde bez poplachu', () => {
    expect(isTruncatedTrading212Export(`${HLAVICKA}\n${RADEK}\n${RADEK}`)).toBe(false);
    expect(isTruncatedTrading212Export(`${HLAVICKA}\n${RADEK}\n${RADEK}\n`)).toBe(false);
  });

  it('uvozovka s čárkou uvnitř názvu není useknutí', () => {
    const sCarkou = `${HLAVICKA}\nMarket buy,2025-03-04 10:00:00,US0378331005,AAPL,"Apple, Inc.",10,180.5,USD,1805,USD`;
    expect(isTruncatedTrading212Export(sCarkou)).toBe(false);
  });
});

/**
 * Regrese formátu ze srpna 2026 (nález hlášený Janem z produkce): T212
 * přejmenoval „Time“ na „Time (UTC)“ a celý import se rozbil — soubor se
 * přestal poznávat jako T212, propadl na univerzální šablonu a uživatel dostal
 * „Chybí povinný sloupec type“. Celá sada přitom svítila zeleně, protože
 * fixtury měly starý název.
 */
describe('Trading212 export 2026 (Time (UTC), merchant sloupce)', () => {
  it('fixture má stejný počet polí jako hlavička (jinak netestuje, co si myslí)', () => {
    const lines = FIXTURE_2026.split('\n');
    const columns = lines[0]!.split(',').length;
    for (const line of lines.slice(1)) {
      expect(parseCsv(`${lines[0]}\n${line}`).rows[0]).toHaveLength(columns);
    }
  });

  it('pozná se jako T212 export, ne jako univerzální šablona', () => {
    expect(sniffTrading212Csv(FIXTURE_2026)).toBe(true);
    expect(sniffTrading212Csv(HEADER_2026)).toBe(true);
  });

  it('starý název sloupce „Time“ pořád funguje', () => {
    expect(sniffTrading212Csv(FIXTURE)).toBe(true);
  });

  it('naparsuje obchody a úrok, platby kartou a cashback přeskočí', () => {
    const result = parseTrading212Csv(FIXTURE_2026);
    expect(result.errors).toEqual([]);
    expect(result.transactions.map((t) => t.type)).toEqual([
      'INTEREST',
      'BUY',
      'SELL',
      'DIVIDEND',
    ]);
    // Card debit + Spending cashback = pohyby mimo daňový výpočet CP
    expect(result.skipped).toHaveLength(2);
  });

  it('datum se vezme i z času s offsetem (+00:00)', () => {
    const result = parseTrading212Csv(FIXTURE_2026);
    const buy = result.transactions.find((t) => t.type === 'BUY')!;
    if (buy.type !== 'BUY') throw new Error('unreachable');
    expect(buy.tradeDate).toBe('2026-02-10');
    expect(buy.quantity.toString()).toBe('10');
    expect(buy.pricePerShare.toString()).toBe('185.5');
  });

  it('není označen za useknutý (nové sloupce jsou často prázdné)', () => {
    expect(isTruncatedTrading212Export(FIXTURE_2026)).toBe(false);
  });
});

/**
 * Přechod na nový formát nesmí nic zdvojit. T212 s přejmenováním sloupce změnil
 * i tvar ID (číslo → UUID), takže kdyby dedupe stál na ID brokera, Jan by si
 * po prvním úspěšném importu naimportoval celou historii podruhé. Stojí na
 * OTISKU OBSAHU, a tohle to hlídá.
 */
describe('starý a nový formát téhož výpisu se nezdvojí', () => {
  it('tytéž události ze starých i nových sloupců dají tytéž dedupe klíče', () => {
    // stejná data, jen hlavička a ID ve starém tvaru
    const stary = FIXTURE_2026.split('\n')
      .map((line, index) =>
        index === 0
          ? line.replace('Time (UTC)', 'Time')
          : line.replace(/019fbae1-[0-9a-f-]+|019fc06a-[0-9a-f-]+|019fbffe-[0-9a-f-]+/, (m) =>
              `EOF${m.length}`,
            ),
      )
      .join('\n');

    const novy = parseTrading212Csv(FIXTURE_2026);
    const stare = parseTrading212Csv(stary);
    expect(novy.errors).toEqual([]);
    expect(stare.errors).toEqual([]);
    expect(stare.transactions).toHaveLength(novy.transactions.length);

    // první import proběhne, druhý (v opačném tvaru) je celý duplicitní
    const prvni = dedupeTransactions(TRADING212_BROKER, stare.transactions);
    const druhy = dedupeTransactions(
      TRADING212_BROKER,
      novy.transactions,
      prvni.fresh.map((f) => f.key),
    );
    expect(prvni.fresh).toHaveLength(novy.transactions.length);
    expect(druhy.fresh).toHaveLength(0);
    expect(druhy.duplicates).toBe(novy.transactions.length);
  });
});

/**
 * B-3-10: náhrada za dividendu u zapůjčených akcií není dividenda od firmy.
 * B-3-12: „7,848“ v počtu kusů je nerozhodnutelné mezi 7848 a 7,848.
 */
describe('Trading 212: sporné řádky se nezpracují potichu', () => {
  it('Dividend manufactured payment se daní jako dividenda, ale s upozorněním', () => {
    const csv = [
      HEADER,
      'Dividend (manufactured payment),2025-09-30 12:00:00,US7134481081,PEP,PepsiCo,10,1.207,USD,,,,12.07,USD,2.13,USD,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    const dividend = result.transactions.find((t) => t.type === 'DIVIDEND');
    if (!dividend || dividend.type !== 'DIVIDEND') throw new Error('unreachable');
    // číslo se nemění (bezpečný směr), jen se o něm ví: 10 × 1,207 čistého + srážka 2,13
    expect(dividend.gross.toString()).toBe('14.2');
    expect(result.warnings.some((w) => w.message.includes('půjčil'))).toBe(true);
  });

  it('Return of capital se označí v modelu, ať o něm ví engine (R-07h)', () => {
    const csv = [
      HEADER,
      'Dividend (Return of capital),2025-09-30 12:00:00,US7134481081,PEP,PepsiCo,10,1.42,USD,,,,14.20,USD,0,USD,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    const dividend = result.transactions.find((t) => t.type === 'DIVIDEND');
    if (!dividend || dividend.type !== 'DIVIDEND') throw new Error('unreachable');
    // parser jen označuje — co je daňově správně, rozhoduje engine podle přepínače
    expect(dividend.returnOfCapital).toBe(true);
    expect(dividend.gross.toString()).toBe('14.2');
    expect(result.warnings.some((w) => w.message.includes('vratka kapitálu'))).toBe(true);
  });

  it('běžná dividenda příznak vratky nemá', () => {
    const csv = [
      HEADER,
      'Dividend (Ordinary),2025-09-30 12:00:00,US7134481081,PEP,PepsiCo,10,1.207,USD,,,,12.07,USD,2.13,USD,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    const dividend = result.transactions.find((t) => t.type === 'DIVIDEND');
    if (!dividend || dividend.type !== 'DIVIDEND') throw new Error('unreachable');
    expect(dividend.returnOfCapital).toBe(false);
  });

  it('běžná dividenda upozornění nedostane', () => {
    const csv = [
      HEADER,
      'Dividend (Ordinary),2025-09-30 12:00:00,US7134481081,PEP,PepsiCo,10,1.207,USD,,,,12.07,USD,2.13,USD,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.warnings.some((w) => w.message.includes('půjčil'))).toBe(false);
  });

  it('nerozhodnutelná čárka v počtu kusů se ohlásí', () => {
    const csv = [
      HEADER,
      'Market buy,2025-03-03 10:00:00,US0378331005,AAPL,Apple,"7,848",100.00,USD,,,,784800.00,USD,,,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    const buy = result.transactions.find((t) => t.type === 'BUY');
    if (!buy || buy.type !== 'BUY') throw new Error('unreachable');
    // chování beze změny — jen se o nejednoznačnosti ví
    expect(buy.quantity.toString()).toBe('7848');
    expect(result.warnings.some((w) => w.message.includes('tisíckrát menší'))).toBe(true);
  });

  it('jednoznačný zápis („1,234.56“ i „12.5“) upozornění nevyvolá', () => {
    const csv = [
      HEADER,
      'Market buy,2025-03-03 10:00:00,US0378331005,AAPL,Apple,12.5,100.00,USD,,,,1250.00,USD,,,,,,',
    ].join('\n');
    const result = parseTrading212Csv(csv);
    expect(result.warnings.some((w) => w.message.includes('tisíckrát menší'))).toBe(false);
  });
});

describe('detekce nedostaženého exportu nesmí odmítat celé soubory', () => {
  const HEADER =
    'Action,Time,ISIN,Ticker,Name,Notes,ID,No. of shares,Price / share,Currency (Price / share),Total,Currency (Total)';

  it('poznámka přes dva řádky (uvozovky s novým řádkem) je v pořádku', () => {
    const csv = [
      HEADER,
      'Market buy,2025-01-02 10:00:00,US0378331005,AAPL,Apple,pozn,ord-1,1,100.00,USD,100.00,USD',
      'Market buy,2025-01-03 10:00:00,US0378331005,AAPL,Apple,"pozn. 1\npozn. 2",ord-2,1,100.00,USD,100.00,USD',
    ].join('\n');
    expect(isTruncatedTrading212Export(csv)).toBe(false);
    const parsed = parseTrading212Csv(csv);
    expect(parsed.errors).toEqual([]);
    expect(parsed.transactions).toHaveLength(2);
  });

  it('uříznutá uvozovka na konci souboru se pozná dál', () => {
    const csv = [
      HEADER,
      'Market buy,2025-01-02 10:00:00,US0378331005,AAPL,Apple,pozn,ord-1,1,100.00,USD,100.00,USD',
      'Market buy,2025-01-03 10:00:00,US0378331005,AAPL,Apple,"pozn. 1',
    ].join('\n');
    expect(isTruncatedTrading212Export(csv)).toBe(true);
  });
});

/** Jeden řádek v rozložení 2026 za hlavičkou — zkratka pro varianty téhož případu. */
const parseRow2026 = (row: string) => parseTrading212Csv(`${HEADER_2026}\n${row}`);

describe('Trading 212: vratka kartou a pohyby kusů (L2a-03)', () => {
  const actionOf = (line: number): string => ACTIONS_2026.split('\n')[line - 1]!.split(',')[0]!;

  it('zkušební řádky mají stejný počet polí jako hlavička', () => {
    const lines = ACTIONS_2026.split('\n');
    const columns = lines[0]!.split(',').length;
    expect(lines).toHaveLength(12);
    for (const line of lines.slice(1)) {
      expect(parseCsv(`${lines[0]}\n${line}`).rows[0]).toHaveLength(columns);
    }
  });

  it('Card refund se přeskočí stejně jako Card debit a Card credit', () => {
    const result = parseTrading212Csv(ACTIONS_2026);
    expect(result.skipped.map((s) => s.message)).toEqual([
      'Card refund: platba kartou — pohyb peněz mimo daňový výpočet CP',
    ]);
    expect(result.errors.map((e) => actionOf(e.line))).not.toContain('Card refund');
  });

  it('soubor jen s vratkou kartou neskončí chybou (jinak by vypadal jako nepoznaný výpis)', () => {
    const result = parseRow2026(
      'Card refund,2026-03-01 10:00:00+00:00,,,,,id-3,,,,,,,150.00,CZK,,,,,,,,,Obchod Test,SHOPPING',
    );
    expect(result.errors).toEqual([]);
    expect(result.transactions).toEqual([]);
    expect(result.skipped).toHaveLength(1);
  });

  it('připsání, převod a jednořádkový split zůstanou chybou, ale řeknou, co s kusy', () => {
    const result = parseTrading212Csv(ACTIONS_2026);
    expect(result.errors.map((e) => actionOf(e.line))).toEqual([
      'Stock distribution',
      'Custom stock distribution',
      'Transfer in',
      'Transfer out',
      'Stock Split',
    ]);
    for (const error of result.errors) {
      expect(error.message).toContain('pohyb kusů');
      expect(error.message).toContain('univerzální šablon');
      expect(error.message).not.toContain('Neznámý typ transakce');
      // hláška začíná hodnotou z exportu, ať ji uživatel ve výpisu najde
      expect(error.message.startsWith(`${actionOf(error.line)}:`)).toBe(true);
    }
    // z pohybu kusů nesmí vzniknout obchod ani pozice
    expect(result.transactions.map((t) => t.type)).toEqual(['BUY', 'BUY', 'DIVIDEND', 'INTEREST']);
  });

  it('hláška u převodu a splitu jmenuje řádek šablony, kterým se doplní', () => {
    const result = parseTrading212Csv(ACTIONS_2026);
    const messageOf = (action: string): string =>
      result.errors.find((e) => actionOf(e.line) === action)?.message ?? '';
    expect(messageOf('Transfer in')).toContain('TRANSFER_IN');
    expect(messageOf('Transfer out')).toContain('TRANSFER_OUT');
    expect(messageOf('Stock Split')).toContain('SPLIT');
  });

  it('připsané kusy nedostanou radu s cenou a datem pořízení ani popis splitu (A04-R1-03)', () => {
    // jediná daňově citlivá věta dávky: z řádku se nepozná, o jakou událost šlo,
    // takže předepsat TRANSFER_IN s původní cenou by bylo hádání za uživatele
    const result = parseTrading212Csv(ACTIONS_2026);
    const distributions = result.errors.filter((e) =>
      actionOf(e.line).toLowerCase().includes('stock distribution'),
    );
    expect(distributions.map((e) => actionOf(e.line))).toEqual([
      'Stock distribution',
      'Custom stock distribution',
    ]);
    for (const { message } of distributions) {
      expect(message).toContain('připsal kusy bez nákupu');
      expect(message).toContain('z řádku se nepozná, o jakou událost šlo');
      expect(message).not.toContain('TRANSFER_IN');
      expect(message).not.toContain('TRANSFER_OUT');
      expect(message).not.toContain('CORPORATE_ACTION');
      expect(message).not.toContain('původního pořízení');
      expect(message).not.toMatch(/cen[uoy]|dat(um|em)|převod|split/i);
    }
  });

  it('každý pohyb kusů má vlastní text — převod ven není převod dovnitř ani split (A04-R1-03)', () => {
    const result = parseTrading212Csv(ACTIONS_2026);
    const messageOf = (action: string): string =>
      result.errors.find((e) => actionOf(e.line) === action)?.message ?? '';
    expect(messageOf('Transfer in')).toContain('původního pořízení');
    expect(messageOf('Transfer in')).not.toMatch(/TRANSFER_OUT|CORPORATE_ACTION/);
    expect(messageOf('Transfer out')).toContain('není to prodej');
    expect(messageOf('Transfer out')).not.toMatch(/TRANSFER_IN|CORPORATE_ACTION/);
    expect(messageOf('Stock Split')).toContain('CORPORATE_ACTION');
    expect(messageOf('Stock Split')).not.toMatch(/TRANSFER_(IN|OUT)/);
  });

  it('pohyb kusů se označí jako vědomě nepodporovaný řádek, neznámý typ ne (A04-R1-01)', () => {
    // podle příznaku (ne podle textu hlášky) import pozná, že výpis jen
    // s takovými chybami není „nepřečtený výpis“ a nemá se schovávat
    const lines = [
      ...ACTIONS_2026.split('\n'),
      'Lending fee,2026-04-04 10:00:00+00:00,,,,,id-30,,,,,,,1.00,CZK,,,,,,,,,,',
    ];
    const result = parseTrading212Csv(lines.join('\n'));
    expect(
      result.errors.map((e) => [lines[e.line - 1]!.split(',')[0], e.knownUnsupported === true]),
    ).toEqual([
      ['Stock distribution', true],
      ['Custom stock distribution', true],
      ['Transfer in', true],
      ['Transfer out', true],
      ['Stock Split', true],
      ['Lending fee', false],
    ]);
  });

  it('chyba, za kterou může být vada parseru, příznak vědomě nepodporovaného řádku nenese (A04-R1-01)', () => {
    const invalidRow = parseRow2026(
      'Market buy,2026-02-10 14:30:02+00:00,US0000000001,AAA,Alfa Inc,,id-60,-10,20.00,USD,0.045,,,4400.00,CZK,,,,,,,1.10,CZK,,',
    );
    const missingCells = parseRow2026(
      'Market buy,2026-02-10 14:30:02+00:00,,AAA,Alfa Inc,,id-61,10,20.00,USD,0.045,,,4400.00,CZK,,,,,,,1.10,CZK,,',
    );
    const brokenTime = parseRow2026(
      'Market buy,neni-datum,US0000000001,AAA,Alfa Inc,,id-62,10,20.00,USD,0.045,,,4400.00,CZK,,,,,,,1.10,CZK,,',
    );
    for (const result of [invalidRow, missingCells, brokenTime]) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]!.knownUnsupported).toBeUndefined();
    }
  });

  it('pár Stock split close/open se dál skládá do splitu (jednořádkové pravidlo ho nepřebije)', () => {
    const result = parseTrading212Csv(
      [
        HEADER_2026,
        'Stock split close,2026-03-09 10:00:00+00:00,US0000000001,AAA,Alfa Inc,,id-20,10,40.00,USD,,,,0.00,CZK,,,,,,,,,,',
        'Stock split open,2026-03-09 10:00:00+00:00,US0000000001,AAA,Alfa Inc,,id-21,40,10.00,USD,,,,0.00,CZK,,,,,,,,,,',
      ].join('\n'),
    );
    expect(result.errors).toEqual([]);
    expect(result.transactions.map((t) => t.type)).toEqual(['CORPORATE_ACTION']);
  });

  it('opravdu neznámá hodnota Action dál žádá o nahlášení', () => {
    const result = parseRow2026(
      'Lending fee,2026-03-01 10:00:00+00:00,,,,,id-30,,,,,,,1.00,CZK,,,,,,,,,,',
    );
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toContain('Neznámý typ transakce');
  });
});

describe('Trading 212: záporná dividenda je korekce, ne chyba validace (L2a-05)', () => {
  const START = 'Dividend adjustment,2026-04-01 09:00:00+00:00,US0000000001,AAA,Alfa Inc,,id-9';
  const TAIL = ',CZK,,,,,,,,,,';
  const VARIANTS: Record<string, string> = {
    'bez kusů a ceny': `${START},,,,,,,-12.00${TAIL}`,
    'kusy a cena kladné, srážka prázdná': `${START},10,0.85,USD,0.045,,,-180.00${TAIL}`,
    'kusy a cena kladné, srážka záporná': `${START},10,0.85,USD,0.045,,,-180.00,CZK,-1.50,USD,,,,,,,,`,
    'kusy záporné': `${START},-10,0.85,USD,0.045,,,-180.00${TAIL}`,
    'běžná dividenda se záporným Total': `Dividend (Ordinary),2026-04-01 09:00:00+00:00,US0000000001,AAA,Alfa Inc,,id-9,,,,,,,-12.00${TAIL}`,
  };

  it.each(Object.entries(VARIANTS))('%s → varování o korekci, žádná transakce', (_name, row) => {
    const result = parseRow2026(row);
    expect(result.errors).toEqual([]);
    // oprava se nezapočte (bezpečný směr) — hlavně z ní nesmí vzniknout DRUHÁ kladná dividenda
    expect(result.transactions).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]!.line).toBe(2);
    expect(result.warnings[0]!.message).toContain('vypadá jako korekce, nezaúčtováno');
    expect(result.warnings[0]!.message).toContain('CZK');
  });

  it('do hlášek se nedostane syrový výstup validace', () => {
    const result = parseTrading212Csv(ACTIONS_2026);
    const messages = [...result.errors, ...result.warnings, ...result.skipped].map((i) => i.message);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).not.toContain('"code"');
      expect(message).not.toContain('"path"');
    }
    // u opravy nedává smysl ani věta o odhadu brutta z čisté částky
    expect(messages.some((m) => m.includes('brutto odhadnuto'))).toBe(false);
    expect(messages.filter((m) => m.includes('vypadá jako korekce'))).toHaveLength(1);
  });

  it('kladný doplatek dividendy se zaúčtuje jako dřív', () => {
    const result = parseRow2026(`${START},,,,,,,12.00${TAIL}`);
    expect(result.errors).toEqual([]);
    expect(result.transactions.map((t) => t.type)).toEqual(['DIVIDEND']);
    expect(result.warnings.some((w) => w.message.includes('vypadá jako korekce'))).toBe(false);
  });

  it('selhání validace jinde na řádku se vypíše větou, ne jako JSON', () => {
    // záporná srážka u kladné dividendy: na znaménko Total se nechytí a spadne až na schématu
    const result = parseRow2026(
      'Dividend (Ordinary),2026-04-01 09:00:00+00:00,US0000000001,AAA,Alfa Inc,,id-9,10,0.85,USD,0.045,,,180.00,CZK,-1.50,USD,,,,,,,,',
    );
    expect(result.transactions).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toContain('Řádek se nepodařilo zpracovat');
    expect(result.errors[0]!.message).not.toContain('"code"');
    expect(result.errors[0]!.message).not.toContain('[');
  });

  // A04-R1-02: řádek má 25 sloupců — věta bez sloupce a hodnoty neřekne, co opravit
  const BUY = (shares: string, price: string, feeCurrency = 'CZK'): string =>
    `Market buy,2026-02-10 14:30:02+00:00,US0000000001,AAA,Alfa Inc,,id-60,${shares},${price},USD,0.045,,,4400.00,CZK,,,,,,,1.10,${feeCurrency},,`;
  const DIVIDEND = (price: string, withholding: string): string =>
    `Dividend (Ordinary),2026-04-01 09:00:00+00:00,US0000000001,AAA,Alfa Inc,,id-67,10,${price},USD,0.045,,,180.00,CZK,${withholding},USD,,,,,,,,`;
  const INVALID_ROWS: Array<[string, string, string]> = [
    [
      'nákup se zápornými kusy',
      BUY('-10', '20.00'),
      'Řádek se nepodařilo zpracovat: sloupec „No. of shares“ („-10“): Hodnota musí být kladná',
    ],
    [
      'nákup s nulovými kusy',
      BUY('0', '20.00'),
      'Řádek se nepodařilo zpracovat: sloupec „No. of shares“ („0“): Hodnota musí být kladná',
    ],
    [
      'nákup se zápornou cenou',
      BUY('10', '-20.00'),
      'Řádek se nepodařilo zpracovat: sloupec „Price / share“ („-20.00“): Hodnota nesmí být záporná',
    ],
    [
      'nákup s měnou poplatku, která není ISO kód',
      BUY('10', '20.00', 'Kc'),
      'Řádek se nepodařilo zpracovat: sloupec „Currency (Currency conversion fee)“ („Kc“): Měna musí být třípísmenný ISO kód',
    ],
    [
      'dividenda se zápornou srážkou',
      DIVIDEND('0.85', '-1.50'),
      'Řádek se nepodařilo zpracovat: sloupec „Withholding tax“ („-1.50“): Hodnota nesmí být záporná',
    ],
    [
      // brutto se skládá z víc sloupců — jmenujeme všechny vyplněné, vadný je mezi nimi
      'dividenda se zápornou částkou na kus',
      DIVIDEND('-0.85', '1.50'),
      'Řádek se nepodařilo zpracovat: sloupce „No. of shares“ („10“), „Price / share“ („-0.85“), „Total“ („180.00“): Hodnota nesmí být záporná',
    ],
    [
      'úrok se zápornou srážkou',
      'Interest on cash,2026-08-01 01:12:23+00:00,,,,,id-70,,,,,,,0.32,CZK,-0.05,CZK,,,,,,,,',
      'Řádek se nepodařilo zpracovat: sloupec „Withholding tax“ („-0.05“): Hodnota nesmí být záporná',
    ],
  ];

  it.each(INVALID_ROWS)('%s: hláška jmenuje sloupec exportu a hodnotu (A04-R1-02)', (_name, row, message) => {
    const result = parseRow2026(row);
    expect(result.transactions).toEqual([]);
    expect(result.errors.map((e) => e.message)).toEqual([message]);
  });

  it('dvě vady na jednom řádku se vypíšou obě, každá se svým sloupcem (A04-R1-02)', () => {
    const result = parseRow2026(BUY('-10', '-20.00'));
    expect(result.errors.map((e) => e.message)).toEqual([
      'Řádek se nepodařilo zpracovat: sloupec „No. of shares“ („-10“): Hodnota musí být kladná; ' +
        'sloupec „Price / share“ („-20.00“): Hodnota nesmí být záporná',
    ]);
  });
});

/**
 * L14-01, R-07b: do § 8 jde dividenda BRUTTO, před zahraniční srážkou. Sloupec
 * „Price / share“ ale u dividendy nese ČISTOU částku na kus (vyhlášená
 * dividenda po srážce) — brutto je tedy kusy × cena + „Withholding tax“.
 * Dokud parser bral cenu jako brutto, vycházel příjem nižší o srážku a poměr
 * srážka / brutto 15/85 = 17,65 % místo 15 %.
 *
 * Tituly, kusy i časy jsou smyšlené; tvar čísel (čistá cena = vyhlášená
 * dividenda × (1 − sazba), srážka zaokrouhlená na centy) odpovídá exportu.
 */
describe('Trading 212: brutto dividendy = kusy × čistá částka na kus + srážka (R-07b, L14-01)', () => {
  const DIVIDEND_ROW = (
    isin: string,
    shares: string,
    price: string,
    withholding: string,
    currency = 'USD',
    withholdingCurrency = currency,
  ): string =>
    `Dividend (Dividend),2026-05-14 09:00:00+00:00,${isin},AAA,Alfa Inc,,id-d1,${shares},${price},${currency},0.045,,,600.00,CZK,${withholding},${withholdingCurrency},,,,,,,,`;
  const dividendOf = (row: string) => {
    const result = parseRow2026(row);
    expect(result.errors).toEqual([]);
    const dividend = result.transactions[0];
    if (!dividend || dividend.type !== 'DIVIDEND') throw new Error('unreachable');
    return { dividend, warnings: result.warnings.map((w) => w.message) };
  };

  it('srážka 15 %: brutto je vyhlášená dividenda × kusy a srážka z něj dělá přesně 15 %', () => {
    // vyhlášeno 0,83 na kus, po 15% srážce 0,7055; 40 kusů → srážka 4,98
    const { dividend, warnings } = dividendOf(DIVIDEND_ROW('US0000000001', '40', '0.7055', '4.98'));
    expect(dividend.gross.toString()).toBe('33.2'); // 40 × 0,83
    expect(dividend.withholdingTax.toString()).toBe('4.98');
    expect(dividend.withholdingTax.div(dividend.gross).toString()).toBe('0.15');
    expect(dividend.currency).toBe('USD');
    expect(warnings).toEqual([]);
  });

  it('německá srážka 26,375 %: brutto je vyhlášená dividenda × kusy', () => {
    // vyhlášeno 4,00 na kus, po srážce 2,945; 10 kusů → srážka 10,55
    const { dividend } = dividendOf(DIVIDEND_ROW('DE0000000001', '10', '2.945', '10.55', 'EUR'));
    expect(dividend.gross.toString()).toBe('40');
    expect(dividend.withholdingTax.div(dividend.gross).toString()).toBe('0.26375');
    expect(dividend.currency).toBe('EUR');
  });

  it.each([
    ['prázdná', ''],
    ['nulová', '0.00'],
  ])('srážka %s: brutto = kusy × cena', (_label, withholding) => {
    const { dividend } = dividendOf(DIVIDEND_ROW('US0000000001', '40', '0.7055', withholding));
    expect(dividend.gross.toString()).toBe('28.22');
    expect(dividend.withholdingTax.toString()).toBe('0');
  });

  it('srážka bez uvedené měny se bere jako srážka v měně instrumentu', () => {
    const { dividend } = dividendOf(DIVIDEND_ROW('US0000000001', '40', '0.7055', '4.98', 'USD', ''));
    expect(dividend.gross.toString()).toBe('33.2');
    expect(dividend.withholdingTax.toString()).toBe('4.98');
  });

  it('srážka v jiné měně se k brutto nepřičítá (nuluje se a hlásí jako dřív)', () => {
    const { dividend, warnings } = dividendOf(
      DIVIDEND_ROW('US0000000001', '40', '0.7055', '110.00', 'USD', 'CZK'),
    );
    expect(dividend.gross.toString()).toBe('28.22');
    expect(dividend.withholdingTax.toString()).toBe('0');
    expect(dividend.grossFromNet).toBeUndefined();
    expect(warnings.some((m) => m.includes('srážková daň v jiné měně'))).toBe(true);
  });

  it('starý formát bez kusů a ceny se nemění: brutto odhadnuté z čisté částky, bez příznaku', () => {
    const { dividend, warnings } = dividendOf(
      'Dividend (Dividend),2026-05-14 09:00:00+00:00,US0000000001,AAA,Alfa Inc,,id-d1,,,,,,,600.00,CZK,90.00,CZK,,,,,,,,',
    );
    expect(dividend.gross.toString()).toBe('600');
    expect(dividend.currency).toBe('CZK');
    expect(dividend.withholdingTax.toString()).toBe('90');
    expect(dividend.grossFromNet).toBeUndefined();
    expect(warnings.some((m) => m.includes('brutto odhadnuto'))).toBe(true);
  });

  it('dividenda spočtená z čisté ceny nese příznak grossFromNet — i bez srážky', () => {
    expect(dividendOf(DIVIDEND_ROW('US0000000001', '40', '0.7055', '4.98')).dividend.grossFromNet).toBe(true);
    expect(dividendOf(DIVIDEND_ROW('US0000000001', '40', '0.7055', '')).dividend.grossFromNet).toBe(true);
    for (const fixture of [FIXTURE, FIXTURE_2026]) {
      const dividend = parseTrading212Csv(fixture).transactions.find((t) => t.type === 'DIVIDEND');
      if (!dividend || dividend.type !== 'DIVIDEND') throw new Error('unreachable');
      expect(dividend.grossFromNet).toBe(true);
    }
  });

  it('příznak grossFromNet nevstupuje do dedupe klíče', () => {
    const { dividend } = dividendOf(DIVIDEND_ROW('US0000000001', '40', '0.7055', '4.98'));
    const { grossFromNet, ...withoutFlag } = dividend;
    expect(grossFromNet).toBe(true);
    expect(dedupeKey(TRADING212_BROKER, withoutFlag, 1)).toBe(dedupeKey(TRADING212_BROKER, dividend, 1));
  });

  it('záporná cena na kus se srážkou nezmizí: řádek dál spadne na validaci', () => {
    // −0,10 × 10 + 1,50 by dalo kladné brutto 0,50 — srážka se smí přičíst jen k platné čisté částce
    const result = parseRow2026(DIVIDEND_ROW('US0000000001', '10', '-0.10', '1.50'));
    expect(result.transactions).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toContain('„Price / share“ („-0.10“)');
  });
});

/**
 * Dividenda vyplacená v akciích (R-07l). Tvar řádku je ze skutečného exportu
 * (prosinec 2026): kusy, cena `0E-10` a `Total` `0.00`, hodnota nikde. Titul,
 * kusy, časy a id jsou smyšlené.
 */
describe('Trading 212: dividenda vyplacená v akciích', () => {
  const scrip = (
    cells: { action?: string; shares?: string; price?: string; total?: string; tax?: string } = {},
  ) => {
    const { action = 'Scrip stock dividends', shares = '0.2500000000' } = cells;
    const { price = '0E-10', total = '0.00', tax = '' } = cells;
    return parseRow2026(
      `${action},2026-06-07 11:20:30+00:00,US0000000001,AAA,Alfa Inc,,EOF9000000010,${shares},${price},EUR,,,,${total},CZK,${tax},${tax && 'EUR'},,,,,,,,`,
    );
  };

  it('nezaúčtuje se za nulu a hláška řekne, jak ji doplnit', () => {
    const result = scrip();
    // BUY za nulu by dorovnal kusy, ale zamlčel příjem podle § 8
    expect(result.transactions).toEqual([]);
    expect(result.errors).toHaveLength(1);
    const [error] = result.errors;
    // u napojeného účtu uživatel soubor nemá — titul, den a kusy musí být v textu
    expect(error!.message.startsWith('Scrip stock dividends: AAA (US0000000001), 2026-06-07, 0.25 ks.')).toBe(true);
    expect(error!.message).toContain('univerzální šablonu');
    expect(error!.message).toContain('DIVIDEND (kusy × cena akcie ten den)');
    expect(error!.message).toContain('BUY týchž kusů');
    expect(error!.message).toContain('withholding_tax');
    // historie importů ukládá 500 znaků; rezerva na delší ticker a zlomek kusu
    expect(error!.message.length).toBeLessThan(480);
    // typ známe, takže se výpis neschovává jako nepřečtený
    expect(error!.knownUnsupported).toBe(true);
    expect(error!.unknownRow).toBeUndefined();
  });

  it('řádek s hodnotou, srážkou nebo bez kusů ještě neznáme — výpis si necháme', () => {
    const unfamiliar = [{ price: '12.50' }, { total: '75.00' }, { tax: '1.35' }, { shares: '' }];
    for (const cells of unfamiliar) {
      const result = scrip(cells);
      expect(result.transactions).toEqual([]);
      expect(result.errors.map((e) => [e.unknownRow, e.knownUnsupported])).toEqual([[true, undefined]]);
    }
  });

  it('jiný typ začínající na Scrip není dividenda', () => {
    const result = scrip({ action: 'Scrip issue' });
    expect(result.errors.map((e) => e.unknownRow)).toEqual([true]);
    expect(result.errors[0]!.message).toContain('Neznámý typ transakce');
  });
});

/**
 * Převzetí placené akciemi kupujícího exportuje T212 jako `Market sell`
 * s cenou `0E-10` a `Total` `0.00`; nové kusy přijdou řádkem `Stock
 * distribution`. Tvar popisují dva na sobě nezávislé nástroje nad skutečnými
 * exporty (cgt-calc PR #1221 z 5. 10. 2026, broker-to-edavki issue #28
 * z 9. 10. 2026). Jako SELL za nulu by se celá nabývací cena odečetla jako
 * ztráta, která nevznikla — a bez jediného varování.
 */
describe('Trading 212: kusy odepsané za nulu nejsou prodej', () => {
  const takeover = [
    HEADER_2026,
    'Market buy,2025-02-10 14:30:02,US0000000001,AAA,Alfa Inc,,EOF9000000001,30.0000000000,2.00,USD,0.92,,,55.30,EUR,,,,,,,0.08,EUR,,',
    'Market sell,2026-05-12 07:00:00,US0000000001,AAA,Alfa Inc,,EOF9000000002,30.0000000000,0E-10,USD,Not available,-55.30,EUR,0.00,EUR,,,,,,,,,,',
    'Stock distribution,2026-05-12 07:00:01,US0000000002,BBB,Beta Inc,,EOF9000000003,12.0000000000,0E-10,USD,Not available,,,0.00,EUR,,,,,,,,,,',
  ].join('\n');

  it('řádek s nulovou cenou i nulovým Total se nezaúčtuje jako SELL', () => {
    const result = parseTrading212Csv(takeover);
    expect(result.transactions.map((tx) => tx.type)).toEqual(['BUY']);
  });

  it('uživatel dostane chybu s radou, kudy pohyb doplnit — a není to „nepřečtený výpis“', () => {
    const result = parseTrading212Csv(takeover);
    const error = result.errors.find((issue) => issue.line === 3);
    expect(error?.message).toContain('to není prodej');
    expect(error?.message).toContain('univerzální šablonu');
    expect(error?.knownUnsupported).toBe(true);
  });

  it('prázdný Total se bere stejně jako nulový', () => {
    const result = parseRow2026(
      'Market sell,2026-05-12 07:00:00,US0000000001,AAA,Alfa Inc,,EOF9000000005,30.0000000000,0,USD,Not available,,,,,,,,,,,,,,',
    );
    expect(result.transactions).toEqual([]);
    expect(result.errors[0]?.knownUnsupported).toBe(true);
  });

  it('prodej zlomku kusu s nulovým Total, ale skutečnou cenou, zůstává prodejem', () => {
    const result = parseRow2026(
      'Market sell,2026-05-12 07:00:00,US0000000001,AAA,Alfa Inc,,EOF9000000004,0.0001000000,2.00,USD,0.92,0.00,EUR,0.00,EUR,,,,,,,,,,',
    );
    expect(result.transactions.map((tx) => tx.type)).toEqual(['SELL']);
    expect(result.errors).toEqual([]);
  });

  it('nulová cena se skutečnou částkou (titul pod cent) zůstává prodejem', () => {
    const result = parseRow2026(
      'Market sell,2026-05-12 07:00:00,US0000000001,AAA,Alfa Inc,,EOF9000000006,5000.0000000000,0.00,USD,0.92,-12.00,EUR,3.10,EUR,,,,,,,,,,',
    );
    expect(result.transactions.map((tx) => tx.type)).toEqual(['SELL']);
  });
});

/**
 * Exporty zhruba do začátku roku 2024 nesly měnu účtu v NÁZVU sloupce
 * (community.trading212.com/t/csv-headers-with-different-currency/60788,
 * zkušební data cgt-calc z roku 2020). Sniffer je pozná, takže se musí přečíst
 * celé: dřív se načetly jen obchody a dividendy, vklady a úroky končily na
 * „chybí částka/měna“ a poplatek za konverzi se zahodil beze slova.
 */
describe('Trading 212: starý tvar exportu se sloupci „Total (EUR)“', () => {
  const OLD_HEADER =
    'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result (EUR),Total (EUR),Withholding tax,Currency (Withholding tax),Charge amount (EUR),Notes,ID,Currency conversion fee (EUR)';
  const old = [
    OLD_HEADER,
    'Deposit,2022-03-01 08:00:00,,,,,,,,,500.00,,,,Transaction ID: x,D-1,',
    'Market buy,2022-03-02 14:30:05,US0000000001,AAA,Alfa Inc,4.0000000000,20.00,USD,1.10000,,72.84,,,,,EOF8000000001,0.11',
    'Interest on cash,2022-03-03 02:10:00,,,,,,,,,0.21,,,,Interest on cash,I-1,',
    'Withdrawal,2022-03-04 09:00:00,,,,,,,,,-100.00,,,,Transaction ID: y,W-1,',
  ].join('\n');

  it('vklad, výběr i úrok se načtou s měnou z názvu sloupce', () => {
    const result = parseTrading212Csv(old);
    expect(result.errors).toEqual([]);
    const cash = result.transactions.flatMap((tx) =>
      tx.type === 'DEPOSIT' || tx.type === 'WITHDRAWAL' || tx.type === 'INTEREST'
        ? [`${tx.type} ${tx.amount.toString()} ${tx.currency}`]
        : [],
    );
    expect(cash).toEqual(['DEPOSIT 500 EUR', 'INTEREST 0.21 EUR', 'WITHDRAWAL 100 EUR']);
  });

  it('poplatek za konverzi se započte do výdajů nákupu', () => {
    const buy = parseTrading212Csv(old).transactions.find((tx) => tx.type === 'BUY');
    if (!buy || buy.type !== 'BUY') throw new Error('unreachable');
    expect(buy.fee?.amount.toString()).toBe('0.11');
    expect(buy.fee?.currency).toBe('EUR');
  });

  it('dnešní tvar má přednost — „Time (UTC)“ se za částku v měně UTC nezamění', () => {
    const result = parseTrading212Csv(FIXTURE_2026);
    expect(result.errors).toEqual([]);
  });
});
