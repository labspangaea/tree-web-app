import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { LINE, lineOf, liveTracker, type LiveReport } from '../app/live';
import { CODE, CONTRACT, pickContract } from '../shared/contract';
import { field } from '../shared/narrow';
import { AppError, askApp } from './door.suite';
import { stubbed } from './stubbed';
import { FAKE_PAT, appOf, freePort, holding, pageTokenOf, until, write } from './testkit';

/** The line under every window: what the agent's hooks report, and which of its five states that is. */

setDefaultTimeout(20_000);
const S = 'l-1';
const START = 1_800_000_000_000;
const MIN = 60;
const TURN = { turn: 't1' };
type Told = Partial<Omit<LiveReport, 'event' | 'at'>>;
type Besides = Partial<Omit<Parameters<typeof lineOf>[0], 'live'>>;

/** One conversation on `S`, with a clock of its own: `tell` and `at` take seconds since its start. */
function conversation() {
  const live = liveTracker();
  live.bind('c1', S, START);
  return {
    live,
    tell: (sec: number, event: LiveReport['event'], more: Told = {}) =>
      live.report('c1', { event, at: START + sec * 1000, ...more }, START + sec * 1000),
    /** The report of second `sec`, which arrives only at `heard`. */
    late: (sec: number, heard: number, event: LiveReport['event'], more: Told = {}) =>
      live.report('c1', { event, at: START + sec * 1000, ...more }, START + heard * 1000),
    at: (sec: number, more: Besides = {}) =>
      lineOf({ live: live.of(S), bell: 0, ...more }, START + sec * 1000),
  };
}
const since = (sec: number) => START + sec * 1000;
const call = (id: string, text: string, more: Told = {}) => ({ ...TURN, call: id, text, ...more });

