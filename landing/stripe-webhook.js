// Stripe webhook for the planned hosted plans (POST /stripe/webhook): checks the signature, records each paid
// checkout once in the ORDERS database, and turns a paid 7-day pass into a credit for the subscription later bought
// with the same email, which Stripe takes off that customer's next invoice. Each order also gets what was charged
// (after any credit) and what Stripe pays out for it, in which currency: that currency is the bank account the money lands on.
// Starting a server for the order is not built yet: orders stay `paid`.

const TOLERANCE_S = 300;
const PAID_EVENTS = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'];
const encoder = new TextEncoder();

async function hmacHex(secret, payload) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** True when `header` (Stripe-Signature) signs `body` with `secret` and is at most five minutes old. */
export async function signatureIsValid(body, header, secret, nowSeconds = Date.now() / 1000) {
  if (!secret) return false;
  const parts = header.split(',').map((p) => p.split('='));
  const timestamp = parts.find(([k]) => k === 't')?.[1];
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  const age = Math.abs(nowSeconds - Number(timestamp));
  if (!timestamp || !signatures.length || !Number.isFinite(age) || age > TOLERANCE_S) return false;
  const expected = await hmacHex(secret, `${timestamp}.${body}`);
  return signatures.some((s) => sameString(s, expected));
}

