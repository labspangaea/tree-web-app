/**
 * What the tests of tw.ts share (tw*.test.ts): the chains as the CLI runs them (in-process, against
 * temporary git repos and a stub `glab`), the CLI wrapper itself (spawned: stdout JSON, exit codes), and
 * the server on a free port. Each file has a root of its own, and its tests run in order: a later one may
 * use the session an earlier one made.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hasNoFreeText } from '../app/chatline';
import { newSecret } from '../shared/contract';
import { browser, git, STUB_SECRET, tempDirs, tree, write } from './testkit';
import { brief, type Run, signedText } from '../app/tw';
import { ask, askAlone, askJob, refusal, shot } from './door.suite';

/** The app's own program. */
export const TW = resolve(import.meta.dir, '../app/tw.ts');
/** How long a wait for an event or a state gives up after: under the test's 20 s, so it says what it waited for. */
export const WAIT_MS = 15_000;
/** An ask's record, as far as its signature covers it. */
export type SignedAsk = Parameters<typeof signedText>[2];
export const TREE_PANE = '3-flow/1-flow.tree.json';
/** A 1×1 PNG. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

/** What one file of them works with, made for it alone: a root, a repo and the stubs. Call it once per file. */
export function twKit() {
  const { startServer, fetch, letIn, post: pagePost } = browser();
  // These tests run the CLI and the server as real processes (the guard's stub judge, git, a
  // stand-in agent): on a busy machine one can take longer than bun's 5 s default, which then
  // cuts it off and leaves its processes running.
  setDefaultTimeout(20_000);
  const dirs = tempDirs();
  /** Every temporary folder of this file, so the last test can read each chat the others wrote. */
  const made: string[] = [];
  const temp = (prefix: string) => {
    const dir = dirs.temp(prefix);
    made.push(dir);
    return dir;
  };
  afterAll(dirs.clean);

  /** `files` in one commit; `origin` is a GitLab ssh remote and origin/development is that commit. */
  function makeRepo(files: Record<string, string>): string {
    const dir = temp('tw-repo-');
    write(dir, files);
    git(dir, 'init', '-q');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'first');
    git(dir, 'remote', 'add', 'origin', 'git@gitlab.example.com:group/demo.git');
    git(dir, 'update-ref', 'refs/remotes/origin/development', 'HEAD');
    return dir;
  }

  // src/a.ts: MARKER on line 4.
  const repo = makeRepo({
    'src/a.ts': "import x from 'y';\n\nexport function route() {\n  return MARKER;\n}\n",
    '.gitignore': 'dist/\n*.log\n',
    'README.md': '# demo\n',
  });
  const head = git(repo, 'rev-parse', 'HEAD');
  const WEB = 'https://gitlab.example.com/group/demo';

  /** A stub for `glab api <endpoint> --hostname <host>`: logs its args, prints the issue or the notes. */
  const stub = temp('tw-glab-');
  const GLAB = join(stub, 'glab');
  const GLAB_FAILS = join(stub, 'glab-fails');
  writeFileSync(
    GLAB,
    `#!/bin/sh\necho "$*" >> "${stub}/calls"\ncase "$2" in\n  */notes*) cat "${stub}/notes.json" ;;\n  *) cat "${stub}/issue.json" ;;\nesac\n`,
  );
  writeFileSync(GLAB_FAILS, '#!/bin/sh\necho "401 Unauthorized" >&2\nexit 1\n');
  chmodSync(GLAB, 0o755);
  chmodSync(GLAB_FAILS, 0o755);
  writeFileSync(
    join(stub, 'issue.json'),
    JSON.stringify({
      title: 'Guard Crew on /x',
      description:
        'Steps <script>alert(1)</script> and [click](javascript:alert(1)).\n\n![shot](/uploads/abc/shot.png)',
      labels: ['bug', 'BE'],
      web_url: `${WEB}/-/issues/7`,
      state: 'opened',
      created_at: '2026-11-20T03:04:05Z',
      author: { username: 'qa' },
    }),
  );
  writeFileSync(
    join(stub, 'notes.json'),
    JSON.stringify([
      {
        body: 'second',
        system: false,
        created_at: '2026-11-22T00:00:00Z',
        author: { username: 'pm' },
      },
      {
        body: 'set label',
        system: true,
        created_at: '2026-11-21T01:00:00Z',
        author: { username: 'b' },
      },
      {
        body: 'first',
        system: false,
        created_at: '2026-11-21T00:00:00Z',
        author: { username: 'dev' },
      },
    ]),
  );

  /**
   * Stubs for the guard (TREE_WEB_JUDGE, TREE_WEB_GITLEAKS), set for this file only: the judge holds
   * a text with HOLD-ME in it and fails outright on JUDGE-DOWN; gitleaks finds STUB-SECRET-123456.
   */
  const JUDGE = join(stub, 'judge');
  const GITLEAKS = join(stub, 'gitleaks');
  writeFileSync(
    JUDGE,
    `#!/usr/bin/env bun
  const req = JSON.parse(await Bun.stdin.text());
  const all = (i) => i.layers.map((l) => l.text).join('\\n');
  if (req.items.some((i) => all(i).includes('JUDGE-DOWN'))) {
    console.error('the judge is down');
    process.exit(1);
  }
  const results = req.items.map((i) => {
    const bad = all(i).includes('HOLD-ME');
    const level = bad ? 'unsafe' : 'safe';
    return { id: i.id, breached: bad, verdicts: [{ name: 'Prompt Injection Guard', safety_level: level, reason: bad ? 'it says HOLD-ME' : 'fine' }] };
  });
  console.log(JSON.stringify({ results, ms: 1 }));
  `,
  );
  writeFileSync(
    GITLEAKS,
    `#!/bin/sh\nif grep -q ${STUB_SECRET}; then echo '[{"RuleID":"stub-secret","Secret":"${STUB_SECRET}"}]'; else echo '[]'; fi\n`,
  );
  chmodSync(JUDGE, 0o755);
  chmodSync(GITLEAKS, 0o755);
  const outerGuardEnv = {
    judge: process.env.TREE_WEB_JUDGE,
    gitleaks: process.env.TREE_WEB_GITLEAKS,
  };
  beforeAll(() => {
    process.env.TREE_WEB_JUDGE = JUDGE;
    process.env.TREE_WEB_GITLEAKS = GITLEAKS;
  });
  afterAll(() => {
    for (const [key, value] of [
      ['TREE_WEB_JUDGE', outerGuardEnv.judge],
      ['TREE_WEB_GITLEAKS', outerGuardEnv.gitleaks],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  });

  const root = temp('tw-root-');
  const FAIL_CMD =
    "printf '\\033[31mred\\033[0m\\n'; echo one; sleep 0.5; echo two >&2; echo 'src/a.ts(3,5): error TS2322: bad'; exit 3";
  const STEPS = { ok: { repo: 'app', cmd: 'echo fine' }, fail: { repo: 'app', cmd: FAIL_CMD } };
  const spec = (path = repo) => ({
    issue: 'app#7',
    repos: [{ name: 'app', path, ref: 'HEAD' }],
    steps: {},
  });

  /** `tw <args>` as its own process, in `env` (whole), with `stdin`: its exit code, stdout and stderr. */
  function twSync(args: string[], env: Record<string, string | undefined>, stdin = '') {
    const p = Bun.spawnSync([process.execPath, '--no-env-file', TW, ...args], {
      env,
      stdin: Buffer.from(stdin),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  }

  /** One short change to session `s` of root `own`, as the agent part asks for it (`act`). */
  const act = (own: string, s: string, body: object) => askAlone(own, `/api/s/${s}/act`, body);
  /** `/api/s/:s/read/<what>`, as the agent part reads it. */
  const read = (own: string, s: string, what: string) => askAlone(own, `/api/s/${s}/read/${what}`);
  /** `tw brief`: the text the app gives for it. */
  const briefOf = async (own: string, s: string) =>
    ((await read(own, s, 'brief')) as { text: string }).text;
  const briefHere = brief;
  /** A run as `tw run` and `tw wait` print it. */
  const shownRun = async (own: string, s: string, id: string) =>
    (await askAlone(own, `/api/s/${s}/runs/${id}`)) as Run & { needs_summary: boolean };

  /** `work` while the only GitLab there is refuses: a save and a resume need none. */
  async function noGitLab<T>(work: () => Promise<T>): Promise<T> {
    const before = process.env.TREE_WEB_GLAB;
    process.env.TREE_WEB_GLAB = GLAB_FAILS;
    try {
      return await work();
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, 'TREE_WEB_GLAB');
      else process.env.TREE_WEB_GLAB = before;
    }
  }
  /** `tw save <s>`: the folder of the save, with what its record says. */
  async function saveOf<T extends { dir: string }>(own: string, s: string): Promise<T> {
    const { run } = (await noGitLab(() => act(own, s, { do: 'save', job: newSecret() }))) as {
      run: Run;
    };
    if (!run.ok) throw new Error(`save ✗: ${JSON.stringify(run)}`);
    return run.output as T;
  }
  /** `tw resume <query>`: what the app answers. */
  const resumeOf = async (
    own: string,
    query: string,
    {
      at,
      repos = {},
      force = false,
    }: { at?: string; repos?: Record<string, string>; force?: boolean } = {},
  ) =>
    (await noGitLab(() =>
      askJob(own, '/api/act', { do: 'resume', job: newSecret(), query, at, repos, force }),
    )) as { run?: Run; none?: unknown; brief?: string; says?: string[] };
  /** The exit code of what the app refuses. */
  const exitCode = async (asked: Promise<unknown>) => (await refusal(asked)).exit;

  const chatLines = (s: string) =>
    readFileSync(join(root, s, 'chat.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  /** Collects the SSE events of `<url>events` until `close` (`init`: a paired device's cookie and TLS). */
  async function listen(url: string, init: BunFetchRequestInit = {}) {
    const abort = new AbortController();
    const res = await fetch(`${url}events`, { ...init, signal: abort.signal });
    const events: SseEvent[] = [];
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          for (let i = buffer.indexOf('\n\n'); i >= 0; i = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, i);
            buffer = buffer.slice(i + 2);
            const event = /^event: (.*)$/m.exec(block)?.[1];
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (event && data)
              events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
          }
        }
      } catch {
        // aborted by close()
      }
    })();
    return {
      events,
      async waitFor(match: (e: SseEvent) => boolean, ms = WAIT_MS): Promise<SseEvent> {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          const hit = events.find(match);
          if (hit) return hit;
          await Bun.sleep(20);
        }
        throw new Error(`no matching event in ${String(ms)} ms; got ${JSON.stringify(events)}`);
      },
      async close() {
        abort.abort();
        await pump;
      },
    };
  }

  /** The address of the server `served` once it is up, with this test let in to its root. */
  const letInTo = async (served: { out: () => string }, own: string) => {
    await eventually(() => served.out().includes('tree-web on'));
    const url = /tree-web on (\S+)/.exec(served.out())?.[1] ?? '';
    letIn(Number(new URL(url).port), own);
    return url;
  };
  /**
   * `tw serve` as its own process on <root> `own` and a free port, with the `git` in folder `bin`
   * first on PATH (a stand-in that wraps the real one); what it printed so far, on each stream.
   */
  function serveWithGit(own: string, bin: string) {
    const child = Bun.spawn([process.execPath, '--no-env-file', TW, 'serve'], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TREE_WEB_ROOT: own,
        TREE_WEB_PORT: '0',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    let out = '';
    let err = '';
    const read = async (from: ReadableStream<Uint8Array>, to: (t: string) => void) => {
      for await (const chunk of from) to(new TextDecoder().decode(chunk));
    };
    void read(child.stdout, (t) => (out += t));
    void read(child.stderr, (t) => (err += t));
    return { child, out: () => out, err: () => err };
  }

  /** Waits until `ok()`, looking every 50 ms, for at most 5 s. */
  async function eventually(ok: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(50);
  }

  /** Starts an ask as `tw ask` does, of the app at `o.origin`; resolves once its card is on the page (its record written). */
  async function startAsk(root: string, s: string, o: Parameters<typeof ask>[2]) {
    let id = '';
    const done = ask(root, s, o, (x) => (id = x));
    for (let i = 0; i < 600 && !id; i++) await Bun.sleep(5);
    return { id, done };
  }

  /** The last test of a file: what its tests wrote in the chats, with the `kinds` of line that hold no free text. */
  const chatsFit = (kinds: string[]) => {
    describe('the chat lines these tests wrote', () => {
      it('each one with no free text fits its schema, of every kind, so a resume’s judge need not read it; none with free text does (chatline.ts)', () => {
        const FREE = ['text', 'other', 'note', 'step', 'device'];
        const texts = made
          .filter((d) => existsSync(d))
          .flatMap((d) => readdirSync(d).map((s) => join(d, s, 'chat.jsonl')))
          .filter((f) => existsSync(f))
          .flatMap((f) => readFileSync(f, 'utf8').split('\n').filter(Boolean));
        const lines = texts.map((text) => ({
          text,
          e: JSON.parse(text) as Record<string, unknown>,
          fits: hasNoFreeText(text),
        }));
        const wrong = lines
          .filter((l) => l.fits === FREE.some((key) => key in l.e))
          .map((l) => l.text);
        const fit = new Set(
          lines.filter((l) => l.fits).map(({ e }) => `${String(e.from)}:${String(e.kind)}`),
        );
        expect(wrong).toEqual([]);
        expect([...fit].sort()).toEqual(kinds);
      });
    });
  };

  return {
    startServer,
    fetch,
    letIn,
    pagePost,
    temp,
    makeRepo,
    repo,
    head,
    WEB,
    stub,
    GLAB,
    GLAB_FAILS,
    JUDGE,
    GITLEAKS,
    root,
    FAIL_CMD,
    STEPS,
    spec,
    twSync,
    act,
    read,
    briefOf,
    briefHere,
    shownRun,
    noGitLab,
    saveOf,
    resumeOf,
    exitCode,
    chatLines,
    listen,
    letInTo,
    serveWithGit,
    eventually,
    startAsk,
    chatsFit,
  };
}
