import { afterAll, expect, it, setDefaultTimeout } from 'bun:test';
import { existsSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { withLock } from '../app/lock';
import { begin, loadSession, newWindow, splitWindow } from '../app/tw';
import {
  act,
  addStep,
  askApp,
  asking,
  newSession,
  refusal,
  runStep,
  shot,
  type SessionSpec,
} from './door.suite';
import { stubbed } from './stubbed';
import { appOf, freePort, tree, write } from './testkit';

/** Two changes at once to one session: each says it worked, so both must be there after. */

setDefaultTimeout(20_000);
const TW = resolve(import.meta.dir, '../app/tw.ts');
const { stub, root, repo, start, clean } = stubbed();
afterAll(clean);
/** `work` with `more` in the environment, for what it starts too. */
async function withEnv<T>(more: Record<string, string>, work: () => Promise<T>): Promise<T> {
  Object.assign(process.env, more);
  try {
    return await work();
  } finally {
    for (const name of Object.keys(more)) Reflect.deleteProperty(process.env, name);
  }
}
/** Session `s` collected anew, by a host that takes a second. */
const slowRefresh = (s: string, steps: SessionSpec['steps'] = {}) =>
  withEnv({ GLAB_S: '1' }, () =>
    newSession(root, s, {
      issue: 'app#7',
      repos: [{ name: 'app', path: repo, ref: 'HEAD' }],
      steps,
    }),
  );

it('steps added at the same moment are all kept', async () => {
  await start('steps');
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  await asking(root, (ask) =>
    Promise.all(
      names.map((n) => ask('/api/s/steps/act', { do: 'step', step: `app:${n}=echo ${n}` })),
    ),
  );
  expect(Object.keys(loadSession(root, 'steps').steps).sort()).toEqual(names);
});

it('answers to two questions of one tree at the same moment are both kept', async () => {
  await start('answers');
  newWindow(root, 'answers', 'flow');
  const t = tree();
  const q = t.questions[0];
  if (!q) throw new Error('no question');
  t.questions.push({ ...q, id: 'q2', text: 'And then?' });
  for (const n of t.nodes[0]?.children ?? []) n.ask = ['q1', 'q2'];
  for (let round = 0; round < 3; round++) {
    const { run } = await splitWindow(root, 'answers', 2, 'flow', 'tree', JSON.stringify(t));
    expect(run?.ok).toBe(true);
    const decided = await asking(root, (ask) =>
      Promise.all(
        ['q1', 'q2'].map((q) =>
          ask('/api/s/answers/act', { do: 'decide', pane: '2.flow', q, option: 'a' }),
        ),
      ),
    );
    expect(decided).toMatchObject([{ run: { ok: true } }, { run: { ok: true } }]);
    const now = JSON.parse(
      readFileSync(join(root, 'answers/2-flow/1-flow.tree.json'), 'utf8'),
    ) as ReturnType<typeof tree>;
    expect(now.questions.map((x) => x.answer !== undefined)).toEqual([true, true]);
  }
});

it('a refresh keeps the step, the judge and the closing that came while it fetched', async () => {
  await start('fresh');
  const file = join(root, 'fresh/session.json');
  write(root, {
    'fresh/session.json': JSON.stringify({
      ...loadSession(root, 'fresh'),
      guard: { mode: 'off', at: '2026-11-20T00:00:00Z', by: 'page' },
    }),
  });
  const refresh = slowRefresh('fresh');
  await Bun.sleep(700);
  await Promise.all([
    addStep(root, 'fresh', 'app:late=echo late'),
    act(root, 'fresh', { do: 'judge-on' }),
  ]);
  const now = loadSession(root, 'fresh');
  write(root, {
    'fresh/session.json': JSON.stringify({ ...now, closed: '2026-11-21T00:00:00Z' }),
  });
  expect((await refresh).ok).toBe(true);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
    steps: { late: { cmd: 'echo late' } },
    guard: { mode: 'on' },
    closed: '2026-11-21T00:00:00Z',
  });
});

it('a session a resume brings while new-session fetches: the step typed with its command still waits for the user', async () => {
  await start('brought');
  const old = loadSession(root, 'brought');
  const refresh = slowRefresh('brought', {
    t: { repo: 'app', cmd: 'echo theirs' },
    u: { repo: 'app', cmd: 'echo mine' },
  });
  await Bun.sleep(700);
  write(root, {
    'brought/session.json': JSON.stringify({
      ...old,
      steps: { t: { repo: 'app', cmd: 'echo theirs' } },
    }),
    '.steps/brought.resumed': '',
  });
  expect((await refresh).ok).toBe(true);
  const refused = await refusal(runStep(root, 'brought', 't'));
  expect(refused.message).toContain('not confirmed on this machine');
  expect((await runStep(root, 'brought', 'u')).ok).toBe(true);
});

