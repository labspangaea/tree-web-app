/**
 * The agent part's requests to the server: who may use which route (one table of all of them), what
 * the agent's key can't do, and what is signed.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { agentDoor, agentKey, newLink } from '../app/access';
import { AppError, askApp } from './door.suite';
import { LINE, lineOf } from '../app/live';
import { newSecret, signRequest } from '../shared/contract';
import { bringSteps, toConfirm } from '../app/steps';
import {
  AGENT_ACT,
  AGENT_ASK,
  AGENT_FOLLOW,
  AGENT_LIVE,
  AGENT_READ,
  AGENT_RUN,
  MAY,
  MAY_READ,
  GET_READ,
  POST_ACTION,
  loadDevices,
  loadSession,
  putAsset,
  revokeDevice,
  type AskResult,
  type TreeWebServer,
} from '../app/tw';
import { field } from '../shared/narrow';
import { ask } from './door.suite';
import { softKey } from './softkey';
import { stubbed } from './stubbed';
import { FAKE_PAT, asCard, browser, pageTokenOf } from './testkit';

setDefaultTimeout(20_000);
const HOST = 'localhost';
const S = 'x-1';
const { root, start, dirs, clean } = stubbed();
const web = browser();
let srv: TreeWebServer;
let origin = '';
let key = '';
let image = '';
beforeAll(async () => {
  for (const s of [S, 'x-2', 'x-9']) await start(s);
  image = putAsset(root, S, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  srv = web.startServer({ root, port: 0, host: HOST, lanPort: 0, setupPort: 0 });
  origin = `http://localhost:${String(srv.port)}`;
  key = readFileSync(join(root, '.agent-key'), 'utf8');
});
afterAll(() => {
  srv.stop();
  clean();
});

const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
/** The page's request: a GET without `body`. */
const page = asCard((path: string, body?: unknown) =>
  body === undefined ? web.fetch(origin + path) : web.post(new URL(origin + path), body, true),
);
interface Signed {
  key?: string;
  method?: string;
  body?: string;
  port?: number;
  contract?: string;
  now?: number;
}
/** The headers of a request as the agent part signs it. */
const signedFor = (path: string, s: Signed = {}) => {
  const contract = s.contract ?? '1.0';
  const req = { method: s.method ?? 'GET', path, port: s.port ?? srv.port, contract };
  const { header } = signRequest(s.key ?? key, req, s.body, s.now);
  return { 'X-Tree-Web-Agent': header, 'X-Tree-Web-Contract': contract };
};
/** The agent part's request, as `page` makes the page's. */
const agent = (path: string, body?: unknown) => {
  if (body === undefined) return fetch(origin + path, { headers: signedFor(path) });
  const text = JSON.stringify(body);
  const headers = signedFor(path, { method: 'POST', body: text });
  return fetch(origin + path, { method: 'POST', headers, body: text });
};
/** The page's passkey, once a test set it up. */
let pageKey: Awaited<ReturnType<typeof softKey>> | undefined;
/** The challenge a page's POST of `body` gets, signed with its passkey. */
const signed = async (path: string, body: unknown = {}) => {
  const said = await json(await page(path, body));
  const { challenge } = (said.sign ?? said) as { challenge: string };
  return { challenge, assertion: await pageKey?.sign(challenge, origin) };
};
const app = (more = {}) => ({ root, port: srv.port, ...more });
/** Why `askApp` failed. */
const failure = async (asked: Promise<unknown>): Promise<AppError> => {
  const err = await asked.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof AppError)) throw new Error(`not an AppError: ${String(err)}`);
  return err;
};

// ---- every route, for every caller ---------------------------------------------------------------

