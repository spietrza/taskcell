import { describe, expect, it, vi } from 'vitest';
import { cp, mkdtemp, rm, writeFile, readFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { parseFlowHcl } from '../flows/parse.js';
import { emitFlowDoc } from '../flows/emit-doc.js';
import { coerceFlowDoc } from '../flows/repo.js';
import { lowerFlow } from '../flows/lower.js';
import { gateFired } from '../pipeline/gate-question.js';
import { runBudgetedStages, type PipelineStage } from '../pipeline/pipeline.js';
import { captureDiff, restoreChanges, discardChanges, gateQuestion, gateRecord, openGate, planResume, restoreDiff, withGatePrompts, type GateRecord, type GateStore } from './stage-gate.js';
import { answerHubGate, githubGateStore, hubGateStore, parseGateComment, renderGateComment } from './stage-gate-stores.js';
import type { Task } from '../tasks/fetcher.js';

const ran = vi.hoisted(() => ({ names: [] as string[], replies: new Map<string, string>() }));
const disk = vi.hoisted(() => ({ full: false }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    // A full disk: part of the data lands, then the write fails.
    writeFile: async (...[file, data, options]: Parameters<typeof actual.writeFile>) => {
      if (!disk.full) return actual.writeFile(file, data, options);
      await actual.writeFile(file, String(data).slice(0, 5), options);
      throw new Error('ENOSPC');
    },
  };
});
vi.mock('../pipeline/stage-attempt.js', async (original) => ({
  ...await original<typeof import('../pipeline/stage-attempt.js')>(),
  stageInput: (stage: { name: string }) => ({ stage: stage.name }),
  attemptStage: async (_ctx: unknown, stage: { name: string }, { agent }: { agent: unknown }) => {
    ran.names.push(stage.name);
    return { agent, fellBack: false, result: { taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '', worktreePreserved: false, finalText: ran.replies.get(stage.name) ?? `${stage.name} output` } };
  },
}));

const task: Task = { id: 'o/r#1', title: 'T', description: 'D', labels: [], children: [], comments: [] };
const stages = (gate: PipelineStage['gate']): PipelineStage[] => [
  { name: 'planner', promptTemplate: 'plan', ...(gate !== undefined ? { gate } : {}) },
  { name: 'implementer', promptTemplate: 'implement' },
];
const ctx = { taskId: 't', worktreePath: '/wt' };
const run = async (pipeline: PipelineStage[], prior?: ReturnType<typeof planResume>): ReturnType<typeof runBudgetedStages> => {
  ran.names = [];
  return runBudgetedStages({ taskId: 't' } as never, pipeline, { agent: { name: 'claude' } as never, ...(prior !== undefined ? { prior } : {}) });
};
const paused = async (pipeline: PipelineStage[]): Promise<GateRecord> => {
  const result = await run(pipeline);
  return gateRecord({ flow: 'f', stage: 'planner', pipeline, outcomes: result.outcomes, task, diff: '', answers: [], secretValues: [] });
};
const store = (record: GateRecord, replies: string[]): GateStore => ({
  read: async () => ({ record, replies }),
  pause: async () => {}, mark: async () => {}, restart: vi.fn(async () => {}), close: async () => {},
});

describe('gate block', () => {
  const src = 'flow "g" {\n  label = "G"\n  stage {\n    name = "planner"\n    gate {\n      approve = true\n    }\n  }\n  stage {\n    name = "implementer"\n    gate {\n      ask_when = "the goal is unclear"\n    }\n  }\n}\n';

  it('parses, round-trips, lowers and passes the write check', async () => {
    const doc = await parseFlowHcl(src);
    expect(doc.stages.map((s) => s.gate)).toEqual([{ approve: true }, { askWhen: 'the goal is unclear' }]);
    expect(await parseFlowHcl(emitFlowDoc(doc))).toEqual(doc);
    expect(coerceFlowDoc(doc)).toEqual(doc);
    expect((await lowerFlow(doc, { repoPath: '/nowhere' })).map((s) => s.gate)).toEqual(doc.stages.map((s) => s.gate));
  });

  it('refuses a bad gate, and a gate inside a loop', async () => {
    await expect(parseFlowHcl(src.replace('approve = true', 'approve = false'))).rejects.toThrow('either approve');
    await expect(parseFlowHcl(src.replace(/\}\n$/, '  loop {\n    stages = ["implementer"]\n    until = "verify_pass"\n    max = 2\n  }\n}\n'))).rejects.toThrow('part of a loop');
    // An approve gate before the loop is fine; one after it would approve code a later round can change.
    const looped = (gated: string): string => `flow "g" {\n  label = "G"\n${['planner', 'implementer', 'simplifier'].map((n) => `  stage {\n    name = "${n}"\n${n === gated ? '    gate {\n      approve = true\n    }\n' : ''}  }\n`).join('')}  loop {\n    stages = ["implementer"]\n    until = "verify_pass"\n    max = 2\n  }\n}\n`;
    await expect(parseFlowHcl(looped('planner'))).resolves.toBeDefined();
    await expect(parseFlowHcl(looped('simplifier'))).rejects.toThrow('after a loop starts');
    const doc = await parseFlowHcl(src);
    expect(() => coerceFlowDoc({ ...doc, stages: [{ ...doc.stages[0], gate: { approve: true, askWhen: 'x' } }] })).toThrow('gate must be');
  });
});

