/**
 * A session made from issues: the agent part reads them and only the images the app wants, the app
 * guards the texts and writes the session.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
} from 'bun:test';
import {
  chmodSync,
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { askApp, collect, refusal } from './door.suite';
import { readAgentKey, signRequest } from '../shared/contract';
import { field } from '../shared/narrow';
import type { Run } from '../app/tw';
import { stubbed } from './stubbed';
import { FAKE_PAT, appOf, freePort, holding, until, write } from './testkit';

setDefaultTimeout(40_000);
const { dirs, stub, root, repo, serve, clean } = stubbed();
const port = freePort();
/** The host: `issue-<n>`, `notes-<n>` and each image by its name; what was asked; what must wait. */
const host = dirs.temp('tw-host-');
const marks = dirs.temp('tw-marks-');
/** The temporary folder of the app: nothing raw may be there. */
const tmp = dirs.temp('tw-both-tmp-');
write(stub, {
  glab: `#!/bin/sh
echo "$2" >> ${marks}/asked
f=\${2##*/}
case "$2" in
  */notes*) f=\${2%/notes*}; f=notes-\${f##*/} ;;
  */issues/*) f=issue-$f ;;
esac
while [ -e "${marks}/hold-$f" ]; do sleep 0.02; done
[ -e "${host}/$f" ] || { echo 'glab: 404 Not Found' >&2; exit 1; }
exec cat "${host}/$f"
`,
});
chmodSync(join(stub, 'glab'), 0o755);

const env = { ...process.env, TREE_WEB_PORT: port, TMPDIR: tmp };
const { up: appUp, down: appDown } = appOf(env);
const restart = async () => {
  await appDown();
  await appUp();
};
beforeAll(appUp);
afterAll(async () => {
  await appDown();
  clean();
});

// ---- the host -------------------------------------------------------------------------------------

const WEB = 'https://gitlab.example.com/g/demo';
const WHEN = '2026-11-20T03:04:05Z';
const png = (name: string, size = 0) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
    Buffer.from(name),
    Buffer.alloc(size),
  ]);
const upload = (name: string) => `/uploads/${'ab'.repeat(16)}/${name}.png`;
const shows = (...names: string[]) => names.map((n) => `![${n}](${upload(n)})`).join(' ');
/** Puts an issue on the host, with its comments, and an image for each name its texts show. */
const issue = (n: number, description: string, notes: string[] = [], more: object = {}) => {
  const said = {
    title: `T${String(n)}`,
    description,
    labels: [],
    web_url: `${WEB}/-/issues/${String(n)}`,
  };
  const notesOf = notes.map((body, i) => ({ id: i + 1, body, system: false, created_at: WHEN }));
  write(host, {
    [`issue-${String(n)}`]: JSON.stringify({ ...said, state: 'opened', created_at: WHEN, ...more }),
    [`notes-${String(n)}`]: JSON.stringify(notesOf),
  });
  for (const [, name = ''] of [description, ...notes].join().matchAll(/\/(\w+)\.png/g))
    write(host, { [`${name}.png`]: png(name) });
};
const asked = () => readFileSync(join(marks, 'asked'), 'utf8').trim().split('\n');
const fetches = (name: string) => asked().filter((x) => x.endsWith(`/${name}.png`)).length;
const hold = (name: string) => {
  write(marks, { [`hold-${name}`]: '' });
};
const release = (name: string) => {
  rmSync(join(marks, `hold-${name}`));
};

// ---- the session ----------------------------------------------------------------------------------

const REPOS = [{ name: 'app', path: repo, ref: 'HEAD' }];
const news = async (s: string, issues: number[]) =>
  (await collect((path, body) => askApp({ root, port: Number(port) }, path, body), `/api/s/${s}`, {
    issue: issues.map((n) => `app#${String(n)}`),
    repos: REPOS,
    steps: [],
  })) as Run;
const at = (s: string, ...path: string[]) => join(root, s, ...path);
const read = (s: string, ...path: string[]) => readFileSync(at(s, ...path), 'utf8');
const runs = (s: string, chain: string) =>
  (existsSync(at(s, 'runs')) ? readdirSync(at(s, 'runs')) : [])
    .filter((f) => /^\d.*\.json$/.test(f))
    .map((f) => JSON.parse(read(s, 'runs', f)) as Run)
    .filter((r) => r.chain === chain);
const looksNew = (s: string) => {
  expect(existsSync(at(s, 'session.json'))).toBe(false);
  expect(existsSync(at(s, '1-issue'))).toBe(false);
  expect(existsSync(at(s, 'progress.json'))).toBe(false);
};

