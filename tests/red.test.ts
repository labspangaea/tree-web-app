/**
 * What the app reads from git for `tw red` (red.ts, base.ts), each on a small repository of its own:
 * the base, the new and changed tests, what happened to the older ones, and what runs each test file.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { requestBase } from '../app/base';
import { readWork } from '../app/red';
import type { Repo } from '../app/session';
import { git, tempDirs, write } from './testkit';

const { temp, clean } = tempDirs();
afterAll(clean);

const lines = (...text: string[]) => `${text.join('\n')}\n`;
type Files = Record<string, string | null>;
/** Writes `files` (null: removes it) and commits all there is. */
function commit(dir: string, files: Files): string {
  for (const [path, text] of Object.entries(files))
    if (text === null) rmSync(join(dir, path));
    else write(dir, { [path]: text });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'x', '--allow-empty');
  return git(dir, 'rev-parse', 'HEAD');
}
/** A repository whose remote has `files` on main; it is on the branch `fix`. */
function repository(files: Files): { dir: string; base: string } {
  const dir = temp('tw-red-');
  git(dir, 'init', '-q', '-b', 'main');
  const base = commit(dir, files);
  git(dir, 'remote', 'add', 'origin', 'git@gitlab.example.com:g/demo.git');
  git(dir, 'update-ref', 'refs/remotes/origin/main', base);
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(dir, 'switch', '-qc', 'fix');
  return { dir, base };
}
/** What is read of a commit that puts `after` on `before`. */
function workOf(before: Files, after: Files) {
  const { dir, base } = repository(before);
  return readWork(dir, base, commit(dir, after));
}
const pinned = (path: string, ref: string): Repo => ({
  ...{ name: 'app', path, ref, sha: '', web: 'https://gitlab.example.com/g/demo', on_remote: true },
});
/** What became of each older test, without its text: kind, file, name, and whether it is gone. */
const kinds = (work: ReturnType<typeof readWork>) =>
  work.older.map((x) => [x.what, x.path, x.name, x.new === '']);
const names = (tests: readonly { name: string }[]) => tests.map((t) => t.name);

const ADDS = ["it('adds', () => {", '  expect(add(1, 2)).toBe(3);', '});'];
const SUBS = ["it('subtracts', () => {", '  expect(sub(3, 2)).toBe(1);', '});'];
const BUN = "import { expect, it } from 'bun:test';";
const MATH = { 'src/math.ts': lines('export const add = (a: number, b: number) => a + b;') };
const FIXED = {
  'src/math.ts': lines(
    'export const add = (a: number, b: number) => a + b;',
    'export const sub = (a: number, b: number) => a - b;',
  ),
};
const TESTED = {
  ...MATH,
  'src/math.test.ts': lines(BUN, "import { add } from './math';", ...ADDS),
};

