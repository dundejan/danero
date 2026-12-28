import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { auditLog, importBatches } from '@/db/schema';
import { printableSample } from '@danero/importers';
import {
  batchPartiallyRead,
  caseOverview,
  deleteCase,
  loadOpenCase,
  moveCaseToBatch,
  resolveCase,
  type FailedImportCase,
} from '@/lib/failed-imports';
import { plural } from '@/lib/format';
import { importFile, type ImportSummary } from '@/lib/import-service';
import { errorText } from '@/lib/log';

/**
 * Akce provozovatele nad nepřečteným výpisem: doimportovat, uzavřít jako
 * nečitelný, smazat na žádost uživatele.
 *
 * Vlastní modul, ne součást `lib/failed-imports.ts`: `retryCase` potřebuje
 * `lib/import-service.ts` a ten si naopak sahá pro `keepFailedUpload` — v jednom
 * souboru by z toho byl kruh. Druhý důvod je testovatelnost: dokud tohle bydlelo
 * ve `scripts/failed-imports.ts`, nemohl na to sáhnout jediný test.
 *
 * Každá funkce vrací výsledek, ne text — hlášky skládá CLI. Výjimkou je
 * `formatCaseListing`, protože o tom, co z cizího textu smí na terminál, se
 * nesmí rozhodovat až v CLI, kam žádný test nedosáhne.
 */