// ---- as the agent part asks -----------------------------------------------------------------------

const ask = (path: string, body?: object) =>
  askApp({ root, port: Number(port) }, `/api/s/${path}`, body);
const start = { chain: 'collect', issue: ['app#1'], repos: REPOS, steps: [], pid: process.pid };
const begin = async (s: string, more: object = {}) =>
  String(field(await ask(`${s}/runs`, { ...start, ...more }), 'run'));
const text = (body: string, more: object = {}, notes: object[] = []) => ({
  issue: {
    ...{ title: 'T', body, url: `${WEB}/-/issues/1`, state: 'open', created: WHEN },
    ...{ author: 'qa', labels: [], ...more },
  },
  notes,
});
const note = (more: object = {}) => ({
  ...{ body: 'n', created: WHEN, author: 'qa', url: `${WEB}/-/issues/1#note_1` },
  ...more,
});
const report = (s: string, run: string, seq: number, end: object) =>
  ask(`${s}/runs/${run}/report`, { seq, end });
const texts = (...issues: object[]) => ({ ms: 5, issues });
const give = async (s: string, run: string, want: number | string, bytes: Uint8Array) =>
  field(await ask(`${s}/assets?run=${run}&want=${String(want)}`, bytes), 'asset');
/** A collect whose texts want the images `names`. */
const wanting = async (s: string, ...names: string[]) => {
  const run = await begin(s);
  const said = await report(s, run, 1, texts(text(shows(...names))));
  expect(said).toEqual({ wants: names.map((n) => ({ issue: 0, url: upload(n) })), seq: 1 });
  return run;
};

// ---- a held text ----------------------------------------------------------------------------------

describe('a held text', () => {
  const RAW = 'raw-words-of-a-held-text';

  it('none of its images is wanted or fetched; one that a text that passed shows too is, once', async () => {
    issue(1, `HOLD-ME ${shows('secret', 'both')}`, [
      shows('both', 'mine'),
      `HOLD-ME ${shows('noted')}`,
    ]);
    issue(2, shows('both', 'mine'));
    const run = await news('held-images', [1, 2]);
    expect(run.ok).toBe(true);
    expect(field(run.output, 'assets')).toEqual({ saved: 2, failed: [] });
    expect(['secret', 'noted', 'both', 'mine'].map(fetches)).toEqual([0, 0, 1, 1]);
    expect(readdirSync(at('held-images', 'assets'))).toHaveLength(2);
  });

  it('is in no file as it came: only the guard’s own record has it, redacted', async () => {
    issue(3, `HOLD-ME ${RAW} ${FAKE_PAT}`, [shows('slow')], { title: `HOLD-ME ${RAW}` });
    hold('slow.png');
    const done = news('held-raw', [3]);
    const look = () => {
      expect(holding(FAKE_PAT, root, tmp, marks)).toEqual([]);
      const guards = runs('held-raw', 'guard').map((r) => at('held-raw', 'runs', `${r.id}.json`));
      expect(guards).toHaveLength(1);
      expect(holding(RAW, root, tmp, marks)).toEqual(guards);
    };
    await until(() => fetches('slow'));
    const [run] = runs('held-raw', 'collect');
    expect(read('held-raw', 'runs', `.${run?.id ?? ''}.report.json`)).toContain(
      'Held by the guard',
    );
    look();
    looksNew('held-raw');
    release('slow.png');
    const said = await done;
    expect(said.ok).toBe(true);
    expect(JSON.stringify(said)).not.toContain(RAW);
    look();
    expect(read('held-raw', '1-issue/1-issue.md')).toContain('(title held by the guard)');
  });
});

// ---- the app or the agent part goes away ----------------------------------------------------------