describe('new and changed tests', () => {
  it('a test put after the others is the only one to prove, and the longer import is no change', () => {
    const both = lines(BUN, "import { add, sub } from './math';", ...ADDS, ...SUBS);
    const work = workOf(TESTED, { ...FIXED, 'src/math.test.ts': both });
    expect(work.tests).toEqual([{ path: 'src/math.test.ts', name: 'subtracts', line: 6, end: 8 }]);
    expect(work.older).toEqual([]);
    expect(work.carry).toEqual(['src/math.test.ts']);
    expect(work.files).toEqual([
      {
        path: 'src/math.test.ts',
        runner: 'bun',
        cwd: '',
        tests: [{ name: 'subtracts', line: 6 }],
      },
    ]);
  });

  it('an older test with another expectation is shown old and new, and has to be proven too', () => {
    const loose = ADDS.map((l) => l.replace('toBe(3)', 'toBeNumber()'));
    const work = workOf(TESTED, {
      'src/math.test.ts': lines(BUN, "import { add } from './math';", ...loose),
    });
    expect(names(work.tests)).toEqual(['adds']);
    expect(work.older).toEqual([
      {
        what: 'changed',
        path: 'src/math.test.ts',
        name: 'adds',
        old: ADDS.join('\n'),
        new: loose.join('\n'),
      },
    ]);
  });

  it('a deleted test is shown, also when its whole file went', () => {
    const gone = ['deleted', 'src/math.test.ts', 'adds', true];
    const one = workOf(TESTED, { 'src/math.test.ts': lines(BUN, "import { add } from './math';") });
    expect(kinds(one)).toEqual([gone]);
    const all = workOf(TESTED, { ...FIXED, 'src/math.test.ts': null });
    expect(kinds(all)).toEqual([gone]);
    expect(all.nothing).toBeUndefined();
    expect(all.carry).toEqual(['src/math.test.ts']);
  });

  it('a test moved into a group or another file is neither new nor deleted', () => {
    const inGroup = ["describe('math', () => {", ...ADDS.map((l) => `  ${l}`), '});'];
    const head = [BUN, "import { add } from './math';"];
    const grouped = workOf(TESTED, { 'src/math.test.ts': lines(...head, ...inGroup) });
    expect([grouped.tests, grouped.older]).toEqual([[], []]);
    const two = { 'src/math.test.ts': lines(...head, ...ADDS, ...SUBS) };
    const split = workOf(
      { ...MATH, ...two },
      {
        'src/math.test.ts': lines(...head, ...ADDS),
        'src/sub.test.ts': lines(...head, ...SUBS),
      },
    );
    expect([split.tests, split.older]).toEqual([[], []]);
    const renamed = workOf(TESTED, {
      'src/math.test.ts': null,
      'src/sum.test.ts': TESTED['src/math.test.ts'],
    });
    expect([renamed.tests, renamed.older]).toEqual([[], []]);
  });

  it('reads a test on one line, one with a table, and one with a time limit as one test each', () => {
    const text = [
      BUN,
      "it('one line', () => expect(1).toBe(1));",
      'function helper() {',
      '  return 1;',
      '}',
      'it.each([',
      '  [1, 2],',
      "])('adds %d', (a, b) => {",
      '  expect(a + 1).toBe(b);',
      '});',
      "it('slow', async () => {",
      '  await helper();',
      '}, 20_000);',
    ];
    const work = workOf(MATH, { 'src/a.test.ts': lines(...text) });
    expect(work.tests.map(({ name, line, end }) => [name, line, end])).toEqual([
      ['one line', 2, 2],
      ['adds %d', 6, 10],
      ['slow', 11, 13],
    ]);
  });

  it('reads the tests of Go by their function', () => {
    const test = (name: string) => [
      `func ${name}(t *testing.T) {`,
      '\tif add(1, 2) != 3 {',
      '\t\tt.Fatal("no")',
      '\t}',
      '}',
    ];
    const head = ['package sum', '', 'import "testing"', ''];
    const work = workOf(
      { 'go.mod': 'module demo\n', 'sum/sum_test.go': lines(...head, ...test('TestAdd')) },
      { 'sum/sum_test.go': lines(...head, ...test('TestAdd'), ...test('TestSub')) },
    );
    expect(work.files).toEqual([
      {
        path: 'sum/sum_test.go',
        runner: 'go',
        cwd: '',
        tests: [{ name: 'TestSub', line: 10 }],
      },
    ]);
  });
});

