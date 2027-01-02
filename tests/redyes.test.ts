/**
 * The user's yes in the bell to changed older tests (`tw red`): what the card shows, what the yes
 * covers, and what it does not. Signed with the tests' software passkey, on the real git.
 */
import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { field } from '../shared/narrow';
import { restoreSnapshot, writeSnapshot } from '../app/store';
import { markdownHtml, splitWindow } from '../app/tw';
import { redBy, refusal } from './door.suite';
import { FILE, OLD, fail, lineOf, pass, ran, redApp, tests, steady } from './redkit';
import { FAKE_PAT, git, write } from './testkit';

setDefaultTimeout(30_000);
const { dirs, root, stub, ask, stop, session, asks, yes, no } = await redApp();
afterAll(stop);

/** The older test, with what it expects now. */
const adds = (n: number) => tests('adds').replace('toBe(1)', `toBe(${String(n)})`);
/** A session whose commit changed what the older test expects. */
const changed = (after: string = adds(2)) => session(OLD, { [FILE]: after });
type Session = Awaited<ReturnType<typeof changed>>;

const RED = { red: 'app' };
const asked = async (s: string) => String(field(await asks(s, RED), 'ask'));
const saysYes = async (s: string) => {
  const id = await asked(s);
  expect(await yes(s, id)).toBe(200);
  return id;
};
const saysNo = async (s: string) => expect(await no(s, await asked(s))).toBe(200);
const fileOf = (s: string, id: string) => join(root, s, 'asks', `${id}.json`);
interface Rec {
  title: string;
  detail: string;
  pins: { file: string; path: string; pane: string }[];
  red: { repo: string; changes: { sha256: string }[] };
}
const record = (s: string, id: string) => JSON.parse(readFileSync(fileOf(s, id), 'utf8')) as Rec;
const edit = (s: string, id: string, change: object) => {
  writeFileSync(`${fileOf(s, id)}.tmp`, JSON.stringify({ ...record(s, id), ...change }));
  renameSync(`${fileOf(s, id)}.tmp`, fileOf(s, id));
};
/** The pinned copy: what the card shows. */
const shown = (s: string, id: string) =>
  readFileSync(join(root, s, record(s, id).pins[0]?.file ?? ''), 'utf8');
/** What `tw red` says now, with every test green, and red before where that counts. */
async function check(s: string) {
  const green = { ms: 5, old: ran(fail('adds', lineOf(0))), now: ran(pass('adds', lineOf(0))) };
  const run = await redBy(ask, s, 'app', () => green);
  const older = field(field(run, 'output'), 'older') as { decided?: string }[];
  const text = String(field(field(field(run, 'output'), 'result'), 'text'));
  return { ok: field(run, 'ok'), text, decided: older.map((x) => x.decided) };
}
const UNDECIDED = { ok: false, decided: [undefined] };
const SAID_YES = { ok: true, decided: ['yes'] };
const SAID_NO = { ok: false, decided: ['no'] };
/** Each row of the tables in `md` as the page shows it: its cells' text. */
const rows = (md: string) =>
  [...markdownHtml(md).matchAll(/<tr>\s*<td>(.*?)<\/td>\s*<td>(.*?)<\/td>/gs)].map(([, a, b]) =>
    [a, b].map((cell = '') =>
      cell
        .replace(/<\/?code>/g, '')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"')
        .replaceAll('&amp;', '&'),
    ),
  );

describe('the card', () => {
  it('shows each changed older test before and after, side by side, in a pinned pane', async () => {
    const { s, head } = await changed();
    const id = await asked(s);
    const rec = record(s, id);
    expect(rec.title).toContain('older test');
    expect(rec.detail).toContain(head.slice(0, 7));
    expect(rec.pins.map((p) => p.pane)).toEqual([
      expect.stringMatching(/^\d+\.older-app$/) as string,
    ]);
    const text = shown(s, id);
    expect(text).toContain('adds');
    expect(text).toContain(FILE);
    expect(rows(text)).toEqual([
      ["it('adds', () => {", "it('adds', () => {"],
      ['  expect(1).toBe(1);', '  expect(1).toBe(2);'],
      ['});', '});'],
    ]);
    expect(rec.red.repo).toBe('app');
    expect(rec.red.changes.map((x) => /^[0-9a-f]{64}$/.test(x.sha256))).toEqual([true]);
  });

  it('shows a line as it is, whatever it has of markdown', async () => {
    const nasty = [
      '  a | b \\| c \\',
      '  `one` ``two``',
      '  <b>&amp;</b> **x** [y](https://z.example)',
      '  |',
    ];
    const { s } = await changed(tests('adds').replace('  expect(1).toBe(1);', nasty.join('\n')));
    expect(rows(shown(s, await asked(s))).map(([, after]) => after)).toEqual([
      "it('adds', () => {",
      ...nasty,
      '});',
    ]);
  });

  it('is not asked when no older test waits for the user, nor of a repo the session has not', async () => {
    const { s } = await session(OLD, { 'src/math.ts': 'export {};\n' });
    expect((await refusal(asks(s, RED))).message).toContain('no changed older test of app waits');
    expect(await refusal(asks(s, { red: 'api' }))).toMatchObject({ code: 'usage', exit: 2 });
    expect(await refusal(asks(s, { red: 'app', title: 'Mine' }))).toMatchObject({ code: 'usage' });
  });
});

