import { describe, expect, it } from 'vitest';
import { buildLedger, inferSettlementDate, isExchangeHoliday, resolveOptions, WarningCollector } from '../src';
import { buy, CFG_2025, corpAction, hasWarning, run, sell } from './helpers';
import { TransactionSchema } from '@danero/shared';

describe('R-04 korporátní akce', () => {
  it('R-04a: split transformuje lot (množství × poměr, cena / poměr) bez resetu data nabytí', () => {
    const txs = [
      buy({ quantity: '10', pricePerShare: '3000', tradeDate: '2022-05-10', settlementDate: '2022-05-10' }),
      corpAction({ subtype: 'SPLIT', date: '2024-06-01', ratio: { from: '1', to: '2' } }),
    ];
    const ledger = buildLedger(txs, resolveOptions(), new WarningCollector());
    const lot = ledger.lots[0]!;
    expect(lot.remaining.toString()).toBe('20');
    expect(lot.costPerShare.toString()).toBe('1500');
    expect(lot.acquisitionDate).toBe('2022-05-10');

    // prodej po 3 letech od PŮVODNÍHO nabytí je osvobozený
    const result = run([
      ...txs,
      sell({ quantity: '20', pricePerShare: '6000', tradeDate: '2025-07-01', settlementDate: '2025-07-01' }),
    ]);
    expect(result.securities.base10Czk.toString()).toBe('0');
    expect(result.securities.timeTestExemptProceedsCzk.toString()).toBe('120000');
  });

  it('R-04a + R-04e: reverse split s novým ISIN přesune přepočtený lot pod nový ISIN a test běží dál', () => {
    const txs = [
      buy({ isin: 'CZ0000000001', quantity: '600', pricePerShare: '20', tradeDate: '2022-05-10', settlementDate: '2022-05-10' }),
      buy({ isin: 'CZ0000000001', quantity: '200', pricePerShare: '30', tradeDate: '2023-01-10', settlementDate: '2023-01-10' }),
      corpAction({
        subtype: 'SPLIT',
        isin: 'CZ0000000001',
        newIsin: 'CZ0000000099',
        date: '2024-06-01',
        ratio: { from: '20', to: '1' },
      }),
    ];
    const warnings = new WarningCollector();
    const ledger = buildLedger(txs, resolveOptions(), warnings);
    const lot = ledger.lots[0]!;
    expect(lot.isin).toBe('CZ0000000099');
    expect(lot.remaining.toString()).toBe('30');
    expect(lot.costPerShare.toString()).toBe('400');
    expect(lot.acquisitionDate).toBe('2022-05-10');
    // přesun nesmí přeskočit další loty téhož titulu (iteruje se přes kopii zásoby)
    expect(ledger.lots.map((l) => `${l.isin}:${l.remaining.toString()}`)).toEqual([
      'CZ0000000099:30',
      'CZ0000000099:10',
    ]);

    // prodej pod novým ISIN po 3 letech od původního nabytí je osvobozený a nic nechybí
    const result = run([
      ...txs,
      sell({ isin: 'CZ0000000099', quantity: '30', pricePerShare: '500', tradeDate: '2025-07-01', settlementDate: '2025-07-01' }),
    ]);
    expect(hasWarning(result, 'NEGATIVE_POSITION')).toBe(false);
    expect(result.securities.base10Czk.toString()).toBe('0');
    expect(result.securities.timeTestExemptProceedsCzk.toString()).toBe('15000');
  });

  it('R-04e: změna ISIN nepřerušuje test — prodej pod novým ISIN najde původní loty', () => {
    const result = run([
      buy({ isin: 'CZ0000000001', quantity: '100', pricePerShare: '1000', tradeDate: '2022-01-10', settlementDate: '2022-01-10' }),
      corpAction({ subtype: 'ISIN_CHANGE', isin: 'CZ0000000001', newIsin: 'CZ0000000099', date: '2024-03-01' }),
      sell({ isin: 'CZ0000000099', quantity: '100', pricePerShare: '1200', tradeDate: '2025-06-01', settlementDate: '2025-06-01' }),
    ]);
    expect(result.securities.base10Czk.toString()).toBe('0'); // osvobozeno od 2025-01-11
    expect(result.securities.timeTestExemptProceedsCzk.toString()).toBe('120000');
  });

  it('R-11: změna ISIN může být i změna třídy fondu → lot je výkladový a engine varuje', () => {
    const result = run([
      buy({ isin: 'IE00B4L5Y983', quantity: '10', pricePerShare: '1000', tradeDate: '2021-03-01', settlementDate: '2021-03-01' }),
      corpAction({ subtype: 'ISIN_CHANGE', isin: 'IE00B4L5Y983', newIsin: 'IE00B4L5YC18', date: '2024-03-01' }),
    ]);
    // R-04e: časový test běží dál od původního nákupu, lot se ale označí k posouzení
    expect(result.ledger.lots[0]!.acquisitionDate).toBe('2021-03-01');
    expect(result.ledger.lots[0]!.isin).toBe('IE00B4L5YC18');
    expect(result.ledger.lots[0]!.interpretive).toBe(true);
    expect(hasWarning(result, 'ISIN_CHANGE_INTERPRETIVE')).toBe(true);
  });

  it('R-04b: fúze bez explicitního příznaku test zachová a přidá výkladové varování', () => {
    const result = run([
      buy({ isin: 'CZ0000000001', quantity: '100', pricePerShare: '1000', tradeDate: '2022-01-10', settlementDate: '2022-01-10' }),
      corpAction({ subtype: 'MERGER', isin: 'CZ0000000001', newIsin: 'CZ0000000088', date: '2024-06-01' }),
      sell({ isin: 'CZ0000000088', quantity: '100', pricePerShare: '1200', tradeDate: '2025-07-01', settlementDate: '2025-07-01' }),
    ]);
    expect(result.securities.base10Czk.toString()).toBe('0');
    expect(hasWarning(result, 'MERGER_INTERPRETIVE')).toBe(true);
  });

  it('R-04c: výměna se změnou jmenovité hodnoty (preservesAcquisitionDate=false) test přeruší', () => {
    const result = run([
      buy({ isin: 'CZ0000000001', quantity: '100', pricePerShare: '1000', tradeDate: '2022-01-10', settlementDate: '2022-01-10' }),
      corpAction({
        subtype: 'MERGER',
        isin: 'CZ0000000001',
        newIsin: 'CZ0000000088',
        date: '2024-06-01',
        preservesAcquisitionDate: false,
      }),
      sell({ isin: 'CZ0000000088', quantity: '100', pricePerShare: '1200', tradeDate: '2025-07-01', settlementDate: '2025-07-01' }),
    ]);
    expect(result.securities.base10Czk.toString()).toBe('20000'); // nabytí resetováno na 2024-06-01
    expect(hasWarning(result, 'MERGER_INTERPRETIVE')).toBe(false);
  });

  it('R-04f: spin-off — novým kusům běží nová lhůta, cost basis dle přepínače', () => {
    const txs = [
      buy({ isin: 'CZ0000000001', quantity: '100', pricePerShare: '1000', tradeDate: '2020-02-01', settlementDate: '2020-02-01' }),
      corpAction({
        subtype: 'SPINOFF',
        isin: 'CZ0000000001',
        newIsin: 'CZ0000000077',
        date: '2025-01-15',
        ratio: { from: '2', to: '1' },
        costFraction: '0.1',
      }),
      sell({ isin: 'CZ0000000077', quantity: '50', pricePerShare: '2500', tradeDate: '2025-06-01', settlementDate: '2025-06-01' }),
    ];

    // default 'zero': nabývací cena spin-offu 0 → zdanitelných celých 125 000
    const zero = run(txs);
    expect(zero.securities.base10Czk.toString()).toBe('125000');
    expect(hasWarning(zero, 'SPINOFF_COST_BASIS')).toBe(true);

    // 'proportional' s costFraction 0.1: dítě 50 ks à 200 Kč, rodiči cena klesne na 900
    const proportional = run(txs, { options: { spinoffCostBasisAllocation: 'proportional' } });
    expect(proportional.securities.base10Czk.toString()).toBe('115000');
    const parentLot = proportional.ledger.lots.find((l) => l.isin === 'CZ0000000001')!;
    expect(parentLot.costPerShare.toString()).toBe('900');
  });

  it('R-04i: převod mezi brokery s doloženým nabytím test nepřerušuje; bez něj cost 0 + ERROR', () => {
    const withAcquisition = run([
      TransactionSchema.parse({
        type: 'TRANSFER_IN',
        id: 'tr-1',
        isin: 'CZ0000000001',
        quantity: '100',
        date: '2025-01-10',
        acquisition: { date: '2021-05-05', costPerShare: '500', currency: 'CZK' },
      }),
      sell({ quantity: '100', pricePerShare: '1200', tradeDate: '2025-06-01', settlementDate: '2025-06-01' }),
    ]);
    expect(withAcquisition.securities.base10Czk.toString()).toBe('0'); // osvobozeno od 2024-05-06

    const withoutAcquisition = run([
      TransactionSchema.parse({
        type: 'TRANSFER_IN',
        id: 'tr-2',
        isin: 'CZ0000000001',
        quantity: '100',
        date: '2025-01-10',
      }),
      sell({ quantity: '100', pricePerShare: '1200', tradeDate: '2025-06-01', settlementDate: '2025-06-01' }),
    ]);
    expect(withoutAcquisition.securities.base10Czk.toString()).toBe('120000');
    expect(hasWarning(withoutAcquisition, 'TRANSFER_WITHOUT_ACQUISITION')).toBe(true);
  });

  it('R-04i: převod s datem nabytí, ale bez ceny → tichá cena 0 dostane vlastní WARNING', () => {
    const partial = run([
      TransactionSchema.parse({
        type: 'TRANSFER_IN',
        id: 'tr-3',
        isin: 'CZ0000000001',
        quantity: '100',
        date: '2025-01-10',
        acquisition: { date: '2024-05-05' }, // jen datum — cena chybí
      }),
      sell({ quantity: '100', pricePerShare: '1200', tradeDate: '2025-06-01', settlementDate: '2025-06-01' }),
    ]);
    // výpočet beze změny: výdaj 0, časový test od data nabytí (nesplněn → zdanitelné)
    expect(partial.securities.base10Czk.toString()).toBe('120000');
    expect(hasWarning(partial, 'TRANSFER_WITHOUT_COST')).toBe(true);
    expect(hasWarning(partial, 'TRANSFER_WITHOUT_ACQUISITION')).toBe(false);

    // úplné nabytí (s cenou) varování nedostane
    const complete = run([
      TransactionSchema.parse({
        type: 'TRANSFER_IN',
        id: 'tr-4',
        isin: 'CZ0000000001',
        quantity: '100',
        date: '2025-01-10',
        acquisition: { date: '2021-05-05', costPerShare: '500', currency: 'CZK' },
      }),
      sell({ quantity: '100', pricePerShare: '1200', tradeDate: '2025-06-01', settlementDate: '2025-06-01' }),
    ]);
    expect(hasWarning(complete, 'TRANSFER_WITHOUT_COST')).toBe(false);
  });

  it('R-04i: nabývací cena bez měny se ocení v CZK — ale nahlas (nález A1-01)', () => {
    // Univerzální šablona pustí `acquisition_currency` prázdné. Cena „50“
    // myšlená v USD se pak počítá jako 50 Kč: výdaj klesne ~20× a daň o tolik
    // vyroste. Výpočet neměníme (měnu neumíme uhodnout), ale nesmí to být tiché.
    const transfer = (acquisition: Record<string, unknown>) =>
      TransactionSchema.parse({
        type: 'TRANSFER_IN',
        id: 'tr-5',
        isin: 'US0000000001',
        quantity: '100',
        date: '2024-03-01',
        acquisition,
      });
    const prodej = sell({
      isin: 'US0000000001',
      quantity: '100',
      pricePerShare: '80',
      currency: 'USD',
      tradeDate: '2025-06-10',
      settlementDate: '2025-06-10',
    });

    const bezMeny = run([transfer({ date: '2023-02-01', costPerShare: '50' }), prodej]);
    expect(hasWarning(bezMeny, 'TRANSFER_COST_WITHOUT_CURRENCY')).toBe(true);

    // s měnou: výdaj 100 × 50 USD × kurz 2023 (22) = 110 000; tržba 100 × 80 × 20 = 160 000
    const sMenou = run([
      transfer({ date: '2023-02-01', costPerShare: '50', currency: 'USD' }),
      prodej,
    ]);
    expect(sMenou.securities.base10Czk.toString()).toBe('50000');
    expect(hasWarning(sMenou, 'TRANSFER_COST_WITHOUT_CURRENCY')).toBe(false);

    // bez měny se výdaj scvrkne na 5 000 Kč → základ o 105 000 Kč vyšší
    expect(bezMeny.securities.base10Czk.toString()).toBe('155000');
  });

  it('stažení titulu z burzy (DELISTING): pozice se nemění a varování říká, co Danero dělá (L14-04)', () => {
    // Pravidlo pro zánik titulu bez náhrady v docs/02 zatím není. Varování
    // proto nesmí posílat k „ručnímu posouzení“, na které aplikace nemá
    // nástroj, ani vynášet právní závěr o odpisu — popíše jen chování.
    const holding = buy({ isin: 'US0000000002', quantity: '100', pricePerShare: '50', currency: 'USD' });
    // Jiný titul musí být NAD limitem osvobození 100 000 Kč (příjem 300 000),
    // jinak je základ § 10 v obou bězích nula a shoda nic nehlídá (A26-R1-02).
    const otherBuy = buy({ quantity: '200', pricePerShare: '1000' });
    const otherSell = sell({ quantity: '200', pricePerShare: '1500' });
    const without = run([holding, otherBuy, otherSell]);
    const result = run([
      holding,
      corpAction({ subtype: 'DELISTING', isin: 'US0000000002', date: '2025-02-03' }),
      otherBuy,
      otherSell,
    ]);

    // chování enginu: pozice dál držená, do daně nic
    const position = result.positions.find((p) => p.isin === 'US0000000002');
    expect(position?.totalRemaining.toString()).toBe('100');
    expect(without.securities.base10Czk.toString()).toBe('100000');
    expect(result.securities.base10Czk.toString()).toBe('100000');
    expect(result.securities.taxableIncomeCzk.toString()).toBe('300000');
    expect(result.securities.expensesCzk.toString()).toBe('200000');

    const warning = result.warnings.find((w) => w.code === 'DELISTING_MANUAL');
    expect(warning?.level).toBe('WARNING');
    expect(warning?.message).not.toContain('ruční posouzení');
    expect(warning?.message).not.toContain('engine');
    expect(warning?.message).toContain('US0000000002');
    // datum nese nezlomitelné mezery — pro čitelnost testu je normalizujeme
    expect(warning?.message.replace(/\s/g, ' ')).toContain('k 3. 2. 2025');
    expect(warning?.message).toContain('zůstává v přehledu jako držený');
    expect(warning?.message).toContain('do daně se z této události nic nezapočítá');
    // žádný právní závěr o odpisu ani o ztrátě
    expect(warning?.message).not.toMatch(/odpis|ztrát/i);
  });

  describe('stažení z burzy bez držené pozice: varování netvrdí, že titul zůstává držený (A26-R1-01)', () => {
    // Varování se vydává u každé události DELISTING. Větu o stavu pozice smí
    // nést jen tehdy, když titul na konci historie opravdu držíme — jinak by
    // stála vedle výpočtu, který říká opak (prodej za 0, pozdější prodej).
    const ISIN = 'US0000000002';
    const delisting = corpAction({ subtype: 'DELISTING', isin: ISIN, date: '2025-02-03' });
    const delistingWarnings = (result: ReturnType<typeof run>) =>
      result.warnings.filter((w) => w.code === 'DELISTING_MANUAL');
    const held = (result: ReturnType<typeof run>) =>
      result.positions.find((p) => p.isin === ISIN && p.totalRemaining.gt(0));
    const expectEventOnly = (result: ReturnType<typeof run>) => {
      expect(held(result)).toBeUndefined();
      const warnings = delistingWarnings(result);
      expect(warnings).toHaveLength(1);
      const [warning] = warnings;
      expect(warning!.level).toBe('WARNING');
      expect(warning!.message).toContain(ISIN);
      expect(warning!.message).toContain('stažení z burzy');
      expect(warning!.message).not.toMatch(/držen|zůstává/);
      expect(warning!.message).toContain('do daně nic nezapočítá');
      expect(warning!.message).not.toMatch(/odpis|ztrát|ruční posouzení|engine/i);
    };

    it('nákup → DELISTING → prodej za 0: ztráta je v základu, text o držení mlčí', () => {
      const other = [
        buy({ quantity: '200', pricePerShare: '1000', date: '2025-01-10' }),
        sell({ quantity: '200', pricePerShare: '1500', date: '2025-06-10' }),
      ];
      const closed = [
        buy({ isin: ISIN, quantity: '100', pricePerShare: '50', currency: 'USD', date: '2024-03-01' }),
        sell({ isin: ISIN, quantity: '100', pricePerShare: '0', currency: 'USD', date: '2025-03-03' }),
      ];
      const result = run([closed[0]!, delisting, closed[1]!, ...other]);
      const withoutEvent = run([...closed, ...other]);
      expectEventOnly(result);
      // daňové číslo určuje prodej, ne událost — s DELISTING i bez něj stejné
      expect(run(other).securities.base10Czk.toString()).toBe('100000');
      expect(withoutEvent.securities.base10Czk.toString()).toBe('0');
      expect(result.securities.base10Czk.toString()).toBe('0');
    });

    it('DELISTING a pozdější skutečný prodej se ziskem', () => {
      const result = run([
        buy({ isin: ISIN, quantity: '100', pricePerShare: '50', currency: 'USD', date: '2025-01-10' }),
        delisting,
        sell({ isin: ISIN, quantity: '100', pricePerShare: '80', currency: 'USD', date: '2025-05-05' }),
      ]);
      expectEventOnly(result);
      expect(result.securities.base10Czk.toString()).toBe('45000');
    });

    it('titul, který se nikdy nekoupil, nebo byl prodán před událostí', () => {
      expectEventOnly(run([delisting]));
      expectEventOnly(
        run([
          buy({ isin: ISIN, quantity: '100', pricePerShare: '50', currency: 'USD', date: '2025-01-10' }),
          sell({ isin: ISIN, quantity: '100', pricePerShare: '60', currency: 'USD', date: '2025-01-20' }),
          delisting,
        ]),
      );
    });

    it('DELISTING i prodej v minulém roce: ve výpočtu dalšího roku text o držení mlčí', () => {
      expectEventOnly(
        run([
          buy({ isin: ISIN, quantity: '100', pricePerShare: '50', currency: 'USD', date: '2023-01-10' }),
          corpAction({ subtype: 'DELISTING', isin: ISIN, date: '2024-02-05' }),
          sell({ isin: ISIN, quantity: '100', pricePerShare: '0', currency: 'USD', date: '2024-03-04' }),
        ]),
      );
    });

    it('částečný prodej po události: zbytek se drží, text o držení platí a zůstává', () => {
      const result = run([
        buy({ isin: ISIN, quantity: '100', pricePerShare: '50', currency: 'USD', date: '2025-01-10' }),
        delisting,
        sell({ isin: ISIN, quantity: '40', pricePerShare: '80', currency: 'USD', date: '2025-05-05' }),
      ]);
      expect(held(result)?.totalRemaining.toString()).toBe('60');
      const warnings = delistingWarnings(result);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message).toContain('zůstává v přehledu jako držený');
    });

    it('každá událost má jedno varování se svou transakcí, i když jich je víc', () => {
      const second = corpAction({ subtype: 'DELISTING', isin: 'US0000000003', date: '2025-02-04' });
      const result = run([
        buy({ isin: ISIN, quantity: '100', pricePerShare: '50', currency: 'USD', date: '2025-01-10' }),
        delisting,
        second,
      ]);
      const warnings = delistingWarnings(result);
      expect(warnings.map((w) => w.context?.txId)).toEqual([delisting.id, second.id]);
      expect(warnings[0]!.message).toContain('zůstává v přehledu jako držený');
      expect(warnings[1]!.message).not.toMatch(/držen|zůstává/);
    });
  });
});

