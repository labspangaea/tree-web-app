/**
 * The `red` chain: what the app asks to have run for `tw red`, and its verdict on what comes back. The
 * tests themselves are not run here: each report is one the agent part could send.
 */
import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RedEnd, RedResult } from '../shared/red';
import { field } from '../shared/narrow';
import { helpText, parseArgs } from '../shared/verbs';
import { asking, red, refusal } from './door.suite';
import { FILE, NEW, OLD, code, fail, lineOf, pass, ran, redSession, steady, tests } from './redkit';
import { stubbed } from './stubbed';
import { git, write } from './testkit';

setDefaultTimeout(20_000);
const { dirs, root, stub, clean } = stubbed();
afterAll(clean);

const session = (before: Record<string, string>, after: Record<string, string>) =>
  redSession({ root, dirs }, before, after);
const NOW = ran(pass('adds', lineOf(0)), pass('subtracts', lineOf(1)));
/** The report of a run where the new test of `NEW` did `old` on the old code. */
const before = (old: RedResult): RedEnd => ({ ms: 5, old: ran(old), now: NOW });
/** What the run says of each test, and of the whole. */
const said = (run: Awaited<ReturnType<typeof red>>) => {
  const list = field(run.output, 'tests') as { name: string; state: string }[];
  const { level, text } = field(run.output, 'result') as { level: string; text: string };
  return { ok: run.ok, level, text, tests: list.map((t) => [t.name, t.state]) };
};

describe('a new test', () => {
  it('that fails on the old code and passes now is proven, and the record says of what', async () => {
    const { s, dir, base, head } = await session(OLD, NEW);
    const run = await red(root, s, 'app', (plan, cwd) => {
      expect(cwd).toBe(realpathSync(dir));
      expect(plan).toEqual({
        ...{ base, commit: head, carry: [FILE] },
        files: [
          { path: FILE, runner: 'bun', cwd: '', tests: [{ name: 'subtracts', line: lineOf(1) }] },
        ],
      });
      return before(fail('subtracts', lineOf(1)));
    });
    expect(said(run)).toEqual({
      ...{ ok: true, level: 'success', text: '1 test proven' },
      tests: [['subtracts', 'proven']],
    });
    const tree = git(dir, 'rev-parse', 'HEAD^{tree}');
    expect(run).toMatchObject({
      input: { repo: 'app' },
      output: { repo: 'app', commit: head, tree, base, branch: 'origin/main', older: [] },
    });
  });

  it('that passes on the old code too is named, and the run is ✗', async () => {
    const { s } = await session(OLD, NEW);
    const run = said(await red(root, s, 'app', () => before(pass('subtracts', lineOf(1)))));
    expect(run).toMatchObject({
      ok: false,
      level: 'error',
      tests: [['subtracts', 'passes-before']],
    });
    expect(run.text).toContain(`passes on the old code: subtracts (${FILE})`);
  });

  it('that fails there for what is not there yet counts, as weaker proof with its first line', async () => {
    const { s } = await session(OLD, NEW);
    const why = 'SyntaxError: Export named sub not found';
    const unloaded: RedEnd = { ms: 5, old: [{ path: FILE, tests: [], broken: why }], now: NOW };
    const thrown = before(fail('subtracts', lineOf(1), { expected: undefined, said: why }));
    for (const end of [unloaded, thrown]) {
      const run = await red(root, s, 'app', () => end);
      expect(said(run)).toMatchObject({ ok: true, level: 'warning' });
      expect(said(run).text).toContain('weaker proof');
      expect(field(run.output, 'tests')).toMatchObject([{ state: 'weaker', said: why }]);
    }
  });

  it('that fails now, was skipped, or is missing in the report is ✗, whatever it did before', async () => {
    const { s } = await session(OLD, NEW);
    const old = ran(fail('subtracts', lineOf(1)));
    const state = async (now: RedEnd & { now: unknown }) =>
      said(await red(root, s, 'app', () => now));
    const end = (now: ReturnType<typeof ran>) => ({ ms: 5, old, now });
    expect(await state(end(ran(fail('subtracts', lineOf(1)))))).toMatchObject({
      ...{ ok: false, level: 'error', tests: [['subtracts', 'fails']] },
    });
    for (const now of [
      ran({ name: 'subtracts', line: lineOf(1), state: 'skip' }),
      ran(pass('adds', lineOf(0))),
      [],
      [{ path: FILE, tests: [], broken: 'it does not load' }],
    ])
      expect(await state(end(now))).toMatchObject({
        ...{ ok: false, level: 'error', tests: [['subtracts', 'not-run']] },
      });
    expect(said(await red(root, s, 'app', () => ({ ms: 5, old: [], now: NOW })))).toMatchObject({
      ...{ ok: false, tests: [['subtracts', 'not-run']] },
    });
  });

  it('of a table is proven by one row that fails before, and needs every row to pass now', async () => {
    const { s } = await session(OLD, NEW);
    const at = lineOf(1);
    const rows = (...results: RedResult[]) => ran(pass('adds', lineOf(0)), ...results);
    const one = ran(pass('row 1', at), fail('row 2', at));
    const good = { ms: 5, old: one, now: rows(pass('row 1', at), pass('row 2', at)) };
    expect(said(await red(root, s, 'app', () => good)).tests).toEqual([['subtracts', 'proven']]);
    const bad = { ms: 5, old: one, now: one };
    expect(said(await red(root, s, 'app', () => bad)).tests).toEqual([['subtracts', 'fails']]);
  });

  it('of Go is found by its name, with its parts', async () => {
    const go = (...names: string[]) =>
      ['package a', ...names.map((n) => `func ${n}(t *testing.T) {\n\trun(t)\n}`), ''].join('\n');
    const { s } = await session(
      { 'go.mod': 'module demo\n', 'a_test.go': go('TestA') },
      { 'a_test.go': go('TestA', 'TestAB') },
    );
    const results = (state: 'pass' | 'fail', name = 'TestAB/part') => [
      { path: 'a_test.go', tests: [{ name, state, ...(state === 'fail' && { expected: true }) }] },
    ];
    const end = { ms: 5, old: results('fail'), now: results('pass') } as RedEnd;
    expect(said(await red(root, s, 'app', () => end)).tests).toEqual([['TestAB', 'proven']]);
    const other = { ...end, old: results('fail', 'TestABC') } as RedEnd;
    expect(said(await red(root, s, 'app', () => other)).tests).toEqual([['TestAB', 'not-run']]);
  });
});

