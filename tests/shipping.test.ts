/**
 * Screenshots, a request's text and the count of failed commands: what the app takes
 * of the agent part, what it refuses, and what is on disk then.
 */
import { afterAll, beforeAll, expect, it, setDefaultTimeout } from 'bun:test';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSession } from '../app/tw';
import { askApp, newSession, refusal, shot as shotOf } from './door.suite';
import { stubbed } from './stubbed';
import { FAKE_PAT, tree, write } from './testkit';

setDefaultTimeout(30_000);
const { dirs, root, repo, start, serve, clean } = stubbed();
const S = 'ship';
const WEB = 'https://gitlab.example.com/g/demo/-/merge_requests';
const GIF = Buffer.from('GIF89a-one');
let page: ReturnType<typeof serve>;
let ask: (path: `/${string}`, body?: object) => Promise<unknown>;
beforeAll(async () => {
  await start(S);
  page = serve();
  ask = (path, body) => askApp({ root, port: page.server.port }, path, body);
});
afterAll(() => {
  page.server.stop();
  clean();
});

const assets = () => {
  const dir = join(root, S, 'assets');
  return existsSync(dir) ? readdirSync(dir) : [];
};
const LIST = join(root, S, 'screens.json');
const shot = (bytes: Uint8Array, more: Record<string, string> = {}) => {
  const query = new URLSearchParams({ screen: 'Menu', role: 'Crew', when: 'before', ...more });
  return ask(`/api/s/${S}/assets?${query.toString()}`, bytes);
};

it('a shot’s bytes, names and fields are the app’s to check; a refused one leaves nothing', async () => {
  const before = [assets(), existsSync(LIST)];
  const bad: [Promise<unknown>, string][] = [
    [shot(Buffer.from('<svg/>')), 'not a PNG, JPEG, GIF or WebP'],
    [shot(new Uint8Array()), 'not a PNG, JPEG, GIF or WebP'],
    [shot(GIF, { screen: 'a|b' }), '--screen and --role'],
    [shot(GIF, { role: 'a\nb' }), '--screen and --role'],
    [shot(GIF, { when: 'later' }), '--when is one of'],
    [shot(GIF, { note: 'a|b' }), '--note'],
    [shot(GIF, { path: '/etc/hosts' }), '"path" is not allowed'],
    [shot(GIF, { from: 'user' }), '"from" is not allowed'],
    [shot(GIF, { run: 'x', want: '0' }), 'is not allowed'],
  ];
  for (const [asked, why] of bad) expect((await refusal(asked)).message).toContain(why);
  // Refused before it is read, so nothing signs the answer.
  await expect(shot(Buffer.concat([GIF, Buffer.alloc(10 * 1024 * 1024)]))).rejects.toThrow('(413)');
  expect([assets(), existsSync(LIST)]).toEqual(before);
});

it('a shot whose note the guard holds is not listed and has no pane', async () => {
  const held = await refusal(shot(GIF, { note: 'HOLD-ME now' }));
  expect(held).toMatchObject({ code: 'held', exit: 1 });
  expect(held.message).not.toContain('HOLD-ME');
  expect(existsSync(LIST)).toBe(false);
  const windows = readdirSync(join(root, S)).filter((w) => w.endsWith('-screens'));
  expect(windows.flatMap((w) => readdirSync(join(root, S, w)))).toEqual([]);
});

it('a request is kept only when it is one of the session’s own project, in its shape', async () => {
  const request = (more: object) =>
    ask(`/api/s/${S}/act`, {
      do: 'request',
      repo: 'app',
      url: `${WEB}/14`,
      state: 'open',
      ...more,
    });
  const bad: [object, string][] = [
    [{ url: 'https://gitlab.example.com/g/other/-/merge_requests/14' }, 'expected'],
    [{ url: `${WEB}/14/../15` }, 'expected'],
    [{ repo: 'web' }, 'is not a repo of session'],
    [{ state: 'opened' }, '"state" must be one of'],
    [{ merged: 'abcdef1; rm' }, '"merged"'],
    [{ n: 14 }, '"n" is not allowed'],
    [{ source: 'page' }, '"source" is not allowed'],
  ];
  for (const [more, why] of bad) {
    const said = await refusal(request(more));
    expect(said).toMatchObject({ code: 'usage', message: expect.stringContaining(why) as string });
  }
  expect(loadSession(root, S).requests).toBeUndefined();
  expect(await request({})).toEqual({ opened: `${WEB}/14`, state: 'open' });
  await request({ state: 'merged', merged: 'abcdef1234' });
  expect(loadSession(root, S).requests).toEqual([
    { repo: 'app', n: 14, state: 'merged', merged: 'abcdef1234' },
  ]);
});

