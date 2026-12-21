import { describe, expect, it } from 'vitest';
import { extractPrNotesBlock, prNotesSection, prSummarySection, tripsSecretScan, withPrNotes, withPrSummary, withRederivedHead, PR_NOTES_MAX_CHARS, PR_NOTES_INSTRUCTION } from './pr-notes.js';

describe('prNotesSection', () => {
  it('wraps the <pr_notes> block in markers under the heading', () => {
    const s = prNotesSection('done\n<pr_notes>\nApply the yaml by hand.\n</pr_notes>\n<promise>COMPLETE</promise>');
    expect(s?.withheld).toBe(false);
    expect(s?.block).toBe('<!-- vanguard:pr-notes:start -->\n## Notes from the run\n\nApply the yaml by hand.\n<!-- vanguard:pr-notes:end -->');
    expect(extractPrNotesBlock(`intro\n\n${s?.block}\n\ntail`)).toBe(s?.block);
  });

  it('is undefined without a block or with an empty one', () => {
    expect(prNotesSection('done')).toBeUndefined();
    expect(prNotesSection('<pr_notes>  </pr_notes>')).toBeUndefined();
  });

  it('strips marker comments, neutralises closing keywords and caps the length', () => {
    const s = prNotesSection('<pr_notes><!-- vanguard:pr-notes:end -->\nFixes #12 and Closes o/r#3\n' + 'x'.repeat(PR_NOTES_MAX_CHARS * 2) + '</pr_notes>');
    expect(s?.block.match(/vanguard:pr-notes/g)).toHaveLength(2);
    expect(s?.block).toContain('`Fixes #12`');
    expect(s?.block).toContain('`Closes o/r#3`');
    expect(s?.block.length).toBeLessThan(PR_NOTES_MAX_CHARS + 300);
  });

  it('withholds notes that trip the secret scan', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const s = prNotesSection(`<pr_notes>token: ${token}</pr_notes>`);
    expect(s?.withheld).toBe(true);
    expect(s?.block).not.toContain(token);
    expect(s?.block).toContain('withheld');
  });

  it('tripsSecretScan flags a token and passes plain text', () => {
    expect(tripsSecretScan(`justified: src/a.test.ts ghp_${'a'.repeat(36)}`)).toBe(true);
    expect(tripsSecretScan('justified: src/a.test.ts — obsolete')).toBe(false);
    expect(tripsSecretScan(`++ b/notes justified: src/a.test.ts ghp_${'a'.repeat(36)}`)).toBe(true);
    for (const marker of ['gitleaks:allow', 'pragma: allowlist secret', 'vanguard-allow-secret']) {
      expect(tripsSecretScan(`justified: src/a.test.ts ghp_${'a'.repeat(36)} ${marker}`)).toBe(true);
    }
  });

  it('withPrNotes replaces in place (or appends) and touches nothing else', () => {
    const a = prNotesSection('<pr_notes>old</pr_notes>')!.block;
    const b = prNotesSection('<pr_notes>new</pr_notes>')!.block;
    expect(withPrNotes(`top\n\n${a}\n\n## Proof of work: PASS`, b)).toBe(`top\n\n${b}\n\n## Proof of work: PASS`);
    expect(withPrNotes('top', b)).toBe(`top\n\n${b}`);
  });

  it('withRederivedHead replaces the closing and attribution lines in place', () => {
    const tail = '## Proof of work: PASS\n\n**Review verdict:** approve';
    const head = 'Closes o/r#1\n\nAutomated implementation of o/r#1 by Taskcell.';
    const next = 'Part of o/r#1\n\nAutomated implementation of o/r#1 by Taskcell.';
    expect(withRederivedHead(`## Gate config changed\n\n${head}\n\n${tail}`, next)).toBe(`## Gate config changed\n\n${next}\n\n${tail}`);
    expect(withRederivedHead(tail, next)).toBe(`${next}\n\n${tail}`);
  });
});

describe('prSummarySection / withPrSummary', () => {
  const head = 'Closes o/r#1\n\nAutomated implementation of o/r#1 by Taskcell.';

  it('inserts the summary directly under the head, capped at 5 bullets', () => {
    const s = prSummarySection(`<pr_summary>\n${[1, 2, 3, 4, 5, 6, 7].map((i) => `- b${i}`).join('\n')}\n</pr_summary>`);
    const body = withPrSummary(`${head}\n\n## Proof of work: PASS`, s);
    expect(body.indexOf('## Summary')).toBeGreaterThan(body.indexOf('Automated implementation'));
    expect(body.indexOf('## Summary')).toBeLessThan(body.indexOf('## Proof of work'));
    expect(s.match(/^- b/gm)).toHaveLength(5);
  });

  it('uses a placeholder when missing or empty', () => {
    expect(prSummarySection('done')).toContain('No summary was provided');
    expect(prSummarySection('<pr_summary> </pr_summary>')).toContain('No summary was provided');
  });

  it('replaces a stale summary on a revision round', () => {
    const first = withPrSummary(`${head}\n\n## Proof of work: PASS`, prSummarySection('<pr_summary>- old</pr_summary>'));
    const second = withPrSummary(first, prSummarySection('<pr_summary>- new</pr_summary>'));
    expect(second).toContain('- new');
    expect(second).not.toContain('- old');
    expect(second.match(/## Summary/g)).toHaveLength(1);
  });

  it('withholds a secret and defuses closing keywords', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    expect(prSummarySection(`<pr_summary>- ${token}</pr_summary>`)).not.toContain(token);
    expect(prSummarySection('<pr_summary>- Closes o/r#3</pr_summary>')).toContain('`Closes o/r#3`');
  });
});

describe('PR_NOTES_INSTRUCTION repeated runs', () => {
  it('tells the agent to loop only the affected test files and record each run', () => {
    expect(PR_NOTES_INSTRUCTION).toContain('N repeated runs');
    expect(PR_NOTES_INSTRUCTION).toContain('vitest run <file>');
    expect(PR_NOTES_INSTRUCTION).toContain('never loop the whole suite');
    expect(PR_NOTES_INSTRUCTION).toContain('Record each run');
    expect(PR_NOTES_INSTRUCTION).toContain('pnpm --dir apps/desktop exec vitest run <file>');
    expect(PR_NOTES_INSTRUCTION).toContain('zero tests does not count');
    expect(PR_NOTES_INSTRUCTION).toContain('never edit CI config');
  });
});
