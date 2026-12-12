// Checks the readiness quiz's rules: node quiz-check.mjs (no dependencies, no browser). Run node build.mjs first:
// the Polish copy it writes to dist/pl/ is checked too.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PASS, PRICES, YEARLY, euro } from './src/prices.js';
import { evaluate } from './src/quiz.js';

const base = { host: 'github', tests: 'always', criteria: 'always', team: '2-5', models: ['claude'], review: 'team' };
const COST = 'Every run records its tokens, cache use and cost.';

const ready = evaluate(base);
assert.equal(ready.level, 'Ready');
assert.deepEqual(ready.fixes, []);
assert.equal(ready.alt, '');
assert.equal(ready.plan.id, 'team');
assert.match(ready.plan.name, /Team, €39/);
assert.match(ready.plan.note, /31\.20/);

const almost = evaluate({ ...base, tests: 'sometimes', criteria: 'sometimes', team: '1' });
assert.equal(almost.level, 'Almost ready');
assert.equal(almost.fixes.length, 2);
assert.match(almost.alt, /7-day Solo pass for €8/);
assert.match(almost.plan.name, /Solo, €14/);
assert.match(almost.plan.note, /11\.20/);

const noModel = evaluate({ ...base, models: [] });
assert.equal(noModel.level, 'Almost ready');
assert.ok(!noModel.promises.some((p) => p.includes('your own keys')));

for (const a of [{ ...base, tests: 'none', team: '6-10' }, { ...base, host: 'other', team: '6-10' }]) {
  const r = evaluate(a);
  assert.equal(r.level, 'Foundations first');
  assert.match(r.alt, /self-host for €0/);
  assert.match(r.plan.name, /Pro, €79/);
  assert.match(r.plan.note, /63\.20/);
}

const more = evaluate({ ...base, team: 'more' });
assert.equal(more.plan.id, null);
assert.match(more.plan.name, /talk to us/);

assert.ok(evaluate({ ...base, models: ['claude', 'codex'] }).promises.includes(COST));
assert.ok(!evaluate({ ...base, models: ['codex'] }).promises.includes(COST));
assert.ok(evaluate({ ...base, review: 'auto' }).promises.some((p) => p.includes('reviewer')));

for (const tests of ['always', 'sometimes', 'none'])
  for (const models of [[], ['codex'], ['claude', 'api', 'openrouter', 'codex']])
    for (const review of ['me', 'auto']) {
      const n = evaluate({ ...base, tests, models, review }).promises.length;
      assert.ok(n >= 3 && n <= 4, `3 to 4 promises, got ${n}`);
    }

// "Ready" never comes with something to fix first.
const sometimes = evaluate({ ...base, criteria: 'sometimes' });
assert.equal(sometimes.level, 'Almost ready');
assert.equal(sometimes.fixes.length, 1);
for (const host of ['github', 'gitlab', 'other'])
  for (const tests of ['always', 'sometimes', 'none'])
    for (const criteria of ['always', 'sometimes', 'no'])
      for (const models of [[], ['claude']]) {
        const r = evaluate({ ...base, host, tests, criteria, models });
        assert.equal(r.level === 'Ready', r.fixes.length === 0, `${host}/${tests}/${criteria}: Ready only with nothing to fix`);
      }

// Prices: src/prices.js is the source; every plain-text copy on the site must say the same.
const read = (file) => readFileSync(new URL(`./src/${file}`, import.meta.url), 'utf8');
const [home, request, llms] = ['index.html', 'hosting/index.html', 'llms.txt'].map(read);
const typed = [...home.matchAll(/data-price="(\d+)"><span>€(\d+)<\/span>/g)].map((m) => [Number(m[1]), Number(m[2])]);
assert.deepEqual(typed, Object.values(PRICES).map((n) => [n, n]), 'plan cards in index.html');
assert.ok(home.includes(`hosting is planned, from ${euro(PRICES.solo)} a month`), 'hero line in index.html');
assert.ok(home.includes(`7-day Solo pass, ${euro(PASS)}.</b> If you stay, the ${euro(PASS)} is credited`), 'pass in index.html');
assert.ok(home.includes(`Yearly, ${Math.round((1 - YEARLY) * 100)}% off`), 'yearly switch in index.html');
for (const [id, name] of [['solo', 'Solo'], ['team', 'Team'], ['pro', 'Pro']]) {
  assert.ok(request.includes(`<option value="${id}">${name}, ${euro(PRICES[id])} a month`), `${name} option in hosting/index.html`);
  assert.ok(llms.includes(`${name} (EUR ${PRICES[id]}`), `${name} in llms.txt`);
}
assert.ok(request.includes(`7-day Solo pass, ${euro(PASS)}</option>`), 'pass option in hosting/index.html');
assert.ok(llms.includes(`7-day Solo pass (EUR ${PASS})`), 'pass in llms.txt');