describe('a test for what was there already', () => {
  it('is right to pass on the old code with a reason, which stays with the result', async () => {
    const { s } = await session(OLD, NEW);
    const why = 'sub was never tested';
    const run = await red(root, s, 'app', () => before(pass('subtracts', lineOf(1))), why);
    expect(said(run)).toMatchObject({ ok: true, tests: [['subtracts', 'kept']] });
    expect(run).toMatchObject({ input: { keeps: why }, output: { keeps: why } });
    const failing = { ms: 5, old: ran(), now: ran(fail('subtracts', lineOf(1))) };
    expect((await red(root, s, 'app', () => failing, why)).ok).toBe(false);
  });

  it('with a reason the guard holds does not start', async () => {
    const { s } = await session(OLD, NEW);
    const run = red(root, s, 'app', () => before(pass('subtracts', lineOf(1))), 'HOLD-ME');
    expect(await refusal(run)).toMatchObject({ code: 'held', exit: 1 });
    expect(holdsRed(s)).toBe(false);
  });
});
/** Whether a record of a `red` is among the runs of `s`. */
const holdsRed = (s: string) =>
  readdirSync(join(root, s, 'runs')).some((f) =>
    readFileSync(join(root, s, 'runs', f), 'utf8').includes('"chain": "red"'),
  );

