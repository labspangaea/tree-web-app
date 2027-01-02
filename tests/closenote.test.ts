import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
  setSystemTime,
} from 'bun:test';
import { chmodSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadSession } from '../app/tw';
import { setStore } from '../app/store';
import { repoUrl } from '../shared/links';
import { fakeHost } from './fakehost';
import { newSession } from './door.suite';
import { softKey } from './softkey';
import { stubbed } from './stubbed';
import { browser, git, storePasskey, tempDirs, until, write } from './testkit';

/**
 * Save, comment and close: the save's link on each of the session's issues, signed with the passkey.
 * The app, its git store and its files are the real ones; `gh` and `glab` are fakehost.ts, and git
 * finds the store's web address in a folder (`insteadOf`).
 */

setDefaultTimeout(60_000);
const { dirs, root, repo, clean } = stubbed();
const other = tempDirs();
const host = fakeHost(dirs.temp('tw-tracker-'));
const bare = dirs.temp('tw-close-store-');
const STORE = 'https://github.example.invalid/acme/tw-sessions';
/** The issues' threads on their hosts: one on GitHub, one on GitLab. */
const HUB = 'acme/demo#7';
const LAB = 'g/web#3';
const before = {
  TREE_WEB_GH: process.env.TREE_WEB_GH,
  TREE_WEB_GLAB: process.env.TREE_WEB_GLAB,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
};
const web = browser();
let origin = '';
let stop = () => undefined as void;
let key: Awaited<ReturnType<typeof softKey>>;

/** A checkout whose origin is `remote`. */
const checkout = (remote: string) => {
  const dir = dirs.temp('tw-close-code-');
  write(dir, { 'a.ts': 'x\n' });
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'first');
  git(dir, 'remote', 'add', 'origin', remote);
  return dir;
};
const hub = checkout('git@github.com:acme/demo.git');
const lab = checkout('git@gitlab.example.com:g/web.git');
/** The page's app has seen that `s` is open: it hears of it from the folder. */
const heard = (s: string) =>
  until(async () =>
    (await (await web.fetch(new URL('/api/sessions', origin))).text()).includes(`"${s}"`),
  );
/** The session made, or reopened, on `issue` (both, unless said). */
const start = async (s: string, issue = ['app#7', 'web#3'], at = root) => {
  const repos = [
    { name: 'app', path: hub, ref: 'HEAD' },
    { name: 'web', path: lab, ref: 'HEAD' },
  ];
  expect(await newSession(at, s, { issue, repos, steps: {} })).toMatchObject({ ok: true });
  if (at === root) await heard(s);
};

interface Plan {
  why: string | null;
  comment: {
    text: string;
    store: string;
    issues: { ref: string; url: string; public: boolean | null }[];
  } | null;
}
interface Answer {
  error?: string;
  challenge?: string;
  save?: { run: string; commit: string | null; tries: number };
  comments?: { ref: string; url: string; why: string | null }[];
}
const at = (s: string, path: string, from = origin) => new URL(`${from}/api/s/${s}/${path}`);
const planOf = async (s: string, from = origin) =>
  (await (await web.fetch(at(s, 'close', from))).json()) as Plan;
const post = async (s: string, path: string, body: unknown, from = origin) => {
  const res = await web.post(at(s, path, from), body, true);
  return { status: res.status, body: (await res.json()) as Answer };
};
const shownOf = ({ comment }: Plan) => ({
  text: comment?.text ?? '',
  store: comment?.store ?? '',
  issues: (comment?.issues ?? []).map((i) => i.url),
});
/** The fields of a signed close: the prompt's text shown, its challenge asked for and signed. */
const signed = async (s: string, from = origin) => {
  const asked = await post(s, 'close/challenge', shownOf(await planOf(s, from)), from);
  const challenge = asked.body.challenge ?? '';
  expect([asked.status, asked.body.error]).toEqual([200, undefined]);
  const assertion = await key.sign(challenge, from);
  return { save: true, comment: true, challenge, assertion };
};
const closeSigned = async (s: string, from = origin) =>
  post(s, 'close', await signed(s, from), from);

