// Online withdrawal (POST /withdraw, JSON {email, session, lang}): the buyer gives the order email and the order (Stripe checkout
// session) id; a match is stored in `withdrawals` for us to refund by hand and confirmed on screen and by email. No other
// authentication: the session id is the proof. Attempts are limited per client address (hashed, kept one hour).
import { sendMail } from './mail.js';

const LIMIT = 8;
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function hashed(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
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
    body = await request.json();
  } catch {
    return json({ error: 'request' }, 400);
  }
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  const session = typeof body?.session === 'string' ? body.session.trim() : '';
  if (body?.confirm !== true) return json({ error: 'request' }, 400);
  const lang = body?.lang === 'pl' ? 'pl' : 'en';
  if (!/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(email) || email.length > 320 || !/^cs_[A-Za-z0-9_]{6,200}$/.test(session)) return json({ error: 'request' }, 400);

  const key = await hashed(request.headers.get('cf-connecting-ip') ?? 'unknown');
  await env.ORDERS.prepare("DELETE FROM rate_limits WHERE at < datetime('now', '-1 hour')").run();
  // One atomic statement counts and records the attempt, so parallel requests cannot all pass below the limit.
  const attempt = await env.ORDERS.prepare('INSERT INTO rate_limits (key) SELECT ?1 WHERE (SELECT count(*) FROM rate_limits WHERE key = ?1) < ?2').bind(key, LIMIT).run();
  if (!attempt?.meta?.changes) return json({ error: 'rate' }, 429);

  const order = await env.ORDERS.prepare('SELECT session_id, livemode FROM orders WHERE session_id = ? AND lower(email) = lower(?)').bind(session, email).first();
  if (!order) return json({ error: 'not_found' }, 404);
  // One request per order: a repeat returns the first one, with its date.
  await env.ORDERS.prepare('INSERT OR IGNORE INTO withdrawals (session_id, email, livemode) VALUES (?, ?, ?)').bind(session, email, order.livemode).run();
  const row = await env.ORDERS.prepare('SELECT requested_at, mail_sent FROM withdrawals WHERE session_id = ?').bind(session).first();
  const date = row.requested_at.slice(0, 10);
  // The email is tried again on every repeat until the provider accepts it; the page says only what really happened.
  let emailed = Boolean(row.mail_sent);
  if (!emailed && env.RESEND_API_KEY && (await sendMail(env, email, ...withdrawalMail(lang, date, session)))) {
    await env.ORDERS.prepare('UPDATE withdrawals SET mail_sent = 1 WHERE session_id = ?').bind(session).run();
    emailed = true;
  }
  return json({ ok: true, date, emailed });
}
