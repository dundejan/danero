import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PartialCase } from '@/app/(app)/import/import-history';
import type { ImportBatchRow, PlatformGroup } from '@/lib/import-overview';

vi.mock('@/app/(app)/import/actions', () => ({ undoImportAction: async () => {} }));

const batch = (crossBroker: string[]): ImportBatchRow => ({
  id: 'davka-1',
  userId: 'u1',
  broker: 'ibkr',
  filename: 'ibkr-flex-2026-12-28.xml',
  added: 20,
  duplicates: 80,
  errorCount: 0,
  skippedCount: 0,
  warningCount: 0,
  issues: { errors: [], skipped: [], warnings: [], crossBroker },
  createdAt: new Date('2026-12-28T06:00:00Z'),
});

async function historyText(row: ImportBatchRow, partialCase?: PartialCase): Promise<string> {
  const { ImportHistory } = await import('@/app/(app)/import/import-history');
  const group: PlatformGroup = {
    key: 'ibkr',
    broker: 'ibkr',
    name: 'Interactive Brokers',
    status: null,
    summary: '20 transakcí',
    batches: [row],
    open: true,
    openSignal: '',
  };
  return renderToStaticMarkup(
    createElement(ImportHistory, {
      groups: [group],
      issueViews: new Map(),
      // synchronizace, ne nahrání: řádek zůstává zavřený
      highlightedBatchIds: new Set<string>(),
      partialCases: new Map(partialCase ? [[row.id, partialCase]] : []),
    }),
  ).replaceAll('\u00a0', ' ');
}

/**
 * Shoda s jiným zdrojem (`crossBroker`) se neukládá do `warningCount`. Dávka ze
 * synchronizace se sama neotevře, takže souhrn „20 nových · 80 duplicit“ mlčel
 * o tom, že se obchody nejspíš počítají dvakrát.
 */
describe('historie importů: souhrn zavřeného řádku', () => {
  it('shoda s jiným zdrojem je v souhrnu vidět jako varování', async () => {
    expect(await historyText(batch(['1 obchod už máš z druhého zdroje.']))).toContain('1 varování');
  });

  it('bez hlášek se o varování nepíše', async () => {
    const text = await historyText(batch([]));
    expect(text).toContain('80 duplicit');
    expect(text).not.toContain('varování');
  });
});

/**
 * Výpis přečtený jen zčásti: na rozdíl od nepřečteného má výsledek, a ten
 * nesmí zmizet za slibem, že zbytek doplníme.
 */
describe('historie importů: výpis přečtený jen zčásti', () => {
  const partial: ImportBatchRow = {
    ...batch([]),
    errorCount: 1,
    issues: {
      errors: [{ line: 7, message: 'Neznámý typ hotovostního pohybu „Magic Fee“ — nahlaš nám ho.' }],
      partiallyRead: true,
    },
  };

  it('otevřený případ: chyba, slib i vrácení importu jsou vidět naráz', async () => {
    const text = await historyText(partial, { status: 'open', resolutionNote: null });
    expect(text).toContain('20 nových');
    expect(text).toContain('Magic Fee');
    expect(text).toContain('Nahlašovat nic nemusíš');
    expect(text).toContain('/soukromi#neprecteny-vypis');
    expect(text).toContain('Vrátit import zpět');
    expect(text).not.toContain('Zpracujeme ho do');
  });

  it('bez uschovaného originálu nic neslibuje', async () => {
    const text = await historyText(partial);
    expect(text).toContain('Magic Fee');
    expect(text).not.toContain('Nahlašovat nic nemusíš');
  });

  it('vyřízený případ říká, jak dopadl', async () => {
    expect(await historyText(partial, { status: 'fixed', resolutionNote: null })).toContain(
      'výpis jsme nahráli znovu',
    );
    const rejected = await historyText(partial, {
      status: 'rejected',
      resolutionNote: 'Na daně vliv nemá.',
    });
    expect(rejected).toContain('načíst neumíme. Na daně vliv nemá.');
    expect(rejected).not.toContain('univerzální šablonu');
  });
});