describe('a gated run', () => {
  it('stops after an approve gate and resumes at the next stage with the recorded output', async () => {
    const pipeline = stages({ approve: true });
    const record = await paused(pipeline);
    expect(ran.names).toEqual(['planner']);

    const gate = await openGate(store(record, ['Approve.']), '1', task);
    if (gate === undefined || typeof gate === 'string') throw new Error('not open');
    const result = await run(pipeline, planResume(pipeline, 'f', gate, ctx));
    expect(ran.names).toEqual(['implementer']);
    expect(result.outcomes[0]!.result.finalText).toBe('planner output');
    const variables: Record<string, string> = {};
    expect(withGatePrompts(pipeline, variables, gate)[1]!.promptTemplate).toContain('{{GATE_ANSWER}}');
    expect(variables.GATE_ANSWER).toContain('Approve.');
  });

  it('re-runs the gated stage on a rejection, and stops there again', async () => {
    const pipeline = stages({ approve: true });
    const gate = await openGate(store(await paused(pipeline), ['ok, but split step 2']), '1', task);
    if (gate === undefined || typeof gate === 'string') throw new Error('not open');
    const result = await run(pipeline, planResume(pipeline, 'f', gate, ctx));
    expect(ran.names).toEqual(['planner']);
    expect(result).toMatchObject({ pausedAt: 'planner' });
    const variables: Record<string, string> = {};
    expect(withGatePrompts(pipeline, variables, gate)[0]!.promptTemplate).toContain('{{GATE_PREVIOUS}}');
  });

  it('does not stop at an ask_when gate that does not fire, and does when it does', async () => {
    const pipeline = stages({ askWhen: 'unclear' });
    await run(pipeline);
    expect(ran.names).toEqual(['planner', 'implementer']);
    ran.replies.set('planner', '<gate_question>Which API?</gate_question>');
    const record = await paused(pipeline);
    ran.replies.clear();
    expect(ran.names).toEqual(['planner']);
    expect(gateQuestion(record)).toBe('Which API?');
    expect(gateFired({ askWhen: 'x' }, '<gate_question> </gate_question>')).toBe(false);
  });

  it('waits without an answer, and starts over when the task changed', async () => {
    const record = await paused(stages({ approve: true }));
    expect(await openGate(store(record, []), '1', task)).toBe('waiting');
    const stale = store(record, ['approve']);
    expect(await openGate(stale, '1', { ...task, description: 'edited' })).toBe('stale');
    expect(stale.restart).toHaveBeenCalledOnce();
  });
});

