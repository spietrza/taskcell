// Self-check for withdraw.js and the consent mail: a withdrawal needs the order's email and id, is stored once, is confirmed by
// email, and is rate-limited. Runs against an in-memory stand-in for the database and for the mail API.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleWithdraw, retryWithdrawalMails } from './withdraw.js';
import { consentMail } from './stripe-webhook.js';

const orders = { cs_test_abc123: { email: 'Ann@example.com', livemode: 0 } };
const withdrawals = new Map();
let attempts = 0;
let mailOk = true;
const ORDERS = {
  prepare: (sql) => ({
    bind: (...args) => ({
      run: async () => {
        if (sql.startsWith('INSERT INTO rate_limits')) return { meta: { changes: attempts < args[1] ? ++attempts && 1 : 0 } };
        if (sql.startsWith('UPDATE withdrawals SET mail_sent')) withdrawals.get(args[0]).mail_sent = 1;
        if (sql.startsWith('UPDATE withdrawals SET mail_tries')) withdrawals.get(args[0]).mail_tries++;
        if (sql.startsWith('INSERT OR IGNORE INTO withdrawals')) {
          if (withdrawals.has(args[0])) return { meta: { changes: 0 } };
          withdrawals.set(args[0], { email: args[1], lang: args[3], requested_at: '2026-12-11 10:00:00', mail_sent: 0, mail_tries: 0 });
          return { meta: { changes: 1 } };
        }
      },
      first: async () => {
        if (sql.includes('FROM orders')) {
          const o = orders[args[0]];
          return o && o.email.toLowerCase() === args[1].toLowerCase() ? { session_id: args[0], email: o.email, livemode: o.livemode } : null;
        }
        return withdrawals.get(args[0]);
      },
    }),
    // The cron's query: unsent confirmations (the stand-in ignores the backoff time), and it asks for the backoff.
    all: async () => {
      assert.match(sql, /mail_retry_at <= datetime\('now'\)/);
      return { results: [...withdrawals].filter(([, w]) => !w.mail_sent).map(([session_id, w]) => ({ session_id, ...w, email: /JOIN orders/.test(sql) ? (orders[session_id]?.email ?? w.email) : w.email })) };
    },
    run: async () => {},
  }),
};
const mails = [];
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), 'https://api.resend.com/emails');
  mails.push({ ...JSON.parse(init.body), key: init.headers['Idempotency-Key'] });
  return mailOk ? Response.json({ id: 'email_1' }) : new Response('not accepted', { status: 500 });
};
const RESEND_API_KEY = 're_test';
const post = (body, method = 'POST') => handleWithdraw(new Request('https://taskcell.dev/withdraw', { method, body: method === 'POST' ? JSON.stringify(body) : undefined, headers: { 'cf-connecting-ip': '1.2.3.4' } }), { ORDERS, RESEND_API_KEY });

assert.equal((await post({}, 'GET')).status, 405);
assert.equal((await post({ email: 'nope', session: 'cs_test_abc123', confirm: true })).status, 400);
assert.equal((await post({ email: 'ann@example.com', session: 'x', confirm: true })).status, 400);
assert.equal((await post({ email: 'bob@example.com', session: 'cs_test_abc123', confirm: true })).status, 404, 'wrong email');
assert.equal((await post({ email: 'ann@example.com', session: 'cs_test_zzzzzz', confirm: true })).status, 404, 'unknown order');
assert.equal((await post({ email: 'ann@example.com', session: 'cs_test_abc123' })).status, 400, 'no confirmation, no withdrawal');
assert.equal((await post({ email: 'ann@example.com', session: 'cs_test_abc123', confirm: 'yes' })).status, 400);
assert.equal(withdrawals.size, 0);
assert.equal((await post({ email: 'ann@example.com', session: 'cs_test_abc123', confirm: true, pad: 'x'.repeat(5000) })).status, 413, 'oversized body');

