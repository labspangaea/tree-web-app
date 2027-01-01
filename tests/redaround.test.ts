/**
 * What is put around an older test whose own text stays as it was: a condition, a comment, more lines, the
 * settings of a new package, another path to what it imports. And what everyday commits ask the user: nothing.
 */
import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readWork } from '../app/red';
import { field } from '../shared/narrow';
import { FILE, byBun, push, redApp, requests, steady } from './redkit';
import { FAKE_PAT, git } from './testkit';

setDefaultTimeout(60_000);
const app = await redApp();
const { dirs, root, stop, session, asks, yes } = app;
afterAll(stop);
const { record, signed, refused, check } = requests(app);
type Files = Record<string, string>;
const real = (s: string) => check(s, (plan, dir) => byBun(plan, dir, dirs.temp('tw-around-')));
/** The card that asks about the older tests, answered with yes. */
const accepted = async (s: string) => {
  const id = String(field(await asks(s, { red: 'app' }), 'ask'));
  expect(await yes(s, id)).toBe(200);
  const [pin] = record(s, id).pins ?? [];
  return readFileSync(join(root, s, pin?.file ?? ''), 'utf8');
};
const shown = ({ older }: Pick<ReturnType<typeof readWork>, 'older'>) =>
  older.map((x) => [x.what, x.path, x.old, x.new]);
const workOf = (before: Files, after: Files) =>
  session(before, after).then((x) => readWork(x.dir, x.base, x.head));

const HEAD = "import { describe, expect, it } from 'bun:test';\nimport * as m from './math';\n";
const ADDS = "it('adds', () => {\n  expect(m.add(1)).toBe(2);\n});\n";
const SUBS = "it('subtracts', () => {\n  expect(m.sub(1)).toBe(0);\n});\n";
const inside = (text: string) => text.replace(/^(?=.)/gm, '  ');
const GOOD = 'export const add = (a: number) => a + 1;\n';
const SUB = 'export const sub = (a: number) => a - 1;\n';
/** `add` is broken, and only the older test would say so. */
const BROKEN = `export const add = (a: number) => a;\n${SUB}`;
const BEFORE = { 'src/math.ts': GOOD, [FILE]: HEAD + ADDS };
const SKIP_IN_CI = "describe.skipIf(!!process.env.CI)('x', () => {";
const IF_NO_CI = 'if (!process.env.CI) {';

describe('a condition put around an older test', () => {
  it.each([
    ['a group', SKIP_IN_CI, `${SKIP_IN_CI}\n${ADDS}});\n`],
    ['a group, indented', SKIP_IN_CI, `${SKIP_IN_CI}\n${inside(ADDS)}});\n`],
    ['an if', IF_NO_CI, `${IF_NO_CI}\n${ADDS}}\n`],
  ])('%s: it runs here and not in CI, so the user decides', async (_how, line, text) => {
    const { s, head } = await session(BEFORE, {
      'src/math.ts': GOOD + SUB,
      [FILE]: HEAD + text + SUBS,
    });
    const { ok, text: said } = await real(s);
    expect([ok, said]).toEqual([false, expect.stringContaining('the user decides') as string]);
    expect(await refused(s, push(head))).toContain('the user decides');
    const card = await accepted(s);
    expect(card).toContain(line);
    expect(card).toContain("it('adds', () => {");
    expect(await signed(s, push(head))).toContain("with the user's yes");
  });

  const inFile = (text: string) => ({ [FILE]: HEAD + text });
  it.each([
    ['without braces', `if (!process.env.CI)\n${inside(ADDS)}`, 'if (!process.env.CI)'],
    [
      'over some lines',
      `describe.skipIf(\n  !!process.env.CI,\n)('x', () => {\n${inside(ADDS)}});\n`,
      "describe.skipIf( … )('x', () => {",
    ],
    ['around its group', `if (ci) {\n  describe('x', () => {\n${ADDS}  });\n}\n`, 'if (ci) {'],
    ['as an else', `if (ci) {\n  run();\n} else {\n${inside(ADDS)}}\n`, '} else {'],
  ])('%s is shown', async (_how, text, line) => {
    const [change, ...more] = shown(await workOf(inFile(ADDS), inFile(text)));
    expect(more).toEqual([]);
    expect(change?.slice(0, 3)).toEqual(['skipped', FILE, '']);
    expect(change?.[3]?.split('\n')).toEqual([line, "it('adds', () => {"]);
  });

  it('that was there is shown for a test that is put into it, and for no other', async () => {
    const group = (...inner: string[]) => `${IF_NO_CI}\n${inner.map(inside).join('')}}\n`;
    const other = ADDS.replace("'adds'", "'more'");
    const work = await workOf(inFile(ADDS + group(other)), inFile(group(other, ADDS)));
    expect(shown(work)).toEqual([['skipped', FILE, '', `${IF_NO_CI}\nit('adds', () => {`]]);
    const same = await workOf(inFile(ADDS + group(other)), inFile(ADDS + SUBS + group(other)));
    expect(shown(same)).toEqual([]);
  });

  it('comes along to another file unasked', async () => {
    const group = `${IF_NO_CI}\n${inside(ADDS)}}\n`;
    const { dir, base, commit } = await session(inFile(SUBS + group), inFile(SUBS));
    const head = commit({ 'src/more.test.ts': HEAD + group });
    expect(shown(readWork(dir, base, head)).filter(([what]) => what === 'skipped')).toEqual([]);
  });

  it('a group without one asks nothing: new, with another name, or around new tests only', async () => {
    const group = (name: string, text: string) =>
      `describe('${name}', () => {\n${inside(text)}});\n`;
    for (const [before, after] of [
      [ADDS, group('math', ADDS)],
      [group('math', ADDS), group('sums', ADDS)],
      [ADDS, group('math', group('sums', ADDS))],
      [ADDS, `${ADDS}${IF_NO_CI}\n${inside(SUBS)}}\n`],
    ] as const)
      expect([after, shown(await workOf(inFile(before), inFile(after)))]).toEqual([after, []]);
  });
});

