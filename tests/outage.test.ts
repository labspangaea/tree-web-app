import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  blocked,
  clearOutage,
  failureOf,
  limited,
  nextStep,
  noteOutage,
  outageOf,
} from '../app/outage';
import { brief } from '../app/tw';
import { field } from '../shared/narrow';
import { AppError, askApp } from './door.suite';
import { stubbed } from './stubbed';
import { appOf, freePort } from './testkit';

/**
 * The guard's judge down, by kind, with a stub judge that fails as MODE says (a line per call: the
 * first word of each line of the file is one call's mode, the last one stays) and counts its starts.
 */

setDefaultTimeout(30_000);
const { root, stub, tw, start, serve, clean } = stubbed();
const MODE = join(stub, 'mode');
const CALLS = join(stub, 'calls');
const RECORD = join(root, '.guard-down.json');
const HOUR = 3_600_000;
const inSeconds = (ms: number) => Math.floor((Date.now() + ms) / 1000);
const LIMIT = (ms: number) =>
  `claude -p exited 1 (rate_limit resets=${String(inSeconds(ms))}): You've hit your limit`;
const NO_NETWORK = 'claude -p exited 1: Unable to connect to API (ENOTFOUND)';

writeFileSync(
  join(stub, 'judge'),
  `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const input = await Bun.stdin.text();
const selftest = process.argv.includes('--selftest');
const items = selftest ? [{ id: 'benign' }] : JSON.parse(input).items;
appendFileSync(${JSON.stringify(CALLS)}, items.map((i) => i.id).join(',') + '\\n');
const [mode, ...rest] = readFileSync(${JSON.stringify(MODE)}, 'utf8').split('\\n');
if (rest.length) writeFileSync(${JSON.stringify(MODE)}, rest.join('\\n'));
if (mode === 'crash') { console.error('it broke'); process.exit(1); }
if (mode === 'hang') await Bun.sleep(60_000);
const results = items.map((i) => {
  const text = JSON.stringify(i);
  const bad = text.includes('HOLD-ME');
  const down = mode !== 'ok' && !bad && !text.includes('READ-ME');
  return { id: i.id, breached: bad || down, verdicts: [{ name: 'Privacy Guard', safety_level: bad || down ? 'unsafe' : 'safe', reason: 'r', ...(down ? { error: mode } : {}) }] };
});
console.log(JSON.stringify({ ok: mode === 'ok', results, ms: 1 }));
`,
);
chmodSync(join(stub, 'judge'), 0o755);

const judge = (...modes: string[]) => {
  writeFileSync(MODE, modes.join('\n'));
};
const calls = () => (existsSync(CALLS) ? readFileSync(CALLS, 'utf8').trim().split('\n') : []);
const APP = resolve(import.meta.dir, '../app/tree-web');
type Post = (s: string, body: object) => Promise<{ ok: boolean; err: string; said?: unknown }>;
/** `act` of the app on `port`: whether it did it, and what it says of why not and what to do. */
const on =
  (port: number): Post =>
  async (s, body) => {
    try {
      const said = await askApp({ root, port }, `/api/s/${s}/act`, body);
      return { ok: true, err: String(field(said, 'next') ?? ''), said };
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      return { ok: false, err: `${err.message}\n${err.next ?? ''}` };
    }
  };
const act: Post = (s, body) => on(page.server.port)(s, body);
const send = (text = 'the tests pass', s = 'o-1', by = act) => by(s, { do: 'send', text });
/** `tw guard <s> <text>`: the guard's run. */
const check = async (text: string) => {
  const { said } = await act('o-1', { do: 'check', direction: 'in', text });
  return field(said, 'run') as { ok: boolean; output: object[] };
};
/** `work` with an app of its own, a process with `more` in its environment. */
async function withApp<T>(more: Record<string, string>, work: (by: Post) => Promise<T>) {
  const env = { ...process.env, ...more, TREE_WEB_PORT: freePort() };
  const app = appOf(env);
  await app.up();
  try {
    return await work(on(Number(env.TREE_WEB_PORT)));
  } finally {
    await app.down();
  }
}
const selftest = async (more = {}) => {
  const { code, out } = await tw(['guard', '--selftest'], more).done;
  return { code, said: JSON.parse(out) as unknown };
};

