/**
 * Approvals the agent part asks for: the app holds an ask in its memory and checks the answer against
 * that. What an edited file, another passkey, a restart and a repeat come to.
 */
import { afterAll, beforeAll, expect, it, setDefaultTimeout } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { askApp, refusal, runStep } from './door.suite';
import { AGENT_HEADER, CONTRACT, newSecret, readAgentKey, signRequest } from '../shared/contract';
import { letterDigest } from '../app/digest';
import { field } from '../shared/narrow';
import { signedText, splitWindow } from '../app/tw';
import { softKey } from './softkey';
import { stubbed } from './stubbed';
import { appOf, browser, freePort, storePasskey, until, write } from './testkit';

setDefaultTimeout(60_000);
const { root, stub, start, clean } = stubbed();
const S = 's-1';
const port = freePort();
const origin = `http://localhost:${port}`;
const env = { ...process.env, TREE_WEB_PORT: port };
const app = appOf(env);
const web = browser();
const key = await softKey();
const asks = join(root, S, 'asks');

beforeAll(async () => {
  await start(S);
  await splitWindow(root, S, 0, 'note', 'md', 'The comment.\n');
  mkdirSync(asks);
  storePasskey(root, key, origin);
  await app.up();
  web.letIn(Number(port), root);
});
afterAll(async () => {
  await app.down();
  clean();
});

const agent = (path: string, body?: object) =>
  askApp({ root, port: Number(port) }, `/api/s/${S}/${path}`, body);
const fileOf = (id: string) => join(asks, `${id}.json`);
const record = (id: string) =>
  JSON.parse(readFileSync(fileOf(id), 'utf8')) as Parameters<typeof signedText>[2];
const page = async (path: string, body?: object) => {
  const url = new URL(`${origin}/api/s/${S}/asks/${path}`);
  const res = await (body ? web.post(url, body, true) : web.fetch(url));
  return { status: res.status, body: (await res.json()) as unknown };
};
/** The user approves with `by` what the card shows: the challenge\'s answer when that is refused. */
async function approve(id: string, by = key) {
  const shown = field((await page(id)).body, 'shown');
  const asked = await page(`${id}/challenge`, { shown });
  if (asked.status !== 200) return asked;
  const assertion = await by.sign(String(field(asked.body, 'challenge')), origin);
  return page(`${id}/answer`, { answer: 'approve', assertion });
}
const SPEC = { action: 'comment', title: 'Post it', detail: '', pins: ['0.note'] };
/** An ask of `body` with a key of its own: its id. */
const askedAs = async (body: object) =>
  String(field(await agent('asks', { key: newSecret(), ...body }), 'ask'));
const asked = (more: object = {}) => askedAs({ ...SPEC, ...more });
/** How ask `id` ended, as the agent part waits for it. */
async function ended(id: string): Promise<unknown> {
  for (;;) {
    const said = await agent(`asks/${id}?wait=5`);
    if (field(said, 'state') === 'ended') return field(said, 'result');
  }
}
const askFiles = () => readdirSync(asks).filter((f) => f.endsWith('.json'));
/** The app killed and started again. */
const restart = async () => {
  await app.down();
  await app.up();
};

it('says approve once the user signed what was asked, and gives the agent no challenge', async () => {
  const id = await asked();
  expect(await agent(`asks/${id}`)).toEqual({ state: 'pending' });
  const waits = ended(id);
  expect((await approve(id)).status).toBe(200);
  const result = await waits;
  expect(result).toMatchObject({
    ask: id,
    answer: 'approve',
    proof: 'passkey',
    credential: key.id,
  });
  expect(await agent(`asks/${id}`)).toEqual({ state: 'ended', result });
  // To cancel it changes nothing now.
  expect(await agent(`asks/${id}/cancel`, {})).toEqual({ ask: id, state: 'approved' });
  expect(record(id).state).toBe('approved');
});

const edit = (id: string, change: object) => {
  // In one go: the app reads it meanwhile.
  writeFileSync(`${fileOf(id)}.tmp`, JSON.stringify({ ...record(id), ...change }));
  renameSync(`${fileOf(id)}.tmp`, fileOf(id));
};
it.each([
  [
    'its text',
    (id: string) => {
      edit(id, { detail: 'Something else.' });
    },
    'changed in its file',
  ],
  [
    'its end',
    (id: string) => {
      edit(id, { expires: '2099-01-01T00:00:00.000Z' });
    },
    'changed in its file',
  ],
  [
    'a pinned copy',
    (id: string) => {
      const copy = join(root, S, record(id).pins?.[0]?.file ?? '');
      chmodSync(copy, 0o644);
      writeFileSync(copy, 'Another comment.');
    },
    'the pinned copy of 0.note changed',
  ],
])('is invalid when somebody edits %s while it waits', async (_what, change, reason) => {
  const id = await asked();
  change(id);
  expect((await approve(id)).status).toBe(409);
  const result = await ended(id);
  expect(result).toMatchObject({ ask: id, answer: 'invalid' });
  expect(field(result, 'reason')).toContain(reason);
  expect(record(id).state).toBe('expired');
});

