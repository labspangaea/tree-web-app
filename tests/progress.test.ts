import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { progressHint, progressLine, progressList, readProgress, withItem } from '../app/progress';
import type { ProgressItem } from '../shared/wire';
import { brief, newWindow, setProgress, splitWindow } from '../app/tw';
import { field } from '../shared/narrow';
import { addStep, askApp, follow, refusal, runStep } from './door.suite';
import { stubbed } from './stubbed';

/** What the work consists of: `tw progress`, and who reads it (the page, tw brief, tw watch). */

setDefaultTimeout(20_000);
const { root, start, serve, clean } = stubbed();
const page = serve();
beforeAll(async () => {
  await Promise.all(['p-1', 'p-2', 'p-3'].map(start));
});
afterAll(() => {
  page.server.stop();
  clean();
});

const at = { root, port: Number(page.env.TREE_WEB_PORT) };
/** `tw progress <s> <items…> <state>`: the line it answers. */
const set = async (s: string, names: string[], state: string, note?: string) => {
  const body = { do: 'progress', items: names, state, ...(note === undefined ? {} : { note }) };
  return field(await askApp(at, `/api/s/${s}/act`, body), 'line');
};
const text = async (s: string, what: 'progress' | 'brief') =>
  field(await askApp(at, `/api/s/${s}/read/${what}`), 'text');
const items = (s: string) => readProgress(root, s);
interface Win {
  id: string;
  n: number;
  name: string;
  virtual?: true;
  items?: ProgressItem[];
}
const windows = async (s: string) => (await page.get(`s/${s}/windows`)) as Win[];

describe('an item', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 10, 1, 10, min)).toISOString();
  it('keeps when it was started, and its note only while its status stays', () => {
    let list = withItem([], 'Write  the parser', { status: 'todo', note: 'after the review' });
    list = withItem(list, 'write the parser', { status: 'doing', now: at(0) });
    expect(list).toEqual([{ item: 'Write  the parser', status: 'doing', started: at(0) }]);
    list = withItem(list, '1', { status: 'doing', note: '2 of 5 files', now: at(5) });
    list = withItem(list, '1', { status: 'doing', now: at(6) });
    expect(list[0]).toMatchObject({ started: at(0), note: '2 of 5 files' });
    expect(withItem(list, '1', { status: 'doing', note: '' })[0]).not.toHaveProperty('note');
    list = withItem(list, '1', { status: 'done', now: at(12) });
    expect(list[0]).toEqual({
      item: 'Write  the parser',
      status: 'done',
      started: at(0),
      ended: at(12),
    });
    expect(withItem(list, '1', { status: 'done', now: at(20) })[0]?.ended).toBe(at(12));
    expect(withItem(list, '1', { status: 'todo' })[0]).not.toHaveProperty('started');
    expect(withItem(list, '1', { status: 'drop' })).toEqual([]);
  });

  it('the line says how many are done, what is doing and for how long, and what is next', () => {
    const list: ProgressItem[] = [
      { item: 'Read', status: 'done' },
      { item: 'Write', status: 'doing', started: at(0) },
      { item: 'Check', status: 'todo' },
    ];
    expect(progressLine(list, Date.parse(at(12)))).toBe(
      '1 of 3 done · doing: 2 Write (12 min) · next: 3 Check',
    );
    expect(progressLine([])).toBe('no items yet');
    expect(progressList([{ item: 'Read', status: 'todo', note: 'first' }])).toBe(
      '1 Read: todo (first)\n0 of 1 done · next: 1 Read',
    );
  });

  it('the hint is there until something is doing', async () => {
    await start('p-4');
    expect(progressHint(root, 'p-4').progress).toBe('tw progress p-4 "<what you do now>" doing');
    const doing: ProgressItem[] = [{ item: 'Read', status: 'doing' }];
    writeFileSync(join(root, 'p-4', 'progress.json'), JSON.stringify(doing));
    expect(progressHint(root, 'p-4')).toEqual({});
  });
});

