/** tw.ts: images, and approvals with a software passkey on a session with images. What they share is in tw.suite.ts. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { toConfirm } from '../app/steps';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { field } from '../shared/narrow';
import { softKey } from './softkey';
import { asCard, browser, write } from './testkit';
import { loadPasskey } from '../app/passkey';
import {
  cancelAsk,
  loadSession,
  newWindow,
  openAsk,
  putAsset,
  type Run,
  signedText,
  splitWindow,
  type TreeWebServer,
} from '../app/tw';
import { ask, askAlone, askApp, mrDraft, newSession, refusal, shot } from './door.suite';
import { imageKind, smallerShot } from '../shared/images';
import { PNG, type SignedAsk, twKit } from './tw.suite';

const {
  startServer,
  fetch,
  temp,
  repo,
  WEB,
  root,
  spec,
  twSync,
  read,
  chatLines,
  startAsk,
  chatsFit,
} = twKit();

describe('images, screenshots and several issues', () => {
  const SECRET = '0d27082a72a6421106a6737b5b6ed062';
  const dir = temp('tw-glab-img-');
  writeFileSync(join(dir, 'shot.png'), PNG);
  writeFileSync(join(dir, 'page.html'), '<svg onload="alert(1)"></svg>');
  /** glab: issue 8 has its own title; uploads of `shot.png` are the PNG, any other upload fails. */
  const glab = join(dir, 'glab');
  writeFileSync(
    glab,
    `#!/bin/sh\necho "$2" >> "${dir}/calls"\ncase "$2" in\n  */uploads/*/shot.png) cat "${dir}/shot.png" ;;\n  */uploads/*) echo "404 Not Found" >&2; exit 1 ;;\n  */notes*) echo '[]' ;;\n  */issues/8) cat "${dir}/issue8.json" ;;\n  *) cat "${dir}/issue7.json" ;;\nesac\n`,
  );
  chmodSync(glab, 0o755);
  const issueJson = (iid: number, title: string, description: string) =>
    JSON.stringify({
      title,
      description,
      web_url: `${WEB}/-/issues/${String(iid)}`,
      state: 'opened',
      created_at: '2026-11-27T02:00:00Z',
      author: { username: 'qa' },
    });
  writeFileSync(
    join(dir, 'issue7.json'),
    issueJson(
      7,
      'Order detail',
      `Before: ![before](/uploads/${SECRET}/shot.png){width=600 height=400}\n\nAgain: ![same](${WEB}/uploads/${SECRET}/shot.png)\n\nGone: ![gone](/uploads/${SECRET}/gone.png)\n\nOther host: ![x](https://evil.example/uploads/${SECRET}/shot.png)`,
    ),
  );
  writeFileSync(join(dir, 'issue8.json'), issueJson(8, 'Own order detail', 'Same modal.'));
  let srv: TreeWebServer;
  beforeAll(() => {
    srv = startServer({ root, port: 0 });
  });
  afterAll(() => {
    srv.stop();
  });

  it('keeps an image by its bytes, once, under a base32 content name; anything else is refused', () => {
    mkdirSync(join(root, 'img'), { recursive: true });
    const name = putAsset(root, 'img', PNG);
    expect(name).toMatch(/^[a-z2-7]{52}\.png$/);
    expect(putAsset(root, 'img', PNG)).toBe(name);
    expect(imageKind(Buffer.from('GIF89a......'))).toBe('gif');
    expect(imageKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(() => putAsset(root, 'img', Buffer.from('<svg/>'))).toThrow(
      'not a PNG, JPEG, GIF or WebP',
    );
    const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]);
    expect(() => putAsset(root, 'img', big)).toThrow('over 10 MB');
  });

  it('collect fetches the issue images through glab into the session and points the pane at them', async () => {
    const run = await newSession(root, 'img', { ...spec(), issue: 'app#7' }, glab);
    expect(run.steps.map((s) => s.name)).toEqual(['pin', 'issue', 'guard', 'assets', 'pane']);
    expect(run.output).toMatchObject({
      assets: {
        saved: 1,
        failed: [{ file: 'gone.png', why: expect.stringContaining('404') as string }],
      },
    });
    const md = readFileSync(join(root, 'img/1-issue/1-issue.md'), 'utf8');
    const asset = /\/api\/s\/img\/asset\/([a-z2-7]{52}\.png)/.exec(md)?.[1] ?? '';
    expect(existsSync(join(root, 'img/assets', asset))).toBe(true);
    expect(md).toContain(`![before](/api/s/img/asset/${asset})\n`); // {width=…} dropped
    expect(md).toContain(`![same](/api/s/img/asset/${asset})`); // the same upload, fetched once
    expect(md).toContain(`![gone](${WEB}/uploads/${SECRET}/gone.png)`); // failed: the GitLab link
    expect(md).toContain(`![x](https://evil.example/uploads/${SECRET}/shot.png)`); // another host: untouched
    const calls = readFileSync(join(dir, 'calls'), 'utf8');
    expect(calls).toContain(`projects/group%2Fdemo/uploads/${SECRET}/shot.png`);
    expect(calls).not.toContain('evil.example');
    expect(calls.split('\n').filter((c) => c.endsWith('/shot.png'))).toHaveLength(1);
  });

  it('serves a session image by its name only, as an image the browser may cache and never runs', async () => {
    const name = putAsset(root, 'img', PNG);
    const res = await fetch(new URL(`/api/s/img/asset/${name}`, srv.url));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toContain('immutable');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await fetch(new URL('/api/s/img/asset/..%2fsession.json', srv.url))).status).toBe(400);
    expect((await fetch(new URL(`/api/s/img/asset/${'a'.repeat(52)}.svg`, srv.url))).status).toBe(
      400,
    );
    expect((await fetch(new URL(`/api/s/img/asset/${'a'.repeat(52)}.png`, srv.url))).status).toBe(
      404,
    );
  });

  it('several issues: one pane each, all listed; a refresh without one drops its pane', async () => {
    const run = await newSession(root, 'multi', { ...spec(), issue: ['app#7', 'app#8'] }, glab);
    expect(run.output).toMatchObject({
      title: 'Order detail',
      pane: '1-issue/1-app-7.md',
      issues: [
        { ref: 'app#7', title: 'Order detail', pane: '1-issue/1-app-7.md' },
        { ref: 'app#8', title: 'Own order detail', pane: '1-issue/2-app-8.md' },
      ],
    });
    expect(loadSession(root, 'multi')).toMatchObject({
      issue: { repo: 'app', iid: 7 },
      issues: [
        { repo: 'app', iid: 7, title: 'Order detail' },
        { repo: 'app', iid: 8, title: 'Own order detail' },
      ],
    });
    const again = await newSession(root, 'multi', { ...spec(), issue: 'app#7' }, glab);
    expect(again.output).toMatchObject({ pane: '1-issue/1-issue.md' });
    expect(readdirSync(join(root, 'multi/1-issue')).filter((f) => f.endsWith('.md'))).toEqual([
      '1-issue.md',
    ]);
    expect(loadSession(root, 'multi')).not.toHaveProperty('issues');
    await expect(
      newSession(root, 'multi', { ...spec(), issue: ['app#7', 'app#7'] }, glab),
    ).rejects.toThrow('each --issue once');
  });

  it('a screenshot is kept and shown: before | after per role, dev in the deployment window', async () => {
    const png = join(dir, 'shot.png');
    const of = { screen: 'Manage Orders', role: 'Admin Crew' };
    const out = await shot(root, 'img', png, { ...of, when: 'before' });
    expect(out).toMatchObject({ pane: '2-screens/1-screens.md', shots: 1 });
    await shot(root, 'img', png, { ...of, when: 'after', note: '20/20 rows read New · type' });
    const md = readFileSync(join(root, 'img/2-screens/1-screens.md'), 'utf8');
    expect(md).toContain('## Manage Orders');
    expect(md).toContain(
      `| Admin Crew | ![Manage Orders · Admin Crew · before](/api/s/img/asset/${out.asset}) | ![Manage Orders · Admin Crew · after](/api/s/img/asset/${out.asset}) |`,
    );
    expect(md).toContain('- Admin Crew, after: 20/20 rows read New · type');
    const dev = await shot(root, 'img', png, { ...of, when: 'dev' });
    expect(dev).toMatchObject({ pane: '3-deployment/1-dev-check.md', shots: 3 });
    expect(readFileSync(join(root, 'img/3-deployment/1-dev-check.md'), 'utf8')).toContain(
      '| Manage Orders | Admin Crew |',
    );
    const other = { screen: 'x', role: 'y', when: 'before' };
    expect(await refusal(shot(root, 'img', png, { ...other, when: 'later' }))).toMatchObject({
      exit: 2,
    });
    expect(await refusal(shot(root, 'img', png, { ...other, screen: 'a|b' }))).toMatchObject({
      exit: 2,
    });
    const page = readFileSync(join(dir, 'page.html'));
    const to = `/api/s/img/assets?${new URLSearchParams(other).toString()}` as const;
    expect(await refusal(askAlone(root, to, page))).toMatchObject({ exit: 1 });
  });
});