it('windows and panes made at the same moment get numbers of their own', async () => {
  await start('numbers');
  const code = `const { newWindow, splitWindow } = await import(${JSON.stringify(TW)});
    const [i] = process.argv.slice(-1); const root = ${JSON.stringify(root)};
    while (Date.now() < Number(process.env.AT)) {}
    newWindow(root, 'numbers', 'w' + i);
    await splitWindow(root, 'numbers', 1, 'p' + i, 'md', 'text');`;
  const at = String(Date.now() + 1200);
  const made = Array.from({ length: 8 }, (_, i) =>
    Bun.spawn([process.execPath, '--no-env-file', '-e', code, String(i)], {
      env: { ...process.env, AT: at },
      stdout: 'ignore',
      stderr: 'pipe',
    }),
  );
  for (const p of made) {
    expect(await new Response(p.stderr).text()).toBe('');
    expect(await p.exited).toBe(0);
  }
  const numbers = (dir: string, of: RegExp) =>
    readdirSync(join(root, 'numbers', dir)).flatMap((f) => of.exec(f)?.[1] ?? []);
  for (const n of [numbers('.', /^(\d+)-w/), numbers('1-issue', /^(\d+)-p/)]) {
    expect(n).toHaveLength(8);
    expect(new Set(n).size).toBe(8);
  }
});

it('screenshots listed at the same moment are all kept', async () => {
  await start('shots');
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64)]);
  write(stub, { 'x.png': png });
  const file = join(stub, 'x.png');
  await withEnv({ JUDGE_MS: '300' }, () =>
    Promise.all(
      ['A', 'B', 'C'].map((screen) =>
        shot(root, 'shots', file, { screen, role: 'Crew', when: 'before' }),
      ),
    ),
  );
  const list = JSON.parse(readFileSync(join(root, 'shots/screens.json'), 'utf8')) as {
    screen: string;
  }[];
  expect(list.map((x) => x.screen).sort()).toEqual(['A', 'B', 'C']);
  const [pane] = readdirSync(join(root, 'shots/2-screens'));
  expect(readFileSync(join(root, 'shots/2-screens', pane ?? ''), 'utf8')).toMatch(/A[^]*B[^]*C/);
});

it('a step already running is refused (exit 3), and its log and record stay its own', async () => {
  await start('twice');
  await addStep(root, 'twice', 'app:t=echo mine-$TAG; sleep 1; echo end-$TAG');
  const first = withEnv({ TAG: 'one' }, () => runStep(root, 'twice', 't'));
  await Bun.sleep(400);
  process.env.TAG = 'two';
  expect(await refusal(runStep(root, 'twice', 't'))).toMatchObject({
    code: 'busy',
    exit: 3,
    message: expect.stringContaining('t is running already') as unknown,
  });
  const { id, pane } = await first;
  const record = JSON.parse(readFileSync(join(root, 'twice/runs', `${id}.json`), 'utf8')) as {
    output: { tail: string[] };
  };
  expect(record.output.tail).toEqual(['mine-one', 'end-one']);
  expect(readFileSync(join(root, 'twice', pane ?? ''), 'utf8')).not.toContain('two');
});

/** The session's folder goes as `forgetSession` takes it: a rename under the session's lock. */
const goes = (s: string) => {
  withLock(root, s, () => {
    renameSync(join(root, s), join(stub, `gone-${s}`));
  });
};
const leavesNothing = async (s: string, late: Promise<unknown>) => {
  const { exit, message } = await refusal(late);
  expect({ s, exit, message, folder: existsSync(join(root, s)) }).toMatchObject({
    exit: 1,
    message: expect.stringContaining(`no session ${s}`) as unknown,
    folder: false,
  });
};

it('a run or a ladder that starts just as forget renames the folder says so, and leaves no folder', async () => {
  // In a process of its own: this one holds the lock meanwhile.
  const env = { ...process.env, TREE_WEB_PORT: freePort() };
  const app = appOf(env);
  await app.up();
  try {
    for (const [chain, what] of [
      ['run', { step: 't' }],
      ['ladder', { steps: ['t'] }],
    ] as const) {
      const s = `go-${chain}`;
      await start(s);
      await addStep(root, s, 'app:t=echo ran');
      const at = { root, port: Number(env.TREE_WEB_PORT) };
      // It has read the session, and waits for the lock.
      const late = withLock(root, s, () => {
        const asked = askApp(at, `/api/s/${s}/runs`, { chain, ...what, pid: process.pid });
        Bun.sleepSync(1500);
        goes(s);
        return asked;
      });
      await leavesNothing(s, late);
    }
  } finally {
    await app.down();
  }
});

it('a text whose check ends just after forget renamed the folder says so, and leaves no folder', async () => {
  await start('go-send');
  const late = withEnv({ JUDGE_MS: '2500' }, () =>
    act(root, 'go-send', { do: 'send', text: 'hello' }),
  );
  await Bun.sleep(1500);
  goes('go-send');
  await leavesNothing('go-send', late);
});

it('a tree chain that starts just after forget renamed the folder leaves no folder', async () => {
  await start('go-tree');
  newWindow(root, 'go-tree', 'flow');
  goes('go-tree');
  expect(() => begin(root, 'go-tree', '20261202-090000-9a9a', 'tree', {}, '1-flow')).toThrow(
    'no session go-tree',
  );
  expect(existsSync(join(root, 'go-tree'))).toBe(false);
});
