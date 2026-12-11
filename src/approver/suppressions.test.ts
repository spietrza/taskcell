import { describe, it, expect } from 'vitest';
import { countSuppressionsAdded } from './suppressions.js';
import { decide } from './rules.js';
import { cleanDiff, cleanFacts } from './facts.fixture.js';
import { diffFilesWithPatches, gateConfigPaths } from '../context/gate-config.js';
import type { ApproverPolicy } from './types.js';

const isTest = (p: string): boolean => p.endsWith('.test.ts');
const count = (path: string, head: string[], base: string[] = [], exclude: string[] = []): number =>
  countSuppressionsAdded(path, base.join('\n'), head.join('\n'), isTest, exclude);
const diffOf = (path: string, added: string[]): string => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n${added.map((l) => `+${l}`).join('\n')}\n`;

describe('countSuppressionsAdded', () => {
  it.each([
    ['a.ts', '// eslint-disable-next-line no-x'],
    ['a.ts', '/* eslint-disable */'],
    ['a.js', 'x(); // eslint-disable-line'],
    ['a.ts', '// @ts-ignore'],
    ['a.ts', '// @ts-expect-error'],
    ['a.ts', '// @ts-nocheck'],
    ['a.ts', 'const x = y as any;'],
    ['a.ts', 'function f(x: any) {}'],
    ['a.js', 'try { f(); } catch {}'],
    ['a.ts', 'try { f(); } catch (e) { /* ignore */ }'],
    ['a.py', 'import x  # type: ignore'],
    ['a.py', 'import x  # noqa: F401'],
    ['a.py', 'x = 1  # pylint: disable=invalid-name'],
    ['a.ts', '// ast-grep-ignore'],
    ['a.py', '# ast-grep-ignore'],
  ])('counts %s: %s', (path, line) => {
    expect(count(path, [line])).toBe(1);
  });

  it('counts a multi-line empty catch but not one that handles the error', () => {
    expect(count('a.ts', ['try {', '  f();', '} catch (e) {', '  // nothing', '}'])).toBe(1);
    expect(count('a.ts', ['try { f(); } catch (e) { log(e); }'])).toBe(0);
  });

  it('counts an existing catch made empty by an edit, and one line with two empty catches once', () => {
    expect(count('a.ts', ['try {', '} catch (e) {', '  // ignored', '}'], ['try {', '} catch (e) {', '  report(e);', '}'])).toBe(1);
    expect(count('a.ts', ['try { a(); } catch {} try { b(); } catch {}'])).toBe(1);
  });

  it('counts only added suppressions: existing, removed and moved ones do not count; a duplicate next to a moved one does', () => {
    expect(count('a.ts', ['x();'], ['// @ts-ignore', 'x();'])).toBe(0);
    expect(count('a.ts', ['// @ts-ignore', 'y();'], ['y();', '// @ts-ignore'])).toBe(0);
    expect(count('a.ts', ['  // @ts-ignore', 'a();', '// @ts-ignore'], ['// @ts-ignore', 'a();'])).toBe(1);
    expect(count('a.ts', ['// @ts-ignore', 'a();'], ['// @ts-ignore', 'a();'])).toBe(0);
  });

  it('ignores other file types, generated files, excluded paths and string literals', () => {
    expect(count('a.md', ['// eslint-disable'])).toBe(0);
    expect(count('a.ts', ['// @ts-ignore'], [], ['**/a.ts'])).toBe(0);
    expect(count('src/generated/a.ts', ['// @ts-ignore'])).toBe(0);
    expect(count('wire.ts', ['// GENERATED from src/wire.ts — do not edit', '// @ts-ignore'])).toBe(0);
    expect(count('a.test.ts', ["const f = '// @ts-ignore';"])).toBe(0);
    expect(count('a.test.ts', ['const f = `', '// @ts-ignore', '`;'])).toBe(0);
    expect(count('a.py', ['s = """', '# noqa', '"""'])).toBe(0);
    expect(count('a.ts', ["// don't", '// @ts-ignore'])).toBe(1);
    expect(count('a.py', ['x = 1'])).toBe(0);
    expect(count('a.js', ['const y = x as any;'])).toBe(0);
  });

  it('counts test files except for the any patterns', () => {
    expect(count('a.test.ts', ['// @ts-ignore'])).toBe(1);
    expect(count('a.test.ts', ['const m = {} as any;', 'function f(x: any) {}'])).toBe(0);
  });
});