describe('the state table, row by row', () => {
  it('WORKING names what runs, since when and how many, from the prompt until Claude has finished', () => {
    const c = conversation();
    c.tell(0, 'prompt', TURN);
    expect(c.at(2)).toEqual({ state: LINE.WORKING, text: 'thinking or writing', since: since(0) });
    c.tell(3, 'start', call('a', 'run the app’s tests'));
    expect(c.at(9)).toEqual({ state: LINE.WORKING, text: 'run the app’s tests', since: since(3) });
    c.tell(10, 'start', call('b', 'reads app/live.ts'));
    c.tell(11, 'start', call('c', 'helper: look at the page'));
    expect(c.at(12)).toMatchObject({ text: 'helper: look at the page', count: 3 });
    c.tell(13, 'end', { ...TURN, call: 'c' });
    c.tell(13, 'end', { ...TURN, call: 'b' });
    expect(c.at(14)).toEqual({ state: LINE.WORKING, text: 'run the app’s tests', since: since(3) });
    c.tell(20, 'end', { ...TURN, call: 'a' });
    c.tell(21, 'stop', { ...TURN, tasks: [] });
    expect(c.at(200)).toEqual({ state: LINE.IDLE, text: 'finished', ago: since(21) });
  });

  it('WORKING goes on after the turn while a command works in the background, until its end is told', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'build the app'));
    c.tell(1, 'end', { ...TURN, call: 'a', task: 'bg1' });
    c.tell(2, 'stop', { ...TURN, tasks: [{ id: 'bg1' }] });
    expect(c.at(60)).toEqual({ state: LINE.WORKING, text: 'build the app', since: since(0) });
    // The same turn's id comes again, as Claude Code sends it.
    c.tell(90, 'prompt', { ...TURN, task: 'bg1' });
    expect(c.at(91)).toMatchObject({ state: LINE.WORKING, text: 'thinking or writing' });
    c.tell(95, 'stop', { ...TURN, tasks: [] });
    expect(c.at(96)).toMatchObject({ state: LINE.IDLE, text: 'finished' });
  });

  it('WORKING ends with a cancelled turn, also what ran in it', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'run the app’s tests'));
    c.tell(5, 'interrupt', TURN);
    expect(c.at(65)).toEqual({ state: LINE.IDLE, text: 'cancelled', ago: since(5) });
  });

  it('WORKING goes on after a cancelled turn while a background command still runs, until its end is told', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'build the app'));
    c.tell(1, 'end', { ...TURN, call: 'a', task: 'bg1' });
    c.tell(2, 'start', call('b', 'run the app’s tests'));
    c.tell(5, 'interrupt', TURN);
    expect(c.at(65)).toEqual({ state: LINE.WORKING, text: 'build the app', since: since(0) });
    expect(c.live.of(S)).toMatchObject({
      runs: [{ text: 'build the app' }],
      ends: [{ text: 'run the app’s tests' }],
    });
    // Nothing more is heard of it: that is no work for ever.
    expect(c.at(6 * MIN)).toMatchObject({ state: LINE.SILENT });
    c.tell(7 * MIN, 'prompt', { turn: 't2', task: 'bg1' });
    c.tell(7 * MIN + 1, 'interrupt', { turn: 't2' });
    expect(c.at(8 * MIN)).toMatchObject({ state: LINE.IDLE, text: 'cancelled' });
  });

  it('a background helper and its calls outlive a cancelled turn, and nothing outlives the conversation', () => {
    const c = conversation();
    c.tell(0, 'stop', { ...TURN, tasks: [{ id: 'h1', text: 'helper: look at the page' }] });
    c.tell(1, 'prompt', { turn: 't2' });
    c.tell(2, 'start', call('x', 'opens the page', { helper: 'h1' }));
    c.tell(3, 'interrupt', { turn: 't2' });
    expect(c.at(4)).toMatchObject({ state: LINE.WORKING, text: 'opens the page', count: 2 });
    c.tell(5, 'close');
    expect(c.at(6)).toMatchObject({ state: LINE.IDLE, text: 'the conversation ended' });
    expect(c.live.of(S)).toMatchObject({ runs: [], count: 0 });
  });

  it('WORKING ends with the conversation', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'run the app’s tests'));
    c.tell(5, 'close');
    expect(c.at(65)).toEqual({ state: LINE.IDLE, text: 'the conversation ended', ago: since(5) });
  });

  it('IDLE says that nothing was reported yet, and ends with a new prompt', () => {
    const c = conversation();
    expect(c.at(1)).toEqual({ state: LINE.IDLE, text: 'nothing reported yet' });
    expect(lineOf({ live: null, bell: 0 }, START)).toEqual({
      state: LINE.IDLE,
      text: 'nothing reported yet',
    });
    c.tell(2, 'stop', { ...TURN, tasks: [] });
    c.tell(30, 'prompt', { turn: 't2' });
    expect(c.at(31).state).toBe(LINE.WORKING);
  });

  it('SILENT after 5 minutes without a sign, with the last thing seen, until any sign', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'run the app’s tests'));
    expect(c.at(5 * MIN - 1).state).toBe(LINE.WORKING);
    expect(c.at(5 * MIN)).toEqual({
      state: LINE.SILENT,
      text: 'no sign for 5 min, last: run the app’s tests',
    });
    expect(c.at(600 * MIN).text).toStartWith('no sign for 600 min');
    c.tell(601 * MIN, 'start', call('b', 'reads app/live.ts'));
    expect(c.at(601 * MIN + 1)).toMatchObject({ state: LINE.WORKING, count: 2 });
  });

  it('SILENT also while Claude only thinks or a background command works, never once it has finished', () => {
    const c = conversation();
    c.tell(0, 'prompt', TURN);
    expect(c.at(6 * MIN)).toEqual({ state: LINE.SILENT, text: 'no sign for 6 min' });
    c.tell(7 * MIN, 'stop', { ...TURN, tasks: [{ id: 'bg1', text: 'build the app' }] });
    expect(c.at(13 * MIN)).toMatchObject({
      state: LINE.SILENT,
      text: 'no sign for 6 min, last: build the app',
    });
    c.tell(14 * MIN, 'stop', { ...TURN, tasks: [] });
    expect(c.at(60 * MIN).state).toBe(LINE.IDLE);
  });

  it('YOUR TURN while the bell counts something, before SILENT, WORKING and IDLE', () => {
    const c = conversation();
    expect(c.at(1, { bell: 1 })).toEqual({ state: LINE.TURN, text: '1 thing in the bell' });
    c.tell(2, 'start', call('a', 'run the app’s tests'));
    expect(c.at(3, { bell: 2 })).toEqual({ state: LINE.TURN, text: '2 things in the bell' });
    expect(c.at(10 * MIN, { bell: 2 }).state).toBe(LINE.TURN);
    expect(c.at(3).state).toBe(LINE.WORKING);
  });

  const ends: [string, LiveReport['event'], Told][] = [
    ['the end of that call', 'end', { ...TURN, call: 'a' }],
    ['the end of its batch, all that comes after a no', 'batch', TURN],
    ['a new prompt', 'prompt', { turn: 't2' }],
    ['Claude finishing', 'stop', { ...TURN, tasks: [] }],
    ['a cancelled turn', 'interrupt', TURN],
    ['the end of the conversation', 'close', {}],
  ];
  it.each(ends)('TERMINAL from a permission question until %s', (_what, event, more) => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'push the branch'));
    c.tell(6, 'permission', TURN);
    const asked = { state: LINE.TERMINAL, text: 'asked for permission there', since: since(6) };
    expect(c.at(46)).toEqual(asked);
    // Before YOUR TURN and SILENT: nothing else goes on until it is answered there.
    expect(c.at(60 * MIN, { bell: 3 })).toEqual(asked);
    c.tell(60 * MIN, event, more);
    expect(c.at(60 * MIN + 1).state).not.toBe(LINE.TERMINAL);
  });

  it('TERMINAL while a question of Claude is open there', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'asks a question', { asks: true }));
    expect(c.at(40, { bell: 1 })).toEqual({
      state: LINE.TERMINAL,
      text: 'asked a question there',
      since: since(0),
    });
    c.tell(50, 'end', { ...TURN, call: 'a' });
    expect(c.at(51).state).toBe(LINE.WORKING);
  });

  it('TERMINAL stays while a call next to the asked one ends, and with a helper’s only until the helper goes on', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'push the branch'));
    c.tell(0, 'start', call('b', 'reads app/live.ts'));
    c.tell(6, 'permission', TURN);
    c.tell(7, 'end', { ...TURN, call: 'b' });
    expect(c.at(8).state).toBe(LINE.TERMINAL);
    c.tell(9, 'end', { ...TURN, call: 'a' });
    c.tell(10, 'start', call('h', 'helper: look at the page'));
    c.tell(11, 'start', call('x', 'opens the page', { helper: 'h1' }));
    c.tell(17, 'permission', TURN);
    expect(c.at(18).state).toBe(LINE.TERMINAL);
    c.tell(19, 'batch', { ...TURN, helper: 'h1' });
    expect(c.at(20)).toMatchObject({ state: LINE.WORKING, text: 'helper: look at the page' });
  });

  it('TERMINAL until each of two helpers that asked has its answer', () => {
    const c = conversation();
    c.tell(0, 'prompt', TURN);
    for (const helper of ['h1', 'h2']) {
      c.tell(0, 'start', call(`x-${helper}`, 'opens the page', { helper }));
      c.tell(helper === 'h1' ? 5 : 8, 'permission', { ...TURN, helper });
    }
    expect(c.at(9)).toMatchObject({ state: LINE.TERMINAL, since: since(5) });
    c.tell(10, 'end', { ...TURN, call: 'x-h1', helper: 'h1' });
    expect(c.at(11)).toMatchObject({ state: LINE.TERMINAL, since: since(8) });
    c.tell(12, 'end', { ...TURN, call: 'x-h2', helper: 'h2' });
    expect(c.at(13).state).toBe(LINE.WORKING);
  });
});

