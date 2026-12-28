import type { Metadata } from 'next';
import { MarketingPage, PageClosing, PageHero } from '@/components/marketing-page';
import {
  ArticleBody,
  ArticleFooter,
  ArticleIntro,
  ArticleLink,
  ArticleSection,
  ArticleUpdated,
  Example,
} from '@/components/guide-article';
import type { ContentsItem } from '@/components/long-read';
import { Table, Td, Th, Tr } from '@/components/ui/table';
import { ARTICLES } from '@/lib/articles';
import { czDate, czk, qty } from '@/lib/format';
import {
  currencyRoundTrip,
  dailyRateExample,
  estimatedRateYear,
  unifiedRateTable,
} from '@/lib/guide-examples';

const PATH = '/pruvodce/jednotny-nebo-denni-kurz';

export const metadata: Metadata = {
  title: 'Jednotný kurz, nebo denní kurz ČNB v přiznání — Danero',
  description:
    'Cizí měnu v přiznání přepočítáš jednotným kurzem za celý rok, nebo denními kurzy ČNB. V jednom roce je nesmíš míchat. Tabulka jednotných kurzů dolaru a eura po letech, příklady s čísly a proč nákup přepočítáváš kurzem roku nákupu.',
};

const CONTENTS: ContentsItem[] = [
  { id: 'tabulka', title: 'Jednotné kurzy po letech' },
  { id: 'nakup', title: 'Nákup kurzem roku nákupu' },
  { id: 'denni', title: 'Kdy vyjde líp denní kurz' },
  { id: 'letosni', title: 'Kurz za letošní rok' },
  { id: 'danero', title: 'Obě varianty vedle sebe' },
];

/** Kurz na dvě desetinná místa, jak ho uvádí pokyn („26,50“). */
const rate = (value: { toNumber(): number }): string =>
  value.toNumber().toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 3 });

/**
 * Článek průvodce C z plánu propagace (40, kap. 3): jednotný, nebo denní kurz.
 * Pravidla R-06a, R-06b a R-06c z docs/02. Tabulka i příklady se počítají
 * z ověřených jednotných kurzů (`lib/guide-examples.ts`), takže lednový pokyn
 * GFŘ stačí doplnit do enginu a přepsat `modified` v `lib/articles.ts`.
 */