/** „0 kB“ vypadá jako prázdný soubor, a to je jiná diagnóza. */
const fileSize = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} kB`;

/**
 * Cizí text na jeden řádek, bez řídicích znaků, zkrácený a zřetelně
 * v uvozovkách. Uvozovky uvnitř textu se mění na obyčejné — jinak by si
 * cizí text citaci sám uzavřel a za ni připsal, co chce. Pryč jdou i
 * formátovací znaky Unicode (`\p{Cf}`: obrácení směru textu, nulová šířka)
 * a oddělovače řádku a odstavce — `printableSample` bere jen řídicí znaky
 * C0/C1, a tyhle umí výpis v terminálu přeskládat nebo zalomit.
 */
export const quoted = (value: string, max: number): string =>
  `«${printableSample(value.replace(/[«»]/gu, '"').replace(/[\p{Cf}\p{Zl}\p{Zp}]+/gu, ' '), max)}»`;

/**
 * Případ, jak ho vypíše `failed-imports list`.
 *
 * Název souboru, platformu, poznámku, důvod (ten cituje hlavičku souboru)
 * i adresu účtu napsal cizí člověk. Bez očištění by řídicí znaky ANSI
 * v terminálu část výpisu skryly nebo přepsaly a nový řádek v názvu souboru
 * by vyrobil podvržený řádek „uživatel:“. Výpis navíc čte agent skillu `/vypis`, který
 * smí commitnout a nasadit — cizí text proto stojí v uvozovkách jako citace,
 * ne jako pokračování výpisu (bezpečnostní revize 15. 10. 2026).
 */
export function formatCaseListing(item: FailedImportCase & { email: string }): string {
  return [
    `${item.id}  ${item.createdAt.toISOString().slice(0, 16).replace('T', ' ')}`,
    `  soubor:    ${quoted(item.filename, 200)} (${fileSize(item.byteSize)})`,
    `  uživatel:  ${quoted(item.email, 320)}`,
    `  platforma: ${item.reportedPlatform ? quoted(item.reportedPlatform, 120) : '— (uživatel nenahlásil)'}`,
    ...(item.reportedNote ? [`  poznámka:  ${quoted(item.reportedNote, 500)}`] : []),
    `  důvod:     ${quoted(item.reason, 1000)}`,
  ].join('\n');
}

/** Co provozovatel vidí po `dump`: proč soubor máme a co k němu uživatel napsal. */
export function formatCaseReport(
  item: Pick<FailedImportCase, 'reason' | 'reportedPlatform' | 'reportedNote'>,
): string {
  const reported = [item.reportedPlatform, item.reportedNote].filter((value) => value !== null);
  return [
    `Důvod:   ${quoted(item.reason, 2000)}`,
    `Hlásil:  ${reported.map((value) => quoted(value, 500)).join(' ') || '—'}`,
  ].join('\n');
}

/** Výsledek doimportu. Hláška parseru cituje buňky výpisu, symboly jsou z něj celé. */
export function formatRetryResult(
  caseId: string,
  result: Extract<RetryResult, { outcome: 'unresolved' | 'fixed' }>,
): string {
  if (result.outcome === 'unresolved') {
    const state = result.unrecognized
      ? 'pořád nepoznáváme'
      : result.added > 0
        ? `uloženo ${result.added} nových, ale zbývá řádek, který neznáme (případ zůstal otevřený, e-mail neodešel)`
        : 'projde, ale nic nového z něj nevypadlo';
    return `${caseId}: ${state} — ${result.reason === null ? 'bez hlášky' : quoted(result.reason, 2000)}`;
  }
  const { summary } = result;
  const symbols = summary.unmapped.map((item) => item.symbol).join(', ');
  return [
    `${caseId}: hotovo — ${summary.added} nových, ${summary.duplicates} duplicit, ` +
      `${summary.errors.length} chyb. Uživateli (${quoted(result.email, 320)}) odešel e-mail.`,
    ...(summary.unmapped.length > 0
      ? [
          `  Titulů bez ISIN: ${summary.unmapped.length} (${quoted(symbols, 1000)})` +
            ' — výpis se nenačetl celý; e-mail uživateli říká, ať je doplní a nahraje ho znovu.',
        ]
      : []),
  ].join('\n');
}

/**
 * Chyba nástroje na jeden řádek, i s příčinou. Celý objekt se nevypisuje:
 * chyba databáze v sobě nese parametry dotazu, tedy i obsah cizího výpisu —
 * `errorText` je z hlášky uřízne.
 */
export function formatToolError(error: unknown): string {
  const cause =
    error instanceof Error && error.cause instanceof Error
      ? ` (příčina: ${quoted(errorText(error.cause), 500)})`
      : '';
  return `${quoted(errorText(error), 500)}${cause}`;
}

export type RetryResult =
  | { outcome: 'missing' }
  | { outcome: 'closed'; status: string }
  /**
   * Soubor pořád nepřečteme celý (nebo z něj nic nevypadlo) — případ zůstává
   * otevřený. `added` = kolik transakcí se přesto uložilo.
   */
  | { outcome: 'unresolved'; unrecognized: boolean; added: number; reason: string | null }
  | { outcome: 'fixed'; email: string; summary: ImportSummary };

export type RejectResult =
  | { outcome: 'missing' }
  | { outcome: 'closed'; status: string }
  | { outcome: 'rejected'; email: string };

export type DeleteResult =
  | { outcome: 'missing' }
  | { outcome: 'deleted'; filename: string; email: string };

/** Detail, který k importu zapisuje `importParsed` — musí sedět DOSLOVA. */
const auditDetail = (filename: string, summary: ImportSummary): string =>
  `${filename} (${summary.broker}): ${summary.added} nových`;

/**
 * Po neúspěšném pokusu uklidí stopu, kterou v uživatelově auditu nechal
 * provozovatel — a jenom ji.
 *
 * Maže se JEDEN, ten nejnovější řádek. Původní podmínka brala všechny řádky
 * s týmž detailem, a ten detail (`vypis.csv (fio): 0 nových`) má i uživatelovo
 * VLASTNÍ nahrání téhož souboru: naměřeno ve 4. auditu, že po jednom `retry`
 * zmizely dva záznamy a uživateli se ztratila stopa z jeho vlastního auditu
 * (K6a-13). Čas jako filtr nepomůže — `retry-all` běží dlouho a okno by sebralo
 * import, který si uživatel mezitím nahrál sám.
 */
async function removeRetryAuditEntry(
  db: Db,
  userId: string,
  detail: string,
): Promise<void> {
  const [latest] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.userId, userId), eq(auditLog.type, 'IMPORT'), eq(auditLog.detail, detail)))
    // shodné `created_at` na milisekundu není v praxi k rozeznání, takže
    // druhotné řazení podle id drží výběr aspoň deterministický
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(1);
  if (!latest) return;
  await db.delete(auditLog).where(eq(auditLog.id, latest.id));
}

/**
 * Co po doimportu zbývá na uživateli — odstavec do e-mailu, nebo `null`, když
 * je opravdu hotovo.
 *
 * Zpráva „je naimportovaný, dělat už nemusíš nic“ se dřív posílala vždy,
 * jakmile se uložila jediná transakce. Jenže výpis bez ISIN (XTB, Fio…) uloží
 * jen část a zbytek čeká na číselník — a protože se uzavřením případu maže
 * uschovaný originál, musí ho pak uživatel nahrát sám. Totéž platí pro řádky,
 * které skončily chybou: provozovatel je viděl až ve výpisu nástroje, PO
 * odeslání e-mailu.
 */
function followUpNote(summary: ImportSummary): string | null {
  const { unmapped, errors } = summary;
  // shodu s jiným zdrojem počítáme taky: kdo si chybějící řádek mezitím dopsal
  // šablonou, má ho teď dvakrát a jinak by se to nedozvěděl
  const notices = summary.warnings.length + summary.crossBroker.length;
  if (unmapped.length > 0) {
    const missing = unmapped.some((item) => item.needsCurrency)
      ? 'ISIN (mezinárodní kód cenného papíru) ani měnu, ve které se obchodují'
      : 'ISIN (mezinárodní kód cenného papíru)';
    return (
      `Výpis ale u ${unmapped.length} ${plural(unmapped.length, 'titulu', 'titulů', 'titulů')} ` +
      `neuvádí ${missing}, a bez toho z něj nenačteme všechno. ` +
      'Doplň to na stránce Zdroje dat — stačí jednou, Danero si tituly zapamatuje — a nahraj výpis znovu.'
    );
  }
  if (errors.length > 0) {
    return (
      `Nepodařilo se ale načíst ${errors.length} ${plural(errors.length, 'řádek', 'řádky', 'řádků')} výpisu — ` +
      'které a proč, uvidíš u tohohle importu na stránce Zdroje dat.'
    );
  }
  if (notices > 0) {
    return `K importu máme ${notices} upozornění — přečti si je u něj na stránce Zdroje dat.`;
  }
  return null;
}

/**
 * Zkusí případ naimportovat znovu (typicky po opravě parseru).
 *
 * Jde přes `importFile`, ne `importFileIsolated`: to druhé při neúspěchu
 * schová soubor ZNOVU a případ přepíše na právě vzniklou dávku — panel by
 * uživateli přeskočil na záznam, který sám nenahrál. Neúspěšný pokus tady po
 * sobě uklidí i tu prázdnou dávku, takže v historii uživatele nezůstane nic.
 *
 * Dokud je ve výpisu řádek, který neznáme, případ se neuzavře: uzavřením se
 * maže originál a uživateli odchází „hotovo“. Co se přitom načíst podařilo,
 * se uloží a případ se přestěhuje k nové dávce.
 *
 * `note` je vzkaz provozovatele o tom, co má uživatel ještě udělat (třeba
 * „nahraj report za celou historii účtu“) — přidá se za to, co si import
 * o zbývající práci zjistí sám.
 */
export async function retryCase(db: Db, caseId: string, note?: string): Promise<RetryResult> {
  const item = await loadOpenCase(db, caseId);
  if (!item) return closedOrMissing(db, caseId);

  const summary = await importFile(db, item.userId, item.filename, item.data);
  const nothingImported = summary.added === 0 && summary.duplicates === 0;
  // Výpis, kde VŠECHNO čeká na číselník, je přečtený: dávka nese seznam titulů
  // k doplnění a bez ní by se o ně stránka importu uživatele nikdy nezeptala.
  const waitingForSymbols = summary.unmapped.length > 0;
  const unknownRow = summary.errors.find((error) => error.unknownRow);
  // Číselník k doplnění drží dávku jen napoprvé: částečně přečtený výpis o něj
  // říká už ve své dávce a každý další pokus by přidal prázdný import navíc.
  const newlyWaiting = waitingForSymbols && !(await batchPartiallyRead(db, item.batchId));
  if (unknownRow && (summary.added > 0 || newlyWaiting)) {
    await moveCaseToBatch(db, caseId, summary.batchId);
    return {
      outcome: 'unresolved',
      unrecognized: false,
      added: summary.added,
      reason: unknownRow.message,
    };
  }
  if (summary.unrecognized || unknownRow || (nothingImported && !waitingForSymbols)) {
    await db.delete(importBatches).where(eq(importBatches.id, summary.batchId));
    // `importParsed` zapíše audit ke KAŽDÉMU importu, i k tomuhle neúspěšnému,
    // takže by uživateli v Nastavení zbyl řádek „Import výpisu“ o souboru,
    // který sám nenahrál.
    await removeRetryAuditEntry(db, item.userId, auditDetail(item.filename, summary));
    return {
      outcome: 'unresolved',
      unrecognized: summary.unrecognized === true,
      added: 0,
      reason: (unknownRow ?? summary.errors[0])?.message ?? null,
    };
  }
  await resolveCase(db, caseId, {
    status: 'fixed',
    batchId: summary.batchId,
    added: summary.added,
    followUp: followUpNote(summary),
    ...(note?.trim() ? { note: note.trim() } : {}),
  });
  return { outcome: 'fixed', email: item.email, summary };
}

/** Uzavře případ jako nečitelný — uživateli o tom odejde e-mail s vysvětlením. */
export async function rejectCase(db: Db, caseId: string, note: string): Promise<RejectResult> {
  const item = await loadOpenCase(db, caseId);
  if (!item) return closedOrMissing(db, caseId);
  await resolveCase(db, caseId, { status: 'rejected', note });
  return { outcome: 'rejected', email: item.email };
}

/** Výmaz na žádost uživatele. E-mail se neposílá — uživatel o to sám požádal. */
export async function eraseCase(db: Db, caseId: string): Promise<DeleteResult> {
  const overview = await caseOverview(db, caseId);
  if (!overview) return { outcome: 'missing' };
  await deleteCase(db, caseId);
  return { outcome: 'deleted', filename: overview.filename, email: overview.email };
}

/** Rozliší „takový případ není" od „je zavřený" — bez toho je hláška k ničemu. */
async function closedOrMissing(
  db: Db,
  caseId: string,
): Promise<{ outcome: 'missing' } | { outcome: 'closed'; status: string }> {
  const overview = await caseOverview(db, caseId);
  return overview ? { outcome: 'closed', status: overview.status } : { outcome: 'missing' };
}
