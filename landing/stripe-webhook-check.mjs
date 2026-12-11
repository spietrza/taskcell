// Self-check for stripe-webhook.js: bad signatures are refused, a repeated delivery records one order,
// and a paid pass is credited once, to the subscription bought later with the same email. Runs against an in-memory
// stand-in for the database and for Stripe.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleStripeWebhook, retryConsentMails } from './stripe-webhook.js';

const SECRET = 'whsec_test';
const rows = new Map();
const consents = new Map();
// Run once before the next line-item answer: another event handled while that Stripe call is in flight.
let duringLineItems = null;
const ORDERS = {
  prepare: (sql) => ({
    bind: (...args) => ({
      run: async () => {
        if (sql.startsWith('INSERT OR IGNORE INTO consents')) return void (consents.has(args[0]) || consents.set(args[0], args[1]));
        if (sql.startsWith('INSERT') && !rows.has(args[0])) rows.set(args[0], { pass_credited: 0, livemode: args[2], customer: args[3], email: args[4], price: args[5], subscription: args[6], consent_at: sql.includes('(SELECT consent_at FROM consents WHERE session_id = ?1 AND ?10 IS NOT NULL)') && args[9] ? consents.get(args[0]) ?? null : null, consent_scope: args[9], consent_lang: args[10], consent_mail_sent: 0, consent_mail_tries: 0, amount_total: args[7], currency: args[8] });
        if (sql.startsWith('UPDATE orders SET pass_credited')) for (const id of args) rows.get(id).pass_credited = 2;
        if (sql.startsWith('UPDATE orders SET consent_mail_sent')) rows.get(args[0]).consent_mail_sent = 1;
        if (sql.startsWith('UPDATE orders SET consent_mail_tries')) rows.get(args[0]).consent_mail_tries++;
        if (sql.startsWith('UPDATE orders SET consent_at') && rows.get(args[0])?.consent_scope && !rows.get(args[0]).consent_at) rows.get(args[0]).consent_at = consents.get(args[0]);
        if (sql.startsWith('UPDATE orders SET paid_amount')) Object.assign(rows.get(args[3]), { paid: args[0], payout: args[1], payoutCurrency: args[2] });
      },
      first: async () => {
        if (sql.includes('FROM consents')) return consents.has(args[0]) ? { consent_at: consents.get(args[0]) } : null;
        const [livemode, email, currency] = args;
        const same = (r) => r.livemode === livemode && r.email?.toLowerCase() === email.toLowerCase() && r.currency === currency;
        if (sql.includes('subscription IS NOT NULL')) {
          const hit = [...rows].find(([, r]) => r.subscription && r.customer && same(r) && !r.pass_credited);
          return hit ? { session_id: hit[0], customer: hit[1].customer } : null;
        }
        if (!sql.includes("price = 'solo_pass'")) return rows.get(args[0]);
        const hit = [...rows].find(([, r]) => r.price === 'solo_pass' && same(r) && r.pass_credited < 2 && r.amount_total > 0);
        return hit ? { session_id: hit[0], customer: hit[1].customer, amount_total: hit[1].amount_total, pass_credited: hit[1].pass_credited } : null;
      },
    }),
    // The cron's query: unsent consent emails (the stand-in ignores the backoff time).
    all: async () => ({ results: [...rows].filter(([, r]) => r.consent_at && r.email && !r.consent_mail_sent).map(([session_id]) => ({ session_id })) }),
  }),
};
const mails = [];
let mailOk = true;
const env = { ORDERS, RESEND_API_KEY: 're_test', STRIPE_WEBHOOK_SECRET_TEST: SECRET, STRIPE_KEY_TEST: 'sk_test_x' };

const credits = [];
let chargeReads = 0;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
let creditFails = false;
const balances = {};
globalThis.fetch = async (url, init) => {
  if (String(url) === 'https://api.resend.com/emails') {
    mails.push({ ...JSON.parse(init.body), key: init.headers['Idempotency-Key'], auth: init.headers.Authorization });
    return mailOk ? Response.json({ id: 'email_1' }) : new Response('not accepted', { status: 500 });
  }
  if (String(url).includes('/line_items') && duringLineItems) {
    const other = duringLineItems;
    duringLineItems = null;
    await other();
  }
  if (String(url).includes('/line_items')) return Response.json({ data: [{ price: { lookup_key: String(url).includes('cs_sub') ? 'solo_monthly' : 'solo_pass' } }] });
  // The first read finds the charge without its balance transaction yet, as Stripe sometimes answers right after a checkout.
  if (String(url).includes('/charges?')) return Response.json({ data: [{ paid: true, amount: 800, balance_transaction: chargeReads++ ? { net: 3150, currency: 'pln' } : null }] });
  // A pass credited before deployment sits on its own customer's balance until it is moved.
  if (/customers\/cus_\w+$/.test(String(url))) return Response.json({ balance: balances[String(url).split('/')[5]] ?? 0 });
  if (creditFails) return new Response('down', { status: 500 });
  credits.push([String(url).split('/')[5], init.body.get('amount'), init.headers['Idempotency-Key']]);
  return Response.json({});
};