export default function JednotnyNeboDenniKurzPage() {
  const table = unifiedRateTable();
  const falling = currencyRoundTrip(2024, 2025);
  const rising = currencyRoundTrip(2023, 2024);
  const daily = dailyRateExample();
  const estimate = estimatedRateYear();

  return (
    <MarketingPage>
      <PageHero eyebrow="Průvodce" title={ARTICLES[PATH].headline} />
      <ArticleUpdated path={PATH} />

      <ArticleBody contents={CONTENTS}>
        <ArticleIntro>
          <strong>
            Příjmy a výdaje v cizí měně přepočítáš buď jednotným kurzem za celý rok, nebo denními
            kurzy ČNB. Vybrat si smíš výhodnější variantu, ale v jednom roce je nesmíš míchat.
          </strong>{' '}
          Volba platí pro všechno: prodeje, nákupy, dividendy i úroky.
        </ArticleIntro>

        <ArticleSection
          id="tabulka"
          title="Jednotné kurzy dolaru a eura po letech"
          footnote="Kurzy vyhlašuje Generální finanční řediteství (GFŘ) pokynem řady D podle § 38 odst. 1 zákona o daních z příjmů."
        >
          <p>
            Jednotný kurz je jedno číslo za celý rok. Vychází z průměru kurzů ČNB na konci
            jednotlivých měsíců a finanční správa ho vyhlašuje v lednu za předchozí rok.
          </p>
          <Table>
            <caption className="sr-only">Jednotné kurzy GFŘ za jednotlivé roky</caption>
            <thead>
              <tr>
                <Th>Rok</Th>
                <Th align="right">1 USD</Th>
                <Th align="right">1 EUR</Th>
                <Th align="right">Pokyn</Th>
              </tr>
            </thead>
            <tbody>
              {table.map((row) => (
                <Tr key={row.year}>
                  <Td>{row.year}</Td>
                  <Td align="right">{rate(row.usd)} Kč</Td>
                  <Td align="right">{rate(row.eur)} Kč</Td>
                  <Td align="right">{row.source}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </ArticleSection>

        <ArticleSection id="nakup" title="Nákup se přepočítává kurzem roku, kdy jsi nakoupil">
          <p>
            Prodej přepočítáš kurzem roku prodeje, nákupní cenu kurzem roku nákupu. Kvůli tomu
            můžeš mít v korunách zisk nebo ztrátu, i když v dolarech vyjde nula.
          </p>
          <Example title="Dolar zlevnil: ztráta, kterou v dolarech nevidíš">
            <p>
              Akcie koupíš v roce {falling.buyYear} za {qty(falling.amountUsd)} USD a v roce{' '}
              {falling.sellYear} je za {qty(falling.amountUsd)} USD prodáš. Výdaj je{' '}
              {czk(falling.costCzk)} (kurz {rate(falling.buyRate)}), příjem{' '}
              {czk(falling.proceedsCzk)} (kurz {rate(falling.sellRate)}). V korunách je to{' '}
              <strong>ztráta {czk(falling.resultCzk.abs())}</strong>.
            </p>
          </Example>
          <Example title="Dolar zdražil: zisk, který v dolarech nevidíš">
            <p>
              Stejný obchod, jen s nákupem v roce {rising.buyYear} a prodejem v roce{' '}
              {rising.sellYear}: výdaj {czk(rising.costCzk)}, příjem {czk(rising.proceedsCzk)}.
              Vyšel <strong>zisk {czk(rising.resultCzk)}</strong>, a pokud prodej není
              osvobozený, daní se.
            </p>
          </Example>
          <p>
            Kdy je prodej osvobozený, popisuje článek{' '}
            <ArticleLink href="/pruvodce/limit-100-000-kc">Limit 100 000 Kč</ArticleLink>.
          </p>
        </ArticleSection>

        <ArticleSection
          id="denni"
          title="Kdy vyjde líp denní kurz"
          footnote={`Denní kurzy: kurzovní lístek ČNB za rok ${daily.year}.`}
        >
          <p>
            Záleží na tom, ve kterých dnech jsi obchodoval a kam se kurz během roku pohnul.
            V roce {daily.year} byl dolar u ČNB nejdražší {czDate(daily.high.date)} (
            {rate(daily.high.rate)} Kč) a nejlevnější {czDate(daily.low.date)} (
            {rate(daily.low.rate)} Kč). Jednotný kurz za celý rok je {rate(daily.unified)} Kč.
          </p>
          <Example title={`Dividenda ${qty(daily.amountUsd)} USD v roce ${daily.year}`}>
            <p>
              Vyplacená {czDate(daily.high.date)} je denním kurzem {czk(daily.high.czk)} příjmu,
              vyplacená {czDate(daily.low.date)} jen {czk(daily.low.czk)}. Jednotným kurzem je to
              v obou případech <strong>{czk(daily.unifiedCzk)}</strong>.
            </p>
          </Example>
          <p>
            Podle jednoho obchodu se ale rozhodnout nedá. Co ušetříš na zářijové dividendě, můžeš
            ztratit na lednovém prodeji, a do výsledku mluví i kurzy z let, kdy jsi nakupoval.
            Porovnat jde až součet za celý rok. O víkendu a ve svátek platí poslední vyhlášený
            kurz.
          </p>
        </ArticleSection>

        <ArticleSection id="letosni" title={`Kurz za rok ${estimate.year} zatím není`}>
          <p>
            Pokyn s jednotným kurzem za rok {estimate.year} vyjde v lednu {estimate.year + 1}. Do
            té doby je každé číslo jen odhad. Danero počítá s orientačním kurzem{' '}
            {rate(estimate.usd)} Kč za dolar a {rate(estimate.eur)} Kč za euro a u výsledků ti to
            připomene. Přiznání s jednotným kurzem proto podávej až po vydání pokynu.
          </p>
        </ArticleSection>

        <ArticleSection id="danero" title="Danero spočítá obě varianty">
          <p>
            Z nahraných výpisů spočítá daň jednotným kurzem i denními kurzy ČNB a ukáže rozdíl
            v korunách. Zvolenou variantu pak drží pro celý rok, aby čísla v přiznání seděla
            i zpětně. Přesná pravidla najdeš v metodice v části{' '}
            <ArticleLink href="/jak-pocitame#kurzy">Kurzy</ArticleLink>.
          </p>
        </ArticleSection>

        <ArticleFooter
          next={[
            {
              href: '/pruvodce/dividendy-ze-zahranici',
              title: ARTICLES['/pruvodce/dividendy-ze-zahranici'].headline,
            },
            {
              href: '/pruvodce/kdy-podat-priznani',
              title: ARTICLES['/pruvodce/kdy-podat-priznani'].headline,
            },
            { href: '/jak-pocitame#kurzy', title: 'Jak počítáme kurzy' },
          ]}
        />
      </ArticleBody>

      <PageClosing />
    </MarketingPage>
  );
}
