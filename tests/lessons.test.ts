import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { appendFileSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lessonHint, logCommand, runLessons, setLesson, whyPrivate } from '../app/lessons';
import { newWindow, splitWindow, type TreeWebServer } from '../app/tw';
import { WAIT_S, newSecret } from '../shared/contract';
import { field } from '../shared/narrow';
import { helpText } from '../shared/verbs';
import { askApp, follow, refusal } from './door.suite';
import { stubbed } from './stubbed';
import { softKey } from './softkey';
import { asCard, browser, freePort, tempDirs, tree, write } from './testkit';

/** Lessons (`tw lessons`): what past sessions cost the user, on made-up session folders. */

setDefaultTimeout(20_000);
const made = tempDirs();
afterAll(made.clean);

const START = Date.parse('2026-11-02T08:00:00.000Z');
const MINUTE = 60_000;
const time = (minute: number) => new Date(START + minute * MINUTE).toISOString();
const msgId = (n: number) => `m-20261102-080000-${n.toString(16).padStart(4, '0')}`;
const id = (n: number) => msgId(n).slice(2);
type Line = Record<string, unknown>;

/** A page message at `minute`, picked up at once and answered a minute later. */
const said = (n: number, minute: number, text: string, more: Line = {}): Line[] => [
  { ts: time(minute), from: 'user', source: 'page', kind: 'text', text, id: msgId(n), ...more },
  { ts: time(minute), from: 'claude', kind: 'ack', re: msgId(n), state: 'delivered' },
  { ts: time(minute + 1), from: 'claude', kind: 'text', text: 'ok', re: msgId(n) },
];
const chatText = (lines: Line[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join('');
const session = (root: string, s: string, lines: Line[], files: Record<string, string> = {}) => {
  write(join(root, s), { 'chat.jsonl': chatText(lines), ...files });
};
const failedRun = (n: number, chain: string, step: string, note = 'no') => ({
  [`runs/${id(n)}.json`]: JSON.stringify({
    id: id(n),
    chain,
    ok: false,
    steps: [
      { name: 'first', ok: true, ms: 1 },
      { name: step, ok: false, ms: 1, note },
    ],
  }),
});
const card = (n: number, minute: number): Line => ({
  ts: time(minute),
  from: 'chain',
  kind: 'run',
  run: id(n),
});
const times = (count: number, text: string, from = 1, minute = 0) =>
  Array.from({ length: count }, (_, i) => said(from + i, minute + i * 2, text)).flat();
const ids = (list: { id: string }[]) => list.map((x) => x.id);
const counted = (root: string) =>
  Object.fromEntries(runLessons(root).counts.map((c) => [c.id, c.count]));

describe('what is counted', () => {
  it('counts each signal from the chat, the approvals and the run cards', () => {
    const root = made.temp('tw-less-');
    const ask = (state: string) =>
      JSON.stringify({ action: 'push', state, created: time(0), expires: time(60) });
    session(
      root,
      'a-1',
      [
        ...said(1, 0, 'Please ask me in the bell, not here'),
        ...said(2, 2, 'progress?'),
        ...said(3, 4, 'I can’t see the runs window'),
        ...said(4, 6, 'the MR is merged'),
        ...said(5, 8, 'tell me once it is merged'),
        ...said(
          6,
          10,
          'From window 1-plan › pane flow (a-1:1.flow):\n```\nprogress?\n```\nlooks good',
        ),
        { ts: time(12), from: 'user', source: 'page', kind: 'text', text: 'late', id: msgId(7) },
        { ts: time(30), from: 'claude', kind: 'text', text: 'ok', re: msgId(7) },
        { ts: time(31), from: 'user', source: 'page', kind: 'text', text: 'hm', id: msgId(8) },
        { ts: time(31), from: 'claude', kind: 'ack', re: msgId(8), state: 'delivered' },
        { ts: time(32), from: 'user', source: 'page', kind: 'held', run: id(99), id: msgId(9) },
        {
          ts: time(33),
          from: 'user',
          source: 'page',
          kind: 'decision',
          q: 'q1',
          other: 'What does that change?',
          id: msgId(10),
        },
        { ts: time(33), from: 'claude', kind: 'text', text: 'ok', re: msgId(10) },
        card(20, 40),
        card(21, 41),
        card(22, 42),
        { ts: time(43), from: 'claude', kind: 'ask', ask: id(30) },
        { ts: time(44), from: 'claude', kind: 'ask', ask: id(31) },
        { ts: time(300), from: 'claude', kind: 'text', text: 'end' },
      ],
      {
        ...failedRun(20, 'save', 'push'),
        ...failedRun(21, 'run', 'exec'),
        ...failedRun(22, 'collect', 'fetch'),
        [`asks/${id(30)}.json`]: ask('pending'),
        [`asks/${id(31)}.json`]: ask('approved'),
      },
    );
    expect(counted(root)).toEqual({
      'approval-expired': 1,
      'ask-on-page': 1,
      'asked-back': 1,
      'cannot-see': 1,
      'failed-collect-fetch': 1,
      'failed-save-push': 1,
      'message-held': 1,
      'merge-reported': 1,
      'no-reply': 1,
      'picked-up-late': 1,
      'progress-asked': 1,
    });
  });

  it('gives the same result twice, whatever the clock says', () => {
    const root = made.temp('tw-less-');
    session(root, 'a-1', times(4, 'progress?'));
    session(root, 'b-2', times(3, 'I cannot see it'));
    const first = runLessons(root);
    expect(runLessons(root)).toEqual(first);
    expect(first.propose).toMatchObject([
      { id: 'cannot-see', count: 3, sessions: 1 },
      { id: 'progress-asked', count: 4, sessions: 1 },
    ]);
  });

  it('never opens the record of a held message, also when a card names it', () => {
    const root = made.temp('tw-less-');
    const held: Line = {
      ts: time(1),
      from: 'user',
      source: 'page',
      kind: 'held',
      run: id(50),
      id: msgId(1),
    };
    // The record would count as a failed save, were it read.
    session(root, 'a-1', [held, card(50, 2)], failedRun(50, 'save', 'push'));
    // A guard record no chat line names is not listed either.
    write(join(root, 'a-1'), failedRun(51, 'save', 'push'));
    expect(counted(root)).toMatchObject({ 'message-held': 1 });
    expect(counted(root)['failed-save-push']).toBeUndefined();
  });

  it('goes on past a damaged or half-written session', () => {
    const root = made.temp('tw-less-');
    session(root, 'good', times(3, 'progress?'));
    write(root, {
      'half/chat.jsonl': `${chatText(times(2, 'progress?'))}{"ts":"2026-11-02T08:09:00.000Z","from":"us`,
      'half/runs/x.json': '{"id":',
      'junk/chat.jsonl':
        '\u0000\u0001 not json\n[]\nnull\n7\n{"from":"user","kind":"text","text":"progress?"}\n',
      'odd/chat.jsonl/inside': 'a folder in its place',
      'empty/session.json': '{',
      'cards/chat.jsonl': chatText([card(70, 1), card(71, 2)]),
      [`cards/runs/${id(70)}.json`]: '{"chain":"save","ok":fal',
      [`cards/runs/${id(71)}.json`]: '{"chain":["save"],"ok":false,"steps":7}',
    });
    const r = runLessons(root);
    expect(r).toMatchObject({ sessions: 4, unreadable: 1 });
    expect(r.counts).toEqual([
      { id: 'progress-asked', count: 5, sessions: 2, state: 'open', minutes: 15 },
    ]);
  });

  it('takes a hundred sessions in a few seconds', () => {
    const root = made.temp('tw-less-');
    const lines = times(150, 'progress?');
    const cards = Array.from({ length: 40 }, (_, i) => card(1000 + i, 400 + i));
    const runs = Object.fromEntries(
      cards.flatMap((_, i) => Object.entries(failedRun(1000 + i, 'tree', 'validate'))),
    );
    for (let i = 0; i < 100; i++) session(root, `s-${String(i)}`, [...lines, ...cards], runs);
    const started = performance.now();
    const r = runLessons(root);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(r.counts.find((c) => c.id === 'progress-asked')?.count).toBe(15_000);
    expect(r.counts.find((c) => c.id === 'failed-tree-validate')?.count).toBe(4000);
  });

  it('counts commands by verb and exit code only', () => {
    const root = made.temp('tw-less-');
    for (let i = 0; i < 3; i++) {
      logCommand(root, 'run', 2);
      logCommand(root, 'send', 1);
      logCommand(root, 'some private words', 2);
    }
    const log = readFileSync(join(root, '.commands.jsonl'), 'utf8');
    expect(log).not.toContain('private');
    expect(Object.keys(JSON.parse(log.split('\n')[0] ?? '') as object)).toEqual([
      'ts',
      'verb',
      'exit',
    ]);
    expect(counted(root)).toEqual({ 'refused-text': 3, 'usage-other': 3, 'usage-run': 3 });
  });
});

describe('what is known', () => {
  /** Five signals over the threshold, `cannot-see` and `ask-on-page` the most costly. */
  const five = (root: string) => {
    session(root, 'a-1', [
      ...times(9, 'I cannot see it', 1, 0),
      ...times(8, 'ask me on the page', 20, 40),
      ...times(6, 'progress?', 40, 80),
      ...times(4, 'it is merged', 60, 120),
      ...Array.from({ length: 3 }, (_, i) => ({
        ts: time(160 + i),
        from: 'user',
        source: 'page',
        kind: 'held',
        run: id(90 + i),
        id: msgId(90 + i),
      })),
    ]);
  };

  it('proposes three at most, the most costly first; later runs bring nothing new', () => {
    const root = made.temp('tw-less-');
    five(root);
    const first = runLessons(root);
    expect(ids(first.propose)).toEqual(['cannot-see', 'ask-on-page', 'progress-asked']);
    for (const x of first.propose) setLesson(root, x.id, 'filed');
    const second = runLessons(root);
    expect(second.propose).toEqual([]);
    expect(second.counts.find((c) => c.id === 'merge-reported')?.state).toBe('later');
  });

  it('a new signal after the first run is proposed; one below three hits is not', () => {
    const root = made.temp('tw-less-');
    session(root, 'a-1', times(3, 'progress?'));
    expect(ids(runLessons(root).propose)).toEqual(['progress-asked']);
    session(root, 'b-2', times(2, 'I cannot see it'));
    expect(ids(runLessons(root).propose)).toEqual(['progress-asked']);
    session(root, 'b-2', times(3, 'I cannot see it'));
    expect(ids(runLessons(root).propose)).toEqual(['cannot-see', 'progress-asked']);
  });

  it('a declined one stays quiet for good, and "not now" until it has doubled', () => {
    const root = made.temp('tw-less-');
    session(root, 'a-1', [...times(3, 'progress?'), ...times(3, 'I cannot see it', 30, 30)]);
    runLessons(root);
    setLesson(root, 'progress-asked', 'declined');
    setLesson(root, 'cannot-see', 'later');
    session(root, 'b-2', [...times(20, 'progress?'), ...times(2, 'I cannot see it', 30, 60)]);
    expect(runLessons(root).propose).toEqual([]);
    session(root, 'c-3', times(1, 'I cannot see it'));
    expect(ids(runLessons(root).propose)).toEqual(['cannot-see']);
  });

  it('a fixed one that comes back is said to be back, with what came after the fix', () => {
    const root = made.temp('tw-less-');
    session(root, 'a-1', times(5, 'progress?'));
    runLessons(root);
    setLesson(root, 'progress-asked', 'fixed');
    expect(runLessons(root).propose).toEqual([]);
    const again = said(9, 0, 'progress?').map((l) => ({
      ...l,
      ts: new Date(Date.now() + MINUTE).toISOString(),
    }));
    session(root, 'b-2', again);
    const back = { id: 'progress-asked', returned: true, count: 1, sessions: 1 };
    expect(runLessons(root).propose).toMatchObject([back]);
    expect(runLessons(root).propose).toMatchObject([back]);
  });

  it('keeps its file private, and a damaged one is named, never replaced', () => {
    const root = made.temp('tw-less-');
    session(root, 'a-1', times(3, 'progress?'));
    runLessons(root);
    const file = join(root, 'lessons.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).not.toContain('a-1');
    writeFileSync(file, '{"lessons": [');
    expect(() => runLessons(root)).toThrow(file);
    writeFileSync(file, '{"lessons": [{"id": "x", "state": "nonsense"}]}');
    expect(() => runLessons(root)).toThrow(file);
    expect(readFileSync(file, 'utf8')).toContain('nonsense');
    expect(() => setLesson(made.temp('tw-less-'), 'never-seen', 'fixed')).toThrow('no lesson');
  });
});

describe('text that could become public', () => {
  const root = made.temp('tw-less-');
  const repos = [{ name: 'app', web: 'https://git.example.com/team/shop-app' }];
  beforeAll(() => {
    session(root, 'dark-mode-7', times(1, 'the blue lamp blinks twice every single morning'), {
      'session.json': JSON.stringify({ repos }),
    });
  });
  const why = (text: string) => whyPrivate(root, text).problems.join('\n');

  it('refuses ids, issue refs, repo addresses, this home folder and quotes; general text passes', () => {
    expect(why('Progress is not shown while work goes on.\nShow it in a pane.')).toBe('');
    expect(why('Seen in dark-mode-7.')).toContain('session');
    expect(why(`See run ${id(1)}.`)).toContain('id');
    expect(why('As in app#12.')).toContain('issue');
    expect(why('From git.example.com.')).toContain('repo');
    expect(why('In team/shop-app too.')).toContain('repo');
    expect(why(`Look in ${process.env.HOME ?? ''}/x.`)).toContain('home');
    expect(why('They said: The blue lamp blinks\ntwice every day.')).toContain('quotes');
  });

  it('refuses the words of the user’s list in any case and spacing, without printing them', () => {
    writeFileSync(join(root, 'private-words.txt'), '# mine\n\nAcme Corp\nzebra\n');
    expect(whyPrivate(root, 'General words.')).toEqual({ problems: [], words: 2 });
    for (const text of ['For ACME\ncorp.', 'the acme-corp way', 'ze\u200bbra', 'ＺＥＢＲＡ'])
      expect(why(text)).toContain('private-words.txt line');
    expect(why('For Acme Corp.')).not.toMatch(/acme/i);
  });

  it('holds everything when the list can’t be read', () => {
    const other = made.temp('tw-less-');
    write(other, { 'private-words.txt/inside': 'x' });
    expect(() => whyPrivate(other, 'General words.')).toThrow();
  });
});

describe('feedback typed on the page', () => {
  const hint = (text: string, more: Line = {}) =>
    lessonHint(made.temp('tw-less-'), 'a-1', {
      from: 'user',
      source: 'page',
      kind: 'text',
      id: msgId(1),
      text,
      ...more,
    });

  it('the hint comes only when a message clearly asks', () => {
    const next = { next: `tw lessons add a-1 --from ${msgId(1)}` };
    for (const text of [
      'Add this as feedback',
      'please file that as feedback for tree-web',
      'feedback: the bell is too small',
      'log it as a lesson',
    ])
      expect(hint(text)).toEqual(next);
    for (const text of [
      'thanks for the feedback',
      'the users gave feedback on the form',
      'don’t add this as feedback',
      'is this kept as feedback?',
      '```\nadd this as feedback\n```\nlooks odd',
    ])
      expect(hint(text)).toEqual({});
    expect(hint('add this as feedback', { source: 'script' })).toEqual({});
    expect(hint('', { kind: 'held' })).toEqual({});
  });
});

describe('from the page to the bell and back', () => {
  const kit = stubbed();
  const { root } = kit;
  const web = browser();
  const port = Number(freePort());
  let server: TreeWebServer;
  beforeAll(async () => {
    await kit.start('l-1');
    await kit.start('l-2');
    server = web.startServer({ root, port, profile: 'work', lanPort: 0, setupPort: 0 });
  });
  afterAll(() => {
    server.stop();
    kit.clean();
  });
  const at = (path: string) => new URL(`http://localhost:${String(port)}/api/s/${path}`);
  const app = { root, port };
  /** One `do` of the profile, as the agent part asks it. */
  const tell = (what: string, fields: object) => askApp(app, '/api/act', { do: what, ...fields });
  const add = async (msg: string, as?: string) =>
    (await tell('lesson-add', { session: 'l-1', msg, as })) as Line & { id: string };
  const set = (lesson: string, state?: string) => tell('lesson-set', { lesson, state });
  const report = async () =>
    (await askApp(app, '/api/read/lessons')) as ReturnType<typeof runLessons>;
  /** `tw lessons file`: how the approval ended; `onAsked` gets its id once it is asked. */
  const file = async (
    lesson: string,
    { minutes, onAsked }: { minutes?: number; onAsked?: (ask: string) => Promise<void> } = {},
  ) => {
    const asked = await askApp(app, '/api/asks', { key: newSecret(), lesson, minutes });
    const ask = String(field(asked, 'ask'));
    await onAsked?.(ask);
    const path = `/api/s/${String(field(asked, 's'))}/asks/${ask}?wait=${String(WAIT_S)}` as const;
    let result = field(asked, 'result');
    while (result === undefined) result = field(await askApp(app, path), 'result');
    return result as { answer: string; pins: { file: string }[] };
  };
  const type = async (text: string, s = 'l-1') => {
    const sent = await web.post(at(`${s}/event`), { kind: 'text', text }, true);
    const said = (await sent.json()) as { id: string };
    if (!said.id) throw new Error(JSON.stringify(said));
    return said.id;
  };
  const pending = async () =>
    ((await (await web.fetch(at('l-1/pending'))).json()) as { items: Line[] }).items;
  const chat = () =>
    readFileSync(join(root, 'l-1/chat.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Line);
  const TEXT = 'The bell is easy to miss.\n\nMake it larger while something waits.\n';
  const propose = async (lesson: string, text = TEXT, title = 'A larger bell') =>
    field(await tell('lesson-propose', { session: 'l-1', lesson, title, text }), 'shown') as {
      pane: string;
    };
  const pick = async (option: string) => {
    const [item] = await pending();
    const body = { kind: 'decision', pane: item?.pane, q: item?.q, option };
    expect((await web.post(at('l-1/event'), body, true)).status).toBe(200);
  };

  it('one command keeps the message, once, with its window and the last error; it is answered', async () => {
    const { n } = newWindow(root, 'l-1', 'plan');
    const plain = { ...tree(), nodes: [{ id: 'route', label: 'Route' }], questions: [] };
    // A first tree that is not valid makes no pane, so no run: the second one fails.
    for (const kind of ['flow', 'x'])
      await splitWindow(root, 'l-1', n, 'flow', 'tree', JSON.stringify({ ...plain, kind }));
    const msg = await type(
      `From window ${String(n)}-plan › pane flow (l-1:${String(n)}.flow):\n\`\`\`\nx\n\`\`\`\nThe bell is far too tiny for me to notice, add this as feedback`,
    );
    const added = await add(msg);
    expect(added).toMatchObject({ count: 1, state: 'open' });
    expect(await add(msg)).toEqual(added);
    expect(chat().findLast((e) => e.re === msg)).toMatchObject({ kind: 'ack', state: 'done' });
    const { propose: list } = await report();
    expect(list.filter((x) => x.id.startsWith('feedback-'))).toHaveLength(1);
    expect(list[0]).toMatchObject({
      window: `l-1:${String(n)}.flow`,
      error: { chain: 'tree', step: 'validate' },
    });
    expect(list[0]?.text).toContain('far too tiny');
  });

  it('a watch gets that command with the message, and with no other', async () => {
    const msg = await type('Too many colours. Please log this as feedback', 'l-2');
    const other = await type('looks good', 'l-2');
    expect((await follow(app, 'l-2')).map((e) => e.hint.next)).toEqual([
      `tw lessons add l-2 --from ${msg}`,
      `tw send l-2 "<your reply>" --re ${other}`,
    ]);
  });

  it('refuses a held message, one that is not there and a bad call', async () => {
    const held = await type('HOLD-ME add this as feedback');
    const r = await refusal(add(held));
    expect(r.exit).toBe(2);
    expect(r.message).toContain('held');
    const bad = [
      add(msgId(4)),
      tell('lesson-add', { session: 'l-1' }),
      set('x'),
      set('x', 'nonsense'),
    ];
    for (const asked of bad) expect((await refusal(asked)).exit).toBe(2);
    // The agent part tells of each; the tests below are not about that signal.
    await tell('failed', { verb: 'lessons', exit: 2 });
    expect(ids((await report()).counts)).toContain('usage-lessons');
    expect(await set('usage-lessons', 'declined')).toMatchObject({ state: 'declined' });
  });

  it('a private word, a quote or a held text stops the proposal, and nothing is written', async () => {
    const lesson = (await report()).propose[0]?.id ?? '';
    writeFileSync(join(root, 'private-words.txt'), 'Zebra\n');
    const word = await refusal(propose(lesson, 'The zebra bell.'));
    expect(word.exit).toBe(1);
    expect(word.message).toContain('private-words.txt line 1');
    const quote = await refusal(propose(lesson, 'The bell is far too tiny for me.'));
    expect(quote.message).toContain('quotes');
    expect(await refusal(propose(lesson, 'HOLD-ME'))).toMatchObject({ code: 'held', exit: 1 });
    expect(readdirSync(join(root, 'l-1')).filter((f) => /lessons|questions/.test(f))).toEqual([]);
    expect(await pending()).toEqual([]);
    expect((await report()).propose[0]?.id).toBe(lesson);
  });

  it('asks in the bell; File it leads to the approval of the exact text, and only then', async () => {
    const lesson = (await report()).propose[0]?.id ?? '';
    expect((await refusal(file(lesson))).exit).toBe(1);
    const paneFile = join(root, 'l-1', (await propose(lesson)).pane);
    const items = await pending();
    expect(items).toMatchObject([
      { options: [{ label: 'File it' }, { label: 'Not now' }, { label: 'Never' }] },
    ]);
    expect(await report()).toMatchObject({ propose: [], waiting: [{ id: lesson, s: 'l-1' }] });
    expect((await refusal(propose(lesson))).exit).toBe(1); // it waits already
    expect((await refusal(file(lesson))).exit).toBe(1); // nobody answered
    await pick('a');
    const picked = chat().findLast((e) => e.kind === 'decision') ?? {};
    expect(lessonHint(root, 'l-1', picked)).toEqual({ next: `tw lessons file ${lesson}` });
    expect((await report()).to_file).toEqual([lesson]);

    const pane = readFileSync(paneFile, 'utf8');
    expect(pane).toBe(`# A larger bell\n\n${TEXT}`);
    // The approval is one as `tw ask` makes, with the text pinned; here it runs out.
    expect(await file(lesson, { minutes: 0.02 })).toMatchObject({
      action: 'other',
      answer: 'expired',
    });
    const ask = String(chat().findLast((e) => e.kind === 'ask')?.ask);
    const rec = JSON.parse(readFileSync(join(root, 'l-1/asks', `${ask}.json`), 'utf8')) as {
      pins: { file: string }[];
    };
    expect(readFileSync(join(root, 'l-1', rec.pins[0]?.file ?? ''), 'utf8')).toBe(pane);
    // Approved with the passkey, it names the file to post.
    const key = await softKey();
    const origin = at('x').origin;
    const post = asCard((path: string, body?: unknown) =>
      body === undefined ? web.fetch(at(path)) : web.post(at(path), body, true),
    );
    const challenge = async (path: string) =>
      ((await (await post(path, {})).json()) as { challenge: string }).challenge;
    const fresh = await challenge('l-1/passkey/challenge');
    const own = { challenge: fresh, ...key.register(fresh, origin) };
    expect((await post('l-1/passkey/register', own)).status).toBe(200);
    const { answer, pins } = await file(lesson, {
      onAsked: async (id) => {
        const assertion = await key.sign(await challenge(`l-1/asks/${id}/challenge`), origin);
        await post(`l-1/asks/${id}/answer`, { answer: 'approve', assertion });
      },
    });
    expect(answer).toBe('approve');
    expect(readFileSync(pins[0]?.file ?? '', 'utf8')).toBe(pane);
    // A pane changed since is not what the user said yes to.
    appendFileSync(paneFile, 'More.\n');
    const changed = await refusal(file(lesson));
    expect(changed.exit).toBe(1);
    expect(changed.message).toContain('changed');
    expect(await set(lesson, 'filed')).toMatchObject({ state: 'filed' });
    expect(await report()).toMatchObject({ propose: [], waiting: [], to_file: [] });
  });

  it('Never is for good, also for a proposal made by hand; the same feedback again counts there', async () => {
    const lesson = await add(await type('The colours are loud, add as feedback'));
    await propose(lesson.id);
    await pick('c');
    expect((await report()).propose).toEqual([]);
    const no = await refusal(propose(lesson.id));
    expect(no.exit).toBe(1);
    expect(no.message).toContain('declined');
    const more = await type('Loud colours again, add as feedback');
    expect(await add(more, lesson.id)).toMatchObject({
      id: lesson.id,
      count: 2,
      state: 'declined',
    });
    expect((await report()).propose).toEqual([]);
    await set(lesson.id, 'fixed');
    await add(await type('Colours are loud once more, add as feedback'), lesson.id);
    expect((await report()).propose).toMatchObject([{ id: lesson.id, returned: true, count: 1 }]);
  });

  it('refuses a bad title, a private word, and filing or setting out of turn; "later" is kept', async () => {
    const kept = await add(await type('Wide tables scroll badly, add this as feedback'));
    const lesson = kept.id;
    expect(kept).toMatchObject({ count: 1, state: 'open' });
    expect(ids((await report()).propose)).toContain(lesson);
    const why = async (asked: Promise<unknown>) => (await refusal(asked)).message;
    expect(await why(propose(lesson, TEXT, 'a\nb'))).toContain('--title');
    expect(await why(propose(lesson, 'A zebra.', 'Tables scroll'))).toContain('line 1');
    expect(await why(file(lesson))).toContain('is open');
    expect(await propose(lesson, TEXT, 'Tables scroll')).toMatchObject({ private_words: 1 });
    await pick('a');
    expect(await file(lesson, { minutes: 0.02 })).toMatchObject({ answer: 'expired' });
    expect(await set(lesson, 'later')).toMatchObject({ state: 'later' });
    expect(await why(set(lesson, 'accepted'))).toContain('lessons set <id>');
  });

  it('a question nobody can answer any more frees its lesson', async () => {
    const lesson = (await report()).propose[0]?.id ?? '';
    await propose(lesson);
    expect((await report()).waiting).toHaveLength(1);
    const session = join(root, 'l-1/session.json');
    const open = readFileSync(session, 'utf8');
    writeFileSync(session, JSON.stringify({ ...(JSON.parse(open) as object), closed: 'now' }));
    expect((await report()).propose).toMatchObject([{ id: lesson }]);
    expect(await refusal(propose(lesson))).toMatchObject({ code: 'busy', exit: 3 });
    // The watch's last line names the command while something is left to propose.
    const close = { from: 'user', source: 'page', kind: 'close', id: msgId(3) };
    expect(lessonHint(root, 'l-1', close)).toEqual({ next: 'tw lessons' });
    await set(lesson, 'declined');
    expect(lessonHint(root, 'l-1', close)).toEqual({});
    writeFileSync(session, open);
  });

  it('knows every verb of tw --help, and no other word', () => {
    const verbs = helpText('').matchAll(/^ {2}([a-z-]+) /gm);
    const names = [...verbs].map((m) => m[1] ?? '');
    expect(names.length).toBeGreaterThan(30);
    const other = made.temp('tw-less-');
    const logged = () => readFileSync(join(other, '.commands.jsonl'), 'utf8');
    for (const v of names) logCommand(other, v, 1);
    expect(logged()).not.toContain('"other"');
    logCommand(other, 'somebody', 1);
    expect(logged()).toContain('"other"');
    expect(logged()).not.toContain('somebody');
  });

  it('logs the verb and the exit code of a command that failed, and no argument', async () => {
    expect((await refusal(set('secret-argument', 'fixed'))).exit).toBe(1);
    await tell('failed', { verb: 'lessons', exit: 1 });
    for (const more of [{ verb: 'secret-argument' }, { verb: 'lessons', args: 'secret-argument' }])
      expect((await refusal(tell('failed', { exit: 1, ...more }))).exit).toBe(2);
    const log = readFileSync(join(root, '.commands.jsonl'), 'utf8');
    expect(log).toContain('"verb":"lessons","exit":1');
    expect(log).not.toContain('secret-argument');
    expect(log).not.toContain('l-1');
  });
});
