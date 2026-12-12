// Self-check for checkout.js: who gets a checkout, in which currency, and what is asked of Stripe.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkoutMode, currencyFor, handleCheckout } from './checkout.js';
import { AMOUNTS } from './src/prices.js';

assert.deepEqual(['PL', 'DE', 'GB', undefined, 'US', 'JP'].map(currencyFor), ['pln', 'eur', 'eur', 'eur', 'usd', 'usd']);
assert.deepEqual(Object.keys(AMOUNTS), ['eur', 'usd', 'pln'], 'every currency the Worker can pick has prices on the page');

const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), form: init.body && Object.fromEntries(init.body) });
  return Response.json(String(url).includes('/prices') ? { data: [{ id: 'price_1' }] } : { url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
};
const stamp = (ms) => new Date(Date.now() - ms).toISOString().slice(0, 19).replace('T', ' ');
const orders = { cs_pass: { currency: 'pln', created_at: stamp(1000) }, cs_old: { currency: 'pln', created_at: stamp(31 * 24 * 3600 * 1000) } };
const ORDERS = { prepare: () => ({ bind: (id) => ({ first: async () => orders[id] ?? null }) }) };
const go = (query, env, country = 'PL') => {
  const url = new URL(`https://taskcell.dev/checkout?${query}`);
  return handleCheckout(Object.assign(new Request(url), { cf: { country } }), { ORDERS, STRIPE_KEY_TEST: 'sk_test_x', ...env }, url);
};

// Closed by default, and "test" opens only for links that ask for it: the public buttons keep the request page.
assert.equal(checkoutMode({}, new URLSearchParams('test=1')), null);
assert.equal((await go('plan=solo&test=1', {})).headers.get('location'), 'https://taskcell.dev/hosting/?plan=solo');
assert.equal((await go('plan=solo&lang=pl', { CHECKOUT: 'test' })).headers.get('location'), 'https://taskcell.dev/pl/hosting/?plan=solo');
assert.equal((await go('plan=nope&test=1', { CHECKOUT: 'test' })).headers.get('location'), 'https://taskcell.dev/hosting/');
assert.equal(calls.length, 0, 'nothing reaches Stripe while closed');

let res = await go('plan=team&period=yearly&test=1', { CHECKOUT: 'test' }, 'US');
assert.equal(res.status, 303);
assert.match(calls[0].url, /lookup_keys\[\]=team_yearly/);
assert.deepEqual([calls[1].form.mode, calls[1].form.currency, calls[1].form['automatic_tax[enabled]'], calls[1].form.customer_creation], ['subscription', 'usd', 'true', undefined]);

res = await go('plan=pass&lang=pl&test=1', { CHECKOUT: 'test' });
assert.deepEqual([calls[3].form.mode, calls[3].form.currency, calls[3].form.customer_creation], ['payment', 'pln', 'always']);
// The disclosure shown is named in the session metadata; Stripe keeps its own UI language (no locale is forced).
const disclosure = (form) => [form['consent_collection[terms_of_service]'], form['metadata[consent_scope]'], form['metadata[consent_lang]'], form.locale];
assert.deepEqual(disclosure(calls[1].form), ['required', 'start', 'en', undefined]);
assert.deepEqual(disclosure(calls[3].form), ['required', 'start+waiver', 'pl', undefined]);
assert.equal(calls[3].form.success_url, 'https://taskcell.dev/pl/hosting/?paid=pass&test=1&session={CHECKOUT_SESSION_ID}');

await go('plan=solo&pass=cs_pass&test=1', { CHECKOUT: 'test' }, 'DE');
assert.deepEqual([calls[5].form.customer, calls[5].form.currency], [undefined, 'pln'], 'a pass id keeps the currency but never opens the pass customer');
await go('plan=solo&pass=cs_old&test=1', { CHECKOUT: 'test' }, 'DE');
assert.deepEqual([calls[7].form.customer, calls[7].form.currency], [undefined, 'eur'], 'a pass older than 30 days is not accepted');
await go('plan=solo&pass=cs_other&test=1', { CHECKOUT: 'test' }, 'DE');
assert.deepEqual([calls[9].form.customer, calls[9].form.currency], [undefined, 'eur']);

// The consent text actually sent to Stripe, per language and plan: it asks for the start within the withdrawal period, and the
// pass adds the acknowledgement of losing the right. Literal phrases, so an empty or swapped text fails.
const CONSENT = 'custom_text[terms_of_service_acceptance][message]';
const START = { en: /ask us to start the service before the 14-day withdrawal period ends/, pl: /prosisz też o rozpoczęcie usługi przed upływem 14-dniowego terminu na odstąpienie od umowy/ };
const WAIVER = { en: /you lose the right of withdrawal once the 7-day pass has been fully provided/, pl: /tracisz prawo odstąpienia od umowy/ };
const consentFor = async (query) => {
  const before = calls.length;
  await go(`${query}&test=1`, { CHECKOUT: 'test' });
  return calls[before + 1].form[CONSENT];
};
for (const lang of ['en', 'pl']) {
  const sfx = lang === 'pl' ? '&lang=pl' : '';
  const sub = await consentFor(`plan=solo${sfx}`);
  const pass = await consentFor(`plan=pass${sfx}`);
  assert.match(sub, START[lang], `${lang} subscription: start request`);
  assert.doesNotMatch(sub, WAIVER[lang], `${lang} subscription: no waiver`);
  assert.match(pass, START[lang], `${lang} pass: start request`);
  assert.match(pass, WAIVER[lang], `${lang} pass: waiver acknowledgement`);
}

// The Worker's page rewrite per CHECKOUT mode, on the built pages (run after build.mjs). Node has no HTMLRewriter, so a
// small one stands in: it knows the selectors worker.js uses (tag, #id, [attr], comma lists) and what its handlers call.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const TOKEN = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>|<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s=>/"']+(?:=(?:"[^"]*"|'[^']*'|[^\s>"'=]+))?)*)\s*\/?>/g;
const matches = (sel, tag, attrs) =>
  sel.split(',').map((s) => s.trim()).some((s) =>
    s.startsWith('#') ? attrs.get('id') === s.slice(1) : s.startsWith('[') ? attrs.has(s.slice(1, -1)) : s === tag);
globalThis.HTMLRewriter = class {
  handlers = [];
  on(sel, handler) {
    this.handlers.push([sel, handler]);
    return this;
  }
  transform(res) {
    const run = async () => {
      const html = await res.text();
      let out = '';
      let at = 0;
      let skip = null; // { tag, depth, then }: dropping an element's content up to its end tag
      for (const m of html.matchAll(TOKEN)) {
        const [whole, , close, rawTag, rawAttrs = ''] = m;
        if (!skip) out += html.slice(at, m.index);
        at = m.index + whole.length;
        const tag = rawTag?.toLowerCase();
        if (skip) {
          if (tag === skip.tag) skip.depth += close ? -1 : 1;
          if (skip.depth === 0) {
            out += skip.then;
            skip = null;
          }
          continue;
        }
        if (!tag || close) {
          out += whole;
          continue;
        }
        const attrs = new Map([...rawAttrs.matchAll(/([^\s=]+)(?:="([^"]*)")?/g)].map((a) => [a[1], a[2] ?? '']));
        let removed = false;
        let inner;
        const el = {
          tagName: tag,
          hasAttribute: (n) => attrs.has(n),
          getAttribute: (n) => attrs.get(n) ?? null,
          setAttribute: (n, v) => attrs.set(n, v),
          removeAttribute: (n) => attrs.delete(n),
          remove: () => (removed = true),
          setInnerContent: (c) => (inner = c),
        };
        for (const [sel, h] of this.handlers) if (matches(sel, tag, attrs)) await h.element(el);
        const start = `<${tag}${[...attrs].map(([n, v]) => (v === '' && !rawAttrs.includes(`${n}=`) ? ` ${n}` : ` ${n}="${v}"`)).join('')}>`;
        if (removed) {
          if (!VOID.has(tag)) skip = { tag, depth: 1, then: '' };
        } else if (inner !== undefined) {
          out += start + inner;
          skip = { tag, depth: 1, then: `</${tag}>` };
        } else out += start;
      }
      return out + (skip ? '' : html.slice(at));
    };
    return run().then((body) => new Response(body, res));
  }
};
const { default: worker } = await import('./worker.js');
const dist = new URL('./dist/', import.meta.url);
const ASSETS = {
  fetch: async (req) => {
    const path = new URL(req.url ?? req).pathname.slice(1);
    return new Response(readFileSync(new URL(path.endsWith('/') || path === '' ? `${path}index.html` : path, dist)), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  },
};
globalThis.fetch = async () => new Response('', { status: 503 }); // the security scores keep the page's text
const page = async (path, CHECKOUT, query = '') => {
  const log = console.log;
  console.log = () => {};
  try {
    const res = await worker.fetch(Object.assign(new Request(`https://taskcell.dev${path}${query}`), { cf: { country: 'DE' } }), { ASSETS, CHECKOUT }, {});
    return await res.text();
  } finally {
    console.log = log;
  }
};
// The page-view log keeps only a plain label as its source.
const logged = async (path, referer) => {
  const lines = [];
  const log = console.log;
  console.log = (l) => lines.push(JSON.parse(l));
  try {
    const headers = referer ? { referer } : {};
    await worker.fetch(Object.assign(new Request(`https://taskcell.dev${path}`, { headers }), { cf: { country: 'DE' } }), { ASSETS }, {});
  } finally {
    console.log = log;
  }
  return lines[0].source;
};
assert.equal(await logged('/?ref=producthunt'), 'producthunt');
assert.equal(await logged('/?utm_source=a%40b.example%20name'), 'other', 'free text is not stored');
assert.equal(await logged('/?ref=' + 'a'.repeat(41)), 'other');
assert.equal(await logged('/', 'https://news.ycombinator.com/item?id=1'), 'news.ycombinator.com');
const LIVE = ['data-live', 'Hosting is open', 'Hosting już działa', 'Subscribe to', 'Subskrybuj', 'Buy the', 'Kup 7', 'Payment received', 'Płatność przyjęta', 'Hosted factory ·', 'Fabryka w hostingu ·'];
const PLANNED = ['data-planned', 'Request Solo', 'Poproś o Solo', 'Request a hosted factory', 'Poproś o fabrykę', 'Hosting is planned', 'Hosting w planach', 'not open yet', 'jeszcze nie ruszył',
  'None of this exists yet', 'Nic z tego jeszcze nie istnieje', 'planned price', 'planowaną', '· planned', '· w planach', 'Test payment', 'Płatność testowa', 'placeholder form'];
// Every mode and the query that selects it: unset and unknown values are closed, "test" opens only with ?checkout=test.
const CLOSED = [[undefined, ''], ['test', ''], ['test', '?checkout=live'], ['bogus', '?checkout=test'], [undefined, '?checkout=test']];
for (const path of ['/', '/pl/', '/hosting/', '/pl/hosting/', '/terms/', '/pl/terms/', '/privacy/', '/pl/privacy/', '/dpa/', '/pl/dpa/']) {
  for (const [mode, query] of CLOSED) {
    const html = await page(path, mode, query);
    for (const s of LIVE) assert.ok(!html.includes(s), `${path}${query} with CHECKOUT=${mode}: live copy "${s}" is served`);
    assert.ok(html.includes('data-planned'), `${path}${query} with CHECKOUT=${mode}: planned copy kept`);
    assert.ok(!html.includes('data-checkout'), `${path}${query} with CHECKOUT=${mode}: not marked open`);
  }
  const test = await page(path, 'test', '?checkout=test');
  assert.ok(test.includes('data-checkout="test"'), `${path} with CHECKOUT=test and ?checkout=test: page marked test`);
  assert.ok(test.includes('data-planned'), `${path} in test mode: planned copy kept`);
  for (const s of LIVE) assert.ok(!test.includes(s), `${path} in test mode: live copy "${s}" is served`);
  const live = await page(path, 'live', '?checkout=test');
  for (const s of PLANNED) assert.ok(!live.includes(s), `${path} with CHECKOUT=live: planned copy "${s}" is served`);
  assert.ok(live.includes('data-checkout="live"'), `${path} with CHECKOUT=live: page marked live`);
}
for (const path of ['/hosting/', '/pl/hosting/']) {
  const planned = await page(path);
  assert.equal(planned.match(/<title[^>]*>/g).length, 1, `${path}: one <title>`);
  assert.equal((await page(path, 'live')).match(/<title[^>]*>/g).length, 1, `${path} live: one <title>`);
  assert.ok(planned.includes('>support@taskcell.dev</a>.</p>'), `${path}: contact address`);
}
assert.ok((await page('/')).includes('Hosting is not open yet'), 'unset: hosting is not open');
// The quiz's hosting hint follows the mode, EN and PL.
for (const [path, planned, live] of [['/', 'In the planned hosted version', '>In the hosted version'], ['/pl/', 'W planowanej wersji z hostingiem', '>W wersji z hostingiem']]) {
  for (const [mode, query] of CLOSED) {
    const html = await page(path, mode, query);
    assert.ok(html.includes(planned) && !html.includes(live), `${path}${query} with CHECKOUT=${mode}: planned quiz hint`);
  }
  const html = await page(path, 'live');
  assert.ok(html.includes(live) && !html.includes(planned), `${path} with CHECKOUT=live: live quiz hint`);
}
// Live without JavaScript: every plan button reaches the checkout, in the page's language.
for (const [path, lang] of [['/', 'en'], ['/pl/', 'pl']]) {
  const html = await page(path, 'live');
  for (const plan of ['solo', 'team', 'pro', 'pass']) assert.ok(html.includes(`href="/checkout?plan=${plan}&period=monthly&lang=${lang}"`), `${path}: ${plan} button reaches checkout`);
  assert.ok(!html.includes('/hosting/?plan='), `${path}: no plan button loops to the request page`);
}
assert.ok((await page('/', 'live')).includes('Subscribe to Solo') && (await page('/pl/', 'live')).includes('Subskrybuj Solo'), 'live plan buttons');
// A failed llms.txt asset keeps its status and headers instead of becoming a Markdown 200.
{
  const missing = new Response('gone', { status: 503, headers: { 'X-Asset': 'kept' } });
  const res = await worker.fetch(new Request('https://taskcell.dev/llms.txt'), { ASSETS: { fetch: async () => missing }, CHECKOUT: 'live' }, {});
  assert.equal(res.status, 503, 'llms.txt: an asset failure keeps its status');
  assert.equal(res.headers.get('x-asset'), 'kept', 'llms.txt: an asset failure keeps its headers');
}
{
  // The Markdown route sets Vary on the result: an immutable failed asset must not make it throw.
  const missing = new Response('gone', { status: 503 });
  Object.defineProperty(missing.headers, 'set', { value: () => { throw new TypeError('immutable headers'); } });
  const res = await worker.fetch(new Request('https://taskcell.dev/', { headers: { accept: 'text/markdown' } }), { ASSETS: { fetch: async () => missing }, CHECKOUT: 'live' }, {});
  assert.equal(res.status, 503, 'markdown home: an asset failure keeps its status');
  assert.equal(res.headers.get('vary'), 'Accept', 'markdown home: Vary set on a failed asset');
}
{
  const asset = new Response('# Taskcell\n', { headers: { 'X-Robots-Tag': 'all' } });
  const res = await worker.fetch(new Request('https://taskcell.dev/llms.txt'), { ASSETS: { fetch: async () => asset }, CHECKOUT: 'live' }, {});
  assert.equal(res.headers.get('x-robots-tag'), 'all', 'llms.txt: _headers survive the mode filter');
}

// llms.txt, served directly and as the home page's Markdown, says only what fits the mode, with no markers left.
const llmsOf = async (CHECKOUT, markdown) => {
  const asset = new Response(readFileSync(new URL('src/llms.txt', import.meta.url)));
  const res = await worker.fetch(new Request(`https://taskcell.dev${markdown ? '/' : '/llms.txt'}`, { headers: markdown ? { accept: 'text/markdown' } : {} }), { ASSETS: { fetch: async () => asset }, CHECKOUT }, {});
  assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8', `llms.txt with CHECKOUT=${CHECKOUT}: served as Markdown`);
  return res.text();
};
for (const markdown of [false, true]) {
  for (const mode of [undefined, 'test']) {
    const text = await llmsOf(mode, markdown);
    assert.ok(text.includes('cannot be bought today') && !text.includes('is open and can be bought') && !text.includes('<!--'), `llms.txt with CHECKOUT=${mode}: closed`);
  }
  const text = await llmsOf('live', markdown);
  assert.ok(text.includes('is open and can be bought') && !text.includes('cannot be bought') && !text.includes('<!--'), 'llms.txt with CHECKOUT=live: open');
}

// A live plan button, followed through the Worker with Stripe stubbed, ends at a Stripe checkout and not on the request page.
const stripeCalls = [];
globalThis.fetch = async (url, init) => {
  stripeCalls.push(String(url));
  return Response.json(String(url).includes('/prices') ? { data: [{ id: 'price_live' }] } : { url: 'https://checkout.stripe.com/c/pay/cs_live_1' });
};
for (const [path, lang] of [['/', 'en'], ['/pl/', 'pl']]) {
  const html = await page(path, 'live');
  for (const plan of ['solo', 'team', 'pro', 'pass']) {
    const href = html.match(new RegExp(`href="(/checkout\\?plan=${plan}[^"]*)"`))[1].replaceAll('&amp;', '&');
    const res = await worker.fetch(Object.assign(new Request(`https://taskcell.dev${href}`), { cf: { country: 'DE' } }), { ASSETS, CHECKOUT: 'live', STRIPE_KEY_LIVE: 'sk_live_x', ORDERS }, {});
    assert.equal(res.status, 303, `${path} ${plan}: live link redirects`);
    assert.equal(res.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_live_1', `${path} ${plan}: live link ends at Stripe`);
  }
}
assert.ok(stripeCalls.length > 0, 'the live links reached Stripe');
console.log('checkout-check: ok');
