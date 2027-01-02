/**
 * The line under every window: what the agent's hooks reported (`POST /api/live`), and which of five
 * states that is. Kept in memory alone, for the eyes only: nothing here is saved, and no agent reads
 * it. Reports come from processes of their own, so they arrive in any order, and some come twice.
 * The page and a paired phone take `lineOf` from here, so this file imports only what a browser can have.
 */
import { field } from '../shared/narrow';
import { MS_PER_MINUTE } from '../shared/wire';

export const LINE = {
  /** Claude asked something in the terminal. */
  TERMINAL: 'terminal',
  /** The bell counts something. */
  TURN: 'turn',
  /** Something should be running, and nothing was heard for SILENT_MS. */
  SILENT: 'silent',
  /**
   * A turn, a call or a background task is open. Ends with a Stop that names no task, or with the
   * conversation. A cancelled turn ends its own calls alone: what runs in the background goes on, until
   * its end is told or a later Stop no longer names it.
   */
  WORKING: 'working',
  /** Nothing is open: how the last turn ended. */
  IDLE: 'idle',
} as const;
const SILENT_MINUTES = 5;
const SILENT_MS = SILENT_MINUTES * MS_PER_MINUTE;
/** The most calls that count as running, and the turns and ended calls remembered. */
const MAX_OPEN = 100;
const MAX_TURNS = 20;
const MAX_ENDED = 200;
/** The most that the page gets of what ended, and of Claude's answers. */
const MAX_SHOWN = 20;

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
  /** `stop`: Claude's last answer as it is; null: too long to send. */
  answer?: string | null;
}

interface Running {
  text: string;
  at: number;
  helper?: string | undefined;
  asks?: true | undefined;
}
/** A call or a background task that is over; without `text` when its start was never told. */
interface Over {
  at: number;
  text?: string;
  from?: number;
  /** The call went on in the background under this id. */
  task?: string;
}
type Ended = 'finished' | 'cancelled' | 'the conversation ended';
/** A permission asked for: whose, and the calls of which one waits for it. */
interface Asked {
  at: number;
  helper: string | undefined;
  calls: Set<string>;
}
interface Conversation {
  s: string;
  /** Since when it is on that session. */
  bound: number;
  /** When the last report arrived. */
  sign: number;
  turn?: { id: string; at: number } | undefined;
  /** The turns that are over, with when. */
  past: Map<string, number>;
  calls: Map<string, Running>;
  ended: Map<string, Over>;
  tasks: Map<string, Running>;
  /** The answers told so far, by what tells them apart. */
  answered: Set<string>;
  /** The oldest first, at most one of the main conversation and of each helper. */
  asked: Asked[];
  last?: string | undefined;
  end?: { how: Ended; at: number } | undefined;
}

