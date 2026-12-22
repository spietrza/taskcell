// Fills the scorecard section from /scorecard.json (written by gen-scorecard.mjs). Every number comes from that file;
// a metric that is null is shown as "not measured yet", never hidden or estimated.
const root = document.getElementById('scorecard');
if (root) {
  const NOT_YET = 'not measured yet';
  const pct = (n) => `${Math.round(n * 100)}%`;
  const FORMAT = { assigned: String, merged: String, verifiedRate: pct, autonomousRate: pct, revertRate: pct };
  try {
    const data = await (await fetch('/scorecard.json')).json();
    for (const li of root.querySelectorAll('[data-metric]')) {
      const v = data.metrics[li.dataset.metric];
      li.querySelector('b').textContent = v == null ? NOT_YET : (FORMAT[li.dataset.metric] ?? String)(v);
      li.classList.toggle('unmeasured', v == null);
    }
    const list = root.querySelector('[data-prs]');
    for (const p of data.pullRequests) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = p.url;
      a.textContent = `#${p.number}`;
      li.append(a);
      list.append(li);
    }
    root.querySelector('[data-prs-wrap]').hidden = !data.pullRequests.length;
    root.querySelector('[data-generated]').textContent = data.generatedAt ? `Updated ${data.generatedAt.slice(0, 10)}.` : 'Not generated yet.';
  } catch {
    root.querySelector('[data-generated]').textContent = 'The scorecard could not be loaded.';
  }
}
