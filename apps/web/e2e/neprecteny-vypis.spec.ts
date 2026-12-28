import { expect, test } from '@playwright/test';
import { buildEtoroHappyPath } from '../../../packages/importers/test/fixtures/etoro';
import { T212_FIXTURE_2026 } from '../../../packages/importers/test/fixtures/t212';
import {
  buildUnreadableWorkbook,
  withNamespacePrefixes,
} from '../../../packages/importers/test/fixtures/xlsx-shapes';
import { E2E_OPERATOR } from './operator';
import {
  confirmInDialog,
  importHistory,
  importHistoryRow,
  openDisclosure,
  registerWithProfile,
  uploadStatement,
  waitForEmail,
} from './helpers';

/**
 * Nepřečtený výpis: uživatel vidí, že si ho necháváme a co s ním bude,
 * provozovateli o tom přijde upozornění a hlášení „ze které je platformy“
 * se propíše do druhého e-mailu.
 *
 * Druhá půlka scénáře je vrácení importu — do 13. 8. 2026 se mazal jen záznam
 * v historii, takže tlačítko slibovalo něco jiného, než dělalo.
 */

/** Vymyšlená platforma: žádný sniffer ji nepozná (pozor na česká slova — „Datum obchodu“ patří Fiu). */
const NEZNAMY_VYPIS = [
  'Obchodni den;Titul;Operace;Mnozstvi;Kurz;Mena',
  '2026-01-05;CEZ;Nakup;10;1050,50;CZK',
].join('\n');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const csv = (name: string, content: string) => ({
  name,
  mimeType: 'text/csv',
  buffer: Buffer.from(content, 'utf8'),
});

test('nepřečtený výpis: panel, hlášení uživatele a upozornění provozovateli', async ({ page }) => {
  const email = 'neprecteny@danero.cz';
  await registerWithProfile(page, { name: 'E2E Nepřečtený', email });
  await page.goto('/import');

  const batch = await uploadStatement(page, csv('vypis-neznamy.csv', NEZNAMY_VYPIS));

  // Hláška po nahrání je upozornění se slibem, ne chyba: výpis jsme si
  // uschovali a nahrajeme ho za uživatele. Červené „Soubor má chyby“ vedle
  // „pracujeme na tom“ si protiřečilo (10. 11. 2026).
  await expect(
    page.getByRole('status').filter({
      hasText: 'Výpis se nepodařilo zpracovat hned — nahrajeme ho za tebe do 48 hodin',
    }),
  ).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Soubor má chyby' })).toHaveCount(0);

  // a sekce nepřečtených výpisů řekne totéž: kdy a že se ozveme
  const unread = page.getByRole('list', { name: 'Výpisy, které jsme nepřečetli' });
  await expect(unread.getByText('vypis-neznamy.csv')).toBeVisible();
  await expect(unread.getByText('Výpis zpracujeme do 48 hodin.')).toBeVisible();
  await expect(unread.getByText('Nahrajeme ho za tebe a dáme ti vědět e-mailem.')).toBeVisible();

  // v historii je to TOTÉŽ nahrání, ne druhý rozbitý soubor („neznámý
  // formát · 1 chyba“ vypadalo jako dvě nahrání, uživatel 9. 11. 2026)
  await expect(batch).toContainText(/Zpracujeme\sho\sdo\s48\shodin\s—\spodrobnosti\svýš/);
  await expect(batch).not.toContainText('neznámý formát');

  // řádek historie se nerozbaluje a technickou hlášku (červenou chybu, na
  // které uživatel nemá co opravit) neukazuje — výpis zpracujeme za něj
  await expect(batch.locator('details')).toHaveCount(0);
  await expect(batch).not.toContainText('Formát souboru nepoznáváme');
  // vrácení importu se u nepřečteného výpisu nenabízí (není co vracet)
  await expect(page.getByRole('button', { name: 'Vrátit import zpět' })).toHaveCount(0);

  // provozovateli přišlo upozornění hned, bez čekání na uživatele
  const alert = await waitForEmail(page, E2E_OPERATOR.email, (m) => m.text.includes('vypis-neznamy.csv'));
  expect(alert.text).toContain('Obchodni den'); // hlavička ano
  expect(alert.text).not.toContain('1050,50'); // obsah výpisu NIKDY

  // uživatel doplní, odkud výpis je
  await page.getByLabel('Ze které platformy výpis je?').selectOption('Portu');
  await page.getByLabel('Poznámka (nepovinné)').fill('Stáhnuto přes Transakce → Export.');
  await page.getByRole('button', { name: 'Odeslat' }).click();

  // hlášku sází `typeset()`: před pomlčkou je pevná mezera, a regulární výraz
  // (na rozdíl od řetězce) mezery nenormalizuje
  await expect(page.getByText(/Díky\s— máme to/)).toBeVisible();
  await expect(page.getByText(/platforma: Portu/)).toBeVisible();

  const hlaseni = await waitForEmail(page, E2E_OPERATOR.email, (m) => m.text.includes('Portu'));
  expect(hlaseni.text).toContain('Stáhnuto přes Transakce');
});