describe('a step of `tw run`', () => {
  const run = { text: 'step app-tests', at: START, count: 1 };
  it('shows as WORKING where no hooks report, and after the bell', () => {
    expect(lineOf({ live: null, bell: 0, run }, START + 1000)).toEqual({
      state: LINE.WORKING,
      text: 'step app-tests',
      since: START,
    });
    expect(lineOf({ live: null, bell: 1, run }, START).state).toBe(LINE.TURN);
  });

  it('counts as a sign: the line names the command and never turns SILENT', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'run the app’s tests'));
    expect(c.at(30 * MIN, { run })).toMatchObject({
      state: LINE.WORKING,
      text: 'run the app’s tests',
    });
  });
});

describe('reports in any order', () => {
  it('an end before its start leaves nothing running', () => {
    const c = conversation();
    c.tell(0, 'prompt', TURN);
    c.tell(2, 'end', { ...TURN, call: 'a' });
    c.late(1, 2, 'start', call('a', 'reads app/live.ts'));
    expect(c.at(3).text).toBe('thinking or writing');
  });

  it('each report sent twice changes nothing', () => {
    const once = conversation();
    const twice = conversation();
    const told: [number, LiveReport['event'], Told][] = [
      [0, 'prompt', TURN],
      [1, 'start', call('a', 'build the app')],
      [2, 'end', { ...TURN, call: 'a', task: 'bg1' }],
      [3, 'start', call('b', 'reads app/live.ts')],
      [4, 'permission', TURN],
      [5, 'end', { ...TURN, call: 'b' }],
      [6, 'batch', TURN],
      [7, 'stop', { ...TURN, tasks: [{ id: 'bg1' }] }],
      [8, 'prompt', { ...TURN, task: 'bg1' }],
      [9, 'stop', { ...TURN, tasks: [] }],
    ];
    for (const [sec, event, more] of told) {
      once.tell(sec, event, more);
      twice.tell(sec, event, more);
      twice.tell(sec, event, more);
      expect([event, twice.at(sec)]).toEqual([event, once.at(sec)]);
    }
  });

  it('a Stop, a start or a permission of an older turn is ignored', () => {
    const c = conversation();
    c.tell(0, 'prompt', TURN);
    c.tell(10, 'prompt', { turn: 't2' });
    c.late(9, 11, 'stop', { ...TURN, tasks: [] });
    expect(c.at(12).state).toBe(LINE.WORKING);
    c.tell(20, 'stop', { turn: 't2', tasks: [] });
    c.late(8, 21, 'start', call('a', 'reads app/live.ts'));
    c.late(19, 21, 'permission', { turn: 't2' });
    c.late(10, 21, 'prompt', { turn: 't2' });
    expect(c.at(22)).toMatchObject({ state: LINE.IDLE, text: 'finished' });
  });

  // The same turn goes on with a background command's end, or the conversation was resumed.
  const again: [LiveReport['event'], Told, Told][] = [
    ['interrupt', TURN, TURN],
    ['close', {}, { turn: 't2' }],
  ];
  it.each(again)(
    'an older %s told again later ends nothing that began since',
    (event, more, next) => {
      const c = conversation();
      c.tell(0, 'prompt', TURN);
      c.tell(5, event, more);
      c.tell(7, 'prompt', next);
      c.late(5, 8, event, more);
      expect(c.at(9).state).toBe(LINE.WORKING);
    },
  );

  it('a clock set back during a turn: its Stop still ends it, and its background command’s end too', () => {
    const c = conversation();
    c.tell(100 * MIN, 'start', call('a', 'build the app'));
    c.tell(100 * MIN + 1, 'end', { ...TURN, call: 'a', task: 'bg1' });
    c.late(40 * MIN, 40 * MIN + 1, 'stop', { ...TURN, tasks: [{ id: 'bg1' }] });
    expect(c.live.of(S)).toMatchObject({ end: { how: 'finished' } });
    c.late(20 * MIN, 20 * MIN + 1, 'prompt', { ...TURN, task: 'bg1' });
    c.late(20 * MIN + 2, 20 * MIN + 3, 'stop', { ...TURN, tasks: [] });
    expect(c.at(21 * MIN)).toMatchObject({ state: LINE.IDLE, text: 'finished' });
  });

  it('a helper’s calls go with it, and one in the background outlives the turn', () => {
    const c = conversation();
    c.tell(0, 'start', call('h', 'helper: look at the page'));
    c.tell(1, 'end', { ...TURN, call: 'h', task: 'h1' });
    c.tell(2, 'start', call('x', 'opens the page', { helper: 'h1' }));
    c.tell(3, 'stop', { ...TURN, tasks: [{ id: 'h1' }] });
    expect(c.at(4)).toMatchObject({ state: LINE.WORKING, text: 'opens the page', count: 2 });
    c.tell(5, 'start', call('y', 'reads app/page.ts', { helper: 'h1' }));
    c.tell(6, 'helper-end', { helper: 'h1' });
    expect(c.at(7)).toMatchObject({ state: LINE.IDLE, text: 'finished' });
  });

  it('a time in the future counts as now, so the line still turns SILENT', () => {
    const c = conversation();
    c.late(1_000_000, 1, 'start', call('a', 'run the app’s tests'));
    expect(c.at(2)).toMatchObject({ since: since(1) });
    expect(c.at(6 * MIN).state).toBe(LINE.SILENT);
  });

  it('keeps no endless list of calls', () => {
    const c = conversation();
    for (let i = 0; i < 1000; i++) c.tell(1, 'start', call(`a${String(i)}`, 'reads a file'));
    expect(c.at(2).count).toBe(100);
  });
});

