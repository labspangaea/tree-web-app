import { afterAll, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Tree } from '../app/tree';
import {
  decidePane,
  loadSession,
  newWindow,
  splitWindow,
  treeAscii,
  type Run,
  type RunOutput,
} from '../app/tw';
import { field } from '../shared/narrow';
import {
  askAlone,
  askApp,
  asking,
  collect,
  deploy,
  ladder,
  mrDraft,
  newSession,
  refusal,
  runStep,
} from './door.suite';
import { stubbed } from './stubbed';
import { appOf, browser, commandIn, freePort, git, tree, until, write } from './testkit';

/**
 * A session's repo whose folder is gone, and the root of each profile, `<base>/<profile>`. What `tw`
 * makes of the answers (its exit code, its stderr, the path of its launcher) is tested in the plugin.
 */

setDefaultTimeout(20_000);
const { dirs, clean } = stubbed();
/** Stops every app a test started, also when the test failed. */
const stops: (() => unknown)[] = [];
afterAll(async () => {
  await Promise.all(stops.map((stop) => stop()));
  clean();
});

const MAIN = {
  'src/a.ts': "import x from 'y';\n\nexport function route() {\n  return MARKER;\n}\n",
  'README.md': '# demo\n',
};
/** `files` in one commit; `origin` is the GitLab project g/demo. */
function makeRepo(files: Record<string, string>): string {
  const dir = realpathSync(dirs.temp('fo-repo-'));
  write(dir, files);
  for (const args of [
    ['init', '-q'],
    ['add', '.'],
    ['commit', '-qm', 'first'],
    ['remote', 'add', 'origin', 'git@gitlab.example.com:g/demo.git'],
    ['update-ref', 'refs/remotes/origin/development', 'HEAD'],
  ])
    git(dir, ...args);
  return dir;
}
const spec = (path: string) => ({
  issue: 'app#7',
  repos: [{ name: 'app', path, ref: 'HEAD' }],
  steps: {},
});
/** A worktree of `main`, at its commit. */
function worktree(main: string, name: string): string {
  const folder = join(realpathSync(dirs.temp('fo wt-')), name);
  git(main, 'worktree', 'add', '-q', '-b', 'fix', folder);
  return folder;
}