describe('R-05 párování a dílčí základ § 10', () => {
  const twoLotsAndSale = [
    buy({ quantity: '10', pricePerShare: '10000', tradeDate: '2023-01-10', settlementDate: '2023-01-10' }),
    buy({ quantity: '10', pricePerShare: '20000', tradeDate: '2024-01-10', settlementDate: '2024-01-10' }),
    sell({ quantity: '10', pricePerShare: '15000', tradeDate: '2025-03-01', settlementDate: '2025-03-01' }),
  ];

  it('R-05c: metoda párování mění základ — FIFO zisk, LIFO ztráta', () => {
    expect(run(twoLotsAndSale, { options: { matchingMethod: 'FIFO' } }).securities.base10Czk.toString()).toBe('50000');
    expect(run(twoLotsAndSale, { options: { matchingMethod: 'MAX_PROFIT' } }).securities.base10Czk.toString()).toBe('50000');
    expect(run(twoLotsAndSale, { options: { matchingMethod: 'LIFO' } }).securities.base10Czk.toString()).toBe('0');
    expect(run(twoLotsAndSale, { options: { matchingMethod: 'MAX_LOSS' } }).securities.base10Czk.toString()).toBe('0');
  });

  it('R-05d: ztráta z jednoho titulu se započte proti zisku jiného; celková ztráta → základ 0', () => {
    const gainAndLoss = run([
      buy({ isin: 'CZ0000000001', quantity: '10', pricePerShare: '10000', tradeDate: '2024-03-01', settlementDate: '2024-03-01' }),
      sell({ isin: 'CZ0000000001', quantity: '10', pricePerShare: '13000', tradeDate: '2025-03-01', settlementDate: '2025-03-01' }),
      buy({ isin: 'CZ0000000002', quantity: '10', pricePerShare: '10000', tradeDate: '2024-03-01', settlementDate: '2024-03-01' }),
      sell({ isin: 'CZ0000000002', quantity: '10', pricePerShare: '9000', tradeDate: '2025-03-01', settlementDate: '2025-03-01' }),
    ]);
    expect(gainAndLoss.securities.base10Czk.toString()).toBe('20000'); // +30k −10k

    const overallLoss = run(twoLotsAndSale, { options: { matchingMethod: 'LIFO' } });
    expect(overallLoss.securities.rawGainLossCzk.toString()).toBe('-50000');
    expect(overallLoss.securities.base10Czk.toString()).toBe('0');
    expect(hasWarning(overallLoss, 'LOSS_NOT_DEDUCTIBLE')).toBe(true);
  });

  it('R-05c: MAX_PROFIT/MAX_LOSS porovnává nabývací ceny v CZK (kurz roku nákupu, R-06a), ne nominály napříč měnami', () => {
    // lot A: 10 USD/ks × kurz 2024 (23) = 230 Kč/ks; lot B: 200 Kč/ks —
    // nominálně je A „levnější“ (10 < 200), v CZK je levnější B (200 < 230)
    const txs = [
      buy({ currency: 'USD', quantity: '10', pricePerShare: '10', tradeDate: '2024-01-10', settlementDate: '2024-01-10' }),
      buy({ currency: 'CZK', quantity: '10', pricePerShare: '200', tradeDate: '2024-02-01', settlementDate: '2024-02-01' }),
      sell({ currency: 'CZK', quantity: '10', pricePerShare: '12000', tradeDate: '2025-03-05', settlementDate: '2025-03-05' }),
    ];

    const maxProfit = run(txs, { options: { matchingMethod: 'MAX_PROFIT' } });
    expect(maxProfit.ledger.disposals[0]!.allocations[0]!.lotCurrency).toBe('CZK');
    expect(maxProfit.securities.base10Czk.toString()).toBe('118000'); // 120 000 − 10 × 200

    const maxLoss = run(txs, { options: { matchingMethod: 'MAX_LOSS' } });
    expect(maxLoss.ledger.disposals[0]!.allocations[0]!.lotCurrency).toBe('USD');
    expect(maxLoss.securities.base10Czk.toString()).toBe('117700'); // 120 000 − 10 × 10 × 23
  });

  it('R-05b: poplatky nákupu i prodeje snižují základ (jen u zdanitelných alokací)', () => {
    const result = run([
      buy({
        quantity: '100', pricePerShare: '1150', tradeDate: '2024-01-10', settlementDate: '2024-01-10',
        fee: { amount: '100', currency: 'CZK' },
      }),
      sell({
        quantity: '100', pricePerShare: '1200', tradeDate: '2025-03-05', settlementDate: '2025-03-05',
        fee: { amount: '50', currency: 'CZK' },
      }),
    ]);
    expect(result.securities.base10Czk.toString()).toBe('4850'); // 120 000 − 115 000 − 100 − 50
  });

  it('prodej bez evidovaného nákupu → syntetický lot s cenou 0 a ERROR (neúplná historie)', () => {
    const result = run([
      sell({ quantity: '100', pricePerShare: '1200', tradeDate: '2025-03-05', settlementDate: '2025-03-05' }),
    ]);
    expect(hasWarning(result, 'NEGATIVE_POSITION')).toBe(true);
    expect(result.securities.base10Czk.toString()).toBe('120000'); // výdaj 0, bez časového testu
  });

  it('dopočet vypořádání: US od 28. 5. 2024 a Kanada od 27. 5. 2024 T+1, před tím T+2', () => {
    // Kanada (CIRO/CCMA): účinnost 27. 5. 2024 — o den dřív než US právě proto,
    // že 27. 5. byl americký Memorial Day, zatímco TSX ten den obchodovala.
    // S vlastním kanadským kalendářem to vychází správně: T+2 z pátku = úterý.
    expect(inferSettlementDate('2024-05-24', 'CA9861913023', 'STOCK')).toBe('2024-05-28'); // pátek + T+2
    expect(inferSettlementDate('2024-05-27', 'CA9861913023', 'STOCK')).toBe('2024-05-28'); // pondělí + T+1
    // US (SEC 15c6-1): účinnost 28. 5. 2024
    expect(inferSettlementDate('2024-05-27', 'US0378331005', 'STOCK')).toBe('2024-05-29'); // ještě T+2
    expect(inferSettlementDate('2024-05-28', 'US0378331005', 'STOCK')).toBe('2024-05-29'); // už T+1
    // ostatní trhy zůstávají T+2, krypto T+0
    expect(inferSettlementDate('2024-06-03', 'DE0007164600', 'STOCK')).toBe('2024-06-05');
    expect(inferSettlementDate('2024-06-03', 'BTC', 'CRYPTO')).toBe('2024-06-03');
  });

  it('R-01a: Evropa se vypořádává T+1 u obchodů od 11. 10. 2027, do té doby T+2', () => {
    // Nařízení (EU) 2025/2075; Velká Británie a Švýcarsko k témuž dni. Pátek 8. 10.
    // (T+2) a pondělí 11. 10. (T+1) se proto vypořádají ve stejné úterý.
    const european = [
      'DE0007164600', 'IE00B4L5Y983', 'CZ0008019106', 'FR0000120271', 'NO0010063308',
      'GB0002374006', 'CH0038863350', 'JE00B1VS3770',
    ];
    for (const isin of european) {
      expect(inferSettlementDate('2027-10-08', isin, 'STOCK'), isin).toBe('2027-10-12');
      expect(inferSettlementDate('2027-10-11', isin, 'STOCK'), isin).toBe('2027-10-12');
    }
    // trhy mimo Evropu a Severní Ameriku zůstávají na T+2
    expect(inferSettlementDate('2027-10-11', 'JP3633400001', 'STOCK')).toBe('2027-10-13');
  });

  it('R-01a, R-05a: prodej evropského titulu 30. 12. 2027 je příjmem roku 2027', () => {
    // s T+2 by se vypořádal až v lednu a příjem by spadl do dalšího roku
    expect(inferSettlementDate('2027-12-30', 'FR0000120271', 'STOCK')).toBe('2027-12-31');
  });

  it('R-01a: dopočet vypořádání přeskakuje i burzovní svátky (velikonoční nákup IE ETF)', () => {
    // obchod ve středu 13. 4. 2022; Velký pátek 15. 4. a Velikonoční pondělí
    // 18. 4. Euronext Dublin neobchoduje → T+2 padá až na úterý 19. 4.
    expect(inferSettlementDate('2022-04-13', 'IE00B4L5Y983', 'ETF')).toBe('2022-04-19');

    const result = run([
      // vypořádání schválně nevyplněné — přesně tak chodí z výpisů bez settle date
      buy({ isin: 'IE00B4L5Y983', quantity: '100', pricePerShare: '2000', tradeDate: '2022-04-13', settlementDate: undefined }),
      sell({ isin: 'IE00B4L5Y983', quantity: '100', pricePerShare: '3000', tradeDate: '2025-04-16', settlementDate: '2025-04-16' }),
    ]);
    const allocation = result.ledger.disposals[0]!.allocations[0]!;
    expect(allocation.acquisitionDate).toBe('2022-04-19');
    expect(allocation.exemptFrom).toBe('2025-04-20');
    // bez svátků by vypořádání vyšlo 15. 4. 2022 a prodej 16. 4. 2025 by byl
    // (chybně) osvobozený — takhle je zdanitelný: 300 000 − 200 000
    expect(allocation.timeTestExempt).toBe(false);
    expect(result.securities.base10Czk.toString()).toBe('100000');
  });

  it('R-01a: kalendář svátků se vybírá podle prefixu ISIN', () => {
    // US: 4. 7. 2025 Independence Day → T+1 ze čtvrtka až na pondělí
    expect(inferSettlementDate('2025-07-03', 'US0378331005', 'STOCK')).toBe('2025-07-07');
    // DE: Xetra neobchoduje 24.–26. 12. → T+2 z 23. 12. 2025 až na 30. 12.
    expect(inferSettlementDate('2025-12-23', 'DE0007164600', 'STOCK')).toBe('2025-12-30');
    // UK: 5. 5. 2025 Early May bank holiday
    expect(inferSettlementDate('2025-05-02', 'GB0002374006', 'STOCK')).toBe('2025-05-07');
    // CZ: 8. 5. 2025 Den vítězství
    expect(inferSettlementDate('2025-05-06', 'CZ0008019106', 'STOCK')).toBe('2025-05-09');
    // IE: 1. 5. (Euronext) i 5. 5. 2025 (irský May Bank Holiday)
    expect(inferSettlementDate('2025-04-30', 'IE00B4L5Y983', 'ETF')).toBe('2025-05-06');
    // ostatní ISIN jedou na TARGET2 — 1. 5. ano, irské pondělí ne
    expect(inferSettlementDate('2025-04-30', 'FR0000120271', 'STOCK')).toBe('2025-05-05');
  });

  it('R-04j: prodej frakcí CP dostane informační vlajku, celé kusy a krypto ne', () => {
    const fractional = run([
      buy({ quantity: '2.5', pricePerShare: '1000', tradeDate: '2024-01-10', settlementDate: '2024-01-10' }),
      sell({ quantity: '2.5', pricePerShare: '1200', tradeDate: '2025-03-05', settlementDate: '2025-03-05' }),
    ]);
    expect(hasWarning(fractional, 'FRACTIONAL_SHARES')).toBe(true);

    const whole = run([
      buy({ quantity: '10', pricePerShare: '1000', tradeDate: '2024-01-10', settlementDate: '2024-01-10' }),
      sell({ quantity: '10', pricePerShare: '1200', tradeDate: '2025-03-05', settlementDate: '2025-03-05' }),
      // krypto je frakční z podstaty — vlajka mu nepatří
      buy({ isin: 'BTC', assetClass: 'CRYPTO', quantity: '0.5', pricePerShare: '100000', tradeDate: '2024-06-01', settlementDate: '2024-06-01' }),
      sell({ isin: 'BTC', assetClass: 'CRYPTO', quantity: '0.5', pricePerShare: '120000', tradeDate: '2025-06-01', settlementDate: '2025-06-01' }),
    ]);
    expect(hasWarning(whole, 'FRACTIONAL_SHARES')).toBe(false);
  });
});

