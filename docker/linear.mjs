#!/usr/bin/env node
// Minimal fetch-based stand-in for the `linear` CLI (replaces @schpet/linear-cli, whose npm-shrinkwrap
// pins vulnerable axios & co.). No dependencies. Covers what Taskcell and the sandbox skills need:
//   linear --version
//   linear auth token
//   linear issue view <ID> [--json] [--no-comments]
//   linear issue update <ID> --state <name>
//   linear issue comment add <ID> --body <text>
// Auth: LINEAR_API_KEY (sent bare, as Linear personal API keys require).
const VERSION = '0.0.0-taskcell';
const API = process.env.LINEAR_API_URL ?? 'https://api.linear.app/graphql';

const fail = (msg) => {
  process.stderr.write(`linear: ${msg}\n`);
  process.exit(1);
};

const token = () => {
  const key = (process.env.LINEAR_API_KEY ?? '').trim();
  if (key === '') fail('LINEAR_API_KEY is not set');
  return key;
};

const gql = async (query, variables) => {
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: token() },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.errors?.length) fail(`Linear API error: ${json.errors?.map((e) => e.message).join('; ') ?? res.status}`);
  return json.data;
};

const findIssue = async (id, fields) => {
  const { issue } = await gql(`query($id: String!) { issue(id: $id) { ${fields} } }`, { id });
  if (!issue) fail(`issue ${id} not found`);
  return issue;
};

const flag = (args, name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

const [cmd, sub, ...rest] = process.argv.slice(2);

if (cmd === '--version' || cmd === '-V') {
  console.log(VERSION);
} else if (cmd === 'auth' && sub === 'token') {
  console.log(token());
} else if (cmd === 'issue' && sub === 'view') {
  const id = rest.find((a) => !a.startsWith('--'));
  if (id === undefined) fail('issue view needs an issue id');
  const comments = rest.includes('--no-comments') ? '' : 'comments { nodes { body user { name displayName } externalUser { name displayName } } }';
  const data = await gql(
    `query($id: String!) { issue(id: $id) { id identifier title url description state { name type } children { nodes { id identifier title } } ${comments} } }`,
    { id },
  );
  if (!data.issue) fail(`issue ${id} not found`);
  if (rest.includes('--json')) console.log(JSON.stringify(data.issue));
  else {
    const i = data.issue;
    console.log(`# ${i.identifier}: ${i.title}\n${i.url}\nState: ${i.state?.name ?? ''}\n\n${i.description ?? ''}`);
    for (const c of i.comments?.nodes ?? []) console.log(`\n--- ${c.user?.name ?? c.externalUser?.name ?? 'unknown'}\n${c.body ?? ''}`);
  }
} else if (cmd === 'issue' && sub === 'update') {
  const id = rest.find((a) => !a.startsWith('--'));
  const state = flag(rest, '--state');
  if (id === undefined || state === undefined) fail('usage: issue update <ID> --state <name>');
  const issue = await findIssue(id, 'id team { states { nodes { id name } } }');
  const target = issue.team.states.nodes.find((s) => s.name.toLowerCase() === state.toLowerCase());
  if (!target) fail(`no workflow state named "${state}"`);
  const out = await gql(`mutation($id: String!, $s: String!) { issueUpdate(id: $id, input: { stateId: $s }) { success } }`, { id: issue.id, s: target.id });
  if (!out.issueUpdate?.success) fail('state update was not applied');
} else if (cmd === 'issue' && sub === 'comment' && rest[0] === 'add') {
  const args = rest.slice(1);
  const id = args.find((a) => !a.startsWith('--') && a !== flag(args, '--body'));
  const body = flag(args, '--body');
  if (id === undefined || body === undefined) fail('usage: issue comment add <ID> --body <text>');
  const issue = await findIssue(id, 'id');
  const out = await gql(`mutation($i: CommentCreateInput!) { commentCreate(input: $i) { success } }`, { i: { issueId: issue.id, body } });
  if (!out.commentCreate?.success) fail('comment was not created');
} else {
  fail(`unsupported command: ${process.argv.slice(2).join(' ')}`);
}
