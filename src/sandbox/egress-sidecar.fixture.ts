import { execa } from 'execa';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startEgressEnclave } from './egress-network.js';
import type { EgressEnclave } from './egress-network.js';
import type { DockerRunner } from './sidecar.js';
import type { SandboxWiring } from './sandbox-context.js';

/** The real sidecar proxy script as a local process, and an enclave whose `docker exec` runs locally against it. */
export async function localEgressEnclave(env: Record<string, string> = {}): Promise<{ port: number; enclave: EgressEnclave; wiring: SandboxWiring; stop: () => Promise<void> }> {
  const server = execa('node', [join(dirname(fileURLToPath(import.meta.url)), 'egress-proxy-server.mjs')], { env: { PORT: '0', ...env }, reject: false });
  const port = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no banner')), 10_000);
    let buf = '';
    server.stdout?.on('data', (c: Buffer) => {
      buf += String(c);
      const m = /egress proxy on (\d+);/.exec(buf);
      if (m?.[1] !== undefined) { clearTimeout(t); resolve(Number(m[1])); }
    });
  });
  // `exec <container> <cmd…>` runs <cmd…> here with the container's PORT; every other docker call succeeds.
  const docker: DockerRunner = async (args) => {
    if (args[0] !== 'exec') return { exitCode: 0, stdout: '', stderr: '' };
    const [cmd, ...rest] = args.slice(2);
    const r = await execa(cmd!, rest, { env: { PORT: String(port) }, reject: false });
    return { exitCode: r.exitCode ?? 1, stdout: String(r.stdout), stderr: String(r.stderr) };
  };
  const enclave = await startEgressEnclave({ allowlist: ['ok.example'], docker });
  return {
    port,
    enclave,
    wiring: { proxyUrl: enclave.proxyUrl, network: enclave.network, proxyMode: false, egressRefusals: enclave.refusals, egressAllowRun: enclave.allowRun, egressUsedHosts: enclave.usedRunHosts, egressReleaseRun: enclave.releaseRun },
    stop: async () => { server.kill(); await server.catch(() => {}); },
  };
}

/** The `Proxy-Authorization` value a tool builds from a run's proxy URL (its username and password). */
export function proxyAuthOf(proxyUrl: string): string {
  const u = new URL(proxyUrl);
  return `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`;
}

/**
 * Send one raw proxy request (`CONNECT host:port` or `GET http://…`) with `auth`. `wait`: resolve once the proxy
 * answers (with the first chunk of its answer); otherwise resolve (with '') as soon as the bytes are written, like a
 * command that exits right after sending.
 */
export function rawProxyRequest(port: number, line: string, auth: string | undefined, wait = true): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(`${line} HTTP/1.1\r\nHost: x\r\n${auth !== undefined ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`, () => {
        if (!wait) { s.end(); resolve(''); }
      });
    });
    s.on('data', (c: Buffer) => { s.destroy(); resolve(String(c)); });
    s.on('error', (e) => (wait ? reject(e) : resolve('')));
  });
}

/** An absolute http URL with userinfo, a path, query and fragment, built at runtime (the proxy must keep only host:port). */
export function noisyHttpUrl(host: string): string {
  const u = new URL(`http://${host}/secret/path?token=1#frag`);
  u.username = 'someone';
  u.password = 'pw1';
  return u.href;
}