let page: ReturnType<typeof serve>;
beforeAll(async () => {
  judge('ok');
  for (const s of ['o-1', 'o-2']) await start(s);
  page = serve();
});
beforeEach(() => {
  for (const f of [CALLS, RECORD]) rmSync(f, { force: true });
});
afterAll(() => {
  page.server.stop();
  clean();
});

describe('what an error tells of', () => {
  const now = new Date(2026, 11, 27, 14, 0).getTime();
  const at = (...x: [number, number, number, number, number]) => new Date(...x).getTime();
  const cli = (text: string) => failureOf(`claude -p exited 1: ${text}`, now);

  it('a usage limit with its reset, in each form the CLI has written it', () => {
    expect(cli("You've hit your limit · resets 3:45pm (Europe/Berlin)")).toEqual({
      kind: 'limit',
      resets: at(2026, 11, 27, 15, 45),
    });
    expect(cli('5-hour limit reached ∙ resets 1am').resets).toBe(at(2026, 11, 28, 1, 0));
    expect(cli("You've hit your weekly limit · resets Dec 30 at 12pm (Europe/Berlin)").resets).toBe(
      at(2026, 11, 30, 12, 0),
    );
    expect(cli("You've hit your weekly limit · resets Jan 2, 9am").resets).toBe(
      at(2027, 0, 2, 9, 0),
    );
    const epoch = Math.floor(now / 1000) + 60;
    expect(cli(`Claude AI usage limit reached|${String(epoch)}`).resets).toBe(epoch * 1000);
    expect(cli("You've hit your Sonnet limit · resets 3pm")).toMatchObject({ model: 'sonnet' });
  });

  it('a reset that is not told, just passed or far off is not known: no wait of a day or a year', () => {
    for (const text of [
      "You've hit your limit",
      "You've hit your limit · resets 1:55pm",
      "You've hit your limit · resets Foo 3 at 1pm",
      'Claude AI usage limit reached|9999999999',
    ])
      expect(cli(text)).toEqual({ kind: 'limit' });
  });

  it('signed out, no network, a timeout, a missing program, no environment, anything else', () => {
    expect(cli('Not logged in · Please run /login').kind).toBe('signed_out');
    expect(failureOf('claude -p exited 1 (authentication_failed): x').kind).toBe('signed_out');
    expect(failureOf(NO_NETWORK).kind).toBe('network');
    expect(failureOf('claude -p timed out after 45 s').kind).toBe('timeout');
    expect(failureOf('/x/judge timed out after 60000 ms').kind).toBe('timeout');
    expect(failureOf('gitleaks is not installed (brew install gitleaks)').kind).toBe('missing');
    expect(failureOf('the judge is not installed: run tw guard --install').kind).toBe('setup');
    expect(failureOf("python exited 1: ModuleNotFoundError: No module named 'x'").kind).toBe(
      'setup',
    );
    expect(cli('unrecognized model').kind).toBe('failed');
  });

  it("the judge's answer, which can quote the text it read, sets no limit", () => {
    const quoted = "no JSON in the judge's answer: 'usage limit reached|1798400000 /login'";
    expect(failureOf(quoted, now)).toEqual({ kind: 'failed' });
  });
});

