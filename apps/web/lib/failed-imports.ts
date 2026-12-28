import { createHash } from 'node:crypto';
import { firstLine, printableSample } from '@danero/importers';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '@/db';
import { failedImports, importBatches, user } from '@/db/schema';
import { isSyncBatchFilename, syncedStatementKey } from '@/lib/broker-sync';
import {
  alertRecipient,
  failedImportAlertEmail,
  failedImportResolvedEmail,
  resolveEmailSender,
} from '@/lib/email';
import { isPartiallyRead, type StoredIssues } from '@/lib/import-issues';
import type { ImportSummary } from '@/lib/import-service';
import { errorText, logEvent } from '@/lib/log';
import { checkRateLimit } from '@/lib/rate-limit';

/**
 * Nepřečtené výpisy — originál si necháme, ať jde formát doplnit.
 *
 * Podpora brokerů vznikla proti fixturám a proti jednomu reálnému účtu. Co
 * doopravdy chodí ostatním, se pozná až z jejich souborů — a ty se do 13. 8. 2026
 * zahazovaly: uživatel dostal „Formát souboru nepoznáváme“ a tím to skončilo.
 * Nepoznaná hlavička není výjimka, takže o ní nevěděl ani log.
 *
 * Ukládá se **jen podmnožina selhání** — ta, kde může být vada na naší straně
 * (rozhoduje o tom příznak `unrecognized` v `lib/import-service.ts`). Prázdný
 * soubor ani PDF si neschováváme: tam je hláška návodná a chyba je jinde.
 *
 * Od 28. 12. 2026 sem patří i výpis přečtený JEN ZČÁSTI (`partiallyRead`):
 * parser ho načetl, ale narazil na typ řádku, který nezná. Do té doby hláška
 * „nahlaš nám ho“ spoléhala na to, že uživatel napíše sám. Jiné chyby (vadné
 * datum, chybějící ISIN, vědomě nepodporovaný převod) důvodem k úschově nejsou.
 */

/**
 * Kolik otevřených případů z RUČNÍHO nahrání unese jeden uživatel. Soubor smí mít 4 MB
 * (`MAX_FILE_BYTES`), takže strop drží i nejhorší případ pod ~20 MB — a víc
 * než pět různých nečitelných výpisů stejně znamená, že je problém jinde.
 */
export const MAX_OPEN_CASES_PER_USER = 5;

/**
 * Částečně přečtený výpis si nechá místo jen do téhle výše. Zbytek stropu patří
 * výpisům, ze kterých uživatel nemá nic — ty jsou naléhavější a nesmí je
 * vytlačit pět ročních exportů s týmž neznámým řádkem.
 */
export const MAX_OPEN_PARTIAL_CASES = 3;

/**
 * Stropy podle původu výpisu: kolik otevřených případů celkem a kolik z toho
 * smí být částečně přečtených. Synchronizace má vlastní, vyšší: Trading 212 se
 * stahuje po letech a uzavřený rok už znovu nestáhneme, takže s ručním stropem
 * by z delší historie zbyly jen tři roky. Opakovat se tytéž výpisy nemůžou
 * (`syncedStatementCase`).
 */
const CASE_CAPS = {
  upload: { all: MAX_OPEN_CASES_PER_USER, partial: MAX_OPEN_PARTIAL_CASES },
  sync: { all: 15, partial: 12 },
} as const;

/**
 * Kolik různých hlášek o neznámých řádcích se uloží do důvodu případu. Podle
 * důvodu se pozná, co už provozovatel ví, takže ho nekrátit na pár prvních —
 * do e-mailu jde jen začátek (`MAX_ALERT_REASON_CHARS`).
 */
const MAX_REASON_CAUSES = 100;
const MAX_ALERT_REASON_CHARS = 1500;

/**
 * Strop velikosti schovávaného souboru.
 *
 * Ruční nahrání je omezené na 4 MB už formulářem, ale export stažený z API
 * brokera je, co broker pošle — a base64 z něj udělá o třetinu víc v jediném
 * řádku. Nad tímhle se soubor neschová (v logu je proč): dvacetimegový výpis
 * v databázi neopraví formát o nic líp než hlášení bez souboru.
 */
const MAX_KEPT_BYTES = 8 * 1024 * 1024;

