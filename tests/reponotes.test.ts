import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { branchAt, forPage, noBaseOf, repointed, troubleOf, type PageNote } from '../app/reponotes';
import type { Repo } from '../app/session';
import { changesFromGit } from '../app/tw';
import { repoint } from '../app/tw';
import { askApp, refusal } from './door.suite';
import { stubbed } from './stubbed';
import { appOf, freePort, git, write } from './testkit';

/** What window 9 says of a repo with nothing to show, and `tw repoint`, which its hint names. */

setDefaultTimeout(20_000);
const { dirs, root, start, serve, clean } = stubbed();
const page = serve();
const ask = (path: `/${string}`, body?: object) =>
  askApp({ root, port: page.server.port }, path, body);
/** `tw repoint`: the repos `moves` names (name → folder) are elsewhere now. */
const moveIn = (s: string, moves: Record<string, string>) =>
  ask(`/api/s/${s}/act`, { do: 'repoint', moves });
afterAll(() => {
  page.server.stop();
  clean();
});

const URL = 'git@gitlab.example.com:g/demo.git';
/** A repo with one commit on `main`, known as origin/main too. */
const made = () => {
  const dir = realpathSync(dirs.temp('rn-'));
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, { 'a.txt': 'one\n' });
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'first');
  git(dir, 'remote', 'add', 'origin', URL);
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
};
const file = (s: string) => join(root, s, 'session.json');
const session = (s: string) =>
  JSON.parse(readFileSync(file(s), 'utf8')) as { repos: Repo[] } & Parameters<
    typeof changesFromGit
  >[0];
/**
 * Session `s` on the repos `at` (name → folder), as new-session would leave it, once the app has seen it:
 * it keeps a session in memory until it notices that the file changed.
 */
const on = async (s: string, at: Record<string, string>) => {
  await start(s);
  const was = session(s);
  const [first] = was.repos;
  const repos = Object.entries(at).map(([name, path]) => ({
    ...first!,
    name,
    path,
    ref: 'origin/main',
    sha: git(path, 'rev-parse', 'HEAD'),
  }));
  writeFileSync(file(s), JSON.stringify({ ...was, repos }));
  const seen = async () => {
    const all = (await page.get('sessions')) as { id: string; repos: Repo[] }[];
    return all.find((x) => x.id === s)?.repos[0]?.path === repos[0]?.path;
  };
  expect(await until(seen)).toBe(true);
};
interface List {
  files: { repo: string; path: string }[];
  failed?: PageNote[];
  no_base?: PageNote[];
}
const list = async (s: string, view: string) =>
  (await page.get(`s/${s}/changes?base=${view}`)) as List;
const why = async (s: string, view: string) =>
  ((await page.get(`s/${s}/changes?base=${view}&why=1`)) as { notes: PageNote[] }).notes;
const until = async (ok: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await ok()) return true;
    await Bun.sleep(50);
  }
  return false;
};
const paths = (l: List) => l.files.map((f) => `${f.repo}:${f.path}`).sort();