describe('githubGateStore', () => {
  const read = async (comments: { author: string; authorAssociation: string; body: string }[]): ReturnType<GateStore['read']> =>
    githubGateStore('o/r', undefined, async (args) => {
      if (args[0] === 'api') return 'factory-user';
      return JSON.stringify({ number: 1, title: 'T', body: 'D', labels: [], comments: comments.map((c) => ({ ...c, author: { login: c.author }, createdAt: '' })) });
    }).read('1');

  it('trusts no marker from a deleted account when the own login is unknown, and reads no factory notice as an answer', async () => {
    const record = await paused(stages({ approve: true }));
    const marker = { author: 'github-actions', authorAssociation: 'NONE', body: renderGateComment(record) };
    const noUser = githubGateStore('o/r', undefined, async (args) => {
      if (args[0] === 'api') throw new Error('Resource not accessible by integration');
      return JSON.stringify({ number: 1, title: 'T', body: 'D', labels: [], comments: [{ ...marker, author: null, createdAt: '' }] });
    });
    expect(await noUser.read('1')).toBeUndefined();
    const notices = ['🚧 Taskcell stopped before implementing', '🔒 Taskcell blocked publish', '**Taskcell ended the run without a pull request** (after stage `planner`): dup'].map((body) => ({ author: 'maint', authorAssociation: 'OWNER', body }));
    expect((await read([marker, ...notices]))!.replies).toEqual([]);
  });

  it('reads a reply that only starts with the product name as an answer', async () => {
    const marker = { author: 'github-actions', authorAssociation: 'NONE', body: renderGateComment(await paused(stages({ approve: true }))) };
    const reply = { author: 'maint', authorAssociation: 'OWNER', body: 'Taskcell should use the v2 API' };
    expect((await read([marker, reply]))!.replies).toEqual([reply.body]);
    const notices = ['Taskcell run failed: x', 'Taskcell opened a PR for review: u', 'Taskcell will not start this issue yet: x', '## Taskcell Research (iteration 1)'].map((body) => ({ ...reply, body }));
    expect((await read([marker, ...notices]))!.replies).toEqual([]);
  });

  it('keeps agent text inside the fence, however many tildes it holds', async () => {
    ran.replies.set('planner', 'plan\n~~~~~\n@someone');
    const body = renderGateComment(await paused(stages({ approve: true })));
    ran.replies.clear();
    expect(body).toContain('@someone');
    expect(body.match(/^~{4,}.*$/gm)).toEqual(['~~~~text', '~~~~', '~~~~text', '~~~~']);
  });

  it('a failed label edit does not fail the pause once the question is posted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const posted: string[][] = [];
    const gates = githubGateStore('o/r', undefined, async (args) => {
      if (args[1] !== 'comment') throw new Error('gh: 502');
      posted.push(args);
      return '';
    });
    await gates.pause('1', await paused(stages({ approve: true })));
    expect(posted).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gh: 502'));
    warn.mockRestore();
  });

  it('puts the state marker after the question', async () => {
    const body = renderGateComment(await paused(stages({ approve: true })));
    expect(body.startsWith('**Taskcell is waiting for you**')).toBe(true);
    expect(body.indexOf('Approve the output')).toBeLessThan(body.indexOf('<!-- taskcell:gate'));
  });

  it('counts only answers from people with write access, after the factory’s own marker', async () => {
    const record = await paused(stages({ approve: true }));
    const marker = { author: 'github-actions', authorAssociation: 'NONE', body: renderGateComment(record) };
    expect(parseGateComment(marker.body)).toEqual(record);
    const outsider = { author: 'mallory', authorAssociation: 'NONE', body: 'approve' };
    expect((await read([marker, outsider]))!.replies).toEqual([]);
    expect((await read([marker, outsider, { author: 'maint', authorAssociation: 'MEMBER', body: 'approve' }]))!.replies).toEqual(['approve']);
    expect(await read([{ ...marker, author: 'mallory' }, outsider])).toBeUndefined();
  });
});

describe('an approve gate the run never reaches', () => {
  const late: PipelineStage[] = [
    { name: 'implementer', promptTemplate: 'implement' },
    { name: 'reviewer', promptTemplate: 'review', gate: { approve: true } },
  ];

  it('still stops it, and resumes at the first stage that never ran', async () => {
    ran.names = [];
    const result = await runBudgetedStages({ taskId: 't' } as never, late, { agent: { name: 'claude' } as never, gateBeforeReview: async () => ({ pass: false }) });
    expect(result).toMatchObject({ pausedAt: 'reviewer' });
    const record = gateRecord({ flow: 'f', stage: 'reviewer', pipeline: late, outcomes: result.outcomes, task, diff: '', answers: [], secretValues: [] });
    expect(planResume(late, 'f', { record, answers: [], approved: true }, ctx)!.from).toBe(1);
  });

  it('does not re-run a same-named stage before the resume point', async () => {
    const twice: PipelineStage[] = [{ name: 'reviewer', promptTemplate: 'a' }, { name: 'planner', promptTemplate: 'p', gate: { approve: true } }, { name: 'reviewer', promptTemplate: 'b' }];
    const first = await run(twice);
    const record = gateRecord({ flow: 'f', stage: 'planner', pipeline: twice, outcomes: first.outcomes, task, diff: '', answers: [], secretValues: [] });
    await run(twice, planResume(twice, 'f', { record, answers: [], approved: true }, ctx));
    expect(ran.names).toEqual(['reviewer']);
  });
});