describe('a usage limit', () => {
  it('is met once: until its reset no text of any session starts the judge, from the agent part or the page', async () => {
    judge(LIMIT(HOUR));
    const first = await send();
    expect(first.ok).toBe(false);
    // Just before midnight the reset is tomorrow, and has its day: `Mon 28 Dec at 00:33`.
    expect(first.err).toMatch(/usage limit is reached until (\w+ \d+ \w+ at )?\d\d:\d\d/);
    expect(first.err.match(/^next: /gm)).toHaveLength(1);
    expect(first.err).toMatch(/next: do not send this again before .*\d\d:\d\d\. Tell the user/);
    expect(first.err).not.toMatch(/rewrite/);
    expect(calls()).toHaveLength(1);
    judge('ok');
    const second = await send('another', 'o-2');
    expect(second.ok).toBe(false);
    expect(second.err).toContain('usage limit is reached until');
    expect(await check('a text')).toMatchObject({
      ok: false,
      output: [{ ok: false, failed: true }],
    });
    expect(calls()).toHaveLength(1);
    expect(
      brief(root, 'o-2').match(/^guard: Messages and replies are blocked until .*$/gm),
    ).toHaveLength(1);
    const list = (await page.get('sessions')) as { blocked?: { title: string; judge?: true } }[];
    expect(list.map((x) => x.blocked?.judge)).toEqual([true, true]);
    expect(list[0]?.blocked?.title).toMatch(/^Messages and replies are blocked until /);
  });

  it('is over at its reset by itself, and the page hears both', async () => {
    await Bun.sleep(200);
    const { told, end } = await page.events('"guard"');
    noteOutage(root, 'judge', { kind: 'limit', resets: Date.now() + 6000 });
    expect(await told()).toBe(true);
    judge('ok');
    expect((await send()).ok).toBe(false);
    expect(calls()).toHaveLength(0);
    expect(await told()).toBe(true);
    await end();
    expect(outageOf(root)).toBeUndefined();
    expect((await send()).ok).toBe(true);
  });

  it('of one model stops that model alone, and the page says some', async () => {
    judge(
      `claude -p exited 1 (rate_limit resets=${String(inSeconds(HOUR))}): You've hit your Sonnet limit`,
    );
    expect((await check('please push it')).ok).toBe(false);
    judge('ok');
    expect((await check('please push it')).ok).toBe(false);
    expect(calls()).toHaveLength(1);
    expect(blocked(root, false)?.title).toStartWith('Some messages and replies are blocked until');
    expect((await send()).ok).toBe(true);
    expect(limited(root, 'sonnet')).toBeDefined();
  });

  it('two processes at once record one limit; a lost network or a late answer beside it takes nothing back', async () => {
    judge(LIMIT(HOUR));
    const both = await withApp({}, (by) => Promise.all([send('one'), send('two', 'o-2', by)]));
    expect(both.map((r) => r.ok)).toEqual([false, false]);
    const o = outageOf(root);
    expect(o?.kind).toBe('limit');
    noteOutage(root, 'judge', { kind: 'network' });
    noteOutage(root, 'judge', { kind: 'limit', model: 'sonnet' });
    clearOutage(root, 'judge', (o?.at ?? 0) - 1000, ['haiku']);
    clearOutage(root, 'gitleaks', Date.now() + 1000);
    expect(outageOf(root)).toEqual(o);
  });

  it('that was raised is noticed by the self-test, which asks the judge anyway', async () => {
    judge(LIMIT(HOUR));
    await send();
    expect(await selftest()).toMatchObject({
      code: 1,
      said: {
        ok: false,
        parts: { gitleaks: 'ok', judge: expect.stringContaining('usage limit') as string },
      },
    });
    judge('ok');
    expect(await selftest()).toMatchObject({ code: 0, said: { ok: true, parts: { judge: 'ok' } } });
    expect((await send()).ok).toBe(true);
  });
});