/** `work` with another computer's app, on a root of its own with the passkey and `store` set. */
const elsewhere = async (store: string, work: (own: string, there: string) => Promise<void>) => {
  const own = other.temp('tw-other-root-');
  const srv = web.startServer({ root: own, port: 0, lanPort: 0, setupPort: 0 });
  const there = `http://localhost:${String(srv.port)}`;
  try {
    storePasskey(own, key, there);
    await setStore(own, store, 'page');
    await work(own, there);
  } finally {
    srv.stop();
  }
};

const commits = () => Number(git(bare, 'rev-list', '--count', '--all'));
const stampsOf = (s: string) =>
  git(bare, 'ls-tree', '--name-only', `main:sessions/${s}`)
    .split('\n')
    .filter((x) => /^\d{8}-\d{6}$/.test(x))
    .sort();
/** What a reader with access to the store sees at the link of `body`: the save there, its stamp. */
const opened = (body: string, s: string) => {
  const link = /\[open the save\]\((\S+)\)/.exec(body)?.[1] ?? '';
  const m = /^(.+)\/tree\/([0-9a-f]{40})\/(sessions\/[a-z0-9-]+\/(\d{8}-\d{6}))$/.exec(link);
  expect([link, m?.[1]]).toEqual([link, STORE]);
  const [, , sha = '', folder = '', stamp = ''] = m ?? [];
  git(bare, 'merge-base', '--is-ancestor', sha, 'main'); // throws when the commit is not in the store
  const save = JSON.parse(git(bare, 'show', `${sha}:${folder}/save.json`)) as { s: string };
  expect(save.s).toBe(s);
  return stamp;
};
/** The time a comment gives, as an instant. */
const timeIn = (body: string) => {
  const m = /was saved on (\d+ \w+ \d{4}), (\d\d:\d\d) \(([+-]\d\d:\d\d)\): /.exec(body);
  return Date.parse(`${m?.[1] ?? ''} ${m?.[2] ?? ''}:00 GMT${m?.[3] ?? ''}`);
};
const stampTime = (stamp: string) =>
  Date.parse(stamp.replace(/^(....)(..)(..)-(..)(..)..$/, '$1-$2-$3T$4:$5:00Z'));
const bodies = (thread: string) => host.comments(thread).map((c) => c.body);
const [onHub, onLab] = [(s: string) => mine(HUB, s), (s: string) => mine(LAB, s)];
/** The comments about session `s`. */
const mine = (thread: string, s: string) => bodies(thread).filter((b) => b.includes(`**${s}**`));

beforeAll(async () => {
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  const config = join(dirs.temp('tw-close-git-'), 'config');
  write(dirname(config), { config: `[url "file://${bare}"]\n\tinsteadOf = ${STORE}.git\n` });
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.TREE_WEB_GH = host.gh;
  process.env.TREE_WEB_GLAB = host.glab;
  const srv = web.startServer({ root, port: 0, lanPort: 0, setupPort: 0 });
  stop = () => {
    srv.stop();
  };
  origin = `http://localhost:${String(srv.port)}`;
  key = await softKey();
  storePasskey(root, key, origin);
  await setStore(root, `${STORE}.git`, 'page');
});
beforeEach(() => {
  host.set({});
});
afterAll(() => {
  stop();
  setSystemTime();
  for (const [name, value] of Object.entries(before))
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  other.clean();
  clean();
});