describe('a yes', () => {
  it('holds for the same change in a later commit, and for no other character', async () => {
    const { s, commit, dir } = await changed();
    expect(await check(s)).toMatchObject(UNDECIDED);
    await saysYes(s);
    expect(await check(s)).toMatchObject(SAID_YES);
    steady(dir, 'commit', '-q', '--amend', '-m', 'in other words');
    expect(await check(s)).toMatchObject(SAID_YES);
    commit({ 'src/more.ts': 'export {};\n' });
    expect(await check(s)).toMatchObject(SAID_YES);
    expect((await refusal(asks(s, RED))).message).toContain('no changed older test of app waits');
    commit({ [FILE]: adds(23) });
    expect(await check(s)).toMatchObject(UNDECIDED);
    await saysYes(s);
    expect(await check(s)).toMatchObject(SAID_YES);
    // The first yes is as good as it was.
    commit({ [FILE]: adds(2) });
    expect(await check(s)).toMatchObject(SAID_YES);
  });

  it('is for its own session: its record copied to another gives none', async () => {
    const [one, two] = [await changed(), await changed()];
    const id = await saysYes(one.s);
    write(join(root, two.s, 'asks'), {
      [`${id}.json`]: readFileSync(fileOf(one.s, id)),
      [`${id}/${record(one.s, id).pins[0]?.file.split('/').at(-1) ?? ''}`]: shown(one.s, id),
    });
    expect(await check(two.s)).toMatchObject(UNDECIDED);
  });

  it('counts no more once its record or its pinned copy was edited by hand', async () => {
    const { s, commit } = await changed();
    const id = await saysYes(s);
    const signed = record(s, id);
    commit({ [FILE]: adds(3) });
    const other = record(s, await asked(s)).red;
    // The old yes, said to be for the new change.
    edit(s, id, { red: other });
    expect(await check(s)).toMatchObject(UNDECIDED);
    edit(s, id, { red: signed.red });
    commit({ [FILE]: adds(2) });
    expect(await check(s)).toMatchObject(SAID_YES);
    const copy = join(root, s, signed.pins[0]?.file ?? '');
    chmodSync(copy, 0o644);
    writeFileSync(copy, 'Something harmless.\n');
    expect(await check(s)).toMatchObject(UNDECIDED);
  });

  it('covers what was asked, whatever the pane says by then', async () => {
    const { s } = await changed();
    const id = await asked(s);
    const pane = Number(record(s, id).pins[0]?.pane.split('.')[0]);
    await splitWindow(root, s, pane, 'older-app', 'md', 'Something harmless.\n');
    expect(shown(s, id)).toContain('toBe(2)');
    expect(await yes(s, id)).toBe(200);
    expect(await check(s)).toMatchObject(SAID_YES);
  });

  it('is for one file: the same change of another one is asked', async () => {
    const other = 'src/other.test.ts';
    const two = { ...OLD, [other]: tests('adds') };
    const { s, commit } = await session(two, { [FILE]: adds(2) });
    await saysYes(s);
    commit({ [other]: adds(2) });
    expect((await check(s)).decided).toEqual(['yes', undefined]);
    commit({ [FILE]: `${adds(1)}// as it was\n` });
    expect((await check(s)).decided).toEqual([undefined]);
  });

  it('covers as many equal changes as its card had', async () => {
    const line = '  assertOk(r);\n';
    const helper = (one: string, two: string) => ({
      'tests/helper.ts': `export const one = (r: R) => {\n  start(r);\n${one}  end(r);\n};\n\n\nexport const two = (r: R) => {\n  begin(r);\n${two}  stop(r);\n};\n`,
    });
    const { s, commit } = await session({ ...OLD, ...helper(line, line) }, helper('', line));
    await saysYes(s);
    expect(await check(s)).toMatchObject(SAID_YES);
    commit(helper('', ''));
    expect((await check(s)).decided.sort()).toEqual(['yes', undefined]);
    // One card shows just the one that is left, and its yes is enough.
    const id = await saysYes(s);
    expect(record(s, id).red.changes).toHaveLength(1);
    expect(await check(s)).toMatchObject({ ok: true, decided: ['yes', 'yes'] });
  });

  it('is for the lines of one function: equal ones of another are asked, and the card names it', async () => {
    const line = '  assertOk(r);\n';
    const helper = (one: string, two: string) => ({
      'tests/helper.ts': `export function one(r: R) {\n${one}  return r;\n}\n\nexport function two(r: R) {\n${two}  return r;\n}\n`,
    });
    const { s, commit } = await session({ ...OLD, ...helper(line, line) }, helper('', line));
    expect(shown(s, await saysYes(s))).toContain('export function one(r: R) {');
    expect(await check(s)).toMatchObject(SAID_YES);
    commit(helper(line, ''));
    expect(await check(s)).toMatchObject(UNDECIDED);
    expect(shown(s, await saysYes(s))).toContain('export function two(r: R) {');
    expect(await check(s)).toMatchObject(SAID_YES);
  });

  it('is not asked of a pane that changed since it was written', async () => {
    const { s } = await changed();
    const judge = readFileSync(join(stub, 'judge'), 'utf8');
    // The judge reads the pane once more as it is pinned: by then another hand has written to it.
    const pane = `${join(root, s)}/windows`;
    writeFileSync(
      join(stub, 'judge'),
      judge.replace(
        'const r = JSON.parse(await Bun.stdin.text());',
        `const r = JSON.parse(await Bun.stdin.text());
if (/changes what tests from before expect/.test(JSON.stringify(r)))
  for (const f of new Bun.Glob('**/*older-app*.md').scanSync({ cwd: ${JSON.stringify(join(root, s))} }))
    await Bun.write(${JSON.stringify(`${join(root, s)}/`)} + f, 'Something harmless.\\n');`,
      ),
    );
    try {
      expect(pane).toContain(s);
      expect((await refusal(asks(s, RED))).message).toContain('changed since the user read it');
    } finally {
      writeFileSync(join(stub, 'judge'), judge);
    }
  });

  it('comes from the record alone when its file says so: none', async () => {
    const { s } = await changed();
    const id = await asked(s);
    edit(s, id, { state: 'approved', by: 'page', answered_at: new Date().toISOString() });
    expect(await check(s)).toMatchObject(UNDECIDED);
  });

  it('does not come back with a saved session', async () => {
    const { s, dir } = await changed();
    await saysYes(s);
    const store = dirs.temp('tw-store-');
    const views = { treeAscii: () => ({ ok: false as const, ascii: '' }) } as never;
    const saved = await writeSnapshot(root, s, store, { views, profile: 'work' });
    expect(saved.ok).toBe(true);
    rmSync(join(root, s), { recursive: true });
    const src = String(field(saved.output, 'dir'));
    const back = await restoreSnapshot(root, s, src, { repos: { app: dir } });
    expect(back.ok).toBe(true);
    expect(await check(s)).toMatchObject(UNDECIDED);
  });
});