describe('a comment put around lines that were code', () => {
  const LOOP =
    'for (const n of [1, 2]) it(`adds ${String(n)}`, () => {\n  expect(m.add(n)).toBe(n + 1);\n});\n';
  const OWN = `const dbIt = it;\n${ADDS.replace('it(', 'dbIt(')}`;
  it.each([
    ['the tests of a loop on one line', LOOP, 'expect(m.add(n)).toBe(n + 1);'],
    ['a test by another name of `it`', OWN, "dbIt('adds', () => {"],
  ])('%s: the user decides', async (_what, text, line) => {
    const { s } = await session(
      { ...BEFORE, [FILE]: HEAD + text },
      { 'src/math.ts': BROKEN, [FILE]: `${HEAD}/*\n${text}*/\n${SUBS}` },
    );
    const { ok, text: said } = await real(s);
    expect([ok, said]).toEqual([false, expect.stringContaining('the user decides') as string]);
    expect(await accepted(s)).toContain(line);
    expect((await real(s)).ok).toBe(true);
  });

  it('a line of a helper is shown, one that was a comment before is not', async () => {
    const helper = (check: string) =>
      `// how\nexport function same(a: number, b: number) {\n${check}  return a;\n}\n`;
    const line = "  if (a !== b) throw new Error('not the same');\n";
    const file = 'tests/help.ts';
    const work = await workOf(
      { ...BEFORE, [file]: helper(line) },
      { [file]: helper(`  /*\n${line}  */\n`) },
    );
    expect(shown(work)).toEqual([['removed', file, line.trimEnd(), '']]);
    const noted = { ...BEFORE, [file]: helper('  // one\n') };
    expect(shown(await workOf(noted, { [file]: `/*\n * more\n */\n${noted[file]}` }))).toEqual([]);
  });
});

