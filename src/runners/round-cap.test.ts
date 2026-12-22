import { describe, it, expect } from 'vitest';
import { applyReReviewRules, changedPathsOf } from './re-review.js';
import { buildPullRequestReviewComment, headCiFailures, reviewPullRequest, type HeadCheck } from './pr-review.js';
import { fileRoundCapFollowUps, roundCapState } from './round-cap.js';
import { extractReviewVerdict } from './review-prompt.js';
import { extractFindings } from '../structured/findings.js';
import type { GhRunner } from '../tasks/github.js';

const HEAD = 'abc123';
const finding = (o: Record<string, unknown> = {}): object => ({ severity: 'high', kind: 'correctness', title: 'Empty names crash', evidence: 'the loop dereferences undefined', regression: false, ...o });
const findingsBlock = (...fs: object[]): string => `<findings>${JSON.stringify({ findings: fs })}</findings>`;
const reviewBody = (...fs: object[]): string => buildPullRequestReviewComment(`Verdict: BLOCKING\nRisk: low — x\n\n${findingsBlock(...fs)}`, HEAD);
const reply = (previous: object[], fresh: object[], ...fs: object[]): string =>
  `Verdict: BLOCKING\nRisk: low — x\n<rereview>${JSON.stringify({ previous, new: fresh })}</rereview>\n\n${findingsBlock(...fs)}`;
const cleanBody = (...fs: object[]): string => buildPullRequestReviewComment(`Verdict: NO BLOCKING FINDINGS\n\n${findingsBlock(...fs)}`, HEAD);
const prevRow = (title: string, o: object = {}): object => ({ id: 'F1', title, blocking: true, status: 'not resolved', evidence: 'e', ...o });

