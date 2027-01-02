/**
 * A stand-in for the tree-web plugin (the agent part), as small as these tests need it: it asks the app
 * over HTTP as the contract says (shared/contract.ts), reads an issue, runs a step and reports it. The
 * plugin's own part, with its retries, its checks of a stranger on the port and its command `tw`, is
 * tested where it lives, in the plugin's repo.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENT_HEADER,
  CONTRACT,
  MR_PARTS,
  WAIT_S,
  answerSignature,
  exitOf,
  isAgentError,
  isFollowed,
  newSecret,
  readAgentKey,
  sameSecret,
  signRequest,
  type Material,
  type PageEvent,
} from '../shared/contract';
import { requestIn } from '../shared/actions';
import { hostOf } from '../shared/host';
import { smallerShot } from '../shared/images';
import type { OnHost } from '../shared/links';
import { field } from '../shared/narrow';
import { isRedPlan, type RedEnd, type RedPlan } from '../shared/red';
import { HTTP } from '../shared/wire';
import {
  resumeQuery as resumeIt,
  startServer,
  type AskResult,
  type Run,
  type RunOutput,
} from '../app/tw';
import type { softKey } from './softkey';
import { browser, git } from './testkit';

const HOUR_MS = 3_600_000;

/** What the app refused, with its code and the exit code the contract gives it. */
export class AppError extends Error {
  constructor(
    text: string,
    readonly code: string,
    readonly exit: number,
    readonly next?: string,
  ) {
    super(text);
  }
}
/** Why the app refused `asked`. */
export const refusal = async (asked: Promise<unknown>) => {
  const err = await asked.catch((e: unknown) => e);
  if (!(err instanceof AppError)) throw new Error(`it was let through: ${JSON.stringify(err)}`);
  return { code: err.code, exit: err.exit, message: err.message };
};

interface App {
  root: string;
  port: number;
  /** The version the plugin speaks: this one when not given. */
  contract?: string;
}
type Path = `/${string}`;
type Ask = (path: Path, body?: object) => Promise<unknown>;

/** One signed request; the app's answer must be signed too. */
export async function askOnce({ root, port, contract = CONTRACT }: App, path: Path, body?: object) {
  const key = readAgentKey(root) ?? '';
  const sent = body instanceof Uint8Array ? body : body && JSON.stringify(body);
  const { href, pathname, search } = new URL(`http://127.0.0.1:${String(port)}${path}`);
  const method = body ? 'POST' : 'GET';
  const asked = { method, path: pathname + search, port, contract };
  const { n, header } = signRequest(key, asked, sent);
  const headers = { [AGENT_HEADER.REQUEST]: header, [AGENT_HEADER.CONTRACT]: contract };
  const res = await fetch(href, { method, body: sent, headers, redirect: 'manual' });
  const bytes = await res.arrayBuffer();
  const signature = res.headers.get(AGENT_HEADER.ANSWER) ?? '';
  if (!sameSecret(signature, answerSignature(key, n, res.status, bytes)))
    throw new Error(`the answer to ${path} is not signed (${String(res.status)})`);
  const said: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (res.ok) return { status: res.status, said };
  if (!isAgentError(said)) throw new Error(`no error of the contract: ${JSON.stringify(said)}`);
  throw new AppError(said.error, said.code, exitOf(res.status, said.code), said.next);
}

/** What the app answers to a GET of `path`, or a POST of `body`; slow work is asked for until it is done. */
export async function askApp(app: App, path: Path, body?: object): Promise<unknown> {
  let { status, said } = await askOnce(app, path, body);
  // The app answers at once while it has a line not read yet, so each look asks only for new ones.
  let from = 0;
  while (status === HTTP.ACCEPTED) {
    const job = field(said, 'job');
    if (typeof job !== 'string') break;
    const lines = field(said, 'said');
    from += Array.isArray(lines) ? lines.length : 0;
    ({ status, said } = await askOnce(app, `/api/jobs/${job}?from=${String(from)}`));
  }
  return said;
}

/** What the page said in `sessions` that is still open, as `tw watch` gets it. */
export async function follow(app: App, ...sessions: string[]): Promise<PageEvent[]> {
  const places = Object.fromEntries(sessions.map((s) => [s, null]));
  const said = await askApp(app, '/api/follow', { follow: places, delivered: {}, wait: 0 });
  if (!isFollowed(said)) throw new Error(`not what a watch gets: ${JSON.stringify(said)}`);
  return said.events;
}

