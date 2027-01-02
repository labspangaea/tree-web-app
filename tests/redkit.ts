/**
 * What the tests of `tw red` share: a session on a small repo whose remote has the old code, with the
 * new code as a commit on top, and the reports of test runs that nobody ran.
 */
import { expect } from 'bun:test';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Action } from '../shared/actions';
import { newSecret } from '../shared/contract';
import { arrayOf, field, isShape, isString, opt } from '../shared/narrow';
import type { RedEnd, RedPlan, RedRan, RedResult } from '../shared/red';
import { approveOnPage, askApp, newSession, redBy, refusal } from './door.suite';
import { softKey } from './softkey';
import { stubbed } from './stubbed';
import { browser, freePort, git, storePasskey, write } from './testkit';

export const FILE = 'src/math.test.ts';
const HEAD = "import { expect, it } from 'bun:test';";
export const code = (...names: string[]) =>
  names.map((n) => `export const ${n} = (a: number) => a;\n`).join('');
export const tests = (...names: string[]) =>
  [HEAD, ...names.map((n) => `it('${n}', () => {\n  expect(1).toBe(1);\n});`), ''].join('\n');
const TEST_LINES = 3;
/** The line test `n` of `tests(…)` starts at. */
export const lineOf = (n: number) => 2 + TEST_LINES * n;
export const OLD = { 'src/math.ts': code('add'), [FILE]: tests('adds') };
export const NEW = { 'src/math.ts': code('add', 'sub'), [FILE]: tests('adds', 'subtracts') };

const HOUR_MS = 3_600_000;
const LOCK_TRIES = 200;
const LOCK_MS = 20;
/** `git` in a repo that an app watches: that reads the index at times, and git fails while it is locked. */
export function steady(dir: string, ...args: string[]): string {
  for (let n = 1; ; n++)
    try {
      return git(dir, ...args);
    } catch (err) {
      if (n === LOCK_TRIES || !String(err).includes('index.lock')) throw err;
      Bun.sleepSync(LOCK_MS);
    }
}
let count = 0;
/** A session on a repo whose remote has `before`, with a commit of `after` on top. */
export async function redSession(
  { root, dirs, port }: { root: string; dirs: { temp: (prefix: string) => string }; port?: number },
  before: Record<string, string>,
  after: Record<string, string>,
) {
  const dir = dirs.temp('tw-redrun-');
  const s = `red-${String(++count)}`;
  const commit = (files: Record<string, string>) => {
    write(dir, files);
    steady(dir, 'add', '-A');
    steady(dir, 'commit', '-qm', 'x', '--allow-empty');
    return git(dir, 'rev-parse', 'HEAD');
  };
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'remote', 'add', 'origin', 'git@gitlab.example.com:g/demo.git');
  const base = commit(before);
  git(dir, 'update-ref', 'refs/remotes/origin/main', base);
  git(dir, 'switch', '-qc', 'fix');
  // First: an app that watches the repo refreshes its index once, and a commit at that moment fails.
  const head = commit(after);
  const spec = {
    issue: 'app#7',
    repos: [{ name: 'app', path: dir, ref: 'origin/main' }],
    steps: {},
  };
  await newSession(root, s, spec, undefined, port);
  return { s, dir, base, head, commit };
}
export const ran = (...results: RedResult[]) => [{ path: FILE, tests: results }];
export const pass = (name: string, line: number): RedResult => ({ name, line, state: 'pass' });
export const fail = (name: string, line: number, more: Partial<RedResult> = {}): RedResult => ({
  ...{ name, line, state: 'fail', expected: true, said: 'expect(received).toBe(expected)' },
  ...more,
});

/** One app for a whole test file, as a yes is signed for its port, and the user's passkey on its page. */
export async function redApp() {
  const { dirs, root, stub, clean } = stubbed();
  const port = Number(freePort());
  const origin = `http://localhost:${String(port)}`;
  const web = browser();
  const key = await softKey();
  storePasskey(root, key, origin);
  const srv = web.startServer({ root, port, lanPort: 0, setupPort: 0, pollMs: HOUR_MS });
  const ask = (path: `/${string}`, body?: object) => askApp({ root, port }, path, body);
  return {
    ...{ dirs, root, stub, ask },
    /** \`ask\` of a plugin that speaks another version of the contract. */
    askAs: (contract: string, path: `/${string}`, body: object) =>
      askApp({ root, port, contract }, path, body),
    stop: () => {
      srv.stop();
      clean();
    },
    session: (before: Record<string, string>, after: Record<string, string>) =>
      redSession({ root, dirs, port }, before, after),
    /** `POST asks`: what the app says of it. */
    asks: (s: string, body: object) => ask(`/api/s/${s}/asks`, { key: newSecret(), ...body }),
    /** The user's answer to ask `id`, on the page: its status. */
    yes: async (s: string, id: string) =>
      (await approveOnPage({ root, origin, key }, s, id)).status,
    no: async (s: string, id: string) => {
      const at = new URL(`${origin}/api/s/${s}/asks/${id}/answer`);
      return (await web.post(at, { answer: 'decline' }, true)).status;
    },
  };
}