describe('R-01a: kanadské ISIN mají vlastní kalendář TSX', () => {
  it('Family Day ani Civic Holiday nejsou obchodní dny v Kanadě, ale v USA ano', () => {
    // Family Day 16. 2. 2026 je kanadský svátek; v USA je ten den Presidents' Day,
    // takže obě burzy zavírají — rozdíl ukáže Civic Holiday 3. 8. 2026,
    // kdy TSX zavírá a NYSE obchoduje.
    expect(isExchangeHoliday('CA', '2026-08-03')).toBe(true);
    expect(isExchangeHoliday('US', '2026-08-03')).toBe(false);
    // a naopak Den díkůvzdání: US 26. 11. 2026, CA už 12. 10. 2026
    expect(isExchangeHoliday('US', '2026-11-26')).toBe(true);
    expect(isExchangeHoliday('CA', '2026-11-26')).toBe(false);
    expect(isExchangeHoliday('CA', '2026-10-12')).toBe(true);
  });

  it('kanadský ISIN se vypořádá až po Civic Holiday, ne skrz něj', () => {
    // Nákup v pátek 31. 7. 2026, T+1 → pondělí 3. 8. je Civic Holiday → úterý 4. 8.
    expect(inferSettlementDate('2026-07-31', 'CA73044W3021', 'STOCK')).toBe('2026-08-04');
    // stejný den u US titulu: pondělí se obchoduje, takže T+1 = 3. 8.
    expect(inferSettlementDate('2026-07-31', 'US0378331005', 'STOCK')).toBe('2026-08-03');
  });
});

