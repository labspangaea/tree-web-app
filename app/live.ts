/**
 * The line under every window: what the agent's hooks reported (`POST /api/live`), and which of five
 * states that is. Kept in memory alone, for the eyes only: nothing here is saved, and no agent reads
 * it. Reports come from processes of their own, so they arrive in any order, and some come twice.
 * The page takes `lineOf` from here, so this file imports only what a browser can have.
 */
import { MS_PER_MINUTE } from '../shared/wire';

export const LINE = {
  /** Claude asked something in the terminal. */
  TERMINAL: 'terminal',
  /** The bell counts something. */
  TURN: 'turn',
  /** Something should be running, and nothing was heard for SILENT_MS. */
  SILENT: 'silent',
  WORKING: 'working',
  IDLE: 'idle',
} as const;
const SILENT_MINUTES = 5;
const SILENT_MS = SILENT_MINUTES * MS_PER_MINUTE;
/** The most calls that count as running, and the turns and ended calls remembered. */
const MAX_OPEN = 100;
const MAX_TURNS = 20;
const MAX_ENDED = 200;

/** What a conversation reports; `at`: when it happened (ms). */
export interface LiveReport {
  event:
    | 'prompt'
    | 'start'
    | 'end'
    | 'batch'
    | 'permission'
    | 'helper-end'
    | 'stop'
    | 'interrupt'
    | 'close';
  at: number;
  turn?: string;
  call?: string;
  /** The helper whose call (batch, permission) it is; without one, the main conversation's. */
  helper?: string;
  /** `end`: the call goes on in the background under this id. `prompt`: that one is over. */
  task?: string;
  text?: string;
  /** `start`: the call is a question to the user. */
  asks?: true;
  /** `stop`: all that still runs in the background. */
  tasks?: { id: string; text?: string }[];
}

interface Running {
  text: string;
  at: number;
  helper?: string | undefined;
  asks?: true | undefined;
}
type Ended = 'finished' | 'cancelled' | 'the conversation ended';
interface Conversation {
  s: string;
  /** When the last report arrived. */
  sign: number;
  turn?: { id: string; at: number } | undefined;
  /** The turns that are over, with when. */
  past: Map<string, number>;
  calls: Map<string, Running>;
  ended: Set<string>;
  tasks: Map<string, Running>;
  /** A permission asked for: whose, and the calls of which one waits for it. */
  asked?: { at: number; helper: string | undefined; calls: Set<string> } | undefined;
  last?: string;
  end?: { how: Ended; at: number } | undefined;
}

/** What the page gets of a session's conversation. */
export interface LiveView {
  sign: number;
  /** A turn, a call or a background task is open. */
  open: boolean;
  /** How many calls and tasks run, and the newest of them. */
  count: number;
  text?: string;
  at?: number;
  /** The last one that started, also when it is over. */
  last?: string;
  /** What waits in the terminal. */
  asked?: { what: 'permission' | 'question'; at: number };
  end?: { how: string; at: number };
}

/** `map` without its oldest entries above `max`. */
const trim = (map: Map<string, unknown> | Set<string>, max: number) => {
  for (const key of map.keys()) {
    if (map.size <= max) return;
    map.delete(key);
  }
};
const newest = (running: Running[]) =>
  running.reduce<Running | undefined>((a, b) => (a && a.at > b.at ? a : b), undefined);

function start(c: Conversation, r: LiveReport): void {
  const { call = '', text = '', at, helper, asks } = r;
  if (c.ended.has(call) || c.calls.has(call)) return;
  c.calls.set(call, { text, at, helper, asks });
  c.last = text;
  trim(c.calls, MAX_OPEN);
}

function end(c: Conversation, { call = '', task, at }: LiveReport): void {
  const was = c.calls.get(call);
  const again = c.ended.has(call);
  c.calls.delete(call);
  c.ended.add(call);
  trim(c.ended, MAX_ENDED);
  if (task !== undefined && !again) c.tasks.set(task, was ?? { text: '', at });
  if (c.asked?.calls.delete(call) && !c.asked.calls.size) c.asked = undefined;
}

function ask(c: Conversation, { at, helper }: LiveReport): void {
  if (c.asked) return;
  // Claude Code doesn't say which call asks, nor always whose: the newest one tells whose, and the
  // question counts as open until each call it can be about has ended.
  const whose = helper ?? newest([...c.calls.values()])?.helper;
  const calls = [...c.calls].filter(([, x]) => x.helper === whose).map(([id]) => id);
  c.asked = { at, helper: whose, calls: new Set(calls) };
}

/** Ends the calls `over` names, and a permission question of theirs. */
function drop(c: Conversation, over: (helper: string | undefined) => boolean): void {
  for (const [id, x] of c.calls)
    if (over(x.helper)) {
      c.calls.delete(id);
      c.ended.add(id);
    }
  trim(c.ended, MAX_ENDED);
  if (c.asked && over(c.asked.helper)) c.asked = undefined;
}

function finish(c: Conversation, r: LiveReport, how: Ended): void {
  if (c.turn) c.past.set(c.turn.id, r.at);
  if (r.turn !== undefined) c.past.set(r.turn, r.at);
  trim(c.past, MAX_TURNS);
  c.turn = undefined;
  const tasks = (r.tasks ?? []).map(({ id, text }): [string, Running] => {
    const known = c.tasks.get(id);
    return [id, { text: text ?? known?.text ?? '', at: known?.at ?? r.at }];
  });
  c.tasks = new Map(tasks);
  if (tasks.length) c.last = tasks.at(-1)?.[1].text || c.last;
  drop(c, (helper) => helper === undefined || !c.tasks.has(helper));
  c.asked = undefined;
  c.end = { how, at: r.at };
}

