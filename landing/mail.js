// Sends a plain-text email through Cloudflare Email Service (the `send_email` binding MAIL in wrangler.jsonc). False when the
// binding is missing or the send fails: the caller keeps the email marked unsent and tries again (the order and the withdrawal are stored either way).
export async function sendMail(env, to, subject, text) {
  if (!env.MAIL) {
    console.error('mail to an order email not sent: no MAIL binding');
    return false;
  }
  try {
    await env.MAIL.send({ from: 'billing@taskcell.dev', to, subject, text });
    return true;
  } catch (err) {
    console.error(`mail to an order email failed: ${err.message}`);
    return false;
  }
}