// Polish: dist/pl/quiz.js is the same rules with Polish text, and its prices read "14 €" and "11,20 €".
const pl = await import('./dist/pl/quiz.js');
const plEuro = (await import('./dist/pl/prices.js')).euro;
assert.equal(plEuro(14), '14\u00a0€'); // a non-breaking space: the amount and the sign stay on one line
assert.equal(plEuro(11.2), '11,20\u00a0€');
const LEVEL = { Ready: 'Gotowe', 'Almost ready': 'Prawie gotowe', 'Foundations first': 'Najpierw podstawy' };
for (const host of ['github', 'other'])
  for (const tests of ['always', 'sometimes', 'none'])
    for (const team of ['1', '2-5', '6-10', 'more'])
      for (const models of [[], ['codex'], ['claude']]) {
        const a = { ...base, host, tests, team, models };
        const [en, p] = [evaluate(a), pl.evaluate(a)];
        assert.equal(p.level, LEVEL[en.level], `${host}/${tests}/${team}: level`);
        assert.deepEqual([p.fixes.length, p.promises.length, p.plan.id, !p.alt], [en.fixes.length, en.promises.length, en.plan.id, !en.alt]);
      }
assert.equal(pl.evaluate(base).plan.name, 'Team, 39\u00a0€ miesięcznie');
assert.match(pl.evaluate(base).plan.note, /31,20\u00a0€ miesięcznie przy płatności rocznej/);
assert.match(pl.evaluate({ ...base, tests: 'sometimes' }).alt, /dostęp Solo za 8\u00a0€/);
const [plHome, plRequest] = ['dist/pl/index.html', 'dist/pl/hosting/index.html'].map((f) => readFileSync(new URL(`./${f}`, import.meta.url), 'utf8'));
const plTyped = [...plHome.matchAll(/data-price="(\d+)"><span>(\d+) €<\/span>/g)].map((m) => [Number(m[1]), Number(m[2])]);
assert.deepEqual(plTyped, Object.values(PRICES).map((n) => [n, n]), 'plan cards in pl/index.html');
assert.ok(plHome.includes(`od ${plEuro(PRICES.solo)} miesięcznie`), 'hero line in pl/index.html');
assert.ok(plHome.includes(`dostęp Solo, ${plEuro(PASS)}.</b> Jeśli zostaniesz, ${plEuro(PASS)} zaliczymy`), 'pass in pl/index.html');
for (const [id, name] of [['solo', 'Solo'], ['team', 'Team'], ['pro', 'Pro']])
  assert.ok(plRequest.includes(`<option value="${id}">${name}, ${plEuro(PRICES[id])} miesięcznie`), `${name} option in pl/hosting/index.html`);

// CHECKOUT=live copy: every plan button carries a live variant, the live notices exist, and the contact shows in both languages.
for (const page of [home, plHome])
  assert.equal([...page.matchAll(/<span data-live>(Subscribe to|Subskrybuj|Buy|Kup) [^<]+<\/span><\/a>/g)].length, 4, 'four plan buttons with a live label');