describe('the older tests', () => {
  const ALONE = { 'src/math.ts': code('add', 'sub') };

  it('of a clean-up without a new test have to be green, and the run says what that proves', async () => {
    const { s } = await session(OLD, ALONE);
    const green = await red(root, s, 'app', (plan) => {
      expect(plan.files).toEqual([{ path: FILE, runner: 'bun', cwd: '', tests: [] }]);
      return { ms: 5, old: [], now: ran(pass('adds', lineOf(0))) };
    });
    expect(said(green)).toMatchObject({ ok: true, level: 'warning', tests: [] });
    expect(said(green).text).toContain('no new test: this shows only that nothing tested broke');
    const broken: RedEnd[] = [
      { ms: 5, old: [], now: ran(fail('adds', lineOf(0))) },
      { ms: 5, old: [], now: [{ path: FILE, tests: [], broken: 'it does not load' }] },
      { ms: 5, old: [], now: [{ ...ran(pass('adds', lineOf(0)))[0]!, broken: 'it threw' }] },
      { ms: 5, old: [], now: ran() },
      { ms: 5, old: [], now: [] },
    ];
    for (const end of broken) {
      const run = said(await red(root, s, 'app', () => end));
      expect(run).toMatchObject({ ok: false, level: 'error' });
      expect(run.text).toContain('fails now: ');
    }
  });

  it('that changed are kept old and new for the user to decide, so the run is not ✓', async () => {
    const two = { ...OLD, [FILE]: tests('adds', 'subtracts') };
    const { s } = await session(two, { ...ALONE, [FILE]: tests('subtracts') });
    const green = { ms: 5, old: [], now: ran(pass('subtracts', lineOf(0))) };
    const run = await red(root, s, 'app', () => green);
    expect(said(run)).toMatchObject({ ok: false, level: 'warning' });
    expect(field(run.output, 'older')).toEqual([
      {
        ...{ what: 'deleted', path: FILE, name: 'adds', new: '' },
        old: "it('adds', () => {\n  expect(1).toBe(1);\n});",
      },
    ]);
    expect(said(run).text).toContain('1 older test or what it reads changed: the user decides');
  });

  it('that fail beside a new one that is proven make the run ✗', async () => {
    const { s } = await session(OLD, NEW);
    const now = ran(fail('adds', lineOf(0)), pass('subtracts', lineOf(1)));
    const end = { ms: 5, old: ran(fail('subtracts', lineOf(1))), now };
    const run = await red(root, s, 'app', () => end);
    expect(said(run)).toMatchObject({ ok: false, tests: [['subtracts', 'proven']] });
    expect(said(run).text).toContain(`fails now: adds (${FILE})`);
  });
});