describe('tw shot keeps a PNG as a lossless WebP', () => {
  const dot = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  const screen = () => new Bun.Image(dot).resize(640, 400).png().bytes();

  it('smaller, the same size in pixels, and every pixel the same', async () => {
    const png = await screen();
    const kept = await smallerShot(png);
    expect(imageKind(kept)).toBe('webp');
    expect(kept.length).toBeLessThan(png.length);
    expect(await new Bun.Image(kept).metadata()).toMatchObject({ width: 640, height: 400 });
    expect(await new Bun.Image(kept).png().bytes()).toEqual(await new Bun.Image(png).png().bytes());
  });

  it("keeps the bytes as they are for a JPEG, for a PNG that can't be decoded, and for one longer than a WebP can be", async () => {
    const jpg = await new Bun.Image(await screen()).jpeg().bytes();
    expect(await smallerShot(jpg)).toBe(jpg);
    const broken = Buffer.concat([dot.subarray(0, 8), Buffer.from('no image')]);
    expect(await smallerShot(broken)).toBe(broken);
    const long = await new Bun.Image(dot).resize(2, 16384).png().bytes();
    expect(await smallerShot(long)).toBe(long);
  });
});

describe('sources and approvals (a software passkey, on a temporary root)', () => {
  let srv: TreeWebServer;
  let token = '';
  let origin = '';
  let key: Awaited<ReturnType<typeof softKey>>;
  beforeAll(async () => {
    srv = startServer({ root, port: 0 });
    token = readFileSync(join(root, '.token'), 'utf8');
    origin = `http://localhost:${String(srv.port)}`;
    key = await softKey();
  });
  afterAll(() => {
    srv.stop();
  });
  const call = asCard((path: string, body?: unknown, withToken = true) =>
    fetch(new URL(path, srv.url), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Origin: srv.url.slice(0, -1),
        'Content-Type': 'application/json',
        ...(withToken ? {} : { 'X-Tree-Web-Token': '' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  /** Starts an ask as `tw ask` does, of the app at `o.origin`; resolves once its card is on the page. */
  const asking = (minutes = 1, pins?: string[], action = 'comment') =>
    startAsk(root, 'img', {
      action,
      title: 'Open MR fix/issue-21 into development',
      detail: 'Closes #21.',
      minutes,
      origin,
      pins,
    });
  const approve = async (
    id: string,
    challengeOf = async () => {
      const res = await call(`/api/s/img/asks/${id}/challenge`, {});
      return ((await res.json()) as { challenge: string }).challenge;
    },
  ) =>
    call(`/api/s/img/asks/${id}/answer`, {
      answer: 'approve',
      assertion: await key.sign(await challengeOf(), origin),
    });

  it('an event with the page token is the page’s; without it nothing is written (401); a restart keeps the token', async () => {
    expect(token).toMatch(/^[\w-]{43}$/);
    expect((statSync(join(root, '.token')).mode & 0o777).toString(8)).toBe('600');
    expect(await (await call('/?s=img')).text()).toContain(
      `<meta name="tw-token" content="${token}" />`,
    );
    await call('/api/s/img/event', { kind: 'text', text: 'from the page' });
    expect(chatLines('img').at(-1)).toMatchObject({
      from: 'user',
      source: 'page',
      text: 'from the page',
    });
    const before = chatLines('img').length;
    const curl = await call('/api/s/img/event', { kind: 'text', text: 'from curl' }, false);
    expect(curl.status).toBe(401);
    const guessed = await fetch(new URL('/api/s/img/event', srv.url), {
      method: 'POST',
      headers: { Origin: srv.url.slice(0, -1), 'X-Tree-Web-Token': 'f'.repeat(43) },
      body: JSON.stringify({ kind: 'text', text: 'x' }),
    });
    expect(guessed.status).toBe(401);
    expect(chatLines('img')).toHaveLength(before);
    const again = startServer({ root, port: 0 });
    again.stop();
    expect(readFileSync(join(root, '.token'), 'utf8')).toBe(token);
  });

  it('sets up one passkey, from the page only and checked; a second is refused until reset', async () => {
    expect((await call('/api/s/img/passkey/challenge', {}, false)).status).toBe(401);
    expect(await (await call('/api/s/img/passkey')).json()).toEqual({ registered: false });
    const options = (await (await call('/api/s/img/passkey/challenge', {})).json()) as {
      challenge: string;
      rp: { id: string };
      pubKeyCredParams: { alg: number }[];
      authenticatorSelection: { userVerification: string };
    };
    expect(options).toMatchObject({
      rp: { id: 'localhost' },
      pubKeyCredParams: [{ alg: -7 }],
      authenticatorSelection: { userVerification: 'required' },
    });
    const wrong = await call('/api/s/img/passkey/register', {
      challenge: options.challenge,
      ...key.register(options.challenge, 'http://127.0.0.1:4317'),
    });
    expect(wrong.status).toBe(400); // and the challenge is spent
    const fresh = (
      (await (await call('/api/s/img/passkey/challenge', {})).json()) as { challenge: string }
    ).challenge;
    const ok = await call('/api/s/img/passkey/register', {
      challenge: fresh,
      ...key.register(fresh, origin),
    });
    expect(await ok.json()).toMatchObject({ registered: true });
    expect(loadPasskey(root)).toMatchObject({ id: key.id, alg: -7 });
    expect((statSync(join(root, 'passkeys.json')).mode & 0o777).toString(8)).toBe('600');
    expect(chatLines('img').at(-1)).toMatchObject({ from: 'chain', kind: 'passkey' });
    expect((await call('/api/s/img/passkey/challenge', {})).status).toBe(409);
  });

  it('tw ask: the page signs this request with the passkey, the server checks it, and tw ask checks it again', async () => {
    const { id, done } = await asking();
    const view = (await (await call(`/api/s/img/asks/${id}`)).json()) as Record<string, unknown>;
    expect(view).toMatchObject({
      id,
      action: 'comment',
      state: 'pending',
      passkey: true,
      detail_html: expect.stringContaining('Closes') as string,
    });
    expect(view).not.toHaveProperty('challenge');
    expect(chatLines('img').at(-1)).toMatchObject({ from: 'claude', kind: 'ask', ask: id });
    expect((await approve(id)).status).toBe(200);
    expect(await done).toMatchObject({
      ask: id,
      answer: 'approve',
      proof: 'passkey',
      credential: key.id,
    });
    expect(chatLines('img').at(-1)).toMatchObject({
      from: 'user',
      source: 'page',
      kind: 'answer',
      answer: 'approve',
    });
    expect((await approve(id)).status).toBe(409); // recorded once
  });

  it('approving needs the page token and a signature of this request; a bad one leaves it pending', async () => {
    const { id, done } = await asking();
    const signed = await key.sign('another-challenge', origin);
    expect(
      (await call(`/api/s/img/asks/${id}/answer`, { answer: 'approve', assertion: signed }, false))
        .status,
    ).toBe(401);
    const bad = await call(`/api/s/img/asks/${id}/answer`, {
      answer: 'approve',
      assertion: signed,
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain('not this request');
    const real = (
      (await (await call(`/api/s/img/asks/${id}/challenge`, {})).json()) as { challenge: string }
    ).challenge;
    const elsewhere = await key.sign(real, 'http://127.0.0.1:4317');
    expect(
      (await call(`/api/s/img/asks/${id}/answer`, { answer: 'approve', assertion: elsewhere }))
        .status,
    ).toBe(400);
    expect(((await (await call(`/api/s/img/asks/${id}`)).json()) as { state: string }).state).toBe(
      'pending',
    );
    expect((await call(`/api/s/img/asks/${id}/answer`, { answer: 'decline' })).status).toBe(200);
    expect(await done).toMatchObject({ answer: 'decline' });
  });

  it('an ask ends without approval when it expires or is answered in the terminal', async () => {
    const short = await asking(0.002);
    expect(await short.done).toMatchObject({ answer: 'expired' });
    const cancelled = await asking();
    expect(cancelAsk(root, 'img', cancelled.id)).toEqual({ ask: cancelled.id, state: 'cancelled' });
    expect(await cancelled.done).toMatchObject({ answer: 'cancelled' });
    expect(await (await call(`/api/s/img/asks/${cancelled.id}`)).json()).toMatchObject({
      state: 'cancelled',
      by: 'terminal',
    });
  });

  it('tw step confirm --bell: the passkey signs every command as it is, and only those then run', async () => {
    const s = 'bell';
    const web = 'https://gitlab.example.com/group/app';
    const make = (steps: Record<string, string>) => {
      write(root, {
        [`${s}/session.json`]: JSON.stringify({
          title: 'T',
          issue: { repo: 'app', iid: 7, url: `${web}/-/issues/7` },
          repos: [
            { name: 'app', path: root, ref: 'HEAD', sha: 'a'.repeat(40), web, on_remote: true },
          ],
          steps: Object.fromEntries(
            Object.entries(steps).map(([k, cmd]) => [k, { repo: 'app', cmd }]),
          ),
        }),
        [`.steps/${s}.resumed`]: '',
      });
    };
    const start = async () => {
      let id = '';
      const done = ask(root, s, { action: 'steps', minutes: 1, origin }, (x) => (id = x));
      for (let i = 0; i < 600 && !id; i++) await Bun.sleep(5);
      return { id, done };
    };
    const post = (id: string, what: string, body: object) =>
      call(`/api/s/${s}/asks/${id}/${what}`, body);
    const signed = async (id: string) => {
      const res = await post(id, 'challenge', {});
      const { challenge } = (await res.json()) as { challenge: string };
      return { answer: 'approve', assertion: await key.sign(challenge, origin) };
    };
    const state = (id: string) =>
      (JSON.parse(readFileSync(join(root, s, 'asks', `${id}.json`), 'utf8')) as { state: string })
        .state;
    const waits = () => toConfirm(root, s, loadSession(root, s)).steps.map((x) => x.step);

    make({ t: 'echo one\necho ```two```', u: 'true' });
    const no = await start();
    const { detail, action } = JSON.parse(
      readFileSync(join(root, s, 'asks', `${no.id}.json`), 'utf8'),
    ) as { detail: string; action: string };
    expect(action).toBe('steps');
    expect(detail).toContain(
      `**t** in app (${web}):\n\n\`\`\`\`sh\necho one\necho \`\`\`two\`\`\`\n\`\`\`\``,
    );
    expect(detail).toContain('```sh\ntrue\n```');
    await post(no.id, 'answer', { answer: 'decline' });
    expect(await no.done).toMatchObject({ answer: 'decline', ask: no.id });
    expect(waits()).toEqual(['t', 'u']);

    // Changed while the bell asked, before the user signed or after: the yes was for other commands.
    const old = await start();
    make({ t: 'echo other', u: 'true' });
    expect((await post(old.id, 'challenge', {})).status).toBe(409);
    const late = await start();
    const yes = await signed(late.id);
    make({ t: 'echo other', u: 'true', v: 'echo more' });
    expect((await post(late.id, 'answer', yes)).status).toBe(409);
    for (const x of [old, late]) {
      expect(await x.done).toMatchObject({
        answer: 'invalid',
        reason: `the steps of ${s} changed while the bell asked: ask again`,
      });
      expect(state(x.id)).toBe('expired');
    }
    expect(waits()).toEqual(['t', 'u', 'v']);

    // They can't be confirmed: the approval doesn't stand either, and can be given again.
    const ok = await start();
    chmodSync(join(root, '.steps'), 0o500);
    try {
      expect((await post(ok.id, 'answer', await signed(ok.id))).status).toBe(500);
    } finally {
      chmodSync(join(root, '.steps'), 0o700);
    }
    expect(state(ok.id)).toBe('pending');
    expect(waits()).toEqual(['t', 'u', 'v']);
    expect((await post(ok.id, 'answer', await signed(ok.id))).status).toBe(200);
    expect(await ok.done).toMatchObject({
      confirmed: ['t', 'u', 'v'],
      answer: 'approve',
      ask: ok.id,
    });
    expect(waits()).toEqual([]);
    expect(
      await ask(root, s, { action: 'steps', minutes: 1, origin }).then(Object.entries),
    ).toEqual([['confirmed', []]]);

    // What can't be shown as it is, is not asked; the terminal's way is named only without a passkey.
    const keys = join(root, 'passkeys.json');
    const was = readFileSync(keys, 'utf8');
    for (const cmd of ['echo a\u202eb', 'echo 3171011501990000', `echo ${'x'.repeat(17_000)}`]) {
      make({ t: cmd });
      const asked = () => ask(root, s, { action: 'steps', minutes: 1, origin }).catch(String);
      const why = await asked();
      expect(why).toContain('not asked in the bell');
      expect(why).toContain("can't be confirmed at all");
      expect(why).not.toContain('tw step confirm');
      writeFileSync(keys, '[]');
      try {
        expect(await asked()).toContain(`in the terminal run tw step confirm ${s} `);
      } finally {
        writeFileSync(keys, was);
      }
    }
    rmSync(join(root, s), { recursive: true });
  });

  it('tw ask --pin copies each md pane write-once after the guard read all of it; an approval needs the copies unchanged', async () => {
    const w = newWindow(root, 'img', 'ship');
    const ref = `${String(w.n)}.note-a`;
    // Over the 16 KB of one judge call, so the guard splits it (guard.test.ts), and the pin is whole.
    const long = Array.from({ length: 400 }, (_, i) => `line ${String(i)} ${'x'.repeat(50)}`);
    const made = await splitWindow(root, 'img', w.n, 'note-a', 'md', long.join('\n'));
    const pinned = await asking(1, [ref]);
    const recOf = (id: string) =>
      JSON.parse(readFileSync(join(root, 'img/asks', `${id}.json`), 'utf8')) as SignedAsk & {
        pins: { pane: string; name: string; path: string; sha256: string; file: string }[];
      };
    const pin = recOf(pinned.id).pins[0]!;
    const { sha256, ...where } = pin;
    expect(where).toEqual({
      pane: ref,
      name: 'note-a',
      path: made.pane,
      file: `asks/${pinned.id}/1-note-a.md`,
    });
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    const copy = join(root, 'img', pin.file);
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(join(root, 'img', made.pane), 'utf8'));
    expect((statSync(copy).mode & 0o777).toString(8)).toBe('444');
    const pinRuns = readdirSync(join(root, 'img/runs'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(root, 'img/runs', f), 'utf8')) as Run)
      .filter((r) => r.chain === 'guard' && (r.input as { flow?: string }).flow === 'pin');
    expect(pinRuns.map((r) => (r.input as { texts: number }).texts)).toEqual([1]);
    expect(await (await call(`/api/s/img/asks/${pinned.id}`)).json()).toMatchObject({
      pins: [{ pane: ref, sha256: pin.sha256, matches: true }],
    });
    expect((await approve(pinned.id)).status).toBe(200);
    expect(await pinned.done).toMatchObject({
      answer: 'approve',
      pins: [{ pane: ref, file: copy, sha256: pin.sha256 }],
    });

    // A copy changed after it was asked: there is nothing to sign any more, and tw ask says why.
    const changed = await asking(1, [ref]);
    const changedCopy = join(root, 'img', recOf(changed.id).pins[0]!.file);
    chmodSync(changedCopy, 0o644);
    writeFileSync(changedCopy, 'something else');
    const refused = await call(`/api/s/img/asks/${changed.id}/challenge`, {});
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain(
      'changed since it was asked',
    );
    expect(await changed.done).toMatchObject({
      answer: 'invalid',
      reason: expect.stringContaining('changed since it was asked') as string,
    });

    // A held line in the middle of a long pane: the pane's own guard refuses it, and with the file
    // changed after that guard --pin does, so it is not asked and nothing is copied.
    const middle = `${'a'.repeat(9000)}\nHOLD-ME in the middle\n${'b'.repeat(9000)}`;
    await expect(splitWindow(root, 'img', w.n, 'note-b', 'md', middle)).rejects.toThrow('held');
    write(join(root, 'img', w.id), { '7-note-b.md': middle });
    const asks = readdirSync(join(root, 'img/asks')).length;
    const pinning = (pins: string[]) =>
      ask(root, 'img', { action: 'comment', title: 'Post', detail: '', minutes: 1, origin, pins });
    await expect(pinning([ref, `${String(w.n)}.note-b`])).rejects.toThrow('held by the guard');
    await expect(pinning([`${String(w.n)}.nope`])).rejects.toThrow('no pane nope');
    await expect(pinning(['note-a'])).rejects.toThrow('expected <window n>.<pane>');
    expect(readdirSync(join(root, 'img/asks')).length).toBe(asks);

    // The guard measures its parts after NFKC (`…` is three characters), so lines that grow, and one
    // line longer than a part, are read and pinned whole.
    // (Written as files: split-window would store them normalized already.)
    write(join(root, 'img', w.id), {
      '8-dots.md': Array.from({ length: 400 }, () => `${'…'.repeat(20)}${'x'.repeat(30)}`).join(
        '\n',
      ),
      '9-wide.md': '…'.repeat(6000),
    });
    const dots = await asking(1, [`${String(w.n)}.dots`, `${String(w.n)}.wide`]);
    expect(recOf(dots.id).pins.map((p) => readFileSync(join(root, 'img', p.file)).length)).toEqual([
      400 * 91 - 1,
      18_000,
    ]);
    cancelAsk(root, 'img', dots.id);
    await dots.done;
    // ponytail: about ten guard runs, each starting the stub judge and gitleaks as processes: since
    // the rejects above are awaited they all count, and bun's 5 s default timed out on a busy
    // machine (load 8 to 18). Shorter only if the guard stops spawning per run.
  }, 30_000);

  it('mr --final --ask builds the final from the draft the approval pinned, not from the live session', async () => {
    const parts = { what: 'Crew got a 200.', captures: 'None.', words: 'None.' };
    const draft = await mrDraft(root, 'img', 'app', parts);
    const ref = `${String(newWindow(root, 'img', 'ship').n)}.mr-app`;
    const asked = await asking(1, [ref], 'mr');
    expect((await approve(asked.id)).status).toBe(200);
    expect(await asked.done).toMatchObject({ answer: 'approve' });
    await mrDraft(root, 'img', 'app', { ...parts, what: 'CHANGED after the approval' });
    const uploads = Object.fromEntries(
      draft.assets.map((x) => [x.name, `![${x.name}](/uploads/abc/${x.name})`]),
    );
    const port = Number(new URL(origin).port);
    const finalOf = async (body: { ask: string; uploads?: Record<string, string> }) =>
      field(
        await askApp({ root, port }, '/api/s/img/act', { do: 'mr-final', repo: 'app', ...body }),
        'mr',
      ) as { file: string; pane: string; text: string };
    const final = await finalOf({ ask: asked.id, uploads });
    expect(final.text).toContain('Crew got a 200.');
    expect(final.text).not.toContain('CHANGED');
    expect(final.text).not.toContain('/api/s/');
    expect(final.file).toBe(join(root, 'img', final.pane));
    expect(readFileSync(final.file, 'utf8')).toBe(final.text);
    expect(draft.assets.length).toBeGreaterThan(0);
    await expect(finalOf({ ask: asked.id, uploads: {} })).rejects.toThrow('not uploaded yet');
    await expect(finalOf({ ask: asked.id })).rejects.toThrow('"uploads" is required');
    // As one from before the app refused a request in free words without its pane.
    const old = { action: 'mr', title: 'Open it', detail: '', minutes: 1 };
    const { rec: unpinned } = await openAsk(root, 'img', old);
    const signed = {
      ...{ ...unpinned, state: 'approved', answered_at: new Date().toISOString() },
      assertion: await key.sign(signedText('img', unpinned.id, unpinned), origin),
    };
    writeFileSync(join(root, 'img/asks', `${unpinned.id}.json`), JSON.stringify(signed));
    await expect(finalOf({ ask: unpinned.id, uploads })).rejects.toThrow('pinned no mr-app pane');
    const pending = await asking(1, [ref], 'mr');
    await expect(finalOf({ ask: pending.id, uploads })).rejects.toThrow('is pending, not approved');
    cancelAsk(root, 'img', pending.id);
    await pending.done;
  });

  it('a record edited to say approved, with an old signature or a swapped passkey, is invalid to tw ask', async () => {
    // An old approval copied in: it signs another challenge.
    const copied = await asking();
    const file = join(root, 'img/asks', `${copied.id}.json`);
    const rec = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      file,
      JSON.stringify({
        ...rec,
        state: 'approved',
        assertion: await key.sign('an-old-challenge', origin),
      }),
    );
    expect(await copied.done).toMatchObject({
      answer: 'invalid',
      reason: 'not approved on the page',
    });
    // A key planted in passkeys.json after the ask: the app kept the one there when it asked.
    const planted = await asking();
    const evil = await softKey();
    writeFileSync(
      join(root, 'passkeys.json'),
      JSON.stringify([
        { id: evil.id, spki: evil.register('x', origin).spki, alg: -7, created: 'now' },
      ]),
    );
    const { challenge } = (await (
      await call(`/api/s/img/asks/${planted.id}/challenge`, {})
    ).json()) as { challenge: string };
    const assertion = await evil.sign(challenge, origin);
    expect(
      (await call(`/api/s/img/asks/${planted.id}/answer`, { answer: 'approve', assertion })).status,
    ).toBe(409);
    expect(await planted.done).toMatchObject({
      answer: 'invalid',
      reason: expect.stringContaining('another passkey') as string,
    });
  });

  it('an old passkeys.json (one key, no RP ID) reads as the local page’s, and it still approves', async () => {
    writeFileSync(
      join(root, 'passkeys.json'),
      JSON.stringify([
        { id: key.id, spki: key.register('x', origin).spki, alg: -7, created: '2026-11-27' },
      ]),
    );
    expect(loadPasskey(root)).toMatchObject({ id: key.id, rp_id: 'localhost' });
    const { id, done } = await asking();
    expect((await approve(id)).status).toBe(200);
    expect(await done).toMatchObject({ answer: 'approve', proof: 'passkey', credential: key.id });
  });

  it('tw passkey reset forgets the passkey; an ask nobody answers expires, and one of no known action is refused', async () => {
    const asks = { origin, detail: '' };
    const short = await ask(root, 'img', {
      ...asks,
      action: 'comment',
      title: 'Push fix/x',
      minutes: 0.001,
    });
    expect(short).toMatchObject({ answer: 'expired', action: 'comment' });
    const deployed = ask(root, 'img', { ...asks, action: 'deploy', title: 'x' });
    expect(await refusal(deployed)).toMatchObject({ exit: 2 });
    // Closing the session on the page ends its watch: no approval is spent on that.
    const watch = await refusal(
      ask(root, 'img', { ...asks, action: 'watch', title: 'Stop watching img?' }),
    );
    expect(watch.exit).toBe(2);
    expect(watch.message).toContain('push, mr, comment, close, other');
    const reset = twSync(['passkey', 'reset'], { ...process.env, TREE_WEB_ROOT: root });
    expect(JSON.parse(reset.out)).toEqual({ removed: true });
    expect(existsSync(join(root, 'passkeys.json'))).toBe(false);
  });
});

chatsFit(['chain:passkey', 'chain:run', 'claude:ask', 'claude:window', 'user:answer']);