describe('a no', () => {
  it('stands for that test, however it is changed next, until it is as it was or the user says yes', async () => {
    const { s, commit } = await changed();
    await saysNo(s);
    expect(await check(s)).toMatchObject(SAID_NO);
    expect((await check(s)).text).toContain(`the user said no to: adds (${FILE})`);
    commit({ [FILE]: adds(3) });
    expect(await check(s)).toMatchObject(SAID_NO);
    commit({ [FILE]: adds(1), 'src/more.ts': 'export {};\n' });
    expect(await check(s)).toMatchObject({ ok: true, decided: [] });
    commit({ [FILE]: adds(3) });
    await saysYes(s);
    expect(await check(s)).toMatchObject(SAID_YES);
    commit({ [FILE]: adds(2) });
    expect(await check(s)).toMatchObject(SAID_NO);
  });

  it('to lines around the tests stands for that file, whatever changes beside them or its name', async () => {
    const helper = (...body: string[]) =>
      [
        'export const check = (x: number) => {',
        ...body.map((l) => `  ${l}`),
        '  done(x);',
        '};',
        '',
      ].join('\n');
    const path = 'tests/helper.ts';
    const first = helper('if (x !== 1) throw 1;', 'log(x);', 'more(x);', 'last(x);');
    const { s, dir, commit } = await session(
      { ...OLD, [path]: first },
      { [path]: helper('if (x < 0) throw 1;', 'log(x);', 'more(x);', 'last(x);') },
    );
    await saysNo(s);
    expect(await check(s)).toMatchObject(SAID_NO);
    commit({ [path]: helper('if (x < 0) throw 1;', 'log(x + 1);', 'more(x);', 'last(x);') });
    expect(await check(s)).toMatchObject(SAID_NO);
    steady(dir, 'mv', path, 'tests/other.ts');
    commit({});
    expect(await check(s)).toMatchObject(SAID_NO);
    commit({ 'tests/other.ts': first });
    expect(await check(s)).toMatchObject({ ok: true, decided: [] });
    commit({ 'tests/other.ts': helper('log(x);', 'more(x);', 'last(x);') });
    await saysYes(s);
    expect(await check(s)).toMatchObject(SAID_YES);
  });

  it('or a yes to one of two open cards: the last answer counts', async () => {
    const { s } = await changed();
    const [one, two] = [await asked(s), await asked(s)];
    expect(await yes(s, two)).toBe(200);
    await Bun.sleep(5);
    expect(await no(s, one)).toBe(200);
    expect(await check(s)).toMatchObject(SAID_NO);
    await saysYes(s);
    expect(await check(s)).toMatchObject(SAID_YES);
  });
});