async function stripe(key, path, { form, idempotencyKey } = {}) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: form ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${key}`, ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  });
  if (!res.ok) throw new Error(`Stripe ${path} answered ${res.status}`);
  return res.json();
}

/** Stores what the checkout charged (after any credit) and what Stripe pays out for it, and in which currency.
 *  Bookkeeping only: a failure is logged and leaves the columns empty. */
export async function recordPayout(env, key, session, waitMs = 2000) {
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      // The customer's latest charge since the session opened; none when a credit covered it all.
      const charges = await stripe(key, `charges?customer=${session.customer}&created[gte]=${session.created}&limit=1&expand[]=data.balance_transaction`);
      const charge = charges.data?.find((c) => c.paid);
      const payout = charge?.balance_transaction;
      if (charge && !payout && attempt < 5) {
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      await env.ORDERS.prepare('UPDATE orders SET paid_amount = ?, payout_amount = ?, payout_currency = ? WHERE session_id = ?')
        .bind(charge ? charge.amount : 0, payout?.net ?? null, payout?.currency ?? null, session.id).run();
      return;
    }
  } catch (err) {
    console.error(`payout of ${session.id} not recorded: ${err.message}`);
  }
}

/** Puts a paid pass on the subscriber's Stripe balance, so it comes off their next invoice, and marks both orders used.
 *  A failure throws: the webhook answers 500, Stripe redelivers, and the idempotency keys keep each transaction single. */
async function creditPass(env, key, pass, sub, currency) {
  const moving = pass.pass_credited === 1;
  let amount = pass.amount_total;
  if (moving) {
    // Credited before deployment to the pass's own customer: move what is left of it to the subscriber. The subscriber
    // is credited first, so a redelivery after a failed move still reads the credit on the pass's customer.
    const { balance = 0 } = pass.customer && pass.customer !== sub.customer ? await stripe(key, `customers/${pass.customer}`) : {};
    amount = Math.min(amount, Math.max(0, -balance));
  }
  if (amount > 0) {
    await stripe(key, `customers/${sub.customer}/balance_transactions`, {
      form: { amount: String(-amount), currency, description: 'Taskcell 7-day pass credited to the subscription' },
      // Moving reuses no main-era key: Stripe rejects a reused key with different parameters.
      idempotencyKey: moving ? `pass-transfer-${pass.session_id}` : `pass-credit-${pass.session_id}`,
    });
    if (moving) {
      await stripe(key, `customers/${pass.customer}/balance_transactions`, {
        form: { amount: String(amount), currency, description: 'Taskcell 7-day pass credit moved to the subscription' },
        idempotencyKey: `pass-move-${pass.session_id}`,
      });
    }
  }
  // Both rows are marked: the pass is used up, and a redelivered subscription event does not take a second pass.
  await env.ORDERS.prepare('UPDATE orders SET pass_credited = 2 WHERE session_id IN (?, ?)').bind(pass.session_id, sub.session_id).run();
}

export async function handleStripeWebhook(request, env, ctx) {
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const body = await request.text();
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return new Response('Bad request', { status: 400 });
  }
  // Test and live events are signed with different secrets; the unverified flag only picks which one must match.
  const live = event.livemode === true;
  const secret = live ? env.STRIPE_WEBHOOK_SECRET_LIVE : env.STRIPE_WEBHOOK_SECRET_TEST;
  if (!(await signatureIsValid(body, request.headers.get('stripe-signature') ?? '', secret))) {
    return new Response('Bad signature', { status: 400 });
  }
  const session = event.data?.object;
  if (!PAID_EVENTS.includes(event.type) || !session?.id || session.payment_status === 'unpaid') return new Response('ignored');

  const key = live ? env.STRIPE_KEY_LIVE : env.STRIPE_KEY_TEST;
  const items = await stripe(key, `checkout/sessions/${session.id}/line_items?limit=1`);
  const price = items.data?.[0]?.price?.lookup_key ?? null;
  // The session id is the key, so a second delivery of the same checkout adds nothing.
  await env.ORDERS.prepare(
    'INSERT OR IGNORE INTO orders (session_id, event_id, livemode, customer, email, price, subscription, amount_total, currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(session.id, event.id, live ? 1 : 0, session.customer ?? null, session.customer_details?.email ?? null, price, session.subscription ?? null, session.amount_total ?? null, session.currency ?? null).run();

  // A paid pass is credited to the subscription bought with the same email, in the same currency, within 30 days.
  // Matching here, instead of the pass link selecting the pass's customer, keeps that link from opening the customer.
  // Either event may arrive first, so each looks for the other. pass_credited: 0 open, 1 credited to the pass's own
  // customer (before passes were matched by email), 2 used up by a subscription.
  const email = session.customer_details?.email;
  const order = await env.ORDERS.prepare('SELECT pass_credited FROM orders WHERE session_id = ?').bind(session.id).first();
  const open = email && !order.pass_credited;
  let pass = null;
  let sub = null;
  if (open && session.subscription && session.customer) {
    sub = { session_id: session.id, customer: session.customer };
    pass = await env.ORDERS.prepare(
      "SELECT session_id, customer, amount_total, pass_credited FROM orders WHERE price = 'solo_pass' AND livemode = ? AND lower(email) = lower(?) AND currency = ? AND pass_credited IN (0, 1) AND amount_total > 0 AND created_at >= datetime('now', '-30 days') ORDER BY created_at LIMIT 1",
    ).bind(live ? 1 : 0, email, session.currency).first();
  } else if (open && price === 'solo_pass' && session.amount_total > 0) {
    pass = { session_id: session.id, customer: session.customer ?? null, amount_total: session.amount_total, pass_credited: 0 };
    sub = await env.ORDERS.prepare(
      "SELECT session_id, customer FROM orders WHERE subscription IS NOT NULL AND customer IS NOT NULL AND livemode = ? AND lower(email) = lower(?) AND currency = ? AND pass_credited = 0 AND created_at >= datetime('now', '-30 days') ORDER BY created_at LIMIT 1",
    ).bind(live ? 1 : 0, email, session.currency).first();
  }
  if (pass && sub) await creditPass(env, key, pass, sub, session.currency);
  // The payout is read after Stripe has its answer: a card charge's balance transaction can appear a second or two
  // after the checkout event, so recordPayout waits for it without holding the event.
  if (session.customer) ctx?.waitUntil(recordPayout(env, key, session));
  return new Response('recorded');
}
