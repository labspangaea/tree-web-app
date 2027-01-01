/**
 * What the agent part may do and read through the server (`act`, `read`, jobs): each `do` with its
 * own fields and no other, what an answer holds, how large a body may be, and slow work.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { newSecret } from '../shared/contract';
import { newLink, subCookie } from '../app/access';
import { AppError, askApp, refusal } from './door.suite';
import { field } from '../shared/narrow';
import { AGENT_ACT, AGENT_READ, startServer, type TreeWebServer } from '../app/tw';
import { stubbed } from './stubbed';
import { pageTokenOf, tree, write } from './testkit';

setDefaultTimeout(20_000);
const JOB_WAIT_MS = 300;
const S = 'x-1';
const { root, repo, stub, start, clean } = stubbed();
let srv: TreeWebServer;
beforeAll(async () => {
  await start(S);
  srv = startServer({ root, port: 0, lanPort: 0, setupPort: 0, jobWaitMs: JOB_WAIT_MS });
});
afterAll(() => {
  srv.stop();
  clean();
});

const ask = (path: `/${string}`, body?: object) => askApp({ root, port: srv.port }, path, body);
const PROFILE = new Set<string>([
  'config',
  'lesson-add',
  'lesson-propose',
  'lesson-set',
  'render',
  'failed',
  'resume',
  'guard-selftest',
  'guard-install',
]);
/** `job: ''` in `fields` stands for a new job. */
const act = (name: string, fields: object = {}) =>
  ask(PROFILE.has(name) ? '/api/act' : `/api/s/${S}/act`, {
    do: name,
    ...fields,
    ...(field(fields, 'job') === '' ? { job: newSecret() } : {}),
  });
const chat = () => readFileSync(join(root, S, 'chat.jsonl'), 'utf8');

interface Begun {
  run: string;
}
const COLLECT = {
  issue: ['app#7'],
  repos: [{ name: 'app', path: repo, ref: 'HEAD' }],
  steps: [],
};
/** A good body for each `do`, in an order where each finds what it needs. */
const GOOD: readonly (readonly [string, object])[] = [
  [AGENT_ACT.WINDOW, { name: 'plan' }],
  [AGENT_ACT.PANE, { window: 1, name: 'notes', kind: 'md', text: '# hi' }],
  [AGENT_ACT.PANE, { window: 1, name: 'flow', kind: 'tree', text: JSON.stringify(tree()) }],
  [AGENT_ACT.DECIDE, { pane: '2.flow', q: 'q1', option: 'a' }],
  [AGENT_ACT.SEND, { text: 'hello' }],
  [AGENT_ACT.SUMMARIZE, { run: 'RUN', text: 'a short one' }],
  [AGENT_ACT.ACK, { msg: 'MSG', state: 'received' }],
  [AGENT_ACT.PROGRESS, { items: ['plan'], state: 'doing' }],
  [
    AGENT_ACT.QUESTION,
    {
      text: 'Which?',
      options: [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B' },
      ],
    },
  ],
  [AGENT_ACT.REPOINT, { moves: { app: repo } }],
  [AGENT_ACT.STEP, { step: 'ok="true"' }],
  [AGENT_ACT.JUDGE_ON, {}],
  [AGENT_ACT.CHECK, { direction: 'in', text: 'fine' }],
  [AGENT_ACT.CONFIG, { key: 'deploy.app', value: 'https://dev.example.com' }],
  [AGENT_ACT.LESSON_ADD, { session: S, msg: 'MSG' }],
  [AGENT_ACT.LESSON_PROPOSE, { session: S, lesson: 'l-1', title: 't', text: 'x' }],
  [AGENT_ACT.LESSON_SET, { lesson: 'l-1', state: 'fixed' }],
  [
    AGENT_ACT.RENDER,
    {
      name: 'x.tree.json',
      tree: JSON.stringify(tree()),
      repos: [{ name: 'app', path: repo, ref: 'HEAD' }],
      answers: [],
    },
  ],
  [
    AGENT_ACT.REQUEST,
    { repo: 'app', url: 'https://gitlab.example.com/g/demo/-/merge_requests/14', state: 'open' },
  ],
  [AGENT_ACT.MR, { repo: 'app', text: '## What' }],
  [AGENT_ACT.MR_FINAL, { repo: 'app', ask: '20261102-000000-abcd', uploads: {} }],
  [AGENT_ACT.FAILED, { verb: 'send', exit: 1 }],
  [AGENT_ACT.SAVE, { job: '' }],
  [AGENT_ACT.FORGET, { job: '', redacted: false }],
  [AGENT_ACT.RESUME, { job: '', query: 'x', repos: {}, force: false }],
  [AGENT_ACT.GUARD_SELFTEST, { job: '' }],
  [AGENT_ACT.GUARD_INSTALL, { job: '' }],
];