describe('applyReReviewRules round cap', () => {
  const run = (round: number, f: object): ReturnType<typeof applyReReviewRules> =>
    applyReReviewRules(reply([prevRow(String((f as { title: string }).title))], [], f), { sinceDiff: '', previousBody: reviewBody(f), round });

  it('round 3 still blocks on a correctness finding', () => {
    const r = run(3, finding());
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([]);
  });

  it('round 4 downgrades it and reports it for a follow-up', () => {
    const r = run(4, finding());
    expect(extractReviewVerdict(r.text)).toBe('clean');
    expect(r.capped).toEqual([{ title: 'Empty names crash', evidence: 'the loop dereferences undefined' }]);
  });

  it('honours a configured cap', () => {
    const r = applyReReviewRules(reply([prevRow('Empty names crash')], [], finding()), { sinceDiff: '', previousBody: reviewBody(finding()), round: 3, roundCap: 2 });
    expect(extractReviewVerdict(r.text)).toBe('clean');
  });

  it.each([
    ['security kind', { kind: 'security', title: 'Missing check' }],
    ['regression flag', { regression: true, title: 'Missing check' }],
    ['security wording under another kind', { title: 'Tokens end up in logs', evidence: 'the api token is leaked' }],
  ])('round 6 still blocks on %s', (_n, o) => {
    const f = finding(o);
    const r = run(6, f);
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([]);
  });

  it('a newly reported security finding accepted on another basis still blocks in round 6', () => {
    const f = finding({ kind: 'security', title: 'Missing check' });
    const r = applyReReviewRules(reply([], [{ title: 'Missing check', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }], f), { sinceDiff: '', previousBody: '', round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([]);
  });

  it('keeps an open ordinary blocker blocking when the current review reclassifies it as security or a regression', () => {
    for (const o of [{ kind: 'security' }, { regression: true }]) {
      const r = applyReReviewRules(reply([prevRow('Empty names crash')], [], finding(o)), { sinceDiff: '', previousBody: reviewBody(finding()), round: 6 });
      expect(extractReviewVerdict(r.text)).toBe('blocking');
      expect(r.text).toContain('(blocking) | not resolved');
    }
  });

  it('clears a carried-over N row past the cap, and a cleared row with no current finding is still reported', () => {
    const previousBody = `${cleanBody(finding({ severity: 'medium' }))}\n\n| N1: Odd bug (blocking) | new | broken-build-test-or-criterion — a.ts |\n`;
    const row = { id: 'N1', title: 'Odd bug', blocking: true, status: 'not resolved', evidence: 'e' };
    const r = applyReReviewRules(reply([prevRow('Empty names crash', { blocking: false }), row], []), { sinceDiff: '', previousBody, round: 4 });
    expect(extractReviewVerdict(r.text)).toBe('clean');
    expect(r.capped).toEqual([{ title: 'Odd bug', evidence: 'e' }]);
    const regression = previousBody.replace('broken-build-test-or-criterion', 'regression');
    expect(extractReviewVerdict(applyReReviewRules(reply([prevRow('Empty names crash', { blocking: false }), row], []), { sinceDiff: '', previousBody: regression, round: 4 }).text)).toBe('blocking');
  });

  it('does not promote a finding rated non-blocking before, on unchanged code', () => {
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'regression', finding: 1 }];
    const r = applyReReviewRules(reply([prevRow('Empty names crash', { blocking: false })], fresh, finding({ title: 'Empty names crash' })), { sinceDiff: '', previousBody: cleanBody(finding({ severity: 'medium' })), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('clean');
  });

  it('a new regression blocks past the cap, a new broken criterion does not', () => {
    const fresh = (basis: string): object => ({ title: 'Empty names crash', blocking: true, basis, finding: 1 });
    const apply = (basis: string): ReturnType<typeof applyReReviewRules> => applyReReviewRules(reply([], [fresh(basis)], finding()), { sinceDiff: '', previousBody: '', round: 6 });
    expect(extractReviewVerdict(apply('regression').text)).toBe('blocking');
    expect(extractReviewVerdict(apply('broken-build-test-or-criterion').text)).toBe('clean');
  });

  it('past the cap a new criterion finding is capped and filed with green CI, blocks only when it cites a failed check', () => {
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const cites = finding({ evidence: 'the test job fails on empty names' });
    const apply = (f: object, ciFailures: string[]): ReturnType<typeof applyReReviewRules> => applyReReviewRules(reply([], fresh, f), { sinceDiff: '', previousBody: '', round: 6, ciFailures });
    const green = apply(cites, []);
    expect(extractReviewVerdict(green.text)).toBe('clean');
    expect(green.capped.map((c) => c.title)).toEqual(['Empty names crash']);
    expect(extractReviewVerdict(apply(cites, ['test']).text)).toBe('blocking');
    // A failed check the finding does not cite does not keep a constructed scenario blocking.
    const unrelated = apply(finding(), ['test']);
    expect(extractReviewVerdict(unrelated.text)).toBe('clean');
    expect(unrelated.capped.map((c) => c.title)).toEqual(['Empty names crash']);
    // A check name appearing only inside a word of the prose is not a reference to that check.
    const incidental = apply(finding({ evidence: 'rebuilding the list with an empty name throws' }), ['build']);
    expect(extractReviewVerdict(incidental.text)).toBe('clean');
    expect(incidental.capped.map((c) => c.title)).toEqual(['Empty names crash']);
    expect(extractReviewVerdict(apply(finding({ evidence: 'the failing `build` check shows it' }), ['build']).text)).toBe('blocking');
    const unpositioned = applyReReviewRules(reply([], [{ title: 'Odd', blocking: true, basis: 'broken-build-test-or-criterion' }]), { sinceDiff: '', previousBody: '', round: 6 });
    expect(extractReviewVerdict(unpositioned.text)).toBe('clean');
    expect(unpositioned.capped.map((c) => c.title)).toEqual(['Odd']);
  });

  it('past the cap a blocking new criterion row tied to a non-blocking finding is still reported for filing', () => {
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const r = applyReReviewRules(reply([], fresh, finding({ severity: 'medium' })), { sinceDiff: '', previousBody: '', round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('clean');
    expect(r.capped).toEqual([{ title: 'Empty names crash', evidence: 'the loop dereferences undefined' }]);
  });

  it('past the cap a non-blocking new criterion row is still reported for filing', () => {
    const fresh = [{ title: 'Empty names crash', blocking: false, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const r = applyReReviewRules(reply([], fresh, finding({ severity: 'medium' })), { sinceDiff: '', previousBody: '', round: 6 });
    expect(r.capped.map((c) => c.title)).toEqual(['Empty names crash']);
    expect(applyReReviewRules(reply([], fresh, finding({ severity: 'medium' })), { sinceDiff: '', previousBody: '', round: 3 }).capped).toEqual([]);
  });

  it('headCiFailures names failed build, typecheck, lint and test checks only', () => {
    const c = (name: string, conclusion: string | null, status = 'completed', failedSteps?: string[]): HeadCheck => ({ name, status, conclusion, ...(failedSteps !== undefined ? { failedSteps } : {}) });
    expect(headCiFailures([c('test', 'success'), c('vanguard/approver', 'failure'), c('dependency-review', 'failure')])).toEqual([]);
    expect(headCiFailures([c('build', 'failure'), c('lint', 'timed_out')])).toEqual(['build', 'lint']);
    expect(headCiFailures([c('desktop-rust', 'failure', 'completed', ['cargo build and test (locked)'])])).toEqual(['desktop-rust']);
    // A setup-only failure (Tauri system libraries) or unread steps is not a failing build or test.
    expect(headCiFailures([c('desktop-rust', 'failure', 'completed', ['Tauri system libraries'])])).toEqual([]);
    expect(headCiFailures([c('desktop-rust', 'failure')])).toEqual([]);
    expect(headCiFailures([{ ...c('build', 'failure'), app: 'github-actions' }])).toEqual([]);
    // The build job failing only in `pnpm install` ran no build, typecheck, lint or test.
    expect(headCiFailures([c('build', 'failure', 'completed', ['Run pnpm install --frozen-lockfile'])])).toEqual([]);
    expect(headCiFailures([c('build', 'failure', 'completed', ['Run pnpm verify'])])).toEqual(['build']);
    expect(headCiFailures([c('test', null), c('build', 'failure', 'in_progress')])).toEqual([]);
    expect(headCiFailures('unreadable')).toEqual([]);
  });

  it('a security finding or regression sharing only its title with an earlier non-blocking finding still blocks', () => {
    const previousBody = cleanBody(finding({ severity: 'medium' }));
    const other = { evidence: 'a different defect in the same place' };
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'regression', finding: 1 }];
    expect(extractReviewVerdict(applyReReviewRules(reply([prevRow('Empty names crash', { blocking: false })], fresh, finding(other)), { sinceDiff: '', previousBody, round: 6 }).text)).toBe('blocking');
    const security = finding({ ...other, kind: 'security' });
    expect(extractReviewVerdict(applyReReviewRules(reply([prevRow('Empty names crash', { blocking: false })], [], security), { sinceDiff: '', previousBody, round: 6 }).text)).toBe('blocking');
  });

  it('keeps an earlier non-blocking rating when the review in between omitted the finding', () => {
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'regression', finding: 1 }];
    const earlierBodies = [cleanBody(finding({ severity: 'medium' })), cleanBody()];
    const r = applyReReviewRules(reply([], fresh, finding()), { sinceDiff: '', previousBody: cleanBody(), earlier: earlierBodies.map((body) => ({ body, changedFiles: [] })), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('clean');
  });

  it('caps ordinary blockers in a round that also has a security finding', () => {
    const sec = finding({ kind: 'security', title: 'Token in logs', evidence: 'x' });
    const r = applyReReviewRules(reply([prevRow('Empty names crash')], [], finding(), sec), { sinceDiff: '', previousBody: reviewBody(finding()), round: 4 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([{ title: 'Empty names crash', evidence: 'the loop dereferences undefined' }]);
    const after = extractFindings(r.text.slice(r.text.indexOf('<findings>'))).findings;
    expect(after.map((f) => f.severity)).toEqual(['medium', 'high']);
  });

  it('an ordinary N row from round 2, carried through round 3, is capped in round 4; a regression one is not', () => {
    const rows = (basis: string): ReturnType<typeof applyReReviewRules> => {
      const r2 = applyReReviewRules(reply([], [{ title: 'Odd bug', blocking: true, basis, file: 'a.ts' }]), { sinceDiff: '', previousBody: cleanBody(), round: 2 });
      const carried = reply([{ id: 'N1', title: 'Odd bug', blocking: true, status: 'not resolved', evidence: 'still there' }], []);
      const r3 = applyReReviewRules(carried, { sinceDiff: '', previousBody: buildPullRequestReviewComment(r2.text, HEAD), round: 3 });
      expect(extractReviewVerdict(r3.text)).toBe('blocking');
      return applyReReviewRules(carried, { sinceDiff: '', previousBody: buildPullRequestReviewComment(r3.text, HEAD), round: 4 });
    };
    const r4 = rows('broken-build-test-or-criterion');
    expect(extractReviewVerdict(r4.text)).toBe('clean');
    expect(r4.capped).toEqual([{ title: 'Odd bug', evidence: 'still there' }]);
    expect(extractReviewVerdict(rows('regression').text)).toBe('blocking');
  });

  it('caps an older host\'s N row (file in its new cell) only once the re-reviewer confirms it is no regression, whatever its finding says', () => {
    const odd = (o: object = {}): object => finding({ title: 'Odd bug', evidence: 'off by one', ...o });
    const legacy = (f: object, confirm: object = { regression: false }): ReturnType<typeof applyReReviewRules> => {
      const r2 = buildPullRequestReviewComment(`Verdict: BLOCKING\n\n| Previous finding | Status | Evidence |\n| --- | --- | --- |\n| N1: Odd bug (blocking) | new | a.ts |\n\n${findingsBlock(f)}`, HEAD);
      const r3 = buildPullRequestReviewComment(`Verdict: BLOCKING\n\n| Previous finding | Status | Evidence |\n| --- | --- | --- |\n| N1: Odd bug (blocking) | not resolved | still there |\n\n${findingsBlock({ ...f, severity: 'medium' })}`, HEAD);
      const carried = reply([{ id: 'N1', title: 'Odd bug', blocking: true, status: 'not resolved', evidence: 'still there', ...confirm }], []);
      return applyReReviewRules(carried, { sinceDiff: '', previousBody: r3, earlier: [r2, r3].map((body) => ({ body, changedFiles: [] })), round: 4 });
    };
    const r4 = legacy(odd());
    expect(extractReviewVerdict(r4.text)).toBe('clean');
    expect(r4.capped).toEqual([{ title: 'Odd bug', evidence: 'still there' }]);
    // The older host may have accepted it as a regression whatever its finding's metadata: unconfirmed, it still blocks.
    expect(extractReviewVerdict(legacy(odd(), {}).text)).toBe('blocking');
    expect(extractReviewVerdict(legacy(odd({ regression: true }), {}).text)).toBe('blocking');
  });

  it('keeps a legacy N row with no matching structured finding blocking until the re-reviewer confirms it is no regression', () => {
    const legacy = (title: string, confirm: object = {}): ReturnType<typeof applyReReviewRules> => {
      const other = finding({ title: 'Unrelated', severity: 'medium' });
      const r2 = buildPullRequestReviewComment(`Verdict: BLOCKING\n\n| Previous finding | Status | Evidence |\n| --- | --- | --- |\n| N1: ${title} (blocking) | new | a.ts |\n\n${findingsBlock(other)}`, HEAD);
      const r3 = buildPullRequestReviewComment(`Verdict: BLOCKING\n\n| Previous finding | Status | Evidence |\n| --- | --- | --- |\n| N1: ${title} (blocking) | not resolved | still there |\n\n${findingsBlock(other)}`, HEAD);
      const carried = reply([{ id: 'N1', title, blocking: true, status: 'not resolved', evidence: 'still there', ...confirm }], []);
      return applyReReviewRules(carried, { sinceDiff: '', previousBody: r3, earlier: [r2, r3].map((body) => ({ body, changedFiles: [] })), round: 4 });
    };
    // The older host accepted a regression this way too: with no finding to tell its basis, a neutral title still blocks.
    const r4 = legacy('Odd bug');
    expect(extractReviewVerdict(r4.text)).toBe('blocking');
    expect(r4.capped).toEqual([]);
    expect(extractReviewVerdict(legacy('Removes the empty-name guard').text)).toBe('blocking');
    // Confirmed no regression, it is capped; a row whose own words name a regression never is.
    const confirmed = legacy('Odd bug', { regression: false });
    expect(extractReviewVerdict(confirmed.text)).toBe('clean');
    expect(confirmed.capped).toEqual([{ title: 'Odd bug', evidence: 'still there' }]);
    expect(extractReviewVerdict(legacy('Removes the empty-name guard', { regression: false }).text)).toBe('blocking');
  });

  it('numbers a new row past the carried N ids, so a new regression keeps blocking; rows sharing an id are never cleared', () => {
    const r2 = applyReReviewRules(reply([], [{ title: 'Odd bug', blocking: true, basis: 'broken-build-test-or-criterion' }]), { sinceDiff: '', previousBody: cleanBody(), round: 2 });
    const odd = { id: 'N1', title: 'Odd bug', blocking: true, status: 'not resolved', evidence: 'still there' };
    const r3 = applyReReviewRules(reply([odd], [{ title: 'Guard dropped', blocking: true, basis: 'regression' }]), { sinceDiff: '', previousBody: buildPullRequestReviewComment(r2.text, HEAD), round: 3 });
    expect(r3.text).toContain('| N2: Guard dropped (blocking) | new | regression |');
    const guard = { ...odd, id: 'N2', title: 'Guard dropped' };
    const r4 = applyReReviewRules(reply([odd, guard], []), { sinceDiff: '', previousBody: buildPullRequestReviewComment(r3.text, HEAD), round: 4 });
    expect(extractReviewVerdict(r4.text)).toBe('blocking');
    expect(r4.capped).toEqual([{ title: 'Odd bug', evidence: 'still there' }]);
    // An older host reused N1 for the regression: neither row is cleared by that id.
    const reused = buildPullRequestReviewComment(`Verdict: BLOCKING\n\n| Previous finding | Status | Evidence |\n| --- | --- | --- |\n| N1: Odd bug (blocking) | not resolved | basis: broken-build-test-or-criterion; still there |\n| N1: Guard dropped (blocking) | new | regression |\n\n${findingsBlock()}`, HEAD);
    const dup = applyReReviewRules(reply([odd, { ...guard, id: 'N1' }], []), { sinceDiff: '', previousBody: reused, round: 4 });
    expect(extractReviewVerdict(dup.text)).toBe('blocking');
    expect(dup.capped).toEqual([]);
    // One submitted N1 row does not cover both open N1 rows: the reply is not trusted and the review keeps blocking.
    const one = applyReReviewRules(reply([odd], []), { sinceDiff: '', previousBody: reused, round: 4 });
    expect(extractReviewVerdict(one.text)).toBe('blocking');
    expect(one.capped).toEqual([]);
  });

  it('ties a reworded capped finding to the previous review\'s finding under its open row, not a vanished same-title sibling', () => {
    const [a, b] = [finding({ title: 'Odd bug', evidence: 'first defect', severity: 'medium' }), finding({ title: 'Odd bug', evidence: 'second defect', severity: 'medium' })];
    const reworded = finding({ title: 'Odd bug', evidence: 'second defect, reworded' });
    const rows = [prevRow('Odd bug', { blocking: false, status: 'resolved' }), prevRow('Odd bug', { id: 'F2', blocking: false })];
    const r5 = applyReReviewRules(reply(rows, [], reworded), { sinceDiff: 'diff --git a/a.ts b/a.ts\n+x\n', changedFiles: ['a.ts'], previousBody: cleanBody(a, b), round: 5 });
    expect(r5.capped).toEqual([{ title: 'Odd bug', evidence: 'second defect, reworded', aliases: [{ title: 'Odd bug', evidence: 'second defect' }] }]);
    // Both siblings still open: the row the re-reviewer ties to the finding by its position says which one it is.
    const open = [prevRow('Odd bug', { blocking: false }), prevRow('Odd bug', { id: 'F2', blocking: false, finding: 1 })];
    const tied = applyReReviewRules(reply(open, [], reworded), { sinceDiff: 'diff --git a/a.ts b/a.ts\n+x\n', changedFiles: ['a.ts'], previousBody: cleanBody(a, b), round: 5 });
    expect(tied.capped).toEqual([{ title: 'Odd bug', evidence: 'second defect, reworded', aliases: [{ title: 'Odd bug', evidence: 'second defect' }] }]);
  });

  it('an earlier non-blocking rating does not hold for a finding on the source path of a rename since', () => {
    const changed = changedPathsOf('diff --git a/src/old.ts b/src/new.ts\nsimilarity index 90%\nrename from src/old.ts\nrename to src/new.ts\n');
    expect(changed).toEqual(['src/new.ts', 'src/old.ts']);
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'regression', file: 'src/old.ts', finding: 1 }];
    const r = applyReReviewRules(reply([], fresh, finding()), {
      sinceDiff: '', previousBody: cleanBody(), round: 6,
      earlier: [{ body: cleanBody(finding({ severity: 'medium' })), changedFiles: changed }, { body: cleanBody(), changedFiles: [] }],
    });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
  });

  it('reports each of two cleared rows that share a title', () => {
    const a = finding({ title: 'Odd bug', evidence: 'first defect' });
    const b = finding({ title: 'Odd bug', evidence: 'second defect' });
    const rows = [prevRow('Odd bug'), prevRow('Odd bug', { id: 'F2' })];
    expect(applyReReviewRules(reply(rows, []), { sinceDiff: '', previousBody: reviewBody(a, b), round: 4 }).capped).toEqual([
      { title: 'Odd bug', evidence: 'first defect' },
      { title: 'Odd bug', evidence: 'second defect' },
    ]);
    expect(applyReReviewRules(reply(rows, [], b), { sinceDiff: '', previousBody: reviewBody(a, b), round: 4 }).capped).toEqual([
      { title: 'Odd bug', evidence: 'second defect' },
      { title: 'Odd bug', evidence: 'first defect' },
    ]);
  });

  it('an earlier non-blocking rating does not hold when the code changed since the head it was made at', () => {
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'regression', file: 'src/a.ts', finding: 1 }];
    const run = (changedFiles: string[]): string => applyReReviewRules(reply([], fresh, finding()), {
      sinceDiff: '', previousBody: cleanBody(), round: 6,
      earlier: [{ body: cleanBody(finding({ severity: 'medium' })), changedFiles }, { body: cleanBody(), changedFiles: [] }],
    }).text;
    expect(extractReviewVerdict(run(['src/a.ts']))).toBe('blocking');
    expect(extractReviewVerdict(run(['src/b.ts']))).toBe('clean');
  });
});

describe('fileRoundCapFollowUps', () => {
  it('files one follow-up per distinct finding that shares a title, and a pending one only once', async () => {
    const created: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'create') {
        created.push([...args]);
        return `https://github.com/o/r/issues/${100 + created.length}\n`;
      }
      return args[1] === 'list' ? '[]' : '';
    };
    const capped = [{ title: 'Odd bug', evidence: 'first defect' }, { title: 'Odd bug', evidence: 'second defect' }];
    const input = { repoSlug: 'o/r', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', round: 4, cap: 3, filed: {}, publish: true };
    const out = await fileRoundCapFollowUps({ ...input, capped }, gh);
    expect(created).toHaveLength(2);
    expect(created.map((a) => a.join(' '))).toEqual([expect.stringContaining('first defect'), expect.stringContaining('second defect')]);
    expect(out.unfiled).toBe(0);
    const { filed, filedSigs } = roundCapState([out.note]);
    created.length = 0;
    await fileRoundCapFollowUps({ ...input, round: 5, capped: [{ title: 'Odd bug', evidence: 'reworded', aliases: [capped[0]!] }, capped[1]!], filed, filedSigs }, gh);
    expect(created).toHaveLength(0);
    // A distinct same-title finding in place of the first, with no earlier wording: filed, not credited with its issue.
    const out6 = await fileRoundCapFollowUps({ ...input, round: 6, capped: [{ title: 'Odd bug', evidence: 'a third defect' }, capped[1]!], filed, filedSigs }, gh);
    expect(created).toHaveLength(1);
    expect(created[0]!.join(' ')).toContain('a third defect');
    expect(out6.note).toContain('- Odd bug: follow-up filed,');
  });

  it('retries a pending same-title finding under its own key when its filed sibling is no longer reported', async () => {
    const created: string[][] = [];
    let fail = false;
    let issue = 100;
    const gh: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'create') {
        if (fail) throw new Error('rate limited');
        fail = true;
        created.push([...args]);
        return `https://github.com/o/r/issues/${++issue}\n`;
      }
      return args[1] === 'list' ? '[]' : '';
    };
    const capped = [{ title: 'Odd bug', evidence: 'first defect' }, { title: 'Odd bug', evidence: 'second defect' }];
    const input = { repoSlug: 'o/r', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', round: 4, cap: 3, publish: true };
    const out4 = await fileRoundCapFollowUps({ ...input, capped, filed: {} }, gh);
    expect(out4.unfiled).toBe(1);
    const state = roundCapState([out4.note]);
    expect(state.pending).toHaveLength(1);
    fail = false;
    created.length = 0;
    const out5 = await fileRoundCapFollowUps({ ...input, round: 5, capped: [capped[1]!], pending: state.pending, filed: state.filed, filedSigs: state.filedSigs }, gh);
    expect(created).toHaveLength(1);
    expect(created[0]!.join(' ')).toContain('second defect');
    expect(out5.note).not.toContain('issues/101');
    expect(out5.unfiled).toBe(0);
    const after = roundCapState([out4.note, out5.note]);
    expect(after.pending).toEqual([]);
    expect(Object.values(after.filed).sort()).toEqual(['https://github.com/o/r/issues/101', 'https://github.com/o/r/issues/102']);
  });

  it('never gives a reworded same-title finding its vanished sibling\'s issue; its earlier wording finds its own', async () => {
    const created: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'create') {
        created.push([...args]);
        return `https://github.com/o/r/issues/${100 + created.length}\n`;
      }
      return args[1] === 'list' ? '[]' : '';
    };
    const [a, b] = [{ title: 'Odd bug', evidence: 'first defect' }, { title: 'Odd bug', evidence: 'second defect' }];
    const input = { repoSlug: 'o/r', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', cap: 3, publish: true };
    const out4 = await fileRoundCapFollowUps({ ...input, round: 4, capped: [a, b], filed: {} }, gh);
    const state = roundCapState([out4.note]);
    const reworded = { title: 'Odd bug', evidence: 'second defect, reworded' };
    // A is gone, B is reworded: with its earlier wording (from the previous review's row) it keeps its own issue.
    const own = await fileRoundCapFollowUps({ ...input, round: 5, capped: [{ ...reworded, aliases: [b] }], filed: state.filed, filedSigs: state.filedSigs }, gh);
    expect(created).toHaveLength(2);
    expect(own.note).toContain('issues/102');
    expect(own.note).not.toContain('issues/101');
    // Without it, which sibling it is cannot be told: a follow-up of its own, never A's issue.
    const bare = await fileRoundCapFollowUps({ ...input, round: 5, capped: [reworded], filed: state.filed, filedSigs: state.filedSigs }, gh);
    expect(created).toHaveLength(3);
    expect(bare.note).not.toContain('issues/101');
  });

  it('reuses only an issue the factory itself filed with the follow-up labels', async () => {
    const tagOf = (args: readonly string[]): string => /"(.*)" in:body/.exec(args.join(' '))?.[1] ?? '';
    const run = async (issue: object): Promise<string[][]> => {
      const created: string[][] = [];
      const gh: GhRunner = async (args) => {
        if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify([{ url: 'https://github.com/o/r/issues/7', body: `x ${tagOf(args)}`, ...issue }]);
        if (args[0] === 'issue' && args[1] === 'create') {
          created.push([...args]);
          return 'https://github.com/o/r/issues/101\n';
        }
        return '';
      };
      await fileRoundCapFollowUps({ repoSlug: 'o/r', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', round: 4, cap: 3, capped: [{ title: 'Odd bug', evidence: 'e' }], filed: {}, publish: true }, gh);
      return created;
    };
    const labels = [{ name: 'needs triage' }, { name: 'P3' }];
    expect(await run({ author: { login: 'app/github-actions', is_bot: true }, labels })).toHaveLength(0);
    expect(await run({ author: { login: 'mallory', is_bot: false }, labels })).toHaveLength(1);
    expect(await run({ author: { login: 'app/github-actions', is_bot: true }, labels: [{ name: 'P3' }] })).toHaveLength(1);
    // A user account registered under the bare login of the App.
    expect(await run({ author: { login: 'github-actions', is_bot: false }, labels })).toHaveLength(1);
  });
});

describe('reviewPullRequest round cap', () => {
  const makeGh = (reviews: string[], checks: object[] = []): { gh: GhRunner; created: string[][] } => {
    const created: string[][] = [];
    const view = JSON.stringify({
      number: 12, title: 'T', body: '', url: 'https://github.com/o/r/pull/12', author: { login: 'alice' }, headRefName: 'x', headRefOid: HEAD,
      baseRefName: 'main', baseRefOid: 'ba5e000', isCrossRepository: false, headRepositoryOwner: { login: 'o' },
      reviews: reviews.map((body, i) => ({ body, author: { login: 'github-actions' }, submittedAt: `2025-01-0${i + 1}T00:00:00Z`, state: 'COMMENTED' })),
    });
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return view;
      if (args[0] === 'pr' && args[1] === 'diff') return 'diff --git a/a.ts b/a.ts\n+x\n';
      if (args[0] === 'api' && args[1]?.includes('/check-runs')) return JSON.stringify({ check_runs: checks });
      if (args[0] === 'api' && args[1] === 'repos/o/r/actions/jobs/7') return JSON.stringify({ steps: [{ name: 'Tauri system libraries', conclusion: 'failure' }, { name: 'cargo build and test (locked)', conclusion: 'skipped' }] });
      if (args[0] === 'api' && args[1] === 'repos/o/r/actions/jobs/9') return JSON.stringify({ steps: [{ name: 'Run pnpm install --frozen-lockfile', conclusion: 'failure' }, { name: 'Run pnpm verify', conclusion: 'skipped' }] });
      if (args[0] === 'api' && args[1] === 'repos/o/r/actions/jobs/404') throw new Error('HTTP 404');
      if (args[0] === 'api' && args[1] === 'repos/o/r/actions/jobs/8') return JSON.stringify({ steps: [{ name: 'Tauri system libraries', conclusion: 'success' }, { name: 'cargo build and test (locked)', conclusion: 'failure' }] });
      if (args[0] === 'api') return 'diff --git a/a.ts b/a.ts\n+x\n';
      if (args[0] === 'issue' && args[1] === 'create') {
        created.push([...args]);
        return `https://github.com/o/r/issues/${100 + created.length}\n`;
      }
      return '';
    };
    return { gh, created };
  };
  const review = (previous: object[], fresh: object[], ...fs: object[]): (() => Promise<string>) => async () => reply(previous, fresh, ...fs);

  it('a past-cap criterion finding is filed with green head checks and blocks with a failing one it cites', async () => {
    const f = finding({ evidence: 'the test job fails on empty names' });
    const other = cleanBody(finding({ severity: 'medium', title: 'Other open bug' }));
    const earlier = [other, other, other];
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const run = async (checks: object[]): Promise<{ verdict: string | undefined; created: number }> => {
      const r = makeGh(earlier, checks);
      const out = await reviewPullRequest('12', { repoSlug: 'o/r', gh: r.gh, force: true, reviewer: review([prevRow('Other open bug', { blocking: false })], fresh, f) });
      return { verdict: out.verdict, created: r.created.length };
    };
    const ok = { name: 'test', status: 'completed', conclusion: 'success' };
    expect(await run([ok, { name: 'vanguard/approver', status: 'completed', conclusion: 'failure' }, { name: 'dependency-review', status: 'completed', conclusion: 'failure' }])).toEqual({ verdict: 'clean', created: 1 });
    expect((await run([{ name: 'test', status: 'completed', conclusion: 'failure' }])).verdict).toBe('blocking');
    // A `test` job failing only in its dependency install ran no test.
    expect(await run([{ id: 9, name: 'test', status: 'completed', conclusion: 'failure' }])).toEqual({ verdict: 'clean', created: 1 });
    // An Actions job whose steps cannot be read is no evidence of a failed build or test.
    expect(await run([{ id: 404, name: 'test', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } }])).toEqual({ verdict: 'clean', created: 1 });
  });

  it('a past-cap criterion finding citing desktop-rust blocks only when its cargo step failed, not its setup', async () => {
    const f = finding({ evidence: 'the `desktop-rust` job fails on empty names' });
    const other = cleanBody(finding({ severity: 'medium', title: 'Other open bug' }));
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const run = async (id: number): Promise<string | undefined> => {
      const r = makeGh([other, other, other], [{ id, name: 'desktop-rust', status: 'completed', conclusion: 'failure' }]);
      return (await reviewPullRequest('12', { repoSlug: 'o/r', gh: r.gh, force: true, reviewer: review([prevRow('Other open bug', { blocking: false })], fresh, f) })).verdict;
    };
    expect(await run(7)).toBe('clean');
    expect(await run(8)).toBe('blocking');
  });

  it('files one follow-up in round 4 and not again in round 5', async () => {
    const f = finding();
    const earlier = [reviewBody(f), reviewBody(f), reviewBody(f)];
    const r4 = makeGh(earlier);
    const out4 = await reviewPullRequest('12', { repoSlug: 'o/r', gh: r4.gh, force: true, reviewer: review([prevRow('Empty names crash')], [], f) });
    expect(out4.verdict).toBe('clean');
    expect(r4.created).toHaveLength(1);
    expect(r4.created[0]).toEqual(expect.arrayContaining(['--label', 'needs triage', 'P3']));
    expect(r4.created[0]!.join(' ')).not.toContain('ready for agent');
    expect(r4.created[0]!.join(' ')).toContain('https://github.com/o/r/pull/12');
    expect(out4.commentBody).toContain('round cap of 3');
    expect(out4.commentBody).toContain('https://github.com/o/r/issues/101');

    // Round 5: the reviewer rates the same finding blocking again as a new one; it is neither filed twice nor blocking.
    const r5 = makeGh([...earlier, out4.commentBody]);
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const out5 = await reviewPullRequest('12', { repoSlug: 'o/r', gh: r5.gh, force: true, reviewer: review([prevRow('Empty names crash', { blocking: false })], fresh, f) });
    expect(r5.created).toHaveLength(0);
    expect(out5.verdict).toBe('clean');
    expect(out5.commentBody).toContain('https://github.com/o/r/issues/101');

    // Round 5 again, the same finding with reworded evidence: still the same follow-up.
    const reworded = finding({ evidence: 'names that are empty dereference undefined at line 12' });
    const r5b = makeGh([...earlier, out4.commentBody]);
    const out5b = await reviewPullRequest('12', { repoSlug: 'o/r', gh: r5b.gh, force: true, reviewer: review([prevRow('Empty names crash', { blocking: false, finding: 1 })], fresh, reworded) });
    expect(r5b.created).toHaveLength(0);
    expect(out5b.commentBody).toContain('https://github.com/o/r/issues/101');
  });

  it('retries a follow-up that could not be filed, even when the finding is no longer reported', async () => {
    const f = finding();
    const earlier = [reviewBody(f), reviewBody(f), reviewBody(f)];
    const r4 = makeGh(earlier);
    const failing: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'create') throw new Error('rate limited');
      return r4.gh(args);
    };
    const out4 = await reviewPullRequest('12', { repoSlug: 'o/r', gh: failing, force: true, reviewer: review([prevRow('Empty names crash')], [], f) });
    expect(out4.commentBody).toContain('taskcell-round-cap-pending');
    // The clean verdict is withheld until the follow-up is filed, and a review of the same head is not skipped for it.
    expect(out4.verdict).toBe('blocking');
    const r5 = makeGh([...earlier, out4.commentBody]);
    const out5 = await reviewPullRequest('12', { repoSlug: 'o/r', gh: r5.gh, reviewer: review([prevRow('Empty names crash', { blocking: false, status: 'resolved' })], []) });
    expect(r5.created).toHaveLength(1);
    // Filed now: the BLOCKING the host stated only for the pending filing does not carry over.
    expect(out5.verdict).toBe('clean');
    expect(r5.created[0]!.join(' ')).toContain('the loop dereferences undefined');
  });

  it('files nothing in round 3', async () => {
    const f = finding();
    const r3 = makeGh([reviewBody(f), reviewBody(f)]);
    const out = await reviewPullRequest('12', { repoSlug: 'o/r', gh: r3.gh, force: true, reviewer: review([prevRow('Empty names crash')], [], f) });
    expect(out.verdict).toBe('blocking');
    expect(r3.created).toHaveLength(0);
  });

  it('past the cap a finding rated non-blocking before but now flagged a regression still blocks and is not filed', async () => {
    const earlier = cleanBody(finding({ severity: 'medium' }));
    const r = makeGh([earlier, earlier, earlier]);
    const fresh = [{ title: 'Empty names crash', blocking: true, basis: 'regression', finding: 1 }];
    const out = await reviewPullRequest('12', { repoSlug: 'o/r', gh: r.gh, force: true, reviewer: review([prevRow('Empty names crash', { blocking: false })], fresh, finding({ regression: true })) });
    expect(out.verdict).toBe('blocking');
    expect(r.created).toHaveLength(0);
  });
});

