import { afterAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brief as briefOf } from '../app/tw';
import { isFollowed, type Follow } from '../shared/contract';
import { field } from '../shared/narrow';
import { askApp } from './door.suite';
import { stubbed } from './stubbed';
import { write } from './testkit';

/**
 * A page message sent while the guard's judge can't run: it waits, says so, and goes to the agent once
 * the judge has read it, in order and once, also across a restart of the server.
 */

setDefaultTimeout(30_000);
const { root, stub, start, serve, clean } = stubbed();
const MODE = join(stub, 'mode');
type Line = Record<string, unknown>;

writeFileSync(
  join(stub, 'judge'),
  `#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
const { items } = JSON.parse(await Bun.stdin.text());
const said = readFileSync(${JSON.stringify(MODE)}, 'utf8');
const results = items.map((i) => {
  const at = Math.ceil(Date.now() / 1000) + 3600;
  const mode = said !== 'ONLY-SONNET' ? said : i.model !== 'sonnet' ? 'ok'
    : 'claude -p exited 1 (rate_limit resets=' + at + "): You've hit your Sonnet limit";
  const bad = mode === 'ok' && JSON.stringify(i).includes('HOLD-ME');
  const never = mode === 'ok' && JSON.stringify(i).includes('NEVER-READ');
  const error = never ? { error: 'claude -p exited 1: it broke' } : mode === 'ok' ? {} : { error: mode };
  const no = bad || never || mode !== 'ok';
  return { id: i.id, breached: no, verdicts: [{ name: 'Privacy Guard', safety_level: no ? 'unsafe' : 'safe', reason: 'r', ...error }] };
});
console.log(JSON.stringify({ ok: said === 'ok', results, ms: 1 }));
`,
);
chmodSync(join(stub, 'judge'), 0o755);