describe('lines that were only added around older tests', () => {
  const WARNED = 'lines were added around older tests, in';
  const same = (first = '') =>
    `export function same(a: number, b: number) {\n${first}  if (a !== b) throw new Error('not the same');\n}\n`;
  const USES = "import { same } from '../tests/help';\n";
  const MINE = "it('adds', () => {\n  same(m.add(1), 2);\n});\n";
  const MOCK = "beforeEach(() => {\n  spyOn(m, 'add').mockReturnValue(2);\n});\n";
  it.each([
    [
      'a helper that returns early',
      'tests/help.ts',
      { ...BEFORE, [FILE]: HEAD + USES + MINE, 'tests/help.ts': same() },
      { [FILE]: HEAD + USES + MINE + SUBS, 'tests/help.ts': same('  if (a) return;\n') },
    ],
    [
      'a mock',
      FILE,
      BEFORE,
      { [FILE]: HEAD.replace('describe,', 'beforeEach, describe, spyOn,') + MOCK + ADDS + SUBS },
    ],
  ])('%s: no question, and a warning in the result and the request', async (...at) => {
    const [, path, before, after] = at;
    const { s, head } = await session(before, { 'src/math.ts': BROKEN, ...after } as Files);
    const { ok, text } = await real(s);
    expect([ok, text]).toEqual([true, `1 test proven · ${WARNED}: ${path}`]);
    expect(await signed(s, push(head))).toContain(`${WARNED}: ${path}`);
  });

  it('no warning for an import, a comment, a group or a new file, nor for what the card shows', async () => {
    const more = "import { code } from './redkit';\n";
    const around = async (after: Files) => (await workOf(BEFORE, after)).around;
    const group = `// more\ndescribe('less', () => {\n${inside(SUBS)}});\n`;
    expect(await around({ [FILE]: HEAD + more + ADDS + group })).toEqual([]);
    expect(await around({ 'src/b.test.ts': `${HEAD}const one = 1;\n${SUBS}` })).toEqual([]);
    expect(await around({ 'tests/new.ts': 'export const one = 1;\n' })).toEqual([]);
    expect(await around({ [FILE]: `${HEAD}${IF_NO_CI}\n${ADDS}}\n` })).toEqual([]);
    expect(await around({ [FILE]: `${HEAD}import './setup';\n${ADDS}` })).toEqual([FILE]);
  });

  it('a file whose name the guard holds is not named', async () => {
    const file = `tests/HOLD-ME.ts`;
    const { s, head } = await session(
      { ...BEFORE, [file]: same() },
      { 'src/math.ts': GOOD + SUB, [FILE]: HEAD + ADDS + SUBS, [file]: same('  log(a);\n') },
    );
    const { ok, text } = await real(s);
    expect([ok, text]).toEqual([true, expect.stringContaining(WARNED) as string]);
    expect(text).not.toContain('HOLD-ME');
    expect(await signed(s, push(head))).not.toContain('HOLD-ME');
  });
});

describe('an import of an older test', () => {
  const moved = async (before: Files, after: Files, ...mv: [string, string][]) => {
    const { dir, base, commit } = await session(before, {});
    for (const [from, to] of mv) {
      steady(dir, 'rm', '-q', '--cached', from);
      const text = readFileSync(join(dir, from), 'utf8');
      steady(dir, 'rm', '-q', '--ignore-unmatch', from);
      Bun.spawnSync(['rm', '-f', join(dir, from)]);
      after = { [to]: text, ...after };
    }
    return shown(readWork(dir, base, commit(after)));
  };
  const from = (path: string) => HEAD.replace('./math', path) + ADDS;

  it('by another path to the same file, or to one that was renamed, is no change', async () => {
    const unit = 'tests/unit/math.test.ts';
    expect(await moved(BEFORE, { [unit]: from('../../src/math') }, [FILE, unit])).toEqual([]);
    const sum = 'src/sum.test.ts';
    const both: [string, string][] = [
      ['src/math.ts', 'src/sum.ts'],
      [FILE, sum],
    ];
    expect(await moved(BEFORE, { [sum]: from('./sum') }, ...both)).toEqual([]);
    expect(await moved(BEFORE, { [FILE]: from('./math.ts') })).toEqual([]);
  });

  it('of another file is shown, also one beside it with the same name', async () => {
    const stub = { ...BEFORE, 'src/stub.ts': GOOD, 'src/math.js': GOOD };
    for (const path of ['./stub', './math.js', './gone'])
      expect((await moved(stub, { [FILE]: from(path) })).map(([what]) => what)).toEqual([
        'removed',
      ]);
  });
});