describe('Save, comment and close', () => {
  it('1: saves, closes, and leaves one comment on each issue, whose link opens that save also after later ones', async () => {
    await start('tw-1');
    const done = await closeSigned('tw-1');
    expect(done).toMatchObject({
      status: 200,
      body: {
        comments: [
          { ref: 'app#7', why: null },
          { ref: 'web#3', why: null },
        ],
      },
    });
    expect(loadSession(root, 'tw-1').closed).toBeDefined();
    const [stamp = ''] = stampsOf('tw-1');
    for (const thread of [HUB, LAB]) {
      const [body = '', more] = mine(thread, 'tw-1');
      expect(more).toBeUndefined();
      expect(opened(body, 'tw-1')).toBe(stamp);
      expect(timeIn(body)).toBe(stampTime(stamp));
      // As its readers see it: the hidden mark is no text.
      expect(body.replace(/<!--.*?-->\s*/, '')).toMatch(
        /^The tree-web session \*\*tw-1\*\* about this issue was saved on \d+ \w+ \d{4}, \d\d:\d\d \([+-]\d\d:\d\d\): \[open the save\]\(\S+\)\. Only people with access to the session store can open it\.$/,
      );
    }
    for (let i = 0; i < 5; i++) {
      await start('tw-1');
      expect((await post('tw-1', 'close', { save: true })).status).toBe(200);
    }
    expect(stampsOf('tw-1')).not.toContain(stamp); // off the branch, as older saves go
    expect(opened(onHub('tw-1')[0] ?? '', 'tw-1')).toBe(stamp);
  });

  it('1: a push that had to be rebased links the commit the store holds', async () => {
    await start('tw-race', ['app#7']);
    await start('tw-rival', ['app#7']);
    const fields = await signed('tw-race');
    // Another machine pushes while this one's first push is under way: git refuses it once.
    const clone = join(dirs.temp('tw-close-rival-'), 'c');
    git(dirname(clone), 'clone', '-q', bare, 'c');
    write(clone, { 'sessions/elsewhere/note.txt': 'x\n' });
    git(clone, 'add', '.');
    git(clone, 'commit', '-qm', 'another machine');
    git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/rival');
    const hook = join(bare, 'hooks', 'update');
    write(bare, {
      'hooks/update': `#!/bin/sh\n[ "$1" = refs/heads/main ] || exit 0\nrm "$0"\nunset GIT_QUARANTINE_PATH\ngit update-ref refs/heads/main refs/heads/rival\n`,
    });
    chmodSync(hook, 0o755);
    const done = await post('tw-race', 'close', fields).finally(() => {
      rmSync(hook, { force: true });
    });
    expect(done).toMatchObject({ status: 200, body: { save: { tries: 2 } } });
    expect(opened(onHub('tw-race')[0] ?? '', 'tw-race')).toBe(stampsOf('tw-race')[0] ?? '');
  });

  it('2: closed this way again, also from another computer, our comment is changed and nobody else’s', async () => {
    await start('tw-2');
    expect((await closeSigned('tw-2')).status).toBe(200);
    const [first = ''] = onHub('tw-2');
    // Someone copied our comment, hidden mark and all, after it.
    for (const thread of [HUB, LAB]) host.add(thread, 'someone', first);
    await start('tw-2');
    expect((await closeSigned('tw-2')).status).toBe(200);

    await elsewhere(`${STORE}.git`, async (own, there) => {
      await start('tw-2', undefined, own);
      expect((await closeSigned('tw-2', there)).status).toBe(200);
    });
    const newest = stampsOf('tw-2').at(-1) ?? '';
    for (const thread of [HUB, LAB]) {
      const about = host.comments(thread).filter((c) => c.body.includes('**tw-2**'));
      expect(about.map((c) => c.author).sort()).toEqual(['me', 'someone']);
      expect(about.find((c) => c.author === 'someone')?.body).toBe(first);
      expect(opened(about.find((c) => c.author === 'me')?.body ?? '', 'tw-2')).toBe(newest);
    }
  });

  it('2: the comment of a session whose name only starts the same is another one', async () => {
    await start('tw-2-b', ['app#7']);
    expect((await closeSigned('tw-2-b')).status).toBe(200);
    expect(onHub('tw-2-b')).toHaveLength(1);
    expect(host.comments(HUB).filter((c) => c.body.includes('**tw-2**'))).toHaveLength(2);
  });

  it('3: a save whose push fails leaves the session open and every issue untouched, and says so', async () => {
    // In a root of its own: the save's commit waits in its clone for the next save.
    await elsewhere(`${STORE}.git`, async (own, there) => {
      await start('tw-3', undefined, own);
      const fields = await signed('tw-3', there);
      const written = host.writes();
      write(bare, { 'hooks/pre-receive': '#!/bin/sh\necho "no pushes today" >&2\nexit 1\n' });
      chmodSync(join(bare, 'hooks', 'pre-receive'), 0o755);
      try {
        const failed = await post('tw-3', 'close', fields, there);
        expect(failed.status).toBe(502);
        expect(failed.body.error).toMatch(
          /^not saved, so the session stays open: .*no pushes today/,
        );
      } finally {
        rmSync(join(bare, 'hooks', 'pre-receive'));
      }
      expect(loadSession(own, 'tw-3').closed).toBeUndefined();
      expect(host.writes()).toEqual(written);
    });
  });

  it('4: with nothing changed since the last save, the link opens that save', async () => {
    await start('tw-4', ['app#7']);
    expect((await closeSigned('tw-4')).status).toBe(200);
    const [stamp = ''] = stampsOf('tw-4');
    // Open again as that save has it: nothing in the session changed.
    const file = join(root, 'tw-4', 'session.json');
    const { closed: _, ...open } = loadSession(root, 'tw-4');
    write(dirname(file), { 'session.json': `${JSON.stringify(open, null, 2)}\n` });
    const chat = join(root, 'tw-4', 'chat.jsonl');
    const lines = readFileSync(chat, 'utf8').trim().split('\n');
    write(dirname(chat), {
      'chat.jsonl': `${lines.filter((l) => !l.includes('"kind":"close"')).join('\n')}\n`,
    });
    await heard('tw-4');
    const at = commits();
    const done = await closeSigned('tw-4');
    expect(done).toMatchObject({ status: 200, body: { save: { commit: null } } });
    expect([stampsOf('tw-4'), commits()]).toEqual([[stamp], at]);
    const [body = '', more] = onHub('tw-4');
    expect(more).toBeUndefined();
    expect(opened(body, 'tw-4')).toBe(stamp);
    expect(timeIn(body)).toBe(stampTime(stamp));
  });

  it('5: the prompt gets the comment, its issues, the store, and whether anyone can read each issue', async () => {
    await start('tw-5');
    const closed = await planOf('tw-5');
    expect(closed.why).toBeNull();
    expect(closed.comment?.text).toContain('The tree-web session **tw-5** about this issue');
    expect(closed.comment?.store).toBe(STORE);
    expect(closed.comment?.issues).toEqual([
      { ref: 'app#7', url: 'https://github.com/acme/demo/issues/7', public: false },
      { ref: 'web#3', url: 'https://gitlab.example.com/g/web/-/issues/3', public: false },
    ]);
    host.set({ public: true });
    expect((await planOf('tw-5')).comment?.issues.map((i) => i.public)).toEqual([true, true]);
    host.set({ public: true, down: ['g%2Fweb'] });
    expect((await planOf('tw-5')).comment?.issues.map((i) => i.public)).toEqual([true, null]);
  });

  it('5: a host that does not answer is one it can’t tell of, and the plain close does not wait for it', async () => {
    await start('tw-slow');
    host.set({ hangs: ['g%2Fweb'] });
    const asked = planOf('tw-slow');
    expect((await post('tw-slow', 'close', { save: true })).status).toBe(200);
    expect((await asked).comment?.issues.map((i) => i.public)).toEqual([false, null]);
  }, 20_000);

  it('6: an issue that can’t be reached is named with why; the session is closed and the other issue has its comment', async () => {
    await start('tw-6');
    const fields = await signed('tw-6');
    host.set({ down: ['g%2Fweb'] });
    const done = await post('tw-6', 'close', fields);
    expect(done.status).toBe(200);
    expect(done.body.comments).toEqual([
      { ref: 'app#7', url: 'https://github.com/acme/demo/issues/7', why: null },
      {
        ref: 'web#3',
        url: 'https://gitlab.example.com/g/web/-/issues/3',
        why: expect.stringContaining('Bad Gateway (HTTP 502)') as unknown as string,
      },
    ]);
    expect(loadSession(root, 'tw-6').closed).toBeDefined();
    expect([onHub('tw-6').length, onLab('tw-6').length]).toEqual([1, 0]);
  });
});

