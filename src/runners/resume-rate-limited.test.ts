import { describe, it, expect } from 'vitest';
import { resumeRateLimited } from './resume-rate-limited.js';
import { rateLimitedMarker } from '../core/rate-limit-marker.js';
import type { GhRunner } from '../tasks/github.js';

const NOW = new Date('2026-11-09T03:00:00Z');
const PAST = new Date('2026-11-09T02:00:00Z');
const FUTURE = new Date('2026-11-09T05:00:00Z');

interface Item { kind: 'issue' | 'pr'; number: number; held?: boolean; comments: { body: string; login: string; association: string }[] }

/** A fake `gh` over a fixed set of parked items; records every edit. */
function fakeGh(items: Item[]): { gh: GhRunner; edits: string[][] } {
  const edits: string[][] = [];
  const gh: GhRunner = async (args) => {
    const [kind, verb] = args;
    if (verb === 'list') return JSON.stringify(items.filter((i) => i.kind === kind).map((i) => ({ number: i.number })));
    if (verb === 'view') {
      const item = items.find((i) => i.kind === kind && String(i.number) === args[2]);
      const comments = (item?.comments ?? []).map((c, n) => ({
        body: c.body, author: { login: c.login }, authorAssociation: c.association, createdAt: `2026-11-09T0${n}:00:00Z`,
      }));
      const labels = item?.held === false ? [] : [{ name: 'taskcell:rate-limited' }];
      return JSON.stringify({ comments, reviews: [], labels });
    }
    if (verb === 'edit') { edits.push(args); return ''; }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, edits };
}

const owner = (body: string): { body: string; login: string; association: string } => ({ body, login: 'spietrza', association: 'OWNER' });