it('is invalid when only its file says approved', async () => {
  const id = await asked();
  edit(id, { state: 'approved', answered_at: new Date().toISOString() });
  expect(await ended(id)).toMatchObject({ ask: id, answer: 'invalid' });
});

it('is invalid when another passkey was put in place of the one there was', async () => {
  const id = await asked();
  const other = await softKey();
  storePasskey(root, other, origin);
  try {
    expect((await approve(id, other)).status).toBe(409);
    expect(await ended(id)).toMatchObject({
      answer: 'invalid',
      reason: 'signed with another passkey',
    });
    expect(record(id).state).toBe('expired');
    // The same id with another key is no better.
    storePasskey(root, key, origin);
    const second = await asked();
    storePasskey(root, { ...other, id: key.id }, origin);
    const asSame = {
      ...other,
      sign: async (c: string, o: string) => ({ ...(await other.sign(c, o)), id: key.id }),
    };
    expect((await approve(second, asSame)).status).toBe(409);
    expect(await ended(second)).toMatchObject({ answer: 'invalid' });
  } finally {
    storePasskey(root, key, origin);
  }
});

it('holds no ask after a restart: only one asked anew with the same text can be approved', async () => {
  const first = await asked({ minutes: 5 });
  await restart();
  expect(await refusal(agent(`asks/${first}`))).toMatchObject({ code: 'none' });
  expect(record(first)).toMatchObject({ state: 'expired', why: 'the app restarted' });
  const second = await asked({ minutes: 5, instead: first });
  const shown = ({ action, title, detail }: ReturnType<typeof record>) => ({
    action,
    title,
    detail,
  });
  expect(shown(record(second))).toEqual(shown(record(first)));
  expect((await approve(first)).status).toBe(409);
  expect((await approve(second)).status).toBe(200);
  expect(await ended(second)).toMatchObject({ ask: second, answer: 'approve' });
  expect(await refusal(agent(`asks/${first}`))).toMatchObject({ code: 'none' });
});

it('never says approve for an answer the app wrote and did not tell before it stopped', async () => {
  const id = await asked();
  await app.down();
  // As the app writes it: signed by the user, over this very text.
  const assertion = await key.sign(signedText(S, id, record(id)), origin);
  const at = new Date().toISOString();
  edit(id, { state: 'approved', assertion, credential: key.id, by: 'page', answered_at: at });
  await app.up();
  expect(await refusal(agent(`asks/${id}`))).toMatchObject({ code: 'none' });
  const second = await asked({ instead: id });
  // Only one of the two may count, and that is the new one.
  expect(record(id)).toMatchObject({
    state: 'expired',
    why: 'asked again after the app restarted',
  });
  expect(record(id).assertion).toBeUndefined();
  await agent(`asks/${second}/cancel`, {});
  expect(await ended(second)).toMatchObject({ ask: second, answer: 'cancelled' });
});

it('leaves an ask on the page when whoever waited for it is gone', async () => {
  const id = await asked();
  const path = `/api/s/${S}/asks/${id}?wait=25`;
  const signed = { method: 'GET', path, port: Number(port), contract: CONTRACT };
  const { header } = signRequest(readAgentKey(root) ?? '', signed);
  const gone = new AbortController();
  const waits = fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { [AGENT_HEADER.REQUEST]: header, [AGENT_HEADER.CONTRACT]: CONTRACT },
    signal: gone.signal,
  });
  await Bun.sleep(300);
  gone.abort();
  await expect(waits).rejects.toThrow();
  expect((await approve(id)).status).toBe(200);
  expect(record(id).state).toBe('approved');
});