describe('the list the agent part keeps', () => {
  it('sets several at once, then one by its number, and the page and brief show it', async () => {
    const all = ['Read the code', 'Write the parser', 'Check the page'];
    expect(await set('p-1', all, 'todo')).toBe('0 of 3 done · next: 1 Read the code');
    // No judge for what the list already holds: this one would refuse everything.
    const judge = process.env.TREE_WEB_JUDGE;
    process.env.TREE_WEB_JUDGE = '/nonexistent';
    try {
      expect(await set('p-1', ['1'], 'done')).toContain('1 of 3 done');
    } finally {
      process.env.TREE_WEB_JUDGE = judge;
    }
    expect(await set('p-1', ['2'], 'doing', '2 of 5 files')).toBe(
      '1 of 3 done · doing: 2 Write the parser · next: 3 Check the page',
    );
    expect(await text('p-1', 'progress')).toContain(
      '2 Write the parser: doing (2 of 5 files)\n3 Check the page: todo',
    );
    expect(await text('p-1', 'brief')).toContain(
      'progress: 1 of 3 done · doing: 2 Write the parser',
    );
    const [first] = await windows('p-1');
    expect(first).toMatchObject({ id: 'progress', virtual: true, items: items('p-1') });
    expect(first?.items?.map((x) => x.status)).toEqual(['done', 'doing', 'todo']);
  });

  it('two at once both land, and the guard reads a new text before it is written', async () => {
    const names = ['A', 'B', 'C', 'D'];
    await Promise.all(names.map((x) => set('p-2', [x], 'doing')));
    expect(
      items('p-2')
        .map((x) => x.item)
        .sort(),
    ).toEqual(names);
    const held = await refusal(set('p-2', ['A'], 'doing', 'HOLD-ME'));
    expect(held.exit).toBe(1);
    expect(held.message).toContain('held by the guard');
    expect((await refusal(set('p-2', ['E', 'HOLD-ME'], 'todo'))).exit).toBe(1);
    expect(items('p-2')).toHaveLength(4);
    expect(await set('p-2', ['b', 'C', 'D'], 'drop')).toBe('0 of 1 done · doing: 1 A');
  });

  it('keeps an item and its note, renames none, and is in the brief', async () => {
    await start('p-9');
    const set = (words: string[], to: string, note?: string) =>
      setProgress(root, 'p-9', words, to, note);
    expect(await set(['Read the code', 'Fix it'], 'todo')).toBe(
      '0 of 2 done · next: 1 Read the code',
    );
    expect(await set(['1'], 'doing', 'the parser')).toBe(
      '0 of 2 done · doing: 1 Read the code · next: 2 Fix it',
    );
    expect(readProgress(root, 'p-9')[0]).toMatchObject({
      item: 'Read the code',
      note: 'the parser',
    });
    expect(brief(root, 'p-9')).toContain('progress: 0 of 2 done · doing: 1 Read the code');
    expect(await set(['Fix it'], 'drop')).toBe('0 of 1 done · doing: 1 Read the code');
    await expect(set(['Unknown'], 'drop')).rejects.toThrow('no item "Unknown"');
    await expect(set(['1'], 'drop', 'why')).rejects.toThrow('drop takes no --note');
    await expect(set(['1', 'x'], 'done', 'n')).rejects.toThrow('--note is for one item');
  });

  it('says what it takes', async () => {
    const usage = 'progress <s> "<item>"...';
    const bad = [
      [{ items: ['Read the code'], state: 'started' }, `${usage} todo|doing|done|drop`],
      [{ items: [], state: 'todo' }, usage],
      [{ items: ['A', 'B'], state: 'done', note: 'x' }, '--note is for one item'],
      [{ items: ['two\nlines'], state: 'todo' }, 'one line each'],
      [{ items: ['Never listed'], state: 'drop' }, 'no item "Never listed"'],
      [{ items: ['9'], state: 'done' }, 'no item 9: '],
      [{ items: ['9'], state: 'done' }, 'tw progress <s> lists them'],
    ] as const;
    for (const [body, why] of bad) {
      const said = await refusal(askApp(at, '/api/s/p-1/act', { do: 'progress', ...body }));
      expect(said.exit).toBeGreaterThan(0);
      expect(said.message).toContain(why);
    }
  });
});