describe('a repo whose folder is gone: code read elsewhere, else what to do', () => {
  const RUN_STEPS = {
    ok: { repo: 'app', cmd: 'echo fine' },
    leave: { repo: 'app', cmd: 'mv "$PWD" "$PWD-away"' },
  };
  /** What a raw failure of Bun or git in a missing folder reads like: never shown. */
  const RAW = /ENOENT|posix_spawn|no such file/i;
  const PANE = '1-flow/1-flow.tree.json';
  const APP_SETTLES_MS = 1000;
  const runFiles = (own: string) => readdirSync(join(own, 'be-44', 'runs')).sort();
  const textOf = (own: string, path: string) => readFileSync(join(own, 'be-44', path), 'utf8');

  /**
   * Session be-44 on a worktree of `main`, with the flow tree on its pane (❓1 open); `away` and `back`
   * take its folder away and back. The root and the worktree have a space in their names.
   */
  const setup = async () => {
    const own = dirs.temp('fo gone-');
    const main = makeRepo(MAIN);
    const folder = worktree(main, 'be-44');
    await newSession(own, 'be-44', { ...spec(folder), steps: RUN_STEPS });
    newWindow(own, 'be-44', 'flow');
    const made = await splitWindow(own, 'be-44', 1, 'flow', 'tree', JSON.stringify(tree()));
    expect(made.run?.ok).toBe(true);
    const elsewhere = `${folder}-away`;
    return {
      own,
      main,
      folder,
      sha: git(main, 'rev-parse', 'HEAD'),
      away: () => {
        renameSync(folder, elsewhere);
      },
      back: () => {
        renameSync(elsewhere, folder);
      },
    };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;
  /** Another session of the same project: be-45, in `main` itself. */
  const second = (x: Setup) => newSession(x.own, 'be-45', spec(x.main));
  /** Why the app refused; never in the words of a raw failure. */
  const refused = async (asked: Promise<unknown>) => {
    const why = await refusal(asked);
    expect(why.message).not.toMatch(RAW);
    return why;
  };
  const changes = (own: string, query = '') => askAlone(own, `/api/s/be-44/read/changes${query}`);
  const drawnTree = (own: string) => askAlone(own, '/api/s/be-44/read/tree?pane=1.flow');

  it("decide, tree and the tree's render read another session's checkout of the project, say which, and leave it and session.json as they were", async () => {
    const x = await setup();
    await second(x);
    x.away();
    const app = browser().startServer({ root: x.own, port: 0, lanPort: 0, setupPort: 0 });
    stops.push(app.stop);
    // The app refreshes a stale index once, when it starts to watch a repo.
    await Bun.sleep(APP_SETTLES_MS);
    const state = () => ({
      session: textOf(x.own, 'session.json'),
      refs: git(x.main, 'for-each-ref'),
      files: readdirSync(join(x.main, '.git')).sort(),
      index: statSync(join(x.main, '.git/index')).mtimeMs,
    });
    const before = state();
    const said = `app: ${x.folder} is not there any more, so its code at ${x.sha.slice(0, 7)} was read in ${x.main} (session be-45)`;

    const drawn = await splitWindow(x.own, 'be-44', 1, 'again', 'tree', JSON.stringify(tree()));
    expect(drawn.run?.ok).toBe(true);
    expect(drawn.run?.steps.find((r) => r.name === 'validate')?.note).toBe(said);

    const at = { root: x.own, port: app.port };
    expect(await askApp(at, '/api/s/be-44/read/tree?pane=1.flow')).toMatchObject({
      ok: true,
      elsewhere: [said],
      ascii: expect.stringContaining('src/a.ts:4') as string,
    });

    const run = await decidePane(x.own, 'be-44', PANE, 'q1', 'a');
    expect(run).toMatchObject({ ok: true, output: { applied: { q: 'q1', option: 'a' } } });
    expect(run.steps.map((r) => r.note)).toEqual([
      said,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(state()).toEqual(before);
    app.stop();
  });

  it('with no other checkout, decide and tree are ✗ with what to do in their note, the pane as it was; the folder back, they work', async () => {
    const x = await setup();
    x.away();
    const pane = textOf(x.own, PANE);
    const said = new RegExp(
      `^app: ${x.folder} is not there any more, and no other session here has a checkout of gitlab\\.example\\.com/g/demo with ${x.sha.slice(0, 7)}\\. Put the folder back, or point session be-44 at another checkout with this command, which keeps everything else \\(write the checkout's path for <path to a checkout>\\):\n`,
    );
    const run = await decidePane(x.own, 'be-44', PANE, 'q1', 'a');
    expect(run).toMatchObject({ ok: false, output: null });
    expect(run.steps.map((r) => [r.name, r.ok])).toEqual([['read', false]]);
    const note = run.steps[0]?.note ?? '';
    expect(note).toMatch(said);
    expect(commandIn(note)).toBe(`tw repoint be-44 app '<path to a checkout>'`);
    const drawn = await splitWindow(x.own, 'be-44', 1, 'flow', 'tree', JSON.stringify(tree()));
    expect(drawn.run).toMatchObject({ ok: false });
    expect(drawn.run?.steps.at(-1)).toMatchObject({ name: 'validate', note });
    expect(await refused(drawnTree(x.own))).toMatchObject({ exit: 1, message: note });
    expect(textOf(x.own, PANE)).toBe(pane);
    // The MR draft reads its trees the same way, and stops before it writes one.
    expect((await refused(mrDraft(x.own, 'be-44', 'app', {}))).message).toMatch(said);
    expect(existsSync(join(x.own, 'be-44/2-ship'))).toBe(false);
    for (const f of runFiles(x.own)) expect(textOf(x.own, `runs/${f}`)).not.toMatch(RAW);

    x.back();
    expect((await decidePane(x.own, 'be-44', PANE, 'q1', 'a')).ok).toBe(true);
  });

  it('a folder that is there but no git checkout says so; a repo the tree does not cite stops nothing', async () => {
    const x = await setup();
    const other = makeRepo({ 'b.ts': 'export {};\n' });
    const repos = [
      { name: 'app', path: x.folder, ref: 'HEAD' },
      { name: 'web', path: other, ref: 'HEAD' },
    ];
    await newSession(x.own, 'be-44', { issue: ['app#7', 'web#7'], repos, steps: {} });
    rmSync(join(other, '.git'), { recursive: true });
    expect(treeAscii(x.own, 'be-44', PANE)).toMatchObject({ ok: true, elsewhere: [] });
    expect((await runStep(x.own, 'be-44', 'ok')).ok).toBe(true);
    const { exit, message } = await refused(changes(x.own));
    expect(exit).toBe(1);
    expect(message).toStartWith(`web: ${other} is no git checkout any more`);
    // Only the repo that is gone is in the command.
    expect(commandIn(message)).toBe("tw repoint be-44 web '<path to a checkout>'");
  });

  it('run, ladder, deploy and changes are refused before they start; the command points the session at the other checkout, with everything kept', async () => {
    const x = await setup();
    await second(x);
    await decidePane(x.own, 'be-44', PANE, 'q1', 'b');
    x.away();
    const was = loadSession(x.own, 'be-44');
    const files = runFiles(x.own);
    const chat = textOf(x.own, 'chat.jsonl');
    const never = () => {
      throw new Error('it started');
    };
    process.env.TREE_WEB_DEPLOY_URLS = JSON.stringify({ app: 'http://127.0.0.1:9/version' });
    try {
      for (const asked of [
        () => runStep(x.own, 'be-44', 'ok', { begun: never }),
        () => ladder(x.own, 'be-44', ['ok'], { before: never }),
        () => deploy(x.own, 'be-44', { app: x.sha }, never),
        () => changes(x.own),
        () => changes(x.own, '?base=mr'),
      ]) {
        const { exit, message } = await refused(asked());
        expect(exit).toBe(1);
        expect(message).toBe(
          `app: ${x.folder} is not there any more; ${x.main} (session be-45) has its commit ${x.sha.slice(0, 7)}. Put the folder back, or point session be-44 at another checkout with this command, which keeps everything else:\ntw repoint be-44 app ${x.main}`,
        );
      }
    } finally {
      Reflect.deleteProperty(process.env, 'TREE_WEB_DEPLOY_URLS');
    }
    // Nothing started: no record, no log, no window, no chat line.
    expect(runFiles(x.own)).toEqual(files);
    const folders = readdirSync(join(x.own, 'be-44'));
    expect(folders.filter((d) => /runs$|deployment$/.test(d))).toEqual(['runs']);
    expect(textOf(x.own, 'chat.jsonl')).toBe(chat);

    await askAlone(x.own, '/api/s/be-44/act', { do: 'repoint', moves: { app: x.main } });
    const now = loadSession(x.own, 'be-44');
    expect(now.repos).toEqual([{ ...was.repos[0]!, path: x.main }]);
    expect({ issue: now.issue, steps: now.steps, title: now.title }).toEqual({
      issue: was.issue,
      steps: was.steps,
      title: was.title,
    });
    expect(treeAscii(x.own, 'be-44', PANE)).toMatchObject({ ok: true, elsewhere: [] });
    expect((JSON.parse(textOf(x.own, PANE)) as Tree).questions[0]?.answer).toBe('b');
    expect((await runStep(x.own, 'be-44', 'ok')).ok).toBe(true);
    expect(await changes(x.own)).toMatchObject({ files: [] });
  });

  it('a folder that goes while work runs: the step, the next rung and a waiting deploy say what to do', async () => {
    const x = await setup();
    const gone = `app: ${x.folder} is not there any more`;
    // Gone between the check and the step's process, whose raw failure is what gets reported.
    const id = await asking(x.own, async (ask) => {
      const at = '/api/s/be-44/runs';
      const begun = await ask(at, { chain: 'run', step: 'ok', pid: process.pid });
      x.away();
      const failed = "ENOENT: no such file or directory, posix_spawn 'sh'";
      const report = `${at}/${String(field(begun, 'run'))}/report` as const;
      return String(field(await ask(report, { seq: 1, end: { failed } }), 'id'));
    });
    const text = textOf(x.own, `runs/${id}.json`);
    expect(text).not.toMatch(RAW);
    const run = JSON.parse(text) as Run<RunOutput>;
    expect(run.ok).toBe(false);
    expect(run.steps.at(-1)).toMatchObject({ name: 'exec', ok: false });
    expect(run.steps.at(-1)?.note).toStartWith(gone);
    x.back();

    const lad = await ladder(x.own, 'be-44', ['leave', 'ok'], { keepGoing: true });
    const { rungs } = lad.output as {
      rungs: { step: string; run: string | null; level: string; text: string }[];
    };
    expect(rungs[0]).toMatchObject({ step: 'leave', level: 'success' });
    expect(rungs[1]).toMatchObject({ step: 'ok', run: null, level: 'error' });
    expect(rungs[1]?.text).toStartWith(gone);
    x.back();

    process.env.TREE_WEB_DEPLOY_URLS = JSON.stringify({ app: 'http://127.0.0.1:9/version' });
    try {
      const ended = await deploy(x.own, 'be-44', { app: x.sha }, () => {
        x.away();
        return { fetch: 1, wait: 2, failed: 'app: no checkout any more', gone: true };
      });
      expect(ended.ok).toBe(false);
      const last = ended.steps.at(-1);
      expect(last).toMatchObject({ name: 'wait', ok: false });
      expect(last?.note).toStartWith(gone);
      expect(textOf(x.own, ended.pane ?? '')).toMatch(
        /is not there any more[^\n]*\n[^\n]*\btw repoint be-44 [^\n]*\nSTOPPED\n$/,
      );
    } finally {
      Reflect.deleteProperty(process.env, 'TREE_WEB_DEPLOY_URLS');
    }
  });

  it('the server, with no restart: a folder that goes is said (sessions, changes, preview, pane, commits) and so is its return', async () => {
    const x = await setup();
    write(x.folder, { 'README.md': '# demo\n\nmore\n' });
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const web = browser();
    const srv = web.startServer({ root: x.own, port: 0, lanPort: 0, setupPort: 0, pollMs: 50 });
    const abort = new AbortController();
    const stream = await web.fetch(`${srv.url}events`, { signal: abort.signal });
    /** The page's event stream, but for what a test has dealt with. */
    let events = '';
    const heard = (async () => {
      try {
        for await (const part of stream.body!.pipeThrough(new TextDecoderStream())) events += part;
      } catch {
        // Ended by `abort`.
      }
    })();
    const sent = (event: string) =>
      until(() =>
        events
          .split('\n\n')
          .slice(0, -1)
          .some((e) => e.includes(`event: ${event}\n`) && e.includes('"s":"be-44"')),
      );
    /** Waits for the `repos` event the last change sends, and forgets all there is. */
    const told = async () => {
      await sent('repos');
      events = '';
    };
    const texts: string[] = [];
    const get = async (path: string) => {
      const res = await web.fetch(new URL(`/api/${path}`, srv.url));
      const text = await res.text();
      texts.push(text);
      return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
    };
    const preview = () =>
      get(`s/be-44/pending/preview?${new URLSearchParams({ pane: PANE, q: 'q1' }).toString()}`);
    const file = 's/be-44/changes?repo=app&path=README.md';
    const repos = async () => {
      const { body } = await get('sessions');
      const all = body as unknown as { id: string; repos: { gone?: true }[] }[];
      return all.find((r) => r.id === 'be-44')?.repos;
    };
    try {
      expect((await get('s/be-44/changes')).body).toMatchObject({ files: [{ path: 'README.md' }] });
      expect(await repos()).toHaveLength(1);
      expect((await repos())?.[0]?.gone).toBeUndefined();

      x.away();
      await told();
      const said = expect.stringMatching(
        new RegExp(`^app: ${x.folder} is not there any more, and no other session here`),
      ) as string;
      expect(await repos()).toMatchObject([{ name: 'app', gone: true }]);
      for (const base of ['', '?base=mr'])
        expect((await get(`s/be-44/changes${base}`)).body).toEqual({
          base: base ? 'mr' : 'HEAD',
          files: [],
          gone: { repos: ['app'], text: said },
        });
      expect(await get(file)).toEqual({ status: 410, body: { error: said } });
      expect(await preview()).toEqual({ status: 410, body: { error: said } });
      // Never read before the folder went: drawn without its code, beside what to do.
      const pane = await get(`s/be-44/w/${PANE}`);
      expect(pane.body).toMatchObject({ problems: [said] });
      expect(pane.body.html).toContain('src/a.ts');
      expect((await get('s/be-44/pending')).body).toMatchObject({ items: [{ q: 'q1' }] });
      expect((await get(`s/be-44/commits?q=${x.sha}`)).body).toEqual({});

      // Another session's checkout appears: the preview and the commits read there.
      await second(x);
      const elsewhere = expect.stringContaining(`was read in ${x.main} (session be-45)`) as string;
      expect(await preview()).toMatchObject({ status: 200, body: { elsewhere: [elsewhere] } });
      expect((await get(`s/be-44/commits?q=${x.sha}`)).body).toEqual({
        [x.sha]: { repo: 'app', sha: x.sha },
      });

      x.back();
      // Not `told`, which forgets every event: `changes` may be there as soon as `repos` is.
      await sent('repos');
      expect((await repos())?.[0]?.gone).toBeUndefined();
      await sent('changes');
      const list = await get('s/be-44/changes');
      expect(list.body).toMatchObject({ files: [{ path: 'README.md' }] });
      expect(list.body).not.toHaveProperty('gone');
      expect((await get(file)).status).toBe(200);
      expect((await preview()).body).toMatchObject({ elsewhere: [] });
      const again = await get(`s/be-44/w/${PANE}`);
      expect(again.body).toMatchObject({ problems: [] });
      expect(again.body.html).toContain('src/a.ts:4');

      // Pointed at another checkout, as the command says: told too.
      events = '';
      x.away();
      await told();
      const { gone } = (await get('s/be-44/changes')).body;
      expect(commandIn(String(field(gone, 'text')))).toBe(`tw repoint be-44 app ${x.main}`);
      const moves = { do: 'repoint', moves: { app: x.main } };
      await askApp({ root: x.own, port: srv.port }, '/api/s/be-44/act', moves);
      await told();
      expect((await get('s/be-44/changes')).body).not.toHaveProperty('gone');
      expect(texts.join('\n')).not.toMatch(RAW);
    } finally {
      abort.abort();
      await heard;
      srv.stop();
      errors.mockRestore();
    }
  });
});

describe('profiles, without TREE_WEB_ROOT (HOME is a temporary folder)', () => {
  /** What picks a profile, a root or a port: each app gets its own. */
  const PICKS = /^(?:CLAUDE_CONFIG_DIR|TREE_WEB_(?:PROFILE|ROOT|PORT|LAN_PORT|SETUP_PORT))$/;
  const baseOf = (home: string) => join(home, '.cache', 'tree-web');
  /**
   * The app's own program, on free ports, with `home` as HOME: `root` is where it must work, from
   * which its key is read, so an app on any other root answers nothing here.
   */
  async function appIn(home: string, root: string, picks: Record<string, string>) {
    const inherited = Object.entries(process.env).filter(([k]) => !PICKS.test(k));
    const port = freePort();
    const env = { ...Object.fromEntries(inherited), HOME: home, ...picks, TREE_WEB_PORT: port };
    const app = appOf(env);
    stops.push(app.down);
    await app.up();
    const ask = (path: `/${string}`, body?: object) =>
      askApp({ root, port: Number(port) }, path, body);
    return {
      ask,
      down: app.down,
      /** `tw new-session`: whether it is ✓. */
      session: async (s: string, path: string) => {
        const repos = [{ name: 'app', path, ref: 'HEAD' }];
        const run = await collect(ask, `/api/s/${s}`, { issue: ['app#7'], repos, steps: [] });
        return field(run, 'ok');
      },
      refused: (s: string, what: string) => refusal(ask(`/api/s/${s}/read/${what}`)),
    };
  }
  const appAs = (home: string, profile: 'work' | 'personal') =>
    appIn(home, join(baseOf(home), profile), { TREE_WEB_PROFILE: profile });

  it("a repo's folder that is gone: no checkout of the other profile's sessions stands in, and the command to paste names the profile", async () => {
    const home = dirs.temp('fo-home-gone-');
    const main = makeRepo({ 'README.md': '# demo\n' });
    const folder = worktree(main, 'gone');
    const short = git(main, 'rev-parse', 'HEAD').slice(0, 7);
    const [personal, work] = [await appAs(home, 'personal'), await appAs(home, 'work')];
    expect(await personal.session('pv', folder)).toBe(true);
    expect(await work.session('wk', main)).toBe(true);
    rmSync(folder, { recursive: true });
    const gone = `app: ${folder} is not there any more`;
    const alone = await personal.refused('pv', 'changes');
    expect(alone.exit).toBe(1);
    expect(alone.message).toContain(
      `${gone}, and no other session of profile personal has a checkout of gitlab.example.com/g/demo with ${short}. `,
    );
    expect(alone.message).not.toContain(main);
    expect(commandIn(alone.message)).toBe(
      "TREE_WEB_PROFILE=personal tw repoint pv app '<path to a checkout>'",
    );
    // A session of the same profile stands in.
    expect(await personal.session('pv-2', main)).toBe(true);
    const found = (await personal.refused('pv', 'changes')).message;
    expect(found).toContain(`${gone}; ${main} (session pv-2) has its commit ${short}. `);
    expect(commandIn(found)).toBe(`TREE_WEB_PROFILE=personal tw repoint pv app ${main}`);
    await personal.ask('/api/s/pv/act', { do: 'repoint', moves: { app: main } });
    expect(await personal.ask('/api/s/pv/read/changes')).toMatchObject({ files: [] });
    const sessions = (profile: string) =>
      readdirSync(join(baseOf(home), profile))
        .filter((n) => existsSync(join(baseOf(home), profile, n, 'session.json')))
        .sort();
    expect([sessions('personal'), sessions('work')]).toEqual([['pv', 'pv-2'], ['wk']]);
    await Promise.all([personal.down(), work.down()]);
  });

  it('works in <base>/<profile>: the app makes the root, brief names the profile first; the other profile has no such session', async () => {
    const home = dirs.temp('fo-home-');
    const base = baseOf(home);
    const CLAUDE_CONFIG_DIR = join(home, '.claude-personal');
    const personal = await appIn(home, join(base, 'personal'), { CLAUDE_CONFIG_DIR });
    expect(await personal.session('pv', makeRepo(MAIN))).toBe(true);
    expect(existsSync(join(base, 'personal', 'pv', 'session.json'))).toBe(true);
    const brief = String(field(await personal.ask('/api/s/pv/read/brief'), 'text'));
    const [first, dir] = brief.split('\n');
    expect(first).toBe('pv · T · profile personal');
    expect(dir).toBe(`dir: ${join(base, 'personal', 'pv')}`);
    // TREE_WEB_PROFILE comes before CLAUDE_CONFIG_DIR: work's root has no session pv.
    const picks = { CLAUDE_CONFIG_DIR, TREE_WEB_PROFILE: 'work' };
    const work = await appIn(home, join(base, 'work'), picks);
    expect(await work.refused('pv', 'brief')).toMatchObject({
      exit: 1,
      message: `no session pv in ${join(base, 'work')}; profile personal has it: put TREE_WEB_PROFILE=personal before every command for it, up and the watch too`,
    });
    expect(readdirSync(base).sort()).toEqual(['personal', 'work']);
    await Promise.all([personal.down(), work.down()]);
  });

  it('a session an older version left in the base itself, from before profiles: the error says so; with TREE_WEB_ROOT, not', async () => {
    const home = dirs.temp('fo-home-old-');
    const base = baseOf(home);
    write(base, { 'old/session.json': '{}' });
    const hint = `; ${base} holds it, from an older version of tree-web (before profiles): convert it with that version first (its tw migrate)`;
    const own = join(home, 'own');
    const work = await appAs(home, 'work');
    for (const [app, root, more] of [
      [work, join(base, 'work'), hint],
      [await appAs(home, 'personal'), join(base, 'personal'), hint],
      [await appIn(home, own, { TREE_WEB_ROOT: own }), own, ''],
    ] as const) {
      const none = { exit: 1, message: `no session old in ${root} (run new-session first)${more}` };
      // brief reads session.json (loadSession), the guard only needs the folder (sessionDir).
      expect(await app.refused('old', 'brief')).toMatchObject(none);
      const check = { do: 'check', direction: 'in', text: 'hello' };
      expect(await refusal(app.ask('/api/s/old/act', check))).toMatchObject(none);
    }
    // Without the flat copy, the plain error.
    expect((await work.refused('nope', 'brief')).message).toBe(
      `no session nope in ${join(base, 'work')} (run new-session first)`,
    );
  });

  it('the base as a symlink to a folder of another name is the base all the same', async () => {
    const home = dirs.temp('fo-link-');
    const real = join(dirs.temp('fo-link-real-'), 'old-name');
    write(real, { 'old/session.json': '{}' });
    mkdirSync(join(home, '.cache'));
    const base = baseOf(home);
    symlinkSync(real, base);
    const app = makeRepo({ 'a.txt': '1\n' });
    const personal = await appAs(home, 'personal');
    expect(await personal.session('ln', app)).toBe(true);
    rmSync(app, { recursive: true, force: true });
    // The profile is known by the link's path: the command to paste names it, not the root.
    expect((await personal.refused('ln', 'changes')).message).toContain(
      '\nTREE_WEB_PROFILE=personal tw repoint ln',
    );
    expect((await personal.refused('old', 'brief')).message).toContain(
      `; ${base} holds it, from an older version`,
    );
    // The session is in the folder the link points to, and nothing in it names either folder.
    const session = readFileSync(join(real, 'personal', 'ln', 'session.json'), 'utf8');
    expect([session.includes(real), session.includes(base)]).toEqual([false, false]);
  });
});
