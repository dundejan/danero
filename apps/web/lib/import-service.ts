import {
  ETORO_LANGUAGE_NOTE,
  readSheetRows,
  brokerCorrectsEvents,
  brokerIdKey,
  dedupeTransactions,
  decodeUpload,
  emptyResult,
  firstLine,
  isDegiroCsv,
  parseCsv,
  sniffFioCsv,
  sniffDelimiter,
  loadXlsxWorkbook,
  outlineWorkbook,
  parseAnycoinCsv,
  parseCoinbaseCsv,
  parseCoinmateCsv,
  parseDegiroAccountCsv,
  parseDegiroTransactionsCsv,
  parseEtoroXlsx,
  parseFioCsv,
  parseIbkrActivityCsv,
  parseIbkrFlexXml,
  parseKrakenCsv,
  parseMt4Html,
  parseMt5Html,
  parseMt5Xlsx,
  parseAmundiXlsx,
  parseEicCsv,
  POSITIONS_STATEMENT_MESSAGE,
  parsePortuCsv,
  parseRevolutCryptoCsv,
  parseRevolutXlsx,
  parseRevolutInvestCsv,
  parseSaxoXlsx,
  parseSchwabCsv,
  parseSwissquoteCsv,
  parseTastytradeCsv,
  isSpreadsheetMlXml,
  isTruncatedTrading212Export,
  parseTrading212Csv,
  printableSample,
  sniffFileFormat,
  sniffIbkrActivityCsv,
  sniffTrading212Csv,
  TRADING212_BROKER,
  unsupportedFormatMessage,
  XlsxTooLargeError,
  XlsxUnreadableError,
  XlsxWorkbookError,
  UNIVERSAL_TEMPLATE_CSV,
  parseUniversalCsv,
  parseXtbXlsx,
  xtbFiscalReportResult,
  sniffAnycoinCsv,
  sniffCoinbaseCsv,
  sniffCoinmateCsv,
  sniffEtoroXlsx,
  sniffKrakenCsv,
  sniffMt4Html,
  sniffMt5Html,
  sniffMt5Xlsx,
  sniffAmundiXlsx,
  sniffEicCsv,
  sniffPositionsStatementXlsx,
  sniffPortuCsv,
  sniffRevolutCryptoCsv,
  sniffRevolutInvestCsv,
  sniffRevolutXlsx,
  sniffSaxoXlsx,
  sniffSaxoXlsxShape,
  sniffSchwabCsv,
  sniffSwissquoteCsv,
  sniffTastytradeCsv,
  sniffXtbFiscalReport,
  sniffXtbXlsx,
  type ImportResult,
  type KeyPromotion,
  type RetractedEvent,
  type RowIssue,
  type SymbolCurrencies,
  type WorkbookOutline,
} from '@danero/importers';
import { builtinInstrument } from '@danero/importers/isin-directory';
import { createHash } from 'node:crypto';
import type { Transaction } from '@danero/shared';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '@/db';
import { importBatches, transactions } from '@/db/schema';
import { czDate, plural, qty } from '@/lib/format';
import { ibkrTwoSourcesWarning } from '@/lib/ibkr-two-sources';
import { capStoredIssues } from '@/lib/import-issues';
import {
  aliasCovers,
  aliasIsin,
  automaticInstrument,
  loadAliases,
  ownTickerIsins,
  saveBuiltinAliases,
  type AliasMaps,
  type FilledInstrument,
  type OwnTickerIsins,
} from '@/lib/instrument-aliases';
import { isDatabaseError } from '@/lib/db-errors';
import { errorText, logEvent } from '@/lib/log';

/** Symbol, kterému chybí ISIN/měna (XTB, Fio) — UI nabídne doplnění číselníku. */
export interface UnmappedSymbol {
  broker: string;
  symbol: string;
  needsCurrency: boolean;
}

export interface ImportSummary {
  batchId: string;
  broker: string;
  filename: string;
  added: number;
  duplicates: number;
  errors: RowIssue[];
  skipped: RowIssue[];
  warnings: RowIssue[];
  unmapped: UnmappedSymbol[];
  /** Věty o transakcích shodných s jiným brokerem (B-3-3) — hlásíme, neslučujeme. */
  crossBroker: string[];
  /** Symboly, kterým import doplnil ISIN z vestavěného číselníku (a uložil je do uživatelova). */
  filled: FilledInstrument[];
  /**
   * Soubor jsme nepřečetli a chyba může být na NAŠÍ straně (nepoznaný formát,
   * přejmenovaný sloupec). Originál si proto necháme k rozboru
   * (`lib/failed-imports.ts`).
   */
  unrecognized?: boolean;
  /**
   * Výpis jsme načetli, ale jsou v něm řádky, které neznáme (`RowIssue.unknownRow`).
   * Originál si necháme taky — jinak se typ nemá podle čeho doplnit. Nikdy
   * neplatí zároveň s `unrecognized`.
   */
  partiallyRead?: boolean;
  /**
   * Originál se opravdu uschoval k rozboru (`keepFailedUpload` vrátil id
   * případu). Jen takový soubor provozovatel uvidí a doimportuje, takže jen
   * u něj smí hláška slíbit, že to vyřídíme za uživatele. Nepoznaný
   * soubor, který se neuschoval (příliš velký, zamítnutý případ, plný strop
   * případů), zůstává obyčejnou chybou. Nastavuje jen `importFileIsolated`.
   */
  keptForReview?: boolean;
}

/** Výsledek parsování + případné nenamapované symboly (brokeři bez ISIN). */
interface ParsedFile {
  outcome: ImportResult;
  unmapped: UnmappedSymbol[];
  /**
   * Tříhodnotové schválně:
   * - `true` — formát jsme nepoznali, soubor si necháme,
   * - `false` — vada je prokazatelně jinde (prázdný soubor, PDF, useknutý
   *   přenos) a hláška je návodná, schovávat není co,
   * - `undefined` — rozhodne se z výsledku v `importParsed`: parser, který
   *   nevydal jedinou transakci a jen chyby, je podezřelý sám o sobě.
   */
  unrecognized?: boolean;
}

const noUnmapped = (outcome: ImportResult): ParsedFile => ({ outcome, unmapped: [] });

/**
 * Formát jsme nepoznali a **mohla to být naše chyba** — soubor si necháme.
 *
 * Vědomě se tak neoznačuje selhání, kde je vada prokazatelně jinde a hláška
 * je návodná: prázdný soubor, PDF/ZIP/.xls, useknutý přenos, sešit
 * SpreadsheetML. Ty dostanou `NOT_OURS` — schovávat je znamená jen sbírat cizí
 * smetí a topit v něm případy, kde se dá formát opravdu doplnit.
 */
const unrecognizedFile = (message: string): ParsedFile => ({
  outcome: unknownFormat(message),
  unmapped: [],
  unrecognized: true,
});

/** `extras` pro `importParsed` u selhání, za které nemůžeme (viz `ParsedFile`). */
const NOT_OURS = { unrecognized: false } as const;

/**
 * Prázdný nahraný soubor — včetně toho, co nese jen BOM, mezery nebo jediný
 * nový řádek. Kontrola na nulovou délku nestačí: neúspěšné stahování často
 * uloží pár bajtů, ty propadnou do textové větve a univerzální šablona je
 * vyhodnotí jako „prázdné období“, tedy 0 transakcí a 0 chyb.
 *
 * ⚠️ Rozhoduje DEKÓDOVANÝ text, ne délka v bajtech. Do 1. 9. 2026 se soubor nad
 * 64 B prohlásil za neprázdný bez ohledu na obsah, takže osmdesát mezer prošlo
 * jako tichý import „prázdné období (žádné obchody)“ — přesně ta věta, kterou
 * uživatel čeká u roku bez obchodů, jenže tady se ztratil celý výpis (K6a-08).
 * Z bajtů se to poznat nedá: v UTF-16 je mezera `20 00`.
 */
function isBlankUpload(text: string): boolean {
  return text.replace(/\uFEFF/g, '').trim() === '';
}

/** Nepoznaný (nebo nepodporovaný) soubor → dávka s jedinou srozumitelnou chybou. */
function unknownFormat(message: string): ImportResult {
  const outcome = emptyResult('neznámý formát');
  outcome.errors.push({ line: 1, message });
  return outcome;
}

const withUnmapped = (
  broker: string,
  outcome: ImportResult & { unmappedSymbols: string[] },
): ParsedFile => ({
  outcome,
  unmapped: outcome.unmappedSymbols.map((symbol) => ({ broker, symbol, needsCurrency: false })),
});

/**
 * Autodetekce TEXTOVÝCH formátů (CSV/XML/HTML) — řetěz snifferů v ZÁVAZNÉM
 * pořadí od specifických k obecným (univerzální šablona je poslední záchrana);
 * pořadí hlídá routingový test v test/import-detect.test.ts. XLSX řeší
 * `importFile` (jedno načtení workbooku pro všechny sniffy).
 */