/** Kolik znaků hlavičky posíláme do upozornění (obsah souboru NIKDY). */
const HEADER_SAMPLE_CHARS = 200;

/** Čím v upozornění začíná důvod u znovu otevřeného případu (jen e-mail, do DB nejde). */
const REOPENED_NOTICE =
  'Opakované selhání: tenhle soubor už jsme jednou přečetli a případ uzavřeli jako opravený.';

/**
 * Limity e-mailů per uživatel a den. Automatické upozornění a hlášení od
 * uživatele mají VLASTNÍ kbelík schválně: kdyby sdílely jeden, uživatel s pěti
 * nečitelnými výpisy by ho vyčerpal automatikou a jeho vlastní hlášení — tedy
 * jediná informace, která případ dělá řešitelným — by se zahodilo, zatímco UI
 * mu slibuje „ozveme se".
 */
const ALERT_LIMITS = {
  auto: { key: 'import-alert', max: 3, windowMs: 24 * 60 * 60_000 },
  // částečně přečtené nesmí vyčerpat upozornění na výpis, ze kterého nemáme nic;
  // strop drží s počtem případů — uzavřený rok T212 se znovu neozve
  partial: { key: 'import-partial-alert', max: 12, windowMs: 24 * 60 * 60_000 },
  reported: { key: 'import-report', max: 5, windowMs: 24 * 60 * 60_000 },
} as const;

export interface FailedImportCase {
  id: string;
  userId: string;
  batchId: string;
  filename: string;
  byteSize: number;
  reason: string;
  reportedPlatform: string | null;
  reportedNote: string | null;
  reportedAt: Date | null;
  /** `upload` (uživatel nahrál) nebo `sync` (stáhli jsme si sami z API brokera). */
  source: string;
  status: string;
  resolutionNote: string | null;
  resolvedBatchId: string | null;
  createdAt: Date;
}

const sha256 = (data: ArrayBuffer): string =>
  createHash('sha256').update(new Uint8Array(data)).digest('hex');

/**
 * První řádek souboru pro upozornění. Dekóduje se jako UTF-8 i u binárního
 * smetí (přejmenovaný .xls) — `printableSample` řídicí znaky vyhodí, takže se
 * hlavička nemůže obtisknout do e-mailu syrová.
 */
function headerSample(data: ArrayBuffer): string {
  const text = new TextDecoder().decode(data.slice(0, 4096));
  // konec řádku hledej i u samotného `\r` (Excel pro Mac) — jinak je „hlavička“
  // celý soubor a do e-mailu by se dostaly řádky s obchody
  return printableSample(firstLine(text), HEADER_SAMPLE_CHARS);
}

/**
 * Schová nepřečtený soubor a upozorní provozovatele.
 *
 * Nikdy nevyhazuje: zachycení je doplňková služba, ne součást importu —
 * kdyby spadlo, uživatel už má dávku uloženou a hlášku zobrazenou.
 */
