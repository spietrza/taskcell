// Online withdrawal (POST /withdraw, JSON {email, session, lang}): the buyer gives the order email and the order (Stripe checkout
// session) id; a match is stored in `withdrawals` for us to refund by hand and confirmed on screen and by email. No other
// authentication: the session id is the proof. Attempts are limited per client address (hashed, kept one hour).
// A confirmation email that fails is sent again by the Worker's cron (retryWithdrawalMails), not only on a repeat request.
import { backoff, due, sendMail } from './mail.js';

const LIMIT = 8;
const MAX_BODY = 2048;
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function hashed(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The request body as text, read chunk by chunk so an oversized one is abandoned early; null when it exceeds MAX_BODY bytes. */
async function readBounded(request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY) return null;
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > MAX_BODY) return null;
      text += decoder.decode(chunk, { stream: true });
    }
  }
  return text + decoder.decode();
}

export function withdrawalMail(lang, date, sessionId) {
  return lang === 'pl'
    ? ['Odstąpienie od umowy Taskcell', `Przyjęliśmy Twoje oświadczenie o odstąpieniu od umowy (zamówienie: ${sessionId}) z dnia ${date}.\n\nZwrot środków rozpatrzymy i zrealizujemy w ciągu 14 dni tą samą metodą płatności. Jeśli usługa została już częściowo wykonana, odliczymy płatność za dni wykonane.`]
    : ['Taskcell withdrawal received', `We received your declaration of withdrawal from the contract (order id: ${sessionId}) on ${date}.\n\nWe will process the refund within 14 days, by the same payment method. If the service was already partly provided, we deduct the days already provided.`];
}

export async function handleWithdraw(request, env) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  let body;
  try {
    const text = await readBounded(request);
    if (text === null) return json({ error: 'request' }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ error: 'request' }, 400);
  }
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  const session = typeof body?.session === 'string' ? body.session.trim() : '';
  if (body?.confirm !== true) return json({ error: 'request' }, 400);
  const lang = body?.lang === 'pl' ? 'pl' : 'en';
  if (!/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(email) || email.length > 320 || !/^cs_[A-Za-z0-9_]{6,200}$/.test(session)) return json({ error: 'request' }, 400);

  const key = await hashed(request.headers.get('cf-connecting-ip') ?? 'unknown');
  // One atomic statement counts and records the attempt, so parallel requests cannot all pass below the limit.
  const attempt = await env.ORDERS.prepare("INSERT INTO rate_limits (key) SELECT ?1 WHERE (SELECT count(*) FROM rate_limits WHERE key = ?1 AND at >= datetime('now', '-1 hour')) < ?2").bind(key, LIMIT).run();
  if (!attempt?.meta?.changes) return json({ error: 'rate' }, 429);

  const order = await env.ORDERS.prepare('SELECT session_id, email, livemode FROM orders WHERE session_id = ? AND lower(email) = lower(?)').bind(session, email).first();
  if (!order) return json({ error: 'not_found' }, 404);
  // One request per order: a repeat returns the first one, with its date.
  await env.ORDERS.prepare('INSERT OR IGNORE INTO withdrawals (session_id, email, livemode, lang) VALUES (?, ?, ?, ?)').bind(session, order.email, order.livemode, lang).run();
  const row = await env.ORDERS.prepare('SELECT requested_at, mail_sent FROM withdrawals WHERE session_id = ?').bind(session).first();
  const date = row.requested_at.slice(0, 10);
  // The email is tried now and, until the provider accepts it, again by the cron and on every repeat; the page says only what really happened.
  const emailed = Boolean(row.mail_sent) || (await sendWithdrawalMail(env, session, order.email, lang, date));
  return json({ ok: true, date, emailed });
}

/** Sends the confirmation of one withdrawal and marks it sent once the provider accepts it; true when it was. */
async function sendWithdrawalMail(env, session, email, lang, date) {
  if (!(await sendMail(env, email, ...withdrawalMail(lang, date, session), `withdrawal-${session}`))) {
    await env.ORDERS.prepare(`UPDATE withdrawals SET ${backoff('mail_tries', 'mail_retry_at')} WHERE session_id = ?`).bind(session).run();
    return false;
  }
  await env.ORDERS.prepare('UPDATE withdrawals SET mail_sent = 1 WHERE session_id = ?').bind(session).run();
  return true;
}

/** Cron: sends every withdrawal confirmation the provider has not accepted yet and that is past its backoff, to the email and in the language of the request. */
export async function retryWithdrawalMails(env) {
  // The order's email, not the stored one: a row written before requests stored the order spelling may hold the caller's.
  const { results = [] } = await env.ORDERS.prepare(`SELECT w.session_id, COALESCE(o.email, w.email) AS email, w.lang, w.requested_at FROM withdrawals w LEFT JOIN orders o ON o.session_id = w.session_id WHERE w.mail_sent = 0 AND ${due('w.mail_retry_at')} ORDER BY w.mail_tries LIMIT 50`).all();
  for (const w of results) await sendWithdrawalMail(env, w.session_id, w.email, w.lang, w.requested_at.slice(0, 10));
}

/** Cron: deletes the rate-limit rows past their hour. */
export async function purgeRateLimits(env) {
  await env.ORDERS.prepare("DELETE FROM rate_limits WHERE at < datetime('now', '-1 hour')").run();
}
