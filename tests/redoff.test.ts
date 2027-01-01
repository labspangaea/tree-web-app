/**
 * An older test that no longer runs, though its text is as it was: switched off around it, in a comment, in
 * a file no runner starts, or by the runner's settings. The user decides on it like on a changed one.
 */
import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readWork } from '../app/red';
import { field } from '../shared/narrow';
import {
  FILE,
  NEW,
  OLD,
  byBun,
  code,
  fail,
  lineOf,
  pass,
  push,
  ran,
  redApp,
  requests,
  tests,
  steady,
} from './redkit';

setDefaultTimeout(60_000);
const app = await redApp();
const { dirs, root, stop, session, asks, yes, no } = app;
afterAll(stop);
const { record, signed, refused, check } = requests(app);
const answer = async (s: string, how: typeof yes) => {
  const id = String(field(await asks(s, { red: 'app' }), 'ask'));
  expect(await how(s, id)).toBe(200);
  const [pin] = record(s, id).pins ?? [];
  return readFileSync(join(root, s, pin?.file ?? ''), 'utf8');
};
type Files = Record<string, string>;
const workOf = async (before: Files, after: Files) => {
  const { dir, base, head } = await session(before, after);
  return readWork(dir, base, head);
};
const shown = ({ older }: Awaited<ReturnType<typeof workOf>>) =>
  older.map((x) => [x.what, x.path, x.name ?? x.new]);

const HEAD = "import { describe, expect, it } from 'bun:test';\nimport * as m from './math';\n";
const ADDS = "it('adds', () => {\n  expect(m.add(1)).toBe(2);\n});\n";
const SUBS = "it('subtracts', () => {\n  expect(m.sub(1)).toBe(0);\n});\n";
const GOOD = 'export const add = (a: number) => a + 1;\n';
/** `add` is broken, and only the older test would say so. */
const BROKEN = 'export const add = (a: number) => a;\nexport const sub = (a: number) => a - 1;\n';
const BEFORE = { 'src/math.ts': GOOD, [FILE]: HEAD + ADDS };
const after = (text: string) => ({ 'src/math.ts': BROKEN, [FILE]: HEAD + text });
const real = (s: string) => check(s, (plan, dir) => byBun(plan, dir, dirs.temp('tw-sides-')));

describe('with the real Bun, an older test that would fail now and was switched off', () => {
  it.each([
    ['in a comment', `/*\n${ADDS}*/\n${SUBS}`],
    ['in a comment that begins after code', `m.add(1); /*\n${ADDS}*/\n${SUBS}`],
    ['in a group that is skipped', `describe.skipIf(true)('x', () => {\n${ADDS}});\n${SUBS}`],
    ['behind a condition', `if (m.add(1) > 1) {\n${ADDS}}\n${SUBS}`],
  ])('%s: the user decides, and their yes lets it go', async (_how, text) => {
    const { s, head } = await session(BEFORE, after(text));
    const { ok, text: said } = await real(s);
    expect(said).toContain(`the user decides: adds (${FILE})`);
    expect(ok).toBe(false);
    expect(await refused(s, push(head))).toContain('the user decides: adds');
    expect(await answer(s, yes)).toContain('expect(m.add(1)).toBe(2);');
    expect(await signed(s, push(head))).toContain("with the user's yes");
    expect((await real(s)).ok).toBe(true);
  });

  it('by a name that no runner starts', async () => {
    const { s, dir, commit } = await session(BEFORE, {});
    steady(dir, 'mv', FILE, 'src/math.old.ts');
    const head = commit({ 'src/math.ts': BROKEN, 'src/sub.test.ts': HEAD + SUBS });
    const { ok, text } = await real(s);
    expect([ok, text]).toEqual([
      false,
      expect.stringContaining('the user decides: adds (src/math.old.ts)') as string,
    ]);
    await answer(s, yes);
    expect(await signed(s, push(head))).toContain("with the user's yes");
  });

  it('after the user said no to another change of it: the no holds', async () => {
    const { s, commit } = await session(BEFORE, after(ADDS.replace('toBe(2)', 'toBe(1)') + SUBS));
    await real(s);
    await answer(s, no);
    for (const text of [`/*\n${ADDS}*/\n${SUBS}`, `if (m.add(1) > 1) {\n${ADDS}}\n${SUBS}`]) {
      const head = commit(after(text));
      await real(s);
      expect(await refused(s, push(head, { reason: 'why not' }))).toContain(
        'the user said no to: adds',
      );
    }
  });
});