export async function keepFailedUpload(
  db: Db,
  args: {
    userId: string;
    batchId: string;
    filename: string;
    data: ArrayBuffer;
    reason: string;
    /** `sync` = stažené z API brokera; pak známe i platformu a nemáme se nač ptát. */
    source?: 'upload' | 'sync';
    /** Platforma, je-li známá bez ptaní (sync). */
    platform?: string;
    /** Výpis jsme načetli až na řádky, které neznáme. */
    partial?: boolean;
    /** Jednotlivé hlášky, ze kterých je `reason` složený (jinak je důvod sám). */
    causes?: readonly string[];
  },
): Promise<string | null> {
  try {
    if (args.data.byteLength > MAX_KEPT_BYTES) {
      logEvent('warn', 'failed_import.too_large', {
        filename: args.filename,
        byteSize: args.data.byteLength,
      });
      return null;
    }
    const contentHash = sha256(args.data);
    const alertKind = args.partial ? 'partial' : 'auto';
    // Strop platí jen pro NOVÝ případ. Kdyby se počítal i u souboru, který už
    // svůj OTEVŘENÝ případ má, pátý otevřený případ by zablokoval i pouhé přepnutí
    // existujícího případu na čerstvou dávku — a panel „pracujeme na tom“ by
    // uživateli visel u staršího importu než toho, který má před očima.
    const [sameContent] = await db
      .select({ id: failedImports.id, status: failedImports.status })
      .from(failedImports)
      .where(
        and(eq(failedImports.userId, args.userId), eq(failedImports.contentHash, contentHash)),
      );
    const earlier =
      sameContent || args.source !== 'sync' ? undefined : await syncedStatementCase(db, args);
    const known = sameContent ?? earlier;
    // Zamítnutý případ zůstává zavřený a TICHÝ (L14-07). Provozovatel už
    // rozhodl, že tenhle soubor nečteme, a uživateli to napsal — druhé
    // upozornění by neřeklo nic nového a panel „pracujeme na tom“ u nové dávky
    // by lhal. Vysvětlení dál visí u původního importu; stopa zůstane v logu.
    if (known?.status === 'rejected') {
      logEvent('info', 'failed_import.rejected_again', { caseId: known.id });
      return null;
    }
    if (earlier) {
      // Tentýž výpis o den později: případ zůstává jeden a nese NEJNOVĚJŠÍ
      // verzi. Ze staré by doimport nevěděl o řádcích, které přibyly potom,
      // a vrátil by obchody, které broker mezitím stornoval. Znovu se
      // provozovateli ozveme, jen když je ve výpisu něco, o čem ještě neví.
      const news =
        (earlier.partial && !args.partial) ||
        (args.causes ?? [args.reason]).some((cause) => !earlier.reason.includes(cause));
      const [moved] = await db
        .update(failedImports)
        .set({
          batchId: args.batchId,
          filename: args.filename,
          byteSize: args.data.byteLength,
          contentHash,
          content: Buffer.from(args.data).toString('base64'),
          reason: args.reason,
          // retence běží od posledního uložení; u nepřečteného výpisu od
          // `createdAt` běží i slíbená lhůta, a tu denní synchronizace posouvat nesmí
          ...(args.partial ? { createdAt: new Date() } : {}),
          ...(news ? { notifiedAt: null } : {}),
        })
        .where(and(eq(failedImports.id, earlier.id), eq(failedImports.status, 'open')))
        .returning({ id: failedImports.id, notifiedAt: failedImports.notifiedAt });
      if (!moved) return null;
      if (moved.notifiedAt === null) {
        await sendAlert(db, moved.id, headerSample(args.data), alertKind);
      }
      return moved.id;
    }
    // Znovuotevření opraveného případu (níž) soubor ukládá stejně jako nový
    // případ, takže se do stropu počítá taky.
    if (known?.status !== 'open') {
      const open = await db
        .select({ issues: importBatches.issues })
        .from(failedImports)
        .leftJoin(importBatches, eq(importBatches.id, failedImports.batchId))
        .where(
          and(
            eq(failedImports.userId, args.userId),
            eq(failedImports.status, 'open'),
            eq(failedImports.source, args.source ?? 'upload'),
          ),
        );
      const caps = CASE_CAPS[args.source ?? 'upload'];
      const openPartial = open.filter((row) => isPartiallyRead(row.issues)).length;
      if (open.length >= caps.all || (args.partial && openPartial >= caps.partial)) {
        logEvent('warn', 'failed_import.cap_reached', { userId: args.userId });
        return null;
      }
    }

    // Týž soubor podruhé je pořád JEDEN případ (klíč je otisk obsahu) — jinak
    // by opakované nahrání nasbíralo pět kopií a strop by padl na jediný výpis.
    // Případ se ale přepne na novou dávku, ať panel visí u toho importu, který
    // má uživatel před očima; uzavřený případ tudy neprojde (`setWhere`) a řeší
    // se zvlášť pod tím.
    const [saved] = await db
      .insert(failedImports)
      .values({
        id: crypto.randomUUID(),
        userId: args.userId,
        batchId: args.batchId,
        filename: args.filename,
        byteSize: args.data.byteLength,
        contentHash,
        content: Buffer.from(args.data).toString('base64'),
        reason: args.reason,
        source: args.source ?? 'upload',
        reportedPlatform: args.platform ?? null,
      })
      .onConflictDoUpdate({
        target: [failedImports.userId, failedImports.contentHash],
        set: { batchId: args.batchId, filename: args.filename, reason: args.reason },
        setWhere: eq(failedImports.status, 'open'),
      })
      .returning({ id: failedImports.id, notifiedAt: failedImports.notifiedAt });
    if (saved) {
      // upozornění na týž soubor podruhé provozovateli neposílej — ví o něm
      if (saved.notifiedAt === null) {
        await sendAlert(db, saved.id, headerSample(args.data), alertKind);
      }
      return saved.id;
    }

    // Konflikt s UZAVŘENÝM případem (L14-07). Stav `fixed` říká, že jsme tenhle
    // soubor už jednou přečetli — když se teď nepřečte znovu, parser se rozbil
    // (nebo oprava ještě není nasazená) a přesně o tom se provozovatel musí
    // dozvědět. Případ se proto otevře znovu: obsah se uzavřením smazal, takže
    // se ukládá čerstvý, panel se stěhuje k nové dávce a upozornění jde podruhé.
    // `createdAt` se posouvá s ním — retence počítá 90 dní od něj a právě
    // uschovaný soubor by jinak mohla smazat dřív, než se na něj kdo podívá.
    // Co uživatel o výpisu dopsal, zůstává: platí to dál a ptát se podruhé
    // nemáme proč. Podmínka na `fixed` drží zamítnutý případ zavřený i tehdy,
    // když se stav změnil mezi čtením nahoře a tímhle zápisem.
    const [reopened] = await db
      .update(failedImports)
      .set({
        batchId: args.batchId,
        filename: args.filename,
        content: Buffer.from(args.data).toString('base64'),
        reason: args.reason,
        source: args.source ?? 'upload',
        ...(args.platform ? { reportedPlatform: args.platform } : {}),
        status: 'open',
        resolutionNote: null,
        resolvedAt: null,
        resolvedBatchId: null,
        notifiedAt: null,
        createdAt: new Date(),
      })
      .where(
        and(
          eq(failedImports.userId, args.userId),
          eq(failedImports.contentHash, contentHash),
          eq(failedImports.status, 'fixed'),
        ),
      )
      .returning({ id: failedImports.id });
    if (!reopened) return null;

    logEvent('warn', 'failed_import.reopened', { caseId: reopened.id });
    await sendAlert(db, reopened.id, headerSample(args.data), alertKind, { reopened: true });
    return reopened.id;
  } catch (error) {
    logEvent('error', 'failed_import.keep_failed', {
      filename: args.filename,
      error: errorText(error),
    });
    return null;
  }
}