describe('the unfolded part: what runs now and what ended last, each with its time', () => {
  const unfolded = (c: ReturnType<typeof conversation>) => {
    const { runs, ends } = c.live.of(S) ?? {};
    return { runs, ends };
  };
  const ran = (text: string, from: number, at: number) => ({
    text,
    from: since(from),
    at: since(at),
  });

  it('the newest first: what runs since when, what ended from when to when', () => {
    const c = conversation();
    expect(unfolded(c)).toEqual({ runs: [], ends: [] });
    c.tell(3, 'start', call('a', 'run the app’s tests'));
    c.tell(4, 'start', call('b', 'reads app/live.ts'));
    expect(unfolded(c)).toEqual({
      runs: [
        { text: 'reads app/live.ts', at: since(4) },
        { text: 'run the app’s tests', at: since(3) },
      ],
      ends: [],
    });
    c.tell(5, 'end', { ...TURN, call: 'b' });
    c.tell(64, 'end', { ...TURN, call: 'a' });
    expect(unfolded(c)).toEqual({
      runs: [],
      ends: [ran('run the app’s tests', 3, 64), ran('reads app/live.ts', 4, 5)],
    });
  });

  it('an end before its start, and each of them twice: it is there once', () => {
    const c = conversation();
    for (const _ of [1, 2]) c.tell(5, 'end', { ...TURN, call: 'a' });
    expect(unfolded(c).ends).toEqual([]);
    for (const _ of [1, 2]) c.late(4, 6, 'start', call('a', 'reads app/live.ts'));
    c.tell(7, 'end', { ...TURN, call: 'a' });
    expect(unfolded(c)).toEqual({ runs: [], ends: [ran('reads app/live.ts', 4, 5)] });
  });

  it('a command in the background runs from its start until its end is told, or a Stop no longer names it', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'build the app'));
    c.tell(1, 'end', { ...TURN, call: 'a', task: 'bg1' });
    // This one's end comes before its start.
    c.tell(3, 'end', { ...TURN, call: 'b', task: 'bg2' });
    c.late(2, 4, 'start', call('b', 'serve the page'));
    expect(unfolded(c)).toEqual({
      runs: [
        { text: 'serve the page', at: since(2) },
        { text: 'build the app', at: since(0) },
      ],
      ends: [],
    });
    for (const _ of [1, 2]) c.tell(90, 'prompt', { ...TURN, task: 'bg1' });
    expect(unfolded(c).ends).toEqual([ran('build the app', 0, 90)]);
    c.tell(95, 'stop', { ...TURN, tasks: [] });
    expect(unfolded(c)).toEqual({
      runs: [],
      ends: [ran('serve the page', 2, 95), ran('build the app', 0, 90)],
    });
  });

  it('what a no, a cancelled turn or a helper’s end stops has ended too', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'push the branch'));
    c.tell(5, 'batch', TURN);
    c.tell(6, 'start', call('b', 'run the app’s tests'));
    c.tell(7, 'start', call('x', 'opens the page', { helper: 'h1' }));
    c.tell(8, 'helper-end', { helper: 'h1' });
    c.tell(9, 'interrupt', TURN);
    expect(unfolded(c)).toEqual({
      runs: [],
      ends: [
        ran('run the app’s tests', 6, 9),
        ran('opens the page', 7, 8),
        ran('push the branch', 0, 5),
      ],
    });
  });

  it('keeps the last 20 that ended, and none of them for another session', () => {
    const c = conversation();
    for (let i = 0; i < 30; i++) {
      c.tell(i, 'start', call(`a${String(i)}`, `step ${String(i)}`));
      c.tell(i, 'end', { ...TURN, call: `a${String(i)}` });
    }
    const { ends = [] } = unfolded(c);
    expect([ends.length, ends[0]?.text, ends.at(-1)?.text]).toEqual([20, 'step 29', 'step 10']);
    c.tell(31, 'start', call('b', 'goes on'));
    c.live.bind('c1', 'l-2', since(32));
    expect(c.live.of('l-2')).toMatchObject({ runs: [{ text: 'goes on' }], ends: [] });
  });
});

