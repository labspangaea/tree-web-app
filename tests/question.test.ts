import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openAsk, brief, newWindow, question, splitWindow, type TreeWebServer } from '../app/tw';
import { newSecret } from '../shared/contract';
import { field } from '../shared/narrow';
import { askApp, follow, refusal } from './door.suite';
import { stubbed } from './stubbed';
import { asTw, browser, freePort, git, tree, write } from './testkit';

/** Questions to the user: asked, decided with a new option, asked again, and why a question matters. */

setDefaultTimeout(20_000);
const { dirs, root, repo, start, clean } = stubbed();
const port = Number(freePort());
const web = browser();
let server: TreeWebServer;
beforeAll(async () => {
  for (const s of ['q-1', 'q-2']) await start(s);
  server = web.startServer({ root, port, profile: 'work', lanPort: 0, setupPort: 0 });
});
afterAll(() => {
  server.stop();
  clean();
});

interface Pending {
  items: {
    q: string;
    text: string;
    context?: string;
    pane: string;
    options: { id: string; label: string; recommended?: true }[];
  }[];
}
const at = (path: string) => new URL(`http://localhost:${String(port)}/api/s/${path}`);
const pending = async (s: string) =>
  ((await (await web.fetch(at(`${s}/pending`))).json()) as Pending).items;
const read = (s: string, path: string) => readFileSync(join(root, s, path), 'utf8');
const chat = (s: string) =>
  read(s, 'chat.jsonl')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe('why a question matters (context)', () => {
  it('shows in the tree and the bell, and the chain says when it is missing', async () => {
    const { n } = newWindow(root, 'q-1', 'plan');
    const bare = await splitWindow(root, 'q-1', n, 'flow', 'tree', JSON.stringify(tree()));
    expect(bare.run?.steps.find((x) => x.name === 'pane')?.note).toContain('▲ no context for q1');
    const said = tree();
    said.questions[0]!.context = 'Crew loses the page under a.';
    const full = await splitWindow(root, 'q-1', n, 'flow', 'tree', JSON.stringify(said));
    expect(full.run?.steps.find((x) => x.name === 'pane')?.note).toBeUndefined();
    expect((full.run?.output as { ascii: string }).ascii).toContain('Crew loses the page under a.');
    expect((await pending('q-1'))[0]?.context).toBe('Crew loses the page under a.');
  });
});

const ASK = {
  options: [
    { id: 'a', label: 'Keep it' },
    { id: 'b', label: 'Drop it' },
  ],
  recommend: 'b',
};
const agent = (path: `/${string}`, body?: object) => askApp({ root, port }, path, body);
/** One `do` of the agent part, asked from the app that runs. */
const act = (s: string, what: string, body: object) =>
  agent(`/api/s/${s}/act`, { do: what, ...body });
const asks = (s: string, text: string, more: object = {}) =>
  act(s, 'question', { text, ...ASK, ...more });
const followed = (s: string) => follow({ root, port }, s);

describe('a question the agent part asks', () => {
  it('makes one item in the bell; the pick reaches the agent part with its label', async () => {
    const asked = await asks('q-2', 'Keep the old route?', { context: 'Old links break.' });
    expect(asked).toMatchObject({ run: { ok: true, needs_summary: false } });
    const items = await pending('q-2');
    expect(items).toMatchObject([
      // No tree lines: its node only repeats the number.
      { q: 'q1', text: 'Keep the old route?', context: 'Old links break.', lines: [] },
    ]);
    const { pane } = items[0]!;
    const picked = { kind: 'decision', pane, q: 'q1', option: 'b' };
    expect((await web.post(at('q-2/event'), picked, true)).status).toBe(200);
    expect(await pending('q-2')).toEqual([]);
    expect(await asks('q-2', 'And the new one?')).toMatchObject({ run: { ok: true } });
    expect(await pending('q-2')).toMatchObject([{ q: 'q2', pane }]);
    const words = { kind: 'decision', pane, q: 'q2', other: 'Only after May' };
    expect((await web.post(at('q-2/event'), words, true)).status).toBe(200);

    const events = await followed('q-2');
    expect(events).toMatchObject([
      { line: { option: 'b' }, hint: { question: 'Keep the old route?', label: 'Drop it' } },
      { line: { other: 'Only after May' }, hint: { question: 'And the new one?' } },
    ]);
    expect(events[0]?.hint.next).toContain('tw send q-2');
  });

  it('is refused with exit 3 for a closed session, and 2 for a bad call', async () => {
    const file = join(root, 'q-2/session.json');
    writeFileSync(
      file,
      JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), closed: 'now' }),
    );
    const closed = await refusal(asks('q-2', 'Now?'));
    expect(closed).toMatchObject({ code: 'busy', exit: 3 });
    expect(closed.message).toContain('in the terminal');
    const one = refusal(asks('q-1', 'Now?', { options: [{ id: 'a', label: 'One' }] }));
    expect(await one).toMatchObject({ code: 'usage', exit: 2 });
    expect(await refusal(asks('q-1', 'Now?', { recommend: 'c' }))).toMatchObject({ exit: 2 });
  });

  it('marks the message it goes back to as working', async () => {
    const sent = await web.post(at('q-1/event'), { kind: 'text', text: 'clean it up' }, true);
    const { id } = (await sent.json()) as { id: string };
    expect(await asks('q-1', 'Which part?', { re: id })).toMatchObject({ run: { ok: true } });
    expect(chat('q-1').findLast((e) => e.re === id)).toMatchObject({ state: 'working' });
  });
});