/**
 * Nechá si originál výpisu, kterému jsme nerozuměli celému nebo zčásti —
 * rozhoduje souhrn importu. Jediné místo, kde se o úschově rozhoduje: volá ho
 * ruční nahrání i obě synchronizace. Vrací id případu, nebo `null`, když si
 * soubor nenecháváme.
 */
export async function keepUnreadStatement(
  db: Db,
  args: {
    userId: string;
    summary: Pick<ImportSummary, 'batchId' | 'errors' | 'unrecognized' | 'partiallyRead'>;
    filename: string;
    data: ArrayBuffer;
    /** Důvod, když souhrn žádnou chybu nenese. */
    fallbackReason: string;
    source?: 'upload' | 'sync';
    platform?: string;
  },
): Promise<string | null> {
  const { summary, fallbackReason, ...file } = args;
  const partial = summary.partiallyRead === true;
  if (!summary.unrecognized && !partial) return null;
  // Důvod částečně přečteného výpisu jmenuje jen to, co neznáme (každé znění
  // jednou) — první chyba v pořadí bývá obyčejný vadný řádek.
  const causes = partial
    ? [
        ...new Set(summary.errors.filter((error) => error.unknownRow).map((error) => error.message)),
      ].slice(0, MAX_REASON_CAUSES)
    : [summary.errors[0]?.message ?? fallbackReason];
  return keepFailedUpload(db, {
    ...file,
    batchId: summary.batchId,
    reason: causes.join(' '),
    causes,
    partial,
  });
}

/** Je výpis téhle dávky přečtený jen zčásti? Smazaná dávka = ne. */
export async function batchPartiallyRead(db: Db, batchId: string): Promise<boolean> {
  const [batch] = await db
    .select({ issues: importBatches.issues })
    .from(importBatches)
    .where(eq(importBatches.id, batchId));
  return isPartiallyRead(batch?.issues);
}

