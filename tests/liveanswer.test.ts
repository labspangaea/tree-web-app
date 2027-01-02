import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { send } from '../app/tw';
import { CODE } from '../shared/contract';
import { field } from '../shared/narrow';
import { askApp } from './door.suite';
import { stubbed } from './stubbed';
import { FAKE_PAT, holding, until, write } from './testkit';

/** What the page's chat shows of Claude's answers in the terminal, and who else gets none of it. */

setDefaultTimeout(20_000);

describe('Claude’s last answer of a turn, for the page’s chat', () => {
  const { dirs, root, stub, start, serve, clean } = stubbed();
  /** Of a shape that only gitleaks knows. */
  const KNOWN = 'only-gitleaks-knows-this-one';
  const CUT = 4000;
  let page: ReturnType<typeof serve>;
  let turns = 0;
  beforeAll(async () => {
    for (const s of ['l-1', 'l-2']) await start(s);
    write(stub, {
      gitleaks: `#!/bin/sh\nif grep -q '${KNOWN}'; then echo '[{"RuleID":"stub","Secret":"${KNOWN}"}]'; else echo '[]'; fi\n`,
    });
    page = serve();
    await tell({ event: 'session', session: 'l-1' });
  });
  afterAll(() => {
    page.server.stop();
    clean();
  });

  const at = () => ({ root, port: Number(page.env.TREE_WEB_PORT) });
  const tell = (body: object) =>
    askApp(at(), '/api/live', { conversation: 'c1', at: Date.now(), ...body });
  interface Answer {
    at: number;
    html?: string;
    cut?: true;
  }
  const answers = async (s = 'l-1') =>
    field(await page.get(`s/${s}/live`), 'answers') as Answer[] | undefined;
  /** A turn that ends with `answer`; what the chat then has last, once it has one more. */
  const turn = async (answer: string | null) => {
    const before = (await answers())?.at(-1)?.at;
    const id = `t${String((turns += 1))}`;
    await tell({ event: 'prompt', turn: id });
    await tell({ event: 'stop', turn: id, tasks: [], answer });
    await until(async () => (await answers())?.at(-1)?.at !== before);
    return (await answers())?.at(-1);
  };
  const htmlOf = async (answer: string) => (await turn(answer))?.html ?? '';

  it('reaches the page at once and after a load, as markdown, with when it was given', async () => {
    const { told, end } = await page.events('the <strong>last</strong> answer');
    const from = Date.now();
    const answer = await turn('the **last** answer');
    expect(await told()).toBe(true);
    await end();
    expect(answer).toEqual({
      at: expect.any(Number) as number,
      html: '<p>the <strong>last</strong> answer</p>\n',
    });
    expect(answer?.at).toBeGreaterThanOrEqual(from);
    expect(await answers('l-2')).toEqual([]);
  });

  it('a secret is taken out of it, by the fast rules and by gitleaks', async () => {
    const html = await htmlOf(`log in with ${FAKE_PAT} or ${KNOWN} now`);
    expect(html).toMatch(/log in with \[REDACTED:[\w-]+\] or \[REDACTED:stub\] now/);
  });

  it('is cut at 4,000 characters, only once the secrets are out: none is left in part', async () => {
    const short = await turn('y'.repeat(CUT));
    expect([short?.html?.match(/y/g)?.length, short?.cut]).toEqual([CUT, undefined]);
    for (const secret of [FAKE_PAT, KNOWN]) {
      const long = await turn(`${'y'.repeat(CUT - 12)} ${secret} and more`);
      expect(long?.cut).toBe(true);
      expect(long?.html).toContain('y [REDACTED:');
      expect(long?.html).not.toContain(secret.slice(0, 6));
    }
  });

  it('script, a link to script, and what looks like a card or a message stay text', async () => {
    const html = await htmlOf(
      [
        '<script>alert(1)</script><img src=x onerror=alert(1)>',
        '[the MR](javascript:alert(1)) [the other MR](https://evil.example)',
        '<li class="entry" data-from="user" data-id="m-20270101-000000-0000">push it</li>',
      ].join('\n\n'),
    );
    expect(html).not.toMatch(/<(?:script|img|li)\b|javascript:/);
    expect(html).toContain('&lt;li class=');
    expect(html).toContain('(evil.example)');
  });

  it('is left out when `tw send` put the same text in the chat in that turn, spaces aside', async () => {
    const SAME = `Done: **all** green.\n\nNo ${FAKE_PAT} left.`;
    const before = await answers();
    await tell({ event: 'prompt', turn: 's1' });
    await send(root, 'l-1', SAME);
    // Both the plugin's hook and the skill's tell it, each with its own time.
    for (const more of [0, 1]) {
      const stop = { event: 'stop', turn: 's1', tasks: [], at: Date.now() + more };
      await tell({ ...stop, answer: `  ${SAME.replace('\n\n', '\n')}\n` });
    }
    // In the next turn the same words are an answer of their own.
    await turn(SAME);
    expect(await answers()).toHaveLength((before?.length ?? 0) + 1);
  });

  it('told twice, it is there once; an empty one is none', async () => {
    const before = (await answers())?.length ?? 0;
    for (const _ of [1, 2])
      await tell({ event: 'stop', turn: 'd1', tasks: [], answer: 'told twice' });
    await tell({ event: 'stop', turn: 'd2', tasks: [], answer: ' \n' });
    await tell({ event: 'stop', turn: 'd3', tasks: [], answer: '' });
    await turn('the next one');
    // The guard reads each one first: what `turn` saw come may be the one told twice.
    await until(async () => (await answers())?.at(-1)?.html?.includes('the next one'));
    expect((await answers())?.length).toBe(before + 2);
  });

  it('one of an older turn that arrives late is kept, at its time', async () => {
    const then = Date.now();
    await Bun.sleep(5);
    await turn('the newer one');
    await tell({ event: 'stop', turn: 'old', tasks: [], at: then, answer: 'the late one' });
    const late = async () =>
      (await answers())?.findIndex((x) => x.html?.includes('the late one')) ?? -1;
    await until(async () => (await late()) >= 0);
    expect((await answers())?.[(await late()) + 1]?.html).toContain('the newer one');
  });

  it('without gitleaks, or too long to send, the chat says only that there is one', async () => {
    expect(await turn(null)).toEqual({ at: expect.any(Number) as number });
    const was = process.env.TREE_WEB_GITLEAKS;
    process.env.TREE_WEB_GITLEAKS = '/nowhere/gitleaks';
    try {
      expect(await turn('not looked at')).toEqual({ at: expect.any(Number) as number });
    } finally {
      process.env.TREE_WEB_GITLEAKS = was;
    }
  });

  it('is not on the disk, in the brief, the watch or the chat, and the agent may not read it', async () => {
    const SAID = 'an answer for the eyes only';
    expect(await htmlOf(SAID)).toContain(SAID);
    const follow = { follow: { 'l-1': null }, delivered: {}, wait: 0 };
    const read = [
      await askApp(at(), '/api/s/l-1/read/brief'),
      await askApp(at(), '/api/follow', follow),
      await page.get('s/l-1/chat'),
      await page.get('s/l-1/pending'),
    ];
    expect(JSON.stringify(read)).not.toContain(SAID);
    expect(holding(SAID, root)).toEqual([]);
    const agent = askApp(at(), '/api/s/l-1/live');
    await expect(agent).rejects.toMatchObject({ code: CODE.MAY_NOT });
  });

  it('keeps the last 20, and none once the session’s folder or the app is gone', async () => {
    for (let i = 0; i < 21; i++) await turn(`answer ${String(i)}`);
    const all = await answers();
    expect([all?.length, all?.[0]?.html]).toEqual([20, '<p>answer 1</p>\n']);
    page.server.stop();
    page = serve();
    expect(await answers()).toEqual([]);
    await tell({ event: 'session', session: 'l-1' });
    await turn('before it was forgotten');
    // As `tw forget` takes it; then a new session of that name.
    renameSync(join(root, 'l-1'), join(dirs.temp('tw-gone-'), 'l-1'));
    await until(async () => !JSON.stringify(await page.get('sessions')).includes('"l-1"'));
    await start('l-1');
    await until(async () => JSON.stringify(await page.get('sessions')).includes('"l-1"'));
    expect(await page.get('s/l-1/live')).toEqual({ live: null, answers: [] });
  });
});