function detectAndParseText(text: string, aliases?: AliasMaps): ParsedFile {
  // HTML reporty MetaTraderu dřív než obecný XML test — taky začínají „<“
  if (sniffMt4Html(text)) return noUnmapped(parseMt4Html(text));
  if (sniffMt5Html(text)) return noUnmapped(parseMt5Html(text));
  const trimmed = text.trimStart();
  if (trimmed.startsWith('<')) {
    // HTML, které není MT report, nesmí spadnout do XML parseru — matoucí
    // chyba by se v historii připsala brokeru ibkr. Fragment bez atributů
    // (`<tr>`, `<div>`, `<table>`) je pořád HTML — hranice slova odliší značku
    // od XML elementu (`<Trade …>`, `<TransferOut …>`).
    if (
      /^<(?:!doctype\s+html|\/?(?:html|head|body|table|thead|tbody|tfoot|tr|td|th|caption|col|colgroup|div|span|p|pre|br|hr|img|a|b|i|u|em|strong|small|font|center|ul|ol|li|dl|dt|dd|h[1-6]|meta|title|link|style|script|form|section|article|main|header|footer|nav|blockquote)\b)/i.test(
        trimmed,
      )
    ) {
      return unrecognizedFile(
        'HTML soubor nepoznáváme — podporujeme reporty MetaTrader 4 („Save as Report“) a MetaTrader 5. Zkontroluj návod u své platformy v seznamu na stránce.',
      );
    }
    // Sešit SpreadsheetML je taky XML — bez téhle odbočky by uživatel dostal
    // hlášku IBKR parseru o brokerovi, se kterým jeho soubor nemá nic společného.
    if (isSpreadsheetMlXml(text)) {
      return {
        outcome: unknownFormat(
          'Tohle je excelový sešit uložený jako XML (starší formát „XML tabulka 2003“), který číst neumíme. ' +
            'V MetaTraderu ulož report jako XLSX („Open XML“) nebo HTML; z jiné platformy ho otevři v Excelu ' +
            'a ulož znovu jako .xlsx nebo CSV.',
        ),
        unmapped: [],
        unrecognized: false,
      };
    }
    return noUnmapped(parseIbkrFlexXml(text));
  }

  // Activity Statement z IBKR/Lynxu: sekce pod sebou, první řádek je vždy
  // hlavička sekce Statement — s ničím jiným se nesplete
  if (sniffIbkrActivityCsv(text)) return noUnmapped(parseIbkrActivityCsv(text));

  // hlavičku posuzuje sniffer v parseru (jedna definice pro detekci i parsování)
  if (sniffTrading212Csv(text)) {
    // Useknutý přenos poznáme z obsahu (B-3-1) — do 9. 8. 2026 se na to koukal
    // jen API sync, takže ručně nahraný nedostažený soubor se naimportoval
    // z části a tvářil se jako celý.
    if (isTruncatedTrading212Export(text)) {
      const truncatedOutcome = emptyResult(TRADING212_BROKER);
      // vada je v přenosu, ne v našem parseru — soubor si neschováváme
      truncatedOutcome.errors.push({
        line: 1,
        message:
          'Soubor vypadá poškozený — končí rozepsaným řádkem nebo v něm zůstala neuzavřená ' +
          'uvozovka (typicky nedokončené stahování). Stáhni export z Trading212 znovu a nahraj ' +
          'ho celý; kdybychom ho vzali takhle, chyběla by ti část obchodů a limity by vyšly ' +
          'nižší, než jsou.',
      });
      return { outcome: truncatedOutcome, unmapped: [], unrecognized: false };
    }
    return noUnmapped(parseTrading212Csv(text));
  }
  const degiroKind = isDegiroCsv(text);
  if (degiroKind === 'transactions') return noUnmapped(parseDegiroTransactionsCsv(text));
  if (degiroKind === 'account') return noUnmapped(parseDegiroAccountCsv(text));
  if (sniffPortuCsv(text)) return noUnmapped(parsePortuCsv(text));
  if (sniffEicCsv(text)) return noUnmapped(parseEicCsv(text));
  if (sniffCoinmateCsv(text)) return noUnmapped(parseCoinmateCsv(text));
  if (sniffSwissquoteCsv(text)) return noUnmapped(parseSwissquoteCsv(text));
  if (sniffKrakenCsv(text)) return noUnmapped(parseKrakenCsv(text));
  if (sniffCoinbaseCsv(text)) return noUnmapped(parseCoinbaseCsv(text));
  if (sniffAnycoinCsv(text)) return noUnmapped(parseAnycoinCsv(text));
  if (sniffRevolutInvestCsv(text)) {
    return withUnmapped('revolut', parseRevolutInvestCsv(text, aliases?.isinOnly.revolut));
  }
  if (sniffRevolutCryptoCsv(text)) return noUnmapped(parseRevolutCryptoCsv(text));
  if (sniffSchwabCsv(text)) {
    return withUnmapped('schwab', parseSchwabCsv(text, aliases?.isinOnly.schwab));
  }
  if (sniffTastytradeCsv(text)) {
    return withUnmapped('tastytrade', parseTastytradeCsv(text, aliases?.isinOnly.tastytrade));
  }
  return universalOrUnknown(text);
}

/** Kolik nalezených sloupců vypsat do hlášky, ať zůstane čitelná. */
const MAX_LISTED_COLUMNS = 12;

/** Slovník sloupců univerzální šablony — odvozený z ní samotné. */
const TEMPLATE_COLUMNS = new Set(
  UNIVERSAL_TEMPLATE_CSV.split('\n')[0]!.split(',').map((column) => column.trim().toLowerCase()),
);

/**
 * Sloupce, které má JEN univerzální šablona — snake_case hlavičku nepoužívá
 * žádný podporovaný export brokera. Odvozeno ze šablony, takže nový sloupec
 * se do seznamu přidá sám (K7b-01).
 */
const TEMPLATE_MARKERS = [...TEMPLATE_COLUMNS].filter((column) => column.includes('_'));

/**
 * Vypadá hlavička jako NAŠE šablona?
 *
 * Dvě cesty, protože šablonu lidé používají dvěma způsoby:
 *  1. **Celá hlavička je z našeho slovníku** — tak vypadá ručně sestavená
 *     šablona jen s potřebnými sloupci (`type,date,isin,quantity,price,currency`).
 *  2. **Je v ní aspoň jeden snake_case sloupec šablony** — tak vypadá stažená
 *     šablona, do které si uživatel přidal vlastní sloupec navíc.
 */
function looksLikeTemplate(columns: string[]): boolean {
  const lower = columns.map((column) => column.trim().toLowerCase()).filter(Boolean);
  if (!lower.includes('type')) return false;
  if (lower.every((column) => TEMPLATE_COLUMNS.has(column))) return true;
  return TEMPLATE_MARKERS.some((marker) => lower.includes(marker));
}

/** Oddíly, které má jen přehled krypto zisků Revolutu; ke shodě stačí jeden. */
const REVOLUT_CRYPTO_SUMMARY_SECTIONS = [
  'crypto transaction statements',
  'transaction statement (only sales)',
  'transaction statement (only acquisitions)',
  'capital gains from sale',
];

/**
 * Přehled krypto zisků Revolutu („Crypto Summaries“) — poznáme ho, ale
 * neimportujeme. První přišel 10/2026: CSV o sedmnácti sloupcích s oddíly
 * pod sebou (souhrn zisků, údaje o účtu, držba ke konci období a tabulky
 * prodejů, nákupů, příchozích a odchozích převodů).
 *
 * Nákupy v něm sice jsou, ale prodeje už Revolut rozpároval podle vlastních
 * pravidel a mince přijaté z jiné peněženky vede jako koupené v den převodu
 * za tehdejší cenu — skutečná nabývací cena se ztratí. „Account statement“,
 * který čteme, nese tytéž události po jedné a přijaté mince nechá na
 * uživateli (R-04i). Kdo by nahrál obojí, měl by nákupy dvakrát.
 *
 * Nadpis sám nestačí (může ho mít kdokoli), proto k němu aspoň jeden další
 * oddíl přehledu.
 */
function isRevolutCryptoSummary(text: string, columns: string[]): boolean {
  if (columns[0]?.trim().toLowerCase() !== 'crypto summaries') return false;
  const lower = text.toLowerCase();
  return REVOLUT_CRYPTO_SUMMARY_SECTIONS.some((section) => lower.includes(section));
}

const REVOLUT_CRYPTO_SUMMARY_MESSAGE =
  'Tohle je přehled krypto zisků z Revolutu (Crypto Summaries), ne výpis transakcí. Každý prodej ' +
  'v něm Revolut sám přiřadil ke svým nákupům a mince převedené z jiné peněženky vede jako ' +
  'koupené v den převodu — daň z něj správně spočítat nejde. Nahraj místo něj výpis transakcí: Crypto → More (⋯) ' +
  '→ Documents → Account statement, období od založení účtu.';

/**
 * Výpis od podporované platformy, jen JINÝ než ten, který čteme — uživatel
 * má dostat větu, která ho pojmenuje a řekne, co stáhnout místo něj, ne
 * obecné „formát nepoznáváme“ se seznamem sloupců (u JSON dokonce „v hlavičce
 * jsme našli: {“). Není to vada parseru, takže se soubor neschovává jako
 * nepřečtený.
 *
 *  - Schwab Equity Awards (akcie od zaměstnavatele): tři tvary exportu — dva
 *    CSV se sloupcem `FeesAndCommissions` a JSON s polem `Transactions`
 *    (doloženo dokumentací a zkušebními daty cgt-calc).
 *  - Revolut, výpis z běžného účtu: první výpis, na který uživatel v aplikaci
 *    narazí (hlavička `Type,Product,Started Date,Completed Date,…`).
 *  - Revolut, přehled krypto zisků „Crypto Summaries“ (`isRevolutCryptoSummary`).
 */
function knownOtherStatement(text: string, columns: string[]): string | null {
  const names = new Set(columns.map((column) => column.trim()));
  const head = text.trimStart().slice(0, 4_000);
  const equityAwards =
    names.has('FeesAndCommissions') ||
    (head.startsWith('{') && head.includes('"Transactions"') && head.includes('"FeesAndCommissions"'));
  if (equityAwards) {
    return (
      'Tohle je výpis z účtu Schwab Equity Awards (akcie od zaměstnavatele — RSU, ESPP), ten zatím nečteme. ' +
      'Nahraj export transakcí z investičního (brokerage) účtu: Accounts → History → Export. ' +
      'Přidělené akcie v něm jsou jen jako „Stock Plan Activity“ bez ceny — doplň je přes univerzální šablonu.'
    );
  }
  if (isRevolutCryptoSummary(text, columns)) return REVOLUT_CRYPTO_SUMMARY_MESSAGE;
  if (names.has('Started Date') && names.has('Completed Date') && names.has('Product')) {
    return (
      'Tohle je výpis z běžného účtu Revolut (platby a spoření), ne z investic. Pro akcie stáhni v aplikaci ' +
      'Stocks → Documents → Account statement, pro krypto Crypto → Documents → Account statement. ' +
      'Úroky ze spoření doplň přes univerzální šablonu.'
    );
  }
  return null;
}

