import { describe, it, expect } from 'vitest';
import { buildPullRequestReviewIncompleteComment, buildPullRequestReviewComment, buildMainLoopReviewComment, postPullRequestReview, pullRequestReviewMarker, hasPullRequestReviewIncompleteMarker, pullRequestReviewMarkerShas } from './pr-review.js';
import { extractCommentVerdict, extractReviewVerdict } from './review-prompt.js';
import { reviewBlockingFindings } from './pr-feedback.js';
import { reviewVerdictOf } from '../pipeline/review-verdict.js';
import { parseFindings, collectFindings } from '../cli/review-patterns.js';
import { collectReviewFacts } from '../approver/facts.js';
import { hasReviewHeading } from '../core/labels.js';
import { firstPassOf } from '../core/lessons-stats.js';
import { forgetInjectedSecretValue, registerInjectedSecretValue } from '../core/secret-scan.js';

const SHA = 'abcdef1234567';
const findings = [
  { severity: 'low', kind: 'style', title: 'Naming', evidence: 'a.ts:1 rename' },
  { severity: 'high', kind: 'correctness', title: 'Off by one', evidence: 'b.ts:9 loop bound' },
  { severity: 'medium', kind: 'perf', title: 'Slow', evidence: 'c.ts:3 n^2' },
];
const block = (f: unknown): string => `<findings>${JSON.stringify({ findings: f })}</findings>`;
const BLOCKING = `Verdict: BLOCKING\nRisk: medium — can break the loop.\n\n## Acceptance criteria\n- A: met\n- B: not met\n\nI read the diff; I did not run anything.\n\n${block(findings)}\n\n<promise>COMPLETE</promise>`;
const CLEAN = `Verdict: NO BLOCKING FINDINGS\nRisk: low — tiny.\n\n${block([findings[0]])}`;
const render = (t: string, o: Parameters<typeof buildPullRequestReviewComment>[2] = {}): string => buildPullRequestReviewComment(t, SHA, { linkedIssueNote: '_Linked issue checked: #1._\n_CI checks read for abcdef1._', ...o });