describe('suppressions-added rule', () => {
  const policy: ApproverPolicy = {
    schemaVersion: 1, enabled: true, factoryBranchPrefix: 'chore/vanguard-', requiredChecks: [], reviewAuthors: [], testGlobs: ['**/*.test.ts'],
    pathRules: {}, shape: { maxLines: 150, maxFiles: 5 }, ledger: { windowDays: 7, maxLines: 300 }, auditSample: { p: 0 },
  };
  const fired = (s: number | null | undefined, p = policy): string[] => decide(cleanFacts({ diff: cleanDiff(s === undefined ? {} : { suppressionsAdded: s }) }), p, 's').rulesFired;
  it('escalates by default above 0, not at 0 or when absent', () => {
    expect(fired(1)).toContain('suppressions-added');
    expect(fired(0)).not.toContain('suppressions-added');
    expect(fired(undefined)).not.toContain('suppressions-added');
  });
  it('honours policy.suppressions.max', () => {
    expect(fired(2, { ...policy, suppressions: { max: 2, excludeGlobs: [] } })).not.toContain('suppressions-added');
  });
  it('unknown is facts-unknown, never 0', () => {
    expect(fired(null)).toContain('facts-unknown');
  });
});

describe('suppression scanner hardening', () => {
  it('does not count `any` in comment prose', () => {
    expect(count('a.ts', ['// any value works here', '/* treat it as any other node */', 'const x = 1; // as any other'])).toBe(0);
  });
  it('still counts `as any` in code next to a comment', () => {
    expect(count('a.ts', ['const x = y as any; // needed'])).toBe(1);
  });
  it('does not count an existing directive when only the code next to it changes', () => {
    expect(count('a.ts', ['const v = (b as any).c2; // @ts-ignore'], ['const v = (b as any).c; // @ts-ignore'])).toBe(0);
  });
  it('does not count an empty catch whose comment was removed', () => {
    expect(count('a.ts', ['try { f(); } catch {}'], ['try { f(); } catch { /* ignore */ }'])).toBe(0);
  });
  it('scans a handwritten file whose early string says do not edit', () => {
    expect(count('a.ts', ["const note = 'do not edit @generated';", '// @ts-ignore'])).toBe(1);
  });
  it('skips a file with a generated header comment', () => {
    expect(count('a.ts', ['// @generated by tool', '// @ts-ignore'])).toBe(0);
  });
  it('does not count catch {} written in a comment', () => {
    expect(count('a.ts', ['// we never write catch {} here'])).toBe(0);
  });
  it('finishes fast on hostile whitespace and unclosed comments', () => {
    const started = Date.now();
    count('a.ts', [`catch${' '.repeat(50_000)}x`, ...Array.from({ length: 2000 }, () => '// catch { /*')]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('counts a broadened eslint directive as new', () => {
    expect(count('a.ts', ['/* eslint-disable */'], ['/* eslint-disable no-console */'])).toBe(1);
  });
  it('counts a line once however many suppressions it adds', () => {
    expect(count('a.ts', ['const x = y as any; // eslint-disable-line'])).toBe(1);
  });
  it('counts a new empty catch next to an unchanged directive', () => {
    expect(count('a.ts', ['try { (x as any)(); } catch {}'], ['try { (x as any)(); } catch (e) { report(e); }'])).toBe(1);
  });
  it('finishes fast on many nested catch( calls', () => {
    const started = Date.now();
    count('a.ts', ['.catch('.repeat(30_000)]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('counts a rule added on a continuation line of a block eslint-disable', () => {
    expect(count('a.ts', ['/* eslint-disable no-console,', '   no-debugger */'], ['/* eslint-disable no-console,', '   */'])).toBe(1);
  });
  it('does not let a new line above an unchanged one take its base match', () => {
    expect(count('a.ts', ['let added: any = value as any;', 'let old: any;'], ['let old: any;'])).toBe(1);
  });
  it('counts an empty catch with a destructuring default', () => {
    expect(count('a.ts', ['try { f(); } catch ({ message = fallback() }) {}'])).toBe(1);
  });
  it('finishes fast on many unclosed block eslint-disable comments', () => {
    const started = Date.now();
    count('a.ts', Array.from({ length: 20_000 }, () => '/* eslint-disable no-x'));
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('counts a second any added on a line that already had one', () => {
    expect(count('a.ts', ['function f(a: any, b: any) {}'], ['function f(a: any, b: unknown) {}'])).toBe(1);
  });
  it('reads a block eslint-disable whose opener is on an earlier line', () => {
    expect(count('a.ts', ['/*', '  eslint-disable no-console,', '  no-debugger', '*/'], ['/*', '  eslint-disable no-console,', '*/'])).toBe(1);
  });
  it('finishes fast on a catch full of comments that is not empty', () => {
    const many = Array.from({ length: 40 }, () => '/* a */ // b   ').join('\n');
    const started = Date.now();
    expect(count('a.ts', [`try { f(); } catch {\n${many}\nx(); }`])).toBe(0);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('token-based scan', () => {
  it('counts an any annotation split across lines', () => {
    expect(count('a.ts', ['function f(value:', '  any) {}'])).toBe(1);
  });
  it('reads a directive after a // inside a block comment', () => {
    expect(count('a.ts', ['/* see http://x eslint-disable no-a,', ' no-b */'], ['/* see http://x eslint-disable no-a,', ' */'])).toBe(1);
  });
  it('reads a block directive key past 2 KB', () => {
    const rules = (n: number): string => Array.from({ length: n }, (_, i) => `rule-${i}`).join(', ');
    expect(count('a.ts', [`/* eslint-disable ${rules(400)}, extra */`], [`/* eslint-disable ${rules(400)} */`])).toBe(1);
  });
  it('counts an empty catch whose binding nests parentheses deeply', () => {
    expect(count('a.ts', ['try { x(); } catch ({ m = f(g()) }) {}'])).toBe(1);
    expect(count('a.ts', ['try { x(); } catch ({ m = f(g(h())) }) { log(m); }'])).toBe(0);
  });
  it('is not thrown off by a backtick in a regex literal or nested templates', () => {
    expect(count('a.ts', ['const r = /`/;', '// @ts-ignore'])).toBe(1);
    expect(count('a.ts', ['const s = `a ${`b ${x}`} c`;', 'const t = "// @ts-ignore";'])).toBe(0);
    expect(count('a.ts', ['const s = `a ${`b`} c`;', 'let v = y as any;'])).toBe(1);
  });
  it('finishes fast on a long line with thousands of any annotations', () => {
    const line = `function f(${Array.from({ length: 5000 }, (_, i) => `a${i}: any`).join(', ')}) {}`;
    const started = Date.now();
    expect(count('a.ts', [line], [line.replace('a0: any', 'a0: string')])).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('finishes fast on hostile regex-looking input', () => {
    const started = Date.now();
    count('a.ts', ['x = /['.repeat(30_000)]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('token scan review fixes', () => {
  it('treats a slash after a keyword-named property as a division', () => {
    expect(count('a.ts', ['const x = obj.return / 2; // @ts-ignore'])).toBe(1);
  });
  it('does not treat an inline GENERATED comment as a header', () => {
    expect(count('a.ts', ['init(); // GENERATED', '// @ts-ignore'])).toBe(1);
  });
  it('does not rescan the file on failed regex probes', () => {
    const started = Date.now();
    count('a.ts', Array.from({ length: 20_000 }, () => 'x = /[\\'));
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('finishes fast with one any hit per line', () => {
    const started = Date.now();
    count('a.ts', Array.from({ length: 50_000 }, () => 'let a: any;'));
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('reads a directive after a postfix division', () => {
    expect(count('a.ts', ['x++ / y; // @ts-ignore'])).toBe(1);
  });
  it('reads a directive after a division following a non-null assertion', () => {
    expect(count('a.ts', ['const r = x! / 2; // @ts-ignore'])).toBe(1);
    expect(count('a.ts', ['const r = f()! / 2; // @ts-ignore'])).toBe(1);
    expect(count('a.ts', ['if (!/a/.test(s)) f(); // @ts-ignore'])).toBe(1);
    expect(count('a.ts', ['return !/a/.test(s); // @ts-ignore'])).toBe(1);
  });
  it('reads a directive after a prefix negation that follows a control condition', () => {
    expect(count('a.ts', ["if (x) !/'/.test(s); // @ts-ignore"])).toBe(1);
    expect(count('a.ts', ["while (f(x)) !/'/.test(s); // @ts-ignore"])).toBe(1);
    expect(count('a.ts', ["for await (const x of xs) !/'/.test(x); // @ts-ignore"])).toBe(1);
    expect(count('a.js', ['obj.for; await(x) / 2; // @ts-ignore'])).toBe(1);
  });
  it('does not take a comment inside a template interpolation for a generated header', () => {
    expect(count('a.ts', ['const label = `${/* do not edit this value */ value}`;', '// @ts-ignore'])).toBe(1);
  });
  it('reads a directive after a division following a Unicode identifier', () => {
    expect(count('a.ts', ['const r = café / 2; // @ts-ignore'])).toBe(1);
    expect(count('a.ts', ["const s = `${/'/.test(x)}`; // @ts-ignore"])).toBe(1);
    expect(count('a.ts', ["const s = `${a}${/'/.test(x)}`; // @ts-ignore"])).toBe(1);
    expect(count('a.ts', ['const r = \u{10400} / 2; // @ts-ignore'])).toBe(1);
  });
  it('finishes fast on a header full of non-LF line separators', () => {
    const started = Date.now();
    count('a.ts', [`// x${'\r \u2028'.repeat(30_000)}`]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
  it('does not call a catch holding a string expression empty', () => {
    expect(count('a.ts', ["try { f(); } catch { 'ignored' }"])).toBe(0);
  });
  it('does not count a directive quoted in a nested template', () => {
    expect(count('a.ts', ['const s = `a ${`b // @ts-ignore`} c`;'])).toBe(0);
  });
});

describe('ast-grep gate config', () => {
  it('classifies sgconfig.yml and .ast-grep rules as gate config', () => {
    const diff = `${diffOf('sgconfig.yml', ['a'])}${diffOf('.ast-grep/rules/x.yml', ['b'])}`;
    expect(gateConfigPaths(diffFilesWithPatches(diff))).toEqual(expect.arrayContaining(['sgconfig.yml', '.ast-grep/rules/x.yml']));
  });
});

describe('countSuppressionsAdded on a long line with many hits', () => {
  const long = (tail: string): string => `${'x as any; '.repeat(20_000)}${tail}`;
  it('looks the full line text up per line, not per hit, and keeps exact-match priority', () => {
    const lookups: number[] = [];
    const wrap = <K extends 'get' | 'set' | 'has'>(name: K): (() => void) => {
      const orig = Map.prototype[name] as (this: Map<unknown, unknown>, ...a: unknown[]) => unknown;
      Map.prototype[name] = function (this: Map<unknown, unknown>, ...a: unknown[]): never {
        if (typeof a[0] === 'string' && a[0].length > 100_000) lookups.push(1);
        return orig.apply(this, a) as never;
      } as never;
      return () => { Map.prototype[name] = orig as never; };
    };
    const restore = [wrap('get'), wrap('set'), wrap('has')];
    const started = Date.now();
    try {
      // A new line above an unchanged long one must not take its base matches.
      expect(count('a.ts', ['let added: any = v as any;', long('a')], [long('a')])).toBe(1);
      expect(count('a.ts', [long('a')], [long('a')])).toBe(0);
    } finally {
      restore.forEach((r) => r());
    }
    // 20k hits per line: per-hit lookups would be in the tens of thousands.
    expect(lookups.length).toBeLessThan(50);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