/**
 * A1-3-07: řazení kandidátů u MAX_PROFIT/MAX_LOSS přepočítává na CZK všechny
 * otevřené loty ISIN — i ty, které se v roce vůbec neprodají. Lotu z roku 2019
 * chyběl jednotný kurz, řazení sáhlo po denním a zapsalo varování „metody
 * kurzů se nesmí kombinovat“, přestože ten lot do žádného výpočtu nevstoupil.
 */
describe('R-06: řazení lotů nesmí hlásit chybějící kurz lotu, který se neprodává (A1-3-07)', () => {
  // CFG_2025 zná USD pro 2019 i 2023; pro 2018 schválně ne
  const CFG_BEZ_2018 = {
    ...CFG_2025,
    unifiedRatesByYear: { ...CFG_2025.unifiedRatesByYear, 2018: {} },
  } as typeof CFG_2025;

  // tržba schválně nad 100 000 Kč, jinak by prodej osvobodil hodnotový test
  // (R-02) a základ by byl 0 bez ohledu na to, který lot se spáruje
  const txs = [
    // starý lot v USD bez jednotného kurzu — letos se neprodá
    buy({ quantity: '10', pricePerShare: '100', currency: 'USD', tradeDate: '2018-03-01', settlementDate: '2018-03-01' }),
    // dražší lot, který si vybere MAX_LOSS i LIFO
    buy({ quantity: '10', pricePerShare: '20000', currency: 'CZK', tradeDate: '2023-03-01', settlementDate: '2023-03-01' }),
    sell({ quantity: '10', pricePerShare: '30000', tradeDate: '2025-06-01', settlementDate: '2025-06-01' }),
  ];

  it('MAX_LOSS nevydá falešné varování o kombinování kurzů', () => {
    const result = run(txs, { config: CFG_BEZ_2018, options: { matchingMethod: 'MAX_LOSS' } });
    // spáruje se dražší lot 2023 (nákup 200 000, tržba 300 000) — lot 2018 se
    // jen ŘADIL, do výdajů nevstoupil, takže o jeho kurzu není co hlásit
    expect(result.securities.base10Czk.toString()).toBe('100000');
    expect(hasWarning(result, 'FX_UNIFIED_RATE_MISSING')).toBe(false);
  });

  it('LIFO dává tentýž výsledek — kontrola, že scénář stojí na řazení', () => {
    const result = run(txs, { config: CFG_BEZ_2018, options: { matchingMethod: 'LIFO' } });
    expect(result.securities.base10Czk.toString()).toBe('100000');
    expect(hasWarning(result, 'FX_UNIFIED_RATE_MISSING')).toBe(false);
  });
});

