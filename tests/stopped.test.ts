/**
 * `tw resume --force` and `tw forget` whose `tw` is stopped between two of its requests: the app can't see
 * that at once, and may replace or delete nothing before one asks again.
 */
import { afterAll, beforeAll, expect, it, setDefaultTimeout } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setStore } from '../app/store';
import { startServer, type TreeWebServer } from '../app/tw';
import { newSecret } from '../shared/contract';
import { field } from '../shared/narrow';
import { HTTP } from '../shared/wire';
import { askApp, askOnce } from './door.suite';
import { stubbed } from './stubbed';
import { git, until, write } from './testkit';

setDefaultTimeout(30_000);
const JUDGE_MS = 700;
const LEFT_MS = 2500;
const { root, repo, dirs, start, clean } = stubbed();
const store = join(dirs.temp('tw-store-'), 'store.git');
let srv: TreeWebServer;
beforeAll(async () => {
  git(dirs.temp('tw-in-'), 'init', '-q', '--bare', '-b', 'main', store);
  await setStore(root, `file://${store}`, 'terminal');
  const short = { jobWaitMs: 100, jobLeftMs: LEFT_MS };
  srv = startServer({ root, port: 0, lanPort: 0, setupPort: 0, ...short });
});
afterAll(() => {
  srv.stop();
  clean();
});

const app = () => ({ root, port: srv.port });
const mine = (s: string) => join(root, s, '1-issue/9-mine.md');
const sessionFile = (s: string) => join(root, s, 'session.json');
/** Session `s`, saved, closed when it is to be forgotten, and with a file here that no save has. */
async function changed(s: string, closed: boolean) {
  await start(s);
  await askApp(app(), `/api/s/${s}/act`, { do: 'save', job: newSecret() });
  if (closed) {
    const was = JSON.parse(readFileSync(sessionFile(s), 'utf8')) as object;
    write(root, {
      [`${s}/session.json`]: JSON.stringify({ ...was, closed: '2026-11-02T08:00:00Z' }),
    });
  }
  write(root, { [`${s}/1-issue/9-mine.md`]: 'only here\n' });
}
const resume = (s: string) =>
  ['/api/act', { do: 'resume', query: s, repos: { app: repo }, force: true }] as const;
const forget = (s: string) => [`/api/s/${s}/act`, { do: 'forget', redacted: false }] as const;

/** Its first request, answered while the judge still reads; then nobody asks. The job's id. */
async function begun([path, body]: ReturnType<typeof resume | typeof forget>): Promise<string> {
  process.env.JUDGE_MS = String(JUDGE_MS);
  try {
    const { status, said } = await askOnce(app(), path, { ...body, job: newSecret() });
    expect(status).toBe(HTTP.ACCEPTED);
    return String(field(said, 'job'));
  } finally {
    // The judge that runs has it; the next ones are quick.
    await Bun.sleep(JUDGE_MS / 2);
    Reflect.deleteProperty(process.env, 'JUDGE_MS');
  }
}

it.each([
  ['resume --force', resume, false],
  ['forget', forget, true],
] as const)(
  'tw %s stopped between two requests: the session stays as it is',
  async (_, call, closed) => {
    const s = closed ? 'forgotten' : 'resumed';
    await changed(s, closed);
    const before = readFileSync(sessionFile(s), 'utf8');
    const job = await begun(call(s));
    // Longer than the judge, and than the app goes on for a request that is late.
    await Bun.sleep(JUDGE_MS + LEFT_MS + 1500);
    expect(existsSync(mine(s))).toBe(true);
    expect(readFileSync(sessionFile(s), 'utf8')).toBe(before);
    const answer = await askApp(app(), `/api/jobs/${job}`).catch(String);
    expect(JSON.stringify(answer)).toContain('waits no longer');
  },
);

it.each([
  ['resume --force', resume, false],
  ['forget', forget, true],
] as const)('tw %s whose next request comes a little late goes on', async (_, call, closed) => {
  const s = closed ? 'forgotten-late' : 'resumed-late';
  await changed(s, closed);
  const job = await begun(call(s));
  await Bun.sleep(LEFT_MS / 2);
  expect(existsSync(mine(s))).toBe(true);
  await askApp(app(), `/api/jobs/${job}`);
  await until(() => !existsSync(mine(s)));
  expect(existsSync(sessionFile(s))).toBe(!closed);
});
