import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { beat, GRACE_MS, isWatched, unwatched, WATCHING_DIR } from '../app/watching';
import { field } from '../shared/narrow';
import { askApp } from './door.suite';
import { stubbed } from './stubbed';

/** Who watches a session: the heartbeat of `tw watch`, and who says so when there is none. */

setDefaultTimeout(20_000);
const { root, start, serve, clean } = stubbed();
let page: ReturnType<typeof serve>;
beforeAll(async () => {
  for (const s of ['w-1', 'w-2']) await start(s);
  page = serve();
});
afterAll(() => {
  page.server.stop();
  clean();
});

const file = (s: string) => join(root, WATCHING_DIR, s);
const age = (path: string, ms: number) => {
  const at = new Date(Date.now() - ms);
  utimesSync(path, at, at);
};
const ask = (path: `/${string}`, body?: object) =>
  askApp({ root, port: Number(page.env.TREE_WEB_PORT) }, path, body);
const briefOf = async () => field(await ask('/api/s/w-1/read/brief'), 'text');
const said = async (s: string) => {
  const list = (await page.get('sessions')) as {
    id: string;
    unwatched?: { text: string; paste: string };
  }[];
  return list.find((x) => x.id === s)?.unwatched;
};
const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return true;
    await Bun.sleep(50);
  }
  return false;
};

describe('who watches a session', () => {
  it('a request to follow leaves a heartbeat, and brief and sessions stop naming its command', async () => {
    const command = /watch: none is running, .*Monitor: tw watch w-1\n/;
    expect(await briefOf()).toMatch(command);
    const listed = async (s: string) => {
      const list = field(await ask('/api/read/sessions'), 'sessions') as { s: string }[];
      return list.find((x) => x.s === s);
    };
    expect(await listed('w-1')).toMatchObject({ watch: 'tw watch w-1' });
    const body = { follow: { 'w-1': null }, delivered: {}, wait: 1 };
    const waits = ask('/api/follow', body);
    expect(await until(() => existsSync(file('w-1')))).toBe(true);
    expect(await briefOf()).not.toContain('watch: none');
    expect(await listed('w-1')).not.toHaveProperty('watch');
    expect(await listed('w-2')).toHaveProperty('watch');
    await waits;
    age(file('w-1'), GRACE_MS / 2);
    expect(await briefOf()).toMatch(command);
  });

  it('the page hears it only after the grace, and again when a watch is back', async () => {
    beat(root, 'w-2');
    age(file('w-2'), GRACE_MS / 2);
    expect(isWatched(root, 'w-2')).toBe(false);
    expect(await said('w-2')).toBeUndefined();
    await Bun.sleep(200); // the server's poll has seen it watched
    const { told, end } = await page.events('w-2/session.json');
    age(file('w-2'), GRACE_MS + 1000);
    expect(await told()).toBe(true);
    const heard = await said('w-2');
    expect(heard?.text).toContain('What you send waits until Claude picks this session up');
    expect(heard?.paste).toBe('Continue tree-web session w-2');
    beat(root, 'w-2');
    expect(await told()).toBe(true);
    expect(await said('w-2')).toBeUndefined();
    await end();
  });

  it('a session never watched gets the grace from its start', () => {
    mkdirSync(join(root, 'w-3'));
    expect(unwatched(root, 'w-3')).toBeUndefined();
    const made = join(root, 'w-1', 'session.json');
    expect(readFileSync(made, 'utf8')).toContain('"title"');
  });
});