/**
 * Poslední krok autodetekce: univerzální šablona, nebo poctivé „nepoznáváme“.
 *
 * Šablona bývala fallback pro VŠECHNO, co neprošlo sniffery, takže každý
 * nepoznaný soubor skončil u její hlášky „Chybí povinný sloupec type“ — a ta
 * je pro uživatele s exportem od známého brokera nesmysl: žádný „type“ v něm
 * není a mít nemá. Přesně tak se 9. 8. 2026 projevil přejmenovaný sloupec
 * v T212 exportu: skutečná příčina (hlavičku nepoznáváme) byla z hlášky
 * neuhodnutelná. Teď se vypíšou nalezené sloupce, takže je vidět, co dorazilo.
 */
function universalOrUnknown(text: string): ParsedFile {
  // Šablona je NAŠE formát a její hlášky jsou přesné („Chybí povinný sloupec
  // date“, „Neznámý typ …“), takže špatně vyplněná šablona není vada na naší
  // straně — schovávat ji a slibovat „pracujeme na tom“ by byla lež a zabralo
  // by to místo skutečnému nečitelnému výpisu (strop pěti případů).
  if (text.trim() === '') {
    return { outcome: parseUniversalCsv(text), unmapped: [], unrecognized: false };
  }

  const header = firstLine(text);
  const columns = parseCsv(header, sniffDelimiter(header)).headers;
  // Poznávacím znamením je `type` a k tomu důkaz, že hlavička je NAŠE
  // (`looksLikeTemplate`) — K7b-01.
  //
  // ⚠️ Samotný `type` nestačí: sloupec doslova toho jména má sedm cizích
  // formátů (Anycoin, Coinmate, Kraken, Revolut Invest, obě generace Revolut
  // Crypto, Schwab, Tastytrade). Když se u kteréhokoli z nich minul sniffer,
  // prohlásili jsme cizí výpis za NAŠI šablonu — uživatel četl „Chybí povinný
  // sloupec date“ o sloupci, který jeho broker nikdy nemá, a `unrecognized:
  // false` navíc přebilo záchrannou síť, takže se originál neuložil a
  // provozovateli nepřišlo upozornění. Přesně kvůli téhle třídě se ta síť
  // stavěla.
  //
  // ⚠️ A dvojice `type` + `date` taky nestačí, i když ji nález navrhoval:
  // změřeno na fixturách, že `date` má vedle `type` i Revolut (obě rodiny),
  // Schwab Bank a Tastytrade. Rozhoduje proto celý slovník hlavičky, ne
  // jednotlivý sloupec — detail v `looksLikeTemplate`.
  if (looksLikeTemplate(columns)) {
    return { outcome: parseUniversalCsv(text), unmapped: [], unrecognized: false };
  }

  const otherStatement = knownOtherStatement(text, columns);
  if (otherStatement !== null) {
    return { outcome: unknownFormat(otherStatement), unmapped: [], unrecognized: false };
  }

  // binární smetí (přejmenovaný .xls, obrázek) se do hlášky nesmí obtisknout
  // syrové — řídicí znaky rozsypou UI i mail, ze kterého to řešíme
  const listed = printableSample(columns.slice(0, MAX_LISTED_COLUMNS).join(', '), 200);
  return unrecognizedFile(
    `Formát souboru nepoznáváme${
      listed ? ` — v hlavičce jsme našli: ${listed}${columns.length > MAX_LISTED_COLUMNS ? ' …' : ''}` : ''
    }. V nápovědě „Kde výpis stáhnout“ najdeš, který export od své platformy potřebuješ. ` +
      'Pokud ji nečteme automaticky, přepiš data do univerzální šablony.',
  );
}

/**
 * Autodetekce nad textem staženým z API brokera — vrací i příznak „nepoznali
 * jsme to“. U ručního nahrání ho řeší `importFileIsolated`, jenže sync jde
 * jinudy: přejmenovaný sloupec u brokera by u napojených účtů zůstal němý.
 */
export function detectAndParseExport(text: string): {
  outcome: ImportResult;
  unrecognized: boolean | undefined;
} {
  const parsed = detectAndParseText(text);
  return { outcome: parsed.outcome, unrecognized: parsed.unrecognized };
}

/** Prostý výsledek autodetekce (text bez číselníku aliasů). */
export function detectAndParse(text: string): ImportResult {
  return detectAndParseText(text).outcome;
}

const txDate = (tx: Transaction): string =>
  tx.type === 'BUY' || tx.type === 'SELL' ? tx.tradeDate : tx.date;

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/**
 * Import CSV: parse → dedupe proti existujícím klíčům uživatele → uložení.
 * Idempotentní — opakované nahrání téhož (či překrývajícího se) souboru nic nezdvojí.
 */
export async function importCsvText(
  db: Db,
  userId: string,
  filename: string,
  text: string,
): Promise<ImportSummary> {
  return importParsed(db, userId, filename, detectAndParse(text));
}

type ImportExtras = NonNullable<Parameters<typeof importParsed>[5]>;
type SaveParsed = (outcome: ImportResult, extras?: ImportExtras) => Promise<ImportSummary>;

/**
 * Uložení výsledku nahraného souboru — s otiskem jeho obsahu, podle kterého
 * historie pozná, že uživatel tentýž výpis nahrál znovu (`lib/import-resolved.ts`).
 */
function saverFor(db: Db, userId: string, filename: string, data: ArrayBuffer): SaveParsed {
  const fileHash = createHash('sha256').update(new Uint8Array(data)).digest('hex');
  return (outcome, extras = {}) =>
    importParsed(db, userId, filename, outcome, undefined, { ...extras, fileHash });
}

/**
 * Import nahraného souboru s autodetekcí formátu: XLSX podle obsahu listů
 * (XTB / eToro / Saxo / MT5 / Revolut — jedno načtení workbooku pro všechny
 * sniffy), Fio podle CZ hlavičky, jinak textová cesta
 * (`detectAndParseText`). Brokeři bez ISIN v exportu dostávají uživatelský
 * číselník; nenamapované symboly se vrací v `unmapped`, ať UI nabídne doplnění.
 */
export async function importFile(
  db: Db,
  userId: string,
  filename: string,
  data: ArrayBuffer,
): Promise<ImportSummary> {
  const save = saverFor(db, userId, filename, data);
  // Formát určuje OBSAH, ne přípona: portály nabízejí „XLS“ a doručí XLSX,
  // prohlížeč připíše .csv k sešitu a uživatel soubory přejmenovává.
  const format = sniffFileFormat(data);
  if (format !== null && format !== 'xlsx') {
    return save(unknownFormat(unsupportedFormatMessage(format)!), NOT_OURS);
  }

  if (format === 'xlsx') {
    try {
      return await importXlsxUpload(db, userId, filename, data, save);
    } catch (error) {
      // Konkrétní diagnózu XLSX (zip bomba, uříznutý archiv) jinak spolkne
      // importFileIsolated a uživatel dostane generické „soubor je poškozený“ —
      // rada „rozděl export na kratší období“ je přitom úplně jiná.
      // Sešit v pořádku, který jen neumíme otevřít, je ale vada naše: soubor
      // si schováme a provozovateli přijde upozornění. Do 9. 11. 2026 tudy
      // bez stopy propadl výpis z eToro s prefixy jmenných prostorů v XML.
      if (error instanceof XlsxWorkbookError) {
        return save(unknownFormat(error.message), { unrecognized: true });
      }
      if (error instanceof XlsxTooLargeError || error instanceof XlsxUnreadableError) {
        return save(unknownFormat(error.message), NOT_OURS);
      }
      throw error;
    }
  }

  // Kódování si určí obsah (UTF-16 podle BOM, jinak UTF-8, a když ten neplatí,
  // windows-1250) — jedno dekódování pro kontrolu prázdnoty i pro autodetekci.
  const text = decodeUpload(data);

  // Prázdný NAHRANÝ soubor je vždycky vada stahování — na rozdíl od prázdného
  // těla z API T212, které legitimně znamená rok bez obchodů (a tudy nechodí).
  // Dřív ho odchytila kontrola XLSX; po přechodu na detekci podle obsahu by
  // propadl do textové větve a skončil jako „0 transakcí, 0 chyb“.
  if (isBlankUpload(text)) {
    return save(
      unknownFormat(
        'Soubor je prázdný — stahování nejspíš selhalo. Stáhni výpis od své platformy znovu.',
      ),
      NOT_OURS,
    );
  }

  // Fio: parser dostává TENTÝŽ text jako sniffer — kódování už jednou určil
  // `decodeUpload`. Druhé dekódování natvrdo jako windows-1250 rozbilo výpis
  // přeuložený v UTF-8: sniffer ho poznal, parser pak četl „SmÄ›r“ (L2c-04).
  // Hlavička se hledá v prvních řádcích (skutečný export začíná preambulí
  // s názvem portfolia) a jen jako řádek se sloupcem „Datum obchodu“ —
  // poznámka v jiném souboru nesmí import přesměrovat na Fio.
  if (sniffFioCsv(text)) {
    const { parsed, filled } = await parseWithAliases(db, userId, (aliases) =>
      withUnmapped('fio', parseFioCsv(text, { symbolMap: aliases.isinOnly.fio })),
    );
    return save(parsed.outcome, { unmapped: parsed.unmapped, filled });
  }

  const { parsed, filled } = await parseWithAliases(db, userId, (aliases) =>
    detectAndParseText(text, aliases),
  );
  return save(parsed.outcome, {
    unmapped: parsed.unmapped,
    unrecognized: parsed.unrecognized,
    filled,
  });
}