describe('7: what the passkey signed is what is posted, once', () => {
  /** `send` refused (400 or `status`): nothing saved, closed or posted. */
  const refused = async (s: string, send: () => Promise<{ status: number }>, status = 400) => {
    const was = [commits(), host.writes(), readdirSync(join(root, s, 'runs')).length];
    expect((await send()).status).toBe(status);
    expect(loadSession(root, s).closed).toBeUndefined();
    expect([commits(), host.writes(), readdirSync(join(root, s, 'runs')).length]).toEqual(was);
  };

  it('no signature, another key’s, or one for another session', async () => {
    await start('tw-7');
    await start('tw-7-b');
    const own = await signed('tw-7');
    await refused('tw-7', () => post('tw-7', 'close', { save: true, comment: true }));
    await refused('tw-7', () => post('tw-7', 'close', { ...own, assertion: undefined }));
    const evil = await softKey();
    const c = await signed('tw-7');
    const forged = { ...c, assertion: await evil.sign(c.challenge, origin) };
    await refused('tw-7', () => post('tw-7', 'close', forged));
    const foreign = await signed('tw-7-b');
    await refused('tw-7', () => post('tw-7', 'close', foreign));
    // A comment without the save it links is no request.
    const unsaved = { ...(await signed('tw-7')), save: false };
    await refused('tw-7', () => post('tw-7', 'close', unsaved));
  });

  it('a challenge for a text, an issue or a store the prompt does not show now', async () => {
    await start('tw-old');
    const shown = shownOf(await planOf('tw-old'));
    for (const older of [
      { ...shown, text: `${shown.text} And more.` },
      { ...shown, issues: shown.issues.slice(1) },
      { ...shown, store: 'https://github.com/acme/elsewhere' },
      {},
    ])
      await refused('tw-old', () => post('tw-old', 'close/challenge', older), 409);
    // Signed for two issues, and the session is about one by the time it closes.
    const fields = await signed('tw-old');
    await start('tw-old', ['app#7']);
    await refused('tw-old', () => post('tw-old', 'close', fields));
  });

  it('one used before, or older than two minutes', async () => {
    await start('tw-once', ['app#7']);
    const fields = await signed('tw-once');
    expect((await post('tw-once', 'close', fields)).status).toBe(200);
    await start('tw-once', ['app#7']);
    await refused('tw-once', () => post('tw-once', 'close', fields));
    const late = await signed('tw-once');
    setSystemTime(new Date(Date.now() + 121_000));
    try {
      await refused('tw-once', () => post('tw-once', 'close', late));
    } finally {
      setSystemTime();
    }
  });

  it('only the page asks for it: no challenge and no plan without its token', async () => {
    const challenge = await web.post(at('tw-7', 'close/challenge'), {}, false);
    const plan = await web.fetch(at('tw-7', 'close'), { headers: { 'X-Tree-Web-Token': '' } });
    expect([challenge.status, plan.status]).toEqual([401, 401]);
  });
});