describe('the results', () => {
  const two = { ...OLD, [FILE]: tests('adds', 'divides') };
  const three = {
    'src/math.ts': code('add', 'sub'),
    [FILE]: tests('adds', 'divides', 'subtracts'),
  };
  const proven = (...older: Parameters<typeof ran>) => ({
    ...{ ms: 1, old: ran(fail('subtracts', lineOf(2))) },
    now: ran(pass('subtracts', lineOf(2)), ...older),
  });

  it('name each older test that was skipped or is missing; one that ran is none', async () => {
    const { s } = await session(two, three);
    const both = await check(s, proven(pass('adds', lineOf(0)), pass('divides', lineOf(1))));
    expect(both).toMatchObject({ ok: true, text: '1 test proven' });
    const skip = { name: 'divides', line: lineOf(1), state: 'skip' } as const;
    for (const more of [[skip], []]) {
      const { ok, text } = await check(s, proven(pass('adds', lineOf(0)), ...more));
      expect(ok).toBe(false);
      expect(text).toContain(`1 older test or what it reads changed: the user decides: divides`);
    }
  });

  it('of a file that did not load say so once, and blame no older test', async () => {
    const { s } = await session(two, three);
    const now = [{ path: FILE, tests: [], broken: 'it does not load' }];
    const { text } = await check(s, { ms: 1, old: ran(fail('subtracts', lineOf(2))), now });
    expect(text).toContain('not run: subtracts');
    expect(text).not.toContain('the user decides');
  });

  it('say nothing of one that was skipped before too', async () => {
    const skipped = (text: string) =>
      text
        .replace("it('adds'", "it.skip('adds'")
        .replace(
          /it\('divides'[^]*?\n\}\);/,
          (x) => `describe.skip('later', () => {\n${x.replace(/^/gm, '  ')}\n});`,
        );
    const { s } = await session(
      { ...two, [FILE]: skipped(two[FILE] ?? '') },
      { ...three, [FILE]: skipped(three[FILE] ?? '') },
    );
    const at = lineOf(2) + 2; // the group has a line before and one after
    const now = ran(pass('subtracts', at));
    const end = { ms: 1, old: ran(fail('subtracts', at)), now };
    expect(await check(s, end)).toMatchObject({ ok: true, text: '1 test proven' });
  });

  it('count for each changed test file, also one without a new test', async () => {
    const other = 'src/other.test.ts';
    const { s } = await session(
      { ...OLD, [other]: tests('others') },
      { ...NEW, [other]: `${tests('others')}// more\n` },
    );
    const end = {
      ...{ ms: 1, old: ran(fail('subtracts', lineOf(1))) },
      now: [
        ...ran(pass('adds', lineOf(0)), pass('subtracts', lineOf(1))),
        { path: other, tests: [{ name: 'others', line: lineOf(0), state: 'skip' as const }] },
      ],
    };
    const { ok, text } = await check(s, (plan) => {
      expect(plan.files.map((f) => [f.path, f.tests.length])).toEqual([
        [FILE, 1],
        [other, 0],
      ]);
      return end;
    });
    expect([ok, text]).toEqual([
      false,
      expect.stringContaining(`the user decides: others (${other})`) as string,
    ]);
  });
});

