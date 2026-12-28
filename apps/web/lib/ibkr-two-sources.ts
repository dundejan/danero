import { IBKR_BROKER, isIbkrActivityStatementId } from '@danero/importers';
import type { Transaction } from '@danero/shared';
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { Db } from '@/db';
import { transactions } from '@/db/schema';
import { plural } from '@/lib/format';

type Trade = Extract<Transaction, { type: 'BUY' | 'SELL' }>;

const isTrade = (tx: Transaction): tx is Trade => tx.type === 'BUY' || tx.type === 'SELL';

const dayKey = (type: string, isin: string | null, date: string): string =>
  [type, isin ?? '', date].join('|');

/**
 * Tentýž účet u Interactive Brokers (i Lynxu) ze DVOU zdrojů: CSV výpis
 * Activity Statement a Flex Query.
 *
 * Výpis nese celou objednávku, Flex jednotlivá plnění. Objednávku splněnou
 * naráz srovná obsahový dedupe, objednávku plněnou na víckrát ne — uloží se
 * vedle svých plnění a kusy i nabývací cena se zdvojí. Sloučit je bezpečně
 * nejde (výpis id obchodu nemá), takže se to stejně jako u shody mezi brokery
 * hlásí a rozhodnutí je na uživateli.
 *
 * Hlásí se jen obchod, ke kterému druhý zdroj ve stejný den vede tentýž titul
 * a směr: kdo má starší roky z výpisu a novější z Flexu, varování nedostane.
 * Čísla účtů, která se liší, jsou dva účty, ne dva zdroje.
 */
export async function ibkrTwoSourcesWarning(
  db: Db,
  userId: string,
  broker: string,
  fresh: ReadonlyArray<{ tx: Transaction }>,
): Promise<string[]> {
  if (broker !== IBKR_BROKER) return [];
  const trades = fresh.map(({ tx }) => tx).filter(isTrade);
  if (trades.length === 0) return [];

  const days = trades.map((tx) => tx.tradeDate).sort();
  const stored = await db
    .select({
      id: sql<string>`${transactions.payload} ->> 'id'`,
      account: sql<string | null>`${transactions.payload} ->> 'account'`,
      type: transactions.type,
      isin: transactions.isin,
      date: transactions.txDate,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        eq(transactions.broker, IBKR_BROKER),
        inArray(transactions.type, ['BUY', 'SELL']),
        gte(transactions.txDate, days[0]!),
        lte(transactions.txDate, days.at(-1)!),
      ),
    );

  const accountsByDay = new Map<string, Array<string | null>>();
  for (const row of stored) {
    const source = isIbkrActivityStatementId(row.id) ? 'statement' : 'flex';
    const key = `${source}|${dayKey(row.type, row.isin, row.date)}`;
    accountsByDay.set(key, [...(accountsByDay.get(key) ?? []), row.account]);
  }

  const doubled = trades.flatMap((tx) => {
    const other = isIbkrActivityStatementId(tx.id) ? 'flex' : 'statement';
    const accounts = accountsByDay.get(`${other}|${dayKey(tx.type, tx.isin, tx.tradeDate)}`) ?? [];
    const matches = accounts
      .map((account) => compareAccounts(account, tx.account))
      .filter((match) => match !== 'different');
    return matches.length > 0 ? [{ tx, sameAccount: matches.includes('same') }] : [];
  });
  if (doubled.length === 0) return [];

  const count = doubled.length;
  const statementIsNew = isIbkrActivityStatementId(doubled[0]!.tx.id);
  return [
    `${count} ${plural(count, 'obchod', 'obchody', 'obchodů')} od Interactive Brokers už ze stejného dne máš ` +
      'z druhého zdroje: jednou z výpisu Activity Statement, podruhé z Flex Query. Výpis uvádí celou objednávku, ' +
      'Flex Query jednotlivá plnění, takže je neumíme sloučit a nejspíš se počítají dvakrát. ' +
      (statementIsNew ? UNDO_NEW_STATEMENT : UNDO_OLD_STATEMENT) +
      (doubled.every(({ sameAccount }) => sameAccount)
        ? ''
        : ' Číslo účtu z výpisu nejde ověřit: jestli jde o dva různé účty, je všechno v pořádku a nic nevracej.'),
  ];
}

/**
 * Vrací se vždycky výpis, nikdy Flex: ten nese opravy brokera a u napojeného
 * účtu by se vrácený import druhý den stáhl znovu. Pozor na pořadí — obchod,
 * který druhý zdroj přeskočil jako duplicitní, má uložený jen ten PRVNÍ.
 * Vrátit první import a nic nenahrát by ho tedy smazalo úplně.
 */
const UNDO_NEW_STATEMENT =
  'Vrať tenhle import zpět tlačítkem níž a výpis nahraj znovu jen za období, které ve Flex Query nemáš.';
const UNDO_OLD_STATEMENT =
  'Vrať zpět import výpisu Activity Statement (tlačítkem v historii) a potom Flex Query znovu nahraj nebo ' +
  'synchronizuj, jinak ti budou chybět obchody, které teď přeskočil jako duplicitní. Výpis pak nahraj jen za ' +
  'období, které ve Flex Query nemáš.';

/**
 * Číslo účtu vypsané celé („U7000001“), nebo zčásti zakryté hvězdičkami
 * („U***0001“). Hodnota je z nahraného souboru, takže se kvantifikátory nesmí
 * překrývat (doba by rostla s druhou mocninou délky).
 */
const ACCOUNT_NUMBER = /^[A-Z][A-Z\d]*(?:\*+\d*)?$/;

/**
 * Je to týž účet? Zakryté číslo totožnost nedoloží, viditelné znaky ji ale
 * umí vyloučit — dva účty téhož uživatele se nesmí vydávat za zdvojení.
 */
function compareAccounts(a: string | null, b: string | undefined): 'same' | 'different' | 'unknown' {
  if (!a || !b || !ACCOUNT_NUMBER.test(a) || !ACCOUNT_NUMBER.test(b)) return 'unknown';
  const masked = a.includes('*') || b.includes('*');
  if (!masked) return a === b ? 'same' : 'different';
  const [prefixA, suffixA] = visibleParts(a);
  const [prefixB, suffixB] = visibleParts(b);
  const agree =
    (prefixA.startsWith(prefixB) || prefixB.startsWith(prefixA)) &&
    (suffixA.endsWith(suffixB) || suffixB.endsWith(suffixA));
  return agree ? 'unknown' : 'different';
}

/** Viditelný začátek a konec čísla; u nezakrytého je obojím celé číslo. */
const visibleParts = (account: string): [string, string] =>
  account.includes('*')
    ? [account.slice(0, account.indexOf('*')), account.slice(account.lastIndexOf('*') + 1)]
    : [account, account];
