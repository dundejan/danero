import { Decimal, d, TransactionSchema } from '@danero/shared';
import { cleanNumber, isValidIsoDate, normalizeHeader, parseCsv } from '../csv';
import { fnv1a64 } from '../dedupe';
import { emptyResult, type ImportResult } from '../types';

export const SWISSQUOTE_BROKER = 'swissquote';

/**
 * Parser Swissquote CSV výpisu transakcí (středníkový oddělovač).
 *
 * Dva doložené tvary: EN 13 sloupců (Date;Order #;Transaction;…;Currency)
 * a DE 15 sloupců (Datum;Auftrag #;Transaktionen;…;Währung Nettobetrag;…;Währung).
 * Sloupce se mapují VÝHRADNĚ podle názvů (normalizeHeader + fuzzy tolerance
 * na rozbité přehlásky z Latin-1 dekódování) — NE pozičně: DE má 15 sloupců
 * a 13. sloupec existuje ve dvou variantách názvu.
 *
 * Měna transakce: EN sloupec „Currency“; DE „Währung Nettobetrag“ (prosté
 * „Währung“ je měna subúčtu — tu nepoužíváme).
 *
 * Parser bere už DEKÓDOVANÝ text — dekódování (Latin-1 fallback) řeší service.
 */

/* ── Hlavičky (EN/DE, mapování podle názvů) ──────────────────────────────── */

interface FieldSpec {
  /** Přesné názvy po normalizeHeader. */
  names: readonly string[];
  /** Tolerance na rozbité přehlásky („StÃ¼ckpreis“ → „sta¼ckpreis“). */
  fuzzy?: (normalizedHeader: string) => boolean;
}

const FIELDS = {
  date: { names: ['date', 'datum'] },
  transaction: { names: ['transaction', 'transaktionen'] },
  symbol: { names: ['symbol'] },
  name: { names: ['name'] },
  isin: { names: ['isin'] },
  quantity: { names: ['quantity', 'anzahl'] },
  unitPrice: { names: ['unit price', 'stuckpreis'], fuzzy: (h) => /^st.{0,2}ckpreis$/.test(h) },
  costs: { names: ['costs', 'kosten'] },
  netAmount: { names: ['net amount', 'nettobetrag'] },
  // Měna TRANSAKCE ve vlastním sloupci (výpis s 15 sloupci). Třináctisloupcový
  // výpis ji má v prostém „Currency“ / „Währung“ — viz `PLAIN_CURRENCY`.
  currency: {
    names: ['net amount currency', 'wahrung nettobetrag'],
    fuzzy: (h) => /^w.{0,2}hrung nettobetrag$/.test(h),
  },
  // hodnoty těchhle dvou sloupců parser nečte — slouží jen k poznání výpisu
  // (OWN_FIELDS); ID řádku se z čísla objednávky záměrně neskládá
  order: { names: ['order #', 'auftrag #'] },
  accruedInterest: { names: ['accrued interest', 'aufgelaufene zinsen'] },
} as const satisfies Record<string, FieldSpec>;

type Field = keyof typeof FIELDS;

/**
 * Výpis má čtyři podoby hlavičky (EN i DE, 13 nebo 15 sloupců) a prosté
 * „Currency“ / „Währung“ v nich znamená dvě různé věci:
 *
 *  - ve 13 sloupcích je to měna transakce,
 *  - v 15 sloupcích měna ÚČTU — měnu částky tam nese „Net Amount currency“ /
 *    „Währung Nettobetrag“ a částku v měně účtu vlastní sloupec
 *    (`ACCOUNT_AMOUNT_HEADER`). S měnou účtu by se prodej v USD na účtu v CHF
 *    uložil v CHF, bez jediné chyby.
 *
 * Prosté „Currency“ se proto bere jen tam, kde sloupec s částkou v měně účtu
 * není. Když ho výpis má a sloupec s měnou částky chybí (přejmenovali ho),
 * je to chybějící povinný sloupec, ne důvod sáhnout po měně účtu.
 */