describe('resumeRateLimited', () => {
  it('re-applies the trigger and drops the hold only once the reset has passed', async () => {
    const { gh, edits } = fakeGh([
      { kind: 'issue', number: 1, comments: [owner(rateLimitedMarker(PAST, 'ready for agent'))] },
      { kind: 'pr', number: 2, comments: [owner(rateLimitedMarker(FUTURE, 'needs revision'))] },
    ]);
    const report = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, log: () => {} });

    expect(report.resumed).toEqual(['o/r#1']);
    expect(report.waiting).toEqual(['o/r#2']);
    expect(edits).toEqual([
      ['issue', 'edit', '1', '--repo', 'o/r', '--remove-label', 'ready for agent'],
      ['issue', 'edit', '1', '--repo', 'o/r', '--add-label', 'ready for agent'],
      ['issue', 'edit', '1', '--repo', 'o/r', '--remove-label', 'taskcell:rate-limited'],
    ]);
  });

  it('lists dependency-waiting issues with the default limit when listLimit is passed', async () => {
    const limits: Record<string, string> = {};
    const gh: GhRunner = async (args) => {
      if (args[1] === 'list') limits[`${args[0]}:${args[args.indexOf('--label') + 1]}`] = args[args.indexOf('--limit') + 1]!;
      return '[]';
    };
    await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, listLimit: '1000', log: () => {} });
    const entries = Object.entries(limits);
    const parked = entries.filter(([k]) => k.includes('rate-limited'));
    const waiting = entries.filter(([k]) => k.startsWith('issue:') && k.includes('waiting'));
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every(([, v]) => v === '100')).toBe(true);
    expect(entries.some(([k]) => k.startsWith('pr:') && k.includes('waiting'))).toBe(false);
    expect(parked.length).toBeGreaterThan(0);
    expect(parked.every(([, v]) => v === '1000')).toBe(true);
  });

  it('--dry-run reports and edits nothing', async () => {
    const { gh, edits } = fakeGh([{ kind: 'issue', number: 1, comments: [owner(rateLimitedMarker(PAST, 'ready for agent'))] }]);
    const report = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, dryRun: true, log: () => {} });
    expect(report.resumed).toEqual(['o/r#1']);
    expect(edits).toEqual([]);
  });

  it('ignores a marker from an untrusted author and one naming an unknown label', async () => {
    const { gh, edits } = fakeGh([
      { kind: 'issue', number: 1, comments: [{ body: rateLimitedMarker(PAST, 'ready for agent'), login: 'stranger', association: 'NONE' }] },
      { kind: 'issue', number: 2, comments: [owner(rateLimitedMarker(PAST, 'deploy'))] },
    ]);
    const report = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, log: () => {} });
    expect(report.skipped).toEqual(['o/r#1', 'o/r#2']);
    expect(edits).toEqual([]);
  });

  it('--trigger-labels lets a repo with its own label names resume', async () => {
    const { gh } = fakeGh([{ kind: 'pr', number: 3, comments: [owner(rateLimitedMarker(PAST, 'factory: review'))] }]);
    const report = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, triggerLabels: ['factory: review'], log: () => {} });
    expect(report.resumed).toEqual(['o/r#3']);
  });

  it('skips an item whose hold a claim already released (stale label-filtered list)', async () => {
    const { gh, edits } = fakeGh([{ kind: 'issue', number: 4, held: false, comments: [owner(rateLimitedMarker(PAST, 'ready for agent'))] }]);
    const report = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, log: () => {} });
    expect(report.skipped).toEqual(['o/r#4']);
    expect(edits).toEqual([]);
  });

  it('creates no label when the repo labels cannot be listed: the trigger is re-applied as the marker names it', async () => {
    const { gh: base, edits } = fakeGh([{ kind: 'issue', number: 6, comments: [owner(rateLimitedMarker(PAST, 'ready for taskcell review'))] }]);
    const others: string[][] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] !== 'label') return base(args);
      others.push(args);
      if (args[1] === 'list') throw new Error('gh: 403');
      return '';
    };
    const report = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, log: () => {} });
    expect(report.resumed).toEqual(['o/r#6']);
    expect(others.filter((c) => c[1] === 'create')).toEqual([]);
    expect(edits.at(-2)).toEqual(['issue', 'edit', '6', '--repo', 'o/r', '--add-label', 'ready for taskcell review']);
  });

  it('releases the hold under the spelling the item carries, and sends no empty edit when it is already gone', async () => {
    // The hold is re-read just before the release: `after` is what that second view returns.
    const run = async (after: string[]): Promise<{ report: Awaited<ReturnType<typeof resumeRateLimited>>; edits: string[][] }> => {
      const { gh: base, edits } = fakeGh([{ kind: 'issue', number: 5, comments: [owner(rateLimitedMarker(PAST, 'ready for agent'))] }]);
      let views = 0;
      const gh: GhRunner = async (args) => (args[1] === 'view' && ++views > 1 ? JSON.stringify({ labels: after.map((name) => ({ name })) }) : base(args));
      return { report: await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, log: () => {} }), edits };
    };
    const retriggers = [['issue', 'edit', '5', '--repo', 'o/r', '--remove-label', 'ready for agent'], ['issue', 'edit', '5', '--repo', 'o/r', '--add-label', 'ready for agent']];

    expect((await run(['vanguard:rate-limited'])).edits).toEqual([...retriggers, ['issue', 'edit', '5', '--repo', 'o/r', '--remove-label', 'vanguard:rate-limited']]);
    for (const after of [['ready for agent'], []]) {
      const { report, edits } = await run(after);
      expect(report.resumed).toEqual(['o/r#5']);
      expect(report.failed).toEqual([]);
      expect(edits).toEqual(retriggers);
    }
  });

  /** A stateful PR: labels change with each edit, lists only return it for a label it carries, and label events are recorded. */
  function statefulPr(labels: string[], marker: string): { gh: GhRunner; labels: string[]; events: string[]; fail: { edit?: (args: string[]) => boolean } } {
    const state = { labels: [...labels], events: [] as string[], fail: {} as { edit?: (args: string[]) => boolean } };
    const gh: GhRunner = async (args) => {
      if (args[1] === 'list') return JSON.stringify(args[0] === 'pr' && state.labels.includes(args[args.indexOf('--label') + 1]!) ? [{ number: 3 }] : []);
      if (args[1] === 'view') return JSON.stringify({ comments: [{ body: marker, author: { login: 'spietrza' }, authorAssociation: 'OWNER', createdAt: '2026-11-09T00:00:00Z' }], reviews: [], labels: state.labels.map((name) => ({ name })) });
      if (args[0] === 'api' && args[1] === 'user') return 'factory-bot';
      if (args[0] === 'api') return state.events.join('\n');
      if (args[1] === 'edit') {
        if (state.fail.edit?.(args) === true) throw new Error('HTTP 502');
        args.forEach((v, i) => {
          if (v === '--remove-label') { state.labels = state.labels.filter((l) => l !== args[i + 1]); state.events.push(`unlabeled\t${args[i + 1]}\t${NOW.toISOString()}\tfactory-bot`); }
          if (v === '--add-label') { state.labels.push(args[i + 1]!); state.events.push(`labeled\t${args[i + 1]}\t${NOW.toISOString()}\tfactory-bot`); }
        });
        return '';
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    };
    return { gh, get labels() { return state.labels; }, events: state.events, fail: state.fail };
  }
  const markerPast = rateLimitedMarker(PAST, 'needs revision');

  it('a failed trigger write keeps the hold, so the next tick finds the item again and recovers it', async () => {
    const pr = statefulPr(['taskcell:rate-limited'], markerPast);
    pr.fail.edit = (args) => args.includes('--add-label');
    const first = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh: pr.gh, log: () => {} });
    expect(first.failed).toEqual(['o/r#3']);
    expect(pr.labels).toEqual(['taskcell:rate-limited']);
    delete pr.fail.edit;
    const second = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh: pr.gh, log: () => {} });
    expect(second.resumed).toEqual(['o/r#3']);
    expect(pr.labels).toEqual(['needs revision']);
  });

  it('a failed hold removal after the trigger fired does not fire the trigger again on the next tick', async () => {
    const pr = statefulPr(['needs revision', 'taskcell:rate-limited'], markerPast);
    pr.fail.edit = (args) => args.includes('--remove-label') && args.includes('taskcell:rate-limited');
    await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh: pr.gh, log: () => {} });
    expect(pr.labels).toEqual(['taskcell:rate-limited', 'needs revision']);
    const fires: string[][] = [];
    const gh: GhRunner = async (args) => { if (args[1] === 'edit' && args.includes('needs revision')) fires.push(args); return pr.gh(args); };
    delete pr.fail.edit;
    const second = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, log: () => {} });
    expect(second.resumed).toEqual(['o/r#3']);
    expect(fires).toEqual([]);
    expect(pr.labels).toEqual(['needs revision']);
  });

  it('a trigger event by another actor after the reset (a GITHUB_TOKEN write starts no workflow) does not stand in for the re-trigger', async () => {
    const pr = statefulPr(['needs revision', 'taskcell:rate-limited'], markerPast);
    pr.events.push(`labeled\tneeds revision\t${NOW.toISOString()}\tgithub-actions[bot]`);
    const fires: string[][] = [];
    const gh: GhRunner = async (args) => { if (args[1] === 'edit' && args.includes('needs revision')) fires.push(args); return pr.gh(args); };
    const report = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh, log: () => {} });
    expect(report.resumed).toEqual(['o/r#3']);
    expect(fires.map((a) => a.slice(-2))).toEqual([['--remove-label', 'needs revision'], ['--add-label', 'needs revision']]);
    expect(pr.labels).toEqual(['needs revision']);
  });

  it('an own trigger event since the reset that was removed again does not suppress the re-trigger', async () => {
    const pr = statefulPr(['taskcell:rate-limited'], markerPast);
    pr.events.push(`labeled\tneeds revision\t${NOW.toISOString()}\tfactory-bot`, `unlabeled\tneeds revision\t${NOW.toISOString()}\tfactory-bot`);
    const report = await resumeRateLimited({ repoSlug: 'o/r', now: NOW, gh: pr.gh, log: () => {} });
    expect(report.resumed).toEqual(['o/r#3']);
    expect(pr.labels).toEqual(['needs revision']);
  });
});