describe('what the run says', () => {
  it('nothing was proven, where no runner is known or no code changed', async () => {
    const { s } = await session(OLD, { 'README.md': 'new\n' });
    const run = await red(root, s, 'app', (plan) => {
      expect(plan.files).toEqual([]);
      return { ms: 0, old: [], now: [] };
    });
    expect(said(run)).toMatchObject({
      ...{ ok: true, level: 'warning', text: 'nothing was proven: no code was changed' },
    });
  });

  it('that work which is not committed was not checked', async () => {
    const { s, dir } = await session(OLD, NEW);
    write(dir, { 'src/more.ts': code('more') });
    const run = said(await red(root, s, 'app', () => before(fail('subtracts', lineOf(1)))));
    expect(run).toMatchObject({ ok: true, level: 'warning' });
    expect(run.text).toContain('uncommitted work was not checked');
  });

  it('only what the guard lets through, of a test’s name, its output and its text', async () => {
    const { s } = await session(OLD, {
      [FILE]: tests('HOLD-ME').replace('toBe(1)', 'toBe(2)'),
    });
    const end = before(fail('x', lineOf(0), { said: 'HOLD-ME too' }));
    const run = await red(root, s, 'app', () => ({ ...end, now: ran(pass('x', lineOf(0))) }));
    expect(said(run).tests).toEqual([
      [expect.stringMatching(/^\[held by the guard: /) as string, 'proven'],
    ]);
    expect(JSON.stringify(run)).not.toContain('HOLD-ME');
  });

  it('nor the name that a file of the tests had before', async () => {
    const helper = ['one();', 'two();', 'three();', 'four();', ''].join('\n');
    const from = 'tests/HOLD-ME.ts';
    const { s, dir, commit } = await session({ ...OLD, [from]: helper }, {});
    steady(dir, 'mv', from, 'tests/helper.ts');
    commit({ 'tests/helper.ts': helper.replace('two();\n', '') });
    const green = { ms: 5, old: [], now: ran(pass('adds', lineOf(0))) };
    const run = await red(root, s, 'app', () => green);
    expect(field(run.output, 'older')).toMatchObject([{ path: 'tests/helper.ts', old: 'two();' }]);
    expect(JSON.stringify(run)).not.toContain('HOLD-ME');
  });
});

describe('a report', () => {
  it('of a file the app did not ask for, or of another shape, is refused and changes nothing', async () => {
    const { s } = await session(OLD, NEW);
    const good = before(fail('subtracts', lineOf(1)));
    await asking(root, async (ask) => {
      const begun = await ask(`/api/s/${s}/runs`, { chain: 'red', repo: 'app', pid: process.pid });
      const report = `/api/s/${s}/runs/${String(field(begun, 'run'))}/report` as const;
      const long = 'x'.repeat(5000);
      for (const end of [
        {},
        { ms: 5, old: [], now: [{ path: 'src/other.test.ts', tests: [] }] },
        { ms: 5, old: [{ path: '../a.test.ts', tests: [] }], now: [] },
        { ms: 5, old: ran(fail('a\nb', 1)), now: [] },
        { ms: 5, old: ran(fail(long, 1)), now: [] },
        { ms: 5, old: ran(fail('a', 1, { said: long })), now: [] },
        { ms: 5, old: [{ path: FILE, tests: [{ name: 'a', line: 1, state: 'proven' }] }], now: [] },
        { ...good, verdict: 'proven' },
      ])
        expect(await refusal(ask(report, { seq: 1, end }))).toMatchObject({ code: 'usage' });
      const done = await ask(report, { seq: 1, log: 'ran\n', end: good });
      expect(done).toMatchObject({ ok: true });
      expect(await ask(report, { seq: 1, end: good })).toEqual(done);
      const pane = readFileSync(join(root, s, String(field(begun, 'pane'))), 'utf8');
      expect(pane).toMatch(/^\$ tw red app\n.*\nran\n$/);
    });
  });

  it('with a secret in its log that only gitleaks knows: it is taken out at the end', async () => {
    const { s } = await session(OLD, NEW);
    const gitleaks = join(stub, 'gitleaks');
    const was = readFileSync(gitleaks, 'utf8');
    const told = 'only gitleaks knows this';
    writeFileSync(
      gitleaks,
      `#!/bin/sh\nif grep -q "${told}"; then echo '[{"RuleID":"stub","Secret":"${told}"}]'; else echo '[]'; fi\n`,
    );
    try {
      await asking(root, async (ask) => {
        const begun = await ask(`/api/s/${s}/runs`, {
          chain: 'red',
          repo: 'app',
          pid: process.pid,
        });
        const report = `/api/s/${s}/runs/${String(field(begun, 'run'))}/report` as const;
        const end = before(fail('subtracts', lineOf(1)));
        expect(await ask(report, { seq: 1, log: `key ${told}\n`, end })).toMatchObject({
          ok: true,
        });
        const pane = readFileSync(join(root, s, String(field(begun, 'pane'))), 'utf8');
        expect(pane).toContain('key ');
        expect(pane).not.toContain(told);
      });
    } finally {
      writeFileSync(gitleaks, was);
    }
  });

  it('that the tests could not be run ends it ✗ with why', async () => {
    const { s } = await session(OLD, NEW);
    const run = await red(root, s, 'app', () => ({ failed: 'no space left' }));
    expect(run).toMatchObject({ ok: false, output: null, steps: [{ note: 'no space left' }] });
  });
});

describe('what cannot start', () => {
  it('an unknown repo, one without a base, and a second check of the same repo', async () => {
    const { s, dir } = await session(OLD, NEW);
    await asking(root, async (ask) => {
      const start = (repo: string) =>
        ask(`/api/s/${s}/runs`, { chain: 'red', repo, pid: process.pid });
      expect(await refusal(start('api'))).toMatchObject({ code: 'usage', exit: 2 });
      await start('app');
      expect(await refusal(start('app'))).toMatchObject({ code: 'busy', exit: 3 });
    });
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    const refused = await refusal(red(root, s, 'app', () => ({ failed: '' })));
    expect(refused.exit).toBe(1);
    expect(refused.message).toMatch(/no branch of its remote is here yet.*fetch origin/s);
  });
});

describe('tw red', () => {
  it('is among the verbs, takes a reason for tests that pass before, and no other flag of a run', () => {
    expect(helpText('')).toMatch(/^ {2}red .*old code/m);
    expect(helpText('red')).toContain('tw red <s> <repo>\n');
    expect(helpText('red')).toContain('--keeps "<why>"');
    const { pos, values } = parseArgs([
      'red',
      'a-1',
      'app',
      '--keeps',
      'never tested',
      '--minutes=5',
    ]);
    expect([pos, values.get('keeps'), values.get('minutes')]).toEqual([
      ...[['red', 'a-1', 'app'], ['never tested'], ['5']],
    ]);
    expect(() => parseArgs(['red', 'a-1', 'app', '--reason', 'x'])).toThrow(
      'unknown flag --reason',
    );
  });

  it('a push is no free-text action in the help of tw ask', () => {
    expect(helpText('ask')).toContain('--action mr|comment|close|other');
    expect(helpText('ask')).not.toContain('push|');
  });
});
