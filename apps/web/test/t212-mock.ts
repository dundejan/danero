/**
 * Sdílený mock T212 API pro testy syncu a background jobů. Data: test/t212-data.mjs.
 *
 * Zná JEN cesty a tvary z dnešní dokumentace (OpenAPI specifikace
 * docs.trading212.com, stav 13. 10. 2026). Starší cesty, na kterých klient
 * běžel dřív, tu schválně nejsou: mock, který by je obsluhoval dál, by zakryl
 * den, kdy je broker vypne. Zálohu na starší cestu zkouší `api.test.ts`.
 */
import { ACCOUNT_SUMMARY, csvByYear, CSV_HEADER, INSTRUMENTS, POSITIONS } from './t212-data.mjs';

export const CSV_BY_YEAR = csvByYear('EOFSYNC');

export const MOCK_CREDENTIALS = JSON.stringify({
  keyId: 'key-id-123',
  secret: 'mock-secret-456789',
});

/** Mock T212 API: exporty per rok (rok čteme z těla requestu), pozice pro rekonciliaci. */
export function makeMockFetch(
  options: {
    rejectBasicAuth?: boolean;
    failExports?: boolean;
    /** Výpadek generování exportů: každý rok se stáhne jako ÚPLNĚ prázdný soubor. */
    emptyExports?: boolean;
    /** Účet u brokera nedrží žádnou pozici (nově založený účet). */
    emptyPortfolio?: boolean;
    /**
     * Broker vrátí pozice v jiném tvaru, než čekáme (obalené do objektu).
     * Naměřený následek: `TypeError: positions is not iterable` doputoval
     * uživateli do UI jako text chyby syncu (K5-09).
     */
    malformedPortfolio?: boolean;
    /** Data vydá jen za tyhle roky (neúplná historie — ostatní roky prázdné). */
    onlyYears?: number[];
    /**
     * Přenos exportu se u těchto let přerušil hned za hlavičkou — přijde CSV
     * hlavička bez jediného datového řádku (B4-1). Prázdný rok tohle NENÍ:
     * ten posílá T212 jako úplně prázdný soubor.
     */
    truncatedYears?: number[];
    /**
     * Roky, u kterých broker vrátí hlavičku, kterou NEUMÍME přečíst (přesně
     * takhle vypadal přejmenovaný sloupec T212 z 9. 8. 2026). Hodnota je počet
     * bajtů výplně — nad stropem `keepFailedUpload` se případ neuschová.
     */
    unrecognizedYears?: Record<number, number>;
    /** Roky, jejichž export má navíc řádek typu, který parser nezná. */
    unknownRowYears?: number[];
    /** Roky, jejichž export se u brokera generuje donekonečna (nikdy `Finished`). */
    stuckYears?: number[];
  } = {},
) {
  const reportYears = new Map<number, number>();
  let lastReportId = 100;
  const requestedYears: number[] = [];
  const authorizations: string[] = [];

  const fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    authorizations.push(authorization);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

    if (url.endsWith('/equity/account/summary')) {
      // simulace API, které pár ID+secret přes Basic odmítá (nejednoznačná dokumentace)
      if (options.rejectBasicAuth && authorization.startsWith('Basic ')) {
        return new Response('{"message":"unauthorized"}', { status: 401 });
      }
      return json(ACCOUNT_SUMMARY);
    }
    if (url.endsWith('/equity/history/exports') && method === 'POST') {
      if (options.failExports) {
        return new Response('{"message":"forbidden"}', { status: 403 });
      }
      const body = JSON.parse(String(init?.body)) as { timeFrom: string };
      const year = Number(body.timeFrom.slice(0, 4));
      requestedYears.push(year);
      lastReportId += 1;
      reportYears.set(lastReportId, year);
      return json({ reportId: lastReportId });
    }
    if (url.endsWith('/equity/history/exports')) {
      if (options.stuckYears?.includes(reportYears.get(lastReportId) ?? -1)) {
        return json([{ reportId: lastReportId, status: 'Processing' }]);
      }
      return json([
        {
          reportId: lastReportId,
          status: 'Finished',
          downloadLink: `https://downloads.t212.test/${lastReportId}.csv`,
        },
      ]);
    }
    const download = /downloads\.t212\.test\/(\d+)\.csv/.exec(url);
    if (download) {
      const year = reportYears.get(Number(download[1]))!;
      // useknutý přenos: hlavička dorazila, datové řádky ne (bez Content-Length
      // ho nemá co odhalit) — schválně BEZ hlavičky Content-Length
      if (options.truncatedYears?.includes(year)) {
        return new Response(CSV_HEADER, { status: 200 });
      }
      const padding = options.unrecognizedYears?.[year];
      if (padding !== undefined) {
        return new Response(
          `Sloupec A;Sloupec B;Sloupec C\n${'x'.repeat(padding)};y;z`,
          { status: 200 },
        );
      }
      const hidden = options.emptyExports || (options.onlyYears && !options.onlyYears.includes(year));
      // prázdné roky vrací T212 jako ÚPLNĚ prázdný soubor (ověřeno na reálném API)
      const unknownRow = options.unknownRowYears?.includes(year)
        ? `\nKouzelná operace,${year}-06-01 10:00:00${','.repeat(15)}ZAHADA${year}`
        : '';
      return new Response(hidden ? '' : `${CSV_BY_YEAR[year] ?? ''}${unknownRow}`, { status: 200 });
    }
    if (url.endsWith('/equity/positions')) {
      if (options.malformedPortfolio) return json({ items: [] });
      return json(options.emptyPortfolio ? [] : POSITIONS);
    }
    if (url.endsWith('/equity/metadata/instruments')) {
      return json(INSTRUMENTS);
    }
    throw new Error(`Mock nezná URL: ${method} ${url}`);
  }) as typeof fetch;

  return { fetchImpl, requestedYears, authorizations };
}