/**
 * Parsování výpisu brokera bez ISIN: nejdřív s číselníkem uživatele, a když
 * zbydou symboly, ke kterým ISIN zná import sám, uloží je uživateli do
 * číselníku a výpis přečte znovu. Pořadí zdrojů: uživatelův záznam >
 * uživatelovy obchody u brokera, který ISIN uvádí (`ownTickerIsins`) >
 * vestavěný číselník (`@danero/importers/isin-directory`).
 *
 * Automatický údaj se zkouší jen u symbolů, pro které uživatel záznam nemá,
 * a ukládá se bez přepisu (`saveBuiltinAliases`). Uložením se z něj stane
 * obyčejný záznam: je vidět v seznamu „Doplněné údaje instrumentů“, jde
 * opravit a pozdější změna vestavěného souboru se už naimportovaných dat
 * netkne.
 */
async function parseWithAliases(
  db: Db,
  userId: string,
  parse: (aliases: AliasMaps) => ParsedFile | Promise<ParsedFile>,
): Promise<{ parsed: ParsedFile; filled: FilledInstrument[] }> {
  const before = await loadAliases(db, userId);
  const first = await parse(before);
  const currenciesOf = (outcome: ImportResult, symbol: string): string[] => [
    ...((outcome as { symbolCurrencies?: SymbolCurrencies }).symbolCurrencies?.get(symbol)?.keys() ??
      []),
  ];
  const own =
    first.unmapped.length > 0 || hasSymbolCurrencies(first.outcome)
      ? await ownTickerIsins(db, userId)
      : new Map();
  const candidates = first.unmapped.flatMap((item): FilledInstrument[] => {
    const found = automaticInstrument(
      own,
      item.broker,
      item.symbol,
      currenciesOf(first.outcome, item.symbol),
    );
    if (!found) return [];
    // XTB záznam se shodným ISIN, kterému chybí jen měna
    const existing = item.broker === 'xtb' && Object.hasOwn(before.xtb, item.symbol)
      ? before.xtb[item.symbol]
      : undefined;
    return [existing?.isin === found.isin ? { ...found, currencyOnly: true } : found];
  });

  let parsed = first;
  let aliases = before;
  let filled: FilledInstrument[] = [];
  if (candidates.length > 0) {
    await saveBuiltinAliases(db, userId, candidates);
    aliases = await loadAliases(db, userId);
    parsed = await parse(aliases);
    // Ohlásí se jen to, co import opravdu použil: záznam, který si uživatel
    // mezitím uložil sám (souběžný formulář), automatický nepřepsal.
    const covers = aliasCovers(aliases);
    const stillUnmapped = new Set(parsed.unmapped.map((item) => `${item.broker}|${item.symbol}`));
    filled = candidates.filter((item) => {
      if (stillUnmapped.has(`${item.broker}|${item.symbol}`)) return false;
      if (!covers(item.broker, item.symbol)) return false;
      return aliasIsin(aliases, item.broker, item.symbol) === item.isin;
    });
  }
  parsed.outcome.warnings.push(...otherCurrencyWarnings(parsed.outcome, aliases, own));
  return { parsed, filled };
}

const hasSymbolCurrencies = (outcome: ImportResult): boolean =>
  ((outcome as { symbolCurrencies?: SymbolCurrencies }).symbolCurrencies?.size ?? 0) > 0;

/**
 * Revolut a Fio: automatický ISIN se doplňuje jen podle obchodů v USD
 * (americká kotace). Pojistka ale platí jen v rámci jednoho souboru — další
 * výpis, kde se týž symbol obchoduje v EUR, už záznam v číselníku najde
 * a použije americký ISIN. Může jít o tentýž titul koupený v eurech, ale
 * i o evropskou kotaci jiného cenného papíru.
 *
 * Řádek se přesto UKLÁDÁ: obchod, který z výpisu potichu zmizí, se v daních
 * neprojeví nikde a uživatel ho nemá jak najít, kdežto špatně přiřazený
 * titul se ukáže v portfoliu. Hlásí se jen tam, kde záznam nese ISIN, který
 * by import doplnil sám — ručně zadaný jiný ISIN je vědomé rozhodnutí.
 *
 * ⚠️ Varování NESMÍ radit „oprav záznam“ (revize N2): záznam je per broker
 * a symbol, ne per měna, a pod ním leží USD obchody — změnu by L23-02
 * odmítla a i kdyby prošla, přeřadila by i americké obchody. Model „PEP
 * v USD je americký titul, v EUR jiný“ zatím vyjádřit neumíme, takže hláška
 * jen poctivě řekne, co jsme udělali, a pošle uživatele za námi.
 */
function otherCurrencyWarnings(
  outcome: ImportResult,
  aliases: AliasMaps,
  own: OwnTickerIsins,
): RowIssue[] {
  const broker = outcome.broker;
  if (broker === 'etoro') return otherListingWarnings(outcome, aliases);
  if (broker !== 'revolut' && broker !== 'fio') return [];
  const currencies = (outcome as { symbolCurrencies?: SymbolCurrencies }).symbolCurrencies;
  const warnings: RowIssue[] = [];
  for (const [symbol, seen] of currencies ?? []) {
    const other = [...seen].filter(([currency]) => currency !== 'USD');
    if (other.length === 0) continue;
    const stored = aliasIsin(aliases, broker, symbol);
    const automatic = automaticInstrument(own, broker, symbol, ['USD']);
    if (!stored || !automatic || automatic.isin !== stored) continue;
    const [currency, line] = other[0]!;
    warnings.push({
      line,
      message: `Symbol ${symbol}: obchody v ${currency} jsme přiřadili k titulu s ISIN ${stored} (americká akcie). Jde-li v ${currency} o jiný cenný papír, napiš nám — jeden symbol v různých měnách zatím rozlišit neumíme.`,
    });
  }
  return warnings;
}

/**
 * eToro: holý ticker může být americký i londýnský (`BA/USD` je Boeing,
 * `BA/GBX` BAE Systems) a záznam v číselníku je per symbol, ne per
 * burzu. Když uložený záznam nese ISIN, který import doplnil podle JINÉ měny
 * (dřívější výpis), a tenhle výpis vede symbol v měně jiné burzy, řádky se
 * uloží pod uloženým ISIN — a uživatel se to musí dozvědět. Ručně zadaný
 * ISIN, který žádnému výkladu neodpovídá, je vědomé rozhodnutí a nehlásí se.
 * Ze stejného důvodu jako u Revolutu nesmí hláška radit „oprav záznam“.
 */
function otherListingWarnings(outcome: ImportResult, aliases: AliasMaps): RowIssue[] {
  const currencies = (outcome as { symbolCurrencies?: SymbolCurrencies }).symbolCurrencies;
  const warnings: RowIssue[] = [];
  for (const [symbol, seen] of currencies ?? []) {
    const stored = aliasIsin(aliases, 'etoro', symbol);
    const here = builtinInstrument('etoro', symbol, [...seen.keys()]);
    if (!stored || !here || here.isin === stored) continue;
    const elsewhere = [['USD'], ['GBX']].some(
      (assumed) => builtinInstrument('etoro', symbol, assumed)?.isin === stored,
    );
    if (!elsewhere) continue;
    const [currency, line] = [...seen][0]!;
    warnings.push({
      line,
      message: `Symbol ${symbol}: výpis ho vede v ${currency}, ale tvůj záznam v číselníku má ISIN ${stored} z jiné burzy (v ${currency} by to byl ${here.isin}, ${here.name}). Řádky jsme uložili pod ISIN ze záznamu — jde-li o jiný cenný papír, napiš nám, jeden symbol na dvou burzách zatím rozlišit neumíme.`,
    });
  }
  return warnings;
}

/**
 * Parser se rozeběhl, ale nevydal jedinou transakci a jen chyby.
 *
 * Sniffer tedy formát POZNAL a parser mu pak nerozuměl — přesně takhle vypadá
 * broker, který přejmenoval sloupec (9. 8. 2026: T212 `Time` → `Time (UTC)`).
 * Takový soubor je pro opravu ještě cennější než úplně neznámý formát, protože
 * jde o platformu, kterou už podporujeme.
 *
 * Nepočítají se chyby, u kterých parser sám řekl, že řádek poznal a vědomě ho
 * nezaúčtuje (`knownUnsupported` — převody a připsání kusů u T212). Výpis jen
 * s nimi není vada na naší straně: hláška radí uživateli, ať si kusy doplní
 * šablonou, a úschova by k ní přidala opak — „na zpracování pracujeme, dáme ti
 * vědět“ (A04-R1-01). Stačí ale jediná jiná chyba a soubor si necháme dál.
 */
const producedNothing = (parsed: ImportResult): boolean =>
  parsed.transactions.length === 0 && parsed.errors.some((error) => !error.knownUnsupported);