/** What the line needs of a session's conversation: all that a paired phone gets of it. */
export interface LiveLine {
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
/** What the page gets: also what the line unfolds, what runs and what ended last, the newest first. */
export interface LiveView extends LiveLine {
  runs: { text: string; at: number }[];
  ends: { text: string; from: number; at: number }[];
}

/** Claude's last answer of a turn, as the page's chat shows it; without `html` it is only in the terminal. */
export interface LiveAnswer {
  at: number;
  html?: string;
  /** More of it is in the terminal. */
  cut?: true;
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
  const over = c.ended.get(call);
  if (over) {
    // Its end was told first: that one gets the name.
    const task = c.tasks.get(over.task ?? '');
    if (task && !task.text) Object.assign(task, { text, at });
    if (over.task === undefined && over.text === undefined) Object.assign(over, { text, from: at });
    return;
  }
  if (c.calls.has(call)) return;
  c.calls.set(call, { text, at, helper, asks });
  c.last = text;
  trim(c.calls, MAX_OPEN);
}

/** `id`, which was `x`, is over. */
function settle(c: Conversation, id: string, at: number, x?: Running): void {
  c.ended.set(id, { at, ...(x && { text: x.text, from: x.at }) });
  trim(c.ended, MAX_ENDED);
}

/** The background task `id` is over. */
function endTask(c: Conversation, id: string, at: number): void {
  const was = c.tasks.get(id);
  if (was) settle(c, id, at, was);
  c.tasks.delete(id);
}

function end(c: Conversation, { call = '', task, at }: LiveReport): void {
  const was = c.calls.get(call);
  c.calls.delete(call);
  if (!c.ended.has(call)) {
    settle(c, call, at, was);
    if (task !== undefined) {
      c.ended.set(call, { at, task });
      c.tasks.set(task, was ?? { text: '', at });
    }
  }
  c.asked = c.asked.filter((x) => !x.calls.delete(call) || x.calls.size > 0);
}

function ask(c: Conversation, { at, helper }: LiveReport): void {
  // Claude Code doesn't say which call asks, nor always whose: the newest one tells whose, and the
  // question counts as open until each call it can be about has ended.
  const whose = helper ?? newest([...c.calls.values()])?.helper;
  if (c.asked.some((x) => x.helper === whose)) return;
  const calls = [...c.calls].filter(([, x]) => x.helper === whose).map(([id]) => id);
  c.asked.push({ at, helper: whose, calls: new Set(calls) });
}

/** Ends the calls of those `whose` names, and a permission question of theirs. */
function drop(c: Conversation, at: number, whose: (helper: string | undefined) => boolean): void {
  for (const [id, x] of c.calls)
    if (whose(x.helper)) {
      c.calls.delete(id);
      settle(c, id, at, x);
    }
  c.asked = c.asked.filter((x) => !whose(x.helper));
}

function finish(c: Conversation, r: LiveReport, how: Ended): void {
  if (c.turn) c.past.set(c.turn.id, r.at);
  if (r.turn !== undefined) c.past.set(r.turn, r.at);
  trim(c.past, MAX_TURNS);
  c.turn = undefined;
  // An interrupt doesn't say what still runs in the background, so all of it may.
  if (r.event !== 'interrupt') {
    const tasks = (r.tasks ?? []).map(({ id, text }): [string, Running] => {
      const known = c.tasks.get(id);
      return [id, { text: text ?? known?.text ?? '', at: known?.at ?? r.at }];
    });
    const going = new Map(tasks);
    for (const id of c.tasks.keys()) if (!going.has(id)) endTask(c, id, r.at);
    c.tasks = going;
    if (tasks.length) c.last = tasks.at(-1)?.[1].text || c.last;
  }
  drop(c, r.at, (helper) => helper === undefined || !c.tasks.has(helper));
  c.asked = [];
  c.end = { how, at: r.at };
}

/** Takes `r.turn` as the one that goes on; false when it is over already. */
function enter(c: Conversation, r: LiveReport): boolean {
  const { turn, at, event } = r;
  if (turn === undefined) return true;
  if (c.turn?.id === turn) return at >= c.turn.at || (event !== 'stop' && event !== 'interrupt');
  const over = c.past.get(turn);
  // A turn that is over goes on with the report of a background task's end, and a later Stop says
  // what still runs.
  const more = event === 'prompt' || (event === 'stop' && !c.turn);
  if (over !== undefined && !(more && at > over)) return false;
  if (c.turn) {
    c.past.set(c.turn.id, at);
    drop(c, at, (helper) => helper === undefined);
  }
  c.past.delete(turn);
  c.turn = { id: turn, at };
  return true;
}

/** A time after `now` is from before the clock was set back: nothing reported from here on is older. */
function setBack(c: Conversation, at: number, now: number): void {
  if (c.turn && c.turn.at > now) c.turn.at = at;
  for (const [turn, over] of c.past) if (over > now) c.past.set(turn, at - 1);
}

function take(c: Conversation, r: LiveReport): void {
  const { event, helper } = r;
  // Told again late: the conversation was resumed since.
  if (event === 'close' && c.turn && r.at < c.turn.at) return;
  if (event === 'end') end(c, r);
  // A helper in the background outlives the turn it was started in, so its calls open none.
  if (helper !== undefined && event === 'start') start(c, r);
  if (helper !== undefined && event === 'batch') drop(c, r.at, (x) => x === helper);
  if (helper !== undefined && event === 'permission') ask(c, r);
  if (event === 'helper-end' && helper !== undefined) {
    drop(c, r.at, (x) => x === helper);
    endTask(c, helper, r.at);
  }
  if (event === 'close') finish(c, r, 'the conversation ended');
  if (helper !== undefined || event === 'close') return;
  if (!enter(c, r)) return;
  if (event === 'start') start(c, r);
  if (event === 'batch') drop(c, r.at, (x) => x === undefined);
  if (event === 'permission') ask(c, r);
  if (event === 'stop') finish(c, r, 'finished');
  if (event === 'interrupt') finish(c, r, 'cancelled');
  if (event === 'prompt') {
    c.asked = [];
    if (r.task !== undefined) endTask(c, r.task, r.at);
  }
}

const newestFirst = (a: { at: number }, b: { at: number }) => b.at - a.at;
const viewOf = (c: Conversation): LiveView => {
  const running = [...c.calls.values(), ...c.tasks.values()];
  const now = newest(running);
  const ends = [...c.ended.values()].flatMap(({ text, from, at }) =>
    text !== undefined && from !== undefined && at >= c.bound ? [{ text, from, at }] : [],
  );
  const question = running.find((x) => x.asks);
  const [asked] = c.asked;
  return {
    sign: c.sign,
    open: !!c.turn || running.length > 0,
    runs: running
      .map(({ text, at }) => ({ text, at }))
      .reverse()
      .sort(newestFirst),
    ends: ends.reverse().sort(newestFirst).slice(0, MAX_SHOWN),
    count: running.length,
    ...(now && { text: now.text, at: now.at }),
    ...(c.last && { last: c.last }),
    ...(question && { asked: { what: 'question', at: question.at } }),
    ...(asked && { asked: { what: 'permission', at: asked.at } }),
    ...(c.end && { end: c.end }),
  };
};

/** `view` for a paired phone. Each field is named, so that a new one stays on the page. */
export const lineFields = (view: LiveLine): LiveLine => {
  const { sign, open, count, text, at, last, asked, end: ended } = view;
  return {
    ...{ sign, open, count },
    ...(text !== undefined && { text }),
    ...(at !== undefined && { at }),
    ...(last !== undefined && { last }),
    ...(asked && { asked }),
    ...(ended && { end: ended }),
  };
};

/** What the conversations report, each on the session it named last. */
export function liveTracker() {
  const conversations = new Map<string, Conversation>();
  const answers = new Map<string, LiveAnswer[]>();
  return {
    /** `id` names session `s`, whose line is its alone from now on. The sessions whose line changed. */
    bind(id: string, s: string, now: number): string[] {
      const c = conversations.get(id);
      if (c?.s === s) return [];
      for (const [other, x] of conversations) if (x.s === s) conversations.delete(other);
      const fresh = {
        past: new Map(),
        calls: new Map(),
        ended: new Map(),
        tasks: new Map(),
        answered: new Set<string>(),
        asked: [],
      };
      const all: Conversation = { ...(c ?? fresh), s, sign: now, bound: now };
      // What ended was the other session's.
      all.last = newest([...all.calls.values(), ...all.tasks.values()])?.text;
      conversations.set(id, all);
      return c ? [c.s, s] : [s];
    },
    /** Takes a report. The session it is about; undefined when the conversation has named none. */
    report(id: string, r: LiveReport, now: number): string | undefined {
      const c = conversations.get(id);
      if (!c) return undefined;
      c.sign = now;
      const at = Math.min(r.at, now);
      setBack(c, at, now);
      take(c, { ...r, at });
      return c.s;
    },
    /**
     * Before the report of a Stop with an answer, which `key` tells apart: since when what the agent
     * sent is of the same turn. Undefined when it was told before.
     */
    answering(id: string, key: string): number | undefined {
      const c = conversations.get(id);
      if (!c || c.answered.has(key)) return undefined;
      c.answered.add(key);
      trim(c.answered, MAX_TURNS);
      return c.end?.at ?? c.bound;
    },
    answer(s: string, a: LiveAnswer): void {
      const all = [...(answers.get(s) ?? []), a].sort((x, y) => x.at - y.at);
      answers.set(s, all.slice(-MAX_SHOWN));
    },
    /** The oldest first. */
    answersOf: (s: string): LiveAnswer[] => answers.get(s) ?? [],
    /** Session `s` is gone. */
    forget(s: string): void {
      answers.delete(s);
      for (const [id, c] of conversations) if (c.s === s) conversations.delete(id);
    },
    of(s: string): LiveView | null {
      const c = [...conversations.values()].find((x) => x.s === s);
      return c ? viewOf(c) : null;
    },
    sessionOf: (id: string) => conversations.get(id)?.s,
  };
}

export type LineState = (typeof LINE)[keyof typeof LINE];
export interface Line {
  state: LineState;
  text: string;
  /** Since when, for a clock that counts (ms). */
  since?: number;
  /** When it ended (ms). */
  ago?: number;
  /** How many run, when it is more than one. */
  count?: number;
}

/** A run record, as far as the line reads it. */
interface StepRun {
  id: string;
  chain: string;
  input?: unknown;
  state?: string;
  started?: string;
  parent?: string;
}
/** The runs that are work on the project; the others (a tree drawn, a save) are cards in the chat. */
export const WORK_CHAINS = new Set(['run', 'ladder', 'deploy']);
/** A run's name: its step, or its chain. */
export const runName = ({ chain, input }: StepRun): string => {
  const step = field(input, 'step');
  return (chain === 'run' && typeof step === 'string' && step) || chain;
};
/** The steps that go on now; of a ladder its rung. */
export function runningWork<T extends StepRun>(runs: Iterable<T>): T[] {
  const busy = [...runs].filter((r) => r.state === 'running' && WORK_CHAINS.has(r.chain));
  return busy.filter((r) => !busy.some((x) => x.parent === r.id));
}
/** The steps of `runs` that go on, as the line names them, the newest last. */
export const stepsOf = (runs: Iterable<StepRun>): { text: string; at: number }[] =>
  runningWork(runs)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((r) => ({ text: `step ${runName(r)}`, at: Date.parse(r.started ?? '') || Date.now() }));
export interface LineRun {
  text: string;
  at: number;
  count: number;
}
/** `steps` as `lineOf` takes them. */
export const newestStep = (steps: { text: string; at: number }[]): LineRun | undefined => {
  const last = steps.at(-1);
  return last && { ...last, count: steps.length };
};

/**
 * What the line says: the first that fits. `bell`: what it counts; `run`: the newest step of `tw run`,
 * and how many go. The app takes a step that stopped reporting for lost, so one that goes is a sign.
 */
export function lineOf(
  o: { live: LiveLine | null; bell: number; run?: LineRun | undefined },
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
