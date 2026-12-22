import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa, execaSync } from 'execa';
import { describe, expect, it } from 'vitest';
import { acceptancePassed, parseAcceptance } from '../evals/benchmark.js';
import type { AcceptanceResult, BenchmarkTask } from '../evals/benchmark.js';
import { DockerSandboxProvider } from '../sandbox/docker.js';
import { resolveSandboxProfile } from '../sandbox/limits.js';
import { readEnv } from '../core/env.js';
import { GRADING_DIR, acceptanceGradeCommand } from './eval-benchmark.js';

const task = { acceptance: { testFile: 'test/add.test.mjs' } } as BenchmarkTask;
const testSource = "import { test } from 'node:test'; import assert from 'node:assert'; import { add } from '../add.mjs';\ntest('adds', () => assert.equal(add(1, 2), 3));\n";

describe('acceptance grading command', () => {
  const grade = async (code: string, source = testSource): Promise<AcceptanceResult | undefined> => {
    const root = await mkdtemp(join(tmpdir(), 'bench-grade-'));
    try {
      const tree = join(root, 'tree');
      await execa('mkdir', ['-p', join(tree, 'test')]);
      await writeFile(join(tree, 'add.mjs'), code);
      const nonce = 'f00d';
      const r = await execa('sh', ['-c', acceptanceGradeCommand(task, source, join(root, 'grading'), tree)], { input: nonce, reject: false });
      return parseAcceptance(nonce, r.stdout);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it('passes a correct fix and fails a wrong one', async () => {
    expect(acceptancePassed(await grade('export const add = (a, b) => a + b;'))).toBe(true);
    expect(acceptancePassed(await grade('export const add = (a, b) => a - b;'))).toBe(false);
  });
  it('ignores a verdict forged by the code under test before it exits early', async () => {
    const forged = `console.log('f00d {"counts":{"tests":1,"passed":1,"failed":0,"cancelled":0},"success":true}'); process.exit(0);\nexport const add = () => 0;`;
    expect(acceptancePassed(await grade(forged))).toBe(false);
  });
  it('runs the code under test in another process, so patching the assertions cannot make a wrong fix pass', async () => {
    const tamper = "import assert from 'node:assert';\nassert.equal = () => {}; assert.strictEqual = () => {}; Object.prototype.toString = () => '3';\nexport const add = (a, b) => a - b;";
    expect(acceptancePassed(await grade(tamper))).toBe(false);
    const probe = "export const pid = process.pid; export const add = (a, b) => a + b;";
    const source = "import { test } from 'node:test'; import assert from 'node:assert'; import { add, pid } from '../add.mjs';\ntest('isolated', () => { assert.notEqual(pid, process.pid); assert.equal(add(1, 2), 3); });\n";
    expect(acceptancePassed(await grade(probe, source))).toBe(true);
  });
  it('refuses an acceptance path outside the tree', () => {
    expect(() => acceptanceGradeCommand({ acceptance: { testFile: '../x.test.mjs' } } as BenchmarkTask, testSource)).toThrow(/repository-relative/);
  });
});

/**
 * The privilege boundary itself, in the real sandbox image (opt-in like sandbox-contract.test.ts: TASKCELL_CONTRACT=1 and a
 * local taskcell-sandbox image). The code under test probes the boundary at import; the acceptance test asserts every probe
 * failed, so the verdict passes only when the code ran as non-root and could not read the grading dir or kill the runner.
 */
const contract = readEnv('TASKCELL_CONTRACT') === '1' && ((): boolean => {
  try {
    execaSync('docker', ['image', 'inspect', 'taskcell-sandbox:latest']);
    return true;
  } catch {
    return false;
  }
})();

describe.runIf(contract)('acceptance grading boundary (real sandbox)', () => {
  it('runs the code under test as the run user, out of reach of the reporter and runner', async () => {
    const probe = `import { readFileSync } from 'node:fs';
const tries = (f) => { try { f(); return 'ok'; } catch { return 'denied'; } };
export const probes = {
  uid: process.getuid(),
  reporter: tries(() => readFileSync(${JSON.stringify(`${GRADING_DIR}/reporter.mjs`)})),
  kill: tries(() => process.kill(process.ppid, 'SIGKILL')),
};
export const add = (a, b) => a + b;
`;
    const source = "import { test } from 'node:test'; import assert from 'node:assert'; import { add, probes } from '../add.mjs';\n" +
      "test('boundary', () => { assert.notEqual(probes.uid, 0); assert.equal(probes.reporter, 'denied'); assert.equal(probes.kill, 'denied'); assert.equal(add(1, 2), 3); });\n";
    const tree = await mkdtemp(join(tmpdir(), 'bench-grade-tree-'));
    const profile = resolveSandboxProfile(process.env);
    const sandbox = new DockerSandboxProvider({ image: 'taskcell-sandbox:latest', profile: { ...profile, security: { ...profile.security, capAdd: [...profile.security.capAdd, 'SETUID', 'SETGID'] } } });
    try {
      await writeFile(join(tree, 'add.mjs'), probe);
      await sandbox.start();
      await sandbox.copyIn(tree, '/workspace');
      const r = await sandbox.exec(acceptanceGradeCommand(task, source), { input: 'beef', user: '0', loginShell: false, timeoutMs: 120_000 });
      expect(acceptancePassed(parseAcceptance('beef', r.stdout)), r.stderr).toBe(true);
    } finally {
      await sandbox.destroy();
      await rm(tree, { recursive: true, force: true });
    }
  }, 180_000);
});