/**
 * Přestěhuje otevřený případ k novější dávce téhož výpisu, ať o něm uživatel
 * čte u té, kterou má před očima (totéž dělá opakované nahrání souboru).
 */
export async function moveCaseToBatch(db: Db, caseId: string, batchId: string): Promise<void> {
  await db
    .update(failedImports)
    .set({ batchId })
    .where(and(eq(failedImports.id, caseId), eq(failedImports.status, 'open')));
}

/**
 * Dřívější případ téhož staženého výpisu, do kterého ten dnešní patří.
 *
 * Otisk obsahu na synchronizaci nestačí: broker posílá každý den výpis o den
 * delší (a s časem vygenerování), takže jediný neznámý řádek by každé ráno
 * založil nový případ a poslal nové upozornění, dokud by nepadl strop.
 *
 * - Otevřený případ je na výpis nejvýš jeden, ať je v něm cokoli.
 * - Zamítnutý drží ticho jen o tom, co provozovatel opravdu zamítl: nová hláška,
 *   nebo výpis, ze kterého dnes nemáme vůbec nic, je nový případ.
 * - Opravený se nepočítá — co jsme už přečetli a teď nepřečteme, je nová vada.
 */
async function syncedStatementCase(
  db: Db,
  args: {
    userId: string;
    filename: string;
    reason: string;
    causes?: readonly string[];
    partial?: boolean;
  },
): Promise<{ id: string; status: string; reason: string; partial: boolean } | undefined> {
  const rows = await db
    .select({
      id: failedImports.id,
      status: failedImports.status,
      filename: failedImports.filename,
      reason: failedImports.reason,
      issues: importBatches.issues,
    })
    .from(failedImports)
    .leftJoin(importBatches, eq(importBatches.id, failedImports.batchId))
    .where(
      and(
        eq(failedImports.userId, args.userId),
        eq(failedImports.source, 'sync'),
        inArray(failedImports.status, ['open', 'rejected']),
      ),
    )
    .orderBy(desc(failedImports.createdAt));
  const key = syncedStatementKey(args.filename);
  const causes = args.causes ?? [args.reason];
  const cases = rows
    .filter((row) => syncedStatementKey(row.filename) === key)
    .map(({ id, status, reason, issues }) => ({
      id,
      status,
      reason,
      partial: isPartiallyRead(issues),
    }));
  return (
    cases.find((item) => item.status === 'open') ??
    cases.find(
      (item) =>
        (args.partial || !item.partial) && causes.every((cause) => item.reason.includes(cause)),
    )
  );
}

/**
 * Smaže otevřené případy k výpisu, jehož import uživatel vrátil (volá
 * `undoImportBatch`). Kdo import vrátil, ten z něj nic nechce — doimport by
 * mu ho nahrál zpátky a uschovaný originál už nemá účel.
 *
 * Hledá se podle VÝPISU, ne jen podle dávky: případ se s každým dalším
 * nahráním nebo synchronizací stěhuje k novější dávce, kdežto transakce
 * zůstávají u té, která je uložila — a právě tu uživatel vrací.
 */
export async function forgetCasesOfStatement(
  db: Pick<Db, 'select' | 'delete'>,
  userId: string,
  batch: { id: string; filename: string; issues: unknown },
): Promise<void> {
  const open = await db
    .select({
      id: failedImports.id,
      batchId: failedImports.batchId,
      filename: failedImports.filename,
      source: failedImports.source,
      contentHash: failedImports.contentHash,
    })
    .from(failedImports)
    .where(and(eq(failedImports.userId, userId), eq(failedImports.status, 'open')));
  const fileHash = (batch.issues as Partial<StoredIssues> | null)?.fileHash;
  const ids = open
    .filter(
      (item) =>
        item.batchId === batch.id ||
        (fileHash !== undefined && item.contentHash === fileHash) ||
        (item.source === 'sync' &&
          isSyncBatchFilename(batch.filename) &&
          syncedStatementKey(item.filename) === syncedStatementKey(batch.filename)),
    )
    .map((item) => item.id);
  if (ids.length > 0) await db.delete(failedImports).where(inArray(failedImports.id, ids));
}

