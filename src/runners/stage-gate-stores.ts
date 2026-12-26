// Where a gate waits: an issue comment with a machine-readable marker on GitHub, a state file for a hub-board task.
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { assertStatePath, ensureStateDir, stateDir } from '../core/state-path.js';
import { failureReason } from '../core/errors.js';
import { DEFAULT_GITHUB_NEEDS_INFO_LABEL } from '../core/labels.js';
import { classifyAuthor } from '../tasks/comment-trust.js';
import { GitHubTaskFetcher, commentGithubIssue, defaultGhRunner, editGithubLabels, type GhRunner } from '../tasks/github.js';
import { DamagedGateError, GATE_HEADER, GATE_MARKER, GATE_STATE_RE, gateQuestion, gatedOutput, isGateComment, taskHash, type GateRecord, type GateStore } from './stage-gate.js';

const CLOSED = `${GATE_MARKER}-closed -->`;
/** GitHub refuses a comment body longer than 65536 characters. */
const MAX_COMMENT_LENGTH = 65_000;
const MAX_SHOWN_OUTPUT = 10_000;
/**
 * Comments Taskcell posts with a person's token (a local run) are not that person's answer. The notices' own openings,
 * not just the name: "Taskcell should use the v2 API" is an answer.
 */
const OWN_NOTICE_RE = /^(?:<!--|Triage note:|[^\p{L}\p{N}]{0,8}Taskcell (?:blocked publish|cannot start this issue|could not (?:check|start)|ended the run|held this issue|opened a PR for review|paused at the usage cap|Research\b|run (?:failed|produced no changes)|ignored a flow label|spec failed|stopped before implementing|tech spec:|will not (?:retry automatically|start this issue)))|<!-- (?:taskcell|vanguard)[:-]/u;

/** Agent text shown in a comment: fenced (no mentions fire), and unable to close the fence or open a marker. */
const fenced = (text: string): string => `~~~~text\n${text.replace(/~{4,}/g, '~~~').replaceAll('<!--', '<! --')}\n~~~~`;

export function renderGateComment(record: GateRecord, resumeBy = 'apply `ready for agent`'): string {
  const marker = `${GATE_MARKER} ${gzipSync(JSON.stringify(record)).toString('base64')} -->`;
  const body = [
    `${GATE_HEADER} (flow \`${record.flow}\`, stage \`${record.stage}\`)`,
    fenced(gateQuestion(record).slice(0, 4000)),
    `<details><summary>Output of the stage</summary>\n\n${fenced(gatedOutput(record).slice(-MAX_SHOWN_OUTPUT))}\n\n</details>`,
    `To answer, comment here and ${resumeBy} (or reply in the hub). Only answers from people with write access count.`,
    marker,
  ].join('\n\n');
  if (body.length > MAX_COMMENT_LENGTH) throw new Error(`the changes made before the "${record.stage}" gate are too large to store in an issue comment (${body.length} characters); gate an earlier stage`);
  return body;
}

const isGateRecord = (record: Partial<GateRecord> | null | undefined): record is GateRecord =>
  Array.isArray(record?.outcomes) && Array.isArray(record.answers) && typeof record.diff === 'string';

export function parseGateComment(body: string): GateRecord | undefined {
  const encoded = GATE_STATE_RE.exec(body)?.[1];
  if (encoded === undefined) return undefined;
  try {
    const record = JSON.parse(gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: 20_000_000 }).toString('utf8')) as GateRecord;
    return isGateRecord(record) ? record : undefined;
  } catch {
    return undefined;
  }
}

export function githubGateStore(repoSlug: string, allowedAuthors: readonly string[] | undefined, gh: GhRunner = defaultGhRunner, resumeBy?: string, needsInfoLabel: string = DEFAULT_GITHUB_NEEDS_INFO_LABEL): GateStore {
  const comment = (issueRef: string, body: string): Promise<void> => commentGithubIssue(repoSlug, issueRef, body, gh);
  const label = (issueRef: string, waiting: boolean): Promise<void> =>
    editGithubLabels(repoSlug, issueRef, waiting
      ? { add: [needsInfoLabel], ensure: [needsInfoLabel] }
      : { remove: [needsInfoLabel] }, gh).then(() => undefined);
  return {
    async read(issueRef) {
      const { comments } = await new GitHubTaskFetcher(repoSlug, gh).fetch(issueRef);
      // A token without a user (CI) fails this; there the factory comments as a bot.
      const self = (await gh(['api', 'user', '--jq', '.login']).catch(() => '')).trim();
      // Only the factory's own marker counts: anyone can type one into a comment.
      const ours = (c: (typeof comments)[number]): boolean => isGateComment(c.body) && ((self !== '' && c.author === self) || classifyAuthor(c.author, c.authorAssociation) === 'bot');
      const at = comments.map(ours).lastIndexOf(true);
      const record = at === -1 ? undefined : parseGateComment(comments[at]!.body);
      if (record === undefined) return undefined;
      const replies = comments.slice(at + 1)
        .filter((c) => ['association', 'allowed'].includes(classifyAuthor(c.author, c.authorAssociation, { allowedAuthors })) && !OWN_NOTICE_RE.test(c.body))
        .map((c) => c.body);
      return { record, replies };
    },
    async pause(issueRef, record) {
      await comment(issueRef, renderGateComment(record, resumeBy));
      // The question is already posted: a failed label edit must not fail the paused run.
      await label(issueRef, true).catch((error: unknown) => console.warn(`taskcell: ${issueRef} could not add the "${needsInfoLabel}" label: ${failureReason(error)}`));
    },
    // Removing a label the issue does not carry can fail; the state is only a marker for people.
    mark: (issueRef, waiting) => label(issueRef, waiting).catch(() => undefined),
    async restart(issueRef, why) {
      await comment(issueRef, `${CLOSED}\nTaskcell: ${why}, so this run starts from the first stage.`);
      await label(issueRef, false).catch(() => undefined);
    },
    close: (issueRef) => comment(issueRef, `${CLOSED}\nTaskcell: the flow gate is closed.`),
  };
}