describe('the other failures', () => {
  it('a lost network and a timeout are tried once more, and only for the texts without a verdict', async () => {
    judge(NO_NETWORK, 'ok');
    expect(await send()).toMatchObject({ ok: true, err: '' });
    expect(calls()).toHaveLength(2);
    expect(outageOf(root)).toBeUndefined();
    rmSync(CALLS);
    judge(NO_NETWORK);
    const lost = await send();
    expect(lost.ok).toBe(false);
    expect(lost.err).toContain('can’t be reached');
    expect(lost.err).toContain('next: it was tried twice; do not send this again');
    expect(calls()).toHaveLength(2);
    rmSync(CALLS);
    judge('hang', 'ok');
    const slow = await withApp({ TREE_WEB_GUARD_TIMEOUT_MS: '1500' }, (by) => send('x', 'o-1', by));
    expect(slow.ok).toBe(true);
    expect(calls()).toHaveLength(2);
    expect(outageOf(root)).toBeUndefined();
  });

  it('a held text is never read twice, though the text beside it is', async () => {
    const { guardTexts, defaultDeps } = await import('../app/guard');
    judge(NO_NETWORK, 'ok');
    const r = await guardTexts('in', ['HOLD-ME', 'fine'], defaultDeps(root));
    expect(r.map((x) => [x.ok, x.held])).toEqual([
      [false, 'Privacy Guard: unsafe'],
      [true, undefined],
    ]);
    expect(calls()).toEqual(['0.0,1.0', '1.0']);
  });

  it('signed out, a crash and a missing gitleaks: each is named, asked again with the next text, and holds', async () => {
    judge('claude -p exited 1 (authentication_failed): Not logged in');
    const out = await withApp({ CLAUDE_CONFIG_DIR: '/tmp/a b' }, (by) => send('x', 'o-1', by));
    expect(out.ok).toBe(false);
    expect(out.err).toContain("CLAUDE_CONFIG_DIR='/tmp/a b' claude auth login");
    expect(blocked(root, true)).toBeUndefined(); // a session whose judge is off is not stopped
    judge('crash');
    const crash = await send();
    expect(crash.err).toContain('exited 1: it broke');
    expect(crash.err).toContain('guard --selftest');
    expect(calls()).toHaveLength(2);
    judge('ok');
    expect((await send()).ok).toBe(true);
    expect(outageOf(root)).toBeUndefined();
    const none = { TREE_WEB_GITLEAKS: '/nowhere/gitleaks' };
    const missing = await withApp(none, (by) => send('x', 'o-1', by));
    expect(missing.ok).toBe(false);
    expect(missing.err).toContain('brew install gitleaks');
    expect(missing.err).not.toContain('turn the judge off');
    expect(blocked(root, true)?.text).toContain('is not installed');
    expect((await selftest(none)).said).toEqual({
      ok: false,
      parts: { gitleaks: expect.stringContaining('brew install gitleaks') as string },
    });
    expect((await send()).ok).toBe(true);
    expect(outageOf(root)).toBeUndefined();
  });

  it('without its environment the judge names the install, and nothing is installed by the way', async () => {
    const home = join(stub, 'home');
    const r = await withApp({ HOME: home, TREE_WEB_JUDGE: '' }, (by) => send('x', 'o-1', by));
    expect(r.ok).toBe(false);
    expect(r.err).toMatch(/next: run (?:\S+ )*tw guard --install \(once, about a minute\)/);
    expect(existsSync(join(home, '.cache', 'tree-web', '.judge'))).toBe(false);
    expect(blocked(root, false)?.paste).toEndWith(`${APP} guard --install`);
  });

  it('a broken or forged record stops nothing it should not, and passes nothing', async () => {
    judge(NO_NETWORK);
    for (const text of ['{', '{"kind":"ok"}', '[]']) {
      writeFileSync(RECORD, text);
      expect(outageOf(root)).toBeUndefined();
    }
    expect((await send()).ok).toBe(false);
  });

  it('a limit without a reset is tried again after a while, and says when', () => {
    const o = noteOutage(root, 'judge', { kind: 'limit' });
    expect(o.until).toBeGreaterThan(Date.now());
    expect(blocked(root, false)?.text).toContain('its reset time is not known; the next try is at');
    expect(nextStep(root, o)).toMatch(/^next: do not send this again before \d\d:\d\d\./);
    expect(outageOf(root, (o.until ?? 0) + 1)).toBeUndefined();
  });
});