const PLAIN_CURRENCY: FieldSpec = {
  names: ['currency', 'wahrung'],
  fuzzy: (h) => /^w.{0,2}hrung$/.test(h),
};
const ACCOUNT_AMOUNT_HEADER = /account currency|des kontos/;

/** Najde sloupec podle přesných názvů (po normalizeHeader), pak fuzzy predikátem. */
function findColumn(normalizedHeaders: string[], spec: FieldSpec): number {
  for (const name of spec.names) {
    const i = normalizedHeaders.indexOf(name);
    if (i >= 0) return i;
  }
  if (spec.fuzzy) {
    const i = normalizedHeaders.findIndex((h) => h !== '' && spec.fuzzy!(h));
    if (i >= 0) return i;
  }
  return -1;
}

/**
 * Sloupce, bez kterých parser výpis nepřečte: den, typ transakce, čistá částka
 * a měna řádku — a „Costs“. Ten jako jediný z ostatních chybí POTICHU: nese
 * poplatek obchodu (součást výdajů, R-05b) a sraženou daň u dividend a úroků
 * (R-07f), a prázdná buňka je u obojího platná hodnota „nic se neúčtovalo“.
 * Výpis s přejmenovaným sloupcem by se tak uložil bez jediné chyby s nákupy
 * bez poplatků a s čistým úrokem bez sražené daně. Bez „Unit price“, „ISIN“
 * nebo „Quantity“ naproti tomu spadne každý řádek, který je potřebuje.
 */
const REQUIRED_FIELDS = ['date', 'transaction', 'netAmount', 'currency', 'costs'] as const;

/**
 * Sloupce vlastní výpisu Swissquote. Povinné sloupce jsou to nejobecnější,
 * co účetní výpis může mít („Date“, „Transaction“, „Net Amount“, „Currency“,
 * „Costs“), takže samy o sobě Swissquote od cizího středníkového výpisu
 * neodliší — ten by prošel jako „Swissquote, 0 chyb“ a nikdo by se o novém
 * formátu nedozvěděl. Doložené exporty (EN i DE) mají všechny čtyři vlastní;
 * chceme `MIN_OWN_FIELDS` z nich, aby jeden přejmenovaný nebo vypuštěný
 * sloupec, který parser nečte („Order #“, L2b-06), import neshodil, a jediný
 * takový sloupec („Costs“ má kdekdo) nestačil.
 *
 * „Costs“ je tu i mezi povinnými záměrně: poznávací pravidlo o tom, jestli se
 * sloupec smí ztratit, nerozhoduje — to říká jen `REQUIRED_FIELDS`.
 */
const OWN_FIELDS = ['order', 'unitPrice', 'costs', 'accruedInterest'] as const;
const MIN_OWN_FIELDS = 2;

/** Pozice všech známých sloupců v hlavičce (−1 = chybí). */
function resolveColumns(headers: string[]): Record<Field, number> {
  const normalizedHeaders = headers.map(normalizeHeader);
  const col = Object.fromEntries(
    (Object.keys(FIELDS) as Field[]).map((field) => [field, findColumn(normalizedHeaders, FIELDS[field])]),
  ) as Record<Field, number>;
  // měna transakce v prostém „Currency“ jen u výpisu se 13 sloupci
  const hasAccountAmount = normalizedHeaders.some((header) => ACCOUNT_AMOUNT_HEADER.test(header));
  if (col.currency < 0 && !hasAccountAmount) {
    col.currency = findColumn(normalizedHeaders, PLAIN_CURRENCY);
  }
  return col;
}

/**
 * Co o hlavičce víme — JEDINÝ výpočet pro sniffer i pro kontrolu hlavičky
 * v parseru. Obě místa se liší jen tím, kolik chybějících povinných sloupců
 * snesou (parser žádný, sniffer jeden), takže sniffer nemůže chtít víc než parser.
 */