/** Takes `r.turn` as the one that goes on; false when it is over already. */
function enter(c: Conversation, r: LiveReport): boolean {
  const { turn, at, event } = r;
  if (turn === undefined) return true;
  if (c.turn?.id === turn) return at >= c.turn.at || event !== 'stop';
  const over = c.past.get(turn);
  // A turn that is over goes on with the report of a background task's end, and a later Stop says
  // what still runs.
  const more = event === 'prompt' || (event === 'stop' && !c.turn);
  if (over !== undefined && !(more && at > over)) return false;
  if (c.turn) {
    c.past.set(c.turn.id, at);
    drop(c, (helper) => helper === undefined);
  }
  c.past.delete(turn);
  c.turn = { id: turn, at };
  return true;
}

function take(c: Conversation, r: LiveReport): void {
  const { event, helper } = r;
  if (event === 'end') end(c, r);
  // A helper in the background outlives the turn it was started in, so its calls open none.
  if (helper !== undefined && event === 'start') start(c, r);
  if (helper !== undefined && event === 'batch') drop(c, (x) => x === helper);
  if (helper !== undefined && event === 'permission') ask(c, r);
  if (event === 'helper-end' && helper !== undefined) {
    drop(c, (x) => x === helper);
    c.tasks.delete(helper);
  }
  if (event === 'close') finish(c, r, 'the conversation ended');
  if (helper !== undefined || event === 'close') return;
  if (!enter(c, r)) return;
  if (event === 'start') start(c, r);
  if (event === 'batch') drop(c, (x) => x === undefined);
  if (event === 'permission') ask(c, r);
  if (event === 'stop') finish(c, r, 'finished');
  if (event === 'interrupt') finish(c, r, 'cancelled');
  if (event === 'prompt') {
    c.asked = undefined;
    if (r.task !== undefined) c.tasks.delete(r.task);
  }
}

const viewOf = (c: Conversation): LiveView => {
  const running = [...c.calls.values(), ...c.tasks.values()];
  const now = newest(running);
  const question = running.find((x) => x.asks);
  return {
    sign: c.sign,
    open: !!c.turn || running.length > 0,
    count: running.length,
    ...(now && { text: now.text, at: now.at }),
    ...(c.last && { last: c.last }),
    ...(question && { asked: { what: 'question', at: question.at } }),
    ...(c.asked && { asked: { what: 'permission', at: c.asked.at } }),
    ...(c.end && { end: c.end }),
  };
};

/** What the conversations report, each on the session it named last. */
export function liveTracker() {
  const conversations = new Map<string, Conversation>();
  return {
    /** `id` names session `s`, whose line is its alone from now on. The sessions whose line changed. */
    bind(id: string, s: string, now: number): string[] {
      const c = conversations.get(id);
      if (c?.s === s) return [];
      for (const [other, x] of conversations) if (x.s === s) conversations.delete(other);
      const fresh = {
        past: new Map(),
        calls: new Map(),
        ended: new Set<string>(),
        tasks: new Map(),
      };
      conversations.set(id, { ...(c ?? fresh), s, sign: now });
      return c ? [c.s, s] : [s];
    },
    /** Takes a report. The session it is about; undefined when the conversation has named none. */
    report(id: string, r: LiveReport, now: number): string | undefined {
      const c = conversations.get(id);
      if (!c) return undefined;
      c.sign = now;
      take(c, { ...r, at: Math.min(r.at, now) });
      return c.s;
    },
    of(s: string): LiveView | null {
      const c = [...conversations.values()].find((x) => x.s === s);
      return c ? viewOf(c) : null;
    },
    sessionOf: (id: string) => conversations.get(id)?.s,
  };
}

export type LineState = (typeof LINE)[keyof typeof LINE];
interface Line {
  state: LineState;
  text: string;
  /** Since when, for a clock that counts (ms). */
  since?: number;
  /** When it ended (ms). */
  ago?: number;
  /** How many run, when it is more than one. */
  count?: number;
}

/**
 * What the line says: the first that fits. `bell`: what it counts; `run`: the newest step of `tw run`,
 * and how many go. The app takes a step that stopped reporting for lost, so one that goes is a sign.
 */
export function lineOf(
  o: { live: LiveView | null; bell: number; run?: { text: string; at: number; count: number } },
  now: number,
): Line {
  const { live, bell, run } = o;
  if (live?.asked) {
    const { what, at } = live.asked;
    const text = what === 'question' ? 'asked a question there' : 'asked for permission there';
    return { state: LINE.TERMINAL, text, since: at };
  }
  if (bell > 0)
    return { state: LINE.TURN, text: `${String(bell)} thing${bell > 1 ? 's' : ''} in the bell` };
  if (live?.open) {
    const quiet = now - live.sign;
    if (!run && quiet >= SILENT_MS) {
      const last = live.last ? `, last: ${live.last}` : '';
      const text = `no sign for ${String(Math.floor(quiet / MS_PER_MINUTE))} min${last}`;
      return { state: LINE.SILENT, text };
    }
    if (live.count || !run)
      return {
        state: LINE.WORKING,
        text: live.text ?? 'thinking or writing',
        since: live.at ?? live.sign,
        ...(live.count > 1 && { count: live.count }),
      };
  }
  if (run)
    return {
      state: LINE.WORKING,
      text: run.text,
      since: run.at,
      ...(run.count > 1 && { count: run.count }),
    };
  const { how = 'nothing reported yet', at } = live?.end ?? {};
  return { state: LINE.IDLE, text: how, ...(at !== undefined && { ago: at }) };
}
