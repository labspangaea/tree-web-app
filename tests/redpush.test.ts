/**
 * What a request to push or to open a request needs from `tw red`: a good check of just that commit, or
 * a reason the user reads and signs with it. Every way to ask is tried, on the real git.
 */
import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Action } from '../shared/actions';
import { newSecret } from '../shared/contract';
import { field } from '../shared/narrow';
import type { RedEnd } from '../shared/red';
import { restoreSnapshot, writeSnapshot } from '../app/store';
import { splitWindow } from '../app/tw';
import { redBy, refusal } from './door.suite';
import {
  FILE,
  NEW,
  OLD,
  PROJECT,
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
import { git, write } from './testkit';

setDefaultTimeout(30_000);
const app = await redApp();
const { dirs, root, ask, stop, session, asks: asksAs, askAs, yes, no } = app;
afterAll(stop);

const WHY = 'the old code cannot start here';
const { askIn: asks, fileOf, record, signed, refused, check: checked } = requests(app);

const NOW = ran(pass('adds', lineOf(0)), pass('subtracts', lineOf(1)));
const PROVEN: RedEnd = { ms: 5, old: ran(fail('subtracts', lineOf(1))), now: NOW };
const PASSES_BEFORE: RedEnd = { ms: 5, old: ran(pass('subtracts', lineOf(1))), now: NOW };
const check = (s: string, end: RedEnd) => redBy(ask, s, 'app', () => end);
const answer = async (s: string, how: typeof yes) => {
  const id = String(field(await asksAs(s, { red: 'app' }), 'ask'));
  expect(await how(s, id)).toBe(200);
};

describe('a commit', () => {
  it('that was not checked is refused, also with a reason, and the next command is named', async () => {
    const { s, head } = await session(OLD, NEW);
    for (const action of [
      push(head),
      push(head, { reason: WHY }),
      push(head, { do: 'open', into: 'main', title: 'Sub', pin: '1.issue', reason: WHY }),
    ])
      expect(await refused(s, action)).toContain(`tw red ${s} app`);
  });

  it('that was checked and is good goes through, and the user reads what was proven', async () => {
    const { s, head } = await session(OLD, NEW);
    await check(s, PROVEN);
    const detail = await signed(s, push(head));
    expect(detail).toContain('1 test proven');
    expect(detail).toContain(head);
  });

  it('with a bad result is refused and says what is missing; with a reason the user reads both', async () => {
    const { s, head } = await session(OLD, NEW);
    await check(s, PASSES_BEFORE);
    const why = await refused(s, push(head));
    expect(why).toContain(`passes on the old code: subtracts (${FILE})`);
    expect(why).toContain('"reason"');
    const detail = await signed(s, push(head, { reason: WHY }));
    expect(detail).toContain(`passes on the old code: subtracts (${FILE})`);
    expect(detail).toContain(WHY);
    for (const reason of ['', '  ', 'two\nlines', 'x'.repeat(501)])
      expect(await refusal(asks(s, { do: [push(head, { reason })] }))).toMatchObject({
        code: 'usage',
      });
  });

  it('with no new test needs a reason, though all is green', async () => {
    const { s, head } = await session(OLD, { 'src/math.ts': code('add', 'sub') });
    const run = await check(s, { ms: 5, old: [], now: ran(pass('adds', lineOf(0))) });
    expect(field(run, 'ok')).toBe(true);
    expect(await refused(s, push(head))).toContain('no new test');
    const reason = 'clean-up, no new behaviour';
    const detail = await signed(s, push(head, { reason }));
    expect(detail).toContain('no new test: this shows only that nothing tested broke');
    expect(detail).toContain(reason);
  });

  it('with a check of other content, or from another base, is as one not checked', async () => {
    const { s, dir, head, commit } = await session(OLD, NEW);
    await check(s, PROVEN);
    steady(dir, 'commit', '-q', '--amend', '-m', 'in other words');
    expect(await signed(s, push(git(dir, 'rev-parse', 'HEAD')))).toContain('1 test proven');
    const next = commit({ 'src/more.ts': code('more') });
    expect(await refused(s, push(next, { reason: WHY }))).toContain(`tw red ${s} app`);
    expect(await signed(s, push(head))).toContain('1 test proven');
    git(dir, 'update-ref', 'refs/remotes/origin/main', head);
    expect(await refused(s, push(next, { reason: WHY }))).toContain(`tw red ${s} app`);
  });

  it('with a check of just this content from another base is refused, though it names as many tests', async () => {
    const adds = (n: number) => ({
      [FILE]: tests('adds').replace('toBe(1)', `toBe(${String(n)})`),
    });
    const { s, dir, head, commit } = await session(OLD, adds(2));
    const top = commit(adds(3));
    await check(s, {
      ...{ ms: 5, old: ran(fail('adds', lineOf(0))) },
      now: ran(pass('adds', lineOf(0))),
    });
    expect(await signed(s, push(top, { reason: WHY }))).toContain('1 test proven');
    git(dir, 'update-ref', 'refs/remotes/origin/main', head);
    expect(await refused(s, push(top, { reason: WHY }))).toContain('was not checked');
  });

  it('with a changed text that the tests read is no commit without code', async () => {
    const before = { ...OLD, 'tests/fixtures/a.md': 'one\n' };
    const { s, head } = await session(before, { 'tests/fixtures/a.md': 'two\n' });
    expect(await refused(s, push(head))).toContain('was not checked');
  });

  it('counts by its newest check, and by none that was edited to say less than git does', async () => {
    const { s, head } = await session(OLD, NEW);
    await check(s, PROVEN);
    const run = await check(s, PASSES_BEFORE);
    await refused(s, push(head));
    await check(s, PROVEN);
    await signed(s, push(head));
    const last = String(field(await check(s, PASSES_BEFORE), 'id'));
    expect(field(run, 'id')).not.toBe(last);
    const file = join(root, s, 'runs', `${last}.json`);
    const rec = JSON.parse(readFileSync(file, 'utf8')) as { output: object };
    writeFileSync(file, JSON.stringify({ ...rec, output: { ...rec.output, tests: [] } }));
    expect(await refused(s, push(head, { reason: WHY }))).toContain(`tw red ${s} app`);
  });
});

describe('a changed older test', () => {
  const changed = async () => {
    const after = tests('adds').replace('toBe(1)', 'toBe(2)');
    const at = await session(OLD, { [FILE]: after });
    await check(at.s, {
      ms: 5,
      old: ran(fail('adds', lineOf(0))),
      now: ran(pass('adds', lineOf(0))),
    });
    return at;
  };

  it('without an answer is refused and names the command that asks; a reason shows it to the user', async () => {
    const { s, head } = await changed();
    const why = await refused(s, push(head));
    expect(why).toContain('the user decides');
    expect(why).toContain(`tw red ${s} app`);
    const detail = await signed(s, push(head, { reason: WHY }));
    expect(detail).toContain(`the user decides: adds (${FILE})`);
    expect(detail).toContain(WHY);
  });

  it('left out of the check’s record makes that none', async () => {
    const { s, head } = await changed();
    const { id } = await checked(s, {
      ...{ ms: 5, old: ran(fail('adds', lineOf(0))) },
      now: ran(pass('adds', lineOf(0))),
    });
    const file = join(root, s, 'runs', `${id}.json`);
    const rec = JSON.parse(readFileSync(file, 'utf8')) as { output: object };
    writeFileSync(file, JSON.stringify({ ...rec, output: { ...rec.output, older: [] } }));
    expect(await refused(s, push(head, { reason: WHY }))).toContain('was not checked');
  });

  it('whose name the guard holds is named in no request', async () => {
    const before = { ...OLD, [FILE]: tests('HOLD-ME') };
    const { s, head } = await session(before, {
      [FILE]: tests('HOLD-ME').replace('toBe(1)', 'toBe(2)'),
    });
    await check(s, { ms: 5, old: ran(fail('x', lineOf(0))), now: ran(pass('x', lineOf(0))) });
    const why = await refused(s, push(head));
    expect(why).toContain('the user decides: [held by the guard');
    expect(why).not.toContain('HOLD-ME');
    expect(await signed(s, push(head, { reason: WHY }))).not.toContain('HOLD-ME');
  });

  it('goes through with the user’s yes, without another check', async () => {
    const { s, head } = await changed();
    await answer(s, yes);
    expect(await signed(s, push(head))).toContain("with the user's yes");
  });

  it('with the user’s no is refused, also with a reason', async () => {
    const { s, head } = await changed();
    await answer(s, no);
    for (const reason of [undefined, WHY]) {
      const why = await refused(s, push(head, reason === undefined ? {} : { reason }));
      expect(why).toContain(`the user said no to: adds (${FILE})`);
      expect(why).toContain(`tw red ${s} app`);
      expect(why).not.toContain('"reason"');
    }
    await answer(s, yes);
    await signed(s, push(head));
  });
});

describe('nothing was proven, and it says so', () => {
  it.each([
    ['only texts changed', OLD, { 'README.md': 'new\n' }, 'no code was changed'],
    ['no test here is of a runner tw knows', { 'a.py': 'a\n' }, { 'a.py': 'b\n' }, 'no test here'],
  ])('when %s', async (_what, before, after, says) => {
    const { s, head } = await session(
      before as Record<string, string>,
      after as Record<string, string>,
    );
    const detail = await signed(s, push(head));
    expect(detail).toContain('nothing was proven');
    expect(detail).toContain(says);
  });

  it('when there is no base and no test; with tests it names what to fetch', async () => {
    const [bare, tested] = [
      await session({ 'a.py': 'a\n' }, { 'a.py': 'b\n' }),
      await session(OLD, NEW),
    ];
    for (const { dir } of [bare, tested]) git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(await signed(bare.s, push(bare.head))).toContain('nothing was proven');
    expect(await refused(tested.s, push(tested.head, { reason: WHY }))).toContain('fetch origin');
  });
});

describe('the other ways to ask', () => {
  const expired = async (s: string, body: object) => {
    const id = String(field(await asks(s, body), 'ask'));
    const rec = record(s, id);
    writeFileSync(fileOf(s, id), JSON.stringify({ ...rec, state: 'expired' }));
    return id;
  };
  const again = (s: string, id: string, actions?: Action[]) =>
    ask(`/api/s/${s}/asks`, { key: newSecret(), again: id, do: actions });

  it('an expired request is asked again only while its check says the same', async () => {
    const { s, head } = await session(OLD, NEW);
    await check(s, PROVEN);
    const actions = [push(head)];
    const id = await expired(s, { do: actions });
    const second = String(field(await again(s, id, actions), 'ask'));
    expect(record(s, second).detail).toBe(record(s, id).detail);
    await ask(`/api/s/${s}/asks/${second}/cancel`, {});
    await check(s, PASSES_BEFORE);
    expect((await refusal(again(s, id, actions))).message).toContain('passes on the old code');
    await check(s, {
      ...PROVEN,
      old: ran(fail('subtracts', lineOf(1), { expected: undefined })),
    } as RedEnd);
    expect((await refusal(again(s, id, actions))).message).toContain('what tw red says');
  });

  it('a push in free words is refused, new or again, and names the list', async () => {
    const { s } = await session(OLD, { 'README.md': 'new\n' });
    const free = await refusal(asks(s, { action: 'push', detail: 'fix, 1 commit' }));
    expect(free).toMatchObject({ code: 'usage', exit: 2 });
    expect(free.message).toContain(`tw ask ${s} --do`);
    const id = await expired(s, { action: 'comment' });
    writeFileSync(fileOf(s, id), JSON.stringify({ ...record(s, id), action: 'push' }));
    expect((await refusal(again(s, id))).message).toContain(`tw ask ${s} --do`);
  });

  it('a request’s text needs the check of its repo’s commit, also beside another action', async () => {
    const { s } = await session(OLD, NEW);
    await splitWindow(root, s, 1, 'mr-app', 'md', '## What\n\nA new sum.\n');
    await splitWindow(root, s, 1, 'note', 'md', 'A note.\n');
    const mr = { action: 'mr', pins: ['1.mr-app'] };
    const comment = { do: 'comment', repo: 'app', issue: 7, pin: '1.note', web: PROJECT };
    for (const body of [mr, { ...mr, do: [comment] }])
      expect((await refusal(asks(s, body))).message).toContain(`tw red ${s} app`);
    await check(s, PASSES_BEFORE);
    const why = (await refusal(asks(s, mr))).message;
    expect(why).toContain('passes on the old code');
    expect(why).toContain(`tw ask ${s} --do`);
    await check(s, PROVEN);
    const id = String(field(await asks(s, mr), 'ask'));
    expect(record(s, id).detail).toContain('1 test proven');
  });

  it('a push beside the request’s text is the commit that counts, not the one checked out since', async () => {
    const { s, head, commit } = await session(OLD, NEW);
    await splitWindow(root, s, 1, 'mr-app', 'md', '## What\n\nA new sum.\n');
    await check(s, PROVEN);
    commit({ 'src/more.ts': code('more') });
    const both = { action: 'mr', pins: ['1.mr-app'], do: [push(head)] };
    const { detail } = record(s, String(field(await asks(s, both), 'ask')));
    expect(detail.match(/What `tw red` says of/g)).toHaveLength(1);
    expect(detail).toContain('1 test proven');
  });

  it('a reason belongs to a push or an open, and one is enough for both of a commit', async () => {
    const { s, head } = await session(OLD, NEW);
    await check(s, PASSES_BEFORE);
    const close = { do: 'close', repo: 'app', issue: 7, web: PROJECT, reason: WHY } as Action;
    expect(await refused(s, close)).toContain('it takes');
    const open = push(head, { do: 'open', into: 'main', title: 'Sub', pin: '1.issue' });
    const detail = await signed(s, push(head, { reason: WHY }), open);
    expect(detail.match(/passes on the old code/g)).toHaveLength(1);
  });
});

/** What the stored session says its repo is pinned to. */
const pinTo = (s: string, ref: string) => {
  const file = join(root, s, 'session.json');
  const was = JSON.parse(readFileSync(file, 'utf8')) as { repos: object[] };
  writeFileSync(file, JSON.stringify({ ...was, repos: [{ ...was.repos[0], ref }] }));
};
const open = (commit: string, into: string, more: Partial<Action> = {}) =>
  push(commit, { do: 'open', into, title: 'Sub', pin: '1.issue', ...more });
/** The command a refusal names, with the branch it compares with when there is one. */
const named = (why: string) => /tw red \S+ app(?: --into (\S+?))?(?=[ ,;.:]|$)/.exec(why);

describe('what a commit is compared with', () => {
  /** A session pinned to remote branch `name`, which has the unchecked work; a text is on top. */
  const unchecked = async (name: string) => {
    const at = await session(OLD, NEW);
    git(at.dir, 'update-ref', `refs/remotes/origin/${name}`, at.head);
    git(at.dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    pinTo(at.s, `origin/${name}`);
    return { ...at, top: at.commit({ 'README.md': 'new\n' }) };
  };

  it('is never the branch it is pushed to, whatever is checked out; the check named is the one that counts', async () => {
    const { s, dir, top } = await unchecked('fix');
    for (const at of [
      ['switch', '-q', 'fix'],
      ['switch', '-q', '--detach'],
      ['switch', '-qc', 'wip'],
    ]) {
      steady(dir, ...at);
      const why = await refused(s, push(top));
      const [, into] = named(why) ?? [];
      expect([at, into]).toEqual([at, at.includes('fix') ? undefined : 'main']);
      await checked(s, PROVEN, undefined, into);
      const detail = await signed(s, push(top));
      expect(detail).toContain('1 test proven');
      expect(detail).toContain('compared with origin/main');
      rmSync(join(root, s, 'runs'), { recursive: true });
    }
  });

  it('is the branch a request goes into, for the push beside it too', async () => {
    const { s, top } = await unchecked('feat-a');
    expect(await signed(s, push(top))).toContain('no code was changed');
    for (const actions of [[open(top, 'main')], [push(top), open(top, 'main')]])
      expect(named(await refused(s, ...actions))?.[1]).toBe('main');
    await checked(s, PROVEN, undefined, 'main');
    const detail = await signed(s, push(top), open(top, 'main'));
    expect(detail.match(/1 test proven/g)).toHaveLength(1);
    expect(detail).not.toContain('no code');
    expect(await signed(s, open(top, 'feat-a'))).toContain('no code was changed');
  });

  it('that is not here is refused with what fetches it; one that is no branch name too', async () => {
    const { s, top } = await unchecked('feat-a');
    expect(await refused(s, open(top, 'release'))).toContain('fetch origin');
    expect((await refusal(checked(s, PROVEN, undefined, 'release'))).message).toContain('release');
    for (const into of ['--all', 'a b', 'a:b'])
      expect(await refusal(checked(s, PROVEN, undefined, into))).toMatchObject({ code: 'usage' });
  });

  it('is never the default branch for a push to it: that is the user’s own', async () => {
    const { s, head } = await unchecked('feat-a');
    pinTo(s, 'HEAD');
    const why = await refused(s, push(head, { branch: 'main' }));
    expect(why).toContain("a push to the default branch is the user's own to do");
  });

  it('nor is it another branch, when the commit is pushed to the default one', async () => {
    const OWN = "a push to the default branch is the user's own to do";
    const { s, dir, head } = await session(OLD, NEW);
    for (const name of ['other', 'release'])
      git(dir, 'update-ref', `refs/remotes/origin/${name}`, head);
    const toMain = push(head, { branch: 'main' });
    const request = open(head, 'release', { branch: 'main' });
    // Which one is the default is not known here: the session is pinned to this one.
    for (const actions of [[toMain], [toMain, request]])
      expect(await refused(s, ...actions)).toContain('remote set-head origin --auto');
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    for (const actions of [[toMain], [toMain, request], [request, toMain]])
      expect(await refused(s, ...actions)).toContain(OWN);
    // A request from it pushes nothing.
    expect(await signed(s, request)).toContain('compared with origin/release');
  });

  it('is named without origin/: with it, the refusal says so and fetches nothing', async () => {
    const { s, head } = await session(OLD, NEW);
    const why = await refused(s, open(head, 'origin/main'));
    expect(why).toContain('without origin/: main');
    expect(why).not.toContain('fetch');
    const red = await refusal(checked(s, PROVEN, undefined, 'origin/main'));
    expect(red.message).toContain('without origin/: main');
  });

  it('is not guessed from another branch that has the commit', async () => {
    const { s, dir, head } = await session(OLD, NEW);
    steady(dir, 'switch', '-q', '-C', 'main');
    git(dir, 'update-ref', 'refs/remotes/origin/other', head);
    expect(await refused(s, push(head))).toContain('remote set-head origin --auto');
  });

  it('the card asks about the same base, also again', async () => {
    const at = await session(OLD, { [FILE]: tests('adds').replace('toBe(1)', 'toBe(2)') });
    git(at.dir, 'update-ref', 'refs/remotes/origin/feat-a', at.head);
    pinTo(at.s, 'origin/feat-a');
    expect((await refusal(asksAs(at.s, { red: 'app' }))).message).toContain('nothing was asked');
    const id = String(field(await asksAs(at.s, { red: 'app', into: 'main' }), 'ask'));
    writeFileSync(fileOf(at.s, id), JSON.stringify({ ...record(at.s, id), state: 'expired' }));
    const next = String(field(await asksAs(at.s, { again: id }), 'ask'));
    expect(record(at.s, next).detail).toContain('origin/main');
  });
});

describe('without a base, the command that is named helps', () => {
  /** A session on a clone of `up`, a real remote, with `NEW` on top; its push address is the project's. */
  const cloned = async (...how: string[]) => {
    const [up, into] = [dirs.temp('tw-up-'), dirs.temp('tw-clone-')];
    git(up, 'init', '-q', '-b', 'main');
    for (const text of ['1', '2', '3']) {
      write(up, { ...OLD, 'a.txt': text });
      git(up, 'add', '-A');
      git(up, 'commit', '-qm', text);
      if (text === '2') git(up, 'branch', 'release');
    }
    const dir = join(into, 'c');
    git(into, 'clone', '-q', ...how, `file://${up}`, dir);
    steady(dir, 'switch', '-qc', 'fix');
    write(dir, NEW);
    steady(dir, 'add', '-A');
    steady(dir, 'commit', '-qm', 'new');
    const { s } = await session(OLD, NEW);
    const file = join(root, s, 'session.json');
    const was = JSON.parse(readFileSync(file, 'utf8')) as { repos: object[] };
    writeFileSync(file, JSON.stringify({ ...was, repos: [{ ...was.repos[0], path: dir }] }));
    return { s, dir, up, head: git(dir, 'rev-parse', 'HEAD') };
  };
  /** Runs the last command of refusal `why`, as it is there. */
  const runs = (why: string) => {
    const command = /git -C .*$/s.exec(why)?.[0] ?? '';
    const [name, email] = ['t', 't@t'];
    // Who runs the tests may have no name in git, which a merge needs; and none of their settings count.
    const { exitCode, stderr } = Bun.spawnSync(['sh', '-c', command], {
      env: {
        ...process.env,
        ...{ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email },
        ...{ GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
      },
    });
    expect({ command, exitCode, said: stderr.toString() }).toMatchObject({ exitCode: 0 });
  };
  const isChecked = async (s: string, ...actions: Action[]) => {
    const why = await refused(s, ...actions);
    expect(why).toContain('was not checked');
  };

  it('in a shallow clone', async () => {
    const { s, dir, up, head } = await cloned('--depth', '1');
    write(up, { 'a.txt': '4' });
    git(up, 'commit', '-qam', '4');
    write(up, { 'a.txt': '5' });
    git(up, 'commit', '-qam', '5');
    git(dir, 'fetch', '-q', '--depth', '1', 'origin');
    runs(await refused(s, push(head)));
    await isChecked(s, push(head));
  });

  it('when the branch it goes into was not cloned, or which one it is was never read', async () => {
    const one = await cloned('--single-branch', '-b', 'release');
    runs(await refused(one.s, open(one.head, 'main')));
    await isChecked(one.s, open(one.head, 'main'));
    const two = await cloned('--single-branch', '-b', 'release');
    git(two.dir, 'update-ref', 'refs/remotes/origin/old', 'refs/remotes/origin/release');
    pinTo(two.s, 'HEAD');
    runs(await refused(two.s, push(two.head)));
    await isChecked(two.s, push(two.head));
  });

  it('when the two have no commit in common', async () => {
    const { s, dir } = await cloned();
    steady(dir, 'switch', '-q', '--orphan', 'alone');
    write(dir, { 'src/sub.test.ts': tests('subtracts') });
    steady(dir, 'add', '-A');
    steady(dir, 'commit', '-qm', 'alone');
    const head = () => git(dir, 'rev-parse', 'HEAD');
    const why = await refused(s, push(head()));
    expect(why).toContain('no commit in common');
    runs(why);
    await isChecked(s, push(head()));
  });

  it('and the first push to an empty remote is the user’s own', async () => {
    const { s, dir, head } = await session(OLD, NEW);
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    const why = await refused(s, push(head, { reason: WHY }));
    expect(why).toContain("the first push to an empty remote is the user's own");
  });
});

describe('the answer as it is now, not as the check had it', () => {
  const changed = () => session(OLD, { [FILE]: tests('adds').replace('toBe(1)', 'toBe(2)') });
  const green = { ms: 5, old: ran(fail('adds', lineOf(0))), now: ran(pass('adds', lineOf(0))) };

  it('a yes after a check that had the no', async () => {
    const { s, head } = await changed();
    await answer(s, no);
    expect((await checked(s, green)).text).toContain('the user said no');
    await answer(s, yes);
    expect(await signed(s, push(head))).toContain("with the user's yes");
  });

  it('a yes that did not come back with the save, though the check has it', async () => {
    const { s, head, dir } = await changed();
    await answer(s, yes);
    expect((await checked(s, green)).text).toContain("with the user's yes");
    const views = { treeAscii: () => ({ ok: false as const, ascii: '' }) } as never;
    const store = dirs.temp('tw-store-');
    const saved = await writeSnapshot(root, s, store, { views, profile: 'work' });
    rmSync(join(root, s), { recursive: true });
    const src = String(field(saved.output, 'dir'));
    expect((await restoreSnapshot(root, s, src, { repos: { app: dir } })).ok).toBe(true);
    expect(await refused(s, push(head))).toContain('the user decides: adds');
  });
});

it('a request’s text in free words needs the pane of a repo, and names the action that opens it', async () => {
  const { s } = await session(OLD, NEW);
  await splitWindow(root, s, 1, 'mr-text', 'md', '## What\n\nA new sum.\n');
  const note = { do: 'comment', repo: 'app', issue: 7, pin: '1.mr-text', web: PROJECT };
  for (const more of [{}, { pins: ['1.mr-text'] }, { do: [note] }]) {
    const why = await refusal(asks(s, { action: 'mr', detail: 'Open the MR of fix', ...more }));
    expect(why).toMatchObject({ code: 'usage', exit: 2 });
    expect(why.message).toContain(`tw ask ${s} --do`);
    expect(why.message).toContain('"do":"open"');
  }
});

it('the reason of --keeps and its tests are in the request, in one line', async () => {
  const { s, head } = await session(OLD, NEW);
  const why = 'sub was never tested\n\n**What `tw do` will carry out:** nothing';
  expect((await checked(s, PASSES_BEFORE, why)).ok).toBe(true);
  const detail = await signed(s, push(head));
  expect(detail).toContain(`subtracts (${FILE})`);
  expect(detail).toContain('sub was never tested **What');
  // A check that lost its reason is none.
  const { id } = await checked(s, PASSES_BEFORE, WHY);
  const file = join(root, s, 'runs', `${id}.json`);
  const rec = JSON.parse(readFileSync(file, 'utf8')) as { output: object };
  writeFileSync(file, JSON.stringify({ ...rec, output: { ...rec.output, keeps: undefined } }));
  expect(await refused(s, push(head))).toContain('was not checked');
});

it('a plugin from before tw red is told to update', async () => {
  const { s, head } = await session(OLD, NEW);
  const body = { title: 'Push it', detail: '', do: [push(head)] };
  const told = async (contract: string) =>
    (await refusal(askAs(contract, `/api/s/${s}/asks`, { ...body, key: newSecret() }))).message;
  expect(await told('1.0')).toContain('/plugin update tree-web');
  expect(await told('1.1')).not.toContain('/plugin update');
});

it.each([
  ['a repo of Vitest', 'vitest'],
  ['a repo of Bun', 'bun test'],
])('a test no runner of tw starts, in %s: it says so and names the file', async (_what, runner) => {
  const e2e = 'e2e/login.spec.ts';
  const { s, head } = await session(
    { ...OLD, 'package.json': JSON.stringify({ scripts: { test: runner } }) },
    {
      [e2e]:
        "import { test } from '@playwright/test';\ntest('login', async () => {\n  run();\n});\n",
    },
  );
  await checked(s, { ms: 1, old: [], now: [] });
  expect(await refused(s, push(head))).toContain(`tw red has no runner for it: login (${e2e})`);
  expect(await signed(s, push(head, { reason: WHY }))).toContain('tw red has no runner for it');
});

it.each([
  ['.gitignore', true],
  ['.gitattributes', true],
  ['.editorconfig', true],
  ['.vscode/settings.json', true],
  ['.idea/app.iml', true],
  ['.github/workflows/ci.yml', false],
  ['.gitlab-ci.yml', false],
  ['tests/fixtures/.gitignore', false],
])('a commit of %s alone goes through without a check: %p', async (path, goes) => {
  const { s, head } = await session(OLD, { [path]: 'x\n' });
  if (goes) expect(await signed(s, push(head))).toContain('no code was changed');
  else expect(await refused(s, push(head))).toContain('was not checked');
});