describe('round cap finding identity', () => {
  const f = (evidence: string, o: object = {}): object => finding({ title: 'Same title', evidence, ...o });
  const diff = 'diff --git a/a.ts b/a.ts\n+x\n';

  it('an exemption applies only to the finding it belongs to: a positioned security finding does not hold an unpositioned ordinary row', () => {
    const ordinary = f('ordinary evidence');
    const security = f('security evidence', { kind: 'security' });
    const rows = [prevRow('Same title', { id: 'F1', evidence: 'ordinary evidence' }), prevRow('Same title', { id: 'F2', evidence: 'security evidence', finding: 1 })];
    const r = applyReReviewRules(reply(rows, [], security), { sinceDiff: '', previousBody: reviewBody(ordinary, security), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'ordinary evidence' }]);
    const after = extractFindings(r.text.slice(r.text.indexOf('<findings>'))).findings;
    expect(after.map((x) => [x.kind, x.severity])).toEqual([['security', 'high']]);
    expect(r.text).toContain('F1: Same title | not resolved | Past the review round cap');
  });

  it('does not hand an unpositioned same-title row to the exempt finding by title alone', () => {
    const security = f('security evidence', { kind: 'security' });
    const r = applyReReviewRules(reply([prevRow('Same title')], [], security), { sinceDiff: '', previousBody: reviewBody(f('ordinary evidence')), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'ordinary evidence' }]);
  });

  it('an out-of-range position names no finding: an open regression row keeps blocking its title', () => {
    const r = applyReReviewRules(reply([prevRow('Same title', { regression: true, finding: 2 })], [], f('e')), { sinceDiff: '', previousBody: reviewBody(f('e')), round: 4 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([]);
  });

  it('a reworded finding named by position keeps its own sibling identity, so each same-title sibling gets its own follow-up', async () => {
    const first = f('first defect');
    const second = f('second defect', { severity: 'medium' });
    const rows = [prevRow('Same title', { id: 'F1', evidence: 'first defect' }), prevRow('Same title', { id: 'F2', blocking: false, evidence: 'second defect', finding: 1 })];
    const r = applyReReviewRules(reply(rows, [], f('second defect, reworded')), { sinceDiff: diff, changedFiles: ['a.ts'], previousBody: cleanBody(first, second), round: 5 });
    expect(r.capped).toEqual([
      { title: 'Same title', evidence: 'second defect, reworded', aliases: [{ title: 'Same title', evidence: 'second defect' }] },
      { title: 'Same title', evidence: 'first defect' },
    ]);
    const created: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'create') {
        created.push([...args]);
        return `https://github.com/o/r/issues/${100 + created.length}\n`;
      }
      return args[1] === 'list' ? '[]' : '';
    };
    const input = { repoSlug: 'o/r', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', round: 5, cap: 3, publish: true };
    // Only the first sibling is filed so far; the reworded second must get its own issue, not the first's.
    const out = await fileRoundCapFollowUps({ ...input, capped: [r.capped[1]!], filed: {} }, gh);
    created.length = 0;
    const { filed, filedSigs } = roundCapState([out.note]);
    await fileRoundCapFollowUps({ ...input, capped: r.capped, filed, filedSigs }, gh);
    expect(created).toHaveLength(1);
    expect(created[0]!.join(' ')).toContain('second defect, reworded');
  });
});