// A failed email send is reported as such and retried by the cron without a new submit, in the request's language;
// a sent one is not sent twice, neither by the cron nor by a repeat request.
mailOk = false;
let res = await post({ email: 'ann@example.com', session: 'cs_test_abc123', confirm: true, lang: 'pl' });
assert.equal(withdrawals.get('cs_test_abc123').email, 'Ann@example.com', 'the order email is stored, not the caller spelling');
let out = await res.json();
assert.deepEqual([res.status, out.date, out.emailed], [200, '2026-12-11', false]);
assert.equal(withdrawals.size, 1);
assert.deepEqual(mails[0].to, ['Ann@example.com'], 'the immediate receipt goes to the order email, not the caller spelling');
await retryWithdrawalMails({ ORDERS, RESEND_API_KEY });
assert.equal(withdrawals.get('cs_test_abc123').mail_sent, 0, 'a failed retry stays unsent');
await retryWithdrawalMails({ ORDERS });
assert.deepEqual([withdrawals.get('cs_test_abc123').mail_sent, withdrawals.get('cs_test_abc123').mail_tries], [0, 3], 'no key: stays unsent; every failure is backed off');
mailOk = true;
await retryWithdrawalMails({ ORDERS, RESEND_API_KEY });
assert.deepEqual([withdrawals.get('cs_test_abc123').mail_sent, mails.length], [1, 3]);
assert.deepEqual([mails[2].to, mails[2].from, mails[2].subject, mails[2].key], [['Ann@example.com'], 'Taskcell <billing@taskcell.dev>', 'Odstąpienie od umowy Taskcell', 'withdrawal-cs_test_abc123']);
await retryWithdrawalMails({ ORDERS, RESEND_API_KEY });
out = await (await post({ email: 'ANN@example.com', session: 'cs_test_abc123', confirm: true })).json();
assert.deepEqual([out.emailed, withdrawals.size, mails.length], [true, 1, 3], 'a sent confirmation is not sent again');

attempts = 8;
assert.equal((await post({ email: 'ann@example.com', session: 'cs_test_abc123', confirm: true })).status, 429, 'rate limited');

// The consent mail repeats the request, and for the pass the acknowledgement.
assert.match(consentMail('start+waiver', '2026-12-11T10:00:00.000Z', 'cs_1', 'en')[1], /lose the right of withdrawal/);
assert.doesNotMatch(consentMail('start', '2026-12-11T10:00:00.000Z', 'cs_1', 'en')[1], /lose the right/);
assert.match(consentMail('start+waiver', '2026-12-11T10:00:00.000Z', 'cs_1', 'pl')[1], /tracisz prawo odstąpienia/);

// Pages: both languages have the withdraw page, linked from the terms and every footer.
for (const base of ['dist', 'dist/pl']) {
  assert.ok(readFileSync(`${base}/withdraw/index.html`, 'utf8').includes('id="withdraw"'));
  for (const page of ['index.html', 'hosting/index.html', 'dpa/index.html', 'privacy/index.html', 'terms/index.html', 'withdraw/index.html']) {
    assert.ok(readFileSync(`${base}/${page}`, 'utf8').includes(`href="${base === 'dist' ? '' : '/pl'}/withdraw/"`), `${base}/${page} links to withdraw`);
  }
}
console.log('withdraw-check: ok');

// A row stored before the order spelling was kept (caller's spelling) is retried to the order's email.
orders.cs_test_old999 = { email: 'Old@example.com', livemode: 0 };
withdrawals.set('cs_test_old999', { email: 'old@EXAMPLE.com', lang: 'en', requested_at: '2026-12-10 10:00:00', mail_sent: 0, mail_tries: 0 });
await retryWithdrawalMails({ ORDERS, RESEND_API_KEY });
assert.deepEqual(mails.at(-1).to, ['Old@example.com'], 'a pre-upgrade row is retried to the order email');