const clipReason = (reason: string): string =>
  reason.length <= MAX_ALERT_REASON_CHARS
    ? reason
    : `${reason.slice(0, MAX_ALERT_REASON_CHARS - 1)}…`;

/**
 * Upozornění provozovateli. Vlastní try/catch: nedoručený e-mail nesmí shodit
 * import ani hlášení uživatele, ale musí být vidět v logu.
 *
 * `reopened` = znovu otevřený případ (L14-07). Je to čerstvý nález, ne hlášení
 * od uživatele, i když u případu jeho dřívější hlášení zůstalo — a důvod
 * dostane větu navíc, ať je regrese v e-mailu poznat od prvního selhání.
 */
async function sendAlert(
  db: Db,
  caseId: string,
  sample: string,
  kind: keyof typeof ALERT_LIMITS,
  options: { reopened?: boolean } = {},
): Promise<void> {
  try {
    const to = alertRecipient();
    if (!to) {
      logEvent('warn', 'failed_import.no_alert_recipient', { caseId });
      return;
    }
    const [row] = await db
      .select({
        id: failedImports.id,
        userId: failedImports.userId,
        filename: failedImports.filename,
        byteSize: failedImports.byteSize,
        reason: failedImports.reason,
        reportedPlatform: failedImports.reportedPlatform,
        reportedNote: failedImports.reportedNote,
        reportedAt: failedImports.reportedAt,
        email: user.email,
      })
      .from(failedImports)
      .innerJoin(user, eq(user.id, failedImports.userId))
      .where(eq(failedImports.id, caseId));
    if (!row) return;

    const limit = ALERT_LIMITS[kind];
    if (!(await checkRateLimit(db, `${limit.key}:${row.userId}`, limit))) {
      logEvent('warn', 'failed_import.alert_rate_limited', { caseId, kind });
      return;
    }

    await resolveEmailSender()({
      to,
      ...failedImportAlertEmail({
        caseId: row.id,
        filename: row.filename,
        byteSize: row.byteSize,
        reason: clipReason(options.reopened ? `${REOPENED_NOTICE} ${row.reason}` : row.reason),
        headerSample: sample,
        userEmail: row.email,
        reportedPlatform: row.reportedPlatform,
        reportedNote: row.reportedNote,
        reported: !options.reopened && row.reportedAt !== null,
        partial: kind === 'partial',
      }),
    });
    await db
      .update(failedImports)
      .set({ notifiedAt: new Date() })
      .where(eq(failedImports.id, caseId));
  } catch (error) {
    logEvent('error', 'failed_import.alert_failed', { caseId, error: errorText(error) });
  }
}

/** Nejdelší poznámka od uživatele — delší text patří do e-mailu, ne do formuláře. */
export const MAX_NOTE_CHARS = 500;

/**
 * Uživatel doplnil, odkud výpis je. Provozovateli o tom jde druhé upozornění —
 * teprve tohle je informace, se kterou se dá formát dohledat.
 *
 * Prázdné hlášení se **neuloží**: `reportedAt` schová formulář natrvalo, takže
 * jedno omylem odeslané prázdno by uživatele připravilo o jedinou možnost, jak
 * nám tu informaci dát, a provozovateli by přišlo druhé upozornění bez jediného
 * nového údaje. Uzavřený případ se taky nehlásí — hlásit se dá jen to, co ještě
 * čeká.
 */
export type ReportOutcome = 'ok' | 'prazdne' | 'neexistuje';

export async function reportFailedImport(
  db: Db,
  userId: string,
  caseId: string,
  input: { platform: string; note: string },
): Promise<ReportOutcome> {
  const platform = input.platform.trim().slice(0, 120);
  const note = input.note.trim().slice(0, MAX_NOTE_CHARS);
  if (!platform && !note) return 'prazdne';

  const [updated] = await db
    .update(failedImports)
    .set({
      reportedPlatform: platform || null,
      reportedNote: note || null,
      reportedAt: new Date(),
    })
    .where(
      and(
        eq(failedImports.id, caseId),
        eq(failedImports.userId, userId),
        eq(failedImports.status, 'open'),
      ),
    )
    .returning({ id: failedImports.id, content: failedImports.content });
  if (!updated) return 'neexistuje';

  // `content` je `null` jen u uzavřeného případu, a ten sem přes filtr na
  // `open` neprojde — prázdná hlavička je tedy nedosažitelná pojistka
  await sendAlert(
    db,
    updated.id,
    headerSample(base64ToArrayBuffer(updated.content ?? '')),
    'reported',
  );
  return 'ok';
}