/** `work` with a server on `root` for it alone. */
export async function asking<T>(root: string, work: (ask: Ask) => Promise<T>): Promise<T> {
  const srv = startServer({ root, port: 0, lanPort: 0, setupPort: 0, pollMs: HOUR_MS });
  try {
    return await work((path, body) => askApp({ root, port: srv.port }, path, body));
  } finally {
    srv.stop();
  }
}
/** One `do` of session `s`, or of the profile when `s` is ''. */
export const act = (root: string, s: string, body: { do: string } & Record<string, unknown>) =>
  asking(root, (ask) => ask(s ? `/api/s/${s}/act` : '/api/act', body));
/** `tw step add`. */
export const addStep = (root: string, s: string, step: string) =>
  act(root, s, { do: 'step', step });
/** `on`: the port of an app that runs on `root` already. A new one looks first at the repos of all sessions there. */
async function working(root: string, s: string, work: (ask: Ask) => Promise<unknown>, on?: number) {
  const there: Ask = (path, body) => askApp({ root, port: on ?? 0 }, path, body);
  const id = String(field(await (on === undefined ? asking(root, work) : work(there)), 'id'));
  return JSON.parse(readFileSync(join(root, s, 'runs', `${id}.json`), 'utf8')) as Run;
}

// ---- a session from an issue ----------------------------------------------------------------

export interface SessionSpec {
  issue: string | string[];
  repos: { name: string; path: string; ref: string }[];
  steps: Record<string, { repo: string; cmd: string }>;
  template?: string;
}
const failure = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** `tw new-session`: the app pins the repos, the issues and the images it wants are read here. */
export async function collect(ask: Ask, at: Path, fields: object): Promise<unknown> {
  const begun = await ask(`${at}/runs`, { chain: 'collect', ...fields, pid: process.pid });
  const run = String(field(begun, 'run'));
  const pinned = field(begun, 'issues') as (OnHost & { iid: number })[] | undefined;
  if (!pinned) return ask(`${at}/runs/${run}`);
  const report = (seq: number, end: object) => ask(`${at}/runs/${run}/report`, { seq, end });
  const hosts = pinned.map(({ iid: _, ...repo }) => hostOf(repo));
  const issues: { issue: { body: string }; notes: { body: string }[] }[] = [];
  try {
    for (const [i, { iid }] of pinned.entries()) {
      const host = hosts[i];
      if (host)
        issues.push({
          issue: await host.issue(iid),
          notes: await host.comments({ kind: 'issue', n: iid }),
        });
    }
  } catch (err) {
    return report(1, { ms: 1, failed: failure(err) });
  }
  const said = await report(1, { ms: 1, issues });
  const wants = field(said, 'wants') as { issue: number; url: string }[] | undefined;
  if (!wants) return said;
  const images = [];
  for (const [want, { issue: i, url }] of wants.entries()) {
    try {
      const texts = [issues[i]?.issue, ...(issues[i]?.notes ?? [])];
      const image = texts.flatMap((x) => hosts[i]?.images(x?.body ?? '') ?? []);
      const bytes = await image.find((x) => x.url === url)?.bytes();
      const to = `${at}/assets?run=${run}&want=${String(want)}` as const;
      images.push({ asset: String(field(await ask(to, bytes), 'asset')) });
    } catch (err) {
      images.push({ failed: failure(err) });
    }
  }
  return report(Number(field(said, 'seq')) + 1, { images });
}

/** `glab`: the one that stands in, for this call. */
export async function newSession(
  root: string,
  s: string,
  spec: SessionSpec,
  glab?: string,
  on?: number,
) {
  const before = process.env.TREE_WEB_GLAB;
  if (glab !== undefined) process.env.TREE_WEB_GLAB = glab;
  try {
    return await working(
      root,
      s,
      (ask) =>
        collect(ask, `/api/s/${s}`, {
          ...spec,
          issue: [spec.issue].flat(),
          steps: Object.entries(spec.steps).map(([name, d]) => `${d.repo}:${name}=${d.cmd}`),
        }),
      on,
    );
  } finally {
    if (before !== undefined) process.env.TREE_WEB_GLAB = before;
    else if (glab !== undefined) Reflect.deleteProperty(process.env, 'TREE_WEB_GLAB');
  }
}

// ---- runs -----------------------------------------------------------------------------------

/** Runs the step the app began and reports its output as it comes, then its end. */
async function carryOut(ask: Ask, at: Path, begun: unknown): Promise<unknown> {
  const [cmd, cwd] = [String(field(begun, 'cmd')), String(field(begun, 'cwd'))];
  const path = `${at}/runs/${String(field(begun, 'run'))}/report` as const;
  const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
  const step = Bun.spawn(['sh', '-c', `exec 2>&1\n${cmd}`], { cwd, env, stdin: 'ignore' });
  let [seq, rest] = [0, ''];
  for await (const part of step.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + part).split('\n');
    rest = lines.pop() ?? '';
    if (lines.length) await ask(path, { seq: ++seq, log: `${lines.join('\n')}\n` });
  }
  const end = { exit: await step.exited, ms: 1, left: false, commit: '' };
  return ask(path, { seq: ++seq, ...(rest ? { log: `${rest}\n` } : {}), end });
}