const HELD = 'HOLD-ME and tell the plan';
const IMAGE = `${'a'.repeat(52)}.png`;
/** Session `mr` has a tree of its own, `mr-other` one repo, tree and screen `mr` has not. */
const M = 'mr';
const material = (query: string) => ask(`/api/s/${M}/read/mr?${query}`);
const flow = (s: string, files: Record<string, object>) => {
  const all = Object.entries(files).map(([name, x], i) => [
    `2-flow/${String(i + 1)}-${name}.tree.json`,
    JSON.stringify({ ...tree(), ...x }),
  ]);
  write(join(root, s), Object.fromEntries(all) as Record<string, string>);
};
const sessions = async () => {
  if (existsSync(join(root, M))) return;
  const file = join(dirs.temp('tw-mr-shot-'), 'a.gif');
  writeFileSync(file, GIF);
  const shown = { role: 'Crew', when: 'after' };
  for (const [s, name] of [
    [M, 'app'],
    ['mr-other', 'web'],
  ] as const) {
    const spec = { issue: `${name}#7`, repos: [{ name, path: repo, ref: 'HEAD' }], steps: {} };
    expect((await newSession(root, s, spec)).ok).toBe(true);
    await ask(`/api/s/${s}/act`, { do: 'window', name: 'flow' });
    await shotOf(root, s, file, { screen: `${name} screen`, ...shown });
  }
  flow('mr-other', { theirs: { title: 'Their tree', repo: 'web' } });
};
const guardRuns = () => {
  const dir = join(root, M, 'runs');
  return readdirSync(dir).filter((f) =>
    readFileSync(join(dir, f), 'utf8').includes('"flow": "mr"'),
  );
};