type App = Awaited<ReturnType<typeof redApp>>;
const isAsk = isShape<{ detail: string; pins?: { file: string }[] }>({
  detail: isString,
  pins: opt(arrayOf(isShape({ file: isString }))),
});
/** The requests to push from a session of `app`, and what the user reads and signs. */
export function requests({ root, asks, ask }: Pick<App, 'root' | 'asks' | 'ask'>) {
  const askIn = (s: string, body: object) => asks(s, { title: 'Push it', detail: '', ...body });
  const fileOf = (s: string, id: string) => join(root, s, 'asks', `${id}.json`);
  const record = (s: string, id: string) => {
    const read: unknown = JSON.parse(readFileSync(fileOf(s, id), 'utf8'));
    if (!isAsk(read)) throw new Error(`ask ${id} has no text`);
    return read;
  };
  const count = (s: string) => {
    const dir = join(root, s, 'asks');
    return existsSync(dir) ? readdirSync(dir).length : 0;
  };
  return {
    ...{ askIn, fileOf, record },
    signed: async (s: string, ...actions: Action[]) =>
      record(s, String(field(await askIn(s, { do: actions }), 'ask'))).detail,
    refused: async (s: string, ...actions: Action[]) => {
      const before = count(s);
      const { message } = await refusal(askIn(s, { do: actions }));
      expect(count(s)).toBe(before);
      return message;
    },
    /** A check of repo app whose tests did what `prove` says: whether it is good, and its words. */
    check: async (
      s: string,
      prove: RedEnd | ((plan: RedPlan, cwd: string) => RedEnd),
      keeps?: string,
      into?: string,
    ) => {
      const end = typeof prove === 'function' ? prove : () => prove;
      const run = await redBy(ask, s, 'app', end, keeps, into);
      const text = String(field(field(field(run, 'output'), 'result'), 'text'));
      return { ok: field(run, 'ok'), text, id: String(field(run, 'id')) };
    },
  };
}
export const PROJECT = 'https://gitlab.example.com/g/demo';
export const push = (commit: string, more: Partial<Action> = {}): Action => ({
  ...{ do: 'push', repo: 'app', branch: 'fix', commit, web: PROJECT },
  ...more,
});

/** Runs the files of `plan` with the real Bun, on copies of the old and the new code, as the agent part does. */
export function byBun({ base, commit, files, carry }: RedPlan, dir: string, temp: string): RedEnd {
  const side = (rev: string, which: RedPlan['files']): RedRan[] => {
    const copy = join(temp, rev);
    git(temp, 'clone', '-q', '--shared', '--no-checkout', dir, copy);
    git(copy, 'checkout', '-q', rev);
    for (const path of rev === base ? carry : [])
      if (git(dir, 'ls-tree', commit, '--', path)) git(copy, 'checkout', '-q', commit, '--', path);
      else rmSync(join(copy, path), { force: true });
    return which.map(({ path }) => {
      const out = join(temp, 'out.xml');
      rmSync(out, { force: true });
      Bun.spawnSync(
        [process.execPath, 'test', `./${path}`, '--reporter=junit', `--reporter-outfile=${out}`],
        { cwd: copy },
      );
      const xml = existsSync(out) ? readFileSync(out, 'utf8') : '';
      const cases = xml.matchAll(
        /<testcase name="([^"]*)"[^>]*? line="(\d+)"[^>]*?(?:\/>|>([^]*?)<\/testcase>)/g,
      );
      const results = [...cases].map(([, name = '', line, said = '']): RedResult => ({
        ...{ name, line: Number(line) },
        ...(said.includes('<failure')
          ? { state: 'fail', expected: true }
          : { state: said.includes('<skipped') ? 'skip' : 'pass' }),
      }));
      return { path, tests: results, ...(xml ? {} : { broken: 'it does not load' }) };
    });
  };
  const old = files.filter((f) => f.tests.length);
  return { ms: 1, old: side(base, old), now: side(commit, files) };
}
