import { describe, expect, it } from 'vitest';
import { extractPrNotesBlock, preservedBodyRest, prNotesSection, withPrNotes, PR_NOTES_MAX_CHARS } from './pr-notes.js';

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

  it('withPrNotes replaces in place (or appends) and touches nothing else', () => {
    const a = prNotesSection('<pr_notes>old</pr_notes>')!.block;
    const b = prNotesSection('<pr_notes>new</pr_notes>')!.block;
    expect(withPrNotes(`top\n\n${a}\n\n## Proof of work: PASS`, b)).toBe(`top\n\n${b}\n\n## Proof of work: PASS`);
    expect(withPrNotes('top', b)).toBe(`top\n\n${b}`);
  });

  it('preservedBodyRest drops only the regenerated parts', () => {
    const n = prNotesSection('<pr_notes>x</pr_notes>')!.block;
    const body = `Closes o/r#1\n\nAutomated implementation of o/r#1 by Taskcell.\n\n## Proof of work: PASS\n\n${n}`;
    expect(preservedBodyRest(body, [n])).toBe('## Proof of work: PASS');
  });
});
