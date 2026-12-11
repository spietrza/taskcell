// Withdraw page: sends the order email and id to the Worker (POST /withdraw) and shows the answer in place.
const form = document.getElementById('withdraw');
const done = document.getElementById('done');
const problem = document.getElementById('problem');
document.getElementById('withdraw-nojs').hidden = true;
form.hidden = false;
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  done.hidden = problem.hidden = true;
  let error = null;
  try {
    const res = await fetch('/withdraw', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: form.email.value, session: form.session.value, confirm: form.confirm.checked, lang: document.documentElement.lang }),
    });
    const body = await res.json();
    if (res.ok && body.ok) {
      document.getElementById('done-date').textContent = body.date;
      document.getElementById('done-mail').hidden = !body.emailed;
      document.getElementById('done-nomail').hidden = body.emailed;
      form.hidden = true;
      done.hidden = false;
      done.focus();
      return;
    }
    error = body.error;
  } catch {
    error = 'other';
  }
  for (const p of problem.querySelectorAll('[data-error]')) p.hidden = p.dataset.error !== (['not_found', 'rate', 'request'].includes(error) ? error : 'other');
  problem.hidden = false;
  problem.focus();
});