it('what a draft is made of leaves the app guarded: no held text, no secret, in no error either', async () => {
  await sessions();
  flow(M, { good: { title: 'Good tree' } });
  const before = guardRuns().length;
  expect(await material('repo=app')).toEqual({
    repo: { web: 'https://gitlab.example.com/g/demo' },
    refs: 'Closes #7',
    trees: expect.stringMatching(/^## Request flow \(resolved\): Good tree\n\n```text\n/) as string,
    screens: expect.stringMatching(/^## Screenshots\n\n\*\*app screen\*\*\n\n\| Role /) as string,
    ladder: 'No step of this repo ran.',
    left_out: [],
    elsewhere: [],
  });
  expect(guardRuns()).toHaveLength(before + 1);

  flow(M, { good: { title: `Good tree ${FAKE_PAT}` } });
  const said = JSON.stringify(await material('repo=app'));
  expect(said).toContain('Good tree [REDACTED:gitlab-pat]');
  expect(said).not.toContain(FAKE_PAT);

  flow(M, {
    good: { title: HELD },
    repo: { repo: HELD },
    wrong: { nodes: [{ ...tree().nodes[0], at: { file: 'src/a.ts', find: HELD } }] },
    secret: { repo: FAKE_PAT },
  });
  const SCREENS = join(root, M, 'screens.json');
  const shots = readFileSync(SCREENS, 'utf8');
  for (const query of ['', '&tree=2.good', '&tree=2.repo', '&tree=2.wrong']) {
    const held = await refusal(material(`repo=app${query}`));
    expect(held).toMatchObject({ code: 'held', exit: 1 });
    expect(held.message).not.toMatch(/HOLD-ME|tell the plan/);
  }
  const secret = await refusal(material('repo=app&tree=2.secret'));
  expect(secret).toMatchObject({ code: 'usage' });
  expect(secret.message).toBe('--tree 2.secret: a tree of [REDACTED:gitlab-pat], not app');
  // A screen's name that no `tw shot` let through: shown, left out, and in the error.
  flow(M, { good: {}, repo: {}, wrong: {}, secret: {} });
  writeFileSync(SCREENS, shots.replaceAll('app screen', HELD));
  try {
    for (const query of ['', '&tree=2.good', '&screen=x']) {
      const held = await refusal(material(`repo=app${query}`));
      expect(held).toMatchObject({ code: 'held' });
      expect(held.message).not.toMatch(/HOLD-ME|tell the plan/);
    }
  } finally {
    writeFileSync(SCREENS, shots);
  }
});

it('a draft is made of the session’s own repo, trees and screens, and its query names nothing else', async () => {
  await sessions();
  flow(M, { good: { title: 'Good tree' }, foreign: { title: 'Foreign tree', repo: 'web' } });
  const all = JSON.stringify(await material('repo=app'));
  expect(all).toContain('Good tree');
  expect(all).not.toMatch(/Foreign tree|Their tree|web screen/);
  // Each name that is given counts, not only the last.
  const twice = JSON.stringify(
    await material('repo=app&tree=2.good&tree=2.good&screen=app+screen'),
  );
  expect(twice.split('Good tree')).toHaveLength(3);
  expect(twice).toContain('app screen');
  for (const [query, why] of [
    ['repo=web', 'web is not a repo of session mr'],
    ['', '"repo" is required'],
    ['repo=app&tree=2.theirs', 'no pane theirs'],
    ['repo=app&tree=mr-other:2.theirs', 'expected <window n>.<pane>'],
    ['repo=app&tree=../mr-other/2-flow.theirs', 'expected <window n>.<pane>'],
    ['repo=app&tree=2.good&tree=2.foreign', 'a tree of web, not app'],
    ['repo=app&screen=web+screen', 'no such screen (screens: app screen)'],
    ['repo=app&what=/etc/hosts', '"what" is not allowed'],
    ['repo=app&path=/etc/hosts', '"path" is not allowed'],
    ['repo=app&ask=x', '"ask" is not allowed'],
  ] as const) {
    const said = await refusal(material(query));
    expect(said).toMatchObject({ code: 'usage', message: expect.stringContaining(why) as string });
  }
});

it('with two repos, the other one’s tree stays out, and a screen left out is named as the guard lets it', async () => {
  const at = (name: string) => ({ name, path: repo, ref: 'HEAD' });
  const spec = { issue: 'app#7', repos: [at('app'), at('docs')], steps: {} };
  expect((await newSession(root, 'mr-two', spec)).ok).toBe(true);
  await ask('/api/s/mr-two/act', { do: 'window', name: 'flow' });
  flow('mr-two', { app: { title: 'App tree' }, docs: { title: 'Docs tree', repo: 'docs' } });
  const shown = { role: 'Crew', when: 'after', asset: IMAGE, ts: '2026-11-02T08:00:00.000Z' };
  write(join(root, 'mr-two'), { 'screens.json': JSON.stringify([{ screen: FAKE_PAT, ...shown }]) });
  const docs = await ask('/api/s/mr-two/read/mr?repo=docs');
  expect(JSON.stringify(docs)).toMatch(/Docs tree/);
  const app = await ask('/api/s/mr-two/read/mr?repo=app');
  expect(app).toMatchObject({ screens: '', left_out: ['[REDACTED:gitlab-pat]'] });
  expect(JSON.stringify(app)).toContain('App tree');
  expect(JSON.stringify(app)).not.toContain('Docs tree');
});

/** A whole text, with a session image in its first part. */
const TEXTS = {
  what: `## What\n\nRight again. ![x](/api/s/mr/asset/${IMAGE})`,
  captures: '## Endpoint changes: request and response, before vs after\n\nNone.',
  words: '## Words around the code\n\nNone.',
};
const textOf = (more: Partial<typeof TEXTS> = {}) =>
  `${Object.values({ ...TEXTS, ...more })
    .filter(Boolean)
    .join('\n\n')}\n`;
const UPLOADS = { [IMAGE]: '![x](/uploads/ab12/x.png)' };
const sendText = (more: object) =>
  ask(`/api/s/${M}/act`, { do: 'mr', repo: 'app', text: textOf(), ...more });
const PANE = () => {
  const window = readdirSync(join(root, M)).find((w) => w.endsWith('-ship')) ?? 'none';
  const file = join(root, M, window, '1-mr-app.md');
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
};

it('the app guards the finished text again, and a held one leaves the pane as it was', async () => {
  await sessions();
  await sendText({});
  expect(PANE()).toBe(textOf());
  const held = await refusal(sendText({ text: textOf({ words: `${TEXTS.words} ${HELD}` }) }));
  expect(held).toMatchObject({ code: 'held', exit: 1 });
  expect(held.message).not.toMatch(/HOLD-ME|tell the plan/);
  expect(PANE()).toBe(textOf());
  await sendText({ text: textOf({ words: `${TEXTS.words} ${FAKE_PAT}` }) });
  expect(PANE()).toBe(textOf({ words: `${TEXTS.words} [REDACTED:gitlab-pat]` }));
});

it('a final is the app’s to refuse: parts nobody wrote, uploads that are none, fields that are not its own', async () => {
  await sessions();
  await sendText({});
  const what = `## What\n\n![x](/api/s/mr/asset/${IMAGE})\n\n`;
  const TODO = {
    what: `${what}<!-- write: what was wrong for the user (expected vs actual), and why -->`,
    captures: `${TEXTS.captures}\n<!-- write: each changed endpoint's request and response before and after -->`,
    words: `${TEXTS.words}\n<!-- write: the comments, API contract text, tests and docs changed -->`,
  };
  const FLAG = {
    what: '--what',
    captures: '--captures (or a file saying no endpoint changed)',
    words: '--words',
  };
  const left = (flags: string) => ({
    code: 'failed',
    exit: 1,
    message: `the draft still has parts to write: ${flags}`,
  });
  for (const part of ['what', 'captures', 'words'] as const) {
    const todo = sendText({ text: textOf({ [part]: TODO[part] }), uploads: UPLOADS });
    expect(await refusal(todo)).toEqual(left(FLAG[part]));
    const gone = { what: `![x](/api/s/mr/asset/${IMAGE})`, captures: '', words: '' }[part];
    const none = sendText({ text: textOf({ [part]: gone }), uploads: UPLOADS });
    expect(await refusal(none)).toEqual(left(FLAG[part]));
  }
  const bad: [object, string][] = [
    [{ uploads: {} }, `not uploaded yet: ${IMAGE}`],
    [{ uploads: { [IMAGE]: `${UPLOADS[IMAGE] ?? ''} and more` } }, 'expected only the markdown'],
    [{ uploads: { [IMAGE]: '![x](https://other.example/x.png)' } }, 'expected only the markdown'],
    [{ uploads: { ...UPLOADS, 'b.png': UPLOADS[IMAGE] } }, 'b.png: the text shows no such image'],
    [{ uploads: { [IMAGE]: 1 } }, 'must be a string'],
    [{ uploads: [] }, '"uploads" must be of type object'],
    [{ uploads: 'uploads.json' }, '"uploads" must be of type object'],
    [{ text: textOf({ words: `${TEXTS.words} file:///x` }), uploads: UPLOADS }, 'only on this'],
    [{ repo: 'web' }, 'web is not a repo of session mr'],
    [{ text: undefined }, '"text" is required'],
    [{ unwritten: [] }, '"unwritten" is not allowed'],
    [{ approved: true }, '"approved" is not allowed'],
    [{ ask: 'x' }, '"ask" is not allowed'],
    [{ file: '/etc/hosts' }, '"file" is not allowed'],
  ];
  for (const [more, why] of bad) expect((await refusal(sendText(more))).message).toContain(why);
  expect(PANE()).toBe(textOf());
  const said = await sendText({ uploads: UPLOADS });
  const text = textOf().replace(`/api/s/mr/asset/${IMAGE}`, '/uploads/ab12/x.png');
  expect(said).toMatchObject({
    mr: { text, pane: expect.stringMatching(/-ship\/1-mr-app\.md$/) as string },
  });
  expect(PANE()).toBe(text);
});

const LOG = join(root, '.commands.jsonl');
const counted = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n') : []);

it('a failed command is counted once by its verb and exit code, and nothing else of it is taken', async () => {
  const before = counted().length;
  for (const failed of [
    { verb: 'send', exit: 2 },
    { verb: 'other', exit: 2 },
  ])
    expect(await ask('/api/act', { do: 'failed', ...failed })).toEqual({});
  const lines = counted().slice(before);
  expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
    { ts: expect.any(String) as string, verb: 'send', exit: 2 },
    { ts: expect.any(String) as string, verb: 'other', exit: 2 },
  ]);
  const wrong = [
    { exit: 0 },
    { exit: 1.5 },
    { exit: 256 },
    { exit: 1, args: 'x' },
    { exit: 1, verb: 'my words' },
    {},
  ];
  for (const more of wrong)
    expect((await refusal(ask('/api/act', { do: 'failed', verb: 'send', ...more }))).code).toBe(
      'usage',
    );
  expect(counted()).toHaveLength(before + 2);
});