interface HubGate {
  record: GateRecord;
  replies: string[];
  /** When the latest reply was stored. */
  answeredAt?: string;
}

const hubGateFile = (repoPath: string, id: string): string => join(stateDir(repoPath), 'gates', `${id.replace(/[^a-zA-Z0-9-]/g, '-')}.json`);

/** Damaged gate files already warned about: the board reads each one on every poll. Cleared when the file is written or read cleanly. */
const warnedDamaged = new Set<string>();

/** The card's gate, or undefined when there is none. Warns once per damaged file and throws {@link DamagedGateError}. */
async function readHubGate(repoPath: string, id: string): Promise<HubGate | undefined> {
  const file = hubGateFile(repoPath, id);
  await assertStatePath(repoPath, file);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    const gate = JSON.parse(text) as Partial<HubGate> | null;
    if (isGateRecord(gate?.record) && typeof gate.record.hash === 'string'
      && Array.isArray(gate.replies) && gate.replies.every((r) => typeof r === 'string')) {
      warnedDamaged.delete(file);
      return gate as HubGate;
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  const damaged = new DamagedGateError(file);
  if (!warnedDamaged.has(file)) {
    warnedDamaged.add(file);
    console.warn(`taskcell: ${id} ${damaged.message}`);
  }
  throw damaged;
}

async function writeHubGate(repoPath: string, id: string, gate: HubGate): Promise<void> {
  await ensureStateDir(repoPath, join(stateDir(repoPath), 'gates'));
  const file = hubGateFile(repoPath, id);
  await assertStatePath(repoPath, file);
  // Renamed over the file: a failed write leaves the previous gate intact.
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(gate), { encoding: 'utf8', flag: 'wx' });
    await rename(tmp, file);
    warnedDamaged.delete(file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Store a hub reply beside the card's gate. The reply is also in the card's body (`after`), where an ungated flow reads
 * it, so the record follows that one edit; a card edited since the gate stays stale. The hub checks who may reply.
 * Returns the undo for a card edit that then fails; undefined when nothing was stored.
 */
export async function answerHubGate(repoPath: string, id: string, reply: string, card: { title: string; before: string; after: string }): Promise<(() => Promise<void>) | undefined> {
  // A damaged gate takes no reply, but the card can still be answered; the next run reports the damage.
  const gate = await readHubGate(repoPath, id).catch((error: unknown) => {
    if (error instanceof DamagedGateError) return undefined;
    throw error;
  });
  if (gate === undefined || gate.record.hash !== taskHash({ title: card.title, description: card.before })) return undefined;
  const record = { ...gate.record, hash: taskHash({ title: card.title, description: card.after }) };
  await writeHubGate(repoPath, id, { record, replies: [...gate.replies, reply], answeredAt: new Date().toISOString() });
  return () => writeHubGate(repoPath, id, gate);
}

/**
 * Whether the question of the run started at `askedAt` already has its reply: a resumed run can end without a record
 * (red base, cancel while queued, hub restart), which leaves the paused run the newest. A later run asks anew.
 */
export async function hubQuestionAnswered(repoPath: string, id: string, askedAt: string): Promise<boolean> {
  const gate = await readHubGate(repoPath, id).catch(() => undefined);
  if (gate === undefined || gate.replies.length === 0) return false;
  return gate.answeredAt === undefined || askedAt <= gate.answeredAt;
}

export function hubGateStore(repoPath: string, id: string): GateStore {
  const forget = (): Promise<void> => rm(hubGateFile(repoPath, id), { force: true });
  return {
    asksOnRecord: true,
    read: () => readHubGate(repoPath, id),
    pause: (_ref, record) => writeHubGate(repoPath, id, { record, replies: [] }),
    mark: async () => undefined,
    restart: async (_ref, why) => {
      console.log(`taskcell: ${id} ${why}; starting from the first stage`);
      await forget();
    },
    close: forget,
  };
}