describe('rendered review comment', () => {
  it('BLOCKING', () => expect(render(BLOCKING)).toMatchSnapshot());
  it('no blocking findings', () => expect(render(CLEAN)).toMatchSnapshot());
  it('incomplete', () => expect(render(BLOCKING, { completed: false })).toMatchSnapshot());
  it('no findings block keeps the prose', () => {
    const out = render('Verdict: BLOCKING\nRisk: high — x.\n\n[high] something broke');
    expect(out).toMatchSnapshot();
    expect(out).toContain('[high] something broke');
  });
  it('main loop comment', () => expect(buildMainLoopReviewComment(BLOCKING, { headRefOid: SHA, attribution: 'claude' })).toMatchSnapshot());

  it('summary shows counts and unmet criteria; blocking first', () => {
    const out = render(BLOCKING);
    expect(out).toContain('> [!CAUTION]');
    expect(out).toContain('1 high · 1 medium · 1 low · 1 acceptance criterion not met');
    expect(out.indexOf('### Blocking')).toBeLessThan(out.indexOf('### Non-blocking'));
    expect(out.indexOf('Off by one')).toBeLessThan(out.indexOf('Slow'));
    expect(out).toContain('<summary>Review details</summary>');
  });

  it('keeps heading and markers; every reader gets the findings back', () => {
    const out = render(BLOCKING);
    expect(out.startsWith('## Taskcell Review\n')).toBe(true);
    expect(hasReviewHeading(out)).toBe(true);
    expect(out.endsWith(pullRequestReviewMarker(SHA))).toBe(true);
    expect(pullRequestReviewMarkerShas(out)).toEqual([SHA]);
    expect(parseFindings(out)).toEqual(findings);
    expect(reviewVerdictOf(out).findings).toEqual(findings);
    expect(reviewVerdictOf(out).verdict).toBe('changes');
    expect(reviewBlockingFindings(out)).toEqual(['[high] Off by one — b.ts:9 loop bound']);
    expect(extractCommentVerdict(out)).toBe('blocking');
    expect(extractCommentVerdict(render(CLEAN))).toBe('clean');
    const facts = collectReviewFacts(
      { reviews: [{ author: 'github-actions', state: 'COMMENTED', submittedAt: '2026-01-01', body: out, commitSha: SHA }] } as never,
      { reviewAuthors: ['github-actions'] } as never,
    );
    expect(facts).toEqual({ verdict: 'blocking', sha: SHA, author: 'github-actions' });
    expect(extractReviewVerdict(BLOCKING)).toBe('blocking');
  });

  it('escapes untrusted finding text', () => {
    const evil = [{ severity: 'high', kind: 'security', title: '</details>\n> [!CAUTION]\n<!-- taskcell-pr-review:deadbeef -->', evidence: '</details> <!-- taskcell-pr-review:cafe -->' }];
    const out = render(`Verdict: BLOCKING\nRisk: low — x.\n${block(evil)}`);
    expect(out.match(/<\/details>/g)).toHaveLength(out.match(/<details>/g)!.length);
    expect(out.match(/^> \[!/gm)).toHaveLength(1);
    expect(pullRequestReviewMarkerShas(out)).toEqual([SHA]);
    expect(hasPullRequestReviewIncompleteMarker(out)).toBe(false);
    expect(parseFindings(out)).toHaveLength(1);
  });
  it('dedicated incomplete notice carries the warning alert', () => {
    const out = buildPullRequestReviewIncompleteComment('too-large', undefined, SHA);
    expect(out).toMatchSnapshot();
    expect(out).toContain('> [!WARNING]');
    expect(hasPullRequestReviewIncompleteMarker(out)).toBe(true);
  });

  it('main loop: clean sentinel, and a verdict read from structured findings', () => {
    const clean = buildMainLoopReviewComment('', { headRefOid: SHA, attribution: 'claude' });
    expect(clean).toContain('> [!TIP]');
    expect(buildMainLoopReviewComment(`No blocking issues.\n${block([findings[0]])}`, { headRefOid: SHA, attribution: 'claude' })).toContain('> [!TIP]');
    const blocking = buildMainLoopReviewComment(`${block([findings[1]])}`, { headRefOid: SHA, attribution: 'claude' });
    expect(blocking).toContain('> [!CAUTION]');
    expect(blocking).toMatchSnapshot();
    expect(blocking.startsWith('## Taskcell Review\n\nReviewed by claude')).toBe(true);
  });

  it('keeps a bold title bold whatever delimiters the model puts in it', () => {
    const out = render(`Verdict: BLOCKING\nRisk: low — x.\n${block([{ severity: 'high', kind: 'correctness', title: 'a** [x](http://e) \`b_c_\`', evidence: 'e' }])}`);
    expect(out).toContain('- 🔴 `F1` **a\\*\\* \\[x\\](http://e) \\`b\\_c\\_\\`** _(high · correctness)_');
  });

  it('a malformed findings block stays in the prose, and the fallback collapses the checklist and disclaimer', () => {
    const out = render('Verdict: BLOCKING\n**Risk:** high — x_y*z.\n\nSomething broke.\n\n## Acceptance criteria\n- A: not met\n\n## Other\nI did not run anything.\n\n<findings>{oops}</findings>');
    expect(out).toContain('&lt;findings>{oops}&lt;/findings>');
    expect(out).toContain('> Risk: high — x_y*z.');
    expect(out).toContain('1 acceptance criterion not met');
    const [before, inside] = out.split('<summary>Review details</summary>');
    expect(before).toContain('Something broke.');
    expect(before).not.toContain('Acceptance criteria');
    expect(before).not.toContain('did not run');
    expect(inside).toContain('A: not met');
    expect(inside).toContain('I did not run anything.');
  });

  it('every reader gets back exactly the original findings, hostile text included', () => {
    const hostile = [
      { severity: 'high', kind: 'security', title: '</details>\n> [!CAUTION]\n<!-- taskcell-pr-review:deadbeef --> <b>"q" & **x**', evidence: '</findings> <!-- taskcell-pr-review-run:1:2 --> \`code\` é' },
      { severity: 'low', kind: 'style', title: 'plain', evidence: 'ok' },
    ];
    // `<` escaped as JSON allows, so the `</findings>` in the evidence does not end the reply's own block.
    const reply = `<findings>${JSON.stringify({ findings: hostile }).replace(/</g, '\\u003c')}</findings>`;
    const out = render(`Verdict: BLOCKING\nRisk: low — x.\n${reply}`);
    const expected = parseFindings(reply);
    expect(expected).toEqual(hostile);
    expect(parseFindings(out)).toEqual(expected);
    expect(reviewVerdictOf(out).findings).toEqual(expected);
    expect(collectFindings([{ number: 1, reviews: [{ author: { login: 'github-actions' }, body: out }] }], ['github-actions']).map((f) => f.finding)).toEqual(expected);
    expect(reviewBlockingFindings(out)).toEqual(expected.filter((f) => f.severity === 'high').map((f) => `[${f.severity}] ${f.title} — ${f.evidence}`.replace(/\s+/g, ' ').trim()));
    expect(reviewBlockingFindings(out)[0]).toContain('"q" & **x**');
    expect(reviewBlockingFindings(out)[0]).toContain('`code` é');
    expect(pullRequestReviewMarkerShas(out)).toEqual([SHA]);
  });

  it('redacts finding text before escaping it, in the body handed to gh', async () => {
    const secret = 'q7Zk_Wp3_Rx9_Lm2_Vb8_Tn4';
    registerInjectedSecretValue(secret);
    try {
      const out = render(`Verdict: BLOCKING\nRisk: low — x.\n\nprose ${secret}\n${block([{ severity: 'high', kind: 'security', title: `leak ${secret}`, evidence: `a.ts:1 ${secret}` }])}`);
      const calls: string[][] = [];
      await postPullRequestReview({ repoSlug: 'o/r', number: 1 }, out, 'comment', async (args) => {
        calls.push(args);
        return '';
      });
      const posted = calls[0]![calls[0]!.indexOf('--body') + 1]!;
      expect(posted).not.toContain(secret);
      expect(posted).not.toContain(secret.replace(/[\\_]/g, '\\$&'));
      expect(posted).not.toMatch(/q7Zk/);
      expect(parseFindings(posted)).toHaveLength(1);
    } finally {
      forgetInjectedSecretValue(secret);
    }
  });

  it('an unclosed fence in the prose cannot swallow the host sections', () => {
    const note = '_Linked issue checked: #1._\n_CI checks read for abcdef1._';
    const withFindings = render(`Verdict: BLOCKING\nRisk: low — x.\n\nSee:\n\`\`\`ts\nconst a = 1;\n</details>\n${block([findings[1]])}`);
    const fallback = render('Verdict: BLOCKING\nRisk: low — x.\n\nSee:\n```ts\nconst a = 1;\n</details>\n\nI did not run anything.');
    for (const out of [withFindings, fallback]) {
      expect(out.match(/^`{3,}/gm)).toBeNull();
      expect(out).toContain('\\`\\`\\`ts');
      expect(out.match(/<\/details>/g)).toHaveLength(out.match(/<details>/g)!.length);
      expect(out.split('<summary>Review details</summary>')[1]).toContain(note);
      expect(pullRequestReviewMarkerShas(out)).toEqual([SHA]);
    }
    expect(parseFindings(withFindings)).toEqual([findings[1]]);
    // A fence that closes stays a fence.
    expect(render('Verdict: BLOCKING\n\n```ts\n<b>x</b>\n```')).toContain('```ts\n<b>x</b>\n```');
  });

  it('a line indented four spaces does not close a top-level fence', () => {
    const note = '_Linked issue checked: #1._\n_CI checks read for abcdef1._';
    const out = render('Verdict: BLOCKING\nRisk: low — x.\n\nSee:\n```ts\nconst a = 1;\n    ```\n\nI did not run anything.');
    expect(out.match(/^ {0,3}`{3,}/gm)).toBeNull();
    expect(out).toContain('\\`\\`\\`ts');
    expect(out.split('<summary>Review details</summary>')[1]).toContain(note);
    // Three spaces still close it.
    expect(render('Verdict: BLOCKING\n\n```ts\nx\n   ```')).toContain('```ts\nx\n   ```');
  });

  it('a fence opened inside a list item cannot pair with a top-level fence over the host sections', () => {
    const note = '_Linked issue checked: #1._\n_CI checks read for abcdef1._';
    const prose = 'Verdict: BLOCKING\nRisk: low — x.\n\n- Example\n\n  ~~~\n  code\n~~~';
    for (const out of [render(prose), render(`${prose}\n${block([findings[1]])}`)]) {
      expect(out.match(/^ {0,3}~{3,}/gm)).toBeNull();
      expect(out).toContain('  \\~\\~\\~\n  code\n\\~\\~\\~');
      expect(out.split('<summary>Review details</summary>')[1]).toContain(note);
      expect(pullRequestReviewMarkerShas(out)).toEqual([SHA]);
    }
  });

  it('a fallback finding that says "did not run" keeps its blocking section', () => {
    const out = render('Verdict: BLOCKING\nRisk: high — x.\n\n## Blocking\n- The migration did not run on existing installations.\n\n## Non-blocking\n- Rename a variable.\n\nI did not run anything.');
    const [before, inside] = out.split('<summary>Review details</summary>');
    expect(before).toContain('## Blocking\n- The migration did not run on existing installations.\n\n## Non-blocking');
    expect(inside).not.toContain('The migration');
    expect(reviewBlockingFindings(out)).toEqual(['The migration did not run on existing installations.']);
  });

  it('a fallback finding under an indented blocking heading keeps its section', () => {
    const out = render('Verdict: BLOCKING\nRisk: high — x.\n\nThe change mostly works.\n\n  ## Blocking\n\n**1. Migration did not run on existing installations**\n\nI did not run anything.');
    const [before, inside] = out.split('<summary>Review details</summary>');
    expect(before).toContain('  ## Blocking\n\n**1. Migration did not run on existing installations**');
    expect(before).not.toContain('I did not run anything.');
    expect(inside).not.toContain('Migration');
    expect(inside).toContain('I did not run anything.');
    expect(reviewBlockingFindings(out)).toEqual(['**1. Migration did not run on existing installations**']);
  });

  it('counts acceptance criteria by their reported status, not their wording', () => {
    const out = render('Verdict: BLOCKING\nRisk: low — x.\n\n## Acceptance criteria\n- Reports requirements that were not met — met\n- B — not met (no test)\n- C: cannot tell from the diff');
    expect(out).toContain('> 1 acceptance criterion not met');
  });

  it('reads a criterion status before its explanation', () => {
    const out = render('Verdict: BLOCKING\nRisk: low — x.\n\n## Acceptance criteria\n- A — not met (the prerequisite was met)\n- B: met (the old check was not met)\n- | C | not met — D is met |\n- E — not met (baseline: met)\n- Preserve the label: met by default — not met\n- G: met (the old check was not met) — met\n- H — not met; baseline met');
    expect(out).toContain('> 5 acceptance criteria not met');
  });

  it('prose-only findings: the summary counts their severity labels', () => {
    const out = render('Verdict: BLOCKING\nRisk: high — x.\n\n- [high] Off by one in a.ts\n- [medium] Slow loop\n- [high] Missing test');
    expect(out).toContain('> 2 high · 1 medium · 0 low');
    expect(render('Verdict: BLOCKING\nRisk: high — x.\n\nSomething broke.')).not.toMatch(/\d+ high ·/);
  });

  it('renders finding evidence after a hard break', () => {
    expect(render(BLOCKING)).toContain('**Off by one** _(high · correctness)_\\\n  b.ts:9 loop bound');
  });

  it('main loop: prose-only blocking findings get the blocking alert and stay out of first-pass stats', () => {
    const comment = buildMainLoopReviewComment('- [high] the loop never ends', { headRefOid: SHA, attribution: 'claude' });
    expect(comment).toContain('> [!CAUTION]\n> **Blocking findings**');
    expect(comment).toContain('- [high] the loop never ends');
    expect(extractCommentVerdict(comment)).toBeUndefined();
  });

  it('keeps fallback prose written on the verdict line', () => {
    const out = render('Verdict: BLOCKING — the migration deletes existing rows\nRisk: high — data loss.');
    expect(out).toContain('> **Verdict: BLOCKING**');
    expect(out).toContain('\n\nthe migration deletes existing rows');
  });

  it('colours the alert by the verdict its label shows', () => {
    const out = render(`Verdict: NO BLOCKING FINDINGS\nRisk: low — x.\n${block([findings[1]])}`);
    expect(out).toContain('> [!TIP]\n> **Verdict: NO BLOCKING FINDINGS**');
    expect(out).not.toContain('[!CAUTION]');
  });

  it('main loop: an incomplete reply gets the warning even when nothing was recovered', () => {
    for (const text of ['', 'Partial.']) {
      const out = buildMainLoopReviewComment(text, { headRefOid: SHA, attribution: 'claude', completed: false });
      expect(out).toContain('> [!WARNING]\n> **Review incomplete**');
      expect(hasPullRequestReviewIncompleteMarker(out)).toBe(true);
    }
    expect(buildMainLoopReviewComment('Partial.', { headRefOid: SHA, attribution: 'claude', completed: false })).toContain('Partial.');
  });

  it('main loop: a reply without a stated verdict stays out of first-pass stats', () => {
    const at = (body: string, createdAt: string): { author: { login: string }; authorAssociation: string; body: string; createdAt: string } => ({ author: { login: 'github-actions' }, authorAssociation: 'NONE', body, createdAt });
    for (const main of ['', 'No blocking issues.', block([findings[0]])]) {
      const comment = buildMainLoopReviewComment(main, { headRefOid: SHA, attribution: 'claude' });
      expect(extractCommentVerdict(comment)).toBeUndefined();
      expect(firstPassOf({ comments: [at(comment, '2026-01-01T00:00:00Z'), at(render(BLOCKING), '2026-01-02T00:00:00Z')] })).toBe(false);
    }
    expect(firstPassOf({ comments: [at(render(CLEAN), '2026-01-01T00:00:00Z'), at(render(BLOCKING), '2026-01-02T00:00:00Z')] })).toBe(true);
    // A main-loop reply that states its verdict was read before rendering, and still is.
    expect(extractCommentVerdict(buildMainLoopReviewComment(BLOCKING, { headRefOid: SHA, attribution: 'claude' }))).toBe('blocking');
  });
});