it('makes one ask of a request sent twice, and takes no field it does not know', async () => {
  const body = { key: newSecret(), action: 'comment', title: 'Once', detail: '' };
  const [one, two] = await Promise.all([agent('asks', body), agent('asks', body)]);
  expect(field(one, 'ask')).toBe(field(two, 'ask'));
  const count = readdirSync(asks).length;
  for (const more of ['from', 'source', 'by', 'device', 'id', 'ts', 'state', 'challenge'])
    expect(await refusal(agent('asks', { ...body, key: newSecret(), [more]: 'x' }))).toMatchObject({
      code: 'usage',
    });
  expect(
    await refusal(agent('asks', { ...body, key: newSecret(), action: 'steps' })),
  ).toMatchObject({
    code: 'usage',
  });
  expect(readdirSync(asks)).toHaveLength(count);
});

/** An ask answered as `change` says while no app held it. */
async function lostWith(change: object) {
  const id = await asked();
  await app.down();
  edit(id, change);
  await app.up();
  return id;
}
const AT = new Date().toISOString();

it.each([
  ['declined', 'decline'],
  ['cancelled', 'cancelled'],
])('reports an ask that was %s before the restart, and asks no other', async (state, answer) => {
  const id = await lostWith({ state, answered_at: AT });
  const count = askFiles().length;
  const again = { key: newSecret(), ...SPEC, instead: id };
  expect(await agent('asks', again)).toMatchObject({ result: { ask: id, answer } });
  expect(askFiles()).toHaveLength(count);
  expect(record(id).state).toBe(state as 'declined');
});

it('asks nothing new once tw do has begun with the approval, which stays as it is', async () => {
  const id = await lostWith({ state: 'approved', did: { 0: { state: 'started' } } });
  const count = askFiles().length;
  expect((await refusal(asked({ instead: id }))).message).toContain(
    `ask ${id} was approved, and its approval is already being carried out`,
  );
  expect(askFiles()).toHaveLength(count);
  expect(record(id).state).toBe('approved');
});

it('asks nothing new once a final was made from the approval, which makes the same one again', async () => {
  await splitWindow(root, S, 0, 'mr-app', 'md', '## What\n\nTotals are right again.\n');
  const spec = { action: 'mr', title: 'Open it', detail: '', pins: ['0.mr-app'] };
  const { ask: id } = (await agent('asks', { key: newSecret(), ...spec })) as { ask: string };
  expect((await approve(id)).status).toBe(200);
  const final = () => agent('act', { do: 'mr-final', repo: 'app', ask: id, uploads: {} });
  const made = await final();
  expect(field(field(made, 'mr'), 'text')).toContain('Totals are right again.');
  await app.down();
  await app.up();
  expect(await refusal(agent('asks', { key: newSecret(), ...spec, instead: id }))).toMatchObject({
    message: `not asked again: ask ${id} was approved, and its approval is already being carried out`,
  });
  expect(record(id).state).toBe('approved');
  expect(await final()).toEqual(made);
});

it('can only end an approval by naming it: of this session, and none the app still holds', async () => {
  const ask = (more: object) =>
    agent('asks', { key: newSecret(), action: 'comment', title: 'New', detail: '', ...more });
  const count = readdirSync(asks).length;
  const { ask: id } = (await ask({})) as { ask: string };
  expect((await approve(id)).status).toBe(200);
  for (const instead of [id, '20260101-000000-0000', `../s-1/asks/${id}`])
    expect(await refusal(ask({ instead }))).toMatchObject({ code: 'usage' });
  expect(record(id).state).toBe('approved');
  expect(readdirSync(asks).length).toBe(count + 1);
});

it('finds the ask of a request that is sent again after a restart: one of them counts', async () => {
  const body = { key: newSecret(), action: 'comment', title: 'Lost', detail: '' };
  const { ask: id } = (await agent('asks', body)) as { ask: string };
  expect((await approve(id)).status).toBe(200);
  expect(JSON.stringify((await page(id)).body)).not.toContain(body.key);
  await app.down();
  await app.up();
  const { ask: second } = (await agent('asks', body)) as { ask: string };
  expect(second).not.toBe(id);
  expect(record(id).state).toBe('expired');
  expect((await approve(second)).status).toBe(200);
  expect(record(second).state).toBe('approved');
});

/** A page message; its id. */
async function saidOnPage() {
  const body = { kind: 'text', text: 'Post the note, please' };
  const said = await web.post(new URL(`${origin}/api/s/${S}/event`), body, true);
  return String(field(await said.json(), 'id'));
}