const checkout = (id, object) => JSON.stringify({ id: `evt_${id}`, type: 'checkout.session.completed', livemode: false, data: { object: { id, payment_status: 'paid', ...object } } });
const subscribe = (id, n, currency, email) => checkout(id, { customer: `cus_${n}`, subscription: `sub_${n}`, amount_total: 900, currency, customer_details: { email } });
const event = checkout('cs_1', { customer: 'cus_1', amount_total: 800, currency: 'eur', customer_details: { email: 'Ann@example.com' } });
const sign = (body, secret = SECRET, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const post = (body, signature = sign(body)) => handleStripeWebhook(new Request('https://taskcell.dev/stripe/webhook', { method: 'POST', body, headers: { 'stripe-signature': signature } }), env, ctx);

assert.equal((await post(event, sign(event, 'whsec_other'))).status, 400, 'a wrong secret is refused');
assert.equal((await post(event, sign(event, SECRET, 1))).status, 400, 'an old timestamp is refused');
assert.equal((await post(event, sign(event, SECRET, 'NaN'))).status, 400, 'a non-numeric timestamp is refused');
assert.equal((await post(event.replace('800', '1'), sign(event))).status, 400, 'a changed body is refused');
assert.equal((await post(event.replace('false', 'true'), sign(event.replace('false', 'true')))).status, 400, 'a live event is not accepted on the test secret');
assert.equal(rows.size, 0);

assert.equal((await post(event)).status, 200);
assert.equal((await post(event)).status, 200);
assert.equal(rows.size, 1, 'two deliveries, one order');
assert.deepEqual(credits, [], 'the pass alone credits nobody: its customer is not handed to a later checkout');

// A subscription in another currency or with another email does not take the pass.
await post(subscribe('cs_sub_usd', 2, 'usd', 'ann@example.com'));
await post(subscribe('cs_sub_other', 3, 'eur', 'bob@example.com'));
assert.deepEqual(credits, []);

const sub = subscribe('cs_sub_1', 4, 'eur', 'ann@example.com');
creditFails = true;
await assert.rejects(post(sub), 'a failed credit is not swallowed');
creditFails = false;
assert.equal((await post(sub)).status, 200);
assert.equal((await post(sub)).status, 200);
assert.deepEqual(credits, [['cus_4', '-800', 'pass-credit-cs_1']], 'the pass is credited once, to the subscriber with its email');
assert.equal(rows.get('cs_1').pass_credited, 2);
await post(subscribe('cs_sub_2', 5, 'eur', 'ann@example.com'));
assert.equal(credits.length, 1, 'a used pass is not credited again');

// The subscription's event can arrive before the pass's: the pass then finds the subscription.
await post(subscribe('cs_sub_early', 6, 'eur', 'cat@example.com'));
await post(checkout('cs_early_pass', { customer: 'cus_7', amount_total: 800, currency: 'eur', customer_details: { email: 'cat@example.com' } }));
assert.deepEqual(credits.slice(1), [['cus_6', '-800', 'pass-credit-cs_early_pass']], 'a pass arriving after its subscription is credited to it');
assert.equal(rows.get('cs_sub_early').pass_credited, 2);

// A pass paid before deployment was credited to its own customer: that credit is moved to the new subscriber.
rows.set('cs_old_pass', { pass_credited: 1, livemode: 0, customer: 'cus_old', email: 'dan@example.com', price: 'solo_pass', amount_total: 800, currency: 'eur' });
balances.cus_old = -800;
credits.length = 0;
await post(subscribe('cs_sub_dan', 8, 'eur', 'dan@example.com'));
assert.deepEqual(credits, [['cus_8', '-800', 'pass-transfer-cs_old_pass'], ['cus_old', '800', 'pass-move-cs_old_pass']], 'an earlier pass credit is moved to the subscriber');
assert.equal(rows.get('cs_old_pass').pass_credited, 2);
// One whose credit its own customer already used is marked used and credits nothing.
rows.set('cs_used_pass', { pass_credited: 1, livemode: 0, customer: 'cus_used', email: 'eve@example.com', price: 'solo_pass', amount_total: 800, currency: 'eur' });
credits.length = 0;
await post(subscribe('cs_sub_eve', 9, 'eur', 'eve@example.com'));
assert.deepEqual(credits, []);
assert.equal(rows.get('cs_used_pass').pass_credited, 2);

await Promise.all(pending);
assert.deepEqual([rows.get('cs_1').paid, rows.get('cs_1').payout, rows.get('cs_1').payoutCurrency], [800, 3150, 'pln'], 'charged and paid-out amounts are kept side by side');
console.log('stripe-webhook-check: ok');

// The accepted terms box is stored with the order, with its time and the disclosure the session names; a checkout without it stores nothing.
const PASS_TEXT = { consent_scope: 'start+waiver', consent_lang: 'pl' };
const accepted = (id, type, created, payment_status, metadata = PASS_TEXT) => JSON.stringify({ id: `evt_${id}_${created}`, created, type, livemode: false, data: { object: { id, payment_status, metadata, consent: { terms_of_service: 'accepted' }, amount_total: 800, currency: 'eur', customer_details: { email: 'cy@example.com' } } } });
mails.length = 0;
await post(accepted('cs_c', 'checkout.session.completed', 1796983200, 'paid'));
assert.deepEqual([rows.get('cs_c').consent_at, rows.get('cs_c').consent_scope], ['2026-12-11T10:00:00.000Z', 'start+waiver']);
assert.equal(rows.get('cs_1').consent_at, null);
assert.deepEqual([mails.length, mails[0].to, mails[0].from, mails[0].subject, mails[0].key, mails[0].auth], [1, ['cy@example.com'], 'Taskcell <billing@taskcell.dev>', 'Potwierdzenie zamówienia Taskcell', 'consent-cs_c', 'Bearer re_test'], 'the consent mail goes through Resend in the language of the text shown');
assert.match(mails[0].text, /tracisz prawo odstąpienia/);

// Without the marker checkout.js writes, an accepted box does not say which text was accepted: no consent is recorded.
await post(accepted('cs_nomark', 'checkout.session.completed', 1796983200, 'paid', {}));
assert.deepEqual([rows.get('cs_nomark').consent_at, rows.get('cs_nomark').consent_scope], [null, null]);
// The marker, not the price, gives the scope: a subscription's text has no waiver.
await post(accepted('cs_startonly', 'checkout.session.completed', 1796983200, 'paid', { consent_scope: 'start', consent_lang: 'en' }));
assert.equal(rows.get('cs_startonly').consent_scope, 'start');

// A delayed payment: the consent time is the checkout's completion, not the payment that succeeds days later.
assert.equal((await post(accepted('cs_async', 'checkout.session.completed', 1796983200, 'unpaid'))).status, 200);
assert.equal(rows.has('cs_async'), false, 'no order before the payment');
await post(accepted('cs_async', 'checkout.session.async_payment_succeeded', 1797242400, 'paid'));
assert.equal(rows.get('cs_async').consent_at, '2026-12-11T10:00:00.000Z');
// A payment event delivered before its completion event still records the paid order; the completion event fills in the time
// and sends the email.
mails.length = 0;
assert.equal((await post(accepted('cs_early', 'checkout.session.async_payment_succeeded', 1797242400, 'paid'))).status, 200);
assert.deepEqual([rows.get('cs_early').consent_at, rows.get('cs_early').consent_scope, mails.length], [null, 'start+waiver', 0], 'the paid order is recorded, without a time yet');
assert.equal((await post(accepted('cs_early', 'checkout.session.completed', 1796983200, 'unpaid'))).status, 200);
assert.deepEqual([rows.get('cs_early').consent_at, rows.get('cs_early').consent_mail_sent, mails.length], ['2026-12-11T10:00:00.000Z', 1, 1]);
// The completion event handled while the payment event waits for its line items: the order still gets the time and the email.
mails.length = 0;
duringLineItems = () => post(accepted('cs_race', 'checkout.session.completed', 1796983200, 'unpaid'));
assert.equal((await post(accepted('cs_race', 'checkout.session.async_payment_succeeded', 1797242400, 'paid'))).status, 200);
assert.deepEqual([rows.get('cs_race').consent_at, rows.get('cs_race').consent_mail_sent, mails.length], ['2026-12-11T10:00:00.000Z', 1, 1]);
console.log('stripe-webhook-check: consent ok');

// A consent email Resend does not accept is backed off and sent by the cron, not left to Stripe's redelivery; then sent once.
mails.length = 0;
mailOk = false;
const consented = accepted('cs_m', 'checkout.session.completed', 1796983200, 'paid');
assert.equal((await post(consented)).status, 200, 'a failed consent mail does not fail the recorded order');
assert.deepEqual([rows.get('cs_m').consent_mail_sent, rows.get('cs_m').consent_mail_tries], [0, 1]);
await retryConsentMails({ ...env, RESEND_API_KEY: undefined });
assert.deepEqual([rows.get('cs_m').consent_mail_tries, mails.length], [2, 1], 'no key: stays unsent and is backed off');
mailOk = true;
await retryConsentMails(env);
assert.deepEqual([rows.get('cs_m').consent_mail_sent, mails.length, mails[1].key], [1, 2, 'consent-cs_m']);
await retryConsentMails(env);
assert.equal((await post(consented)).status, 200);
assert.equal(mails.length, 2, 'one failed send, one retry, none after');
