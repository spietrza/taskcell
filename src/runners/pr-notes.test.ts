import { describe, expect, it } from 'vitest';
import { extractPrNotesBlock, prNotesSection, tripsSecretScan, withPrNotes, withRederivedHead, PR_NOTES_MAX_CHARS } from './pr-notes.js';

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
