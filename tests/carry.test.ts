/**
 * What an approval lets the agent part do: the typed actions it signed, one at a time and by one alone,
 * from the pinned copy; and runs it reports on while the app goes away.
 */
import { afterAll, beforeAll, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sayWords, type Action } from '../shared/actions';
import { newSecret } from '../shared/contract';
import { field } from '../shared/narrow';
import { splitWindow } from '../app/tw';
import { addStep, approveOnPage, askApp, refusal } from './door.suite';
import { softKey } from './softkey';
import { stubbed } from './stubbed';
import { appOf, freePort, storePasskey } from './testkit';

setDefaultTimeout(30_000);
const { root, start, clean } = stubbed();
const S = 'c-1';
const env = { ...process.env, TREE_WEB_PORT: freePort() };
const origin = `http://localhost:${env.TREE_WEB_PORT}`;
const app = appOf(env);
const key = await softKey();
beforeAll(async () => {
  await start(S);
  await splitWindow(root, S, 1, 'note', 'md', 'The comment.\n');
  await splitWindow(root, S, 1, 'mr-app', 'md', '## What\n\nTotals are right again.\n');
  storePasskey(root, key, origin);
  await app.up();
});
afterAll(async () => {
  part.kill();
  await app.down();
  clean();
});

const agent = (path: string, body?: object) =>
  askApp({ root, port: Number(env.TREE_WEB_PORT) }, `/api/s/${S}/${path}`, body);
const web = 'https://gitlab.example.com/g/demo';
const ACTIONS: Action[] = [
  { do: 'comment', repo: 'app', issue: 7, pin: '1.note', web },
  { do: 'close', repo: 'app', issue: 7, web },
];
interface Rec {
  title: string;
  detail: string;
  pins: { file: string }[];
}
const record = (id: string) =>
  JSON.parse(readFileSync(join(root, S, 'asks', `${id}.json`), 'utf8')) as Rec;
const asks = (body: object) => agent('asks', { key: newSecret(), detail: '', ...body });
/** An approved ask of `body`: its id. */
async function approved(body: object) {
  const id = String(field(await asks(body), 'ask'));
  expect((await approveOnPage({ root, origin, key }, S, id)).status).toBe(200);
  return id;
}
const DO = { title: 'Tell and close', do: ACTIONS };
/** One `tw do`, with a claim of its own. */
const carrier = (id: string) => {
  const own = { claim: newSecret(), pid: process.pid, said: sayWords(ACTIONS), uploads: {} };
  return (more: object = {}) => agent(`asks/${id}/carry`, { ...own, ...more });
};
/** Somebody writes the copy the user approved. */
const forge = (id: string) => {
  const copy = join(root, S, record(id).pins[0]?.file ?? '');
  chmodSync(copy, 0o644);
  writeFileSync(copy, 'Another text.\n');
};
const STARTED = { state: 'started' };

/** Contract test 24. */
it('an approved action is begun by one alone: another at work is busy, also after a restart', async () => {
  const id = await approved(DO);
  const [one, two] = [carrier(id), carrier(id)];
  expect(await one()).toEqual({ actions: ['comment', 'close'] });
  expect(await refusal(two())).toMatchObject({ code: 'busy', exit: 3 });
  expect(await one({ at: 0, did: STARTED })).toMatchObject({
    text: 'The comment.\n',
    did: STARTED,
  });
  expect(await refusal(two({ at: 0, did: STARTED }))).toMatchObject({ code: 'busy', exit: 3 });
  await app.down();
  await app.up();
  expect(await refusal(two({ at: 0, did: STARTED }))).toMatchObject({ code: 'busy', exit: 3 });
  expect(await refusal(two({ at: 0, did: { state: 'done' } }))).toMatchObject({ code: 'busy' });
  expect((await refusal(one({ at: 1, did: STARTED }))).message).toContain('comes first');
  expect(await one({ at: 0, did: { state: 'done' } })).toEqual({});
  expect((await refusal(one({ at: 0, did: STARTED }))).message).toContain('carried out already');
  expect(await one({ at: 1, did: STARTED })).toMatchObject({ action: { do: 'close' } });
});