/** XLSX větev importu: jedno načtení workbooku pro všechny sniffy. */
async function importXlsxUpload(
  db: Db,
  userId: string,
  filename: string,
  data: ArrayBuffer,
  save: SaveParsed,
): Promise<ImportSummary> {
  const workbook = await loadXlsxWorkbook(data);
  if (sniffXtbXlsx(workbook)) {
    const { parsed, filled } = await parseWithAliases(db, userId, async (aliases) => {
      const outcome = await parseXtbXlsx(workbook, aliases.xtb, { filename });
      return {
        outcome,
        unmapped: outcome.unmappedSymbols.map((symbol) => ({
          broker: 'xtb',
          symbol,
          needsCurrency: true,
        })),
      };
    });
    return save(parsed.outcome, { unmapped: parsed.unmapped, filled });
  }
  // Roční daňový přehled XTB poznáme, ale transakce z něj neskládáme (chybí
  // nákupní ceny otevřených pozic) — uživatel dostane návod, který export
  // nahrát místo něj. Náprava je na něm, takže se soubor neschovává.
  if (sniffXtbFiscalReport(workbook)) {
    return save(xtbFiscalReportResult(), NOT_OURS);
  }
  if (sniffEtoroXlsx(workbook)) {
    const { parsed, filled } = await parseWithAliases(db, userId, async (aliases) =>
      withUnmapped('etoro', await parseEtoroXlsx(workbook, aliases.isinOnly.etoro)),
    );
    return save(parsed.outcome, { unmapped: parsed.unmapped, filled });
  }
  if (sniffSaxoXlsx(workbook)) {
    return save(await parseSaxoXlsx(workbook));
  }
  if (sniffMt5Xlsx(workbook)) {
    return save(await parseMt5Xlsx(workbook));
  }
  if (sniffAmundiXlsx(workbook)) {
    return save(await parseAmundiXlsx(workbook));
  }
  // Revolut nabízí „Account statement“ jako Excel a podle účtu z něj chodí
  // jednou CSV a jindy opravdový sešit — obojí vede na tentýž parser
  if (sniffRevolutXlsx(workbook)) {
    const { parsed, filled } = await parseWithAliases(db, userId, async (aliases) =>
      withUnmapped('revolut', await parseRevolutXlsx(workbook, aliases.isinOnly.revolut)),
    );
    return save(parsed.outcome, { unmapped: parsed.unmapped, filled });
  }
  // Saxo v jazyce mimo slovník, poznaný jen podle tvaru (L2b-03). Parser z něj
  // nic nepřečte a řekne proč: stačí přepnout jazyk platformy. Náprava je známá
  // a je na uživateli, takže se soubor neschovává. Volnější sniffer patří až
  // SEM, za všechny ostatní — jinak by jim sešit ukradl.
  if (sniffSaxoXlsxShape(workbook)) {
    return save(await parseSaxoXlsx(workbook), NOT_OURS);
  }
  // Přehled aktuálních pozic (dnešní cena a tržní hodnota, žádné datum ani
  // nákupní cena) poznáme, ale transakce z něj složit nejde — uživatel dostane
  // radu nahrát přehled transakcí. Náprava je na něm, soubor se neschovává.
  // Až SEM, za všechny parsery: sešit, který umíme přečíst, jim nesmí ukrást.
  if (sniffPositionsStatementXlsx(workbook)) {
    const positions = unknownFormat(POSITIONS_STATEMENT_MESSAGE);
    positions.errors[0]!.knownUnsupported = true;
    return save(positions, NOT_OURS);
  }
  const outline = outlineWorkbook(workbook);
  // Univerzální šablona uložená z Excelu jako sešit. Do 13. 10. 2026 dostala
  // „XLSX nepoznáváme … nebo použij univerzální šablonu“ — tu, kterou uživatel
  // právě nahrál — a ještě se schovala jako nepřečtený výpis. První list se
  // převede na CSV a čte ho tentýž parser jako šablonu v CSV.
  const firstSheet = workbook.worksheets[0];
  if (firstSheet && looksLikeTemplate(outline.firstRow)) {
    const csv = readSheetRows(firstSheet)
      .map((row) =>
        Array.from(row.cells, (cell) => `"${(cell ?? '').replace(/"/g, '""')}"`).join(','),
      )
      .join('\n');
    return save(parseUniversalCsv(csv), NOT_OURS);
  }
  const unknown = unknownFormat(unknownXlsxMessage(outline, filename));
  return save(unknown, { unrecognized: true });
}

/**
 * Sešit z eToro v jiném jazyce než v angličtině nepozná žádný sniffer (listy
 * jsou přeložené), takže skončí tady. Pozná se aspoň podle jména souboru —
 * eToro ho pojmenovává „etoro-account-statement-…“.
 */
const ETORO_LANGUAGE_HINT = `Jestli je to výpis z eToro: ${ETORO_LANGUAGE_NOTE}`;

/** Kolik názvů listů vypsat do hlášky, ať zůstane čitelná. */
const MAX_LISTED_SHEETS = 8;

/**
 * Hláška pro sešit, který nepoznal žádný sniffer — s tím, co v něm je.
 *
 * Do 9. 10. 2026 to byla pevná věta. Sniffery XLSX se přitom rozhodují hlavně
 * podle názvů listů, takže bez nich nešlo poznat, proč soubor propadl: uživatel
 * s reportem z podporované platformy četl jen, že ji podporujeme, a provozovateli
 * přišlo upozornění, ve kterém byl z celého souboru podpis archivu „PK“ (L2a-02).
 * Hláška jde jako důvod i do toho upozornění, takže se tím spraví obojí.
 *
 * První řádek prvního listu je obdoba prvního řádku CSV, se stejným stropem
 * 200 znaků, jaký má vzorek v upozornění (`lib/failed-imports.ts`).
 */
function unknownXlsxMessage({ sheetNames, firstRow }: WorkbookOutline, filename = ''): string {
  const sheets = printableSample(sheetNames.slice(0, MAX_LISTED_SHEETS).join(', '), 200);
  const row = printableSample(firstRow.slice(0, MAX_LISTED_COLUMNS).join(', '), 200);
  const found = [
    sheets ? `listy: ${sheets}${sheetNames.length > MAX_LISTED_SHEETS ? ' …' : ''}` : '',
    row ? `první řádek prvního listu: ${row}${firstRow.length > MAX_LISTED_COLUMNS ? ' …' : ''}` : '',
  ].filter(Boolean);
  return (
    `XLSX nepoznáváme${found.length > 0 ? ` — v sešitu jsme našli ${found.join('; ')}` : ''}. ` +
    'Podporujeme reporty XTB, eToro, Saxo, Revolut, Amundi a MetaTrader 5. V nápovědě „Kde výpis ' +
    'stáhnout“ najdeš, který export potřebuješ — nebo použij univerzální šablonu.' +
    (/etoro/i.test(filename) ? ` ${ETORO_LANGUAGE_HINT}` : '')
  );
}

/**
 * Co už uživatel má — obsahové klíče i id přidělená brokerem.
 *
 * Obojí se čte JEDNÍM dotazem: obsahový klíč je primární dedupe (B-3-2),
 * id brokera je druhá síť pod ním pro události, které tentýž výpis popisuje
 * dvakrát s jinak zaokrouhlenými čísly (viz `dedupeTransactions`). Sync po
 * letech si stav načte jednou a předává ho dál.
 */
export interface ImportState {
  keys: Set<string>;
  brokerIds: Set<string>;
  /**
   * Klíč uložené dividendy BEZ ISIN → její ticker (`null`, když ho řádek
   * nenese). Podle tickeru se pozná, že dividenda, která teď přišla s ISIN,
   * je tatáž výplata, a ne shodná částka jiného titulu (A25-R1-01).
   */
  bareDividends: Map<string, string | null>;
}

export async function loadImportState(db: Db, userId: string): Promise<ImportState> {
  const rows = await db
    .select({
      key: transactions.dedupeKey,
      broker: transactions.broker,
      // id přiděluje parser a je uložené v payloadu; sloupec navíc kvůli němu
      // nezavádíme — tenhle select stejně čte všechny řádky uživatele
      id: sql<string | null>`${transactions.payload} ->> 'id'`,
      type: transactions.type,
      isin: transactions.isin,
      ticker: sql<string | null>`${transactions.payload} ->> 'ticker'`,
    })
    .from(transactions)
    .where(eq(transactions.userId, userId));
  return {
    keys: new Set(rows.map((row) => row.key)),
    brokerIds: new Set(
      rows
        .filter((row) => row.id !== null)
        .map((row) => brokerIdKey(row.broker, { type: row.type, id: row.id! })),
    ),
    bareDividends: new Map(
      rows
        .filter((row) => row.type === 'DIVIDEND' && row.isin === null)
        .map((row) => [row.key, row.ticker]),
    ),
  };
}

/** Jen dedupe klíče (zpětně kompatibilní vstup pro starší volající). */
export async function loadDedupeKeys(db: Db, userId: string): Promise<Set<string>> {
  return (await loadImportState(db, userId)).keys;
}

/** Broker z dedupe klíče a zbytek klíče (otisk obsahu + pořadí výskytu). */
const splitDedupeKey = (key: string): { broker: string; content: string } => {
  const at = key.indexOf('|');
  return { broker: key.slice(0, at), content: key.slice(at + 1) };
};

/**
 * Tatáž událost od DVOU zdrojů (B-3-3).
 *
 * Dedupe klíč je jmenný prostor per broker, takže obchod zadaný ručně přes
 * univerzální šablonu — dokumentovaný postup, UI k němu navádí — a později
 * stažený z brokera se uloží dvakrát a engine mlčí. Doloženo reálným splitem
 * BYDDY: pozice 5,8565544 → 35,1393264 (6×) a nabývací cena 15,61 → 2,60 USD.
 *
 * Slučovat je ale NESMÍME: dvě obsahově shodné transakce od dvou brokerů jsou
 * legitimní stav (týž obchod na dvou účtech) a falešné sloučení je horší než
 * duplikát — proto se to jen hlásí a rozhodnutí zůstává na uživateli.
 *
 * Hlásí se výhradně události s instrumentem. Hotovostní řádky (vklad, výběr,
 * poplatek, úrok, směna) nesou jen typ, datum, částku a měnu, takže vklad
 * 5 000 Kč k dvěma brokerům v jeden den je běžná shoda náhodou — a hláška
 * „vypadá to na duplicitu, smaž jednu dávku“ by u nich radila zahodit poctivá
 * data.
 */
const CROSS_BROKER_TYPES = new Set<Transaction['type']>([
  'BUY',
  'SELL',
  'DIVIDEND',
  'CORPORATE_ACTION',
  'TRANSFER_IN',
  'TRANSFER_OUT',
]);