describe('a reply that names no message', () => {
  it('says which are open and how to close each; one with --re or none open says nothing', async () => {
    const sent = await web.post(at('q-1/event'), { kind: 'text', text: 'why so slow?' }, true);
    const { id } = (await sent.json()) as { id: string };
    const send = async (text: string, re?: string) =>
      field(await act('q-1', 'send', { text, ...(re ? { re } : {}) }), 'open') as string[];
    const loose = (await send('It is the index.')).join('\n');
    expect(loose).toContain(`tw ack q-1 ${id} done`);
    expect(loose).toContain('why so slow?');
    for (const e of chat('q-1').filter((x) => x.from === 'user' && x.id !== id))
      await act('q-1', 'ack', { msg: String(e.id), state: 'done' });
    expect(await send('Fixed.', id)).toEqual([]);
    expect(await send('All done.')).toEqual([]);
  });
});

describe('the open sessions of a folder', () => {
  it('lists the open ones, a closed one never', async () => {
    const listed = async (cwd?: string) =>
      field(
        await agent(`/api/read/sessions${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`),
        'sessions',
      );
    expect(await listed()).toMatchObject([{ s: 'q-1', title: 'T' }]);
    for (const cwd of [realpathSync(repo), join(realpathSync(repo), 'src')])
      expect(await listed(cwd)).toMatchObject([{ s: 'q-1', title: 'T' }]);
    expect(await listed(dirs.temp('tw-no-'))).toEqual([]);
  });
});

describe('a decision with an option of its own', () => {
  const words = async (q = 'q1') => {
    const said = { kind: 'decision', pane: `${plan()}/1-flow.tree.json`, q, other: 'Send 410' };
    const sent = await web.post(at('q-1/event'), said, true);
    return ((await sent.json()) as { id: string }).id;
  };
  const plan = () => `${String(newWindow(root, 'q-1', 'plan').n)}-plan`;

  it('adds the option, answers the question and the message in one call', async () => {
    const id = await words();
    const pane = `${plan().split('-')[0] ?? ''}.flow`;
    const set = ['guard.change=answer 410', 'guard.exit='];
    const add = { pane, q: 'q1', new: 'Send 410 Gone', set, re: id };
    const saved = field(await act('q-1', 'decide', add), 'run') as {
      answered: string;
      output: { ascii: string };
    };
    expect(saved.answered).toBe(id);
    expect(saved.output).toMatchObject({ applied: { option: 'c', label: 'Send 410 Gone' } });
    expect(saved.output.ascii).toContain('answer 410');
  });

  it('refuses a bad field, a held label and an option beside --new, and changes nothing', async () => {
    const { n } = newWindow(root, 'q-1', 'plan');
    await splitWindow(root, 'q-1', n, 'other', 'tree', JSON.stringify(tree()));
    const decide = (more: object) =>
      act('q-1', 'decide', { pane: `${String(n)}.other`, q: 'q1', ...more });
    const label = await refusal(decide({ new: 'x', set: ['guard.label=y'] }));
    expect(label.exit).toBe(2);
    expect(label.message).toContain('values, change, keep, exit, who');
    expect((await refusal(decide({ option: 'a', new: 'x' }))).exit).toBe(2);
    expect(await decide({ new: 'HOLD-ME' })).toMatchObject({ run: { ok: false } });
    expect((await pending('q-1')).find((x) => x.pane.includes('other'))?.options).toHaveLength(2);
  });

  it('is the next command of an answer in words', async () => {
    const { n } = newWindow(root, 'q-1', 'plan');
    const pane = `${String(n)}-plan/2-other.tree.json`;
    const said = { kind: 'decision', pane, q: 'q1', other: 'Neither' };
    await web.post(at('q-1/event'), said, true);
    const events = await followed('q-1');
    expect(events.map((e) => e.hint.next ?? '').join('\n')).toContain(
      `tw decide q-1:${String(n)}.other q1 --new`,
    );
  });
});