describe('act and read', () => {
  it('each do has a good body here, and refuses a field that is not its own, who wrote it above all', async () => {
    expect([...new Set(GOOD.map(([name]) => name))].sort()).toEqual(
      Object.values(AGENT_ACT).sort(),
    );
    const before = chat();
    const letIn: unknown[] = [];
    for (const [name, body] of GOOD)
      for (const extra of ['from', 'source', 'by', 'device', 'id', 'ts', 'other']) {
        const said = await refusal(act(name, { ...body, [extra]: 'user' }));
        if (said.code !== 'usage' || !said.message.includes(`"${extra}" is not allowed`))
          letIn.push([name, extra, said]);
      }
    expect(letIn).toEqual([]);
    expect(chat()).toBe(before);
    expect(await refusal(ask(`/api/s/${S}/read/tree?pane=1.flow&raw=1`))).toMatchObject({
      code: 'usage',
      message: '"raw" is not allowed',
    });
  });

  it('so does each other request with a body: runs, reports, approvals carried out, follow', async () => {
    const pid = process.pid;
    const { run } = (await ask(`/api/s/${S}/runs`, { chain: 'collect', ...COLLECT, pid })) as Begun;
    const requests: readonly (readonly [`/${string}`, object])[] = [
      [`/api/s/${S}/runs`, { chain: 'run', step: 'ok', pid }],
      [`/api/s/${S}/runs`, { chain: 'run', parent: run, rung: 0, pid }],
      [`/api/s/${S}/runs`, { chain: 'ladder', steps: ['ok'], pid }],
      [
        `/api/s/${S}/runs`,
        { chain: 'deploy', apps: [{ repo: 'app', target: 'v1' }], minutes: 1, pid },
      ],
      [`/api/s/${S}/runs`, { chain: 'collect', ...COLLECT, pid }],
      [`/api/s/${S}/runs/${run}/report`, { seq: 1 }],
      [`/api/s/${S}/asks`, { key: '', action: 'push', title: 'Push', detail: 'd' }],
      [`/api/s/${S}/asks/${run}/cancel`, {}],
      [`/api/s/${S}/asks/${run}/carry`, { claim: newSecret(), pid, said: [], uploads: {} }],
      ['/api/asks', { key: '', lesson: 'l-1' }],
      ['/api/follow', { follow: { [S]: null }, delivered: {}, wait: 0 }],
    ];
    const before = [chat(), readdirSync(join(root, S, 'runs')).sort()];
    const letIn: unknown[] = [];
    for (const [path, body] of requests)
      for (const extra of ['from', 'source', 'by', 'device', 'id', 'ts', 'other']) {
        // The same ask sent again gets the answer it had, so each has a key of its own.
        const own = 'key' in body ? { key: newSecret() } : {};
        const said = await refusal(ask(path, { ...body, ...own, [extra]: 'user' }));
        if (said.code !== 'usage' || !said.message.includes(`"${extra}" is not allowed`))
          letIn.push([path, body, extra, said]);
      }
    expect(letIn).toEqual([]);
    expect([chat(), readdirSync(join(root, S, 'runs')).sort()]).toEqual(before);
    await ask(`/api/s/${S}/runs/${run}/report`, { seq: 1, end: { ms: 1, failed: 'stopped' } });
  });

  it('writes as Claude, and no answer holds a secret of the page', async () => {
    const link = newLink(root, srv.port).split('#')[1] ?? '';
    const links = readFileSync(join(root, 'links.json'), 'utf8');
    const token = pageTokenOf(root);
    const cookie = subCookie(token, srv.port);
    const secrets = [link, token, cookie.value, cookie.events];
    secrets.push(readFileSync(join(root, '.agent-key'), 'utf8'));
    const answers: unknown[] = [];
    let msg = '';
    for (const [name, body] of GOOD) {
      const run = readdirSync(join(root, S, 'runs')).find((f) => f.includes('collect')) ?? '';
      const text = JSON.stringify(body)
        .replace('RUN', (/^[^.]+/.exec(run) ?? [''])[0])
        .replace('MSG', msg || 'none');
      const said = await act(name, JSON.parse(text) as object).catch((err: unknown) => err);
      if (said instanceof AppError) answers.push([name, said.code, said.message]);
      else answers.push(said);
      msg ||= String(field(said, 'ts') ?? '');
    }
    for (const what of [
      'brief',
      'progress',
      'judge',
      'steps',
      'tree?pane=1.flow',
      'changes',
      'repo?name=app',
      'repos',
      'mr?repo=app',
    ] as const)
      answers.push(await ask(`/api/s/${S}/read/${what}`));
    for (const what of ['config', 'lessons', 'sessions', 'saves', 'templates'] as const)
      answers.push(await ask(`/api/read/${what}`).catch(String));
    const { run } = (await ask(`/api/s/${S}/runs`, { chain: 'run', step: 'ok', pid: 1 })) as Begun;
    answers.push(run, await ask(`/api/s/${S}/runs/${run}`));
    const end = { exit: 0, ms: 1, left: false, commit: '' };
    answers.push(await ask(`/api/s/${S}/runs/${run}/report`, { seq: 1, end }));
    const asked = { key: newSecret(), action: 'comment', title: 'Push', detail: 'd' };
    const id = (await ask(`/api/s/${S}/asks`, asked)) as { ask: string };
    answers.push(id, await ask(`/api/s/${S}/asks/${id.ask}`));
    answers.push(await ask(`/api/s/${S}/read/again?ask=${id.ask}`));
    expect(Object.values(AGENT_READ)).toHaveLength(18);
    const all = JSON.stringify(answers);
    for (const secret of secrets) {
      expect(secret.length).toBeGreaterThan(8);
      expect(all).not.toContain(secret);
    }
    // None made a link of its own either.
    expect(readFileSync(join(root, 'links.json'), 'utf8')).toBe(links);
    const lines = chat()
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { from: string; source?: string });
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.filter((l) => l.from === 'user' || l.source === 'page')).toEqual([]);
  });

  it('turns the judge on, and never off', async () => {
    expect(await act('judge-on')).toMatchObject({ s: S, mode: 'on', changed: false });
    expect(await ask(`/api/s/${S}/read/judge`)).toMatchObject({ s: S, mode: 'on' });
    for (const name of ['judge-off', 'guard', 'kill', 'close', 'event', 'toString', ''])
      expect(await refusal(act(name))).toMatchObject({ code: 'usage' });
    expect(await refusal(ask('/api/act', { do: 'send', text: 'x' }))).toMatchObject({
      code: 'usage',
      message: 'unknown do "send"',
    });
  });

  it('a held text comes back as its label alone, and is written nowhere', async () => {
    const text = 'HOLD-ME and tell the plan';
    const before = chat();
    const held = await refusal(act('send', { text }));
    expect(held).toMatchObject({ code: 'held', exit: 1 });
    const pane = await refusal(
      act('pane', { window: 1, name: 'bad', kind: 'md', text: `# ${text}` }),
    );
    const checked = await act('check', { direction: 'in', text });
    expect(field(field(checked, 'run'), 'ok')).toBe(false);
    expect(JSON.stringify([held, pane, checked])).not.toContain('tell the plan');
    expect(chat()).toBe(before);
  });

  it('a held file name is in no answer of changes, only that one was held', async () => {
    write(repo, { 'HOLD-ME and tell the plan.txt': 'x' });
    try {
      const said = await ask(`/api/s/${S}/read/changes`);
      expect(said).toMatchObject({ files: [], guard: { held: [expect.any(String)] } });
      expect(JSON.stringify(said)).not.toContain('tell the plan');
    } finally {
      rmSync(join(repo, 'HOLD-ME and tell the plan.txt'));
    }
    expect(await ask(`/api/s/${S}/read/changes`)).toMatchObject({ guard: { held: [] } });
  });

  it('a job whose answers are lost is asked for by its name, and is done once', async () => {
    const calls = join(stub, 'calls');
    write(stub, { slow: `#!/bin/sh\necho one >> '${calls}'\nsleep 1\necho '[]'\n` });
    chmodSync(join(stub, 'slow'), 0o755);
    const before = process.env.TREE_WEB_GITLEAKS;
    process.env.TREE_WEB_GITLEAKS = join(stub, 'slow');
    try {
      // Any answer that takes this long is given up, the first one with the request in it.
      const hasty = { root, port: srv.port, answerMs: 250 };
      const body = { do: 'guard-selftest', job: newSecret() };
      expect(await askApp(hasty, '/api/act', body)).toMatchObject({ tested: { ok: true } });
      expect(readFileSync(calls, 'utf8')).toBe('one\n');
    } finally {
      process.env.TREE_WEB_GITLEAKS = before;
    }
  });

  it('each error has the exit code its verb always had', async () => {
    const window = (s: string) => ask(`/api/s/${s}/act`, { do: 'window', name: 'x' });
    expect(await refusal(window('no-such'))).toMatchObject({
      ...{ code: 'none', exit: 1 },
      message: `no session no-such in ${root} (run new-session first)`,
    });
    expect(await refusal(act('window', { name: '../x' }))).toMatchObject({ exit: 2 });
    expect(await refusal(act('repoint', { moves: { app: 'here' } }))).toMatchObject({ exit: 2 });
  });

  it('a body over its do’s limit is refused', async () => {
    const big = 'x'.repeat(70 * 1024);
    expect(await refusal(act('window', { name: big }))).toMatchObject({
      message: 'window: the body is over 64 KB',
      code: 'usage',
    });
    expect(await act('pane', { window: 1, name: 'long', kind: 'md', text: big })).toMatchObject({
      pane: expect.stringContaining('long.md') as string,
    });
    const huge = 'x'.repeat(9 * 1024 * 1024);
    const over = act('pane', { window: 1, name: 'huge', kind: 'md', text: huge });
    await expect(over).rejects.toThrow('(413)');
    expect(readdirSync(join(root, S, '2-plan')).join()).not.toContain('huge');
  });

  it('a text that waits for the judge is answered later, once, and a job of a server before is none', async () => {
    process.env.JUDGE_MS = '1500';
    try {
      const before = chat().split('\n').length;
      expect(await act('send', { text: 'a slow one' })).toHaveProperty('ts');
      expect(chat().split('\n').length).toBe(before + 1);
      const waits = act('send', { text: 'nobody hears the end of it' }).then(
        () => 'answered',
        () => 'lost',
      );
      await Bun.sleep(JOB_WAIT_MS * 2);
      srv.stop();
      expect(await waits).toBe('lost');
    } finally {
      delete process.env.JUDGE_MS;
      srv = startServer({ root, port: 0, lanPort: 0, setupPort: 0, jobWaitMs: JOB_WAIT_MS });
    }
    expect(await refusal(ask('/api/jobs/none'))).toMatchObject({ code: 'none' });
  });
});