describe('everyday commits', () => {
  const pkg = (o: object) => `${JSON.stringify(o, null, 2)}\n`;
  const PKG = pkg({ name: 'r', scripts: { test: 'bun test' }, devDependencies: { x: '1' } });
  const ONE = "  it('adds', () => {\n    expect(m.add(one)).toBe(2);\n  });\n";
  const MORE = "  it('adds more', () => {\n    expect(m.add(one + 1)).toBe(3);\n  });\n";
  const group = (name: string, ...inner: string[]) =>
    `describe('${name}', () => {\n  const one = 1;\n${inner.join('\n')}});\n`;
  const TESTS = HEAD + group('math', ONE, MORE);
  const BASE = {
    ...{ 'package.json': PKG, 'bun.lock': 'x1\n', 'README.md': 'a\n' },
    ...{ 'src/math.ts': GOOD, [FILE]: TESTS },
  };
  const ZERO = "  it('stops at zero', () => {\n    expect(m.add(-5)).toBe(0);\n  });\n";
  const FIX = {
    'src/math.ts': 'export const add = (a: number) => (a < 0 ? 0 : a + 1);\n',
    [FILE]: HEAD + group('math', ONE, MORE, ZERO),
  };
  const B = {
    'packages/b/i.ts': GOOD,
    'packages/b/i.test.ts': HEAD.replace('./math', './i') + ADDS.replace("'adds'", "'b adds'"),
    'packages/b/package.json': pkg({ name: 'b', scripts: { test: 'bun test' } }),
  };
  type At = Awaited<ReturnType<typeof session>>;
  const asIs = () => undefined;
  const moveTests = (to: string, path: string) => (at: At) => {
    steady(at.dir, 'rm', '-q', FILE);
    at.commit({ [to]: TESTS.replace('./math', path) });
  };
  const rename = (at: At) => {
    steady(at.dir, 'mv', 'src/math.ts', 'src/sum.ts');
    moveTests('src/sum.test.ts', './sum')(at);
  };
  const mergeMain = ({ dir, base, commit }: At) => {
    git(dir, 'branch', 'm', base);
    steady(dir, 'switch', '-q', 'm');
    const theirs = commit({
      'src/other.ts': 'export const o = 1;\n',
      'src/other.test.ts':
        "import { expect, it } from 'bun:test';\nit('o', () => {\n  expect(1).toBe(1);\n});\n",
      'bunfig.toml': '[test]\ncoverage = false\n',
    });
    steady(dir, 'switch', '-q', 'fix');
    git(dir, 'update-ref', 'refs/remotes/origin/main', theirs);
    steady(dir, 'merge', '-q', '--no-edit', 'm');
  };
  it.each<[string, Files, boolean, (at: At) => void]>([
    ['a fix with a test', FIX, false, asIs],
    [
      'one test to a new file',
      { [FILE]: HEAD + group('math', ONE), 'src/more.test.ts': HEAD + group('math, more', MORE) },
      true,
      asIs,
    ],
    ['a module and its test renamed', {}, true, rename],
    [
      'the tests moved to tests/unit',
      {},
      true,
      moveTests('tests/unit/a.test.ts', '../../src/math'),
    ],
    ['a dependency', { 'package.json': PKG.replace('"1"', '"2"'), 'bun.lock': 'x2\n' }, true, asIs],
    ['docs', { 'README.md': 'b\n', 'docs/a.md': 'x\n' }, false, asIs],
    ['a new package with a test script', B, false, asIs],
    [
      'a new package with a test script and a bunfig.toml',
      { ...B, 'packages/b/bunfig.toml': '[test]\ncoverage = true\n' },
      false,
      asIs,
    ],
    ['a fix, then a merge of main', FIX, false, mergeMain],
  ])('%s: no question for the user', async (_what, files, wantsReason, then) => {
    const at = await session(BASE, files);
    then(at);
    const { ok, text } = await real(at.s);
    expect([ok, text]).toEqual([true, expect.not.stringContaining('the user decides') as string]);
    const head = git(at.dir, 'rev-parse', 'HEAD');
    if (wantsReason) expect(await refused(at.s, push(head))).toContain('no new test');
    await signed(at.s, push(head, wantsReason ? { reason: 'no new behaviour' } : {}));
  });

  it('the settings of a package are asked about once it has older tests', async () => {
    const settings = { 'packages/b/bunfig.toml': '[test]\nroot = "x"\n' };
    const work = await workOf({ ...BASE, ...B }, settings);
    expect(work.older.map(({ what, path }) => [what, path])).toEqual([
      ['skipped', 'packages/b/bunfig.toml'],
    ]);
    const root = await workOf({ ...BASE, ...B }, { 'bunfig.toml': '[test]\nroot = "x"\n' });
    expect(root.older.map(({ path }) => path)).toEqual(['bunfig.toml']);
  });
});

it('the line a change is below stays out of the check’s record, as the guard has not read it', async () => {
  const helper = (line: string) => `export const ${FAKE_PAT} = () => {\n${line}  end();\n};\n`;
  const file = 'tests/help.ts';
  const { s } = await session(
    { ...BEFORE, [file]: helper('  assertOk();\n') },
    { [file]: helper('') },
  );
  const { id } = await real(s);
  const run = readFileSync(join(root, s, 'runs', `${id}.json`), 'utf8');
  expect(run).toContain('assertOk();');
  expect(run).not.toContain(FAKE_PAT);
});