test('výpis s neznámým typem řádku: výsledek zůstane vidět a zbytek doplníme my', async ({ page }) => {
  await registerWithProfile(page, { name: 'E2E Zčásti', email: 'precteny-zcasti@danero.cz' });
  await page.goto('/import');

  const columns = T212_FIXTURE_2026.split('\n')[0]!.split(',').length;
  const unknownRow = ['Kouzelná operace', '2026-03-05 10:00:00'].concat(Array(columns - 2).fill(''));
  const batch = await uploadStatement(
    page,
    csv('t212-zcasti.csv', `${T212_FIXTURE_2026.trimEnd()}\n${unknownRow.join(',')}`),
  );

  // není to nepřečtený výpis: má počty, chybu i vrácení importu
  await expect(page.getByRole('list', { name: 'Výpisy, které jsme nepřečetli' })).toHaveCount(0);
  await expect(batch).toContainText('Kouzelná operace');
  await expect(batch).toContainText(/doplníme\sza\stebe\sa\sdáme\sti\svědět\se-mailem/);
  await expect(batch.getByRole('button', { name: 'Vrátit import zpět' })).toBeVisible();

  const alert = await waitForEmail(page, E2E_OPERATOR.email, (m) => m.text.includes('t212-zcasti.csv'));
  expect(alert.subject).toContain('jen zčásti');
  expect(alert.text).toContain('Kouzelná operace');
});

