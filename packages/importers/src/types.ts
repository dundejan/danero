import type { Transaction } from '@danero/shared';

export interface RowIssue {
  /** Číslo řádku v souboru (1 = hlavička). */
  line: number;
  message: string;
  raw?: string;
  /**
   * Jen u chyb: řádek jsme POZNALI a vědomě ho nezaúčtujeme — hláška říká
   * uživateli, kudy si ho doplní sám (pohyby kusů u Trading 212). Není to vada
   * parseru, takže výpis, který má jen takové chyby, se neschovává jako
   * nepřečtený a neslibuje se u něj „na zpracování pracujeme“ (A04-R1-01).
   * Říká to parser příznakem, ať to import nemusí hádat z textu hlášky.
   */
  knownUnsupported?: true;
  /**
   * Jen u chyb: řádek NEZNÁME (typ transakce, směr, rozložení tabulky)
   * a hláška prosí „nahlaš nám ho“. Opak `knownUnsupported`. Import si podle
   * něj nechá originál i tehdy, když zbytek výpisu načetl — bez souboru se
   * typ nemá podle čeho doplnit. Že příznak nechybí u žádné takové hlášky,
   * hlídá `test/unknown-row.test.ts`.
   */
  unknownRow?: true;
  /**
   * Hláška říká jen „doplň ISIN k tomuhle symbolu“ (broker bez ISIN ve
   * výpisu). Historie importů podle toho pozná, že ji uživatel číselníkem už
   * vyřídil — strukturovaně, ne z textu hlášky, který se smí měnit.
   */
  unmappedSymbol?: string;
}

/** Uložená událost, kterou výpis ruší — viz `ImportResult.retracted`. */
export interface RetractedEvent {
  id: string;
  /** Typy transakcí, mezi kterými se id hledá (řady id se u brokera liší podle druhu). */
  types: Array<Transaction['type']>;
  /**
   * Zrušení platí, jen když je výpis novější než uložená data (synchronizace
   * napojeného účtu). Týká se dividend složených z více řádků: zrušená položka
   * se nahrazuje jinou, a ta se u ručně nahraného výpisu nepřepisuje — smazat
   * jednu bez přepsání druhé by příjem snížilo.
   */
  onlyFromNewerStatement?: true;
}

export interface ImportResult {
  broker: string;
  transactions: Transaction[];
  /** Řádky, které nešlo zpracovat — uživatel je musí opravit/doplnit. */
  errors: RowIssue[];
  /** Řádky vědomě přeskočené (pro výpočet nejsou potřeba). */
  skipped: RowIssue[];
  warnings: RowIssue[];
  /**
   * Události, které broker tímhle výpisem ZRUŠIL: stornovaný obchod (IBKR:
   * `BUY (Ca.)` s odkazem na původní `tradeID`) nebo dividenda, kterou
   * stornoval a zaúčtoval znovu. Parser je vyřadí jen z téhož výpisu;
   * u napojeného účtu se ale uložily dřív, než zrušení přišlo, a v databázi
   * by zůstaly napořád. Import podle tohohle seznamu uložené řádky odstraní.
   * Smí sem jen id, které broker sám označil za zrušené.
   */
  retracted?: RetractedEvent[];
  /**
   * Id transakcí z tohoto výsledku, které broker sám později PŘEÚČTOVAL
   * (Degiro: výplata REITu stornovaná a zaúčtovaná znovu s datem valuty
   * původní výplaty). Je-li pod týmž id uložená starší verze, přepíše se na
   * místě — i u ručně nahraného souboru, protože výpis bez přeúčtování
   * přepsání nespustí. Smí sem jen id, u kterého výpis přeúčtování doložil.
   *
   * Vědomá mez: výplatu přeúčtovanou DVAKRÁT (třeba nejdřív srážka, o rok
   * později přeřazení REITu) by export jen s prvním přeúčtováním, nahraný až
   * po exportu s oběma, přepsal zpátky na starší čísla — dedupe neví, kterou
   * verzi má uloženou. REIT přeřazuje jednou ročně, takže to vyžaduje dvě
   * opravy téže výplaty a nahrání exportů pozpátku; rozdíl jsou jednotky
   * dolarů a nápravou je nahrát nejnovější export znovu.
   */
  supersedes?: string[];
}

/**
 * Věta pro hlášku u řádku, který parser ULOŽIL, jen ne úplně přesně (sražená
 * daň, kterou výpis nenese; rabat; opravy ve více měnách). Radit „uprav ho
 * přes univerzální šablonu“ nejde: šablona je jiný jmenný prostor dedupe
 * a jednotlivou transakci smazat nelze, takže dopsaný řádek by se k uloženému
 * přičetl — dividenda nebo obchod by byly v evidenci dvakrát. Poctivá cesta
 * vede přes vrácení importu.
 */
export const REENTER_VIA_TEMPLATE =
  'Chceš-li to mít přesně, vrať tenhle import zpět (tlačítko v historii importů) a zapiš řádek přes univerzální šablonu — řádek dopsaný navíc by se k tomu uloženému přičetl podruhé.';

export const emptyResult = (broker: string): ImportResult => ({
  broker,
  transactions: [],
  errors: [],
  skipped: [],
  warnings: [],
});

/**
 * Mapa symbol → ISIN pro brokery, jejichž export ISIN neuvádí — plní ji
 * uživatel číselníkem při importu (vzor XTB; měnu tito brokeři ve výpisu mají).
 */
export type IsinInstrumentMap = Record<string, { isin: string }>;

/**
 * Měny, ve kterých se symbol ve výpisu obchodoval (měna → první řádek
 * souboru s ní). Brokeři, kteří pod podobnými symboly vedou víc trhů
 * (Revolut, Fio), podle toho nechávají poznat americký ticker číselníkům ISIN.
 */
export type SymbolCurrencies = Map<string, Map<string, number>>;

/** Zapíše měnu symbolu do `SymbolCurrencies` (pamatuje si první řádek). */
export function noteSymbolCurrency(
  target: SymbolCurrencies,
  symbol: string,
  currency: string,
  line: number,
): void {
  if (symbol === '' || currency === '') return;
  const seen = target.get(symbol) ?? new Map<string, number>();
  if (!seen.has(currency)) seen.set(currency, line);
  target.set(symbol, seen);
}
