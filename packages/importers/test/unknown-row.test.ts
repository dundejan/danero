import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseTrading212Csv } from '../src';

/**
 * Příznak `unknownRow` rozhoduje, jestli si import nechá originál výpisu, který
 * jinak načetl. Hláška „nahlaš nám ho“ bez něj by znamenala, že o neznámém typu
 * nikdo neví a uživatel musí psát sám.
 */
describe('neznámý řádek výpisu nese příznak unknownRow', () => {
  const root = join(fileURLToPath(import.meta.url), '..', '..', 'src');

  /** Řádky s výzvou k nahlášení (bez komentářů) i s pěti řádky, které na ně navazují. */
  const reportRequests = (): Array<{ where: string; block: string }> => {
    const found: Array<{ where: string; block: string }> = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        const lines = readFileSync(path, 'utf8').split('\n');
        lines.forEach((text, index) => {
          if (/^\s*(\*|\/\/|\/\*)/.test(text) || !/nahlaš nám (ho|ji)\b/i.test(text)) return;
          // čísla, která k sobě nesedí, nejsou neznámý typ (/soukromi slibuje jen ten)
          if (/podíváme se na něj/.test(text)) return;
          const rest = lines.slice(index, index + 5);
          const end = rest.findIndex((line) => line.trimEnd().endsWith(');'));
          found.push({
            where: `${path.slice(root.length + 1)}:${index + 1}`,
            block: rest.slice(0, end + 1).join('\n'),
          });
        });
      }
    };
    walk(root);
    return found;
  };

  it('každá hláška „nahlaš nám ho“ v parserech ho má', () => {
    const requests = reportRequests();
    // kdyby hledání přestalo cokoli nacházet, test by prošel naprázdno
    expect(requests.length).toBeGreaterThan(30);
    expect(
      requests.filter(({ block }) => !block.includes('unknownRow: true')).map(({ where }) => where),
    ).toEqual([]);
  });

  const header =
    'Action,Time (UTC),ISIN,Ticker,Name,Notes,ID,No. of shares,Price / share,Currency (Price / share),Exchange rate,Result,Currency (Result),Total,Currency (Total),Withholding tax,Currency (Withholding tax)';

  it('Trading 212: neznámý typ ho má, vědomě nepodporovaný převod a vadné datum ne', () => {
    const { errors } = parseTrading212Csv(
      [
        header,
        'Kouzelná operace,2026-12-08 10:00:00+00:00,,,,,id-1,,,,,,,1.00,CZK,,',
        'Transfer in,2026-12-07 10:00:00+00:00,US0000000003,CCC,Gama Inc,,id-2,3,30.00,USD,0.045,,,2000.00,CZK,,',
        'Market buy,tohle-neni-datum,US0000000001,AAA,Alfa Inc,,id-3,5,20.00,USD,0.045,,,2200.00,CZK,,',
      ].join('\n'),
    );
    expect(errors.map((error) => [error.line, error.unknownRow, error.knownUnsupported])).toEqual([
      [2, true, undefined],
      [3, undefined, true],
      [4, undefined, undefined],
    ]);
  });
});