describe('an empty view says why', () => {
  it('nothing yet; then committed on this branch, with the view that has it', async () => {
    const dir = made();
    await on('e-1', { app: dir });
    const NOTHING = 'app: nothing has changed yet. Each write there shows here as it lands.';
    expect(await why('e-1', 'HEAD')).toEqual([{ repo: 'app', text: NOTHING }]);
    expect(await why('e-1', 'mr')).toEqual([
      { repo: 'app', text: 'app: nothing on this branch yet that origin/main does not have.' },
    ]);
    write(dir, { 'a.txt': 'two\n' });
    expect(await why('e-1', 'HEAD')).toEqual([]); // it has something to show
    git(dir, 'commit', '-qam', 'second');
    expect(await why('e-1', 'HEAD')).toEqual([
      {
        repo: 'app',
        text: 'app: everything is committed: 1 commit on this branch.',
        view: 'mr',
      },
    ]);
    expect(await why('e-1', 'mr')).toEqual([]);
  });

  it('git fails on the base branch: it says so, not that there is no branch', () => {
    const dir = made();
    writeFileSync(join(dir, '.git/packed-refs'), 'not a ref\n');
    const repos = [{ name: 'app', path: dir, ref: 'origin/main', sha: '' }] as Repo[];
    const out = changesFromGit({ repos } as Parameters<typeof changesFromGit>[0], 'mr');
    expect(out.no_base).toBeUndefined();
    expect(out.failed?.[0]?.details).toContain('packed-refs');
  });

  it('another worktree has the changes: what it says to paste shows them here, and keeps the rest', async () => {
    const dir = made();
    const other = `${dir}-other work`;
    const theirs = `${dir}-theirs`;
    const fewer = `${dir}-a-few`;
    git(dir, 'worktree', 'add', '-q', '--detach', fewer);
    write(fewer, { 'a.txt': 'four\n' });
    git(dir, 'worktree', 'add', '-q', '-b', 'fix/x', other);
    git(dir, 'worktree', 'add', '-q', '-b', 'fix/y', theirs);
    write(other, { 'a.txt': 'two\n', 'b.txt': 'new\n' });
    write(theirs, { 'a.txt': 'three\n' });
    await on('e-2', { app: dir });
    await on('e-3', { app: theirs }); // another session's work is no hint
    const notes = await why('e-2', 'HEAD');
    expect(notes.map((x) => x.text)).toEqual([
      'app: nothing has changed yet. Each write there shows here as it lands.',
      `app: another folder has 2 changed files: ${other} (branch fix/x). To show that one here, paste this into Claude Code:`,
      `app: another folder has 1 changed file: ${fewer}. To show that one here, paste this into Claude Code:`,
    ]);
    expect(notes[1]?.paste).toBe(`Point repo app of tree-web session e-2 to "${other}"`);
    const before = session('e-2');
    expect(await moveIn('e-2', { app: other })).toEqual({
      repos: [{ name: 'app', path: other, branch: 'fix/x' }],
    });
    expect(session('e-2')).toEqual({ ...before, repos: [{ ...before.repos[0]!, path: other }] });
    expect(await until(async () => (await list('e-2', 'HEAD')).files.length === 2)).toBe(true);
    git(dir, 'worktree', 'remove', '--force', other);
    git(dir, 'worktree', 'remove', '--force', theirs);
    git(dir, 'worktree', 'remove', '--force', fewer);
  });
});