describe('round cap finding identity, positioned and recorded', () => {
  const f = (evidence: string, o: object = {}): object => finding({ title: 'Same title', evidence, ...o });

  it('an unpositioned exemption holds only the same-title row whose recorded finding it is', () => {
    const rows = [prevRow('Same title', { id: 'F1' }), prevRow('Same title', { id: 'F2' })];
    const r = applyReReviewRules(reply(rows, [], f('defect two', { kind: 'security' })), { sinceDiff: '', previousBody: reviewBody(f('defect one'), f('defect two')), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'defect one' }]);
    expect(r.text).toContain('F1: Same title | not resolved | Past the review round cap');
    expect(r.text).toContain('F2: Same title (blocking) | not resolved');
  });

  it('a distinct blocker named by a new row is not tied by title to a row positioned to another finding, and gets its own issue', async () => {
    const fresh = [{ title: 'Same title', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const r = applyReReviewRules(reply([prevRow('Same title', { id: 'F1', finding: 2 })], fresh, f('distinct defect'), f('first defect', { severity: 'medium' })), { sinceDiff: '', previousBody: reviewBody(f('first defect')), round: 5 });
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'distinct defect' }, { title: 'Same title', evidence: 'first defect' }]);
    const created: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'create') {
        created.push([...args]);
        return `https://github.com/o/r/issues/${100 + created.length}\n`;
      }
      return args[1] === 'list' ? '[]' : '';
    };
    const input = { repoSlug: 'o/r', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', round: 5, cap: 3, publish: true };
    // F1 is already filed; the distinct blocker must get a second issue, not F1's.
    const out = await fileRoundCapFollowUps({ ...input, capped: [r.capped[1]!], filed: {} }, gh);
    created.length = 0;
    const { filed, filedSigs } = roundCapState([out.note]);
    await fileRoundCapFollowUps({ ...input, capped: r.capped, filed, filedSigs }, gh);
    expect(created).toHaveLength(1);
    expect(created[0]!.join(' ')).toContain('distinct defect');
  });
});

