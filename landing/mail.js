// Sends a plain-text email from billing@taskcell.dev through Resend (secret RESEND_API_KEY). `key` is Resend's idempotency key,
// one per email, so a retry that races an earlier send of the same email does not deliver it twice. False when the secret is
// missing or Resend does not accept the email: the caller keeps it marked unsent and the cron tries again (see `backoff`).
export async function sendMail(env, to, subject, text, key) {
  if (!env.RESEND_API_KEY) {
    console.error('mail to an order email not sent: no RESEND_API_KEY');
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': key, 'User-Agent': 'taskcell-landing' },
      body: JSON.stringify({ from: 'Taskcell <billing@taskcell.dev>', to: [to], subject, text }),
    });
    if (res.ok) return true;
    console.error(`mail to an order email failed: Resend answered ${res.status}`);
  } catch (err) {
    console.error(`mail to an order email failed: ${err.message}`);
  }
  return false;
}

/** SQL assignments recording a failed send: one more try, and the next one 15 minutes later, doubling per failure up to a day. */
export const backoff = (tries, retryAt) => `${tries} = ${tries} + 1, ${retryAt} = datetime('now', '+' || min(15 << min(${tries}, 7), 1440) || ' minutes')`;

/** SQL condition for a row whose unsent email is due: never tried by the cron yet, or past its backoff. */
export const due = (retryAt) => `(${retryAt} IS NULL OR ${retryAt} <= datetime('now'))`;
