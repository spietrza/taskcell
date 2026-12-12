// taskcell.dev Worker: sends www.taskcell.dev to the apex (a _redirects file cannot match on the host),
// answers agents that ask for Markdown on the home page with llms.txt,
// writes the visitor's country on <html data-country> for the language detection in theme.js,
// writes the visitor's currency on <html data-currency> and, when a checkout is open, data-checkout (checkout.js),
// writes the live security scores into <span data-score> (badges.js), opens a Stripe checkout on /checkout, takes withdrawals on /withdraw (withdraw.js) and resends unsent withdrawal and consent confirmations on a cron, takes Stripe's payment events on /stripe/webhook (stripe-webhook.js),
// shows the Product Hunt bar during the launch window, logs each page view with its source (no cookies),
// and serves everything else from dist/, where _headers sets the security and cache headers.
import { checkoutMode, currencyFor, handleCheckout } from './checkout.js';
import { handleWithdraw, purgeRateLimits, retryWithdrawalMails } from './withdraw.js';
import { handleStripeWebhook, retryConsentMails } from './stripe-webhook.js';
import { scoreValue } from './badges.js';

// Product Hunt launch: Tue 2026-11-24 00:01 PT (08:01 UTC), the bar stays up for 48 hours. ?launch=preview shows it any time.
const LAUNCH_START = Date.UTC(2026, 10, 24, 8, 1);
const LAUNCH_END = LAUNCH_START + 48 * 3600 * 1000;

// Where a page view came from: the ref/utm_source parameter (a plain label, else "other"), else the referring host. Only the host, never the URL or the IP.
const sourceOf = (request, url) => {
  const tagged = url.searchParams.get('ref') ?? url.searchParams.get('utm_source');
  if (tagged) return /^[a-z0-9_.-]{1,40}$/i.test(tagged) ? tagged : 'other';
  try {
    return new URL(request.headers.get('referer') ?? '').hostname || 'direct';
  } catch {
    return 'direct';
  }
};

export default {
  async scheduled(_controller, env) {
    // Each job runs whatever the others do; any failure is still reported.
    const failed = (await Promise.allSettled([retryWithdrawalMails(env), retryConsentMails(env), purgeRateLimits(env)])).filter((r) => r.status === 'rejected');
    if (failed.length > 0) throw new AggregateError(failed.map((r) => r.reason), 'scheduled jobs failed');
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.hostname === 'www.taskcell.dev') {
      url.hostname = 'taskcell.dev';
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname === '/stripe/webhook') return handleStripeWebhook(request, env, ctx);
    if (url.pathname === '/withdraw') return handleWithdraw(request, env);
    if (url.pathname === '/checkout') return handleCheckout(request, env, url);
    // A page opened with ?checkout=test asks for the sandbox checkout; checkoutMode says whether that is allowed.
    const checkout = checkoutMode(env, new URLSearchParams(url.searchParams.get('checkout') === 'test' ? 'test=1' : ''));
    // llms.txt keeps both hosting paragraphs, each between <!--live--> and <!--planned--> markers: only the mode's one is served.
    const llms = async () => {
      const asset = await env.ASSETS.fetch(new URL('/llms.txt', url));
      // A 404 or 503 stays one, never an empty Markdown 200; copied, since a fetched response's headers are immutable.
      if (!asset.ok) return new Response(asset.body, asset);
      const body = (await asset.text()).replace(/<!--(live|planned)-->\n([\s\S]*?)<!--\/\1-->\n/g, (_, kind, copy) => ((kind === 'live') === (checkout === 'live') ? copy : ''));
      // Keep the asset's headers (_headers), drop the length the filtering changed.
      const headers = new Headers(asset.headers);
      headers.delete('Content-Length');
      headers.set('Content-Type', 'text/markdown; charset=utf-8');
      return new Response(body, { status: asset.status, headers });
    };
    if (url.pathname === '/llms.txt') return llms();
    const wantsMarkdown = (request.headers.get('accept') ?? '').includes('text/markdown');
    if (wantsMarkdown && (url.pathname === '/' || url.pathname === '/index.html')) {
      const res = await llms();
      res.headers.set('Vary', 'Accept');
      return res;
    }
    const res = await env.ASSETS.fetch(request);
    if (!(res.headers.get('content-type') ?? '').includes('text/html')) return res;
    // theme.js reads the country to offer Polish to a first visit from Poland; prices.js reads the currency.
    const country = request.cf?.country;
    // One line per page view for Workers Logs (Observability): which page and from where. No cookies, no client script.
    // shortcut: Workers Logs keep 3 days on the Free plan; move to Analytics Engine if we need history.
    console.log(JSON.stringify({ event: 'page_view', path: url.pathname, source: sourceOf(request, url), country: country ?? null }));
    const now = Date.now();
    const launchLive = url.searchParams.get('launch') === 'preview' || (now >= LAUNCH_START && now < LAUNCH_END);
    return new HTMLRewriter().on('#launch', {
      element: (el) => {
        if (launchLive) el.removeAttribute('hidden');
      },
    }).on('html', {
      element: (el) => {
        if (country) el.setAttribute('data-country', country);
        el.setAttribute('data-currency', currencyFor(country));
        if (checkout) el.setAttribute('data-checkout', checkout);
      },
    }).on('[data-live], [data-planned]', {
      // Copy for the other CHECKOUT mode leaves the HTML, so search engines, agents and <title>/<meta> (which CSS cannot hide)
      // only see what fits the mode. site.css hides the same copy on pages served without the Worker.
      element: (el) => {
        if (el.hasAttribute('data-live') !== (checkout === 'live')) el.remove();
      },
    }).on('[data-buy]', {
      // Live without JavaScript: the plan buttons reach the checkout (site.js adds the billing period and keeps it current).
      element: (el) => {
        if (checkout === 'live') el.setAttribute('href', `/checkout?plan=${el.getAttribute('data-buy')}&period=monthly&lang=${url.pathname.startsWith('/pl/') ? 'pl' : 'en'}`);
      },
    }).on('[data-score]', {
      // Only pages that show a score wait for it; an unknown or failed value keeps the page's own text.
      element: async (el) => {
        const value = await scoreValue(el.getAttribute('data-score') ?? '');
        if (value !== undefined) el.setInnerContent(value);
      },
    }).transform(res);
  },
};