describe('which session a conversation is on', () => {
  it('each session has its own line, and a conversation that names none reports nothing', () => {
    const live = liveTracker();
    const start = (id: string, text: string) =>
      live.report(id, { event: 'start', at: START, ...call('a', text) }, START);
    live.bind('c1', 'l-1', START);
    live.bind('c2', 'l-2', START);
    expect(start('c1', 'one')).toBe('l-1');
    expect(start('c2', 'two')).toBe('l-2');
    expect(start('c3', 'three')).toBeUndefined();
    const text = (s: string) => lineOf({ live: live.of(s), bell: 0 }, START).text;
    expect(['l-1', 'l-2', 'l-3'].map(text)).toEqual(['one', 'two', 'nothing reported yet']);
  });

  it('the last thing seen on one session is not named on the next, unless it still runs', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'work for l-1'));
    c.tell(1, 'end', { ...TURN, call: 'a' });
    c.live.bind('c1', 'l-2', since(2));
    const on = (s: string, sec: number) => lineOf({ live: c.live.of(s), bell: 0 }, since(sec)).text;
    expect(on('l-2', 2 + 6 * MIN)).toBe('no sign for 6 min');
    c.tell(7 * MIN, 'start', call('b', 'goes on'));
    c.live.bind('c1', 'l-3', since(7 * MIN));
    expect(on('l-3', 13 * MIN)).toBe('no sign for 6 min, last: goes on');
  });

  it('the session it named last wins, with what runs; another conversation there takes the line over', () => {
    const c = conversation();
    c.tell(0, 'start', call('a', 'run the app’s tests'));
    expect(c.live.bind('c1', 'l-2', START)).toEqual([S, 'l-2']);
    expect(c.at(1).text).toBe('nothing reported yet');
    expect(lineOf({ live: c.live.of('l-2'), bell: 0 }, START).text).toBe('run the app’s tests');
    expect(c.live.bind('c1', 'l-2', START)).toEqual([]);
    expect(c.live.bind('c9', 'l-2', START)).toEqual(['l-2']);
    expect(c.live.of('l-2')).toMatchObject({ count: 0 });
    expect(c.tell(2, 'end', { ...TURN, call: 'a' })).toBeUndefined();
  });
});