/** Sloupce případu bez obsahu souboru — ten se čte jen tam, kde je opravdu potřeba. */
const CASE_COLUMNS = {
  id: failedImports.id,
  userId: failedImports.userId,
  batchId: failedImports.batchId,
  filename: failedImports.filename,
  byteSize: failedImports.byteSize,
  reason: failedImports.reason,
  reportedPlatform: failedImports.reportedPlatform,
  reportedNote: failedImports.reportedNote,
  reportedAt: failedImports.reportedAt,
  source: failedImports.source,
  status: failedImports.status,
  resolutionNote: failedImports.resolutionNote,
  resolvedBatchId: failedImports.resolvedBatchId,
  createdAt: failedImports.createdAt,
} as const;

/**
 * Případy k dávkám, které stránka /import zrovna vypisuje.
 *
 * K6a-07: nikdy nevyhazuje — ze stejného důvodu jako `keepFailedUpload`.
 * Panel „koukneme se na to“ je doplňková služba; když se dotaz nepovede
 * (typicky nasazený kód proti databázi, kde ještě neproběhla migrace — ty se
 * v produkci pouští ručně), nesmí to sundat CELOU stránku importu na 500,
 * protože pak uživatel nevidí ani historii, ani formulář pro nahrání.
 */
export async function casesForBatches(
  db: Db,
  userId: string,
  batchIds: string[],
): Promise<Map<string, FailedImportCase>> {
  if (batchIds.length === 0) return new Map();
  try {
    const rows = await db
      .select(CASE_COLUMNS)
      .from(failedImports)
      .where(and(eq(failedImports.userId, userId), inArray(failedImports.batchId, batchIds)));
    return new Map(rows.map((row) => [row.batchId, row]));
  } catch (error) {
    logEvent('error', 'failed_import.cases_unavailable', { error: errorText(error) });
    return new Map();
  }
}

export const base64ToArrayBuffer = (value: string): ArrayBuffer => {
  const buffer = Buffer.from(value, 'base64');
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
};

/* ── Rozbor: čte a uzavírá je skript `scripts/failed-imports.ts` ──────────── */

/** Otevřené případy, nejnovější první (pro výpis v nástroji provozovatele). */
export async function listOpenCases(db: Db): Promise<Array<FailedImportCase & { email: string }>> {
  return db
    .select({ ...CASE_COLUMNS, email: user.email })
    .from(failedImports)
    .innerJoin(user, eq(user.id, failedImports.userId))
    .where(eq(failedImports.status, 'open'))
    .orderBy(desc(failedImports.createdAt));
}

/**
 * Jeden OTEVŘENÝ případ i s obsahem souboru (obsah nikam jinam nechodí).
 *
 * Filtr na `open` je tu schválně: uzavřený případ už nemá co vydat — obsah se
 * při uzavření maže (K4-05) a jakákoli další akce nad ním by uživateli poslala
 * druhý e-mail o něčem, co je dávno vyřízené (K2-05). Kdo potřebuje rozlišit
 * „neexistuje" od „je zavřený", zeptá se `caseStatus`.
 */
export async function loadOpenCase(
  db: Db,
  caseId: string,
): Promise<(FailedImportCase & { email: string; data: ArrayBuffer }) | null> {
  const [row] = await db
    .select({ ...CASE_COLUMNS, content: failedImports.content, email: user.email })
    .from(failedImports)
    .innerJoin(user, eq(user.id, failedImports.userId))
    .where(and(eq(failedImports.id, caseId), eq(failedImports.status, 'open')));
  if (!row || row.content === null) return null;
  const { content, ...rest } = row;
  return { ...rest, data: base64ToArrayBuffer(content) };
}

/**
 * Případ v jakémkoli stavu, ale bez obsahu souboru — pro hlášky nástroje
 * („neexistuje" vs. „už je zavřený") a pro smazání na žádost uživatele.
 */
