import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createPgliteDb, type Db } from '@/db';
import { brokerAccounts, user } from '@/db/schema';
import { syncStatusLabel } from '@/lib/broker-sync';
import { encryptSecret } from '@/lib/crypto';
import { enqueueSyncJob, processJob } from '@/lib/jobs';
import { loadTransactions } from '@/lib/portfolio';
import { IBKR_MOCK_CREDENTIALS, makeIbkrMockFetch } from './ibkr-mock';

async function setupIbkrAccount(db: Db) {
  await db.insert(user).values({ id: 'u1', name: 'Test', email: 'ibkr@danero.cz' });
  await db.insert(brokerAccounts).values({
    id: 'acc-ibkr',
    userId: 'u1',
    broker: 'ibkr',
    label: 'Interactive Brokers',
    credentialsEncrypted: encryptSecret(IBKR_MOCK_CREDENTIALS),
  });
  return 'acc-ibkr';
}

const NOW = new Date('2026-07-08T12:00:00Z');

describe('IBKR sync job (mock Flex, in-memory PGlite)', () => {
  it(
    'stáhne výpis, naimportuje transakce a rekonciliace sedí',
    { timeout: 30_000 },
    async () => {
      const db = await createPgliteDb();
      const accountId = await setupIbkrAccount(db);
      const job = await enqueueSyncJob(db, 'u1', accountId, 'ibkr-sync');

      const mock = makeIbkrMockFetch();
      const finished = await processJob(db, job.id, {
        fetchImpl: mock.fetchImpl,
        now: NOW,
        pollIntervalMs: 5,
      });

      expect(finished?.status).toBe('success');
      const result = finished?.result as { added: number; syncStatus: string };
      expect(result.added).toBe(3); // buy + sell + dividenda
      expect(result.syncStatus).toBe('ok');

      const txs = await loadTransactions(db, 'u1', 'ibkr');
      expect(txs).toHaveLength(3);
      const dividend = txs.find((tx) => tx.type === 'DIVIDEND');
      if (!dividend || dividend.type !== 'DIVIDEND') throw new Error('unreachable');
      expect(dividend.withholdingTax.toString()).toBe('3.75');

      const account = (
        await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId))
      )[0]!;
      expect(account.lastSyncStatus).toBe('ok');
      expect(account.lastSyncedAt).not.toBeNull();
      const reconciliation = account.lastReconciliation as { ok: boolean; matchedCount: number };
      expect(reconciliation.ok).toBe(true);
      expect(reconciliation.matchedCount).toBe(1);

      // idempotence: druhý sync nic nezdvojí
      const second = await enqueueSyncJob(db, 'u1', accountId, 'ibkr-sync');
      const mock2 = makeIbkrMockFetch();
      const finished2 = await processJob(db, second.id, {
        fetchImpl: mock2.fetchImpl,
        now: NOW,
        pollIntervalMs: 5,
      });
      const result2 = finished2?.result as { added: number; duplicates: number };
      expect(result2.added).toBe(0);
      expect(result2.duplicates).toBe(3);
    },
  );

  // B4-4: výpis bez sekce Open Positions → porovnávat není co. Prázdný seznam
  // rozdílů vypadal jako shoda a stav u účtu tvrdil „pozice sedí“.
  it(
    'výpis bez Open Positions: stav netvrdí, že pozice sedí',
    { timeout: 30_000 },
    async () => {
      const db = await createPgliteDb();
      const accountId = await setupIbkrAccount(db);
      const job = await enqueueSyncJob(db, 'u1', accountId, 'ibkr-sync');

      const mock = makeIbkrMockFetch({ withoutOpenPositions: true });
      const finished = await processJob(db, job.id, {
        fetchImpl: mock.fetchImpl,
        now: NOW,
        pollIntervalMs: 5,
      });

      expect(finished?.status).toBe('success');
      const account = (
        await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId))
      )[0]!;
      // transakce se naimportovaly, jen kontrola pozic neproběhla
      expect(await loadTransactions(db, 'u1', 'ibkr')).toHaveLength(3);
      expect(account.lastSyncStatus).toBe('unverified');
      expect(syncStatusLabel(account.lastSyncStatus)).not.toContain('pozice sedí');
      const reconciliation = account.lastReconciliation as { warning?: string };
      expect(reconciliation.warning).toContain('Open Positions');
    },
  );

  it(
    'expirovaný token: chyba u jobu i účtu, lastSyncedAt zůstane prázdný',
    { timeout: 30_000 },
    async () => {
      const db = await createPgliteDb();
      const accountId = await setupIbkrAccount(db);
      const job = await enqueueSyncJob(db, 'u1', accountId, 'ibkr-sync');

      const mock = makeIbkrMockFetch({ failToken: true });
      const finished = await processJob(db, job.id, {
        fetchImpl: mock.fetchImpl,
        now: NOW,
        pollIntervalMs: 5,
      });

      expect(finished?.status).toBe('error');
      expect(finished?.error).toContain('vygeneruj v IBKR nový');

      const account = (
        await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId))
      )[0]!;
      expect(account.lastSyncStatus).toBe('error');
      expect(account.lastSyncedAt).toBeNull();
    },
  );

  /**
   * Flex výpis končí posledním uzavřeným obchodním dnem, takže nový rok v něm
   * první dny ledna být nemůže (1. 1. 2027: každý napojený účet dostal místo
   * „pozice sedí“ hlášku, že z roku 2027 nemáme ani jednu transakci).
   */
  it.each([
    ['2027-01-01T08:00:00Z', 'ok'],
    ['2027-01-05T08:00:00Z', 'ok'],
    // tady už by nový rok ve výpisu být měl — Flex Query má nejspíš pevné období
    ['2027-02-15T08:00:00Z', 'incomplete'],
  ])(
    'výpis do konce roku 2026 stažený %s: kontrola pozic %s',
    { timeout: 30_000 },
    async (now, status) => {
      const db = await createPgliteDb();
      const accountId = await setupIbkrAccount(db);
      const job = await enqueueSyncJob(db, 'u1', accountId, 'ibkr-sync');
      await processJob(db, job.id, {
        fetchImpl: makeIbkrMockFetch().fetchImpl,
        now: new Date(now),
        pollIntervalMs: 5,
      });

      const account = (
        await db.select().from(brokerAccounts).where(eq(brokerAccounts.id, accountId))
      )[0]!;
      expect(account.lastSyncStatus).toBe(status);
      const reconciliation = account.lastReconciliation as {
        coverage: { missingYears: number[]; syncedYears: number[] };
      };
      expect(reconciliation.coverage.missingYears).toEqual(status === 'ok' ? [] : [2027]);
      // rok, který výpis nepokrývá, se nesmí zapamatovat jako ověřený
      expect(reconciliation.coverage.syncedYears).toEqual([2024, 2025, 2026]);
    },
  );
});