/**
 * Seřazená zásoba lotů se kvůli výkonu drží mezi prodeji (nepřeřazuje se
 * dokola — u MAX_PROFIT/MAX_LOSS to bylo 6,6–6,8× dražší než FIFO). Cache
 * platí jen do chvíle, kdy se zásoba změní jinak než prodejem; tyhle testy
 * hlídají obě cesty, kterými se změnit může. Bez zneplatnění se spáruje jiný
 * lot, tedy vyjde jiná daň — a všechny ostatní testy zůstanou zelené.
 */
describe('párování vidí i loty, které přibyly po prvním prodeji', () => {
  it('MAX_PROFIT sáhne po levnějším lotu koupeném až mezi dvěma prodeji', () => {
    const txs = [
      buy({ quantity: '1', pricePerShare: '100000', tradeDate: '2024-01-10', settlementDate: '2024-01-10' }),
      buy({ quantity: '1', pricePerShare: '50000', tradeDate: '2024-02-10', settlementDate: '2024-02-10' }),
      sell({ quantity: '1', pricePerShare: '200000', tradeDate: '2025-03-01', settlementDate: '2025-03-01' }),
      // nejlevnější kus přijde AŽ TEĎ — pořadí spočítané u prvního prodeje o něm neví
      buy({ quantity: '1', pricePerShare: '10000', tradeDate: '2025-04-01', settlementDate: '2025-04-01' }),
      sell({ quantity: '1', pricePerShare: '200000', tradeDate: '2025-05-01', settlementDate: '2025-05-01' }),
    ];
    const result = run(txs, { options: { matchingMethod: 'MAX_PROFIT' } });

    // MAX_PROFIT bere vždy nejlevnější dostupný kus: nejdřív za 50 000,
    // pak za 10 000 (ne za 100 000, který by zbyl z původního pořadí)
    expect(result.ledger.disposals.map((d) => d.allocations[0]!.costPerShare.toString())).toEqual([
      '50000',
      '10000',
    ]);
    // 2 × 200 000 tržba − (50 000 + 10 000) výdaje
    expect(result.securities.base10Czk.toString()).toBe('340000');
  });

  it('fúze přisune loty pod cizí ISIN a párování je musí vzít v potaz', () => {
    const txs = [
      // drahý lot pod cílovým ISIN — do fúze jediný kandidát
      buy({ isin: 'CZ0000000088', quantity: '1', pricePerShare: '100000', tradeDate: '2024-01-10', settlementDate: '2024-01-10' }),
      // levný lot pod původním ISIN, který se fúzí přestěhuje
      buy({ isin: 'CZ0000000001', quantity: '1', pricePerShare: '10000', tradeDate: '2024-02-10', settlementDate: '2024-02-10' }),
      sell({ isin: 'CZ0000000088', quantity: '1', pricePerShare: '150000', tradeDate: '2025-02-01', settlementDate: '2025-02-01' }),
      corpAction({ subtype: 'MERGER', isin: 'CZ0000000001', newIsin: 'CZ0000000088', date: '2025-03-01', preservesAcquisitionDate: true }),
      sell({ isin: 'CZ0000000088', quantity: '1', pricePerShare: '150000', tradeDate: '2025-04-01', settlementDate: '2025-04-01' }),
    ];
    const result = run(txs, { options: { matchingMethod: 'MAX_PROFIT' } });

    expect(result.ledger.disposals.map((d) => d.allocations[0]!.costPerShare.toString())).toEqual([
      '100000',
      '10000',
    ]);
  });
});