describe('an unreached gate on a branching flow', () => {
  it('continues after the last recorded stage instead of re-running from the jumped-over one', async () => {
    const pipeline: PipelineStage[] = [
      { name: 'planner', promptTemplate: 'p', next: [{ to: 'simplifier', when: 'w' }] },
      { name: 'implementer', promptTemplate: 'i' },
      { name: 'simplifier', promptTemplate: 's' },
      { name: 'reviewer', promptTemplate: 'r', gate: { approve: true } },
    ];
    const outcomes = ['planner', 'simplifier'].map((name) => ({ name, ...(name === 'planner' ? { choice: { to: 'simplifier', reason: 'r' } } : {}), result: { taskId: 't', completed: true, exitReason: 'completed' as const, turns: 1, worktreePath: '', worktreePreserved: false, finalText: name } }));
    const record = gateRecord({ flow: 'f', stage: 'reviewer', pipeline, outcomes, task, diff: '', answers: [], secretValues: [] });
    const prior = planResume(pipeline, 'f', { record, answers: [], approved: true }, ctx)!;
    expect(prior.from).toBe(3);
    await run(pipeline, prior);
    expect(ran.names).toEqual(['reviewer']);
  });
});

describe('recorded changes', () => {
  it('are restored on a fresh tree, binary and new files included, but never into CI config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gate-'));
    try {
      const git = (...args: string[]): Promise<unknown> => execa('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
      await git('init', '-q');
      await writeFile(join(dir, 'a.txt'), 'one\n');
      await git('add', '-A');
      await git('commit', '-qm', 'base');
      await writeFile(join(dir, 'a.txt'), 'two\n');
      await writeFile(join(dir, 'b.bin'), Buffer.from([0, 1, 2, 0]));
      const diff = await captureDiff(dir);
      await discardChanges(dir);
      expect(await restoreDiff(dir, diff)).toBe(true);
      expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('two\n');
      expect([...await readFile(join(dir, 'b.bin'))]).toEqual([0, 1, 2, 0]);

      await discardChanges(dir);
      await mkdir(join(dir, '.github/workflows'), { recursive: true });
      await writeFile(join(dir, '.github/workflows/x.yml'), 'on: push\n');
      const ci = await captureDiff(dir);
      await discardChanges(dir);
      expect(await restoreDiff(dir, ci)).toBe(false);
      await expect(readFile(join(dir, '.github/workflows/x.yml'))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('restoreChanges', () => {
  it('leaves the sandbox with the changes uncommitted on the clean baseline, whatever the encoding or the user\'s diff config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gate-'));
    const host = join(root, 'host');
    const box = join(root, 'box');
    const git = (cwd: string, ...args: string[]) => execa('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
    const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
    try {
      for (const dir of [host, box]) {
        await mkdir(dir);
        await git(dir, 'init', '-q');
        await writeFile(join(dir, 'old.txt'), latin1('caf\xe9\n'));
        await writeFile(join(dir, 'gone.txt'), 'gone\n');
        await git(dir, 'add', '-A');
        await git(dir, 'commit', '-qm', 'base');
      }
      await git(host, 'config', 'diff.noprefix', 'true');
      await git(host, 'config', 'color.ui', 'always');
      await git(host, 'config', 'diff.upper.textconv', 'tr a-z A-Z <');
      await writeFile(join(host, '.git/info/attributes'), '*.txt diff=upper\n');
      await writeFile(join(host, 'old.txt'), latin1('caf\xe9 cr\xe8me\n'));
      await writeFile(join(host, 'new.txt'), latin1('na\xefve\n'));
      await rm(join(host, 'gone.txt'));
      // Through JSON, as the stores keep it.
      const diff = JSON.parse(JSON.stringify(await captureDiff(host))) as string;
      await discardChanges(host);

      const sandbox = {
        copyIn: async (from: string, to: string) => { await cp(from, join(root, to), { recursive: true }); },
        exec: async (command: string) => {
          const r = await execa('bash', ['-c', command.replaceAll('/tmp/taskcell-gate', join(root, 'tmp/taskcell-gate')).replaceAll('/workspace', box)], { reject: false });
          return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode ?? 1 };
        },
      };
      expect(await restoreChanges({ worktreePath: host, sandbox } as never, diff)).toBe(true);
      for (const dir of [host, box]) {
        expect(await readFile(join(dir, 'old.txt'))).toEqual(latin1('caf\xe9 cr\xe8me\n'));
        expect(await readFile(join(dir, 'new.txt'))).toEqual(latin1('na\xefve\n'));
      }
      expect((await git(box, 'diff', '--name-status', 'HEAD')).stdout.split('\n')).toEqual(['D\tgone.txt', 'M\told.txt']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('hubGateStore', () => {
  it('keeps the record and the reply for a card', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gate-'));
    try {
      const hub = hubGateStore(dir, 'hub-1');
      const record = await paused(stages({ approve: true }));
      await hub.pause('hub-1', record);
      await answerHubGate(dir, 'hub-1', 'approve', { title: 'T', before: 'D', after: 'D+answer' });
      expect(await openGate(hub, 'hub-1', { ...task, description: 'D+answer' })).toMatchObject({ approved: true });
      // A card edited since the gate stays stale.
      await answerHubGate(dir, 'hub-1', 'again', { title: 'T', before: 'edited', after: 'edited+answer' });
      expect((await hub.read('hub-1'))!.replies).toEqual(['approve']);
      await hub.close('hub-1');
      expect(await hub.read('hub-1')).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports a malformed gate file instead of starting over, and still lets the card be answered', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gate-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const hub = hubGateStore(dir, 'hub-1');
      await hub.pause('hub-1', await paused(stages({ approve: true })));
      const file = join(dir, '.taskcell', 'gates', 'hub-1.json');
      for (const text of ['{"record":', '{"replies":[]}']) {
        await writeFile(file, text);
        await expect(openGate(hub, 'hub-1', task)).rejects.toThrow(`${file} is damaged`);
        expect(await answerHubGate(dir, 'hub-1', 'approve', { title: 'T', before: 'D', after: 'D+answer' })).toBeUndefined();
        expect(await readFile(file, 'utf8')).toBe(text);
      }
      // Two different damaged contents at one path: still one warning, the poll reads it again and again.
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(file));
    } finally {
      warn.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('warns once about a damaged gate file until it is written or read cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gate-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const hub = hubGateStore(dir, 'hub-1');
      await hub.pause('hub-1', await paused(stages({ approve: true })));
      const file = join(dir, '.taskcell', 'gates', 'hub-1.json');
      const clean = await readFile(file, 'utf8');
      const damage = async (): Promise<void> => {
        await writeFile(file, '{"record":');
        await expect(openGate(hub, 'hub-1', task)).rejects.toThrow('is damaged');
        await expect(openGate(hub, 'hub-1', task)).rejects.toThrow('is damaged');
        await answerHubGate(dir, 'hub-1', 'approve', { title: 'T', before: 'D', after: 'D+answer' });
      };
      await damage();
      expect(warn).toHaveBeenCalledOnce();
      // A clean read (the file restored by hand) clears the warning, so the next damage is reported again.
      await writeFile(file, clean);
      expect(await openGate(hub, 'hub-1', task)).toBe('waiting');
      await damage();
      expect(warn).toHaveBeenCalledTimes(2);
      // A write clears it too.
      await hub.pause('hub-1', await paused(stages({ approve: true })));
      await damage();
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the previous gate file when a write fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gate-'));
    try {
      const hub = hubGateStore(dir, 'hub-1');
      await hub.pause('hub-1', await paused(stages({ approve: true })));
      const undo = await answerHubGate(dir, 'hub-1', 'approve', { title: 'T', before: 'D', after: 'D+answer' });
      const before = await hub.read('hub-1');
      disk.full = true;
      await expect(undo!()).rejects.toThrow('ENOSPC');
      expect(await hub.read('hub-1')).toEqual(before);
      expect(await readdir(join(dir, '.taskcell', 'gates'))).toEqual(['hub-1.json']);
    } finally {
      disk.full = false;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