export async function caseOverview(
  db: Db,
  caseId: string,
): Promise<{ status: string; filename: string; email: string } | null> {
  const [row] = await db
    .select({
      status: failedImports.status,
      filename: failedImports.filename,
      email: user.email,
    })
    .from(failedImports)
    .innerJoin(user, eq(user.id, failedImports.userId))
    .where(eq(failedImports.id, caseId));
  return row ?? null;
}

/**
 * Smaže případ i s uschovaným souborem — na žádost uživatele („napiš nám
 * a smažeme ho", /soukromi).
 *
 * Maže se celý řádek, ne jen `content`: metadata (název souboru, chybová
 * hláška, hlavička v ní) jsou taky jeho údaje a k ničemu už nejsou, když
 * soubor sám nemáme. Uživateli tím zmizí i panel „pracujeme na tom" — a to je
 * správně, protože pracovat na tom po smazání originálu opravdu nebudeme.
 * Funguje v každém stavu: žádost o výmaz se stavem případu neřídí.
 */
export async function deleteCase(db: Db, caseId: string): Promise<boolean> {
  const deleted = await db
    .delete(failedImports)
    .where(eq(failedImports.id, caseId))
    .returning({ id: failedImports.id });
  return deleted.length > 0;
}

/**
 * Uzavře OTEVŘENÝ případ a dá o tom vědět uživateli.
 *
 * E-mail jde PŘÍMO, ne přes digest `api/cron/notify` — ten se řídí přepínači
 * v Nastavení, takže kdo má hlídací e-maily vypnuté, výsledek vlastního
 * nahrání by se nikdy nedozvěděl.
 * Právě proto se uzavírá jen to, co je otevřené: bez podmínky na `status`
 * poslal druhý `reject` (i `retry` nad případem ve stavu `fixed`) uživateli
 * druhou zprávu o témž výpisu — naměřeno ve 4. auditu (K2-05).
 *
 * Obsah souboru se přitom maže. Uschovaný originál měl jediný účel — doplnit
 * formát — a ten je uzavřením případu vyčerpaný; čekat s ním na 90denní
 * retenci by bylo držení cizí obchodní historie bez důvodu (čl. 5 odst. 1
 * písm. e GDPR, K4-05). Platí to i pro `rejected`: uživateli jsme právě
 * napsali, že výpis číst neumíme a ať stáhne jiný export, takže se k souboru
 * už nevrátíme. Kdo ho ještě potřebuje k rozboru, ať si ho napřed uloží
 * příkazem `dump`.
 *
 * `followUp` (co import nedotáhl sám — tituly bez ISIN, nepřečtené řádky) jde
 * JEN do e-mailu. Na stránce importu by jako uložená poznámka visel i poté,
 * co uživatel tituly doplní; tam ho zastupuje živý formulář číselníku a výpis
 * chyb u dávky. `note` je vzkaz provozovatele a ukládá se.
 */
export async function resolveCase(
  db: Db,
  caseId: string,
  outcome: {
    status: 'fixed' | 'rejected';
    note?: string;
    batchId?: string;
    added?: number;
    followUp?: string | null;
  },
): Promise<boolean> {
  const [row] = await db
    .update(failedImports)
    .set({
      status: outcome.status,
      resolutionNote: outcome.note ?? null,
      resolvedBatchId: outcome.batchId ?? null,
      resolvedAt: new Date(),
      content: null,
    })
    .where(and(eq(failedImports.id, caseId), eq(failedImports.status, 'open')))
    .returning({
      id: failedImports.id,
      filename: failedImports.filename,
      userId: failedImports.userId,
      batchId: failedImports.batchId,
    });
  if (!row) return false;

  const [target] = await db.select({ email: user.email }).from(user).where(eq(user.id, row.userId));
  if (!target) return true;
  const partial = await batchPartiallyRead(db, row.batchId);

  await resolveEmailSender()({
    to: target.email,
    ...failedImportResolvedEmail({
      filename: row.filename,
      outcome: outcome.status,
      added: outcome.added,
      note: [outcome.followUp, outcome.note].filter(Boolean).join('\n\n'),
      partial,
    }),
  });
  return true;
}