describe('one repo git can’t show never hides the others', () => {
  it('one with only main, one with no remote, one in a merge, one git can’t read: files or a sentence', async () => {
    const [main, alone, merging, broken] = [made(), made(), made(), made()] as const;
    write(main, { 'a.txt': 'main\n' });
    git(alone, 'remote', 'remove', 'origin');
    write(alone, { 'a.txt': 'alone\n' });
    git(merging, 'checkout', '-q', '-b', 'fix');
    write(merging, { 'a.txt': 'fix\n' });
    git(merging, 'commit', '-qam', 'fix');
    git(merging, 'checkout', '-q', 'main');
    write(merging, { 'a.txt': 'other\n' });
    git(merging, 'commit', '-qam', 'other');
    expect(() => git(merging, 'merge', 'fix')).toThrow();
    await on('m-1', { main, alone, merging, broken });
    const index = join(broken, '.git', 'index');
    const whole = readFileSync(index);
    writeFileSync(index, 'not an index');

    const head = () => list('m-1', 'HEAD');
    expect(await until(async () => (await head()).failed !== undefined)).toBe(true);
    const uncommitted = await head();
    expect(paths(uncommitted)).toEqual(['alone:a.txt', 'main:a.txt', 'merging:a.txt']);
    const branch = await list('m-1', 'mr');
    expect(paths(branch)).toEqual(['main:a.txt', 'merging:a.txt']);
    expect(branch.no_base).toEqual([
      { repo: 'alone', text: 'alone: it has no remote, so there is no branch to compare with.' },
    ]);
    for (const { failed } of [uncommitted, branch]) {
      expect(failed).toMatchObject([
        {
          repo: 'broken',
          text: 'broken: git could not read it. To find out why, paste this into Claude Code:',
          paste: 'In repo broken of tree-web session m-1: find out why git can’t read it',
        },
      ]);
      expect(failed?.[0]?.details).toContain('index');
    }
    // Neither the sentence nor what the agent part gets has git's own words.
    const said = JSON.stringify(await ask('/api/s/m-1/read/changes?base=mr'));
    expect(said).toContain('git could not read it');
    expect(said).toContain(`git -C ${broken} status`);
    expect(said).not.toContain('details');
    expect(said).not.toContain('Claude');
    // Read again once it can be, without a word from the user.
    writeFileSync(index, whole);
    expect(await until(async () => (await head()).failed === undefined)).toBe(true);
  });

  it('each known failure is one plain sentence with what to do', () => {
    const at = { name: 'app', path: '/x/my app' };
    const said = (err: string) => troubleOf(at, err);
    expect(said('Executable not found in $PATH: "git"')).toEqual({
      repo: 'app',
      text: 'app: git was not found on this computer, so no changes can be read. Install it, then start the page again.',
      details: 'Executable not found in $PATH: "git"',
    });
    expect(said("fatal: detected dubious ownership in repository at '/x'").command).toBe(
      "git config --global --add safe.directory '/x/my app'",
    );
    expect(said("fatal: ambiguous argument 'HEAD': unknown revision").text).toBe(
      'app: it has no commit yet, so there is nothing to compare with.',
    );
    const repo = (path: string): Repo => ({ ...session('m-1').repos[0]!, name: 'app', path });
    const dir = made();
    expect(noBaseOf(repo(dir), 'origin/main')).toMatchObject({
      text: 'app: this branch and origin/main have no commit in common here. Fetch the rest:',
      command: `git -C ${dir} fetch origin`,
    });
    expect(noBaseOf(repo(dir), null).command).toBe(`git -C ${dir} remote set-head origin --auto`);
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(noBaseOf(repo(dir), null).text).toBe(
      'app: no branch of its remote is here yet. Fetch them:',
    );
  });

  it('on the page each says what to paste into Claude Code, and no command', () => {
    const at = { name: 'app', path: '/x/app' };
    const { details: _details, ...own } = forPage('m-1', troubleOf(at, 'dubious ownership'));
    expect(own).toEqual({
      repo: 'app',
      text: 'app: its folder belongs to another user of this computer, so git does not read it. If you trust it, paste this into Claude Code:',
      paste: 'In repo app of tree-web session m-1: add its folder to git’s safe.directory',
    });
    const repo: Repo = { ...session('m-1').repos[0]!, name: 'app', path: made() };
    expect(forPage('m-1', noBaseOf(repo, 'origin/main'))).toEqual({
      repo: 'app',
      text: 'app: this branch and origin/main have no commit in common here. Fetch the rest: paste this into Claude Code:',
      paste: 'In repo app of tree-web session m-1: fetch origin',
    });
    const none = { repo: 'app', text: 'app: it has no remote.' };
    expect(forPage('m-1', none)).toEqual(none);
  });

  it('a repo with no commit yet says so, and one whose first commit comes shows', async () => {
    const dir = made();
    await on('n-1', { app: dir });
    git(dir, 'update-ref', '-d', 'refs/heads/main');
    const failed = async () => (await list('n-1', 'HEAD')).failed?.[0]?.text;
    expect(await until(async () => (await failed())?.includes('no commit yet') ?? false)).toBe(
      true,
    );
    expect(await why('n-1', 'mr')).toEqual([]);
    expect((await list('n-1', 'mr')).failed?.[0]?.text).toContain('no commit yet');
  });
});