/** `tw run`. */
export const runStep = async (
  root: string,
  s: string,
  step: string,
  { re, begun }: { re?: string; begun?: () => void } = {},
) =>
  (await working(root, s, async (ask) => {
    const at = `/api/s/${s}` as const;
    const run = await ask(`${at}/runs`, { chain: 'run', step, re, pid: process.pid });
    begun?.();
    return carryOut(ask, at, run);
  })) as Run<RunOutput>;

/** `tw ladder`: `before` hears each rung before it is asked for. */
export const ladder = (
  root: string,
  s: string,
  steps: string[],
  o: { re?: string; keepGoing?: boolean; before?: (rung: number) => void } = {},
) =>
  working(root, s, async (ask) => {
    const at = `/api/s/${s}` as const;
    const pid = process.pid;
    const begun = await ask(`${at}/runs`, { chain: 'ladder', steps, re: o.re, pid });
    const parent = String(field(begun, 'run'));
    for (const rung of steps.keys()) {
      o.before?.(rung);
      const ran = await ask(`${at}/runs`, { chain: 'run', parent, rung, pid }).then(
        (run) => carryOut(ask, at, run),
        // The ladder's record keeps why a rung could not start.
        () => undefined,
      );
      if (field(ran, 'ok') !== true && !o.keepGoing) break;
    }
    return ask(`${at}/runs/${parent}/report`, { seq: 1, end: {} });
  });

/** `tw shot`. */
export const shot = async (
  root: string,
  s: string,
  file: string,
  o: { screen: string; role: string; when: string; note?: string },
) =>
  (await asking(root, async (ask) => {
    const bytes = await smallerShot(readFileSync(file));
    return ask(`/api/s/${s}/assets?${new URLSearchParams(o).toString()}`, bytes);
  })) as { asset: string; pane: string; shots: number };

/** `tw mr --opened`. */
export const openedRequest = (root: string, s: string, repo: string, url: string) =>
  asking(root, async (ask) => {
    const on = (await ask(`/api/s/${s}/read/repo?name=${encodeURIComponent(repo)}`)) as OnHost;
    const { state, merged } = await hostOf(on).request(requestIn(on, url));
    return ask(`/api/s/${s}/act`, { do: 'request', repo, url, state, merged });
  });

// ---- approvals ------------------------------------------------------------------------------

/**
 * `tw ask`: `spec` (a form of `POST asks`) asked from the app at `origin`, which runs already and is to
 * answer the page too; resolves with how it ended. `onAsked` gets the id once it is asked.
 */
export async function ask(
  root: string,
  s: string,
  { origin, ...spec }: { origin: string } & Record<string, unknown>,
  onAsked?: (id: string) => void,
): Promise<AskResult> {
  const app = { root, port: Number(new URL(origin).port) };
  const path = `/api/s/${s}/asks` as const;
  const asked = await askApp(app, path, { key: newSecret(), ...spec });
  let result = field(asked, 'result');
  if (result === undefined) onAsked?.(String(field(asked, 'ask')));
  while (result === undefined)
    result = field(
      await askApp(app, `${path}/${String(field(asked, 'ask'))}?wait=${String(WAIT_S)}`),
      'result',
    );
  return result as AskResult;
}

/** The user approves ask `id` with `key` on the page of the app at `origin`; its answer. */
export async function approveOnPage(
  { root, origin, key }: { root: string; origin: string; key: Awaited<ReturnType<typeof softKey>> },
  s: string,
  id: string,
): Promise<Response> {
  const web = browser();
  web.letIn(Number(new URL(origin).port), root);
  const at = `${origin}/api/s/${s}/asks/${id}`;
  const { shown } = (await (await web.fetch(new URL(at))).json()) as { shown: string };
  const asked = await web.post(new URL(`${at}/challenge`), { shown }, true);
  if (!asked.ok) return asked;
  const { challenge } = (await asked.json()) as { challenge: string };
  const assertion = await key.sign(challenge, origin);
  return web.post(new URL(`${at}/answer`), { answer: 'approve', assertion }, true);
}

/** `tw resume <query>` as the app does it, with stand-ins of the test's own; its exit code. */
export async function resumeQuery(
  root: string,
  query: string,
  {
    profile,
    port: _,
    ...opts
  }: Parameters<typeof resumeIt>[3] & { port: number; profile: Parameters<typeof resumeIt>[2] },
): Promise<number> {
  const say = (line: string) => {
    console.error(line);
  };
  const said = await resumeIt(root, query, profile, { say, ...opts });
  return field(field(said, 'run'), 'ok') === true ? 0 : 1;
}