describe('round cap finding identity, explicit new rows', () => {
  const f = (evidence: string, o: object = {}): object => finding({ title: 'Same title', evidence, ...o });

  it('an exempt finding a new row names does not hold an unpositioned ordinary row with its title', () => {
    const fresh = [{ title: 'Same title', blocking: true, basis: 'regression', finding: 1 }];
    const rows = [prevRow('Same title', { id: 'F1', evidence: 'ordinary evidence' })];
    const r = applyReReviewRules(reply(rows, fresh, f('security evidence', { kind: 'security' })), { sinceDiff: '', previousBody: reviewBody(f('ordinary evidence')), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'ordinary evidence' }]);
    expect(r.text).toContain('F1: Same title | not resolved | Past the review round cap');
  });
});

describe('round cap finding identity, stable row identity', () => {
  const f = (evidence: string, o: object = {}): object => finding({ title: 'Same title', evidence, ...o });

  it('an exemption matching no recorded finding holds none of several same-title rows', () => {
    const rows = [prevRow('Same title', { id: 'F1' }), prevRow('Same title', { id: 'F2' })];
    const r = applyReReviewRules(reply(rows, [], f('defect three, reworded', { kind: 'security' })), { sinceDiff: '', previousBody: reviewBody(f('defect one'), f('defect two')), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'defect one' }, { title: 'Same title', evidence: 'defect two' }]);
    expect(r.text).toContain('F1: Same title | not resolved | Past the review round cap');
    expect(r.text).toContain('F2: Same title | not resolved | Past the review round cap');
  });

  it('a distinct new finding does not take the identity of a same-title sibling still reported as-is, and gets its own issue', async () => {
    const fresh = [{ title: 'Same title', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const sibling = f('first defect', { severity: 'medium' });
    const r = applyReReviewRules(reply([prevRow('Same title', { id: 'F1', blocking: false })], fresh, f('distinct defect'), sibling), { sinceDiff: '', previousBody: cleanBody(sibling), round: 5 });
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'distinct defect' }]);
    const created: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'create') {
        created.push([...args]);
        return `https://github.com/o/r/issues/${100 + created.length}\n`;
      }
      return args[1] === 'list' ? '[]' : '';
    };
    const input = { repoSlug: 'o/r', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', round: 5, cap: 3, publish: true };
    // The sibling was filed in an earlier round; the distinct finding must get its own issue.
    const out = await fileRoundCapFollowUps({ ...input, capped: [{ title: 'Same title', evidence: 'first defect' }], filed: {} }, gh);
    created.length = 0;
    const { filed, filedSigs } = roundCapState([out.note]);
    await fileRoundCapFollowUps({ ...input, capped: r.capped, filed, filedSigs }, gh);
    expect(created).toHaveLength(1);
    expect(created[0]!.join(' ')).toContain('distinct defect');
  });

  it('a distinct new finding does not take the identity of a filed same-title sibling absent from current findings', async () => {
    const fresh = [{ title: 'Same title', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const sibling = f('first defect', { severity: 'medium' });
    const r = applyReReviewRules(reply([prevRow('Same title', { id: 'F1', blocking: false })], fresh, f('distinct defect')), { sinceDiff: '', previousBody: cleanBody(sibling), round: 5 });
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'distinct defect' }]);
    const created: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'issue' && args[1] === 'create') {
        created.push([...args]);
        return `https://github.com/o/r/issues/${100 + created.length}\n`;
      }
      return args[1] === 'list' ? '[]' : '';
    };
    const input = { repoSlug: 'o/r', prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', round: 5, cap: 3, publish: true };
    const out = await fileRoundCapFollowUps({ ...input, capped: [{ title: 'Same title', evidence: 'first defect' }], filed: {} }, gh);
    created.length = 0;
    const { filed, filedSigs } = roundCapState([out.note]);
    await fileRoundCapFollowUps({ ...input, capped: r.capped, filed, filedSigs }, gh);
    expect(created).toHaveLength(1);
    expect(created[0]!.join(' ')).toContain('distinct defect');
  });

  it('an exemption does not hold the last same-title row left after a sibling is still reported as-is', () => {
    const rows = [prevRow('Same title', { id: 'F1' }), prevRow('Same title', { id: 'F2' })];
    const r = applyReReviewRules(reply(rows, [], f('defect one'), f('unrelated security', { kind: 'security' })), { sinceDiff: '', previousBody: reviewBody(f('defect one'), f('defect two')), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.text).toContain('F2: Same title | not resolved | Past the review round cap');
  });

  it('an unpositioned regression row left open does not suppress the follow-up for a distinct finding a new row names', () => {
    const fresh = [{ title: 'Same title', blocking: true, basis: 'broken-build-test-or-criterion', finding: 1 }];
    const r = applyReReviewRules(reply([prevRow('Same title', { id: 'F1', regression: true })], fresh, f('distinct defect')), { sinceDiff: '', previousBody: reviewBody(f('regression defect', { regression: true })), round: 5 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.text).toContain('F1: Same title (blocking) | not resolved');
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'distinct defect' }]);
  });

  it('an exemption does not hold an absent unpositioned row whose same-title sibling is positioned to another finding', () => {
    const rows = [prevRow('Same title', { id: 'F1', finding: 1 }), prevRow('Same title', { id: 'F2' })];
    const r = applyReReviewRules(reply(rows, [], f('defect one'), f('unrelated security', { kind: 'security' })), { sinceDiff: '', previousBody: reviewBody(f('defect one'), f('defect two')), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.text).toContain('F2: Same title | not resolved | Past the review round cap');
  });

  it.each([[false], [true]])('an exact match is reserved before a title match, whatever the order (reversed: %s)', (rev) => {
    const a = finding({ evidence: 'exact evidence' });
    const b = finding({ evidence: 'reworded evidence' });
    const r = applyReReviewRules(reply([prevRow('Empty names crash')], [], ...(rev ? [b, a] : [a, b])), { sinceDiff: '', previousBody: reviewBody(a), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('clean');
    expect(r.capped.map((c) => c.evidence).sort()).toEqual(['exact evidence', 'reworded evidence']);
  });

  it('a lone same-title row recording a different defect does not inherit a security exemption', () => {
    const ordinary = finding({ title: 'Same title', evidence: 'absent ordinary defect' });
    const security = finding({ title: 'Same title', kind: 'security', evidence: 'secret leaks' });
    const r = applyReReviewRules(reply([prevRow('Same title')], [], security), { sinceDiff: '', previousBody: reviewBody(ordinary), round: 6 });
    expect(extractReviewVerdict(r.text)).toBe('blocking');
    expect(r.text).toContain('F1: Same title | not resolved | Past the review round cap');
    expect(r.capped).toEqual([{ title: 'Same title', evidence: 'absent ordinary defect' }]);
    const after = extractFindings(r.text.slice(r.text.indexOf('<findings>'))).findings;
    expect(after.map((x) => [x.kind, x.severity])).toEqual([['security', 'high']]);
  });

  it.each([[false], [true]])('a reserved row keeps the same-title ambiguity for a reworded sibling (reversed: %s)', (rev) => {
    const rows = [prevRow('Same title', { id: 'F1' }), prevRow('Same title', { id: 'F2' })];
    const a = f('defect a');
    const b = f('defect b, reworded');
    const r = applyReReviewRules(reply(rows, [], ...(rev ? [a, b] : [b, a])), { sinceDiff: '', previousBody: reviewBody(a, f('defect c')), round: 6 });
    expect(r.capped.map((c) => c.evidence).sort()).toEqual(['defect a', 'defect b, reworded', 'defect c']);
  });

  it.each([[false], [true]])('the reservation takes the positioned row first, as the matching pass does (reversed: %s)', (rev) => {
    const rows = [prevRow('Same title', { id: 'F1' }), prevRow('Same title', { id: 'F2', finding: 1 }), prevRow('Same title', { id: 'F3' })];
    const x = f('defect x');
    const y = f('defect y');
    const b = f('defect b, reworded');
    const r = applyReReviewRules(reply(rows, [], ...(rev ? [x, y, b] : [x, b, y])), { sinceDiff: '', previousBody: reviewBody(x, y, y), round: 6 });
    expect(r.capped.map((c) => c.evidence).sort()).toContain('defect b, reworded');
  });
});