test('vrácení importu smaže i transakce a soubor jde nahrát znovu', async ({ page }) => {
  await registerWithProfile(page, { name: 'E2E Vrácení', email: 'vraceni@danero.cz' });
  await page.goto('/import');

  const historie = importHistory(page);
  await uploadStatement(page, csv('t212-2026.csv', T212_FIXTURE_2026));
  await expect(historie.getByText('t212-2026.csv')).toHaveCount(1);
  // odezva je vidět tam, kde uživatel zrovna je (L7d-01) — historie leží na
  // mobilu tři obrazovky pod formulářem; stránka na ni skočí, hláška stojí
  // hned nad ní a adresa po ní zůstane čistá
  await expect(
    page.getByRole('status').filter({ hasText: /Nahráno: 1 soubor, přibyl[ayo] \d+ transakc/ }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/import#historie$/);

  // počty ber z exportu dat, ne z tabulky pozic: prodané pozice se v portfoliu
  // nezobrazují a test by pak měřil něco jiného, než o co jde
  const pocetTransakci = async (): Promise<number> => {
    const response = await page.request.get('/api/export');
    const data = (await response.json()) as { transactions: unknown[] };
    return data.transactions.length;
  };
  const nahrano = await pocetTransakci();
  expect(nahrano).toBeGreaterThan(0);

  // Vrácení je vzácná a nevratná akce: je o úroveň hlouběji (rozbalený řádek
  // importu) a za potvrzovacím dialogem, který řekne, kolik transakcí zmizí.
  const row = importHistoryRow(page, 't212-2026.csv');
  await expect(page.getByRole('button', { name: 'Vrátit import zpět' })).toBeHidden();
  await openDisclosure(row, 't212-2026.csv');
  const undo = row.getByRole('button', { name: 'Vrátit import zpět' });

  // dialog jde zavřít bez následků — nic se nesmaže
  await confirmInDialog(page, undo, 'Zrušit');
  await expect(page.getByRole('alertdialog')).toBeHidden();
  expect(await pocetTransakci()).toBe(nahrano);

  await undo.click();
  await expect(page.getByRole('alertdialog')).toContainText(
    new RegExp(`Smažeme ${nahrano} transakc`),
  );
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Vrátit import zpět', exact: true })
    .click();
  // vrácení dřív proběhlo beze slova (L6a-04, L7d-04)
  await expect(
    page.getByRole('status').filter({ hasText: /Import vrácen, smazán[ayo] \d+ transakc/ }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('alertdialog')).toBeHidden();
  await expect(historie.getByText('t212-2026.csv')).toHaveCount(0, { timeout: 20_000 });

  // transakce jsou opravdu pryč, ne jen záznam v historii
  expect(await pocetTransakci()).toBe(0);

  // a tentýž soubor jde nahrát znovu — dedupe už nebrání
  await page.goto('/import');
  const again = await uploadStatement(page, csv('t212-2026.csv', T212_FIXTURE_2026));
  await expect(historie.getByText('t212-2026.csv')).toHaveCount(1);
  await expect(again).toContainText(/0 duplicit/);
});

/**
 * R2-25: plovoucí hláška po nahrání ležela na telefonu přesně přes první
 * řádek historie importů — ten, na který odkazovala (hláška 640–724 px, řádek
 * 622–700 px). Výsledek nahrání i vrácení proto stojí v toku stránky hned nad
 * historií a nemizí sám; po prvních datech nese další krok.
 */
test('Zdroje dat na telefonu: výsledek nahrání stojí nad historií a nic nekryje', async ({
  page,
}) => {
  await registerWithProfile(page, { name: 'E2E Telefon import', email: 'telefon-import@danero.cz' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/import');

  const row = await uploadStatement(page, csv('t212-2026.csv', T212_FIXTURE_2026));
  const result = page.getByRole('status').filter({ hasText: /Nahráno: 1 soubor, přibyl[ayo] \d+ transakc/ });
  await expect(result).toBeVisible();
  await expect(result).toBeInViewport();
  await expect(row).toBeInViewport();

  // hláška je v toku stránky a končí nad prvním řádkem historie
  expect(await result.evaluate((element) => getComputedStyle(element).position)).not.toBe('fixed');
  const resultBox = (await result.boundingBox())!;
  const rowBox = (await row.boundingBox())!;
  expect(resultBox.y + resultBox.height).toBeLessThanOrEqual(rowBox.y);
  // a nic plovoucího přes historii neleží
  await expect(page.locator('.toast-enter')).toHaveCount(0);

  // první data: hláška nabízí další krok; po dalším nahrání už ne
  await expect(result.getByRole('link', { name: 'Hotovo, otevřít přehled' })).toBeVisible();
  await page.goto('/import');
  await uploadStatement(page, csv('t212-2026.csv', T212_FIXTURE_2026));
  await expect(
    page.getByRole('status').filter({ hasText: 'Nahráno: 1 soubor, žádná nová transakce nepřibyla.' }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Hotovo, otevřít přehled' })).toHaveCount(0);

  // vadný soubor: chyba je taky v toku stránky, ne plovoucí
  await page.goto('/import');
  await uploadStatement(page, csv('vypis.csv', '%PDF-1.7 smyšlený obsah'));
  const failure = page.getByRole('alert').filter({ hasText: /Soubor má chyby/ });
  await expect(failure).toBeVisible();
  expect(await failure.evaluate((element) => getComputedStyle(element).position)).not.toBe('fixed');
});

/** Výpis Trading 212 s jedním vadným řádkem: datum, kusy ani cena nejdou přečíst. */
const BAD_T212_ROW =
  'Market buy,neni-datum,US0378331005,AAPL,Apple Inc,,019fbae1-0000-7000-8000-0000000000e9,deset,abc,USD,0.0435,,,xx,CZK,,,,,,,2.10,CZK,,';

/**
 * Nález revize R6 (č. 5): po prvním nahrání nabízela zelená hláška „Hotovo,
 * otevřít přehled“ i tehdy, když soubor měl chyby — a vedla tak nového
 * uživatele pryč od řádku, který si má přečíst.
 */
test('první nahrání s chybami: hláška na chyby upozorní a „Hotovo“ nenabízí', async ({ page }) => {
  await registerWithProfile(page, { name: 'E2E První s chybou', email: 'prvni-s-chybou@danero.cz' });
  await page.goto('/import');

  await uploadStatement(page, csv('t212-s-chybou.csv', `${T212_FIXTURE_2026}\n${BAD_T212_ROW}`));
  const result = page
    .getByRole('status')
    .filter({ hasText: /Nahráno: 1 soubor, přibyl[ayo] \d+ transakc/ });
  await expect(result).toBeVisible();
  await expect(result).toContainText('Soubor má chyby');
  // účet první data má — přehled jde otevřít z navigace, hláška k němu ale nevede
  await expect(page.getByRole('link', { name: 'Hotovo, otevřít přehled' })).toHaveCount(0);
});

/**
 * Nález revize R6 (č. 4): výsledek nahrání „nemizí sám“ — jenže zmizel, jakmile
 * doběhla souběžná synchronizace. Úklid adresy z ní smazal kód výsledku
 * a obnovení stránky po doběhu úlohy ji vykreslilo bez hlášky. Hláška proto
 * drží v prohlížeči, dokud uživatel neodejde nebo neudělá další akci.
 */
test('výsledek nahrání zůstane, i když mezitím doběhne synchronizace', async ({ page }) => {
  await registerWithProfile(page, { name: 'E2E Hláška a sync', email: 'hlaska-sync@danero.cz' });
  await page.goto('/import');
  const brokers = page.getByRole('list', { name: 'Brokeři s automatickou synchronizací' });
  const connect = await openDisclosure(brokers, 'Trading 212');
  await connect.getByLabel('ID klíče API').fill('e2e-key-id');
  await connect.getByLabel('Tajný klíč').fill('e2e-tajny-klic-12345');
  await connect.getByRole('button', { name: 'Připojit' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Klíč je uložený' })).toBeVisible();

  const account = page.locator('#trading212');
  await account.getByRole('button', { name: 'Stáhnout kompletní historii' }).click();
  const progress = account.getByRole('list', { name: 'Průběh po letech' });
  await expect(progress).toBeVisible();

  // během běžící synchronizace nahraje uživatel výpis ručně
  await uploadStatement(page, csv('behem-synchronizace.csv', `${T212_FIXTURE_2026}\n${BAD_T212_ROW}`));
  const result = page.getByRole('status').filter({ hasText: /Nahráno: 1 soubor/ });
  await expect(result).toBeVisible();
  await expect(result).toContainText('Soubor má chyby');
  // předpoklad zkoušky: úloha ještě běží, stránku teprve obnoví
  await expect(progress).toBeVisible();

  // synchronizace doběhne a stránka se sama obnoví — výpisy z ní přibudou do historie
  await expect(importHistory(page).getByText('t212-api-2024.csv')).toBeVisible({ timeout: 60_000 });
  await expect(progress).toHaveCount(0);
  await expect(result).toBeVisible();
  await expect(result).toContainText('Soubor má chyby');

  // adresa je uklizená: obnovení stránky hlášku znovu neukáže
  expect(new URL(page.url()).searchParams.has('ulozeno')).toBe(false);
  await page.reload();
  await expect(importHistory(page).getByText('behem-synchronizace.csv')).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: /Nahráno: 1 soubor/ })).toHaveCount(0);
});

/**
 * 9. 11. 2026: výpis z eToro, na kterém knihovna exceljs spadla, skončil jako
 * „poškozený soubor“ — bez uschování a bez upozornění. Sešit s prefixy
 * jmenných prostorů (.NET OpenXML SDK) teď přečteme, a sešit, který přesto
 * neotevřeme, je vada naše: panel nepřečteného výpisu a e-mail provozovateli.
 */
test('sešit XLSX: prefixy jmenných prostorů přečteme, nečitelný si necháme', async ({ page }) => {
  await registerWithProfile(page, { name: 'E2E Sešit XLSX', email: 'sesit-xlsx@danero.cz' });
  await page.goto('/import');

  const etoro = await uploadStatement(page, {
    name: 'etoro-account-statement.xlsx',
    mimeType: XLSX,
    buffer: await withNamespacePrefixes(await buildEtoroHappyPath()),
  });
  await expect(etoro).toContainText(/eToro · \d+ nov/);
  await expect(etoro).not.toContainText('nejde přečíst');

  await uploadStatement(page, {
    name: 'nectitelny-sesit.xlsx',
    mimeType: XLSX,
    buffer: await buildUnreadableWorkbook(),
  });
  const unread = page.getByRole('list', { name: 'Výpisy, které jsme nepřečetli' });
  await expect(unread.getByText('nectitelny-sesit.xlsx')).toBeVisible();
  await expect(unread.getByText('Výpis zpracujeme do 48 hodin.')).toBeVisible();
  await waitForEmail(page, E2E_OPERATOR.email, (m) => m.text.includes('nectitelny-sesit.xlsx'));
});
