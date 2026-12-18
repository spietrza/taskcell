import { execa } from 'execa';
import { readBranchFilesReadOnly, METRICS_BRANCH_DEFAULT, METRICS_FILE } from '../core/metrics-branch.js';
import { DECISIONS_FILE } from '../approver/ledger.js';
import { detectRetro, formatRetro } from '../core/retro.js';
import { githubSlugFromRemote } from './review-patterns.js';
import type { Command } from './args.js';

export type RetroCommand = Extract<Command, { kind: 'retro' }>;

const defaultOriginUrl = async (repoPath: string): Promise<string> => (await execa('git', ['remote', 'get-url', 'origin'], { cwd: repoPath })).stdout.trim();

/** Read metrics.jsonl and decisions.jsonl from one commit of the metrics branch and print the recurring failures. Writes nothing. */
export async function retroCommand(cmd: RetroCommand, now: Date = new Date(), originUrl: (repoPath: string) => Promise<string> = defaultOriginUrl): Promise<void> {
  const [metrics = '', decisions = ''] = await readBranchFilesReadOnly(cmd.repoPath, [METRICS_FILE, DECISIONS_FILE], cmd.branch !== undefined ? { branch: cmd.branch } : {});
  if (metrics === '' && decisions === '') {
    if (cmd.json) console.log('[]');
    else console.log(`No metrics on branch ${cmd.branch ?? METRICS_BRANCH_DEFAULT} — has \`taskcell metrics push\` run yet?`);
    return;
  }
  const origin = await originUrl(cmd.repoPath).catch(() => '');
  // The checkout's own identity decides which rows count: never the branch data.
  const repo = githubSlugFromRemote(origin);
  if (repo === undefined) throw new Error('retro: origin is not a github.com remote.');
  const findings = detectRetro({ metrics, decisions, now, repo, ...(cmd.since !== undefined ? { since: cmd.since } : {}) });
  if (cmd.json) console.log(JSON.stringify(findings, null, 2));
  else console.log(findings.length === 0 ? 'No recurring factory failures found.' : formatRetro(findings));
}
