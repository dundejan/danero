import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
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

async function historyText(row: ImportBatchRow): Promise<string> {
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