describe('tw repoint', () => {
  it('moves the repos it is given, to the top of their checkout, and leaves the others', async () => {
    const [app, web] = [made(), made()];
    await on('r-2', { app, web });
    const twin = `${app}-twin`;
    git(app, 'worktree', 'add', '-q', '-b', 'twin', twin);
    write(twin, { 'src/b.txt': 'b\n' });
    const was = session('r-2');
    const now = repointed(was, new Map([['app', join(twin, 'src')]]));
    expect(now.repos).toEqual([{ ...was.repos[0]!, path: twin }, was.repos[1]!]);
    expect(branchAt(twin)).toBe('twin');
    expect(repoint(root, 'r-2', new Map([['app', twin]])).map((r) => r.path)).toEqual([twin]);
    expect(session('r-2').repos).toEqual(now.repos);
    const to = (path: string) => () => repointed(was, new Map([['app', path]]));
    expect(to(join(root, 'nowhere'))).toThrow('is no git checkout');
    const later = { ...was, repos: [{ ...was.repos[0]!, sha: 'a'.repeat(40) }] };
    expect(() => repointed(later, new Map([['app', app]]))).toThrow('does not have commit aaaaaaa');
    git(web, 'remote', 'set-url', 'origin', 'git@gitlab.example.com:g/other.git');
    expect(to(web)).toThrow('is no checkout of gitlab.example.com/g/demo');
    expect(() => repointed(was, new Map([['api', app]]))).toThrow('no repo api in this session');
    git(app, 'worktree', 'remove', '--force', twin);
  });

  it('takes a checkout whose remote is an ssh alias of GitHub', async () => {
    const dir = made();
    await on('r-3', { app: dir });
    const hub = readFileSync(file('r-3'), 'utf8').replace(
      /"web":\s*"[^"]*"/,
      '"web": "https://github.com/g/demo"',
    );
    writeFileSync(file('r-3'), hub);
    git(dir, 'remote', 'set-url', 'origin', 'git@github.com-work:g/demo.git');
    const bin = dirs.temp('rn-bin-');
    write(bin, { ssh: '#!/bin/sh\necho "hostname github.com"\n' });
    chmodSync(join(bin, 'ssh'), 0o755);
    // The app's own ssh, so not the page's server in this process.
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
    const own = { ...env, TREE_WEB_PORT: freePort() };
    const app = appOf(own);
    await app.up();
    try {
      const at = { root, port: Number(own.TREE_WEB_PORT) };
      const said = await askApp(at, '/api/s/r-3/act', { do: 'repoint', moves: { app: dir } });
      expect(said).toMatchObject({ repos: [{ name: 'app', path: dir, branch: 'main' }] });
    } finally {
      await app.down();
    }
  });

  it('refuses what is no checkout of the project, or lacks the commit, and changes nothing', async () => {
    const dir = made();
    const [stranger, behind] = [made(), made()];
    git(stranger, 'remote', 'set-url', 'origin', 'git@gitlab.example.com:g/other.git');
    write(dir, { 'a.txt': 'two\n' });
    git(dir, 'commit', '-qam', 'only here');
    await on('r-1', { app: dir });
    const before = readFileSync(file('r-1'), 'utf8');
    const plain = realpathSync(dirs.temp('rn-plain-'));
    for (const [moves, why] of [
      [{ app: plain }, `${plain} is no git checkout`],
      [{ app: stranger }, `${stranger} is no checkout of gitlab.example.com/g/demo`],
      [{ app: behind }, `Fetch it: git -C ${behind} fetch origin`],
      [{ web: dir }, 'no repo web in this session: app'],
      [{}, 'at least 1 key'],
    ] as [Record<string, string>, string][]) {
      const said = await refusal(moveIn('r-1', moves));
      expect(said.exit).toBeGreaterThan(0);
      expect(said.message).toContain(why);
    }
    expect(readFileSync(file('r-1'), 'utf8')).toBe(before);
  });
});