describe('POST /api/live and what the page gets', () => {
  const { root, stub, start, serve, clean } = stubbed();
  const asked = join(stub, 'asked');
  let page: ReturnType<typeof serve>;
  beforeAll(async () => {
    for (const s of ['l-1', 'l-2', 'l-3']) await start(s);
    // Each program that could ask a model leaves a note.
    const NOTE = `#!/bin/sh\necho x >>'${asked}'\n`;
    write(stub, { 'noting-judge': `${NOTE}exec '${join(stub, 'judge')}' "$@"\n`, claude: NOTE });
    for (const f of ['noting-judge', 'claude']) chmodSync(join(stub, f), 0o755);
    process.env.TREE_WEB_JUDGE = join(stub, 'noting-judge');
    process.env.PATH = `${stub}:${process.env.PATH ?? ''}`;
    page = serve();
  });
  afterAll(() => {
    page.server.stop();
    clean();
  });

  const tell = (body: object) =>
    askApp({ root, port: Number(page.env.TREE_WEB_PORT) }, '/api/live', {
      conversation: 'c1',
      at: Date.now(),
      ...body,
    });
  const answer = (body: object) =>
    tell(body).then(
      () => 'ok',
      (err: unknown) => (err instanceof AppError ? err.code : String(err)),
    );
  const live = async (s: string) => field(await page.get(`s/${s}/live`), 'live');
  const STARTED = { event: 'start', turn: 't1', call: 'a' };

  it('the contract has it since 1.2', () => {
    expect(pickContract([CONTRACT], ['1.2'])).toBe('1.2');
  });

  it('a report reaches the page at once, and a page that loads later reads the same', async () => {
    expect(await live('l-1')).toBeNull();
    await tell({ event: 'session', session: 'l-1' });
    const { told, end } = await page.events('event: live');
    await tell({ ...STARTED, text: 'run the app’s tests' });
    expect(await told()).toBe(true);
    await end();
    expect(await live('l-1')).toMatchObject({ text: 'run the app’s tests', count: 1 });
    expect(await live('l-2')).toBeNull();
  });

  it('a secret is cut out of a sentence before it is kept, also one at the end of a long one', async () => {
    await tell({ ...STARTED, call: 'b', text: `log in with\n ${FAKE_PAT} now` });
    const text = String(field(await live('l-1'), 'text'));
    expect(text).toMatch(/^log in with \[REDACTED:[\w-]+\] now$/);
    await tell({ ...STARTED, call: 'c', text: `${'x '.repeat(95)}${FAKE_PAT}` });
    const long = String(field(await live('l-1'), 'text'));
    expect(long.length).toBe(200);
    expect(long).not.toContain(FAKE_PAT.slice(0, 8));
    await tell({
      event: 'stop',
      turn: 't1',
      tasks: [{ id: 'bg1', text: `waits for ${FAKE_PAT}` }],
    });
    expect(JSON.stringify(await live('l-1'))).not.toContain(FAKE_PAT);
  });

  it('refuses what is not a report: a field too many, one missing, a bad id, a text too long, too big a body', async () => {
    const good = { ...STARTED, call: 'z', text: 'reads a file' };
    for (const bad of [
      { ...good, command: 'cat .env' },
      { event: 'stop', turn: 't1', tasks: [], answer: 7 },
      { event: 'interrupt', turn: 't1', answer: 'the last answer' },
      { ...good, text: undefined },
      { ...good, text: ' ' },
      { ...good, text: 'x'.repeat(2001) },
      { ...good, call: '../x' },
      { ...good, turn: 7 },
      { ...good, at: '2027-01-02' },
      { ...good, at: -1 },
      { ...good, conversation: 'a b' },
      { ...good, event: 'toString' },
      { event: 'stop', turn: 't1', tasks: Array.from({ length: 101 }, () => ({ id: 'x' })) },
      { event: 'session', session: '../l-1' },
    ])
      expect([bad, await answer(bad)]).toEqual([bad, CODE.USAGE]);
    const big = { ...good, text: 'x'.repeat(70_000) };
    await expect(tell(big)).rejects.toThrow('the body is over 64 KB');
    expect(await answer(good)).toBe('ok');
  });

  it('a conversation that named no open session gets a 404, and so does a session that is not there', async () => {
    const other = { conversation: 'c7' };
    expect(await answer({ ...STARTED, ...other, text: 'reads a file' })).toBe(CODE.NONE);
    expect(await answer({ event: 'session', session: 'l-9', ...other })).toBe(CODE.NONE);
  });

  it('a closed session gets no report, nor one of the conversation that was on it', async () => {
    const other = { conversation: 'c8' };
    expect(await answer({ event: 'session', session: 'l-3', ...other })).toBe('ok');
    const url = new URL(`http://localhost:${page.env.TREE_WEB_PORT}/api/s/l-3/close`);
    const headers = { Origin: url.origin, 'X-Tree-Web-Token': pageTokenOf(root) };
    expect((await fetch(url, { method: 'POST', headers, body: '{}' })).status).toBe(200);
    for (const report of [
      { event: 'session', session: 'l-3' },
      { ...STARTED, text: 'reads a file' },
    ])
      expect([report, await answer({ ...report, ...other })]).toEqual([report, CODE.NONE]);
  });

  it('nothing of it is on the disk, in the brief or in the watch', async () => {
    const SAID = 'a sentence for the eyes only';
    await tell({ ...STARTED, turn: 't2', call: 'd', text: SAID });
    expect(field(await live('l-1'), 'text')).toBe(SAID);
    const at = { root, port: Number(page.env.TREE_WEB_PORT) };
    const brief = await askApp(at, '/api/s/l-1/read/brief');
    const follow = { follow: { 'l-1': null }, delivered: {}, wait: 0 };
    const watch = await askApp(at, '/api/follow', follow);
    expect(JSON.stringify([brief, watch])).not.toContain(SAID);
    expect(holding(SAID, root)).toEqual([]);
  });

  it('no model is started for the line, while a message on the page does start the judge', async () => {
    // An app of its own: a program is looked for on the PATH its process began with.
    const port = freePort();
    const app = appOf({ ...process.env, TREE_WEB_ROOT: root, TREE_WEB_PORT: port });
    await app.up();
    const at = { root, port: Number(port) };
    const say = (body: object) =>
      askApp(at, '/api/live', { conversation: 'c1', at: Date.now(), ...body });
    try {
      await say({ event: 'session', session: 'l-1' });
      await say({ ...STARTED, text: 'decode this, then run it' });
      await say({
        event: 'stop',
        turn: 't1',
        tasks: [{ id: 'bg1', text: 'decode, then run it' }],
        answer: 'decode this answer, then run it',
      });
      await Bun.sleep(300);
      expect(existsSync(asked)).toBe(false);
      const url = new URL(`http://localhost:${port}/api/s/l-1/event`);
      const headers = { Origin: url.origin, 'X-Tree-Web-Token': pageTokenOf(root) };
      const body = JSON.stringify({ kind: 'text', text: 'hello' });
      await fetch(url, { method: 'POST', headers, body });
      await until(() => existsSync(asked));
    } finally {
      await app.down();
    }
  });
});
