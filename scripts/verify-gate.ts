#!/usr/bin/env tsx
// `pnpm verify:gate`: install, typecheck, lint, test, then desktop/mobile verification only when the diff vs the merge base touches them.
// Each step's wall time is printed in one `taskcell-verify-steps` line (also when a step fails, which stops the rest).
import { execa } from 'execa';
import { GATE_CHANGED_FILES_ENV, resolveGateScope } from '../src/core/gate-scope.js';
import { formatVerifyStepsLine, type VerifyStepMs } from '../src/core/verify-steps.js';

async function main(): Promise<void> {
  const steps: VerifyStepMs = {};
  const timed = async (name: string, run: () => Promise<void>): Promise<void> => {
    const start = Date.now();
    try {
      await run();
    } finally {
      steps[name] = Date.now() - start;
    }
  };
  const pnpm = (args: string[]): (() => Promise<void>) => async () => { await execa('pnpm', args, { stdio: 'inherit' }); };
  try {
    await timed('install', pnpm(['install', '--frozen-lockfile', '--config.confirm-modules-purge=false']));
    await timed('typecheck', pnpm(['typecheck']));
    await timed('lint', pnpm(['lint']));
    await timed('test', pnpm(['test']));
    await timed('gate', async () => {
      const scope = await resolveGateScope(async (args) => {
        const r = await execa('git', args, { reject: false });
        return { exitCode: r.exitCode ?? 1, stdout: r.stdout };
      }, process.env[GATE_CHANGED_FILES_ENV]);
      for (const [name, on] of [['verify:desktop', scope.desktop], ['verify:mobile', scope.mobile]] as const) {
        if (!on) { console.log(`verify:gate: skipping ${name} (not touched)`); continue; }
        await execa('pnpm', [name], { stdio: 'inherit' });
      }
    });
  } finally {
    console.log(formatVerifyStepsLine(steps));
  }
}

main().catch((e: unknown) => { console.error(e); process.exit(1); });