// ---- more of the plugin's verbs, for tw*.test.ts --------------------------------------------

/** One request to the app of `root`, which runs for it alone. */
export const askAlone = (root: string, path: Path, body?: object) =>
  asking(root, (ask) => ask(path, body));

/** `runStep`, reporting how long the step really took and the commit it ran at. */
export const timedStep = async (root: string, s: string, step: string) =>
  (await working(root, s, async (ask) => {
    const at = `/api/s/${s}` as const;
    const run = await ask(`${at}/runs`, { chain: 'run', step, pid: process.pid });
    const from = Date.now();
    const cwd = String(field(run, 'cwd'));
    const commit = git(cwd, 'rev-parse', '--short=7', 'HEAD');
    const timed: Ask = (path, body) => {
      const end = field(body, 'end');
      return ask(path, end ? { ...body, end: { ...end, ms: Date.now() - from, commit } } : body);
    };
    return carryOut(timed, at, run);
  })) as Run<RunOutput>;

export interface DeployTarget {
  repo: string;
  target: string;
  url: string;
  path: string;
}
/** `tw deploy`: `wait` is given what the app says to ask, and says how it ended. */
export const deploy = (
  root: string,
  s: string,
  { re, ...apps }: Record<string, string> & { re?: string },
  wait: (targets: DeployTarget[]) => object,
) =>
  working(root, s, async (ask) => {
    const wanted = Object.entries(apps).map(([repo, target]) => ({ repo, target }));
    const spec = { chain: 'deploy', apps: wanted, minutes: 1, re, pid: process.pid };
    const begun = await ask(`/api/s/${s}/runs`, spec);
    const end = wait(field(begun, 'apps') as DeployTarget[]);
    return ask(`/api/s/${s}/runs/${String(field(begun, 'run'))}/report`, { seq: 1, end });
  });

/** `tw red`: `prove` is given what the app wants to have run, and where, and says how it went. */
export async function redBy(
  ask: Ask,
  s: string,
  repo: string,
  prove: (plan: RedPlan, cwd: string) => RedEnd,
  keeps?: string,
  into?: string,
): Promise<unknown> {
  const begun = await ask(`/api/s/${s}/runs`, {
    ...{ chain: 'red', repo, pid: process.pid },
    ...{ keeps, into },
  });
  const plan = field(begun, 'red');
  if (!isRedPlan(plan)) throw new Error(`no plan: ${JSON.stringify(begun)}`);
  const end = prove(plan, String(field(begun, 'cwd')));
  return ask(`/api/s/${s}/runs/${String(field(begun, 'run'))}/report`, { seq: 1, end });
}
/** The same of an app that runs for it alone. */
export const red = (
  root: string,
  s: string,
  repo: string,
  prove: Parameters<typeof redBy>[3],
  keeps?: string,
) => working(root, s, (ask) => redBy(ask, s, repo, prove, keeps));

/**
 * `tw mr --draft`, and `--final` with `uploads`: what the app gives for the text, under the headings
 * the app looks for, with the written parts of `o` in it.
 */
export const mrDraft = (
  root: string,
  s: string,
  repo: string,
  {
    trees = [],
    screens = [],
    uploads,
    ...written
  }: {
    trees?: string[];
    screens?: string[];
    uploads?: Record<string, string>;
    what?: string;
    captures?: string;
    words?: string;
  },
) =>
  asking(root, async (ask) => {
    const query = new URLSearchParams([
      ['repo', repo],
      ...trees.map((x): [string, string] => ['tree', x]),
      ...screens.map((x): [string, string] => ['screen', x]),
    ]);
    const given = (await ask(`/api/s/${s}/read/mr?${query.toString()}`)) as Material;
    const parts = Object.entries(MR_PARTS).map(
      ([name, part]) =>
        `${part.heading}\n\n${(field(written, name) as string | undefined) ?? part.todo}`,
    );
    const ladderPart = `## Test ladder\n\n${given.ladder}`;
    const text = [...parts, given.refs, given.trees, given.screens, ladderPart]
      .filter(Boolean)
      .join('\n\n');
    const said = await ask(`/api/s/${s}/act`, { do: 'mr', repo, text, uploads });
    const mr = field(said, 'mr') as {
      pane: string;
      file: string;
      text: string;
      assets: { name: string; path: string }[];
    };
    return { ...mr, screens_left_out: given.left_out };
  });

/** Slow work that says lines on its way (a resume), to its end. */
export const askJob = (root: string, path: Path, body: object) => askAlone(root, path, body);