it('answers the page message an ask names', async () => {
  const msg = await saidOnPage();
  const id = await asked({ re: msg });
  const lines = () =>
    readFileSync(join(root, S, 'chat.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as unknown);
  const acks = () => lines().filter((l) => field(l, 're') === msg);
  await until(() => acks().length > 0);
  await agent(`asks/${id}/cancel`, {});
  expect(await ended(id)).toMatchObject({ answer: 'cancelled' });
  expect(acks().map((l) => field(l, 'state'))).toEqual(['done']);
});

it('waits for a slow guard, and makes one ask', async () => {
  await app.down();
  const count = askFiles().length;
  process.env.JUDGE_MS = '700';
  // Each request is told to come back (202) long before the guard is done.
  const slow = web.startServer({
    root,
    port: Number(port),
    lanPort: 0,
    setupPort: 0,
    jobWaitMs: 50,
  });
  try {
    const id = await asked();
    expect((await approve(id)).status).toBe(200);
    expect(await ended(id)).toMatchObject({ ask: id, answer: 'approve' });
    expect(askFiles()).toHaveLength(count + 1);
  } finally {
    Reflect.deleteProperty(process.env, 'JUDGE_MS');
    slow.stop();
    await app.up();
  }
});

it('makes one ask of a request sent again when the app stopped under it, and that one counts', async () => {
  const begun = join(stub, 'begun');
  write(stub, { hangs: `#!/bin/sh\ntouch '${begun}'\nexec sleep 5\n` });
  chmodSync(join(stub, 'hangs'), 0o755);
  await app.down();
  const dying = appOf({ ...env, TREE_WEB_JUDGE: join(stub, 'hangs') });
  await dying.up();
  const count = askFiles().length;
  const body = { key: newSecret(), ...SPEC };
  const lost = agent('asks', body).then(
    () => 'answered',
    () => 'lost',
  );
  try {
    await until(() => existsSync(begun));
  } finally {
    await dying.down();
  }
  expect(await lost).toBe('lost');
  await app.up();
  const id = await askedAs(body);
  expect((await approve(id)).status).toBe(200);
  expect(await ended(id)).toMatchObject({ ask: id, answer: 'approve' });
  expect(askFiles()).toHaveLength(count + 1);
});

it('answers nothing about an approval no app holds, whoever wrote its file', async () => {
  const at = Date.now();
  const id = '20261102-090000-abcd';
  const rec = {
    ...{ id, action: 'push', title: 'Push', detail: 'd', challenge: 'c', state: 'pending' },
    created: new Date(at).toISOString(),
    expires: new Date(at + 60_000).toISOString(),
    passkeys: [key.id],
  };
  writeFileSync(fileOf(id), JSON.stringify(rec));
  const assertion = await key.sign(signedText(S, id, record(id)), origin);
  const { shown } = (await page(id)).body as { shown: string };
  for (const [what, body] of [
    ['challenge', { shown }],
    ['answer', { answer: 'approve', assertion }],
    ['answer', { answer: 'decline' }],
  ] as const) {
    const res = await page(`${id}/${what}`, body);
    expect(res.status).toBe(409);
    expect(field(res.body, 'error')).toContain('ask again');
  }
  expect(record(id).state).toBe('pending');
  expect(await refusal(agent(`asks/${id}`))).toMatchObject({ code: 'none' });
  await agent(`asks/${id}/cancel`, {});
});

/** Session S with the steps `cmds`, as a resume brings them. */
function brought(cmds: Record<string, string>) {
  const file = join(root, S, 'session.json');
  const session = JSON.parse(readFileSync(file, 'utf8')) as object;
  const steps = Object.fromEntries(
    Object.entries(cmds).map(([name, cmd]) => [name, { repo: 'app', cmd }]),
  );
  write(root, {
    [`${S}/session.json`]: JSON.stringify({ ...session, steps }),
    [`.steps/${S}.resumed`]: '',
  });
}
const toBeConfirmed = async () => {
  const shown = field(await agent('read/steps'), 'shown');
  return (field(shown, 'steps') as { step: string }[]).map((x) => x.step);
};
const STEPS = { action: 'steps' };
const confirming = () => askedAs(STEPS);

it('confirms the steps the bell showed once the user signed them, and the agent alone confirms none', async () => {
  brought({ one: 'echo one-a', two: 'echo two-a' });
  const begin = { chain: 'run', step: 'one', pid: process.pid };
  expect((await refusal(agent('runs', begin))).message).toContain('not confirmed on this machine');
  const id = await confirming();
  for (const what of ['challenge', 'answer'])
    expect(await refusal(agent(`asks/${id}/${what}`, { answer: 'approve' }))).toMatchObject({
      code: 'may-not',
    });
  expect(await toBeConfirmed()).toEqual(['one', 'two']);
  expect((await approve(id)).status).toBe(200);
  expect(await ended(id)).toMatchObject({ answer: 'approve', ask: id });
  expect(await toBeConfirmed()).toEqual([]);
  expect((await runStep(root, S, 'one')).ok).toBe(true);
});

it('confirms nothing when a step changed after the bell showed it', async () => {
  brought({ one: 'echo one-b' });
  const id = await confirming();
  brought({ one: 'echo one-b; echo more' });
  expect((await approve(id)).status).toBe(409);
  expect(await ended(id)).toMatchObject({
    answer: 'invalid',
    ask: id,
    reason: `the steps of ${S} changed while the bell asked: ask again`,
  });
  expect(await toBeConfirmed()).toEqual(['one']);
});

it('asks for the steps as they are after a restart, and says when they are others', async () => {
  brought({ one: 'echo one-c' });
  const first = await confirming();
  brought({ one: 'echo one-c', two: 'echo two-c' });
  await restart();
  const said = await agent('asks', { key: newSecret(), ...STEPS, instead: first });
  expect(said).toMatchObject({ changed: true });
  const second = String(field(said, 'ask'));
  expect(record(second).detail).toContain('echo two-c');
  expect((await approve(first)).status).toBe(409);
  expect(await toBeConfirmed()).toEqual(['one', 'two']);
  expect((await approve(second)).status).toBe(200);
  expect(await ended(second)).toMatchObject({ ask: second, answer: 'approve' });
  expect(await toBeConfirmed()).toEqual([]);
});

it('leaves an approval of steps as it is when its answer was lost: they are confirmed', async () => {
  brought({ one: 'echo one-d' });
  const body = { key: newSecret(), action: 'steps' };
  const { ask: id } = (await agent('asks', body)) as { ask: string };
  expect((await approve(id)).status).toBe(200);
  await app.down();
  await app.up();
  expect(await agent('asks', body)).toEqual({ result: { confirmed: [] } });
  // The next steps are asked for by themselves.
  brought({ one: 'echo one-d', two: 'echo two-d' });
  const again = { key: newSecret(), action: 'steps', instead: id };
  const { ask: next } = (await agent('asks', again)) as { ask: string };
  expect(record(id).state).toBe('approved');
  expect(record(id).assertion).toBeDefined();
  expect(record(next).detail).not.toContain('one-d');
  await agent(`asks/${next}/cancel`, {});
});

it('what the bell can’t show is confirmed by nothing: the app leaves it to the user, and gives no code', async () => {
  for (const [cmd, why] of [
    ['echo a\u202eb', "has characters that don't show"],
    [`echo ${'x'.repeat(17_000)}`, 'over 16 KB'],
  ] as const) {
    brought({ one: cmd });
    const { exit, message: err } = await refusal(confirming());
    expect(exit).toBe(1);
    expect(err).toContain(why);
    expect(err).toContain("can't be confirmed at all");
    expect(err).toContain('they run it themselves in a terminal of their own');
    expect(err).toContain("Don't word one yourself");
    expect(err).not.toMatch(/on their yes|step confirm s-1 \S/);
    expect(await toBeConfirmed()).toEqual(['one']);
  }
});

it('no request takes a code for the steps, with a passkey or without', async () => {
  brought({ one: 'echo one-f' });
  const keys = join(root, 'passkeys.json');
  const was = readFileSync(keys, 'utf8');
  try {
    for (const now of [was, '[]']) {
      writeFileSync(keys, now);
      const shown = field(await agent('read/steps'), 'shown');
      // Shown only where the command itself still takes it.
      const code = field(shown, 'code');
      expect(typeof code).toBe(now === was ? 'undefined' : 'string');
      const body = { step: 'one', code: code ?? 'aaaaaaaa' };
      for (const what of ['confirm', 'step-confirm', 'confirm-steps', 'steps', 'step'])
        expect(await refusal(agent('act', { do: what, ...body }))).toMatchObject({ code: 'usage' });
      expect(await refusal(agent(`read/steps?code=${body.code}`))).toMatchObject({ code: 'usage' });
      const asked = { key: newSecret(), action: 'steps', code: body.code };
      expect(await refusal(agent('asks', asked))).toMatchObject({ code: 'usage' });
      expect(await toBeConfirmed()).toEqual(['one']);
    }
  } finally {
    writeFileSync(keys, was);
  }
});

it('takes no word of the agent for the steps', async () => {
  brought({ one: 'echo one-e' });
  const count = readdirSync(asks).length;
  // One it could answer: these forms still take none.
  const msg = await saidOnPage();
  const more = ['title', 'detail', 'pins', 're', 'steps', 'code', 'do', 'again', 'lesson'];
  for (const field of [...more, 'from', 'source', 'by', 'device', 'id', 'ts'])
    expect([
      field,
      (
        await refusal(
          agent('asks', { key: newSecret(), action: 'steps', [field]: field === 're' ? msg : 'x' }),
        )
      ).code,
    ]).toEqual([field, 'usage']);
  expect(readdirSync(asks)).toHaveLength(count);
});

/** Lesson `id`, whose text is in pane `0.<id>`: the user said File it to `read`. */
async function accepted(id: string, text: string, read?: string) {
  const { pane } = await splitWindow(root, S, 0, id, 'md', text);
  const said = { state: 'accepted', at: AT, seen: 1, s: S, q: 'q9', pane };
  const digest = letterDigest(read ?? readFileSync(join(root, S, pane), 'utf8'));
  const lessons = [{ id, ...said, digest }];
  write(root, { 'lessons.json': JSON.stringify({ lessons }) });
}
const askLesson = (body: object) => askApp({ root, port: Number(port) }, '/api/asks', body);

it('files a lesson with exactly the text the user read, asked in its own session', async () => {
  await accepted('l-one', 'Make the bell larger.');
  const asks = await askLesson({ key: newSecret(), lesson: 'l-one' });
  expect(asks).toMatchObject({ s: S });
  const id = String(field(asks, 'ask'));
  expect(record(id).pins).toMatchObject([{ pane: '0.l-one' }]);
  expect((await approve(id)).status).toBe(200);
  const result = await ended(id);
  expect(result).toMatchObject({ ask: id, action: 'other', answer: 'approve' });
  const [pin] = field(result, 'pins') as { file: string }[];
  expect(readFileSync(pin?.file ?? '', 'utf8')).toBe('Make the bell larger.');
});

it('asks nothing about a lesson when the text on the page would be another one, or is private', async () => {
  const count = readdirSync(asks).filter((f) => f.endsWith('.json')).length;
  const lesson = () => ({ key: newSecret(), lesson: 'l-two' });
  const refused = async () => (await refusal(askLesson(lesson()))).message;
  await accepted('l-two', 'Another text.', 'What the user read.');
  expect(await refused()).toContain('changed since the user read it');
  await accepted('l-two', 'See app#7.');
  expect(await refused()).toContain('it names an issue');
  // The user read it, but the guard would cut something out of it by now.
  const secret = `The number 3171011501990000 stays.`;
  await accepted('l-two', 'x');
  const book = JSON.parse(readFileSync(join(root, 'lessons.json'), 'utf8')) as {
    lessons: { pane: string; digest: string }[];
  };
  const [x] = book.lessons;
  writeFileSync(join(root, S, x?.pane ?? ''), secret);
  const lessons = [{ ...x, digest: letterDigest(secret) }];
  write(root, { 'lessons.json': JSON.stringify({ lessons }) });
  expect(await refused()).toContain('or the guard would change it: nothing was asked');
  await accepted('l-two', 'Fine.');
  const msg = await saidOnPage();
  const more = ['title', 'detail', 'pins', 're', 'action', 'do', 's', 'session', 'text'];
  for (const name of [...more, 'from', 'source', 'by', 'device', 'id', 'ts'])
    expect([
      name,
      (await refusal(askLesson({ ...lesson(), [name]: name === 're' ? msg : 'x' }))).code,
    ]).toEqual([name, 'usage']);
  expect(readdirSync(asks).filter((f) => f.endsWith('.json'))).toHaveLength(count);
});

it('makes one ask of a lesson that is sent twice, also after a restart', async () => {
  await accepted('l-three', 'Make the bell louder.');
  const body = { key: newSecret(), lesson: 'l-three' };
  const [one, two] = await Promise.all([askLesson(body), askLesson(body)]);
  expect(one).toEqual({ ...(two as object), left_ms: field(one, 'left_ms') });
  expect(field(one, 's')).toBe(S);
  const id = String(field(one, 'ask'));
  expect((await approve(id)).status).toBe(200);
  await app.down();
  await app.up();
  const { ask: next } = (await askLesson(body)) as { ask: string };
  expect(next).not.toBe(id);
  // Only the new one can count.
  expect(record(id).state).toBe('expired');
  expect(record(id).assertion).toBeUndefined();
  await agent(`asks/${next}/cancel`, {});
});