for (const page of [request, plRequest]) {
  assert.match(page, /<p>[^<]*<a href="mailto:support@taskcell\.dev">support@taskcell\.dev<\/a>\.<\/p>/, 'contact address in the hosting page body');
  assert.match(page, /<p data-live><b>(Payment received|Płatność przyjęta)\. /, 'live payment notice');
  assert.doesNotMatch(page.match(/<p data-live>.*<\/p>/g).join(''), /test/i, 'no test wording in live copy');
}
// Hosted plans take an API key only: a subscription-only answer says so, EN and PL; live copy drops "planned".
assert.ok(evaluate({ ...base, models: ['claude'] }).promises.some((p) => /provider API key.*self-host/.test(p)));
assert.ok(pl.evaluate({ ...base, models: ['claude'] }).promises.some((p) => /kluczu API dostawcy/.test(p)));
assert.ok(!evaluate({ ...base, models: ['api'] }, true).promises.some((p) => /planned/i.test(p)));
assert.ok(!evaluate({ ...base, tests: 'sometimes' }, true).alt.includes('planned') && !evaluate({ ...base, team: 'more' }, true).plan.note.includes('planned'));
const siteJs = read('site.js');
assert.ok(siteJs.includes("root.dataset.checkout === 'live'") && siteJs.includes('checkoutHref(r.plan.id'), 'quiz links to checkout when live');
// Switching the billing period while a result is shown: title and checkout link follow it, EN and PL.
const { checkoutHref, planTitle } = await import('./src/quiz.js');
const plQuiz = pl;
for (const [mod, lang, monthly, yearly] of [[{ evaluate, planTitle, checkoutHref }, 'en', 'Team, €39 a month', 'Team, €31.20 a month, billed yearly'], [plQuiz, 'pl', 'Team, 39\u00a0€ miesięcznie', 'Team, 31,20\u00a0€ miesięcznie, płatne rocznie']]) {
  const { plan } = mod.evaluate(base, true);
  assert.equal(plan.name, monthly);
  assert.equal(plan.nameYearly, yearly);
  assert.equal((mod.planTitle ?? planTitle)(plan, false), monthly);
  assert.equal((mod.planTitle ?? planTitle)(plan, true), yearly);
  assert.equal((mod.checkoutHref ?? checkoutHref)(plan.id, false, lang), `/checkout?plan=team&period=monthly&lang=${lang}`);
  assert.equal((mod.checkoutHref ?? checkoutHref)(plan.id, true, lang), `/checkout?plan=team&period=yearly&lang=${lang}`);
}
assert.equal(planTitle(evaluate({ ...base, team: 'more' }).plan, true), evaluate({ ...base, team: 'more' }).plan.name);
// site.js needs a DOM, so the wiring is checked in its source: the billing listener calls paintPrices, and paintPrices itself
// (not only showResult) rewrites the shown result's title and checkout link.
const paintBody = siteJs.slice(siteJs.indexOf('const paintPrices = () => {'), siteJs.indexOf('\n};', siteJs.indexOf('const paintPrices = () => {')));
assert.ok(siteJs.includes("billing.addEventListener('change', paintPrices)"), 'site.js: a billing change repaints');
assert.ok(paintBody.includes('checkoutHref(rl.dataset.checkoutPlan, yearly, root.lang)') && paintBody.includes('planTitle({ name: rp.dataset.name'), 'site.js: paintPrices rewrites the shown quiz result');
assert.ok(siteJs.includes('paintPrices(); // the title follows'), 'site.js: showResult paints the result for the current period');

// Polish live wording (CHECKOUT=live): no "planned" copy anywhere.
assert.equal(pl.evaluate({ ...base, team: 'more' }, true).plan.note, 'Plany kończą się na 6 runach naraz. Napisz, czego potrzebujesz.');
assert.equal(pl.evaluate({ ...base, team: 'more' }).plan.note, 'Planowane plany kończą się na 6 runach naraz. Napisz, czego potrzebujesz.');
assert.equal(pl.evaluate({ ...base, tests: 'sometimes' }, true).alt, `Tańszy pierwszy krok: 7-dniowy dostęp Solo za ${plEuro(PASS)}, zaliczany na poczet pierwszego miesiąca, jeśli zostaniesz.`);
assert.ok(pl.evaluate({ ...base, models: ['api'] }, true).promises.includes('W planach hostowanych modele działają na twoich własnych kluczach API, bez naszej marży.'));
assert.ok(pl.evaluate({ ...base, models: ['api'] }).promises.includes('W planach dla hostingu: modele działają na twoich własnych kluczach API, bez naszej marży.'));

console.log('quiz rules and prices ok');