function crossBrokerMatches(
  broker: string,
  fresh: Array<{ tx: Transaction; key: string }>,
  existingKeys: Iterable<string>,
): string[] {
  const foreign = new Map<string, string>();
  for (const key of existingKeys) {
    const { broker: other, content } = splitDedupeKey(key);
    if (other !== broker) foreign.set(content, other);
  }
  if (foreign.size === 0) return [];

  const byBroker = new Map<string, number>();
  for (const { tx, key } of fresh) {
    if (!CROSS_BROKER_TYPES.has(tx.type)) continue;
    const other = foreign.get(splitDedupeKey(key).content);
    if (other) byBroker.set(other, (byBroker.get(other) ?? 0) + 1);
  }

  return [...byBroker.entries()].map(
    ([other, count]) =>
      `${count} ${plural(count, 'transakce vypadá', 'transakce vypadají', 'transakcí vypadá')} ` +
      `úplně stejně jako to, co už máš od „${other}“ (stejný typ, datum, instrument, počet kusů i cena). ` +
      'Sloučit je automaticky nemůžeme — týž obchod může být opravdu na dvou účtech. Jestli jde o duplicitu ' +
      '(typicky obchod zadaný ručně a později stažený i od brokera), vrať jeden z těch importů zpět ' +
      'tlačítkem v historii níž — smaže se i s transakcemi.',
  );
}

/**
 * Táž událost brokera podruhé, jen s jinými čísly (viz `dedupeTransactions`).
 *
 * Neukládá se — dvě verze téhož nákupu by zdvojily držbu i nabývací cenu
 * a pozdější prodej by se FIFO spároval s lotem, který nikdy neexistoval.
 * Uživatel se to ale musí dozvědět: čísla se liší a my si necháváme ta dřív
 * uložená.
 */
/** Od kolika shod se místo hlášky na každou událost vypíše jedna souhrnná. */
const MAX_RESTATED_WARNINGS = 5;

const restatedWarnings = (restated: Transaction[], broker: string): RowIssue[] => {
  if (restated.length === 0) return [];
  // Degiro: řádek z Account.csv pod týmž id (síť `hasRowFingerprintId`) je
  // typicky výplata, kterou novější výpis přeúčtoval (R-07k) — tam platí
  // uložená verze a rada „vrať starší import“ by smazala správná čísla.
  const advice = broker === 'degiro'
    ? 'U Degira to bývá výplata, kterou broker později přeúčtoval (americký REIT po skončení roku) — ' +
      'uložená verze pochází z novějšího výpisu a platí, nic dělat nemusíš. Jinak jde o řádek, který ' +
      'starší verze Danera četla jinak: pak vrať starší import zpět tlačítkem v historii níž ' +
      '(smaže se i s transakcemi) a nahraj výpis znovu.'
    : brokerCorrectsEvents(broker)
    ? 'Tenhle broker záznamy zpětně opravuje (třeba přeúčtuje sraženou daň) a z ručně nahraného ' +
      'souboru nepoznáme, která verze je novější. Je-li novější tenhle výpis, vrať starší import ' +
      'zpět tlačítkem v historii níž (smaže se i s transakcemi) a nahraj výpis znovu; ' +
      'u napojeného účtu se oprava propíše sama při další synchronizaci.'
    : 'Typicky jde o zaokrouhlení: tentýž obchod uvádí broker v jedné sekci výpisu přesně ' +
      'a v jiné zaokrouhleně. Když si myslíš, že jde o opravu obchodu, vrať starší import zpět ' +
      'tlačítkem v historii níž (smaže se i s transakcemi) a nahraj výpis znovu.';
  // Desítky stejných hlášek jsou šum, ne informace: po změně parseru (eToro od
  // 13. 10. 2026 bere ceny v USD ze sloupců Amount a Profit) se o haléř liší
  // každá dřív uložená pozice z překrývajícího se výpisu.
  if (restated.length > MAX_RESTATED_WARNINGS) {
    const sample = restated
      .slice(0, 3)
      .map((tx) => `„${tx.id}“`)
      .join(', ');
    return [
      {
        line: 1,
        message:
          `${restated.length} událostí z tohohle výpisu už máš uložených z dřívějška, jen s jinými čísly ` +
          `(například ${sample}) — necháváme ty původní a tyhle neukládáme (jinak by se počítaly dvakrát). ${advice}`,
      },
    ];
  }
  return restated.map((tx) => ({
    line: 1,
    message:
      `Událost „${tx.id}“ už máš uloženou z dřívějšího výpisu, jen s jinými čísly — ` +
      `necháváme tu původní a tuhle neukládáme (jinak by ses o ni v přehledu počítal dvakrát). ${advice}`,
  }));
};

/**
 * Dividenda se sraženou daní, kterou už máme uloženou se srážkou 0 (A29; viz
 * `dedupeTransactions`, pole `untaxed`).
 *
 * Starší verze parseru srážku u některých výpisů nepřečetla. Uložit dividendu
 * podruhé by zdvojilo příjem, přepsat uložený řádek potichu taky nejde —
 * sražená daň vstupuje do zápočtu a změnit ji má jen vědomý krok uživatele.
 * Proto se neukládá a uživatel dostane návod, jak srážku k dividendě dostat.
 */
const untaxedDividendWarnings = (untaxed: Transaction[]): RowIssue[] =>
  untaxed.flatMap((tx) =>
    tx.type !== 'DIVIDEND'
      ? []
      : [
          {
            line: 1,
            message:
              `Dividenda ${qty(tx.gross)} ${tx.currency} z ${czDate(tx.date)}` +
              `${tx.ticker ? ` (${tx.ticker})` : ''} je už uložená bez srážkové daně ze staršího ` +
              `importu, tenhle výpis u ní uvádí sraženou daň ${qty(tx.withholdingTax)} ${tx.currency}. ` +
              'Neukládáme ji podruhé (počítala by se dvakrát) a uložená čísla sami nepřepisujeme. ' +
              'Aby se sražená daň započítala, vrať starší import zpět tlačítkem v historii níž ' +
              '(smaže se i s transakcemi) a nahraj výpis znovu.',
          },
        ],
  );

/**
 * Dividenda s ISIN uložená jako nová, přestože uložená dvojnice bez ISIN
 * existuje (A25-R1-01; kdy to nastane, viz `dedupeTransactions`, pole
 * `ambiguous`).
 *
 * Spárovat je nesmíme — titul nejde ověřit a sloučení dvou různých výplat by
 * jednu z nich potichu smazalo z příjmů i ze sražené daně. Uložit ji mlčky
 * ale taky ne: je-li to opravdu tatáž výplata, počítá se teď dvakrát, a to
 * uživatel bez upozornění nenajde.
 *
 * Rada nesmí končit u „nahraj starší výpis znovu“ (A25-R2-01): soubor, ve
 * kterém dividenda ISIN nemá (vlastní tabulka), by ji po vrácení importu
 * uložil podruhé — uložená s ISIN a příchozí bez něj se nepárují ani nehlásí.
 * Výpis od brokera si ISIN bere z číselníku, takže ten znovu nahrát jde.
 */
const ambiguousDividendWarnings = (ambiguous: Transaction[]): RowIssue[] =>
  ambiguous.flatMap((tx) =>
    tx.type !== 'DIVIDEND'
      ? []
      : [
          {
            line: 1,
            message:
              `Dividenda ${qty(tx.gross)} ${tx.currency} z ${czDate(tx.date)}` +
              `${tx.ticker ? ` (${tx.ticker})` : ''} vypadá stejně jako dividenda, kterou už máš ` +
              'uloženou bez ISIN (kódu cenného papíru) — sedí den, částka, sražená daň i měna. ' +
              'Jestli je to tatáž výplata, s jistotou nepoznáme, takže jsme ji uložili jako novou: ' +
              'přijít o dividendu by bylo horší než ji mít dvakrát. Když jde opravdu o jednu ' +
              'a tutéž výplatu, vrať starší import zpět tlačítkem v historii níž (smaže se ' +
              'i s transakcemi). Než jeho soubor nahraješ znovu, zkontroluj, že u té dividendy ' +
              'uvádí ISIN: ve vlastní tabulce ISIN doplň, u výpisu od brokera ho bereme z číselníku ' +
              'a měnit nic nemusíš. Bez ISIN by se dividenda uložila podruhé, a to už bez upozornění.',
          },
        ],
  );

/**
 * Doplní ISIN dividendám, které už uložené jsou, jen bez něj (L14-02; párování
 * viz `dedupeTransactions`, pole `promoted`).
 *
 * Jeden UPDATE na řádek přepíše klíč, sloupec `isin` i `payload.isin` NARÁZ.
 * Příkaz je v Postgresu atomický, takže přerušení uprostřed nenechá řádek
 * s novým ISIN pod starým klíčem — ten by další nahrání výpisu už nespárovalo
 * a dividenda by se uložila podruhé. Co se nestihne, zůstane ve starém tvaru
 * a povýší se při příštím nahrání; `db.transaction()` proto není potřeba
 * (a být tu nemá, viz komentář v `importParsed`).
 *
 * Podmínky navíc jsou pojistka, ne běžná cesta: `isin IS NULL` a typ drží
 * přepis jen na řádcích, kterým ISIN opravdu chybí, a `NOT EXISTS` nenechá
 * UPDATE spadnout na primárním klíči, kdyby cílový klíč mezitím vložil souběžný
 * import. Řádek, který souběžný import stihl povýšit dřív, už starý klíč nemá
 * a UPDATE ho prostě nenajde.
 */
async function promoteStoredDividends(
  db: Db,
  userId: string,
  promoted: KeyPromotion[],
  state: ImportState,
): Promise<void> {
  for (const { from, to, isin } of promoted) {
    await db
      .update(transactions)
      .set({
        dedupeKey: to,
        isin,
        payload: sql`jsonb_set(${transactions.payload}, '{isin}', to_jsonb(${isin}::text))`,
      })
      .where(
        and(
          eq(transactions.userId, userId),
          eq(transactions.dedupeKey, from),
          eq(transactions.type, 'DIVIDEND'),
          isNull(transactions.isin),
          sql`not exists (select 1 from ${transactions} as taken where taken.user_id = ${userId} and taken.dedupe_key = ${to})`,
        ),
      );
    // Sdílený stav (sync ho nese přes celý běh) musí odpovídat databázi hned:
    // starý klíč už neexistuje a nový je obsazený.
    state.keys.delete(from);
    state.keys.add(to);
    state.bareDividends.delete(from);
  }
}