function inspectHeader(headers: string[]): {
  col: Record<Field, number>;
  /** Které povinné sloupce chybí — prázdné pole = parser řádky přečte. */
  missingRequired: Array<(typeof REQUIRED_FIELDS)[number]>;
  /** Nese hlavička dost sloupců vlastních Swissquote? */
  looksOwn: boolean;
} {
  const col = resolveColumns(headers);
  return {
    col,
    missingRequired: REQUIRED_FIELDS.filter((field) => col[field] < 0),
    looksOwn: OWN_FIELDS.filter((field) => col[field] >= 0).length >= MIN_OWN_FIELDS,
  };
}

/* ── Čísla a datumy ──────────────────────────────────────────────────────── */

/**
 * Swissquote čísla mají desetinnou tečku; defenzivně stripujeme apostrofy
 * (švýcarské tisícové oddělovače „1'234.56“) a tisícové čárky (cleanNumber).
 */
function parseSqNumber(value: string): Decimal | null {
  const cleaned = cleanNumber(value.replace(/['’]/g, ''));
  return /^-?\d+(\.\d+)?$/.test(cleaned) ? d(cleaned) : null;
}

/** „10-08-2022 15:30:02“ (DD-MM-YYYY) → ISO; neexistující kalendářní den → null. */
function toIsoDate(value: string): string | null {
  const match = /^(\d{2})-(\d{2})-(\d{4})/.exec(value.trim());
  if (!match) return null;
  const iso = `${match[3]}-${match[2]}-${match[1]}`;
  return isValidIsoDate(iso) ? iso : null;
}

/* ── Klasifikace typu transakce (EN/DE slovník) ──────────────────────────── */

const CAPITAL_GAIN_NOTE = (instrument: string): string =>
  `„Capital Gain“ ${instrument}: výplata z titulu, kterou Swissquote vede vedle dividendy a bez švýcarské srážky — bývá to výplata z kapitálových rezerv, tedy vrácení části vkladu. Ve výchozím nastavení ji daníme jako dividendu (§ 8) a čerpá limit 50 000 Kč, protože je to bezpečnější výklad; přepnout to jde v Nastavení u „Vratka kapitálu“ (R-07h).`;

type SqKind =
  | { kind: 'BUY' }
  | { kind: 'SELL' }
  | { kind: 'DIVIDEND'; returnOfCapital?: true }
  | { kind: 'FEE' }
  | { kind: 'INTEREST' }
  | { kind: 'INTEREST_DEBIT' }
  | { kind: 'SKIP'; reason: string }
  | { kind: 'WARN_SKIP' }
  | { kind: 'UNKNOWN' };

/** Peněžní pohyby bez daňového dopadu — vědomě mimo import, bez varování. */
const SKIP_TYPES = new Map<string, string>([
  ['payment', 'vklad hotovosti'],
  ['zahlung', 'vklad hotovosti'],
  ['paying out', 'výběr hotovosti'],
  ['auszahlung', 'výběr hotovosti'],
  ['debit', 'interní peněžní pohyb'],
  ['credit', 'interní peněžní pohyb'],
  ['forex credit', 'FX konverze'],
  ['forex-gutschrift', 'FX konverze'],
  ['forex debit', 'FX konverze'],
  ['forex-belastung', 'FX konverze'],
  ['fx credit comp.', 'FX konverze'],
  ['fx-gutschrift comp.', 'FX konverze'],
  ['fx debit comp.', 'FX konverze'],
  ['fx-belastung comp.', 'FX konverze'],
  ['tax statement', 'poplatek za daňový výpis se nebere jako výdaj automaticky'],
  ['fees tax statement', 'poplatek za daňový výpis se nebere jako výdaj automaticky'],
]);

/** Typy, které zatím neumíme zaúčtovat automaticky → warning + skip. */
const WARN_SKIP_TYPES = new Set([
  'spin off',
  'interne titelumbuchung',
  'berichtigung',
  // EN protějšek „Rückzahlung“ (zrušený fond, splatný dluhopis)
  'redemption',
  // pohyby kusů bez peněz: štěpení (pár řádků starý/nový ISIN) a příchozí převod
  'split',
  'titeleingang',
]);

function classify(normalized: string): SqKind {
  if (normalized === 'buy' || normalized === 'kauf') return { kind: 'BUY' };
  if (normalized === 'sell' || normalized === 'verkauf') return { kind: 'SELL' };
  if (normalized === 'dividend' || normalized === 'dividende') return { kind: 'DIVIDEND' };
  // „Capital Gain“ je výplata z titulu připsaná vedle dividendy (týž den,
  // bez srážky). Do 13. 10. 2026 se přeskakovala a příjem v dani chyběl.
  // Typ zůstává anglicky i v německém exportu.
  if (normalized === 'capital gain') return { kind: 'DIVIDEND', returnOfCapital: true };
  if (
    normalized === 'custody fees' ||
    normalized === 'spesen' ||
    /^depotgeb.{0,2}hren$/.test(normalized) ||
    /^berichtigung b.{0,2}rsengeb\.?$/.test(normalized)
  ) {
    return { kind: 'FEE' };
  }
  // debetní úrok dřív než obecné „zinsen“
  if (normalized === 'zinsen auf belastungen') return { kind: 'INTEREST_DEBIT' };
  if (
    normalized === 'interests' ||
    normalized === 'zins' ||
    normalized === 'zinsen' ||
    normalized === 'zinsen auf einlagen'
  ) {
    return { kind: 'INTEREST' };
  }
  const skipReason = SKIP_TYPES.get(normalized);
  if (skipReason !== undefined) return { kind: 'SKIP', reason: skipReason };
  if (/^verg.{0,2}tung$/.test(normalized)) return { kind: 'SKIP', reason: 'vklad hotovosti' };
  if (WARN_SKIP_TYPES.has(normalized) || /^r.{0,2}ckzahlung$/.test(normalized)) {
    return { kind: 'WARN_SKIP' };
  }
  return { kind: 'UNKNOWN' };
}

/* ── Autodetekce ─────────────────────────────────────────────────────────── */

/**
 * Kolik povinných sloupců smí hlavičce chybět, aby ji sniffer ještě poslal
 * parseru. Jeden: přejmenuje-li Swissquote „Currency“, „Net Amount“ nebo
 * „Costs“, má uživatel číst větu parseru, KTERÝ sloupec chybí — obecné
 * „formát nepoznáváme“ vypíše jen prvních pár sloupců a viníka na konci
 * hlavičky ani neukáže.
 * Dva chybějící už nejsou přejmenování, ale jiný soubor.
 */
const SNIFF_MISSING_REQUIRED_TOLERANCE = 1;

/**
 * Detekce Swissquote CSV: první řádek se středníky nese aspoň dva sloupce
 * vlastní Swissquote (`OWN_FIELDS`) a z povinných (`REQUIRED_FIELDS` — den, typ
 * transakce, čistá částka, měna, náklady) chybí nejvýš jeden.
 *
 * Sniffer je podmnožina parseru: obojí počítá `inspectHeader` a parser chce
 * totéž, jen bez tolerance. Co parser přečte, to sem projde (i bez „Order #“);
 * co sem projde a parser nepřečte, tomu parser řekne, který sloupec chybí.
 *
 * Cizí středníkový výpis jen s obecnými sloupci sem neprojde — skončí jako
 * nepoznaný formát s vypsanou hlavičkou a uschová se (failed_imports), místo
 * aby se tiše připsal Swissquote. Středníkové Degiro nemá „Transaction“ ani
 * „Net Amount“ a v autodetekci se navíc ptá dřív.
 */
export function sniffSwissquoteCsv(text: string): boolean {
  if (text.trim() === '') return false;
  const newline = text.indexOf('\n');
  const firstLine = newline === -1 ? text : text.slice(0, newline);
  if (!firstLine.includes(';')) return false;
  const { looksOwn, missingRequired } = inspectHeader(parseCsv(firstLine, ';').headers);
  return looksOwn && missingRequired.length <= SNIFF_MISSING_REQUIRED_TOLERANCE;
}

/* ── Parser ──────────────────────────────────────────────────────────────── */

export function parseSwissquoteCsv(text: string): ImportResult {
  const result = emptyResult(SWISSQUOTE_BROKER);
  // prázdný soubor = prázdné období, ne chyba formátu (konzistentně s T212)
  if (text.trim() === '') return result;

  const { headers, rows } = parseCsv(text, ';');
  const { col, missingRequired, looksOwn } = inspectHeader(headers);

  if (missingRequired.length > 0 || !looksOwn) {
    const namesOf = (fields: readonly Field[]): string =>
      fields
        .map((f) =>
          (f === 'currency' ? [...FIELDS[f].names, ...PLAIN_CURRENCY.names] : FIELDS[f].names).join('/'),
        )
        .join(', ');
    // chybějící povinný sloupec je konkrétnější zpráva, proto má přednost
    const reason =
      missingRequired.length > 0
        ? `chybí sloupce ${namesOf(missingRequired)}`
        : `z vlastních sloupců Swissquote (${namesOf(OWN_FIELDS)}) v něm nejsou aspoň dva`;
    result.errors.push({
      line: 1,
      message: `Soubor nevypadá jako Swissquote export — ${reason}. Nalezené sloupce: ${headers
        .filter((h) => h !== '')
        .join(', ')}`,
    });
    return result;
  }

  // stabilní obsahová ID z celého řádku (NE z Order # — částečné exekuce ho sdílejí);
  // identické řádky rozliší pořadový suffix -2, -3…
  const idOccurrences = new Map<string, number>();
  const contentId = (row: string[]): string => {
    const base = `sq-${fnv1a64(row.join(';'))}`;
    const seen = (idOccurrences.get(base) ?? 0) + 1;
    idOccurrences.set(base, seen);
    return seen === 1 ? base : `${base}-${seen}`;
  };

  const push = (line: number, raw: string, candidate: Record<string, unknown>): void => {
    try {
      result.transactions.push(TransactionSchema.parse(candidate));
    } catch (error) {
      result.errors.push({
        line,
        message: `Řádek se nepodařilo zpracovat: ${error instanceof Error ? error.message : String(error)}`,
        raw,
      });
    }
  };

  rows.forEach((row, rowIndex) => {
    const line = rowIndex + 2; // 1 = hlavička
    if (row.every((cell) => cell.trim() === '')) return;
    const raw = row.join(';');
    const cellAt = (field: Field): string => {
      const index = col[field];
      return index >= 0 ? (row[index] ?? '').trim() : '';
    };

    const transactionRaw = cellAt('transaction');
    const classified = classify(normalizeHeader(transactionRaw));

    if (classified.kind === 'SKIP') {
      result.skipped.push({
        line,
        message: `„${transactionRaw}“: ${classified.reason} — pro daňový výpočet není potřeba.`,
      });
      return;
    }
    if (classified.kind === 'WARN_SKIP') {
      result.warnings.push({
        line,
        message: `Operaci „${transactionRaw}“ zatím neumíme zaúčtovat automaticky — řádek přeskočen, zkontroluj a případně doplň ručně (univerzální šablona).`,
        raw,
      });
      return;
    }
    if (classified.kind === 'UNKNOWN') {
      result.errors.push({
        line,
        message: `Neznámý typ transakce „${transactionRaw}“ — nahlaš nám ho, doplníme podporu.`,
        raw,
        unknownRow: true,
      });
      return;
    }

    const date = toIsoDate(cellAt('date'));
    if (!date) {
      result.errors.push({
        line,
        message: `Neplatné datum „${cellAt('date')}“ (očekáván formát DD-MM-YYYY HH:MM:SS).`,
        raw,
      });
      return;
    }

    const rawCurrency = cellAt('currency').toUpperCase();
    // GBX = pence sterling → GBP, ceny i částky /100
    const isGbx = rawCurrency === 'GBX';
    const currency = isGbx ? 'GBP' : rawCurrency;
    const toGbp = (v: Decimal): Decimal => (isGbx ? v.div(100) : v);

    const netAmount = parseSqNumber(cellAt('netAmount'));
    const unitPrice = parseSqNumber(cellAt('unitPrice'));
    const costs = parseSqNumber(cellAt('costs'));

    switch (classified.kind) {
      case 'BUY':
      case 'SELL': {
        const isin = cellAt('isin');
        const quantity = parseSqNumber(cellAt('quantity'));
        if (isin === '' || !quantity || quantity.lte(0) || !unitPrice || unitPrice.lt(0)) {
          result.errors.push({
            line,
            message: 'Obchodu chybí ISIN, počet kusů nebo cena — řádek nelze zpracovat.',
            raw,
          });
          return;
        }
        const fee =
          costs && costs.gt(0) ? { amount: toGbp(costs).toString(), currency } : undefined;
        push(line, raw, {
          type: classified.kind,
          id: contentId(row),
          isin,
          ticker: cellAt('symbol') || undefined,
          name: cellAt('name') || undefined,
          quantity: quantity.toString(),
          pricePerShare: toGbp(unitPrice).toString(),
          currency,
          fee,
          tradeDate: date,
        });
        return;
      }
      case 'DIVIDEND': {
        // Doloženo (MEDIUM): Quantity je u dividend 1.0 a Unit price nese
        // CELOU částku. Kdyby reálný export poslal cenu za kus (Quantity > 1),
        // vzalo by se Unit price samotné a dividenda by se tiše podhodnotila —
        // proto se brutto křížem ověřuje proti Net Amount pro obě čtení.
        if (!unitPrice || unitPrice.lte(0)) {
          result.errors.push({
            line,
            message: `Dividenda ${cellAt('symbol') || cellAt('isin')}: chybí kladná částka (Unit price).`,
            raw,
          });
          return;
        }
        const dividendQty = parseSqNumber(cellAt('quantity'));
        const grossCandidates =
          dividendQty && dividendQty.gt(1)
            ? [unitPrice.mul(dividendQty), unitPrice]
            : [unitPrice];
        const matches = (a: Decimal, b: Decimal): boolean => a.minus(b).abs().lte('0.01');
        // vyber brutto, které sedí na |Net| = brutto − Costs (srážka), nebo
        // |Net| = brutto (bez srážky); bez shody konzervativně brutto = |Net|
        let gross: Decimal | null = null;
        let withholding = d(0);
        for (const candidate of grossCandidates) {
          if (netAmount && costs && costs.gt(0) && matches(netAmount.abs(), candidate.minus(costs))) {
            gross = candidate;
            withholding = costs;
            break;
          }
          if (netAmount && matches(netAmount.abs(), candidate)) {
            gross = candidate;
            break;
          }
        }
        if (gross === null) {
          if (netAmount && netAmount.gt(0)) {
            gross = netAmount;
            result.warnings.push({
              line,
              message: `Dividenda ${cellAt('symbol') || cellAt('isin')}: částky na řádku nejdou dohromady (Unit price × kusy vs. Net Amount) — bereme připsanou částku bez srážky, zkontroluj výpis dividend.`,
            });
          } else {
            gross = unitPrice;
          }
        }
        // Costs > 0 bez role srážky: připsalo se celé brutto, náklad zůstal
        // nevysvětlený — uživatel má vědět, že se srážka nepočítá
        if (withholding.eq(0) && costs && costs.gt(0)) {
          result.warnings.push({
            line,
            message: `Dividenda ${cellAt('symbol') || cellAt('isin')}: náklady ${costs.toString()} ${currency} nesedí na rozdíl brutto−netto, srážkovou daň proto nepočítáme — zkontroluj výpis dividend.`,
          });
        }
        push(line, raw, {
          type: 'DIVIDEND',
          id: contentId(row),
          isin: cellAt('isin') || undefined,
          ticker: cellAt('symbol') || undefined,
          gross: toGbp(gross).toString(),
          currency,
          withholdingTax: toGbp(withholding).toString(),
          ...(classified.returnOfCapital ? { returnOfCapital: true } : {}),
          date,
        });
        if (classified.returnOfCapital) {
          result.warnings.push({
            line,
            message: CAPITAL_GAIN_NOTE(cellAt('symbol') || cellAt('isin')),
          });
        }
        return;
      }
      case 'FEE': {
        if (!netAmount) {
          result.errors.push({ line, message: `Poplatek „${transactionRaw}“: chybí částka.`, raw });
          return;
        }
        push(line, raw, {
          type: 'FEE',
          id: contentId(row),
          amount: toGbp(netAmount.abs()).toString(),
          currency,
          date,
          note: transactionRaw,
        });
        return;
      }
      case 'INTEREST': {
        if (!netAmount) {
          result.errors.push({ line, message: `Úrok „${transactionRaw}“: chybí částka.`, raw });
          return;
        }
        if (netAmount.lte(0)) {
          result.skipped.push({
            line,
            message: `Záporný úrok ${netAmount.toString()} ${currency} („${transactionRaw}“) — debetní úrok do § 8 nevstupuje, přeskočeno.`,
            raw,
          });
          return;
        }
        // Sloupec Costs nese u úroků švýcarskou srážkovou daň (Verrechnungssteuer,
        // 35 %) — stejně jako u dividend. Dokud se ignoroval, uložil se jen čistý
        // úrok: podhodnocený příjem podle § 8 a zahozený nárok na zápočet (R-07f).
        //
        // Brát ho za srážku ale smíme JEN když sedí na rozklad brutto = netto +
        // Costs, tj. když Unit price (brutto) tomu odpovídá — přesně tak to dělá
        // i dividendová větev výš. Bez toho ověření by obyčejný poplatek v Costs
        // nafoukl příjem § 8 a ještě vyrobil zápočet daně, kterou nikdo nesrazil.
        const chargedCosts = costs && costs.gt(0) ? costs : d(0);
        const reconciles =
          chargedCosts.gt(0) &&
          unitPrice !== null &&
          unitPrice.gt(0) &&
          netAmount.plus(chargedCosts).minus(unitPrice).abs().lte('0.01');
        const withholding = reconciles ? chargedCosts : d(0);
        if (chargedCosts.gt(0) && !reconciles) {
          result.warnings.push({
            line,
            message: `Úrok „${transactionRaw}“: sloupec Costs (${chargedCosts.toString()} ${currency}) nesedí na rozdíl brutto−netto, sraženou daň proto nepočítáme — když šlo o srážku, doplň ji přes univerzální šablonu.`,
          });
        }
        push(line, raw, {
          type: 'INTEREST',
          id: contentId(row),
          amount: toGbp(netAmount.plus(withholding)).toString(),
          currency,
          date,
          ...(withholding.gt(0) ? { withholdingTax: toGbp(withholding).toString() } : {}),
        });
        return;
      }
      case 'INTEREST_DEBIT': {
        result.skipped.push({
          line,
          message: `„${transactionRaw}“: debetní úrok (úrok z čerpání) — do § 8 nevstupuje, přeskočeno.`,
          raw,
        });
        return;
      }
    }
  });

  return result;
}