describe('an app that is killed and started again', () => {
  it('after the start, after the wants and after an image: all is guarded and kept once', async () => {
    const run = await begin('killed');
    await restart();
    const end = texts(text(shows('one', 'two')));
    const wants = ['one', 'two'].map((n) => ({ issue: 0, url: upload(n) }));
    expect(await report('killed', run, 1, end)).toEqual({ wants, seq: 1 });
    await restart();
    const one = await give('killed', run, 0, png('one'));
    await restart();
    expect(readdirSync(at('killed', 'assets'))).toHaveLength(1);
    looksNew('killed');
    const two = await give('killed', run, 1, png('two'));
    await restart();
    const images = [{ asset: one }, { asset: two }];
    const done = await report('killed', run, 2, { images });
    expect(done).toMatchObject({ ok: true, output: { assets: { saved: 2, failed: [] } } });
    expect(runs('killed', 'guard')).toHaveLength(1);
    expect(read('killed', '1-issue/1-issue.md').match(/\/asset\//g)).toHaveLength(2);
    expect(readdirSync(at('killed', 'runs')).filter((f) => f.startsWith('.'))).toEqual([]);
  });

  it('each end sent twice, also at once and after a restart, is one end', async () => {
    const s = 'twice';
    const run = await begin(s);
    const first = () => report(s, run, 1, texts(text(shows('a', 'b'))));
    const [wants, same] = await Promise.all([first(), first()]);
    expect(same).toEqual(wants);
    expect(await first()).toEqual(wants);
    await restart();
    expect(await first()).toEqual(wants);
    expect(runs(s, 'guard')).toHaveLength(1);
    const a = await give(s, run, 0, png('a'));
    await restart();
    expect(await give(s, run, 0, png('a'))).toBe(a);
    const images = [{ asset: a }, { failed: 'gone' }];
    const second = () => report(s, run, 2, { images });
    const [done, too] = await Promise.all([second(), second()]);
    expect(done).toMatchObject({ ok: true, output: { assets: { saved: 1 } } });
    expect(too).toEqual(done);
    expect(await second()).toEqual(done);
    await restart();
    expect(await second()).toEqual(done);
    expect(runs(s, 'guard')).toHaveLength(1);
    expect(runs(s, 'collect')).toHaveLength(1);
  });

  it('between the progress list and session.json: the route is there once', async () => {
    const s = 'route';
    for (const template of ['review', 'issue']) {
      const run = await begin(s, { template });
      await report(s, run, 1, texts(text(shows('a'))));
      const files = [`${run}.json`, `.${run}.report.json`].map((f) => at(s, 'runs', f));
      const saved = dirs.temp('tw-saved-');
      for (const [i, f] of files.entries()) cpSync(f, join(saved, String(i)));
      const before = existsSync(at(s, 'session.json')) ? read(s, 'session.json') : undefined;
      const images = [{ failed: 'gone' }];
      await report(s, run, 2, { images });
      const list = read(s, 'progress.json');
      expect(list).toContain('"doing"');
      // As the app left it when it was stopped there.
      await appDown();
      for (const [i, f] of files.entries()) cpSync(join(saved, String(i)), f);
      const kept = JSON.parse(read(s, 'runs', `.${run}.report.json`)) as { collect: object };
      write(at(s, 'runs'), {
        [`.${run}.report.json`]: JSON.stringify({
          ...kept,
          seq: 2,
          collect: { ...kept.collect, end: images },
        }),
      });
      rmSync(at(s, 'session.json'));
      if (before !== undefined) write(at(s), { 'session.json': before });
      await appUp();
      // Its end came, so it takes no image any more.
      expect((await refusal(give(s, run, 0, png('a')))).message).toContain('wants no image 0');
      expect(await report(s, run, 2, { images })).toMatchObject({ ok: true });
      expect(read(s, 'progress.json')).toBe(list);
      expect(JSON.parse(read(s, 'session.json'))).toMatchObject({ template });
    }
  });
});

describe('a session that is not finished', () => {
  it('its agent part is killed while an image comes: the run is lost, and there is no session', async () => {
    // The app looks for a `tw` under the pid it was given.
    const part = Bun.spawn([process.execPath, '-e', 'setTimeout(() => 0, 60_000)', 'tw.ts']);
    const id = await begin('cut', { template: 'issue', pid: part.pid });
    await report('cut', id, 1, texts(text(shows('never'))));
    expect(await ask(`cut/runs/${id}`)).toMatchObject({ state: 'running' });
    looksNew('cut');
    part.kill();
    await part.exited;
    expect(await ask(`cut/runs/${id}`)).toMatchObject({ state: 'lost', ok: false });
    looksNew('cut');
  });

  it('session.json is written last: without a pane there is none', async () => {
    const s = 'no-pane';
    write(at(s), { '1-issue': 'a file where the window goes' });
    const said = await report(s, await begin(s), 1, texts(text('d')));
    expect(said).toMatchObject({ ok: false, steps: [{}, {}, {}, {}, { name: 'pane', ok: false }] });
    expect(existsSync(at(s, 'session.json'))).toBe(false);
  });

  afterEach(() => {
    setSystemTime();
  });
});

it('its guard’s record never gets the id of the collect, which it would write over', async () => {
  const page = serve();
  const here = (path: string, body?: object) =>
    askApp({ root, port: Number(page.env.TREE_WEB_PORT) }, `/api/s/same-id/${path}`, body);
  // Both in one second, and the first two ids drawn are the same.
  const ids = ['aaaa', 'aaaa'].map((x) => `${x}aaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa` as const);
  const real = crypto.randomUUID.bind(crypto);
  const drawn = spyOn(crypto, 'randomUUID').mockImplementation(() => ids.shift() ?? real());
  setSystemTime(new Date());
  try {
    const run = String(field(await here('runs', start), 'run'));
    expect(run).toEndWith('-aaaa');
    const end = texts(text('d'));
    expect(await here(`runs/${run}/report`, { seq: 1, end })).toMatchObject({ id: run, ok: true });
    expect(ids).toEqual([]);
    expect(runs('same-id', 'guard')).toHaveLength(1);
  } finally {
    setSystemTime();
    drawn.mockRestore();
    page.server.stop();
  }
});

// ---- what the app takes ---------------------------------------------------------------------------

describe('an image', () => {
  it('is taken only for a want of this collect, before its end, and when it is one', async () => {
    const s = 'images';
    const none = await begin(s);
    expect(await refusal(give(s, none, 0, png('a')))).toMatchObject({ code: 'usage' });
    const run = await wanting(s, 'a', 'b');
    for (const [want, why] of [
      [2, 'wants no image 2'],
      [99, 'wants no image 99'],
      [100, 'want'],
      ['-1', 'want'],
      ['0x0', 'want'],
      ['', 'want'],
    ] as const) {
      const said = await refusal(give(s, run, want, png('a')));
      expect([want, said.code]).toEqual([want, 'usage']);
      expect(said.message).toContain(why);
    }
    expect((await refusal(give(s, run, 0, Buffer.from('<svg/>')))).message).toContain('not a PNG');
    expect(existsSync(at(s, 'assets'))).toBe(false);
    const a = await give(s, run, 0, png('a'));
    // The first one stays, whatever comes for the same want.
    expect(await give(s, run, 0, png('other'))).toBe(a);
    // Two wants with one image: one file.
    expect(await give(s, run, 1, png('a'))).toBe(a);
    expect(readdirSync(at(s, 'assets'))).toEqual([String(a)]);
    await report(s, run, 2, { images: [{ asset: a }, { asset: a }] });
    expect((await refusal(give(s, run, 0, png('a')))).message).toContain('takes no report');
  });

  it('may have 10 MB, and nothing else over 8', async () => {
    const s = 'large';
    const run = await wanting(s, 'a');
    const MIB = 1024 * 1024;
    const sent = async (path: string, body: Uint8Array) => {
      const asked = { method: 'POST', path: `/api/s/${s}/${path}`, contract: '1.0' };
      const key = readAgentKey(root) ?? '';
      const { header } = signRequest(key, { ...asked, port: Number(port) }, body);
      const headers = { 'X-Tree-Web-Agent': header, 'X-Tree-Web-Contract': '1.0' };
      const res = await fetch(`http://127.0.0.1:${port}${asked.path}`, {
        ...{ method: 'POST', headers, body },
      });
      return [res.status, await res.text()];
    };
    expect(await sent(`assets?run=${run}&want=0`, png('a', 10 * MIB))).toEqual([413, '']); // Bun's own
    for (const path of [`runs/${run}/report`, 'runs', 'assets/x?run=1&want=0']) {
      const [status, said] = await sent(path, png('a', 9 * MIB));
      expect([path, status]).toEqual([path, 413]);
      expect(said).toContain('over 8 MB');
    }
    expect(existsSync(at(s, 'assets'))).toBe(false);
    const asset = await give(s, run, 0, png('a', 9 * MIB));
    expect(await report(s, run, 2, { images: [{ asset }] })).toMatchObject({ ok: true });
  });

  it('comes through the host’s tool whole, whatever its size; one over 10 MB is not sent at all', async () => {
    const MIB = 1024 * 1024;
    issue(10, shows('small', 'big', 'huge'));
    write(host, { 'big.png': png('big', 9 * MIB), 'huge.png': png('huge', 10 * MIB) });
    const run = await news('sizes', [10]);
    expect(run.ok).toBe(true);
    const failed = [{ file: 'huge.png', why: 'the image is over 10 MB' }];
    expect(run).toMatchObject({ output: { assets: { saved: 2, failed } } });
    const sizes = readdirSync(at('sizes', 'assets')).map(
      (f) => statSync(at('sizes', 'assets', f)).size,
    );
    expect(sizes.sort((x, y) => x - y)).toEqual([png('small').length, png('big', 9 * MIB).length]);
  });

  it('is named in the end as the app named it, each in its place', async () => {
    const s = 'names';
    const run = await wanting(s, 'a', 'b', 'c');
    const [a, b] = [await give(s, run, 0, png('a')), await give(s, run, 1, png('b'))];
    const c = { failed: 'gone' };
    const strange = `${'0'.repeat(String(a).length - 4)}.png`;
    for (const images of [
      [{ asset: b }, { asset: a }, c],
      [{ asset: a }, { asset: a }, c],
      [{ asset: a }, { asset: b }, { asset: a }],
      [{ asset: strange }, { asset: b }, c],
      [{ asset: '../session.json' }, { asset: b }, c],
      [{ asset: a }, { asset: b }],
      [{ asset: a }, { asset: b }, c, c],
      [{ asset: a, failed: 'x' }, { asset: b }, c],
      [],
    ]) {
      const said = await refusal(report(s, run, 2, { images }));
      expect([images, said.code]).toEqual([images, 'usage']);
      expect(said.message).toStartWith('end: ');
    }
    const done = await report(s, run, 2, { images: [{ asset: a }, { asset: b }, c] });
    expect(done).toMatchObject({
      output: { assets: { saved: 2, failed: [{ file: 'c.png', why: 'gone' }] } },
    });
    const pane = read(s, '1-issue/1-issue.md');
    for (const [name, asset] of [
      ['a', a],
      ['b', b],
    ])
      expect(pane).toContain(`![${String(name)}](/api/s/${s}/asset/${String(asset)})`);
  });
});

describe('the texts', () => {
  it('for the wrong issues, or more than texts, are refused, and the right ones still come', async () => {
    const s = 'refused';
    const run = await begin(s);
    for (const end of [
      texts(),
      texts(text('d'), text('d')),
      { ...texts(text('d')), template: 'issue' },
      texts({ ...text('d'), ref: 'app#2' }),
      texts(text('d', { evil: 1 })),
      { issues: [text('d')] },
      { images: [] },
      {},
    ]) {
      const said = await refusal(report(s, run, 1, end));
      expect([end, said.code]).toEqual([end, 'usage']);
    }
    expect(await report(s, run, 1, texts(text('d')))).toMatchObject({ ok: true });
  });

  it('a template’s text is not the caller’s to give, only its name', async () => {
    for (const template of [{ name: 'x', windows: [] }, ['issue']]) {
      const said = await refusal(begin('no-text', { template }));
      expect(said).toMatchObject({ code: 'usage' });
      expect(said.message).toContain('template');
    }
    expect(existsSync(at('no-text'))).toBe(false);
  });

  it('data of the host that can’t be used: ✗, with the field and never the value', async () => {
    const BAD = 'bad value';
    for (const [name, more, why] of [
      ['url', { web_url: `https://${BAD}/x` }, 'url'],
      ['created', { created_at: BAD }, 'created'],
      ['author', { author: { username: `${BAD}\nx` } }, 'author'],
      ['labels', { labels: ['fine', `${BAD}\nx`] }, 'labels'],
    ] as const) {
      const s = `bad-${name}`;
      issue(9, 'd', [], more);
      const run = await news(s, [9]);
      expect(run).toMatchObject({
        state: 'done',
        ok: false,
        steps: [{}, { name: 'issue', ok: false }],
      });
      expect(run.steps[1]?.note).toBe(
        `app#9 from GitLab can't be used: the field ${why} is not valid`,
      );
      expect(JSON.stringify(run)).not.toContain(BAD);
      expect(holding(BAD, root, tmp, marks)).toEqual([]);
      looksNew(s);
    }
  });

  it('a comment’s, by its number; the same end again gives the same ✗', async () => {
    const s = 'bad-note';
    const run = await begin(s);
    const end = texts(text('d', {}, [note(), note({ url: 'javascript:alert(1)' })]));
    const said = await report(s, run, 1, end);
    expect(field((said as Run).steps[1], 'note')).toBe(
      "app#1 from GitLab can't be used: the field url of its comment 2 is not valid",
    );
    await restart();
    expect(await report(s, run, 1, end)).toEqual(said);
    expect(runs(s, 'guard')).toEqual([]);
  });
});