/** Contract test 23, at the carrying out and at a request's final text. */
it('a pinned copy that changed after the approval is carried out by nothing', async () => {
  const id = await approved(DO);
  forge(id);
  expect((await refusal(carrier(id)())).message).toContain('1.note');
  expect((await refusal(carrier(id)({ at: 0, did: STARTED }))).message).toContain('1.note');
  const mr = await approved({ action: 'mr', title: 'Open it', pins: ['1.mr-app'] });
  const final = () => agent('act', { do: 'mr-final', repo: 'app', ask: mr, uploads: {} });
  forge(mr);
  expect((await refusal(final())).message).toContain('1.mr-app');
});

/** Contract test 25. */
it('the text signed for typed actions is the app’s own, and other words or another project are refused', async () => {
  const id = await approved({ ...DO, detail: 'Harmless.' });
  const { detail } = record(id);
  expect(detail).toStartWith('Harmless.\n\n');
  expect(detail).toContain(web);
  expect(detail.match(/7/g)?.length).toBeGreaterThan(1);
  for (const said of [[], ['push', 'gitlab.example.com/g/demo', 'main'], sayWords([ACTIONS[0]!])])
    expect((await refusal(carrier(id)({ said }))).message).toContain(
      'does not say what was approved',
    );
  const elsewhere = ACTIONS.map((a) => ({ ...a, web: 'https://gitlab.example.com/g/other' }));
  expect((await refusal(asks({ ...DO, do: elsewhere }))).exit).not.toBe(0);
  const titled = [{ ...ACTIONS[1], title: 'Something else' }];
  expect((await refusal(asks({ ...DO, do: titled }))).exit).not.toBe(0);
  // Signed as a bare text, it lets no action begin.
  const bare = await approved({ action: 'comment', title: 'Post it', pins: ['1.note'] });
  expect((await refusal(carrier(bare)())).message).toContain('signed no typed actions');
});

/** An agent part, by its name: the app looks for a `tw` under the pid it was given. */
const part = Bun.spawn([process.execPath, '-e', 'setTimeout(() => 0, 120_000)', 'tw.ts']);
const { pid } = part;
/** Contract tests 34 and 37. */
it('a report sent twice, also after a restart, writes its lines once; a ladder goes on, and nothing runs beside it', async () => {
  await addStep(root, S, 'app:t=echo t');
  await addStep(root, S, 'app:u=echo u');
  const parent = String(
    field(await agent('runs', { chain: 'ladder', steps: ['t', 'u'], pid }), 'run'),
  );
  const rung = async (n: number) =>
    String(field(await agent('runs', { chain: 'run', parent, rung: n, pid }), 'run'));
  const first = await rung(0);
  const report = { seq: 1, log: 'only once\n' };
  await Promise.all([agent(`runs/${first}/report`, report), agent(`runs/${first}/report`, report)]);
  expect(await refusal(agent('runs', { chain: 'run', step: 't', pid }))).toMatchObject({ exit: 3 });
  await app.down();
  await app.up();
  await agent(`runs/${first}/report`, report);
  const end = { exit: 0, ms: 1, left: false, commit: '' };
  const last = { seq: 2, log: 'the end\n', end };
  const ended = await agent(`runs/${first}/report`, last);
  expect(await agent(`runs/${first}/report`, last)).toEqual(ended);
  const log = readFileSync(join(root, S, String(field(ended, 'pane'))), 'utf8');
  expect([log.match(/only once/g), log.match(/the end/g)]).toEqual([['only once'], ['the end']]);
  const second = await rung(1);
  await agent(`runs/${second}/report`, { seq: 1, log: 'u\n', end });
  expect(await agent(`runs/${parent}/report`, { seq: 1, end: {} })).toMatchObject({
    ok: true,
    output: {
      rungs: [
        { step: 't', run: first },
        { step: 'u', run: second },
      ],
    },
  });
});
