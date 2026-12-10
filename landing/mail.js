// Sends a plain-text email through Resend. Without RESEND_API_KEY nothing is sent (the order and the withdrawal are stored either way).
// Secrets: RESEND_API_KEY; optional MAIL_FROM (default "Taskcell <billing@taskcell.dev>").
export async function sendMail(env, to, subject, text) {
  if (!env.RESEND_API_KEY) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM ?? 'Taskcell <billing@taskcell.dev>', to: [to], subject, text }),
    });
    if (!res.ok) throw new Error(`Resend answered ${res.status}`);
    return true;
  } catch (err) {
    console.error(`mail to an order email failed: ${err.message}`);
    return false;
  }
}
