import { Markdown } from '@/ui';

/** The run's PR summary bullets (secret-redacted by the hub). Safe markdown only (no raw HTML); renders nothing without one. */
export function RunSummaryBlock({ summary }: { summary: string | undefined }) {
  if (summary === undefined || summary.trim() === '') return null;
  return (
    <section aria-label="Summary" className="space-y-1">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Summary</h3>
      <Markdown>{summary}</Markdown>
    </section>
  );
}
