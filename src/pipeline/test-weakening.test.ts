import { describe, expect, it } from 'vitest';
import { checkTestWeakening, justificationLines, renderTestWeakeningFeedback, testWeakeningWarningBlock, withTestWeakeningBlock, type TestWeakeningFinding } from './test-weakening.js';

const mod = (file: string, body: string): string => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,3 +1,3 @@\n${body}\n`;

describe('checkTestWeakening', () => {
  it('flags deleted test files', () => {
    const d = 'diff --git a/src/a.test.ts b/src/a.test.ts\ndeleted file mode 100644\n--- a/src/a.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
    expect(checkTestWeakening(d)).toMatchObject([{ file: 'src/a.test.ts', kind: 'deleted' }]);
  });
  it('flags renamed-away test files', () => {
    const d = 'diff --git a/src/a.test.ts b/src/a.ts\nsimilarity index 90%\nrename from src/a.test.ts\nrename to src/a.ts\n';
    expect(checkTestWeakening(d)[0]?.kind).toBe('deleted');
  });
  it('flags added .skip/.only/xit with line number', () => {
    const d = mod('src/a.test.ts', " a\n+it.skip('x', () => {});\n b");
    expect(checkTestWeakening(d)).toMatchObject([{ file: 'src/a.test.ts', line: 2, kind: 'skip' }]);
    expect(checkTestWeakening(mod('a.spec.ts', "+xit('x')"))).toHaveLength(1);
    expect(checkTestWeakening(mod('a.spec.ts', "+describe.only('x')"))).toHaveLength(1);
  });
  it('flags every skip form, including nested chains and Rust', () => {
    for (const line of ["test.skip('x', f)", "it.todo('x')", "xdescribe('x', f)", "xtest('x', f)", "it.each([1])('x', f).skip", "test.concurrent.only('x', f)", '#[ignore]']) {
      expect(checkTestWeakening(mod('src/a.test.ts', '+' + line)), line).toHaveLength(1);
    }
  });
  it('does not let prose offset removed assertions', () => {
    const f = checkTestWeakening(mod('src/a.test.ts', '-  expect(a).toBe(1);\n+  // no assertion here, assert later'));
    expect(f).toMatchObject([{ kind: 'assertions-removed', line: 1 }]);
  });
  it('names a line for deletions', () => {
    const d = 'diff --git a/src/a.test.ts b/src/a.test.ts\ndeleted file mode 100644\n--- a/src/a.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
    expect(renderTestWeakeningFeedback(checkTestWeakening(d))).toContain('src/a.test.ts:1');
  });
  it('flags pytest and Go skips', () => {
    expect(checkTestWeakening(mod('tests/test_a.py', '+@pytest.mark.skip'))).toHaveLength(1);
    expect(checkTestWeakening(mod('pkg/a_test.go', '+\tt.Skip("no")'))).toHaveLength(1);
  });
  it('counts every assertion call on a line', () => {
    const f = checkTestWeakening(mod('src/a.test.ts', '-  expect(a).toBe(1); expect(b).toBe(2);\n+  expect(a).toBe(1);'));
    expect(f).toMatchObject([{ kind: 'assertions-removed', detail: 'net 1 assertion(s) removed' }]);
  });
  it('flags net assertion removal', () => {
    const f = checkTestWeakening(mod('src/a.test.ts', '-  expect(a).toBe(1);\n-  expect(b).toBe(2);\n+  expect(a).toBe(1);'));
    expect(f).toMatchObject([{ kind: 'assertions-removed' }]);
    expect(checkTestWeakening(mod('tests/test_a.py', '-    assert a == 1\n+    pass'))).toHaveLength(1);
  });
  it('ignores added tests and edits keeping assertions', () => {
    expect(checkTestWeakening(mod('src/a.test.ts', "+it('new', () => { expect(1).toBe(1); });"))).toEqual([]);
    expect(checkTestWeakening(mod('src/a.test.ts', '-expect(a).toBe(1);\n+expect(a).toBe(2);'))).toEqual([]);
    expect(checkTestWeakening(mod('src/a.ts', '-expect(a)\n+it.skip(1)'))).toEqual([]);
  });
  it('honours custom test globs', () => {
    expect(checkTestWeakening(mod('checks/a.js', '+it.skip(1)'), '', ['checks/**'])).toHaveLength(1);
  });
  it('justificationLines keeps justification lines but not the generated instructions', () => {
    const body = 'x\nTest removal justified: a.test.ts\nThis change deletes or weakens existing tests, so it is justified';
    expect(justificationLines(body)).toBe('Test removal justified: a.test.ts');
  });
  it('clears only the justified file', () => {
    const d = mod('src/a.test.ts', '+it.skip(1)') + mod('src/b.test.ts', '+it.skip(1)');
    const f = checkTestWeakening(d, 'Test removal justified: src/a.test.ts — obsolete');
    expect(f.map((x) => x.file)).toEqual(['src/b.test.ts']);
  });
  it('renders file and line', () => {
    expect(renderTestWeakeningFeedback(checkTestWeakening(mod('src/a.test.ts', '+it.skip(1)')))).toContain('src/a.test.ts:1');
  });
});

describe('withTestWeakeningBlock', () => {
  const block = (file: string): string => testWeakeningWarningBlock([{ file, line: 1, kind: 'skip', detail: 'skip' } satisfies TestWeakeningFinding]);
  it('replaces the warning in place, appends it when absent, and drops it once cleared', () => {
    const body = ['Part of o/r#1', block('a.test.ts'), '## Notes'].join('\n\n');
    expect(withTestWeakeningBlock(body, block('b.test.ts'))).toBe(['Part of o/r#1', block('b.test.ts'), '## Notes'].join('\n\n'));
    expect(withTestWeakeningBlock(body, '')).toBe(['Part of o/r#1', '## Notes'].join('\n\n'));
    expect(withTestWeakeningBlock('Part of o/r#1', block('a.test.ts'))).toBe(`Part of o/r#1\n\n${block('a.test.ts')}`);
    expect(withTestWeakeningBlock('Closes o/r#1', '')).toBe('Closes o/r#1');
  });
});