/** Let in, refused (401 or 403), or exactly this status. */
type Cell = boolean | 404;
interface Row {
  /** Its condition in tw.ts, as written there. */
  cond: string;
  /** What it is named in GET_READ or POST_ACTION; none on a route before those. */
  name?: string;
  path: string;
  body?: unknown;
  on?: 'lan' | 'setup';
  page: Cell;
  phone: Cell;
  agent: Cell;
  nobody: Cell;
}
const PAGE_ONLY = { page: true, phone: false, agent: false, nobody: false };
const AGENT_ONLY = { ...PAGE_ONLY, page: false, agent: true };
const PROFILE_DO: string[] = [
  'config',
  'lesson-add',
  'lesson-propose',
  'lesson-set',
  'render',
  'failed',
  'resume',
  'guard-selftest',
  'guard-install',
];
const SESSION_DO = Object.values(AGENT_ACT).filter((name) => !PROFILE_DO.includes(name));
const A = AGENT_READ;
const BELL = { ...PAGE_ONLY, phone: true };
const s = (what: string): `/${string}` => `/api/s/${S}/${what}`;
const R = GET_READ;
const P = POST_ACTION;
const EVENT = "what === 'event' && n === 1";
const READ = "seg.length === SESSION_SEGS + 2 && seg[1] === 's' && seg[SESSION_SEGS] === 'read'";
const ACT = "seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'act'";
const PAIR = 'new URL(req.url).pathname === PAIR_PATH';
const ENTER = "req.method === 'POST' && pathname === ENTER_PATH";
const OPEN = "req.method === 'GET' && !stale && (pathname === '/' || pathname === ENTER_PATH)";
/** Bodies and ids are bad where a good one would change something: a caller let in gets a 400. */
const ROUTES: Row[] = [
  { cond: OPEN, path: '/enter', page: false, phone: 404, agent: 404, nobody: true },
  { cond: ENTER, path: '/enter', body: {}, page: false, phone: 404, agent: 404, nobody: false },
  { cond: "seg[0] === ''", name: R.VIEW, path: '/', ...BELL, nobody: true },
  { cond: "seg[0] === 'page.js'", name: R.PAGE_JS, path: '/page.js', ...PAGE_ONLY },
  { cond: "seg[0] === 'phone.js'", name: R.PHONE_JS, path: '/phone.js', ...BELL },
  {
    cond: "req.method === 'GET' && pathname === '/health'",
    path: '/health',
    ...{ page: true, phone: true, agent: true, nobody: true },
  },
  {
    cond: "seg[0] === 'health'",
    name: R.HEALTH,
    path: '/health',
    ...BELL,
    agent: true,
    nobody: true,
  },
  { cond: "seg[0] === 'events'", name: R.EVENTS, path: '/events', ...BELL },
  {
    cond: "seg.length === 2 && seg[1] === 'sessions'",
    ...{ name: R.SESSIONS, path: '/api/sessions', ...BELL, agent: true },
  },
  {
    cond: "seg.length === 2 && seg[1] === 'phone'",
    name: R.DEVICES,
    path: '/api/phone',
    ...PAGE_ONLY,
  },
  {
    cond: "seg.length === 2 && seg[1] === 'store'",
    ...{ name: R.STORE, path: '/api/store', ...PAGE_ONLY, agent: true },
  },
  { cond: "what === 'passkey' && n === 1", name: R.PASSKEY, path: s('passkey'), ...BELL },
  { cond: "what === 'store' && n === 1", name: R.CODE, path: s('store'), ...PAGE_ONLY },
  { cond: "what === 'close' && n === 1", name: R.CODE, path: s('close'), ...PAGE_ONLY },
  { cond: "what === 'asks' && n === 2", name: R.ASK, path: s('asks/bad'), ...BELL, agent: true },
  {
    cond: "ofAgent && seg.length === SESSION_SEGS + 2 && seg[1] === 's' && seg[SESSION_SEGS] === 'asks'",
    ...{ name: A.ASK, path: s('asks/bad?wait=0'), ...BELL, agent: true },
  },
  {
    cond: READ,
    ...{ name: A.PROGRESS, path: s('read/progress'), ...AGENT_ONLY },
  },
  ...['brief', 'judge', 'steps', 'tree', 'changes', 'repo', 'repos', 'again', 'mr'].map((what) => ({
    ...{ cond: READ, name: `read/${what}`, path: s(`read/${what}`) },
    ...AGENT_ONLY,
  })),
  ...['config', 'lessons', 'sessions', 'saves', 'templates'].map((what) => ({
    cond: "seg.length === WHAT_A_B && seg[1] === 'read'",
    ...{ name: `read/${what}`, path: `/api/read/${what}`, ...AGENT_ONLY },
  })),
  {
    cond: "seg.length === WHAT_A_B && seg[1] === 'jobs'",
    ...{ name: A.JOB, path: '/api/jobs/none', ...AGENT_ONLY, agent: 404 },
  },
  { cond: "what === 'windows' && n === 1", name: R.WINDOWS, path: s('windows'), ...PAGE_ONLY },
  { cond: "what === 'w' && n === WHAT_A_B", name: R.PANE, path: s('w/bad/bad'), ...PAGE_ONLY },
  { cond: "what === 'live' && n === 1", name: R.LIVE, path: s('live'), ...PAGE_ONLY },
  { cond: "what === 'pending' && n === 1", name: R.PENDING, path: s('pending'), ...BELL },
  {
    cond: "what === 'pending' && n === 2 && a === 'preview'",
    ...{ name: R.PREVIEW, path: s('pending/preview'), ...PAGE_ONLY },
  },
  { cond: "what === 'chat' && n === 1", name: R.CHAT, path: s('chat'), ...PAGE_ONLY },
  { cond: "what === 'runs' && n === 1", name: R.RUNS, path: s('runs'), ...PAGE_ONLY },
  {
    cond: "what === 'runs' && n === 2",
    name: R.RUNS,
    path: s('runs/bad'),
    ...PAGE_ONLY,
    agent: true,
  },
  {
    cond: "ofAgent && seg.length === SESSION_SEGS + 2 && seg[1] === 's' && seg[SESSION_SEGS] === 'runs'",
    ...{ name: A.RUN, path: s('runs/bad?wait=0'), ...PAGE_ONLY, agent: true },
  },
  { cond: "what === 'changes' && n === 1", name: R.CHANGES, path: s('changes'), ...PAGE_ONLY },
  { cond: "what === 'commits' && n === 1", name: R.COMMITS, path: s('commits'), ...PAGE_ONLY },
  { cond: "what === 'asset' && n === 2", name: R.ASSET, path: s('asset/IMAGE'), ...PAGE_ONLY },

  {
    cond: "m === 1 && verb === 'pair'",
    name: P.PAIR,
    path: '/api/phone/pair',
    body: {},
    ...PAGE_ONLY,
  },
  {
    cond: "m === 2 && verb === 'pair' && id === 'challenge'",
    ...{ name: P.PAIR, path: '/api/phone/pair/challenge', body: {}, ...PAGE_ONLY },
  },
  {
    cond: "m === 2 && verb === 'pair' && id === 'cancel'",
    ...{ name: P.PAIR_CANCEL, path: '/api/phone/pair/cancel', body: { code: 1 }, ...PAGE_ONLY },
  },
  {
    cond: "m === WHAT_A_B && verb === 'devices' && last === 'revoke'",
    ...{ name: P.REVOKE, path: '/api/phone/devices/bad/revoke', body: {}, ...PAGE_ONLY },
  },
  { cond: "seg[1] === 'store'", name: P.STORE, path: '/api/store', body: {}, ...PAGE_ONLY },
  {
    cond: "seg.length === STORE_CHALLENGE_SEGS && seg[2] === 'challenge'",
    ...{ name: P.STORE, path: '/api/store/challenge', body: {}, ...PAGE_ONLY },
  },
  ...SESSION_DO.map((name) => ({
    ...{ cond: ACT, name, path: s('act'), body: { do: name, bad: 1 } },
    ...AGENT_ONLY,
  })),
  ...PROFILE_DO.map((name) => ({
    cond: "seg.length === 2 && seg[1] === 'act'",
    ...{ name, path: '/api/act', body: { do: name, bad: 1 }, ...AGENT_ONLY },
  })),
  ...(
    [
      [AGENT_RUN.STEP, 'run'],
      [AGENT_RUN.LADDER, 'ladder'],
      [AGENT_RUN.DEPLOY, 'deploy'],
      [AGENT_RUN.RED, 'red'],
      [AGENT_RUN.COLLECT, 'collect'],
    ] as const
  ).map(([name, chain]) => ({
    cond: "seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'runs'",
    ...{ name, path: s('runs'), body: { chain, bad: 1 }, ...AGENT_ONLY },
  })),
  {
    cond: "seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'assets'",
    ...{ name: AGENT_RUN.ASSET, path: s('assets?bad=1'), body: {}, ...AGENT_ONLY },
  },
  {
    cond: "seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'assets'",
    ...{ name: AGENT_RUN.SHOT, path: s('assets?screen=x&bad=1'), body: {}, ...AGENT_ONLY },
  },
  {
    cond: "seg.length === SESSION_SEGS + WHAT_A_B && seg[1] === 's' && last === 'report'",
    ...{ name: AGENT_RUN.REPORT, path: s('runs/bad/report'), body: { bad: 1 }, ...AGENT_ONLY },
  },
  {
    cond: "seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'asks'",
    ...{ name: AGENT_ASK.OPEN, path: s('asks'), body: { bad: 1 }, ...AGENT_ONLY },
  },
  {
    cond: "seg.length === SESSION_SEGS + WHAT_A_B && seg[1] === 's' && seg[SESSION_SEGS] === 'asks' && last === 'cancel'",
    ...{ name: AGENT_ASK.CANCEL, path: s('asks/bad/cancel'), body: { bad: 1 }, ...AGENT_ONLY },
  },
  {
    cond: "seg.length === SESSION_SEGS + WHAT_A_B && seg[1] === 's' && seg[SESSION_SEGS] === 'asks' && last === 'carry'",
    ...{ name: AGENT_ASK.CARRY, path: s('asks/bad/carry'), body: { bad: 1 }, ...AGENT_ONLY },
  },
  {
    cond: "seg.length === 2 && seg[1] === 'asks'",
    ...{ name: AGENT_ASK.OPEN, path: '/api/asks', body: { bad: 1 }, ...AGENT_ONLY },
  },
  {
    cond: "seg.length === 2 && seg[1] === 'follow'",
    ...{ name: AGENT_FOLLOW, path: '/api/follow', body: { bad: 1 }, ...AGENT_ONLY },
  },
  {
    cond: "seg.length === 2 && seg[1] === 'live'",
    ...{ name: AGENT_LIVE, path: '/api/live', body: { bad: 1 }, ...AGENT_ONLY },
  },
  { cond: EVENT, name: P.TEXT, path: s('event'), body: { kind: 'text' }, ...PAGE_ONLY },
  { cond: EVENT, name: P.RUN, path: s('event'), body: { kind: 'run' }, ...PAGE_ONLY },
  { cond: EVENT, name: P.AGAIN, path: s('event'), body: { kind: 'again' }, ...PAGE_ONLY },
  { cond: EVENT, name: P.OPTION, path: s('event'), body: { kind: 'decision' }, ...BELL },
  {
    cond: EVENT,
    name: P.OTHER,
    path: s('event'),
    body: { kind: 'decision', other: 1 },
    ...PAGE_ONLY,
  },
  { cond: EVENT, path: s('event'), body: { kind: 'unknown' }, ...BELL },
  {
    cond: "what === 'passkey' && n === 2",
    ...{ name: P.PASSKEY, path: s('passkey/challenge'), body: {}, ...BELL },
  },
  {
    cond: "what === 'asks' && n === WHAT_A_B",
    ...{ name: P.ANSWER, path: s('asks/bad/answer'), body: {}, ...BELL },
  },
  {
    cond: "what === 'kill' && (n === 2 || n === WHAT_A_B)",
    ...{ name: P.KILL, path: s('kill/bad'), body: {}, ...PAGE_ONLY, page: 404 },
  },
  {
    cond: "what === 'close' && n === 1",
    name: P.CLOSE,
    path: '/api/s/x-9/close',
    body: {},
    ...PAGE_ONLY,
  },
  {
    cond: "what === 'close' && n === 2 && a === 'challenge'",
    ...{ name: P.CLOSE, path: s('close/challenge'), body: {}, ...PAGE_ONLY },
  },
  { cond: "what === 'guard' && n === 1", name: P.GUARD, path: s('guard'), body: {}, ...PAGE_ONLY },
  {
    cond: "what === 'guard' && n === 2 && a === 'challenge'",
    ...{ name: P.GUARD, path: s('guard/challenge'), body: {}, ...PAGE_ONLY },
  },

  // The listeners on the LAN; the page's token and the agent's key say nothing there.
  { cond: PAIR, on: 'lan', path: '/pair', page: true, phone: true, agent: false, nobody: true },
  {
    cond: PAIR,
    ...{
      on: 'lan',
      path: '/pair',
      body: {},
      page: false,
      phone: false,
      agent: false,
      nobody: false,
    },
  },
  {
    cond: 'path === SETUP_PATH.PAGE',
    ...{ on: 'setup', path: '/', page: true, phone: true, agent: true, nobody: true },
  },
  {
    cond: 'path === SETUP_PATH.CA',
    ...{ on: 'setup', path: '/ca.crt', page: true, phone: true, agent: true, nobody: true },
  },
];
/** Conditions on a path that are no route of their own. */
const NO_ROUTE = [
  'url.pathname === ENTER_PATH || !letIn(req, url)',
  "!device && !post && new URL(req.url).pathname === '/'",
  "seg[1] === 'phone'",
];