describe('8: the plain close', () => {
  it('Save and close, and Close without saving, touch no issue', async () => {
    const written = host.writes();
    for (const [s, body] of [
      ['tw-8', { save: true }],
      ['tw-8-b', {}],
    ] as const) {
      await start(s);
      const done = await post(s, 'close', body);
      expect(done.status).toBe(200);
      expect(done.body).not.toHaveProperty('comments');
      expect(loadSession(root, s).closed).toBeDefined();
    }
    expect(host.writes()).toEqual(written);
  });

  it('is all there is without a passkey, a store, or a store with a web address, and the prompt is told why', async () => {
    const bareRoot = other.temp('tw-plain-root-');
    const srv = web.startServer({ root: bareRoot, port: 0, lanPort: 0, setupPort: 0 });
    const there = `http://localhost:${String(srv.port)}`;
    const why = async () => {
      const plan = await planOf('tw-plain', there);
      expect(plan.comment).toBeNull();
      const asked = await post('tw-plain', 'close/challenge', shownOf(plan), there);
      expect([asked.status, asked.body.error]).toEqual([409, plan.why ?? '']);
      return plan.why;
    };
    try {
      await start('tw-plain', ['app#7'], bareRoot);
      expect(await why()).toMatch(/no store set/);
      const local = dirs.temp('tw-local-store-');
      git(local, 'init', '-q', '--bare', '-b', 'main');
      await setStore(bareRoot, `file://${local}`, 'page');
      expect(await why()).toMatch(/passkey/);
      storePasskey(bareRoot, key, there);
      expect(await why()).toMatch(/no web address/);
    } finally {
      srv.stop();
    }
  });
});

it('a folder’s address at a commit, as each host writes it', () => {
  const sha = 'a'.repeat(40);
  expect(repoUrl({ web: STORE }, 'tree', `${sha}/sessions/x`)).toBe(
    `${STORE}/tree/${sha}/sessions/x`,
  );
  expect(repoUrl({ web: 'https://gitlab.example.com/g/s' }, 'tree', `${sha}/x`)).toBe(
    `https://gitlab.example.com/g/s/-/tree/${sha}/x`,
  );
});
