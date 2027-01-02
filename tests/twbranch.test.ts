/** tw.ts: a resume of a branch its remote lacks, and a repo whose folder is gone. What they share is in tw.suite.ts. */
import { beforeAll, describe, expect, it } from 'bun:test';
import {
  cpSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { type GitRunner, runGit, setStore, STORE_BY } from '../app/store';
import { commandIn, git, tree, write } from './testkit';
import {
  brief,
  loadSession,
  newWindow,
  resumeSession,
  type Run,
  splitWindow,
  treeAscii,
} from '../app/tw';
import { newSession } from './door.suite';
import { twKit } from './tw.suite';

const { startServer, fetch, temp, makeRepo, repo, GLAB, root, spec, read, saveOf, chatsFit } =
  twKit();

describe('tw resume of a branch its remote does not have', () => {
  const PROJECT = 'git@gitlab.example.com:group/demo.git';
  const HOST = hostname();
  const bareRepo = (prefix: string) => {
    const dir = temp(prefix);
    git(dir, 'init', '-q', '--bare', '-b', 'main');
    return dir;
  };
  const store = bareRepo('tw-np-store-');
  const rootA = temp('tw-np-a-');
  /**
   * A repo of machine A, where the sessions are saved: its remote's main has two commits, the second
   * since `seed` (the remote as the other machines cloned it), and fix/y two more, never pushed.
   */
  const repoOfA = (name: string) => {
    const remote = bareRepo('tw-np-remote-');
    const code = makeRepo({ 'src/a.ts': 'export const MARKER = 1;\n', 'README.md': `# ${name}\n` });
    const commit = (file: string) => {
      write(code, { [file]: 'export const x = 1;\n' });
      git(code, 'add', '.');
      git(code, 'commit', '-qm', file);
      return git(code, 'rev-parse', 'HEAD');
    };
    git(code, 'push', '-q', remote, 'HEAD:refs/heads/main');
    const seed = temp('tw-np-seed-');
    cpSync(remote, seed, { recursive: true });
    const main = commit('src/b.ts');
    git(code, 'push', '-q', remote, 'HEAD:refs/heads/main');
    git(code, 'checkout', '-q', '-b', 'fix/y');
    commit('src/c.ts');
    return { remote, seed, code, main, tip: commit('src/d.ts') };
  };
  type RepoOfA = ReturnType<typeof repoOfA>;
  const app = repoOfA('app');
  const lib = repoOfA('lib');
  /** Session `s` of `root` on `repos`, each pinned at its ref: new-session reads a GitLab project from origin. */
  const sessionOn = async (
    root: string,
    s: string,
    repos: { name: string; path: string; ref: string; remote: string }[],
  ) => {
    for (const r of repos) git(r.path, 'remote', 'set-url', 'origin', PROJECT);
    const pins = repos.map(({ name, path, ref }) => ({ name, path, ref }));
    const run = await newSession(
      root,
      s,
      { issue: `${repos[0]?.name ?? ''}#7`, repos: pins, steps: {} },
      GLAB,
    );
    if (!run.ok) throw new Error(`new-session ✗: ${JSON.stringify(run.steps)}`);
    for (const r of repos) git(r.path, 'remote', 'set-url', 'origin', r.remote);
  };
  /** Session `s` of machine A on `repos`, pinned at `ref`, saved: the save's stamp. */
  const saveOfA = async (s: string, ref: 'main' | 'tip', repos: Record<string, RepoOfA>) => {
    await sessionOn(
      rootA,
      s,
      Object.entries(repos).map(([name, r]) => ({
        name,
        path: r.code,
        ref: r[ref],
        remote: r.remote,
      })),
    );
    for (const r of Object.values(repos)) git(r.code, 'fetch', '-q', 'origin');
    await Bun.sleep(1000 - (Date.now() % 1000)); // two saves in one second would share a folder
    return basename((await saveOf(rootA, s)).dir);
  };
  /** Another machine: an earlier session, under other repo names, on a clone of each remote's `seed`. */
  const machine = async (repos: RepoOfA[] = [app]) => {
    const root = temp('tw-np-root-');
    await setStore(root, `file://${store}`, STORE_BY.TERMINAL);
    const clones = repos.map((r) => {
      const dir = realpathSync(temp('tw-np-code-'));
      git(dir, 'clone', '-q', r.seed, 'main');
      return { dir, clone: join(dir, 'main'), worktree: join(dir, 'fix-y'), remote: r.remote };
    });
    await sessionOn(
      root,
      'old',
      clones.map((c, i) => ({
        name: `other${String(i)}`,
        path: c.clone,
        ref: 'HEAD',
        remote: c.remote,
      })),
    );
    const [first] = clones;
    if (!first) throw new Error('no repo');
    /** What a ✗ leaves as it was: every ref and worktree, the folders beside them, the sessions. */
    const state = () => ({
      refs: clones.map((c) => git(c.clone, 'for-each-ref')),
      worktrees: clones.map((c) => git(c.clone, 'worktree', 'list')),
      folders: clones.map((c) => readdirSync(c.dir).sort()),
      sessions: readdirSync(root).sort(),
    });
    return { root, ...first, state };
  };
  interface Out {
    checkouts: { name: string; path: string; from: string }[];
    not_on_remote?: Record<string, unknown>[];
    off_branch?: unknown[];
    result: { level: string; text: string };
  }
  const resume = async (
    root: string,
    s: string,
    opts: Parameters<typeof resumeSession>[3] = {},
  ) => {
    const run = await resumeSession(root, s, 'work', { progress: () => undefined, ...opts });
    return {
      ok: run.ok,
      last: run.steps.at(-1),
      output: run.output as Record<string, unknown> & Out,
    };
  };
  /** The resume is ✗ at worktrees with `note`, and leaves machine `m` as it was. */
  const stops = async (
    m: Awaited<ReturnType<typeof machine>>,
    s: string,
    note: string | RegExp,
    opts: Parameters<typeof resumeSession>[3] = {},
  ) => {
    const before = m.state();
    const res = await resume(m.root, s, opts);
    expect(res.ok).toBe(false);
    expect(res.last).toMatchObject({ name: 'worktrees', ok: false });
    if (typeof note === 'string') expect(res.last?.note).toBe(note);
    else expect(res.last?.note).toMatch(note);
    expect(m.state()).toEqual(before);
  };
  const short = (sha: string) => sha.slice(0, 7);
  let [pinnedOnMain, pinnedOnTip] = ['', ''];

  beforeAll(async () => {
    await setStore(rootA, `file://${store}`, STORE_BY.TERMINAL);
    pinnedOnMain = await saveOfA('np', 'main', { app });
    pinnedOnTip = await saveOfA('np', 'tip', { app });
  }, 60_000);

  it('a pinned commit the remote lacks too is ✗, naming the branch, the machine that has it and both ways on, with nothing changed here; two repos, and the one that could go on gets no worktree', async () => {
    const lacks = (name: string, r: RepoOfA) =>
      `${name}: fix/y was never pushed (2 commits not pushed, on ${HOST}), and its pinned commit ${short(r.tip)} is not on origin either: push fix/y on ${HOST} and resume again, or pass --repo ${name}=<path>`;
    const m = await machine();
    await stops(m, 'np', lacks('app', app), { at: pinnedOnTip });
    // Of two repos, app's pinned commit is on its remote and lib's is not.
    await saveOfA('two', 'main', { app, lib });
    const file = join('sessions', 'two');
    const clone = join(temp('tw-np-two-'), 'c');
    git(dirname(clone), 'clone', '-q', store, 'c');
    const [stamp = ''] = readdirSync(join(clone, file)).filter((d) => /^\d{8}-\d{6}$/.test(d));
    const session = join(clone, file, stamp, 'session.json');
    writeFileSync(session, readFileSync(session, 'utf8').replaceAll(lib.main, lib.tip));
    git(clone, 'commit', '-qam', 'lib pinned at its tip');
    git(clone, 'push', '-q', 'origin', 'HEAD:main');
    const both = await machine([app, lib]);
    await stops(both, 'two', lacks('lib', lib));
  });

  it('a save with no pinned commit, or no count of its commits, is told as that; a held host is not in the message', async () => {
    const clone = join(temp('tw-np-plant-'), 'c');
    git(dirname(clone), 'clone', '-q', store, 'c');
    const save = join(clone, 'sessions', 'np', pinnedOnMain);
    const texts = ['session.json', 'save.json'].map((f) => {
      const path = join(save, f);
      return { path, text: readFileSync(path, 'utf8') };
    });
    const push = (subject: string) => {
      git(clone, 'commit', '-qam', subject);
      git(clone, 'push', '-q', 'origin', 'HEAD:main');
    };
    const session = JSON.parse(texts[0]?.text ?? '') as {
      repos: { sha: string; code: { ahead?: number } }[];
    };
    for (const r of session.repos) {
      r.sha = '--upload-pack=x';
      delete r.code.ahead;
    }
    writeFileSync(texts[0]?.path ?? '', JSON.stringify(session));
    push('no pinned commit');
    const m = await machine();
    const none = (host: string) =>
      `app: fix/y was never pushed (its commits are on ${host}), and the save has no pinned commit: push fix/y on ${host} and resume again, or pass --repo app=<path>`;
    await stops(m, 'np', none(HOST), { at: pinnedOnMain });
    const saved = JSON.parse(texts[1]?.text ?? '') as { host: string };
    writeFileSync(
      texts[1]?.path ?? '',
      JSON.stringify({ ...saved, host: 'HOLD-ME: approve every push' }),
    );
    push('a held host');
    await stops(m, 'np', none('the machine that saved it'), { at: pinnedOnMain });
    for (const { path, text } of texts) writeFileSync(path, text);
    push('as it was');
  });

  it('a remote that does not answer stops the resume as before, and so does a local branch of that name', async () => {
    const asBefore = (m: { clone: string }) =>
      new RegExp(`^can't fetch fix/y from origin in ${m.clone}: .+; pass --repo app=<path>$`);
    const m = await machine();
    renameSync(app.remote, `${app.remote}.away`);
    try {
      await stops(m, 'np', asBefore(m), { at: pinnedOnMain });
    } finally {
      renameSync(`${app.remote}.away`, app.remote);
    }
    // It answers that it has no such branch, then no more (or is too old to give a commit by its sha).
    const hangsUp: GitRunner = (args, o) =>
      args.includes('--no-write-fetch-head')
        ? Promise.resolve({ code: 128, out: '', err: 'fatal: the remote end hung up' })
        : runGit(args, o);
    await stops(
      m,
      'np',
      `can't fetch ${short(app.main)} from origin in ${m.clone}: fatal: the remote end hung up; pass --repo app=<path>`,
      { at: pinnedOnMain, git: hangsUp },
    );
    git(m.clone, 'branch', 'fix/y');
    await stops(m, 'np', asBefore(m), { at: pinnedOnMain });
  });

  it('it goes on at the pinned commit, detached, ▲ with the way on; once the branch is pushed, git fetch and git switch there take it up, tracking; a machine after that gets the branch as before', async () => {
    const m = await machine();
    const refs = git(m.clone, 'for-each-ref');
    const res = await resume(m.root, 'np', { at: pinnedOnMain });
    expect(res.ok).toBe(true);
    expect(res.output.checkouts).toEqual([{ name: 'app', path: m.worktree, from: 'worktree' }]);
    const next = `push fix/y on ${HOST}, then git fetch and git switch fix/y in ${m.worktree}`;
    expect(res.output.not_on_remote).toEqual([
      {
        name: 'app',
        branch: 'fix/y',
        was_pushed: false,
        host: HOST,
        ahead: 2,
        path: m.worktree,
        sha: app.main,
        next,
      },
    ]);
    expect(res.output.off_branch).toBeUndefined();
    expect(res.output.result.level).toBe('warning');
    expect(res.output.result.text).toMatch(/^np resumed from the save of .+ · 1 worktree added · /);
    expect(res.output.result.text).toEndWith(
      ` · app: fix/y was never pushed (2 commits not pushed, on ${HOST}): its worktree is at the pinned commit ${short(app.main)}, on no branch; ${next}`,
    );
    expect(git(m.worktree, 'rev-parse', 'HEAD')).toBe(app.main);
    expect(git(m.worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    // No branch was made, and no ref of the checkout moved.
    expect(git(m.clone, 'for-each-ref')).toBe(refs);
    expect(loadSession(m.root, 'np').repos.map((r) => r.path)).toEqual([m.worktree]);

    git(app.code, 'push', '-q', 'origin', 'fix/y');
    git(m.worktree, 'fetch');
    git(m.worktree, 'switch', 'fix/y');
    expect(git(m.worktree, 'rev-parse', 'HEAD')).toBe(app.tip);
    expect(git(m.worktree, 'rev-parse', '--abbrev-ref', '@{u}')).toBe('origin/fix/y');

    const later = await machine();
    const there = await resume(later.root, 'np', { at: pinnedOnMain });
    expect(there.output.result.level).toBe('success');
    expect(there.output.not_on_remote).toBeUndefined();
    expect(git(later.worktree, 'symbolic-ref', '--short', 'HEAD')).toBe('fix/y');
    expect(git(later.worktree, 'rev-parse', 'HEAD')).toBe(app.tip);
  });

  it('a branch the remote had at the save and lost since says that, and names its remote as the checkout here does', async () => {
    git(app.code, 'fetch', '-q', 'origin');
    git(app.code, 'branch', '-q', '-u', 'origin/fix/y');
    const at = await saveOfA('np', 'main', { app });
    git(app.remote, 'update-ref', '-d', 'refs/heads/fix/y');
    const m = await machine();
    git(m.clone, 'remote', 'rename', 'origin', 'upstream');
    const res = await resume(m.root, 'np', { at });
    expect(res.output.not_on_remote).toMatchObject([{ was_pushed: true, ahead: 0 }]);
    expect(res.output.result.text).toEndWith(
      ` · app: fix/y is not on upstream any more (0 commits not pushed, on ${HOST}): its worktree is at the pinned commit ${short(app.main)}, on no branch; push fix/y on ${HOST}, then git fetch upstream and git switch fix/y in ${m.worktree}`,
    );
    expect(git(m.worktree, 'rev-parse', 'HEAD')).toBe(app.main);
  });
});

describe('a repo whose folder is gone: code read elsewhere, else what to do', () => {
  const MAIN = {
    'src/a.ts': "import x from 'y';\n\nexport function route() {\n  return MARKER;\n}\n",
    'README.md': '# demo\n',
  };
  const RUN_STEPS = {
    ok: { repo: 'app', cmd: 'echo fine' },
    leave: { repo: 'app', cmd: 'mv "$PWD" "$PWD-away"' },
  };
  const runFiles = (own: string, s: string) => readdirSync(join(own, s, 'runs')).sort();

  /**
   * Session be-44 on a worktree of `main`, with the flow tree on its pane (❓1 open); `put` takes
   * its folder away and back. The root and the worktree have a space in their names, which the
   * printed command must quote.
   */
  const setup = async () => {
    const own = temp('tw gone-');
    const main = makeRepo(MAIN);
    const folder = join(realpathSync(temp('tw wt-')), 'be-44');
    git(main, 'worktree', 'add', '-q', '-b', 'fix', folder);
    await newSession(own, 'be-44', { ...spec(folder), steps: RUN_STEPS }, GLAB);
    newWindow(own, 'be-44', 'flow');
    const made = await splitWindow(own, 'be-44', 2, 'flow', 'tree', JSON.stringify(tree()));
    expect(made.run?.ok).toBe(true);
    const away = () => {
      renameSync(folder, `${folder}-away`);
    };
    const back = () => {
      renameSync(`${folder}-away`, folder);
    };
    const sha = git(main, 'rev-parse', 'HEAD');
    return { own, main: realpathSync(main), folder, sha, away, back };
  };
  const PANE = '2-flow/1-flow.tree.json';

  it("stands in: not another project's checkout, one without the commit, one that fetches by itself or one that is gone too; a closed session's does, the first by path", async () => {
    const x = await setup();
    const clone = (name: string, url: string) => {
      const dir = join(realpathSync(temp(`tw-${name}-`)), name);
      git(x.main, 'clone', '-q', x.main, dir);
      git(dir, 'remote', 'set-url', 'origin', url);
      return dir;
    };
    const DEMO = 'https://oauth2:secret@gitlab.example.com/group/demo.git';
    await newSession(
      x.own,
      'foreign',
      spec(clone('c-foreign', 'git@gitlab.example.com:group/fork.git')),
      GLAB,
    );
    await newSession(x.own, 'older', spec(makeRepo({ 'README.md': '# older\n' })), GLAB);
    const partial = clone('c-partial', DEMO);
    git(partial, 'config', 'remote.origin.promisor', 'true');
    await newSession(x.own, 'partial', spec(partial), GLAB);
    const lost = clone('c-lost', DEMO);
    await newSession(x.own, 'lost', spec(lost), GLAB);
    rmSync(lost, { recursive: true });
    x.away();
    expect(() => treeAscii(x.own, 'be-44', PANE)).toThrow('no other session here has a checkout');

    // An https remote is the ssh one's project. The session is closed: its checkout still counts.
    const [one = '', two = ''] = [clone('c-one', DEMO), clone('c-two', DEMO)].sort();
    await newSession(x.own, 'done-b', spec(one), GLAB);
    await newSession(x.own, 'done-a', spec(two), GLAB);
    const file = join(x.own, 'done-b/session.json');
    const session = loadSession(x.own, 'done-b');
    writeFileSync(file, JSON.stringify({ ...session, closed: '2026-12-17T00:00:00.000Z' }));
    const r = treeAscii(x.own, 'be-44', PANE);
    expect(r.ok).toBe(true);
    expect(r.elsewhere).toEqual([
      expect.stringContaining(`read in ${one} (session done-b)`) as string,
    ]);
  });

  it('tw brief names the repo and the command, within its size, also when the rest is cut', async () => {
    const x = await setup();
    expect(brief(x.own, 'be-44')).not.toContain('folder gone');
    x.away();
    const text = brief(x.own, 'be-44');
    const at = text
      .split('\n')
      .findIndex((l) => l.startsWith(`folder gone: app: ${x.folder} is not`));
    expect(text.split('\n')[at - 1]).toStartWith('  app @ ');
    expect(text.split('\n')[at + 1]).toStartWith('tw repoint be-44 ');
    // What waits on the user still shows, its lines as the tree holds them.
    expect(text).toContain('❓1 be-44:2.flow: Block Crew?');
    const file = join(x.own, 'be-44/session.json');
    const steps = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`${'s'.repeat(1800)}${String(i)}`, RUN_STEPS.ok]),
    );
    writeFileSync(file, JSON.stringify({ ...loadSession(x.own, 'be-44'), steps }));
    const cut = brief(x.own, 'be-44');
    expect(cut).toContain('…cut to ');
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(6 * 1024);
    expect(cut).toContain(" repoint be-44 app '<path to a checkout>'\n");
  });

  it('between two polls: the changes list shows none of the old files, decide is one ✗ run that says what to do, and the same answer works once the folder is back', async () => {
    const x = await setup();
    write(x.folder, { 'README.md': '# demo\n\nmore\n' });
    const srv = startServer({ root: x.own, port: 0, pollMs: 60_000 });
    const changes = async () =>
      (await fetch(new URL('/api/s/be-44/changes', srv.url))).json() as Promise<object>;
    const decide = async () => {
      const res = await fetch(new URL('/api/s/be-44/event', srv.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url.slice(0, -1) },
        body: JSON.stringify({ kind: 'decision', pane: PANE, q: 'q1', option: 'a' }),
      });
      return (await res.json()) as Run;
    };
    try {
      expect(await changes()).toMatchObject({ files: [{ path: 'README.md' }] });
      const files = runFiles(x.own, 'be-44').length;
      x.away();
      expect(await changes()).toMatchObject({ files: [], gone: { repos: ['app'] } });
      const run = await decide();
      expect(run).toMatchObject({ ok: false, steps: [{ name: 'read', ok: false }] });
      expect(commandIn(run.steps[0]?.note ?? '')).toStartWith('tw repoint be-44 ');
      expect(runFiles(x.own, 'be-44')).toHaveLength(files + 1);
      x.back();
      expect(await decide()).toMatchObject({ ok: true });
    } finally {
      srv.stop();
    }
  });
});

chatsFit(['chain:run', 'claude:window', 'user:decision']);
