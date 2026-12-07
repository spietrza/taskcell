import { useState } from 'react';
import { Button } from '@/ui';
import { callerCapabilities } from '../../ipc';
import { hub } from '../../transport';
import { useAsync } from '../../hooks';
import type { EgressRefusal } from '../../wire';

/** The run's refused hosts (`host:port` and a count) and the project's own egress hosts. An owner can allow a refused
 *  host for this project after confirming, and remove a host no run used lately; nothing is added or removed otherwise. */
export function EgressRefusals({ project, refused }: { project: string; refused: EgressRefusal[] }) {
  const { data, reload } = useAsync(async () => {
    const [hosts, caps] = await Promise.all([hub().call('list_egress_hosts', { repoPath: project }), callerCapabilities().catch(() => null)]);
    return { hosts, owner: caps?.owner === true };
  }, [project, refused.length]);
  const [error, setError] = useState<string | null>(null);
  const listed = data?.hosts?.hosts ?? [];
  const allowed = new Set(listed.map((h) => h.host));
  const unused = listed.filter((h) => h.unused);
  if (refused.length === 0 && unused.length === 0) return null;

  const act = async (cmd: 'allow_egress_host' | 'remove_egress_host', host: string, question: string): Promise<void> => {
    if (!window.confirm(question)) return;
    setError(null);
    try {
      await hub().call(cmd, { repoPath: project, host });
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div role="note" className="space-y-1 text-sm text-warning-text">
      {refused.length > 0 && <div>Blocked hosts (not on the sandbox allowlist):</div>}
      {refused.map((r) => (
        <div key={`${r.host}:${r.port}`} className="flex items-center gap-2">
          <code className="rounded bg-muted px-1 py-0.5">{r.host}:{r.port}</code>
          <span>×{r.count}</span>
          {data?.owner === true && r.port === 443 && !allowed.has(r.host) && (
            <Button variant="outlined" onClick={() => void act('allow_egress_host', r.host, `Allow ${r.host} for this project's sandboxes? Every later run of this project can reach it.`)}>
              Allow for this project
            </Button>
          )}
        </div>
      ))}
      {unused.length > 0 && <div>Allowed for this project but unused for {data?.hosts?.unusedDays} days:</div>}
      {unused.map((h) => (
        <div key={h.host} className="flex items-center gap-2">
          <code className="rounded bg-muted px-1 py-0.5">{h.host}</code>
          <span>unused</span>
          {data?.owner === true && (
            <Button variant="outlined" onClick={() => void act('remove_egress_host', h.host, `Remove ${h.host} from this project's allowed hosts?`)}>
              Remove
            </Button>
          )}
        </div>
      ))}
      {error !== null && <div role="alert">{error}</div>}
    </div>
  );
}
