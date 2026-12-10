import { generateKeyPairSync } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { CI_WATCH_PERMISSIONS, hubGhRunner } from './hub-gh.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const APP_ENV = { TASKCELL_APP_CLIENT_ID: 'Iv1.test', TASKCELL_APP_PRIVATE_KEY: privateKey };

/** A GitHub API that grants only what the documented App has: Contents and Pull requests, no Issues. */
function documentedApp(): { asked: Record<string, string>[] } {
  const asked: Record<string, string>[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: string }) => {
    const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
    if (url.endsWith('/installation') && init.method === 'GET') return json(200, { id: 1 });
    if (url.endsWith('/access_tokens')) {
      const permissions = (JSON.parse(init.body ?? '{}') as { permissions: Record<string, string> }).permissions;
      asked.push(permissions);
      return 'issues' in permissions ? json(422, { message: 'The permissions requested are not granted to this installation.' }) : json(201, { token: 'ghs_minted' });
    }
    return new Response(null, { status: 204 }); // the revoke
  });
  return { asked };
}
afterEach(() => vi.unstubAllGlobals());

test('PR calls mint with the documented App permissions only (no Issues)', async () => {
  const { asked } = documentedApp();
  const seen: Array<Record<string, string> | undefined> = [];
  const gh = hubGhRunner('acme/widgets', { ...APP_ENV }, async (_a, env) => { seen.push(env); return 'ok'; });
  await expect(gh(['pr', 'list'])).resolves.toBe('ok');
  expect(asked).toEqual([{ contents: 'write', pull_requests: 'write' }]);
  expect(seen[0]?.GH_TOKEN).toBe('ghs_minted');
});

test('issue calls: the App with Issues, else TASKCELL_PUSH_TOKEN, else the ambient login; an App without Issues is asked once per runner', async () => {
  const { asked } = documentedApp();
  const seen: Array<string | undefined> = [];
  const base = async (_a: string[], env?: Record<string, string>): Promise<string> => { seen.push(env?.GH_TOKEN); return 'ok'; };
  const appAndPat = hubGhRunner('acme/widgets', { ...APP_ENV, TASKCELL_PUSH_TOKEN: 'ghp_pat' }, base, { issues: true });
  await appAndPat(['issue', 'list']);
  await appAndPat(['issue', 'edit']);
  expect(asked.every((p) => p.issues === 'write')).toBe(true);
  expect(asked.length).toBeLessThanOrEqual(2); // the first call's mint and its one retry; the second call does not mint
  const appOnly = hubGhRunner('acme/widgets', { ...APP_ENV }, base, { issues: true });
  await appOnly(['issue', 'list']);
  const patOnly = hubGhRunner('acme/widgets', { TASKCELL_PUSH_TOKEN: 'ghp_pat' }, base, { issues: true });
  await patOnly(['issue', 'list']);
  expect(seen).toEqual(['ghp_pat', 'ghp_pat', undefined, 'ghp_pat']);
});

test('the CI watch runner mints with Checks and Commit statuses read beside Pull requests write', async () => {
  const { asked } = documentedApp();
  const gh = hubGhRunner('acme/widgets', { ...APP_ENV }, async () => 'ok', { permissions: CI_WATCH_PERMISSIONS });
  await gh(['pr', 'checks', '1']);
  expect(asked).toEqual([{ pull_requests: 'write', checks: 'read', statuses: 'read' }]);
});