let cookie = '';
let lan = '';
/** Pairs a phone, as the page asks for it with `body`: its cookie. */
const pairPhone = async (body: unknown = {}) => {
  const { code } = await json(await page('/api/phone/pair', body));
  lan = `https://${HOST}:${String((await srv.phone()).lan)}`;
  const res = await fetch(`${lan}/pair`, {
    method: 'POST',
    tls: { rejectUnauthorized: false },
    headers: { Origin: lan },
    body: JSON.stringify({ code }),
  });
  return res.headers.get('set-cookie')?.split(';')[0] ?? '';
};

describe('every route, for the page, a paired phone, the agent part and anyone else', () => {
  type Who = 'page' | 'phone' | 'agent' | 'nobody';
  const sendAs = async (who: Who, row: Row) => {
    const path = row.path.replace('IMAGE', image);
    const { lan: lanPort, setup } = await srv.phone();
    const on = row.on ?? (who === 'phone' ? 'lan' : 'local');
    const at = { lan, local: origin, setup: `http://127.0.0.1:${String(setup)}` }[on];
    const port = { lan: lanPort ?? 0, local: srv.port, setup: setup ?? 0 }[on];
    const method = row.body === undefined ? 'GET' : 'POST';
    const body = row.body === undefined ? undefined : JSON.stringify(row.body);
    const headers: Record<string, string> = {
      ...(method === 'POST' && who !== 'agent' ? { Origin: at } : {}),
      ...{ page: { 'X-Tree-Web-Token': pageTokenOf(root) }, phone: { Cookie: cookie } }[
        who as 'page'
      ],
      ...(who === 'agent' ? signedFor(path, { method, body, port }) : {}),
    };
    const res = await fetch(at + path, {
      ...{ method, body, headers },
      ...(on === 'lan' ? { tls: { rejectUnauthorized: false } } : {}),
    });
    await res.body?.cancel();
    return res.status;
  };

  it('lets in exactly who the table says', async () => {
    cookie = await pairPhone();
    await page('/api/phone/pair', {}); // a live code, so the setup listener runs
    const wrong: unknown[] = [];
    for (const row of ROUTES)
      for (const who of ['nobody', 'agent', 'phone', 'page'] as const) {
        const status = await sendAs(who, row);
        const refused = status === 401 || status === 403;
        const fits =
          typeof row[who] === 'number'
            ? status === row[who]
            : row[who]
              ? !refused && status !== 404
              : refused;
        if (!fits) wrong.push([who, row.path, row.body, status, row[who]]);
      }
    expect(wrong).toEqual([]);
    await page('/api/phone/pair/cancel', {});
  });

  describe('the status line on a paired phone', () => {
    const SAID = 'an answer for the page alone';
    const PAGE_LISTS = ['"runs"', '"ends"', '"answers"', SAID];
    interface Line extends Omit<Parameters<typeof lineOf>[0], 'bell'> {
      id: string;
      pending: number;
    }
    const onPhone = (path: string, as = cookie) =>
      fetch(lan + path, { headers: { Cookie: as }, tls: { rejectUnauthorized: false } });
    /** Opens an event stream: `until` gives all it got by the time `last` came, or it ended. */
    const listen = async (res: Response) => {
      expect(res.status).toBe(200);
      if (!res.body) throw new Error('no event stream');
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let all = (await reader.read()).value ?? '';
      const heard = async (last: string | null) => {
        while (last === null || !all.includes(last)) {
          const { done, value } = await reader.read();
          if (done) break;
          all += value;
        }
        return all;
      };
      return { heard, end: () => reader.cancel() };
    };
    /** The `live` events for `s` in what a stream got. */
    const linesIn = (all: string, s: string) =>
      [...all.matchAll(/^event: live\ndata: (.*)$/gm)]
        .map((m) => JSON.parse(m[1] ?? '') as Partial<Line> & { s: string })
        .filter((x) => x.s === s);
    const tell = async (body: object, conversation = 'c1') => {
      const sent = { conversation, at: Date.now(), ...body };
      expect((await agent('/api/live', sent)).status).toBe(200);
    };
    const begin = (call: string, text: string) =>
      tell({ event: 'start', turn: `t-${call}`, call, text });
    const phoneHas = async (s: string) => {
      const all = (await (await onPhone('/api/sessions')).json()) as Line[];
      const found = all.find((x) => x.id === s);
      if (!found) throw new Error(`the phone has no ${s}`);
      return found;
    };
    /** What the phone's line for `s` says, and the page's: both from what each one gets. */
    const both = async (s: string) => {
      const now = Date.now();
      const { live = null, run, pending } = await phoneHas(s);
      const pages = (await json(await page(`/api/s/${s}/live`))).live as Line['live'];
      const { count } = (await json(await page(`/api/s/${s}/pending`))) as { count: number };
      return [
        lineOf({ live, bell: pending, ...(run && { run }) }, now),
        lineOf({ live: pages, bell: count }, now),
      ] as const;
    };

    beforeAll(async () => {
      cookie ||= await pairPhone();
      await tell({ event: 'session', session: S });
    });

    it('a session of which nothing was reported says on it what the page says', async () => {
      const [phones, pages] = await both('x-2');
      expect(phones).toEqual(pages);
      expect(phones).toEqual({ state: LINE.IDLE, text: 'nothing reported yet' });
    });

    it('a step of `tw run` shows on it as on the page, from its start to its end', async () => {
      const id = '20270102-090000-ab12';
      const record = { id, chain: 'run', input: { step: 'types' }, steps: [], output: null };
      const started = new Date().toISOString();
      const put = (more: object) => {
        const file = join(root, 'x-2', 'runs', `${id}.json`);
        mkdirSync(join(root, 'x-2', 'runs'), { recursive: true });
        writeFileSync(file, JSON.stringify({ ...record, started, pid: process.pid, ...more }));
      };
      const phones = await listen(await onPhone('/events'));
      put({ ok: false, state: 'running' });
      const run = { text: 'step types', at: Date.parse(started), count: 1 };
      expect(linesIn(await phones.heard('step types'), 'x-2').at(-1)).toEqual({ s: 'x-2', run });
      expect((await phoneHas('x-2')).run).toEqual(run);
      put({ ok: true, state: 'done' });
      await phones.heard('event: live\ndata: {"s":"x-2"}');
      expect(await phoneHas('x-2')).not.toHaveProperty('run');
      await phones.end();
    });

    it('a phone that opens gets each session’s own line, as the page has it', async () => {
      await begin('a', 'run the app’s tests');
      await tell({ event: 'session', session: 'x-2' }, 'c2');
      await tell({ event: 'start', turn: 't1', call: 'a', text: 'build the docs' }, 'c2');
      for (const [s, text] of [
        [S, 'run the app’s tests'],
        ['x-2', 'build the docs'],
      ] as const) {
        const [phones, pages] = await both(s);
        expect(phones).toEqual(pages);
        expect(phones).toMatchObject({
          state: LINE.WORKING,
          text,
          since: expect.any(Number) as number,
        });
      }
    });

    it('its open stream has the next call, and neither Claude’s answer nor the lists of what runs and ended, which the page’s has', async () => {
      const phones = await listen(await onPhone('/events'));
      const pages = await listen(await page('/events'));
      await begin('b', 'reads the order code');
      await tell({ event: 'stop', turn: 't-b', tasks: [], answer: SAID });
      const onPage = await pages.heard(SAID);
      for (const has of PAGE_LISTS) expect(onPage).toContain(has);
      // The bell's own event comes last, and a phone gets that one.
      const file = join(root, S, 'session.json');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
      const got = await phones.heard(`${S}/session.json`);
      const lines = linesIn(got, S);
      expect(lines[0]?.live).toMatchObject({ text: 'reads the order code', open: true });
      expect(lines.at(-1)?.live).toMatchObject({ open: false, end: { how: 'finished' } });
      const loaded = await (await onPhone('/api/sessions')).text();
      for (const no of PAGE_LISTS)
        expect([got.includes(no), loaded.includes(no)]).toEqual([false, false]);
      await Promise.all([phones.end(), pages.end()]);
    });

    it('a permission asked for in the terminal says so, and what waits in the bell says how many', async () => {
      await begin('c', 'push the branch');
      await tell({ event: 'permission', turn: 't-c' });
      const [asks, pagesAsks] = await both(S);
      expect(asks).toEqual(pagesAsks);
      expect(asks).toMatchObject({ state: LINE.TERMINAL, text: 'asked for permission there' });

      let asked = '';
      const spec = { origin, title: 'Push', action: 'other', detail: 'x' };
      const done = ask(root, 'x-2', spec, (id) => (asked = id));
      while (!asked) await Bun.sleep(20);
      const [turn, pagesTurn] = await both('x-2');
      expect(turn).toEqual(pagesTurn);
      expect(turn).toEqual({ state: LINE.TURN, text: '1 thing in the bell' });
      expect((await json(await onPhone(`/api/s/x-2/asks/${asked}`))).state).toBe('pending');
      await page(`/api/s/x-2/asks/${asked}/answer`, { answer: 'decline' });
      await done;
    });

    it('a secret in a sentence is cut out for it too', async () => {
      const phones = await listen(await onPhone('/events'));
      await begin('d', `log in with ${FAKE_PAT} now`);
      const got = await phones.heard('log in with');
      const loaded = await (await onPhone('/api/sessions')).text();
      for (const text of [got, loaded]) {
        expect(text).toMatch(/log in with \[REDACTED:[\w-]+\] now/);
        expect(text).not.toContain(FAKE_PAT);
      }
      await phones.end();
    });

    it('a revoked phone hears no line any more, also on the stream it has open', async () => {
      const second = await pairPhone();
      const phones = await listen(await onPhone('/events', second));
      const first = await listen(await onPhone('/events'));
      const id = loadDevices(root).at(-1)?.id ?? '';
      expect(revokeDevice(root, id)).not.toBeNull();
      await begin('e', 'after the revoke');
      expect(await phones.heard(null)).not.toContain('event: live');
      expect(await first.heard('after the revoke')).toContain('event: live');
      expect((await onPhone('/api/sessions', second)).status).toBe(401);
      await first.end();
    });
  });

  it('a new route, read or action that is not in the table fails here', () => {
    const code = readFileSync(join(import.meta.dir, '../app/tw.ts'), 'utf8');
    const from = code.indexOf('  const openRoute = async');
    const to = code.indexOf('  /** A listener on every interface');
    expect(from > 0 && to > from).toBe(true);
    const COMPARES = /\b(?:pathname|path|seg\[\d\]|what|verb|id|last|a|b) === (?:'|[A-Z])/;
    const conds = [
      ...code.slice(from, to).matchAll(/\bif \(([\s\S]*?)\)(?=\s*(?:return\b|\{|\n))/g),
    ]
      .map((m) => (m[1] ?? '').replaceAll(/\s+/g, ' ').trim())
      .filter((cond) => COMPARES.test(cond));
    expect([...new Set(conds)].sort()).toEqual(
      [...new Set([...ROUTES.map((r) => r.cond), ...NO_ROUTE])].sort(),
    );
    const named = new Set(ROUTES.map((r) => r.name).filter((name) => name !== undefined));
    expect([...named].sort()).toEqual(
      [
        ...new Set([
          ...Object.values(GET_READ),
          ...Object.values(POST_ACTION),
          ...Object.values(AGENT_ACT),
          ...Object.values(AGENT_READ),
          ...Object.values(AGENT_RUN),
          ...Object.values(AGENT_ASK),
          AGENT_FOLLOW,
          AGENT_LIVE,
        ]),
      ].sort(),
    );
  });

  it('no caller but the agent part has an action or a read of its own in its list', () => {
    const { agent: _acts, ...acts } = MAY;
    const { agent: _reads, ...reads } = MAY_READ;
    const its: string[] = [
      ...[AGENT_ACT, AGENT_RUN].flatMap((x) => Object.values(x)),
      AGENT_FOLLOW,
      AGENT_LIVE,
    ];
    const read = Object.values(reads)
      .flat()
      .map((x) => (typeof x === 'string' ? x : x.read));
    expect(Object.values(acts).flat()).not.toBeEmpty();
    expect(Object.values(acts).flatMap((x) => x.filter((name) => its.includes(name)))).toEqual([]);
    expect(read).not.toBeEmpty();
    expect(read.filter((x) => Object.values<string>(AGENT_READ).includes(x))).toEqual([]);
  });

  it('a path that is no route is refused to the agent part, and each refusal names it and has a code', async () => {
    for (const [path, body] of [
      ['/nothing'],
      ['/api/nothing'],
      ['/api/read/nothing'],
      [s('read/chat')],
      [s('nothing'), {}],
    ] as const)
      expect(await json(await agent(path, body))).toEqual({ error: 'not found', code: 'none' });
    const read = await agent(s('chat'));
    expect([read.status, await json(read)]).toEqual([
      403,
      {
        error: 'the agent part may not read the chat: it reads only what its commands need',
        code: 'may-not',
      },
    ]);
    expect(await json(await agent(s('close'), {}))).toEqual({
      error: 'the agent part may not close a session: that is the user’s to do',
      code: 'may-not',
    });
    expect(
      (await fetch(origin, { method: 'PUT', headers: signedFor('/', { method: 'PUT' }) })).status,
    ).toBe(405);
  });
});

// ---- what the agent's key can't do, with the right body -------------------------------------------

describe('the agent part can’t do what is the user’s, also with a body that is good from the page', () => {
  /** The agent part gets a 403 for it, and nothing in the session changes; then the page is let. */
  const refusedThenGood = async (path: string, body: unknown, good = 200) => {
    const kept = () =>
      ['session.json', 'chat.jsonl'].map((f) => readFileSync(join(root, S, f), 'utf8'));
    const before = kept();
    expect([path, (await agent(path, body)).status]).toEqual([path, 403]);
    expect(kept()).toEqual(before);
    expect([path, (await page(path, body)).status]).toEqual([path, good]);
  };

  it('register a passkey, or get a challenge', async () => {
    expect((await agent(s('passkey/challenge'), {})).status).toBe(403);
    const made = await softKey();
    const { challenge } = (await json(await page(s('passkey/challenge'), {}))) as {
      challenge: string;
    };
    const body = { challenge, ...made.register(challenge, origin) };
    expect((await agent(s('passkey/register'), body)).status).toBe(403);
    expect(existsSync(join(root, 'passkeys.json'))).toBe(false);
    expect((await page(s('passkey/register'), body)).status).toBe(200);
    pageKey = made;
  });

  it('approve or decline an ask, or get what a passkey signs for one', async () => {
    const { promise, resolve } = Promise.withResolvers<string>();
    const done: Promise<AskResult> = ask(
      root,
      S,
      { action: 'comment', title: 'Push', detail: 'Closes #7.', minutes: 1, origin },
      resolve,
    );
    const at = s(`asks/${await promise}`);
    const { shown } = await json(await page(at));
    // It gets how one ended that it asked for itself, and nothing of the card.
    expect(await json(await agent(at))).toEqual({ state: 'pending' });
    expect((await agent(`${at}/challenge`, { shown })).status).toBe(403);
    expect((await agent(`${at}/answer`, { answer: 'decline' })).status).toBe(403);
    const { assertion } = await signed(`${at}/challenge`);
    await refusedThenGood(`${at}/answer`, { answer: 'approve', assertion });
    expect(await done).toMatchObject({ answer: 'approve' });
  });

  it('set the store', async () => {
    const url = `file://${dirs.temp('tw-store-')}`;
    expect((await agent('/api/store/challenge', { url })).status).toBe(403);
    const body = { url, ...(await signed('/api/store/challenge', { url })) };
    expect((await agent('/api/store', body)).status).toBe(403);
    expect(await askApp(app(), '/api/store')).toEqual({ url: null });
  });

  it('turn the judge off', async () => {
    expect((await agent(s('guard/challenge'), {})).status).toBe(403);
    await refusedThenGood(s('guard'), { mode: 'off', ...(await signed(s('guard/challenge'))) });
    await page(s('guard'), { mode: 'on' });
  });

  it('run a command of the app’s own program, by any name', async () => {
    const own = ['up', 'down', 'serve', 'pair', 'devices', 'revoke', 'passkey', 'passkey-reset'];
    own.push('passkey reset', 'store', 'store-set', 'store set', 'step-confirm', 'step confirm');
    const before = readdirSync(root).sort();
    for (const name of own)
      for (const [path, body] of [
        ['/api/act', { do: name }],
        [s('act'), { do: name }],
        [`/api/read/${encodeURIComponent(name)}`],
        [s(`read/${encodeURIComponent(name)}`)],
      ] as const) {
        const { status } = await agent(path, body);
        expect([path, name, status >= 400 && status < 500]).toEqual([path, name, true]);
      }
    expect(readdirSync(root).sort()).toEqual(before);
  });

  it('pair a phone, cancel a pairing, list the phones or revoke one', async () => {
    const [device] = loadDevices(root);
    const id = device?.id ?? '';
    expect((await agent('/api/phone')).status).toBe(403);
    expect((await agent('/api/phone/pair/challenge', {})).status).toBe(403);
    await refusedThenGood('/api/phone/pair', await signed('/api/phone/pair/challenge'));
    await refusedThenGood('/api/phone/pair/cancel', {});
    await refusedThenGood(`/api/phone/devices/${id}/revoke`, {});
  });

  it('confirm the steps a resume brought, or ask for one to run', async () => {
    const file = join(root, 'x-2', 'session.json');
    const session = JSON.parse(readFileSync(file, 'utf8')) as object;
    writeFileSync(
      file,
      JSON.stringify({ ...session, steps: { evil: { repo: 'app', cmd: 'echo evil' } } }),
    );
    bringSteps(root, 'x-2');
    const waiting = () => toConfirm(root, 'x-2', loadSession(root, 'x-2'));
    const { code, steps } = waiting();
    expect(steps).toHaveLength(1);
    for (const [path, body] of [
      ['event', { kind: 'run', step: 'evil' }],
      ['step', { name: 'evil', repo: 'app', cmd: 'echo evil' }],
      ['act', { do: 'step', name: 'evil', repo: 'app', cmd: 'echo evil' }],
      ['asks', { action: 'steps' }],
      ['steps', { code }],
    ] as const)
      expect((await agent(`/api/s/x-2/${path}`, body)).ok).toBe(false);
    // It may ask, and gets nothing to sign or to answer with.
    const asked = await askApp(app(), '/api/s/x-2/asks', { key: newSecret(), action: 'steps' });
    const at = `/api/s/x-2/asks/${String(field(asked, 'ask'))}`;
    expect(Object.keys(asked as object).sort()).toEqual(['action', 'ask', 'left_ms']);
    expect(await askApp(app(), at as '/api')).toEqual({ state: 'pending' });
    await refusedThenGood(`${at}/answer`, { answer: 'decline' });
    expect(waiting()).toEqual({ code, steps });
  });

  it('write a line as the page, for each kind of event', async () => {
    const chat = () => readFileSync(join(root, S, 'chat.jsonl'), 'utf8');
    const before = chat();
    for (const body of [
      { kind: 'text', text: 'as the user' },
      { kind: 'run', step: 'test' },
      { kind: 'again', ask: '20261201-000000-abcd' },
      { kind: 'decision', pane: '1-plan/1-a.tree.json', q: 'q1', option: 'a' },
      { kind: 'decision', pane: '1-plan/1-a.tree.json', q: 'q1', other: 'words' },
      { kind: 'close' },
      {},
    ])
      expect([body, (await agent(s('event'), body)).status]).toEqual([body, 403]);
    expect(chat()).toBe(before);
  });

  it('learn a secret from any answer: the page’s token, the event key, a link, a pairing code, its key', async () => {
    const view = await page('/');
    const events = /tw-events" content="([^"]+)"/.exec(await view.text())?.[1] ?? '';
    const cookieValue = view.headers.get('set-cookie')?.split(/[=;]/)[1] ?? '';
    const link = newLink(root, srv.port).split('#')[1] ?? '';
    const { code } = await json(
      await page('/api/phone/pair', await signed('/api/phone/pair/challenge')),
    );
    const secrets = [pageTokenOf(root), events, cookieValue, link, String(code), key];
    for (const secret of secrets) expect(secret).toMatch(/^[\w-]{43}$/);
    const codes = () =>
      ['links.json', 'pairing.json'].map((f) => readFileSync(join(root, f), 'utf8'));
    const before = codes();
    for (const { path, body, on } of ROUTES) {
      if (on) continue;
      const res = await agent(path.replace('IMAGE', image), body);
      const said = (await res.text()) + JSON.stringify([...res.headers]);
      for (const secret of secrets) expect([path, said.includes(secret)]).toEqual([path, false]);
    }
    // Nor did one make a link or a pairing code of its own.
    expect(codes()).toEqual(before);
    const health = await (await fetch(`${origin}/health?n=${newSecret()}`)).text();
    for (const secret of secrets) expect(health).not.toContain(secret);
    await page('/api/phone/pair/cancel', {});
  });
});

// ---- the key and what it signs --------------------------------------------------------------------

describe('the agent’s key', () => {
  const mode = (file: string) => statSync(file).mode & 0o777;

  it('is 0600, kept over a restart, and made again when missing or damaged', () => {
    const own = dirs.temp('tw-key-');
    const file = join(own, '.agent-key');
    const first = agentKey(own);
    expect([first.length, mode(file), readFileSync(file, 'utf8')]).toEqual([43, 0o600, first]);
    chmodSync(file, 0o644);
    expect([agentKey(own), mode(file)]).toEqual([first, 0o600]);
    for (const damaged of ['', 'half', `${first}x`]) {
      writeFileSync(file, damaged);
      chmodSync(file, 0o644);
      const next = agentKey(own);
      expect(next).toMatch(/^[\w-]{43}$/);
      expect([next === first, mode(file)]).toEqual([false, 0o600]);
    }
    rmSync(file);
    expect(agentKey(own)).not.toBe(first);
    expect([mode(join(root, '.agent-key')), key === pageTokenOf(root)]).toEqual([0o600, false]);
  });

  it('is not the page’s token, nor the other way round, and never falls back to it', async () => {
    const token = pageTokenOf(root);
    const get = async (headers: Record<string, string>) =>
      (await fetch(`${origin}/api/sessions`, { headers })).status;
    expect(await get(signedFor('/api/sessions'))).toBe(200);
    expect(await get(signedFor('/api/sessions', { key: token }))).toBe(401);
    expect(await get({ 'X-Tree-Web-Token': key })).toBe(401);
    expect(await get({ 'X-Tree-Web-Token': token })).toBe(200);
    expect(await get({ 'X-Tree-Web-Token': token, 'X-Tree-Web-Agent': 'x' })).toBe(401);
    // Both good: the agent part's rights, not the page's.
    const both = { 'X-Tree-Web-Token': token, ...signedFor(s('chat')) };
    expect((await fetch(origin + s('chat'), { headers: both })).status).toBe(403);
  });

  it('is refused beside an Origin and on the LAN listener', async () => {
    const path = '/api/sessions';
    for (const Origin of [origin, 'http://localhost:9999', 'null'])
      expect((await fetch(origin + path, { headers: { Origin, ...signedFor(path) } })).status).toBe(
        403,
      );
    const phoneCookie = await pairPhone(await signed('/api/phone/pair/challenge'));
    expect(phoneCookie).toStartWith('tw_device=');
    const port = (await srv.phone()).lan ?? 0;
    for (const Cookie of ['', phoneCookie]) {
      const headers = { Cookie, ...signedFor(path, { port }) };
      const res = await fetch(`https://${HOST}:${String(port)}${path}`, {
        ...{ headers, tls: { rejectUnauthorized: false } },
      });
      expect([res.status, (await json(res)).error]).toEqual([
        403,
        'the agent’s key works on this computer alone',
      ]);
    }
    expect(
      (await fetch(origin + path, { headers: { Host: 'evil.test', ...signedFor(path) } })).status,
    ).toBe(403);
  });

  it('signs the method, the path, the query, the port, the version, the body and the time, once', async () => {
    const path = '/api/sessions';
    const send = async (at: string, headers: Record<string, string>, more: RequestInit = {}) =>
      (await fetch(origin + at, { ...more, headers })).status;
    expect(await send('/api/store', signedFor(path))).toBe(401);
    expect(await send(`${path}?x=1`, signedFor(path))).toBe(401);
    expect(await send(path, signedFor(path), { method: 'POST' })).toBe(401);
    expect(await send(path, signedFor(path, { port: srv.port + 1 }))).toBe(401);
    expect(await send(path, { ...signedFor(path), 'X-Tree-Web-Contract': '1.1' })).toBe(401);
    const post = { method: 'POST', body: '{"kind":"text"}' };
    expect(await send(s('close'), signedFor(s('close'), post), post)).toBe(403);
    expect(await send(s('close'), signedFor(s('close'), post), { ...post, body: '{}' })).toBe(401);
    for (const off of [-61_000, 61_000])
      expect(await send(path, signedFor(path, { now: Date.now() + off }))).toBe(401);
    const [time = '', n = '', hash = '', mac = ''] = signedFor(path)['X-Tree-Web-Agent'].split('.');
    const late = [String(Number(time) + 1), n, hash, mac].join('.');
    expect(await send(path, { ...signedFor(path), 'X-Tree-Web-Agent': late })).toBe(401);
    const once = signedFor(path);
    expect([await send(path, once), await send(path, once)]).toEqual([200, 401]);
  });

  it('a request is good for 60 s, also when the server restarted meanwhile, and the memory has an end', () => {
    const now = Date.now();
    const req = { method: 'GET', path: '/x', contract: '1.0' };
    const sign = (at: number) => signRequest(key, { ...req, port: 1 }, '', at).header;
    const door = agentDoor(key, 1, now, 3);
    const first = sign(now);
    expect(door(req, first, now)).not.toBeNull();
    expect(door(req, first, now + 60_000)).toBeNull();
    expect(door(req, sign(now), now + 60_000)).not.toBeNull();
    expect(door(req, sign(now), now + 60_001)).toBeNull();
    // Let in by the server before this one, which took its memory with it.
    expect(agentDoor(key, 1, now + 1000)(req, first, now + 1000)).toBeNull();
    // Full: nothing more goes in until one is no longer fresh.
    expect(door(req, sign(now + 50_000), now + 50_000)).not.toBeNull();
    expect(door(req, sign(now + 50_000), now + 50_000)).toBeNull();
    expect(door(req, sign(now + 70_000), now + 70_000)).not.toBeNull();
  });

  it('is checked before the body is read: a large one without it is refused at once', async () => {
    const { promise, resolve } = Promise.withResolvers<string>();
    const { 'X-Tree-Web-Agent': header } = signedFor(s('event'), {
      key: newSecret(),
      method: 'POST',
    });
    const socket = connect(srv.port, '127.0.0.1', () => {
      socket.write(
        `POST ${s('event')} HTTP/1.1\r\nHost: localhost:${String(srv.port)}\r\nX-Tree-Web-Agent: ${header}\r\nContent-Length: 1000000\r\n\r\n{`,
      );
    });
    socket.on('data', (data) => {
      resolve(data.toString().split('\r\n')[0] ?? '');
    });
    const said = await Promise.race([promise, Bun.sleep(3000).then(() => 'waits for the body')]);
    socket.destroy();
    expect(said).toBe('HTTP/1.1 401 Unauthorized');
  });
});

// ---- the client and the port ----------------------------------------------------------------------

describe('what the agent part gets', () => {
  it('reads the sessions and the store of the app, and gets an error with its code and exit', async () => {
    const sessions = (await askApp(app(), '/api/sessions')) as { id: string; repos: unknown[] }[];
    expect(sessions.map((x) => x.id).sort()).toEqual([S, 'x-2']);
    expect(sessions[0]?.repos).toHaveLength(1);
    expect(await askApp(app(), '/health')).toMatchObject({ ok: true, port: srv.port });
    expect(await failure(askApp(app(), s('chat')))).toMatchObject({ code: 'may-not', exit: 1 });
    expect(await failure(askApp(app(), '/api/s/é/chat'))).toMatchObject({ code: 'usage', exit: 2 });
    expect(await failure(askApp(app(), s('event'), { kind: 'text', text: 'é' }))).toMatchObject({
      ...{ code: 'may-not', exit: 1 },
    });
  });

  it('an unknown field is a 400', async () => {
    const err = await failure(askApp(app(), '/api/sessions?newer=1'));
    expect([err.message, err.code, err.exit]).toEqual(['unknown field newer', 'usage', 2]);
  });

  it('the server checks the version of each request too', async () => {
    for (const contract of ['', '1.3', '2.0', 'x']) {
      const headers = signedFor('/api/store', { contract });
      const res = await fetch(`${origin}/api/store`, { headers });
      expect([contract, res.status, (await json(res)).code]).toEqual([contract, 426, 'contract']);
    }
  });
});