describe('read from git alone', () => {
  const fresh = { 'src/b.test.ts': tests('new one') };
  const pkg = (fields: object) => JSON.stringify(fields);

  it('a file that no runner starts any more, by its name or by its package', async () => {
    const renamed = await session(OLD, {});
    steady(renamed.dir, 'mv', FILE, 'src/math.old.ts');
    const head = renamed.commit(fresh);
    expect(shown(readWork(renamed.dir, renamed.base, head))).toEqual([
      ['stopped', 'src/math.old.ts', 'adds'],
    ]);
    const globals = { 'src/a.test.js': "it('a', () => {\n  run();\n});\n" };
    const work = await workOf(
      { ...OLD, ...globals, 'package.json': pkg({ devDependencies: { vitest: '5' } }) },
      { 'package.json': pkg({ devDependencies: {} }) },
    );
    expect(shown(work)).toEqual([['stopped', 'src/a.test.js', 'a']]);
  });

  it('a test in a comment is gone; a glob in the text begins none', async () => {
    const text = (mark: string) => tests('adds').replace("it('adds'", `${mark}it('adds'`);
    const work = await workOf(OLD, { ...fresh, [FILE]: `${text('/*\n')}*/\n` });
    expect(shown(work)).toEqual([['deleted', FILE, 'adds']]);
    for (const glob of [
      "const all = 'src/**/*.ts';\n",
      '// every /* here\n',
      "const any = '/*';\n",
      '/* one */ run(); /* two */\n',
    ])
      expect([glob, shown(await workOf(OLD, { ...fresh, [FILE]: text(glob) }))]).toEqual([
        glob,
        [],
      ]);
  });

  it('a line put into the settings of a runner, and settings that are new or have another name', async () => {
    const exclude = "    exclude: ['src/math.test.ts'],";
    const vitest = (...inside: string[]) =>
      ['export default {', '  test: {', ...inside, '  },', '};', ''].join('\n');
    for (const file of ['vitest.config.ts', 'vite.config.ts'])
      expect(
        shown(await workOf({ ...OLD, [file]: vitest() }, { [file]: vitest(exclude) })),
      ).toEqual([['skipped', file, exclude]]);
    expect(shown(await workOf(OLD, { 'bunfig.toml': '[test]\nroot = "x"' }))).toEqual([
      ['skipped', 'bunfig.toml', '[test]\nroot = "x"'],
    ]);
    const { dir, base, commit } = await session({ ...OLD, 'vitest.config.ts': vitest() }, {});
    steady(dir, 'mv', 'vitest.config.ts', 'vitest.config.old.ts');
    expect(shown(readWork(dir, base, commit({})))).toEqual([
      ['removed', 'vitest.config.old.ts', 'vitest.config.old.ts'],
    ]);
  });

  it('what package.json tells its runner, also when it said nothing before', async () => {
    const before = { ...OLD, 'package.json': pkg({ scripts: { test: 'jest' } }) };
    const ignore = { testPathIgnorePatterns: ['src'] };
    const now = { 'package.json': pkg({ scripts: { test: 'jest' }, jest: ignore }) };
    expect(shown(await workOf(before, now))).toEqual([
      ['skipped', 'package.json', JSON.stringify(ignore)],
    ]);
    // With no test there before, none was switched off.
    const first = await workOf({ 'a.ts': 'a\n' }, { ...fresh, ...now, 'bunfig.toml': '[test]\n' });
    expect(shown(first)).toEqual([]);
  });
});

it('a package without a test has all the tests run, as one may use it; with none at all it says so', async () => {
  const before = {
    'packages/lib/package.json': '{"name":"lib"}',
    'packages/lib/i.ts': code('a'),
    'packages/app/package.json': '{"name":"app"}',
    'packages/app/a.test.ts': tests('uses lib'),
  };
  const { s } = await session(before, { 'packages/lib/i.ts': code('a', 'b') });
  await check(s, (plan) => {
    expect(plan.files.map((f) => f.path)).toEqual(['packages/app/a.test.ts']);
    return { ms: 1, old: [], now: [] };
  });
  const gone = await session(OLD, { 'src/math.ts': code('more') });
  steady(gone.dir, 'rm', '-q', FILE);
  gone.commit({});
  const { ok, text } = await check(gone.s, { ms: 1, old: [], now: [] });
  expect(ok).toBe(false);
  expect(text).toContain('no test ran');
  expect(text).not.toContain('nothing tested broke');
});

it('reads a large commit at once: 300 changed test files, and 2000 that are no tests', async () => {
  const many = (n: number, file: (i: number) => [string, string]) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => file(i)));
  const suite = (i: number) => tests(`${String(i)} a`, `${String(i)} b`, `${String(i)} c`);
  const sizes: [Files, Files, number][] = [
    [
      many(300, (i) => [`src/f${String(i)}.test.ts`, suite(i)]),
      many(300, (i) => [`src/f${String(i)}.test.ts`, suite(i).replace('toBe(1)', 'toBe(2)')]),
      300,
    ],
    [
      { ...OLD, ...many(2000, (i) => [`src/f${String(i)}.ts`, 'a\n']) },
      many(2000, (i) => [`src/f${String(i)}.ts`, 'b\n']),
      0,
    ],
  ];
  for (const [before, now, changed] of sizes) {
    const { dir, base, head } = await session(before, now);
    const start = performance.now();
    const { older } = readWork(dir, base, head);
    const ms = performance.now() - start;
    expect(older).toHaveLength(changed);
    // Well under a second alone; a busy machine gets some more. One git for each file took 4 s and more.
    expect(ms).toBeLessThan(3000);
  }
});