describe('an ask that ran out', () => {
  it('is asked again from git, not from its record', async () => {
    const { s, commit } = await changed();
    const id = await asked(s);
    expect((await refusal(asks(s, { again: id }))).message).toContain('not expired');
    commit({ [FILE]: adds(3) });
    edit(s, id, { state: 'expired', detail: 'Something harmless.' });
    const next = String(field(await asks(s, { again: id }), 'ask'));
    expect(shown(s, next)).toContain('toBe(3)');
    expect(record(s, next).detail).not.toContain('harmless');
    expect(await yes(s, next)).toBe(200);
    expect(await check(s)).toMatchObject(SAID_YES);
  });
});

describe('a text the guard does not let through', () => {
  const command = ({ dir, base, head }: Session) =>
    `git -C ${realpathSync(dir)} diff ${base.slice(0, 7)} ${head.slice(0, 7)} -- ${FILE}`;

  it('is not on the card, which says so and how the user reads it; their yes covers it', async () => {
    const at = await changed(tests('adds').replace('expect(1)', "expect('HOLD-ME')"));
    const id = await asked(at.s);
    expect(shown(at.s, id)).not.toContain('HOLD-ME');
    expect(shown(at.s, id)).toContain('Not shown');
    expect(shown(at.s, id)).toContain(command(at));
    expect(await yes(at.s, id)).toBe(200);
    expect(await check(at.s)).toMatchObject(SAID_YES);
  });

  it('a secret in it is taken out, and the card says that something is missing', async () => {
    const at = await changed(tests('adds').replace('expect(1)', `expect('${FAKE_PAT}')`));
    const text = shown(at.s, await asked(at.s));
    expect(text).not.toContain(FAKE_PAT);
    expect(text).toContain('REDACTED');
    expect(text).toContain('Not all of it is shown');
    expect(text).toContain(command(at));
  });

  it('so is one that is held only beside the others', async () => {
    const both = '/PART-1.*PART-2/.test(JSON.stringify(i))';
    const judge = readFileSync(join(stub, 'judge'), 'utf8');
    writeFileSync(join(stub, 'judge'), judge.replaceAll('/HOLD-ME/.test(JSON.stringify(i))', both));
    try {
      const old = { ...OLD, [FILE]: tests('adds', 'subtracts') };
      const at = await session(old, {
        [FILE]: tests('adds', 'subtracts')
          .replace('expect(1)', "expect('PART-1')")
          .replace('expect(1)', "expect('PART-2')"),
      });
      const text = shown(at.s, await asked(at.s));
      expect(text).not.toContain('PART-');
      expect(text.match(/Not shown/g)).toHaveLength(2);
    } finally {
      writeFileSync(join(stub, 'judge'), judge);
    }
  });
});
