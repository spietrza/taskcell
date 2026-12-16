import { readBranchFile, readBranchMetrics, METRICS_BRANCH_DEFAULT } from '../core/metrics-branch.js';
import { DECISIONS_FILE } from '../approver/ledger.js';
import { detectRetro, formatRetro } from '../core/retro.js';
import type { Command } from './args.js';

export type RetroCommand = Extract<Command, { kind: 'retro' }>;

/** Read metrics.jsonl and decisions.jsonl from the metrics branch and print the recurring failures. Writes nothing. */
export async function retroCommand(cmd: RetroCommand, now: Date = new Date()): Promise<void> {
  const opts = cmd.branch !== undefined ? { branch: cmd.branch } : {};
  const [metrics, decisions] = await Promise.all([readBranchMetrics(cmd.repoPath, opts), readBranchFile(cmd.repoPath, { ...opts, file: DECISIONS_FILE })]);
  if (metrics === '' && decisions === '') {
    console.log(`No metrics on branch ${cmd.branch ?? METRICS_BRANCH_DEFAULT} — has \`taskcell metrics push\` run yet?`);
    return;
  }
  const findings = detectRetro({ metrics, decisions, now, ...(cmd.since !== undefined ? { since: cmd.since } : {}) });
  if (cmd.json) console.log(JSON.stringify(findings, null, 2));
  else console.log(findings.length === 0 ? 'No recurring factory failures found.' : formatRetro(findings));
}