describe('the windows every session has', () => {
  it('progress and runs are there before anything ran, and the first run makes that window', async () => {
    const before = await windows('p-3');
    expect(before.map((w) => w.name)).toEqual(['progress', 'issue', 'runs', 'changes']);
    expect(before[2]).toMatchObject({ id: '2-runs', virtual: true });
    expect(before[0]?.items).toEqual([]);
    await addStep(root, 'p-3', 'app:hello=echo hello');
    await runStep(root, 'p-3', 'hello');
    const after = await windows('p-3');
    expect(after.map((w) => w.id)).toEqual(['progress', '1-issue', '2-runs', '9-changes']);
    expect(after[2]).not.toHaveProperty('virtual');
  });

  it('progress is window 0, which no pane goes into; the issue is 1', async () => {
    expect((await windows('p-3')).map((w) => w.n)).toEqual([0, 1, 2, 9]);
    expect(brief(root, 'p-3')).toContain('windows: 1-issue: issue (md) · 2-runs');
    await expect(splitWindow(root, 'p-3', 0, 'x', 'md', '# x\n')).rejects.toThrow(
      'window 0 of session p-3 is progress, which takes no panes',
    );
  });

  it('a session whose issue is window 0 keeps its numbers, and progress has none', async () => {
    const ids = async () => (await windows('p-4')).map((w) => `${String(w.n)} ${w.id}`);
    await start('p-4');
    renameSync(join(root, 'p-4', '1-issue'), join(root, 'p-4', '0-issue')); // as it was made before
    expect(await ids()).toEqual(['-1 progress', '0 0-issue', '1 1-runs', '9 9-changes']);
    expect(newWindow(root, 'p-4', 'plan')).toEqual({ id: '1-plan', n: 1 });
    await start('p-4'); // collected again
    const kept = ['-1 progress', '0 0-issue', '1 1-plan', '2 2-runs', '9 9-changes'];
    expect(await ids()).toEqual(kept);
    expect(brief(root, 'p-4')).toContain('windows: 0-issue: issue (md) · 1-plan');
    // Its issue window killed: window 1 still says how it is numbered.
    rmSync(join(root, 'p-4', '0-issue'), { recursive: true });
    expect(await ids()).toEqual(kept.filter((w) => w !== '0 0-issue'));
    await start('p-4');
    expect(await ids()).toEqual(kept);
  });

  it('a file that is no list reads as an empty one', () => {
    writeFileSync(join(root, 'p-3', 'progress.json'), '{"item": 1}');
    expect(items('p-3')).toEqual([]);
    writeFileSync(join(root, 'p-3', 'progress.json'), '[]');
    expect(readFileSync(join(root, 'p-3', 'progress.json'), 'utf8')).toBe('[]');
  });
});

describe('what a watch gets', () => {
  it('names the command with a message while nothing is doing, and not once something is', async () => {
    const typed = { ts: '2026-11-01T10:00:00.000Z', from: 'user', kind: 'text', text: 'Hello' };
    for (const [s, id] of [
      ['p-1', 'm-20261101-100000-aaaa'],
      ['p-3', 'm-20261101-100000-bbbb'],
    ] as const)
      appendFileSync(join(root, s, 'chat.jsonl'), `${JSON.stringify({ ...typed, id })}\n`);
    const [first, third] = await follow(at, 'p-1', 'p-3');
    expect(first).toMatchObject({ s: 'p-1', line: { text: 'Hello' } });
    expect(first?.hint).not.toHaveProperty('progress'); // `Write the parser` is doing
    expect(third).toMatchObject({
      s: 'p-3',
      hint: {
        progress: expect.stringContaining('tw progress p-3 "<what you do now>" doing') as unknown,
      },
    });
  });
});