describe('what an older test lost', () => {
  it('a skip or an only that was added is shown, and a skipped test is not one to prove', () => {
    const skipped = ADDS.map((l) => l.replace('it(', 'it.skip('));
    const only = SUBS.map((l) => l.replace('it(', 'it.only('));
    const work = workOf(TESTED, {
      'src/math.test.ts': lines(BUN, "import { add } from './math';", ...skipped, ...only),
    });
    expect(names(work.tests)).toEqual(['subtracts']);
    expect(work.older.map(({ what, name }) => [what, name])).toEqual([
      ['changed', 'adds'],
      ['skipped', 'subtracts'],
    ]);
  });

  it('a whole group that is skipped is shown, and a skip or a build tag in Go', () => {
    const inGroup = (start: string) =>
      lines(BUN, `${start}('math', () => {`, ...ADDS.map((l) => `  ${l}`), '});');
    const group = workOf(
      { 'a.test.ts': inGroup('describe') },
      { 'a.test.ts': inGroup('describe.skip') },
    );
    expect(group.older).toEqual([
      {
        ...{ what: 'skipped', path: 'a.test.ts' },
        old: "describe('math', () => {",
        new: "describe.skip('math', () => {",
      },
    ]);
    const go = ['package a', '', 'func TestA(t *testing.T) {', '\trun(t)', '}'];
    const skips = [...go.slice(0, 3), '\tt.Skip("later")', ...go.slice(3)];
    const mod = { 'go.mod': 'module demo\n' };
    const changed = workOf(
      { ...mod, 'a_test.go': lines(...go) },
      { 'a_test.go': lines('//go:build slow', '', ...skips) },
    );
    expect(changed.older.map(({ what, new: now }) => [what, now.split('\n')[0]])).toEqual([
      ['changed', 'func TestA(t *testing.T) {'],
      ['skipped', '//go:build slow'],
    ]);
  });

  it('lines that left a helper, a fixture, a snapshot or the runner’s settings are shown', () => {
    const before = {
      ...TESTED,
      'tests/helper.ts': lines('export const near = (a: number) => a === 3;'),
      'tests/fixtures/sum.json': lines('{', '  "sum": 3', '}'),
      'src/__snapshots__/math.test.ts.snap': lines('exports[`adds 1`] = `3`;'),
      'bunfig.toml': lines('[test]', 'timeout = 5000'),
      'package.json': lines('{ "jest": { "bail": true } }'),
    };
    const work = workOf(before, {
      'tests/helper.ts': lines('export const near = (a: number) => a > 0;'),
      'tests/fixtures/sum.json': lines('{', '  "sum": 4', '}'),
      'src/__snapshots__/math.test.ts.snap': lines('exports[`adds 1`] = `4`;'),
      'bunfig.toml': lines('[test]', 'timeout = 1'),
      'package.json': lines('{ "jest": { "bail": false } }'),
    });
    expect(work.older.map(({ what, path, old }) => [what, path, old])).toEqual([
      ['removed', 'bunfig.toml', 'timeout = 5000'],
      ['removed', 'package.json', '{"bail":true}'],
      ['removed', 'src/__snapshots__/math.test.ts.snap', 'exports[`adds 1`] = `3`;'],
      ['removed', 'tests/fixtures/sum.json', '  "sum": 3'],
      ['removed', 'tests/helper.ts', 'export const near = (a: number) => a === 3;'],
    ]);
    expect(work.carry).toEqual([
      'src/__snapshots__/math.test.ts.snap',
      'tests/fixtures/sum.json',
      'tests/helper.ts',
    ]);
  });

  it('a file of helpers that is known only by the runner it imported counts, also once it does not', () => {
    const helper = lines(
      "import { expect } from 'bun:test';",
      'export const near = (a) => expect(a).toBe(3);',
    );
    const work = workOf(
      { ...TESTED, 'src/near.ts': helper },
      { 'src/near.ts': lines('export const near = (a) => a;') },
    );
    expect(work.older.map(({ what, path }) => [what, path])).toEqual([['removed', 'src/near.ts']]);
  });

  it('another commit of a submodule among the tests is shown', () => {
    const { dir } = repository(TESTED);
    const at = (sha: string) => {
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${sha},tests/shared`);
      git(dir, 'commit', '-qm', 'x');
      return git(dir, 'rev-parse', 'HEAD');
    };
    const [one, two] = ['1'.repeat(40), '2'.repeat(40)];
    const [base, head] = [at(one), at(two)];
    expect(readWork(dir, base, head).older).toMatchObject([
      { what: 'removed', path: 'tests/shared', old: `Subproject commit ${one}` },
    ]);
  });

  it('a fixture of another kind than text is shown too, and lines that were only added are not', () => {
    const work = workOf(
      { ...TESTED, 'tests/fixtures/a.bin': 'a\0b', 'tests/helper.ts': lines('const a = 1;') },
      { 'tests/fixtures/a.bin': 'a\0c', 'tests/helper.ts': lines('const a = 1;', 'const b = 2;') },
    );
    expect(work.older.map(({ what, path }) => [what, path])).toEqual([
      ['removed', 'tests/fixtures/a.bin'],
    ]);
  });
});

describe('what runs', () => {
  const pkg = (fields: object) => `${JSON.stringify(fields)}\n`;
  const globals = lines(...ADDS);

  it('each file runs from its own package, with the runner it imports or its package names', () => {
    const importing = (from: string) => lines(`import { it } from '${from}';`, ...ADDS);
    const work = workOf(
      {
        'package.json': pkg({ devDependencies: { vitest: '5' } }),
        'packages/web/package.json': pkg({ devDependencies: { jest: '30' } }),
        'packages/cli/package.json': pkg({ scripts: { test: 'bun test' } }),
        'packages/lib/package.json': pkg({}),
        'services/api/go.mod': 'module demo\n',
      },
      {
        'packages/web/a.test.js': globals,
        'packages/web/b.test.js': importing('vitest'),
        'packages/web/__tests__/c.js': importing('@jest/globals'),
        'packages/cli/a.test.ts': globals,
        'packages/lib/src/a.spec.ts': globals,
        'services/api/in/a_test.go': lines('package in', 'func TestA(t *testing.T) {', '}'),
      },
    );
    expect(work.files.map(({ path, runner, cwd }) => [path, runner, cwd])).toEqual([
      ['packages/cli/a.test.ts', 'bun', 'packages/cli'],
      ['packages/lib/src/a.spec.ts', 'vitest', 'packages/lib'],
      ['packages/web/__tests__/c.js', 'jest', 'packages/web'],
      ['packages/web/a.test.js', 'jest', 'packages/web'],
      ['packages/web/b.test.js', 'vitest', 'packages/web'],
      ['services/api/in/a_test.go', 'go', 'services/api'],
    ]);
  });

  it('a file of tests that no runner starts has its tests to prove, and runs nowhere', () => {
    const work = workOf(TESTED, { 'src/shared.suite.ts': lines(BUN, ...SUBS) });
    expect(names(work.tests)).toEqual(['subtracts']);
    expect(work.files).toEqual([]);
    expect(work.nothing).toBeUndefined();
  });

  it('only the files with new or changed tests run; without any, all those of the changed packages', () => {
    const before = {
      ...Object.fromEntries(['a', 'b'].map((p) => [`${p}/package.json`, pkg({ name: p })])),
      'a/one.ts': 'export const one = 1;\n',
      'a/one.test.ts': lines(BUN, ...ADDS),
      'a/two.test.ts': lines(BUN, ...SUBS),
      'b/three.test.ts': lines(BUN, ...SUBS),
    };
    const code = { 'a/one.ts': 'export const one = 2 - 1;\n' };
    const paths = (after: Files) => workOf(before, after).files.map((f) => f.path);
    expect(paths({ ...code, 'a/one.test.ts': lines(BUN, ...ADDS, ...SUBS) })).toEqual([
      'a/one.test.ts',
    ]);
    expect(paths(code)).toEqual(['a/one.test.ts', 'a/two.test.ts']);
  });

  it('a setting of git that calls the tests binary hides no runner', () => {
    const work = workOf(TESTED, { ...FIXED, '.gitattributes': '*.ts binary\n' });
    expect(work.nothing).toBeUndefined();
    expect(work.files.map((f) => f.path)).toEqual(['src/math.test.ts']);
  });

  it('a repo of another runner, and a commit of texts and images alone, prove nothing and say so', () => {
    const other = lines("import { it } from 'node:test';", ...ADDS);
    const node = workOf(MATH, { ...FIXED, 'src/math.test.ts': other });
    expect(node.nothing).toContain('Bun, Vitest, Jest or Go');
    expect(node.files).toEqual([]);
    const python = workOf(
      { 'sum.py': 'x = 1\n' },
      { 'sum.py': 'x = 2\n', 'tests/test_sum.py': 'def test_x():\n  assert x == 2\n' },
    );
    expect(python).toMatchObject({ files: [], nothing: node.nothing });
    const docs = workOf(TESTED, { 'README.md': 'new\n', 'docs/a.png': 'x' });
    expect(docs.nothing).toContain('no code');
    expect(docs.files).toEqual([]);
    expect(workOf(TESTED, FIXED).nothing).toBeUndefined();
  });
});

describe('the base', () => {
  it('several commits are one change, and what came in with main is not part of it', () => {
    const { dir } = repository(TESTED);
    commit(dir, FIXED);
    commit(dir, { 'src/sub.test.ts': lines(BUN, ...SUBS) });
    git(dir, 'switch', '-q', 'main');
    const theirs = commit(dir, { 'src/theirs.test.ts': lines(BUN, ...SUBS, ...ADDS) });
    git(dir, 'update-ref', 'refs/remotes/origin/main', theirs);
    git(dir, 'switch', '-q', 'fix');
    git(dir, 'merge', '-q', '-m', 'merge', 'main');
    const head = git(dir, 'rev-parse', 'HEAD');
    const base = requestBase(pinned(dir, 'origin/main'), head);
    expect(base).toEqual({ rev: theirs, branch: 'origin/main' });
    expect(readWork(dir, theirs, head).tests.map((t) => t.path)).toEqual(['src/sub.test.ts']);
  });

  it('of a session pinned to the branch it works on, the base is the default branch, not the last push', () => {
    const { dir, base } = repository(TESTED);
    const pushed = commit(dir, FIXED);
    git(dir, 'update-ref', 'refs/remotes/origin/fix', pushed);
    const head = commit(dir, { 'src/sub.test.ts': lines(BUN, ...SUBS) });
    const own = pinned(dir, 'origin/fix');
    expect(requestBase(own, head)).toEqual({ rev: base, branch: 'origin/main' });
    git(dir, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    expect(requestBase(own, head)).toEqual({ rev: base, branch: 'origin/main' });
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    const unknown = requestBase(own, head);
    if (!('problem' in unknown)) throw new Error('it took the last push');
    expect(unknown.problem.command).toContain('remote set-head origin --auto');
  });

  it('of a session pinned to another branch than the default one, it is that branch', () => {
    const { dir } = repository(TESTED);
    const release = commit(dir, FIXED);
    git(dir, 'update-ref', 'refs/remotes/origin/release', release);
    const head = commit(dir, { 'src/sub.test.ts': lines(BUN, ...SUBS) });
    const base = requestBase(pinned(dir, 'origin/release'), head);
    expect(base).toEqual({ rev: release, branch: 'origin/release' });
  });

  it('work that is not committed is not read', () => {
    const { dir, base } = repository(TESTED);
    const head = commit(dir, FIXED);
    write(dir, { 'src/sub.test.ts': lines(BUN, ...SUBS) });
    expect(readWork(dir, base, head).tests).toEqual([]);
  });
});

it('starts no diff program of the git settings, and reads the same', () => {
  const { dir, base } = repository({ 'vitest.config.ts': lines('retry: 0,', 'bail: 1,') });
  const head = commit(dir, { 'vitest.config.ts': lines('bail: 1,') });
  const before = readWork(dir, base, head);
  const [tool, began] = [join(dir, '.git', 'tool'), join(dir, '.git', 'began')];
  write(dir, {
    '.git/tool': `#!/bin/sh\ntouch '${began}'\necho other\n`,
    '.git/info/attributes': '*.ts diff=own\n',
  });
  chmodSync(tool, 0o755);
  for (const setting of ['diff.external', 'diff.own.command', 'diff.own.textconv']) {
    git(dir, 'config', setting, tool);
    expect(readWork(dir, base, head)).toEqual(before);
    expect([setting, existsSync(began)]).toEqual([setting, false]);
    git(dir, 'config', '--unset', setting);
  }
  expect(kinds(before)).toEqual([['removed', 'vitest.config.ts', undefined, true]]);
});