const judge = (mode: string) => {
  writeFileSync(MODE, mode);
};
const limit = (ms: number) => {
  const at = String(Math.ceil((Date.now() + ms) / 1000));
  judge(`claude -p exited 1 (rate_limit resets=${at}): You've hit your limit`);
};
const SIGNED_OUT = 'claude -p exited 1: Not logged in';
const chat = (s: string) =>
  readFileSync(join(root, s, 'chat.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);
const mine = (s: string) => chat(s).filter((e) => e.from === 'user');
const texts = (s: string) => mine(s).flatMap((e) => (e.kind === 'text' ? [e.text] : []));
const until = async (what: () => boolean) => {
  for (let i = 0; i < 300 && !what(); i++) await Bun.sleep(50);
  expect(what()).toBe(true);
};
const askAt = (at: ReturnType<typeof serve>, path: `/${string}`, body?: object) =>
  askApp({ root, port: at.server.port }, path, body);
const briefAt = async (at: ReturnType<typeof serve>, s: string) =>
  String(field(await askAt(at, `/api/s/${s}/read/brief`), 'text'));
/** Follows session `s` as `tw watch` does; `stop` gives the lines it was handed. */
function watching(at: ReturnType<typeof serve>, s: string) {
  const handed: Line[] = [];
  let goes = true;
  const follows = async () => {
    let follow: Follow['follow'] = { [s]: null };
    let delivered: string[] = [];
    while (goes || delivered.length) {
      const said = await askAt(at, '/api/follow', {
        follow,
        delivered: { [s]: delivered },
        wait: 1,
      });
      if (!isFollowed(said)) throw new Error(`not what a watch gets: ${JSON.stringify(said)}`);
      const lines = said.events.map((e) => e.line);
      handed.push(...lines);
      delivered = lines.map((l) => String(l.id));
      ({ follow } = said);
    }
    return handed;
  };
  const ended = follows();
  return {
    stop: () => {
      goes = false;
      return ended;
    },
  };
}
const say = (text: string, more = {}) => ({ kind: 'text', text, ...more });

let page: ReturnType<typeof serve> | undefined;
beforeEach(() => {
  page?.server.stop();
  page = undefined;
  rmSync(join(root, '.guard-down.json'), { force: true });
  judge('ok');
});
afterAll(() => {
  page?.server.stop();
  clean();
});

describe('a page message while the judge is unavailable', () => {
  it('waits and says until when, then reaches the agent in order and once', async () => {
    await start('w-1');
    page = serve();
    const watch = watching(page, 'w-1');
    limit(4000);
    const quote = { pane: '2-plan/1-flow.tree.json', node: 'a' };
    const first = await page.post('w-1', say('the first', { quote }));
    expect(first).toMatchObject({ ok: true, waiting: true });
    expect(first).not.toHaveProperty('held');
    // The judge is back, and the limit still remembered: this one must not overtake.
    judge('ok');
    expect(await page.post('w-1', say('the second'))).toMatchObject({ waiting: true });
    expect(mine('w-1').map((e) => e.kind)).toEqual(['waiting', 'waiting']);
    expect(JSON.stringify(mine('w-1'))).not.toContain('the first');
    expect(await page.get('sessions')).toEqual([
      expect.objectContaining({
        id: 'w-1',
        blocked: expect.objectContaining({
          until: expect.stringMatching(/^\d\d:\d\d$/) as unknown,
        }) as unknown,
      }),
    ]);
    const brief = await briefAt(page, 'w-1');
    expect(briefOf(root, 'w-1')).toContain('2 page messages wait for the guard');
    expect(brief).toContain('2 page messages wait for the guard');
    expect(brief).not.toContain('held');

    await until(() => texts('w-1').length === 2);
    await Bun.sleep(500);
    expect(texts('w-1')).toEqual(['the first', 'the second']);
    const [a, b, c, d] = mine('w-1');
    expect(c).toMatchObject({ waited: a?.id, source: 'page', quote });
    expect(d).toMatchObject({ waited: b?.id });
    await until(() => chat('w-1').filter((e) => e.state === 'delivered').length === 2);
    const handed = await watch.stop();
    expect(handed.map((l) => l.text)).toEqual(['the first', 'the second']);
  });

  it('is still there after a restart of the server, and is checked again until the judge is back', async () => {
    await start('w-2');
    page = serve({ recheckMs: 100 });
    judge(SIGNED_OUT);
    for (const t of ['one', 'two']) await page.post('w-2', say(t));
    page.server.stop();
    const records = async () =>
      (await Array.fromAsync(new Bun.Glob('w-2/runs/*').scan(root))).length;
    const before = await records();
    page = serve({ recheckMs: 100 });
    await Bun.sleep(1500);
    expect(texts('w-2')).toEqual([]);
    expect(await records()).toBe(before); // a try that could not run leaves no record
    judge('ok');
    await until(() => texts('w-2').length === 2);
    page.server.stop();
    page = serve({ recheckMs: 100 });
    await Bun.sleep(500);
    expect(texts('w-2')).toEqual(['one', 'two']);
  });

  it('goes before a message sent when the judge is back', async () => {
    await start('w-3');
    page = serve({ recheckMs: 60_000 });
    judge(SIGNED_OUT);
    await page.post('w-3', say('one'));
    judge('ok');
    const sent = await page.post('w-3', say('two'));
    expect(sent).not.toHaveProperty('waiting');
    expect(texts('w-3')).toEqual(['one', 'two']);
  });

  it('is held when the judge then finds something in it, and holds up none after it', async () => {
    await start('w-4');
    page = serve({ recheckMs: 100 });
    judge(SIGNED_OUT);
    for (const t of ['HOLD-ME', 'fine']) await page.post('w-4', say(t));
    judge('ok');
    await until(() => texts('w-4').length === 1);
    const lines = mine('w-4');
    expect(lines.map((e) => e.kind)).toEqual(['waiting', 'waiting', 'held', 'text']);
    expect(lines[2]).toMatchObject({ waited: lines[0]?.id });
    expect(lines[2]).not.toHaveProperty('failed');
  });

  it('stays while its session is closed', async () => {
    await start('w-5');
    page = serve({ recheckMs: 100 });
    judge(SIGNED_OUT);
    await page.post('w-5', say('one'));
    const file = join(root, 'w-5/session.json');
    const open = readFileSync(file, 'utf8');
    writeFileSync(file, JSON.stringify({ ...(JSON.parse(open) as Line), closed: '2026-12-01' }));
    judge('ok');
    await Bun.sleep(800);
    expect(texts('w-5')).toEqual([]);
    writeFileSync(file, open);
    await until(() => texts('w-5').length === 1);
  });

  it('waits too when gitleaks is missing, and the page says what to install', async () => {
    await start('w-6');
    page = serve({ recheckMs: 100 });
    const bin = process.env.TREE_WEB_GITLEAKS;
    process.env.TREE_WEB_GITLEAKS = '/nowhere/gitleaks';
    try {
      for (const t of ['one', 'two'])
        expect(await page.post('w-6', say(t))).toMatchObject({ waiting: true });
      expect(await page.get('sessions')).toContainEqual(
        expect.objectContaining({
          id: 'w-6',
          blocked: expect.objectContaining({ paste: 'brew install gitleaks' }) as unknown,
        }),
      );
      await Bun.sleep(1000);
      expect(mine('w-6').map((e) => e.kind)).toEqual(['waiting', 'waiting']);
    } finally {
      process.env.TREE_WEB_GITLEAKS = bin;
    }
    await until(() => texts('w-6').length === 2);
    expect(texts('w-6')).toEqual(['one', 'two']);
  });

  it('waits for a failing gitleaks with the judge off too, and is not asked again at every look', async () => {
    await start('w-7');
    const file = join(root, 'w-7/session.json');
    const guard = { mode: 'off', at: '2026-12-01T00:00:00.000Z', by: 'page' };
    writeFileSync(
      file,
      JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as Line), guard }),
    );
    const bin = process.env.TREE_WEB_GITLEAKS;
    const scans = join(stub, 'scans');
    write(stub, { broken: `#!/bin/sh\necho x >> '${scans}'\nexit 3\n` });
    chmodSync(join(stub, 'broken'), 0o755);
    process.env.TREE_WEB_GITLEAKS = join(stub, 'broken');
    try {
      page = serve({ recheckMs: 60_000 });
      expect(await page.post('w-7', say('one'))).toMatchObject({ waiting: true });
      await Bun.sleep(1000);
      expect(readFileSync(scans, 'utf8')).toBe('x\n');
      page.server.stop();
      page = serve({ recheckMs: 100 });
    } finally {
      process.env.TREE_WEB_GITLEAKS = bin;
    }
    await until(() => texts('w-7').length === 1);
  });

  it('that is never read, while others are, is given up as not checked, and the queue goes on', async () => {
    await start('w-8');
    page = serve({ recheckMs: 300 });
    const watch = watching(page, 'w-8');
    const quote = { pane: '2-plan/1-flow.tree.json', node: 'a' };
    const first = await page.post('w-8', say('NEVER-READ this', { quote }));
    expect(first).toMatchObject({ waiting: true });
    for (const t of ['two', 'three']) await page.post('w-8', say(t));
    expect(texts('w-8')).toEqual([]);
    await until(() => texts('w-8').length === 2);
    const [a, , , gone, ...rest] = mine('w-8');
    expect(gone).toMatchObject({ kind: 'held', failed: true, waited: a?.id, run: a?.run, quote });
    expect(rest.map((e) => e.text)).toEqual(['two', 'three']);
    await until(() => chat('w-8').filter((e) => e.state === 'delivered').length === 3);
    const handed = await watch.stop();
    expect(handed).toHaveLength(3);
    expect(JSON.stringify(handed)).not.toContain('NEVER-READ');
  });

  it("is never given up for one model's usage limit, though the other model reads", async () => {
    await start('w-10');
    page = serve({ recheckMs: 0 });
    judge('ONLY-SONNET');
    // A push is read by the stronger model.
    expect(await page.post('w-10', say('please push it'))).toMatchObject({ waiting: true });
    for (let i = 0; i < 5; i++) await page.post('w-10', say(`text ${String(i)}`));
    await Bun.sleep(500);
    expect(new Set(mine('w-10').map((e) => e.kind))).toEqual(new Set(['waiting']));
  });

  it('is never given up while the judge reads nothing at all', async () => {
    await start('w-9');
    page = serve({ recheckMs: 50 });
    judge('claude -p exited 1: it broke');
    await page.post('w-9', say('one'));
    await Bun.sleep(3000);
    expect(mine('w-9').map((e) => e.kind)).toEqual(['waiting']);
  });
});