describe('an approval that expired, asked again', () => {
  const S = 'q-3';
  beforeAll(async () => {
    await start(S);
  });
  const record = (id: string) =>
    JSON.parse(read(S, `asks/${id}.json`)) as Record<string, unknown> & {
      pins: { sha256: string }[];
    };
  const askIds = () =>
    readdirSync(join(root, S, 'asks'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length));
  const note = (text: string) => {
    const { n } = newWindow(root, S, 'ship');
    return splitWindow(root, S, n, 'note', 'md', text);
  };
  const askFor = (body: object) => agent(`/api/s/${S}/asks`, { key: newSecret(), ...body });
  const ended = async (id: string) =>
    field(await agent(`/api/s/${S}/asks/${id}?wait=10`), 'result');
  const NOTE = { action: 'comment', title: 'Post the note', detail: '', pins: ['2.note'] };
  const expired = async () => {
    const id = String(field(await askFor({ ...NOTE, minutes: 0.001 }), 'ask'));
    expect(await ended(id)).toMatchObject({ ask: id, answer: 'expired' });
    return id;
  };
  const again = (ask: unknown) => web.post(at(`${S}/event`), { kind: 'again', ask }, true);

  it('the button tells Claude the next command, which asks the same text anew', async () => {
    await note('The fix is on dev.');
    const old = await expired();
    const view = async (id: string) =>
      (await (await web.fetch(at(`${S}/asks/${id}`))).json()) as object;
    expect(await view(old)).toMatchObject({ state: 'expired', again: true });
    const pressed = await again(old);
    expect(pressed.status).toBe(200);
    const { id } = (await pressed.json()) as { id: string };
    // Once per approval: the message waits for Claude.
    expect((await again(old)).status).toBe(409);
    expect(await view(old)).toMatchObject({ again: false });

    const next = /^next: answer page message \S+: (.*)$/m.exec(brief(root, S))?.[1] ?? '';
    expect(asTw(next)).toBe(`tw ask --again ${S} ${old} --re ${id}`);
    const fresh = String(field(await askFor({ again: old, re: id }), 'ask'));
    expect(record(fresh).state).toBe('pending');
    const [was, now] = [record(old), record(fresh)];
    for (const key of ['action', 'title', 'detail', 'commits']) expect(now[key]).toEqual(was[key]);
    expect(now.pins[0]?.sha256).toBe(was.pins[0]?.sha256 ?? '');
    expect(now.challenge).not.toBe(was.challenge);
    expect(was.state).toBe('expired');
    expect(chat(S).findLast((e) => e.re === id)).toMatchObject({ state: 'done' });

    // While it waits, not a second one.
    const twice = await refusal(askFor({ again: old }));
    expect(twice.exit).toBe(1);
    expect(twice.message).toContain(`waits already as ${fresh}`);
    await agent(`/api/s/${S}/asks/${fresh}/cancel`, {});
    expect(await ended(fresh)).toMatchObject({ answer: 'cancelled' });
    const taken = await refusal(askFor({ again: fresh }));
    expect(taken.message).toContain('is cancelled, not expired');
  });

  it('is refused, with what changed, once a pinned pane or a commit is another', async () => {
    const pane = await expired();
    await note('The fix is on dev, with one more change.');
    const said = await again(pane);
    expect(said.status).toBe(409);
    expect(await said.text()).toContain('pane 2.note changed');
    const byAgent = await refusal(askFor({ again: pane }));
    expect(byAgent.exit).toBe(1);
    expect(byAgent.message).toContain('pane 2.note changed');

    const commit = await expired();
    write(repo, { 'src/b.ts': 'export {};\n' });
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'second');
    expect(await (await again(commit)).text()).toContain('app is at another commit');
    expect((await refusal(askFor({ again: commit }))).message).toContain(
      'app is at another commit',
    );
    expect(chat(S).filter((e) => e.kind === 'again')).toHaveLength(1);
    expect(askIds().filter((x) => record(x).state === 'pending')).toEqual([]);
  });

  it('never covers another text: a pane changed between the check and the copy is refused', async () => {
    await note('As it was.');
    const old = await expired();
    const { pins } = record(old) as unknown as { pins: Parameters<typeof openAsk>[2]['same'] };
    await note('As it is now.');
    const how = { action: 'comment', title: 'Post the note', detail: 'x', minutes: 0.01 };
    const repeat = { ...how, pins: ['2.note'], same: pins };
    await expect(openAsk(root, S, repeat)).rejects.toThrow('pane 2.note changed');
    expect(askIds().filter((x) => record(x).state === 'pending')).toEqual([]);
  });

  it('waits in the brief as a message, with a question asked about it as working', async () => {
    const old = await expired();
    const { id } = (await (await again(old)).json()) as { id: string };
    expect(brief(root, S)).toContain(`Ask again (approval ${old})`);
    expect(brief(root, S)).toContain(`tw ask --again ${S} ${old} --re ${id}`);
    const options = [
      { id: 'a', label: 'Yes' },
      { id: 'b', label: 'No' },
    ];
    const asked = await question(root, S, { text: 'Still post it?', options }, { re: id });
    expect(asked.ok).toBe(true);
    expect(chat(S).findLast((e) => e.re === id)).toMatchObject({ state: 'working' });
  });

  it('is the page’s only, and names an approval of the session', async () => {
    expect((await again('20260101-000000-0000')).status).toBe(400);
    expect((await again('../x')).status).toBe(400);
    expect((await refusal(askFor({ again: 'x' }))).exit).toBe(2);
  });
});
