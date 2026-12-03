#!/usr/bin/env tsx
// Tail of `pnpm verify:gate`: runs desktop/mobile verification only when the diff vs the merge base touches them.
import { execa } from 'execa';
import { GATE_CHANGED_FILES_ENV, resolveGateScope } from '../src/core/gate-scope.js';

async function main(): Promise<void> {
  const scope = await resolveGateScope(async (args) => {
    const r = await execa('git', args, { reject: false });
    return { exitCode: r.exitCode ?? 1, stdout: r.stdout };
  }, process.env[GATE_CHANGED_FILES_ENV]);
  for (const [name, on] of [['verify:desktop', scope.desktop], ['verify:mobile', scope.mobile]] as const) {
    if (!on) { console.log(`verify:gate: skipping ${name} (not touched)`); continue; }
    await execa('pnpm', [name], { stdio: 'inherit' });
  }
}

main().catch((e: unknown) => { console.error(e); process.exit(1); });