const CORRECTED_ROW_LABELS: Partial<Record<Transaction['type'], string>> = {
  BUY: 'Nákup',
  SELL: 'Prodej',
  DIVIDEND: 'Dividenda',
  INTEREST: 'Úrok',
  CORPORATE_ACTION: 'Korporátní akce',
};

const correctedRowLabel = (row: { type: string; txDate: string; isin: string | null; ticker: string | null }): string =>
  `${CORRECTED_ROW_LABELS[row.type as Transaction['type']] ?? 'Transakce'} ${row.ticker ?? row.isin ?? ''} z ${czDate(row.txDate)}`.replace(
    /\s+/g,
    ' ',
  );

/**
 * Promítne do uložených řádků to, co broker zpětně opravil nebo zrušil — jen
 * u brokerů, jejichž id je per záznam (dnes IBKR, viz `SUPERSEDING_ID_BROKERS`
 * v dedupe), a u událostí, které výpis sám označil za přeúčtované
 * (`ImportResult.supersedes`: výplata REITu u Degira, R-07k).
 *
 * Napojený účet stahuje každý den výpis za posledních 365 dní. Dividenda,
 * které broker po měsících přeúčtoval srážkovou daň, se v něm objeví s jinými
 * čísly a obsahový dedupe ji uložil VEDLE té původní; obchod stornovaný až po
 * první synchronizaci zůstal v databázi napořád, protože parser vyřazuje
 * originál jen z téhož výpisu.
 *
 * Opravený řádek (`superseded`) se PŘEPISUJE na místě jedním UPDATE: zůstane
 * ve své původní dávce, takže vrácení novějšího importu ho nesmaže, a mezi
 * starou a novou verzí není okamžik, kdy by neexistovala žádná. Zrušený
 * (`retracted`) se maže. Hledá se podle id od brokera A typu — čísla obchodů
 * a hotovostních pohybů jsou u IBKR různé řady.
 */
async function applyBrokerCorrections(
  db: Db,
  userId: string,
  broker: string,
  superseded: Array<{ tx: Transaction; key: string }>,
  retracted: RetractedEvent[],
  state: ImportState,
): Promise<{ warnings: RowIssue[]; replaced: number; retracted: number }> {
  const outcome = { warnings: [] as RowIssue[], replaced: 0, retracted: 0 };
  const brokerId = sql<string>`${transactions.payload} ->> 'id'`;
  const described = {
    type: transactions.type,
    txDate: transactions.txDate,
    isin: transactions.isin,
    ticker: sql<string | null>`${transactions.payload} ->> 'ticker'`,
  };

  for (const { tx, key } of superseded) {
    const sameEvent = and(
      eq(transactions.userId, userId),
      eq(transactions.broker, broker),
      eq(transactions.type, tx.type),
      sql`${brokerId} = ${tx.id}`,
    );
    // Účet synchronizovaný před 13. 10. 2026 může tutéž událost držet dvakrát
    // (originál a opravenou kopii vedle sebe — přesně ta vada, kterou tohle
    // řeší). Přepis by oběma řádkům dal týž klíč a spadl na primárním klíči,
    // takže se nadbytečné kopie napřed odstraní a přepíše se jediná.
    const copies = await db
      .select({ dedupeKey: transactions.dedupeKey })
      .from(transactions)
      .where(sameEvent)
      .orderBy(transactions.dedupeKey);
    const extraKeys = copies.slice(1).map((row) => row.dedupeKey);
    if (extraKeys.length > 0) {
      await db
        .delete(transactions)
        .where(and(eq(transactions.userId, userId), inArray(transactions.dedupeKey, extraKeys)));
      for (const extra of extraKeys) {
        state.keys.delete(extra);
        state.bareDividends.delete(extra);
      }
      outcome.retracted += extraKeys.length;
    }
    const updated = await db
      .update(transactions)
      .set({
        dedupeKey: key,
        txDate: txDate(tx),
        isin: 'isin' in tx ? (tx.isin ?? null) : null,
        payload: JSON.parse(JSON.stringify(tx)) as unknown,
      })
      .where(
        and(
          eq(transactions.userId, userId),
          eq(transactions.broker, broker),
          eq(transactions.type, tx.type),
          sql`${brokerId} = ${tx.id}`,
          // cílový klíč mezitím vložil souběžný import → přepis by spadl na PK
          sql`not exists (select 1 from ${transactions} as taken where taken.user_id = ${userId} and taken.dedupe_key = ${key})`,
        ),
      )
      .returning(described);
    // starý klíč ve sdíleném stavu zůstane do konce běhu; vadí jen tomu, kdo by
    // v témže běhu přinesl přesně původní čísla — a ta by byla zase stará
    for (const row of updated) {
      state.keys.add(key);
      outcome.replaced += 1;
      outcome.warnings.push({
        line: 1,
        message: `${correctedRowLabel(row)}: broker tenhle záznam zpětně opravil, takže jsme uloženou verzi přepsali čísly z dnešního výpisu.`,
      });
    }
  }

  // Výpis jmenuje zrušené události každý den znovu; ptát se databáze má smysl
  // jen na ty, které podle stavu uložené opravdu jsou.
  const stored = retracted.filter((event) =>
    event.types.some((type) => state.brokerIds.has(brokerIdKey(broker, { type, id: event.id }))),
  );
  for (const event of stored) {
    const removed = await db
      .delete(transactions)
      .where(
        and(
          eq(transactions.userId, userId),
          eq(transactions.broker, broker),
          inArray(transactions.type, event.types),
          sql`${brokerId} = ${event.id}`,
        ),
      )
      .returning({ ...described, dedupeKey: transactions.dedupeKey });
    for (const row of removed) {
      state.keys.delete(row.dedupeKey);
      state.bareDividends.delete(row.dedupeKey);
      state.brokerIds.delete(brokerIdKey(broker, { type: row.type, id: event.id }));
      outcome.retracted += 1;
      outcome.warnings.push({
        line: 1,
        message: `${correctedRowLabel(row)}: broker tenhle záznam zrušil, takže jsme ho z dřívějšího importu odstranili.`,
      });
    }
  }
  return outcome;
}

/**
 * Uložení už naparsovaného výsledku (sdílí ruční upload i API sync).
 * `existing` (volitelné) ušetří opakovaný select při dávkových importech —
 * funkce do předaného stavu DOPLŇUJE klíče i id nově uložených transakcí.
 */