describe('an answer in words while the judge is unavailable', () => {
  const pane = '2-questions/1-questions.tree.json';
  const words = { kind: 'decision', pane, q: 'q1', other: 'neither, use blue' };
  const asked = async (s: string, recheckMs = 100) => {
    page?.server.stop();
    await start(s);
    page = serve({ recheckMs });
    const options = [
      { id: 'a', label: 'Red' },
      { id: 'b', label: 'Green' },
    ];
    const question = { do: 'question', text: 'Which?', options };
    expect(await askAt(page, `/api/s/${s}/act`, question)).toMatchObject({ run: { ok: true } });
    return page;
  };
  const pending = async (s: string) => page?.get(`s/${s}/pending`);
  const answerOf = (s: string) =>
    (JSON.parse(readFileSync(join(root, s, pane), 'utf8')) as { questions: { answer?: unknown }[] })
      .questions[0]?.answer;

  it('waits, its question says so without its text, and then reaches the agent as an answer', async () => {
    const page = await asked('a-1');
    judge(SIGNED_OUT);
    const sent = (await page.post('a-1', words)) as Line;
    expect(sent).toMatchObject({ ok: true, waiting: true });
    const list = await pending('a-1');
    expect(list).toMatchObject({
      count: 0,
      items: [{ q: 'q1', state: 'waiting_on_guard', other: { id: sent.id, run: sent.run } }],
    });
    expect(JSON.stringify([list, mine('a-1')])).not.toContain('use blue');
    const brief = await briefAt(page, 'a-1');
    expect(brief).toContain('answered in words, which waits for the guard');
    expect(brief).not.toContain('use blue');
    judge('ok');
    await until(() => mine('a-1').length === 2);
    expect(mine('a-1')[1]).toMatchObject({
      kind: 'decision',
      pane,
      q: 'q1',
      other: 'neither, use blue',
      waited: sent.id,
    });
    expect(await pending('a-1')).toMatchObject({ items: [{ state: 'waiting_on_claude' }] });
    expect(answerOf('a-1')).toBeUndefined();
  });

  it('is dropped when an option is chosen meanwhile, on the page or by the agent part', async () => {
    for (const [s, how] of [
      ['a-2', 'page'],
      ['a-3', 'agent'],
    ] as const) {
      const page = await asked(s);
      judge(SIGNED_OUT);
      const sent = (await page.post(s, words)) as Line;
      await page.post(s, say('after it'));
      if (how === 'page') {
        const { kind, q } = words;
        expect(await page.post(s, { kind, pane, q, option: 'b' })).toMatchObject({ ok: true });
      } else {
        const decide = { do: 'decide', pane: '2.questions', q: 'q1', option: 'b' };
        expect(await askAt(page, `/api/s/${s}/act`, decide)).toMatchObject({ run: { ok: true } });
      }
      const watch = watching(page, s);
      judge('ok');
      await until(() => texts(s).length === 1);
      const dropped = mine(s).filter((e) => e.kind === 'dropped');
      expect(dropped).toMatchObject([{ waited: sent.id, run: sent.run, pane, q: 'q1' }]);
      expect(mine(s).filter((e) => e.other !== undefined)).toEqual([]);
      expect(answerOf(s)).toBe('b');
      await until(() => chat(s).some((e) => e.state === 'delivered'));
      const handed = JSON.stringify(await watch.stop());
      expect(handed).toContain('after it');
      expect(handed).not.toContain('dropped');
      expect(handed).not.toContain('use blue');
      expect(await briefAt(page, s)).not.toContain('dropped');
    }
  });

  it('that is never read is given up with its question, which is open again', async () => {
    const page = await asked('a-4', 50);
    const sent = (await page.post('a-4', { ...words, other: 'NEVER-READ' })) as Line;
    expect(sent).toMatchObject({ waiting: true });
    await until(() => mine('a-4').length === 2);
    expect(mine('a-4')[1]).toMatchObject({
      kind: 'held',
      failed: true,
      waited: sent.id,
      pane,
      q: 'q1',
    });
    expect(await pending('a-4')).toMatchObject({ count: 1, items: [{ state: 'open' }] });
  });
});