export async function importParsed(
  db: Db,
  userId: string,
  filename: string,
  parsed: ImportResult,
  existing?: ImportState,
  extras: {
    unmapped?: UnmappedSymbol[];
    unrecognized?: boolean;
    /** Výpis je stažený teď od brokera, tedy novější než uložená data (viz `DedupeOptions`). */
    newerThanStored?: boolean;
    /** Otisk nahraného souboru (jen ruční nahrání) — viz `StoredIssues.fileHash`. */
    fileHash?: string;
    /** Symboly, kterým import doplnil ISIN z vestavěného číselníku. */
    filled?: FilledInstrument[];
  } = {},
): Promise<ImportSummary> {
  const state = existing ?? (await loadImportState(db, userId));
  const { fresh, duplicates, restated, superseded, promoted, ambiguous, untaxed } = dedupeTransactions(
    parsed.broker,
    parsed.transactions,
    state.keys,
    state.brokerIds,
    state.bareDividends,
    {
      newerThanStored: extras.newerThanStored === true,
      supersedingIds: new Set(parsed.supersedes ?? []),
    },
  );
  const unmapped = extras.unmapped ?? [];
  // Volající má poslední slovo (`false` u selhání, za které nemůžeme); jinak
  // rozhoduje výsledek — parser bez jediné transakce a jen s chybami.
  // Výjimka: když si parser řekl o ISIN, výpisu ROZUMĚL a čeká jen na číselník.
  // Schovat ho jako nepřečtený by uživateli vedle formuláře číselníku tvrdilo
  // „na zpracování pracujeme“ a doimport by na něm navždy končil bez výsledku.
  const unrecognized =
    extras.unrecognized ?? (producedNothing(parsed) && unmapped.length === 0);
  const partiallyRead = !unrecognized && parsed.errors.some((error) => error.unknownRow);
  const crossBroker = [
    ...crossBrokerMatches(parsed.broker, fresh, state.keys),
    ...(await ibkrTwoSourcesWarning(db, userId, parsed.broker, fresh)),
  ];
  // před zápisem dávky: počet varování v ní má být úplný
  const outdated = await applyBrokerCorrections(
    db,
    userId,
    parsed.broker,
    superseded,
    (parsed.retracted ?? []).filter(
      (event) => !event.onlyFromNewerStatement || extras.newerThanStored === true,
    ),
    state,
  );
  const warnings = [
    ...parsed.warnings,
    ...outdated.warnings,
    ...restatedWarnings(restated, parsed.broker),
    ...ambiguousDividendWarnings(ambiguous),
    ...untaxedDividendWarnings(untaxed),
  ];

  const batchId = crypto.randomUUID();
  // klíče nově uložených řádků — do sdíleného stavu se propíšou až po zápisu
  const storedKeys: Array<{ key: string; brokerId: string; bareTicker?: string | null }> = [];

  /*
   * Pořadí zápisů je tady BEZPEČNOSTNÍ prvek, ne libovůle (K5-08).
   *
   * Do 31. 8. 2026 se nejdřív ukládaly transakce a teprve pak řádek dávky.
   * Pád spojení mezi obojím tak nechal transakce BEZ dávky: uživatel je neviděl
   * v historii a vrátit je nešlo (`undoImportAction` maže podle existujícího
   * řádku dávky), do daně se přesto počítaly (`lib/portfolio.ts` čte
   * `transactions` bez vazby na dávky) — a protože je dedupe obsahový, opakované
   * nahrání téhož výpisu hlásilo „0 nových, samé duplicity“. Nespravilo se to
   * tedy ani samo. Naměřeno na zabitém spojení: 2 transakce, 0 dávek.
   *
   * Dnes je pořadí obrácené: NEJDŘÍV dávka, pak transakce, nakonec oprava počtů.
   * Ať se import přeruší kdekoli, každá uložená transakce má svou dávku —
   * je vidět v historii a jde vrátit. Po přerušení navíc dávka počty nadhodnotí
   * (uloží se plán), což je bezpečný směr: uživatel ji vidí, vrátí a nahraje
   * znovu; podhodnocený počet by naopak schoval data, která v součtu daně jsou.
   *
   * ⚠️ Proč ne `db.transaction()`, jak navrhoval audit: postgres.js 3.4.9 posílá
   * po pádu spojení ROLLBACK do REZERVOVANÉHO (už zavřeného) spojení a spadne
   * v `setImmediate` na `socket.write` nad `null` — tedy NEODCHYTITELNOU výjimkou
   * mimo náš stack (3/3 reprodukce na ostrém Postgresu, `pg_terminate_backend`).
   * Vyměnit osiřelé transakce za pád celého procesu při každém výpadku databáze
   * není zlepšení. Transakce navíc mění zámkový profil: souběžné nahrání téhož
   * výpisu dnes rozhodne `onConflictDoNothing` okamžitě, v transakci by druhý
   * čekal na commit prvního.
   *
   * Mimo tuhle posloupnost zůstává `loadImportState` (čtení) a `logAudit`
   * (až po úspěšném zápisu, viz níž) — u obojího je podstatné, že to platí
   * stejně na PGlite (jedno spojení) i na produkčním poolu.
   */
  await db.insert(importBatches).values({
    id: batchId,
    userId,
    broker: parsed.broker,
    filename,
    added: fresh.length,
    duplicates,
    errorCount: parsed.errors.length,
    skippedCount: parsed.skipped.length,
    warningCount: warnings.length,
    issues: capStoredIssues({
      errors: parsed.errors,
      skipped: parsed.skipped,
      warnings,
      unmapped,
      crossBroker,
      ...(extras.fileHash ? { fileHash: extras.fileHash } : {}),
      ...(extras.filled?.length ? { filled: extras.filled } : {}),
      partiallyRead,
    }),
  });

  // onConflictDoNothing: souběžný sync/upload se stejnými klíči nesmí shodit
  // celou dávku na PK violation — duplicitní řádky se tiše přeskočí a reálný
  // počet vložených jde z returning (in-memory dedupe je jen optimalizace)
  let actuallyAdded = 0;
  try {
    await promoteStoredDividends(db, userId, promoted, state);
    for (const part of chunk(fresh, 500)) {
      const inserted = await db
        .insert(transactions)
        .values(
          part.map(({ tx, key }) => {
            storedKeys.push({
              key,
              brokerId: brokerIdKey(parsed.broker, tx),
              ...(tx.type === 'DIVIDEND' && !tx.isin ? { bareTicker: tx.ticker ?? null } : {}),
            });
            return {
              userId,
              dedupeKey: key,
              batchId,
              broker: parsed.broker,
              type: tx.type,
              txDate: txDate(tx),
              isin: 'isin' in tx ? (tx.isin ?? null) : null,
              // Decimal má toJSON → serializace na stringy; engine rehydratuje Zodem
              payload: JSON.parse(JSON.stringify(tx)) as unknown,
            };
          }),
        )
        .onConflictDoNothing()
        .returning({ dedupeKey: transactions.dedupeKey });
      actuallyAdded += inserted.length;
    }
  } catch (error) {
    // Nic se neuložilo → dávka nemá co dokládat a v historii by z ní zbyl jen
    // prázdný řádek navíc vedle chybové dávky, kterou zapíše `runIsolated`.
    // Uklidit ji smíme JEN v tomhle případě: kdyby už nějaká transakce prošla
    // (příkaz v Postgresu je atomický, takže projdou celé dávky po 500),
    // smazáním dávky bychom osiřelé řádky sami vyrobili.
    if (actuallyAdded === 0) {
      await db
        .delete(importBatches)
        .where(eq(importBatches.id, batchId))
        .catch((cleanupError: unknown) => {
          logEvent('error', 'import.batch_cleanup_failed', {
            batchId,
            error: errorText(cleanupError),
          });
        });
    }
    throw error;
  }

  // Skutečné počty se od plánu liší jen při souběhu (onConflictDoNothing), ale
  // psát je musíme vždy — dávka je to jediné, co o importu uživateli zbyde.
  if (actuallyAdded !== fresh.length) {
    await db
      .update(importBatches)
      .set({ added: actuallyAdded, duplicates: duplicates + (fresh.length - actuallyAdded) })
      .where(eq(importBatches.id, batchId));
  }

  // Až po zápisu: sdílený stav si sync nese přes celý běh, takže klíče uložené
  // před neúspěchem by dalšímu roku vydávaly nezapsané transakce za duplicity.
  for (const { key, brokerId, bareTicker } of storedKeys) {
    state.keys.add(key);
    state.brokerIds.add(brokerId);
    if (bareTicker !== undefined) state.bareDividends.set(key, bareTicker);
  }

  // audit až PO úspěšném insertu a se skutečně přidaným počtem — dřívější zápis
  // před insertem lhal při pádu i při souběhu (in-memory dedupe vs. DB)
  const { logAudit } = await import('@/lib/audit');
  // přepis už uložených řádků (doplněný ISIN dividendy) musí být dohledatelný
  const promotedNote =
    promoted.length > 0 ? `, ISIN doplněn u uložených dividend: ${promoted.length}` : '';
  const outdatedNote =
    outdated.replaced + outdated.retracted > 0
      ? `, opraveno brokerem: ${outdated.replaced}, zrušeno brokerem: ${outdated.retracted}`
      : '';
  await logAudit(
    db,
    userId,
    'IMPORT',
    `${filename} (${parsed.broker}): ${actuallyAdded} nových${promotedNote}${outdatedNote}`,
  );

  return {
    batchId,
    broker: parsed.broker,
    filename,
    added: actuallyAdded,
    duplicates: duplicates + (fresh.length - actuallyAdded),
    errors: parsed.errors,
    skipped: parsed.skipped,
    warnings,
    unmapped,
    crossBroker,
    filled: extras.filled ?? [],
    ...(unrecognized ? { unrecognized: true } : {}),
    ...(partiallyRead ? { partiallyRead: true } : {}),
  };
}

/**
 * Import jednoho souboru z dávky, který NESMÍ shodit ostatní (F-3-7).
 *
 * Nahrání víc souborů najednou jelo v prostém `for … await importFile(…)` bez
 * try/catch: poškozený druhý soubor tak zabil celou akci — první zůstal uložený,
 * třetí se vůbec nezpracoval a uživatel dostal generický error boundary bez
 * jediné informace o tom, co se stalo a s čím.
 *
 * Selhání se proto zapíše jako dávka s chybou (UI ji vypíše u seznamu importů)
 * a zbytek souborů pokračuje. Když selže i zápis té dávky, chyba propadne dál —
 * to už je výpadek databáze, ne vada jednoho souboru.
 *
 * Je to zároveň JEDINÁ cesta ručního nahrání, takže tady se schovává originál
 * výpisu, který jsme nepřečetli celý (`lib/failed-imports.ts`) — bez toho se
 * soubor, na kterém jsme si vylámali zuby, zahodí a formát se nemá podle čeho
 * doplnit.
 */
export async function importFileIsolated(
  db: Db,
  userId: string,
  filename: string,
  data: ArrayBuffer,
): Promise<ImportSummary> {
  const summary = await runIsolated(db, userId, filename, data);
  if (!summary.unrecognized && !summary.partiallyRead) return summary;
  const { keepUnreadStatement } = await import('@/lib/failed-imports');
  const caseId = await keepUnreadStatement(db, {
    userId,
    summary,
    filename,
    data,
    fallbackReason: 'Formát souboru nepoznáváme.',
  });
  return caseId === null ? summary : { ...summary, keptForReview: true };
}

async function runIsolated(
  db: Db,
  userId: string,
  filename: string,
  data: ArrayBuffer,
): Promise<ImportSummary> {
  try {
    return await importFile(db, userId, filename, data);
  } catch (error) {
    logEvent('error', 'import.file_failed', { filename, error: errorText(error) });
    const fromDb = isDatabaseError(error);
    const failed = emptyResult('neznámý formát');
    failed.errors.push({
      line: 1,
      // O tom, že si soubor necháváme, mluví JEN panel v historii — ten se
      // ukáže, jen když se opravdu uložil. Slíbit to tady natvrdo by lhalo
      // uživateli, kterému úschovu odmítl strop případů nebo velikost souboru.
      // A radit „stáhni ho od brokera znovu“ u výpadku databáze je taky lež:
      // se souborem není nic v nepořádku a nové stažení nepomůže (K5-08).
      message: fromDb
        ? 'Soubor se nepodařilo uložit — na naší straně selhala databáze. ' +
          'Se souborem nic není, zkus ho nahrát znovu za chvíli.'
        : 'Soubor se nepodařilo zpracovat — nejspíš je poškozený nebo neúplně stažený. ' +
          'Stáhni ho od brokera znovu.',
    });
    // Výjimka v PARSERU je podezřelá vždycky: buď je soubor rozbitý, nebo se
    // parser dusí na něčem, co v něm dřív nebylo. Výpadek DATABÁZE ale o formátu
    // neříká nic (K5-08) — schovat kvůli němu originál by znamenalo falešný
    // poplach provozovateli, zbytečně uschovaný cizí výpis (a tedy i osobní
    // údaje navíc) a uživateli hlášku „soubor je nejspíš poškozený“ o souboru,
    // který umíme přečíst.
    return importParsed(db, userId, filename, failed, undefined, { unrecognized: !fromDb });
  }
}
