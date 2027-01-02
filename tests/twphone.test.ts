/** tw.ts: paired phones on the LAN, and the store's setting on the page. What they share is in tw.suite.ts. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { dirname, join } from 'node:path';
import { qrSvg } from '../app/qr';
import { newSecret } from '../shared/contract';
import { softKey } from './softkey';
import { asCard, git, tree, write } from './testkit';
import { loadPasskey } from '../app/passkey';
import {
  BELL_PATH,
  brief,
  cancelAsk,
  loadDevices,
  loadSession,
  needsSummary,
  newWindow,
  pair,
  putAsset,
  revokeDevice,
  type Run,
  signedText,
  splitWindow,
  summarize,
  type TreeWebServer,
} from '../app/tw';
import { ask, askApp, newSession } from './door.suite';
import { PNG, type SignedAsk, TW, twKit } from './tw.suite';

const {
  startServer,
  fetch,
  temp,
  makeRepo,
  repo,
  GLAB,
  root,
  spec,
  read,
  noGitLab,
  listen,
  startAsk,
  chatsFit,
} = twKit();

describe('phone mode: tw pair, paired devices and the LAN listener (on a temporary root)', () => {
  const phoneRoot = temp('tw-phone-');
  const tlsDir = join(phoneRoot, 'tls');
  const HOST = 'localhost';
  const IPHONE =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1';
  const COOKIE =
    /^tw_device=([A-Za-z0-9_-]{43}); HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=31536000$/;
  const hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
  let srv: TreeWebServer;
  /** The authority's certificate, PEM, from <root>/tls: what the "phone" trusts. */
  let ca = '';
  let lanPort = 0;
  let cookie = '';
  let deviceId = '';
  beforeAll(async () => {
    await newSession(phoneRoot, 'ph', spec(), GLAB);
    srv = startServer({ root: phoneRoot, port: 0, host: HOST, lanPort: 0, setupPort: 0 });
  });
  afterAll(() => {
    srv.stop();
  });

  /** A request to the LAN listener as the phone sends it, trusting the authority. */
  const lan = (
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
    port = lanPort,
  ) =>
    fetch(`https://${HOST}:${String(port)}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: {
        Origin: `https://${HOST}:${String(port)}`,
        'Content-Type': 'application/json',
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      tls: { ca },
    });
  const pairing = (now?: number) =>
    pair(phoneRoot, {
      host: HOST,
      lanPort: 4318,
      setupPort: 4319,
      ...(now === undefined ? {} : { now }),
    });

  it('listens on nothing on the LAN, and makes no certificate, with no pairing code and no device', async () => {
    expect(await srv.phone()).toEqual({ host: HOST, lan: null, setup: null });
    expect(existsSync(tlsDir)).toBe(false);
  });

  it('tw pair: the TLS files (0600), a code kept as its hash only; setup serves the page and the authority with the printed SHA-256, nothing else', async () => {
    const res = await pairing();
    expect(res.pair_url).toBe(`https://localhost:4318/pair#${res.code}`);
    expect(res.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.setup_url).toMatch(/^http:\/\/[^/]+:4319\/$/);
    const kept = readFileSync(join(phoneRoot, 'pairing.json'), 'utf8');
    expect(kept).not.toContain(res.code);
    expect(JSON.parse(kept)).toMatchObject({ code_sha256: hex(res.code) });
    expect(Date.parse(res.expires) - Date.now()).toBeGreaterThan(4 * 60_000);
    for (const f of ['authority.pem', 'host.pem', 'pairing.json'])
      expect(statSync(join(phoneRoot, f === 'pairing.json' ? f : `tls/${f}`)).mode & 0o777).toBe(
        0o600,
      );
    ca = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----\n/.exec(
      readFileSync(join(tlsDir, 'authority.pem'), 'utf8'),
    )?.[0] as string;
    expect(new X509Certificate(ca).fingerprint256).toBe(res.fingerprint);

    const st = await srv.phone();
    expect(st.lan).toBeNumber();
    expect(st.setup).toBeNumber();
    lanPort = st.lan as number;
    const setup = (path: string, method = 'GET') =>
      fetch(`http://127.0.0.1:${String(st.setup)}${path}`, { method });
    const der = await setup('/ca.crt');
    expect(der.status).toBe(200);
    expect(der.headers.get('content-type')).toBe('application/x-x509-ca-cert');
    expect(der.headers.get('content-disposition')).toStartWith('attachment');
    const bytes = new Uint8Array(await der.arrayBuffer());
    expect(hex(bytes).toUpperCase().match(/../g)?.join(':')).toBe(res.fingerprint);
    expect(new X509Certificate(Buffer.from(bytes)).toString()).toBe(ca);
    const page = await setup('/');
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain(res.fingerprint);
    for (const path of ['/health', '/api/sessions', '/pair', '/events', '/ca.crt/x'])
      expect((await setup(path)).status).toBe(404);
    expect((await setup('/ca.crt', 'POST')).status).toBe(404);
  });

  it('pairs: GET /pair is the page, POST /pair with the live code sets the device cookie and uses the code up; setup stops', async () => {
    const page = await lan('/pair');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("fetch('/pair'");
    expect((await lan('/pair', { body: { code: 'x'.repeat(43) } })).status).toBe(401);

    const res = await pairing();
    const ok = await lan('/pair', { body: { code: res.code }, headers: { 'User-Agent': IPHONE } });
    expect(ok.status).toBe(200);
    const sent = (await ok.json()) as { ok: boolean; device: string; name: string; go: string };
    expect(sent).toMatchObject({ ok: true, name: 'iPhone', go: '/' });
    const set = COOKIE.exec(ok.headers.get('set-cookie') ?? '');
    expect(set).not.toBeNull();
    const token = set?.[1] ?? '';
    cookie = `tw_device=${token}`;
    deviceId = sent.device;
    const file = readFileSync(join(phoneRoot, 'devices.json'), 'utf8');
    expect(file).not.toContain(token);
    expect(JSON.parse(file)).toEqual([
      {
        id: deviceId,
        name: 'iPhone',
        token_sha256: hex(token),
        created: expect.any(String) as unknown as string,
        last_seen: expect.any(String) as unknown as string,
      },
    ]);
    expect(statSync(join(phoneRoot, 'devices.json')).mode & 0o777).toBe(0o600);

    // Used once: the same code again fails, and the setup listener stops with no code live.
    expect((await lan('/pair', { body: { code: res.code } })).status).toBe(401);
    expect(existsSync(join(phoneRoot, 'pairing.json'))).toBe(false);
    expect(await srv.phone()).toEqual({ host: HOST, lan: lanPort, setup: null });
  });

  it('a new tw pair replaces the live code, and an expired code fails and stops the setup listener', async () => {
    const first = await pairing();
    expect((await srv.phone()).setup).toBeNumber();
    const late = await pairing(Date.now() - 6 * 60_000);
    expect((await lan('/pair', { body: { code: first.code } })).status).toBe(401);
    expect((await lan('/pair', { body: { code: late.code } })).status).toBe(401);
    expect(await srv.phone()).toEqual({ host: HOST, lan: lanPort, setup: null });
    expect(loadDevices(phoneRoot)).toHaveLength(1);
  });

  it('every other LAN request needs a paired device: none or a bad cookie is 401; with it, routed as the page is, without the page token', async () => {
    expect((await lan('/api/sessions')).status).toBe(401);
    for (const bad of [`tw_device=${'A'.repeat(43)}`, 'tw_device=short', `${cookie}x`])
      expect((await lan('/api/sessions', { headers: { Cookie: bad } })).status).toBe(401);
    const listed = await lan('/api/sessions', { headers: { Cookie: `theme=dark; ${cookie}` } });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { id: string }[]).map((x) => x.id)).toEqual(['ph']);

    // GET / is the phone's own view (phone.html and its bundle), never the page, and has no token.
    const page = await lan('/', { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<script type="module" src="/phone.js">');
    expect(html).not.toContain('/page.js');
    expect(html).not.toContain(readFileSync(join(phoneRoot, '.token'), 'utf8'));
    const js = await lan('/phone.js', { headers: { Cookie: cookie } });
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(await js.text()).toContain('/events');
    // The local listener still serves the page, with its token.
    const onHost = await fetch(srv.url);
    expect(await onHost.text()).toContain(readFileSync(join(phoneRoot, '.token'), 'utf8'));

    // The local token is not the phone's: a page-only route stays closed to it.
    const token = readFileSync(join(phoneRoot, '.token'), 'utf8');
    const close = await lan('/api/s/ph/close', {
      body: {},
      headers: { Cookie: cookie, 'X-Tree-Web-Token': token },
    });
    expect(close.status).toBe(403);
  });

  it('answers 403 to a foreign Host and to a POST with a foreign, http or missing Origin, paired or not', async () => {
    const paired = { Cookie: cookie };
    for (const host of ['evil.example', `127.0.0.1:${String(lanPort)}`, 'localhost:1'])
      expect((await lan('/api/sessions', { headers: { ...paired, Host: host } })).status).toBe(403);
    expect((await lan('/pair', { headers: { Host: 'evil.example' } })).status).toBe(403);
    const body = { kind: 'text', text: 'cross-site' };
    for (const origin of ['https://evil.example', `http://localhost:${String(lanPort)}`, ''])
      expect(
        (await lan('/api/s/ph/event', { body, headers: { ...paired, Origin: origin } })).status,
      ).toBe(403);
    expect((await lan('/pair', { body: { code: 'x' }, headers: { Origin: '' } })).status).toBe(403);
  });

  it('writes last_seen at most once a minute', async () => {
    const file = join(phoneRoot, 'devices.json');
    const seen = () => loadDevices(phoneRoot)[0]?.last_seen ?? '';
    const before = seen();
    expect((await lan('/health', { headers: { Cookie: cookie } })).status).toBe(200);
    expect(seen()).toBe(before);
    const old = new Date(Date.now() - 2 * 60_000).toISOString();
    writeFileSync(
      file,
      JSON.stringify(loadDevices(phoneRoot).map((d) => ({ ...d, last_seen: old }))),
    );
    expect((await lan('/health', { headers: { Cookie: cookie } })).status).toBe(200);
    expect(Date.now() - Date.parse(seen())).toBeLessThan(10_000);
  });

  // ---- what a paired device may do: answer the bell, nothing else ----

  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131 Mobile';
  /** A request on this Mac's local listener: with `token`, or by default the page's. */
  const onHost = (path: string, body: unknown, token: Record<string, string> = {}) =>
    fetch(new URL(path, srv.url), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Origin: srv.url.slice(0, -1), 'Content-Type': 'application/json', ...token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** The page on this Mac: the local listener, with the page token. */
  const local = asCard((path: string, body?: unknown) => onHost(path, body));
  /** A device's event stream ended: past the events buffered before it was revoked, to the end. */
  const streamEnds = async (reader: { read: () => Promise<{ done: boolean }> }) => {
    let ended = false;
    try {
      for (let i = 0; i < 20 && !ended; i++) ended = (await reader.read()).done;
    } catch {
      ended = true;
    }
    return ended;
  };
  /** A paired device's request, with its cookie (`cookie`, the iPhone's, by default). */
  const phone = asCard((path: string, body?: unknown, as: string = cookie) =>
    lan(path, { headers: { Cookie: as }, ...(body === undefined ? {} : { body }) }),
  );
  const localOrigin = () => `http://localhost:${String(srv.port)}`;
  const phoneOrigin = () => `https://${HOST}:${String(lanPort)}`;
  const phoneChat = () =>
    readFileSync(join(phoneRoot, 'ph', 'chat.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  let phoneKey: Awaited<ReturnType<typeof softKey>>;
  let pageKey: Awaited<ReturnType<typeof softKey>>;
  /**
   * Starts `tw ask` on session ph (checked against the local page's origin, as the CLI does),
   * pinning the md panes `pins` names (`--pin`).
   */
  const asking = (pins?: string[]) =>
    startAsk(phoneRoot, 'ph', {
      action: 'comment',
      title: 'Open MR',
      detail: 'Closes #31.',
      minutes: 1,
      origin: localOrigin(),
      pins,
    });
  const challengeOf = async (res: Response) =>
    ((await res.json()) as { challenge: string }).challenge;
  /** Sets up a passkey through `call` (the local page's or a device's routes), signed for `origin`. */
  const setUp = async (
    call: (path: string, body?: unknown) => Promise<Response>,
    key: Awaited<ReturnType<typeof softKey>>,
    origin: string,
  ) => {
    const challenge = await challengeOf(await call('/api/s/ph/passkey/challenge', {}));
    return call('/api/s/ph/passkey/register', { challenge, ...key.register(challenge, origin) });
  };

  it('a device sets up its own passkey on the LAN, for its origin and host name; a second is 409, and the local page keeps its own', async () => {
    phoneKey = await softKey(HOST);
    pageKey = await softKey();
    expect(await (await phone('/api/s/ph/passkey')).json()).toEqual({ registered: false });
    const options = (await (await phone('/api/s/ph/passkey/challenge', {})).json()) as {
      challenge: string;
      rp: { id: string };
    };
    expect(options.rp.id).toBe(HOST);
    // Signed for the local page's origin, not the device's: refused (and the challenge is spent).
    const wrong = await phone('/api/s/ph/passkey/register', {
      challenge: options.challenge,
      ...phoneKey.register(options.challenge, localOrigin()),
    });
    expect(wrong.status).toBe(400);
    // A challenge the local page was given sets up nothing for the device.
    const theirs = await challengeOf(await local('/api/s/ph/passkey/challenge', {}));
    const borrowed = await phone('/api/s/ph/passkey/register', {
      challenge: theirs,
      ...phoneKey.register(theirs, phoneOrigin()),
    });
    expect(((await borrowed.json()) as { error: string }).error).toContain('unknown or expired');
    expect(await (await setUp(phone, phoneKey, phoneOrigin())).json()).toMatchObject({
      registered: true,
    });
    expect(loadPasskey(phoneRoot, deviceId)).toMatchObject({
      id: phoneKey.id,
      rp_id: HOST,
      origin: phoneOrigin(),
      device: deviceId,
    });
    expect(loadPasskey(phoneRoot)).toBeNull();
    expect(phoneChat().at(-1)).toMatchObject({
      from: 'chain',
      kind: 'passkey',
      device: { id: deviceId, name: 'iPhone' },
    });
    expect((await phone('/api/s/ph/passkey/challenge', {})).status).toBe(409);
    expect(await (await local('/api/s/ph/passkey')).json()).toEqual({ registered: false });
    expect((await setUp(local, pageKey, localOrigin())).status).toBe(200);
    expect(loadPasskey(phoneRoot)).toMatchObject({ id: pageKey.id, rp_id: 'localhost' });
    expect(loadPasskey(phoneRoot)).not.toHaveProperty('device');
    expect(statSync(join(phoneRoot, 'passkeys.json')).mode & 0o777).toBe(0o600);
  });

  it('a device approves with its own passkey: tw ask returns approve, proof passkey and the device; the record and the chat line name it', async () => {
    const { id, done } = await asking();
    expect(await (await phone(`/api/s/ph/asks/${id}`)).json()).toMatchObject({ passkey: true });
    const options = (await (await phone(`/api/s/ph/asks/${id}/challenge`, {})).json()) as {
      challenge: string;
      rpId: string;
      allowCredentials: { id: string }[];
    };
    expect(options).toMatchObject({ rpId: HOST, allowCredentials: [{ id: phoneKey.id }] });
    const res = await phone(`/api/s/ph/asks/${id}/answer`, {
      answer: 'approve',
      assertion: await phoneKey.sign(options.challenge, phoneOrigin()),
    });
    expect(res.status).toBe(200);
    const iphone = { id: deviceId, name: 'iPhone' };
    expect(await done).toMatchObject({
      ask: id,
      answer: 'approve',
      proof: 'passkey',
      credential: phoneKey.id,
      device: iphone,
    });
    expect(
      JSON.parse(readFileSync(join(phoneRoot, 'ph/asks', `${id}.json`), 'utf8')),
    ).toMatchObject({ state: 'approved', by: 'page', credential: phoneKey.id, device: iphone });
    expect(phoneChat().at(-1)).toMatchObject({
      from: 'user',
      source: 'page',
      kind: 'answer',
      answer: 'approve',
      device: iphone,
    });
  });

  it('each place takes only its own key: a device’s signature is refused on the local route and the local key’s on the device’s; the local key still approves on the page', async () => {
    const { id, done } = await asking();
    const res = await local(`/api/s/ph/asks/${id}/challenge`, {});
    const options = (await res.json()) as {
      challenge: string;
      rpId: string;
      allowCredentials: { id: string }[];
    };
    expect(options).toMatchObject({ rpId: 'localhost', allowCredentials: [{ id: pageKey.id }] });
    const refused = async (call: typeof local, assertion: unknown) => {
      const r = await call(`/api/s/ph/asks/${id}/answer`, { answer: 'approve', assertion });
      expect(r.status).toBe(400);
      expect(((await r.json()) as { error: string }).error).toContain('another passkey');
    };
    await refused(local, await phoneKey.sign(options.challenge, phoneOrigin()));
    await refused(local, await phoneKey.sign(options.challenge, localOrigin()));
    await refused(phone, await pageKey.sign(options.challenge, phoneOrigin()));
    await refused(phone, await pageKey.sign(options.challenge, localOrigin()));
    const ok = await local(`/api/s/ph/asks/${id}/answer`, {
      answer: 'approve',
      assertion: await pageKey.sign(options.challenge, localOrigin()),
    });
    expect(ok.status).toBe(200);
    const result = await done;
    expect(result).toMatchObject({ answer: 'approve', credential: pageKey.id });
    expect(result).not.toHaveProperty('device');
    expect(phoneChat().at(-1)).not.toHaveProperty('device');
  });

  /** Pairs another device (`ua` its User-Agent); its id and a request helper with its cookie. */
  const pairAnother = async (ua: string) => {
    const res = await pairing();
    const paired = await lan('/pair', { body: { code: res.code }, headers: { 'User-Agent': ua } });
    const { device } = (await paired.json()) as { device: string };
    const cookie2 = `tw_device=${COOKIE.exec(paired.headers.get('set-cookie') ?? '')?.[1] ?? ''}`;
    return { device, as: (path: string, body?: unknown) => phone(path, body, cookie2) };
  };

  it('a second device can’t use the first device’s key: it sets up and signs with its own; tw revoke drops its passkey', async () => {
    const { device: secondId, as: asTwo } = await pairAnother(ANDROID);
    const second = { device: secondId };
    const keyless = await asking();
    expect(await (await asTwo(`/api/s/ph/asks/${keyless.id}`)).json()).toMatchObject({
      passkey: false,
    });
    expect((await asTwo(`/api/s/ph/asks/${keyless.id}/challenge`, {})).status).toBe(409);
    expect((await asTwo(`/api/s/ph/asks/${keyless.id}/answer`, { answer: 'decline' })).status).toBe(
      200,
    );
    expect(await keyless.done).toMatchObject({ answer: 'decline' });
    const key2 = await softKey(HOST);
    expect((await setUp(asTwo, key2, phoneOrigin())).status).toBe(200);
    const { id, done } = await asking();
    const challenge = await challengeOf(await asTwo(`/api/s/ph/asks/${id}/challenge`, {}));
    const firsts = await asTwo(`/api/s/ph/asks/${id}/answer`, {
      answer: 'approve',
      assertion: await phoneKey.sign(challenge, phoneOrigin()),
    });
    expect(firsts.status).toBe(400);
    expect(((await firsts.json()) as { error: string }).error).toContain('another passkey');
    const own = await asTwo(`/api/s/ph/asks/${id}/answer`, {
      answer: 'approve',
      assertion: await key2.sign(challenge, phoneOrigin()),
    });
    expect(own.status).toBe(200);
    expect(await done).toMatchObject({
      answer: 'approve',
      credential: key2.id,
      device: { id: second.device, name: 'Android' },
    });

    expect(revokeDevice(phoneRoot, second.device)?.name).toBe('Android');
    expect(loadPasskey(phoneRoot, second.device)).toBeNull();
    expect(loadPasskey(phoneRoot, deviceId)).toMatchObject({ id: phoneKey.id });
    expect(loadPasskey(phoneRoot)).toMatchObject({ id: pageKey.id });
    expect((await asTwo('/api/sessions')).status).toBe(401);
  });

  it('a device’s passkey set up during an ask can’t approve that ask: the server says 409, and tw ask calls an approval written into the record invalid', async () => {
    const { device: thirdId, as: asThree } = await pairAnother(ANDROID);
    try {
      const { id, done } = await asking();
      const key3 = await softKey(HOST);
      expect((await setUp(asThree, key3, phoneOrigin())).status).toBe(200);
      const late = await asThree(`/api/s/ph/asks/${id}/challenge`, {});
      expect(late.status).toBe(409);
      expect(((await late.json()) as { error: string }).error).toContain(
        'set up after this approval was asked',
      );
      // By the snapshot, not by time: with the ask's time a minute later than the key's (as a key set
      // up in the same millisecond, or while the pins were guarded, would look), it's still refused.
      const askPath = join(phoneRoot, 'ph/asks', `${id}.json`);
      const asked = JSON.parse(readFileSync(askPath, 'utf8')) as Record<string, unknown>;
      const later = new Date(Date.now() + 60_000).toISOString();
      writeFileSync(askPath, JSON.stringify({ ...asked, created: later }));
      expect((await asThree(`/api/s/ph/asks/${id}/challenge`, {})).status).toBe(409);
      const own = await key3.sign(
        signedText('ph', id, asked as unknown as SignedAsk),
        phoneOrigin(),
      );
      expect(
        (await asThree(`/api/s/ph/asks/${id}/answer`, { answer: 'approve', assertion: own }))
          .status,
      ).toBe(409);
      // What a process that can write the root could do: record the approval itself, signed with
      // a key it set up for a device it paired during the ask.
      const file = join(phoneRoot, 'ph/asks', `${id}.json`);
      const rec = JSON.parse(readFileSync(file, 'utf8')) as SignedAsk;
      writeFileSync(
        file,
        JSON.stringify({
          ...rec,
          state: 'approved',
          by: 'page',
          credential: key3.id,
          assertion: await key3.sign(signedText('ph', id, rec), phoneOrigin()),
        }),
      );
      expect(await done).toMatchObject({ answer: 'invalid', reason: 'not approved on the page' });
      expect(revokeDevice(phoneRoot, thirdId)?.name).toBe('Android');
    } finally {
      // A failure above must not leave it paired for the tests after this one.
      revokeDevice(phoneRoot, thirdId);
    }
  });

  it('a device answers the bell and nothing else: a message, a run, words for a ❓, a kill, a close and the guard are 403; an option runs decide, its chat line naming the device', async () => {
    const w = newWindow(phoneRoot, 'ph', 'flow');
    const made = await splitWindow(phoneRoot, 'ph', w.n, 'flow', 'tree', JSON.stringify(tree()));
    const before = phoneChat().length;
    for (const [path, body] of [
      ['/api/s/ph/event', { kind: 'text', text: 'from the phone' }],
      ['/api/s/ph/event', { kind: 'run', step: 'ok' }],
      ['/api/s/ph/event', { kind: 'decision', pane: made.pane, q: 'q1', other: 'in words' }],
      [`/api/s/ph/kill/${w.id}`, {}],
      ['/api/s/ph/close', {}],
      ['/api/s/ph/guard/challenge', {}],
      ['/api/s/ph/guard', { mode: 'on' }],
    ] as const) {
      const res = await phone(path, body);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toContain('answers the bell');
    }
    expect(phoneChat()).toHaveLength(before);
    expect(existsSync(join(phoneRoot, 'ph', made.pane))).toBe(true);

    const res = await phone('/api/s/ph/event', {
      kind: 'decision',
      pane: made.pane,
      q: 'q1',
      option: 'b',
    });
    expect(res.status).toBe(200);
    const run = (await res.json()) as Run;
    expect(run).toMatchObject({ chain: 'decide', ok: true });
    expect(phoneChat().slice(-2)[0]).toMatchObject({
      from: 'user',
      source: 'page',
      kind: 'decision',
      option: 'b',
      run: run.id,
      device: { id: deviceId, name: 'iPhone' },
    });
  });

  /** Another program on this machine: the local listener, without the page token. */
  const script = (path: string, body?: unknown) => onHost(path, body, { 'X-Tree-Web-Token': '' });
  const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

  // ---- what a paired device may read: what its bell needs, nothing else ----

  it('a device reads only what its bell needs: its view, health, events, sessions, what waits, an ask and its passkey; any other GET is 403, and the page still reads it all', async () => {
    const { id, done } = await asking();
    const w = newWindow(phoneRoot, 'ph', 'reads');
    const made = await splitWindow(phoneRoot, 'ph', w.n, 'flow', 'tree', JSON.stringify(tree()));
    const image = putAsset(phoneRoot, 'ph', PNG);
    const allowed = [
      '/',
      '/phone.js',
      '/health',
      '/api/sessions',
      '/api/s/ph/pending',
      `/api/s/ph/asks/${id}`,
      '/api/s/ph/passkey',
    ];
    const refused = [
      '/page.js',
      '/api/s/ph/windows',
      `/api/s/ph/w/${made.pane}`,
      `/api/s/ph/pending/preview?pane=${made.pane}&q=q1`,
      '/api/s/ph/chat?from=0',
      '/api/s/ph/runs',
      '/api/s/ph/changes',
      '/api/s/ph/commits?q=abc1234',
      `/api/s/ph/asset/${image}`,
      '/api/phone',
    ];
    const statuses = async (call: typeof local, paths: string[]) =>
      Promise.all(paths.map(async (path) => [path, (await call(path)).status]));
    expect(await statuses(phone, allowed)).toEqual(allowed.map((p) => [p, 200]));
    const stream = await phone('/events');
    expect(stream.status).toBe(200);
    await stream.body?.cancel();
    expect(await statuses(phone, refused)).toEqual(refused.map((p) => [p, 403]));
    for (const path of refused)
      expect(await errorOf(await phone(path))).toContain('answers the bell and reads only');
    // The local page reads every one of them.
    expect(await statuses(local, [...allowed, ...refused])).toEqual(
      [...allowed, ...refused].map((p) => [p, 200]),
    );

    // What a device gets of a whole record is what its view reads: no repo, step, chat or root path.
    const full = (await (await local('/api/sessions')).json()) as Record<string, unknown>[];
    expect(full[0]).toHaveProperty('repos');
    const listed = await (await phone('/api/sessions')).text();
    expect(JSON.parse(listed)).toEqual([{ id: 'ph', pending: full[0]?.pending }]);
    expect(full[0]?.pending).toBeGreaterThan(0);
    expect(listed).not.toContain(repo);
    expect(await (await phone('/health')).json()).toEqual({ ok: true });
    expect(await (await local('/health')).json()).toHaveProperty('root');

    expect((await phone(`/api/s/ph/asks/${id}/answer`, { answer: 'decline' })).status).toBe(200);
    expect(await done).toMatchObject({ answer: 'decline' });
  });

  it('a device reads an image only while an open approval’s pinned copy shows it (❓7): its ask carries the copy’s HTML; an image the copy only links or names is 403, and so is the shown one once that ask is answered, cancelled or expired, or its copy changed; the page reads every image', async () => {
    const shown = putAsset(phoneRoot, 'ph', PNG);
    const other = putAsset(phoneRoot, 'ph', Buffer.concat([PNG, Buffer.from([0])]));
    const w = newWindow(phoneRoot, 'ph', 'post');
    const draft = [
      '## Screenshots',
      '',
      `![after · Admin Crew](/api/s/ph/asset/${shown})`,
      '',
      `Only linked: [before](/api/s/ph/asset/${other}); only named: \`/api/s/ph/asset/${other}\`.`,
    ].join('\n');
    await splitWindow(phoneRoot, 'ph', w.n, 'mr-backend', 'md', draft);
    const ref = `${String(w.n)}.mr-backend`;
    const image = (name: string, call = phone) => call(`/api/s/ph/asset/${name}`);
    const refusedWith = async (res: Response) => {
      expect(res.status).toBe(403);
      expect(await errorOf(res)).toBe(
        'a paired device may read a session image only while an open approval’s pinned copy shows it: it answers the bell and reads only what the bell shows',
      );
    };
    await refusedWith(await image(shown));

    const open = await asking([ref]);
    const view = (await (await phone(`/api/s/ph/asks/${open.id}`)).json()) as {
      pins: { pane: string; matches: boolean; html: string }[];
    };
    expect(view.pins).toMatchObject([{ pane: ref, matches: true }]);
    expect(view.pins[0]?.html).toContain(
      `<img src="/api/s/ph/asset/${shown}" alt="after · Admin Crew"`,
    );
    const res = await image(shown);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    await refusedWith(await image(other));
    // The page reads every image, whatever the asks, cached for good.
    for (const name of [shown, other]) {
      const mine = await image(name, local);
      expect(mine.status).toBe(200);
      expect(mine.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    }

    // Answered (declined here): the image is refused from the next request on.
    expect((await phone(`/api/s/ph/asks/${open.id}/answer`, { answer: 'decline' })).status).toBe(
      200,
    );
    expect(await open.done).toMatchObject({ answer: 'decline' });
    await refusedWith(await image(shown));

    // Cancelled in the terminal: the same.
    const cancelled = await asking([ref]);
    expect((await image(shown)).status).toBe(200);
    cancelAsk(phoneRoot, 'ph', cancelled.id);
    expect(await cancelled.done).toMatchObject({ answer: 'cancelled' });
    await refusedWith(await image(shown));

    // Still pending but past its expiry, or its copy changed (still showing the image): refused.
    const late = await asking([ref]);
    expect((await image(shown)).status).toBe(200);
    const record = join(phoneRoot, 'ph', 'asks', `${late.id}.json`);
    const rec = JSON.parse(readFileSync(record, 'utf8')) as {
      expires: string;
      pins: { file: string }[];
    };
    const past = new Date(Date.now() - 1000).toISOString();
    writeFileSync(record, JSON.stringify({ ...rec, expires: past }));
    await refusedWith(await image(shown));
    writeFileSync(record, JSON.stringify(rec));
    expect((await image(shown)).status).toBe(200);
    const copy = join(phoneRoot, 'ph', rec.pins[0]?.file ?? '');
    chmodSync(copy, 0o644);
    writeFileSync(copy, `${draft}\n\nOne more line.`);
    await refusedWith(await image(shown));
    cancelAsk(phoneRoot, 'ph', late.id);
    expect(await late.done).toMatchObject({ answer: 'cancelled' });
  });

  it('a device’s event stream carries the fs events that can change the bell (an ask’s), never an md pane’s', async () => {
    const lanUrl = `https://${HOST}:${String(lanPort)}/`;
    const onPhone = await listen(lanUrl, { headers: { Cookie: cookie }, tls: { ca } });
    const onPage = await listen(srv.url);
    try {
      const w = newWindow(phoneRoot, 'ph', 'notes');
      const md = await splitWindow(phoneRoot, 'ph', w.n, 'draft', 'md', '# draft\n');
      writeFileSync(join(phoneRoot, 'ph', md.pane), '# draft, edited once\n');
      const mdPath = `ph/${md.pane}`;
      await onPage.waitFor((e) => e.event === 'fs' && e.data.path === mdPath);
      const { id, done } = await asking();
      const askPath = `ph/asks/${id}.json`;
      await onPhone.waitFor((e) => e.event === 'fs' && e.data.path === askPath);
      await onPage.waitFor((e) => e.event === 'fs' && e.data.path === askPath);
      const heard = onPhone.events.filter((e) => e.event === 'fs').map((e) => String(e.data.path));
      expect(heard).not.toContain(mdPath);
      expect(heard.filter((p) => !BELL_PATH.test(p))).toEqual([]);
      expect(onPhone.events.filter((e) => e.event === 'changes')).toEqual([]);
      expect((await phone(`/api/s/ph/asks/${id}/answer`, { answer: 'decline' })).status).toBe(200);
      await done;
    } finally {
      await onPhone.close();
      await onPage.close();
    }
  });

  // ---- Pair a phone on the host page: the page's alone ----

  /** Pair a phone on the page: its passkey signs the server's challenge for it. */
  const pairOnPage = async () => {
    const { sign } = (await (await local('/api/phone/pair/challenge', {})).json()) as {
      sign: { challenge: string };
    };
    const assertion = await pageKey.sign(sign.challenge, localOrigin());
    return local('/api/phone/pair', { challenge: sign.challenge, assertion });
  };

  it('Pair a phone: listing, pairing, cancelling a code and revoking are the page’s alone; a script gets 401, a device 403, and nothing changes', async () => {
    for (const [path, body] of [
      ['/api/phone', undefined],
      ['/api/phone/pair', {}],
      ['/api/phone/pair/cancel', {}],
      [`/api/phone/devices/${deviceId}/revoke`, {}],
    ] as const) {
      const byScript = await script(path, body);
      expect(byScript.status).toBe(401);
      expect(await errorOf(byScript)).toContain('/app/tree-web up in the terminal');
      const byPhone = await phone(path, body);
      expect(byPhone.status).toBe(403);
      expect(await errorOf(byPhone)).toContain('answers the bell');
    }
    expect(existsSync(join(phoneRoot, 'pairing.json'))).toBe(false);
    expect(loadDevices(phoneRoot).map((d) => d.id)).toEqual([deviceId]);
  });

  it('Pair a phone: POST pair makes a code as tw pair does, with the listeners’ ports and both QR codes; the code is in that answer only, never in a GET', async () => {
    const res = await pairOnPage();
    expect(res.status).toBe(200);
    const made = (await res.json()) as {
      code: string;
      pair_url: string;
      setup_url: string;
      setup_port: number;
      expires: string;
      fingerprint: string;
      qr: { setup: string; pair: string };
    };
    const st = await srv.phone();
    expect(made.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made).toMatchObject({
      host: HOST,
      lan_port: lanPort,
      setup_port: st.setup as number,
      pair_url: `https://${HOST}:${String(lanPort)}/pair#${made.code}`,
      fingerprint: new X509Certificate(ca).fingerprint256,
    });
    expect(made.setup_url).toMatch(new RegExp(`^http://[^/]+:${String(made.setup_port)}/$`));
    expect(made.qr).toEqual({ setup: qrSvg(made.setup_url), pair: qrSvg(made.pair_url) });
    expect(JSON.parse(readFileSync(join(phoneRoot, 'pairing.json'), 'utf8'))).toMatchObject({
      code_sha256: hex(made.code),
      expires: made.expires,
    });

    const listed = await (await local('/api/phone')).text();
    expect(JSON.parse(listed)).toEqual({
      host: HOST,
      lan: lanPort,
      setup: made.setup_port,
      pairing: { expires: made.expires },
      devices: [
        {
          id: deviceId,
          name: 'iPhone',
          created: expect.any(String) as unknown as string,
          last_seen: expect.any(String) as unknown as string,
        },
      ],
    });
    for (const path of ['/api/sessions', '/api/s/ph/pending', '/api/s/ph/chat?from=0', '/'])
      expect(await (await local(path)).text()).not.toContain(made.code);
    expect(listed).not.toContain(made.code);
    expect(listed).not.toContain('token_sha256');
  });

  it('Pair a phone closed unused, with a phone paired: cancel drops the page’s code and stops the setup listener at once, the LAN one stays; a newer code (tw pair) stays; a script’s cancel is 401, a device’s 403, and both keep the code', async () => {
    const made = (await (await pairOnPage()).json()) as { code: string };
    const { setup } = await srv.phone();
    expect(setup).toBeNumber();
    expect((await script('/api/phone/pair/cancel', { code: made.code })).status).toBe(401);
    expect((await phone('/api/phone/pair/cancel', { code: made.code })).status).toBe(403);
    expect(JSON.parse(readFileSync(join(phoneRoot, 'pairing.json'), 'utf8'))).toMatchObject({
      code_sha256: hex(made.code),
    });

    // tw pair after the dialog opened: closing the dialog leaves the newer code live.
    const newer = await pairing();
    const stale = await local('/api/phone/pair/cancel', { code: made.code });
    expect(await stale.json()).toEqual({ dropped: false, lan: lanPort, setup });
    const res = await local('/api/phone/pair/cancel', { code: newer.code });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ dropped: true, lan: lanPort, setup: null });
    expect(text).not.toContain(newer.code);
    expect(existsSync(join(phoneRoot, 'pairing.json'))).toBe(false);
    await expect(fetch(`http://127.0.0.1:${String(setup)}/`)).rejects.toThrow();
    expect((await phone('/api/sessions')).status).toBe(200);
  });

  it('Pair a phone: its code pairs a phone; Revoke on the page closes it out (401 from its next request, its stream ends) and keeps the others', async () => {
    const made = (await (await pairOnPage()).json()) as { code: string };
    const paired = await lan('/pair', {
      body: { code: made.code },
      headers: { 'User-Agent': ANDROID },
    });
    expect(paired.status).toBe(200);
    const { device } = (await paired.json()) as { device: string };
    const asIt = `tw_device=${COOKIE.exec(paired.headers.get('set-cookie') ?? '')?.[1] ?? ''}`;
    expect((await phone('/api/sessions', undefined, asIt)).status).toBe(200);
    const listed = (await (await local('/api/phone')).json()) as {
      pairing: unknown;
      devices: { id: string }[];
    };
    expect(listed.pairing).toBeNull();
    expect(listed.devices.map((d) => d.id)).toEqual([deviceId, device]);

    const stream = await lan('/events', { headers: { Cookie: asIt } });
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('retry:');
    expect((await local('/api/phone/devices/not-an-id/revoke', {})).status).toBe(400);
    expect((await local('/api/phone/devices/d-00000000/revoke', {})).status).toBe(404);
    const revoked = await local(`/api/phone/devices/${device}/revoke`, {});
    expect(await revoked.json()).toEqual({ revoked: device, name: 'Android', devices: 1 });
    expect((await phone('/api/sessions', undefined, asIt)).status).toBe(401);
    expect(await streamEnds(reader)).toBe(true);
    expect(loadDevices(phoneRoot).map((d) => d.id)).toEqual([deviceId]);
    expect((await phone('/api/sessions')).status).toBe(200);
  });

  it('revoke: the next request is 401 and the device stream ends; with no device and no live code the LAN port closes', async () => {
    const stream = await lan('/events', { headers: { Cookie: cookie } });
    expect(stream.status).toBe(200);
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('retry:');

    // A live code keeps the LAN listener up, so the revoke alone turns the device away. Without
    // it the revoke of the last device may close the listener first, and the request is refused
    // (ECONNRESET) instead of answered 401.
    await pairing();
    expect(revokeDevice(phoneRoot, deviceId)?.name).toBe('iPhone');
    expect(revokeDevice(phoneRoot, deviceId)).toBeNull();
    expect(loadPasskey(phoneRoot, deviceId)).toBeNull();
    expect(loadPasskey(phoneRoot)).not.toBeNull(); // the local page's stays
    expect((await lan('/api/sessions', { headers: { Cookie: cookie } })).status).toBe(401);
    // Events sent before the revoke may still be buffered: read past them to the end.
    expect(await streamEnds(reader)).toBe(true);

    // With no device and no live code, nothing listens on the LAN.
    rmSync(join(phoneRoot, 'pairing.json'));
    expect(await srv.phone()).toEqual({ host: HOST, lan: null, setup: null });
    await expect(lan('/api/sessions', { headers: { Cookie: cookie } })).rejects.toThrow();
  });

  it('Pair a phone closed unused, with no phone paired: the page’s code starts both listeners and its cancel closes both at once; a cancel with no live code is 200', async () => {
    expect(await srv.phone()).toEqual({ host: HOST, lan: null, setup: null });
    const made = (await (await pairOnPage()).json()) as {
      code: string;
      lan_port: number;
      setup_port: number;
    };
    expect(await srv.phone()).toEqual({ host: HOST, lan: made.lan_port, setup: made.setup_port });
    // The answer is the listeners just after the cancel synced them, not at the next poll.
    const res = await local('/api/phone/pair/cancel', { code: made.code });
    expect(await res.json()).toEqual({ dropped: true, lan: null, setup: null });
    await expect(fetch(`http://127.0.0.1:${String(made.setup_port)}/`)).rejects.toThrow();
    await expect(lan('/health', {}, made.lan_port)).rejects.toThrow();
    expect(await srv.phone()).toEqual({ host: HOST, lan: null, setup: null });

    for (const body of [{ code: made.code }, {}]) {
      const again = await local('/api/phone/pair/cancel', body);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ dropped: false, lan: null, setup: null });
    }
    expect((await local('/api/phone/pair/cancel', { code: 1 })).status).toBe(400);
    // Without a code it drops whichever code is live.
    await pairing();
    expect(await (await local('/api/phone/pair/cancel', {})).json()).toEqual({
      dropped: true,
      lan: null,
      setup: null,
    });
  });

  it('starts the LAN listener again for a paired device after a restart, with no code live', async () => {
    const res = await pairing();
    const port = (await srv.phone()).lan as number;
    const ok = await lan('/pair', { body: { code: res.code } }, port);
    expect(((await ok.json()) as { name: string }).name).toBe('device');
    srv.stop();
    srv = startServer({ root: phoneRoot, port: 0, host: HOST, lanPort: 0, setupPort: 0 });
    const st = await srv.phone();
    expect(st.lan).toBeNumber();
    expect(st.setup).toBeNull();
    const set = COOKIE.exec(ok.headers.get('set-cookie') ?? '')?.[1] ?? '';
    const again = await lan(
      '/health',
      { headers: { Cookie: `tw_device=${set}` } },
      st.lan as number,
    );
    expect(again.status).toBe(200);
  });
});

describe('the store from the page and the CLI: its setting with the passkey, close and save', () => {
  const sroot = temp('tw-store-');
  const bare = temp('tw-store-bare-');
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  const url = `file://${bare}`;
  const hook = join(bare, 'hooks', 'pre-receive');
  // The session's code: one commit on no remote branch (never pushed).
  const code = makeRepo({ 'src/a.ts': 'export const MARKER = 1;\n' });
  write(code, { 'src/b.ts': 'export const b = 1;\n' });
  git(code, 'add', '.');
  git(code, 'commit', '-qm', 'second, not pushed');
  const branch = git(code, 'symbolic-ref', '--short', 'HEAD');
  let srv: TreeWebServer;
  let token = '';
  let origin = '';
  let key: Awaited<ReturnType<typeof softKey>>;
  beforeAll(async () => {
    await newSession(sroot, 'sv', spec(code), GLAB);
    await newSession(sroot, 'sx', spec(code), GLAB);
    srv = startServer({ root: sroot, port: 0 });
    token = readFileSync(join(sroot, '.token'), 'utf8');
    origin = `http://localhost:${String(srv.port)}`;
    key = await softKey();
  });
  afterAll(() => {
    srv.stop();
  });
  /** A request as the page sends it (`asPage`: with its token), or as a script. */
  const call = (method: string, path: string, body?: unknown, asPage = true) =>
    fetch(new URL(path, srv.url), {
      method,
      headers: {
        Origin: srv.url.slice(0, -1),
        'Content-Type': 'application/json',
        ...(asPage ? {} : { 'X-Tree-Web-Token': '' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const storeChallenge = async (u: string) =>
    (
      (await (await call('POST', '/api/store/challenge', { url: u })).json()) as {
        challenge: string;
      }
    ).challenge;
  const runOf = (s: string, id: string) =>
    JSON.parse(readFileSync(join(sroot, s, 'runs', `${id}.json`), 'utf8')) as Run;
  const chatOf = (s: string) =>
    readFileSync(join(sroot, s, 'chat.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  // The CLI runs as personal on the server's root, so a save's brief.md names who saved it:
  // work, the server's, for the page's Save and close, and personal for `tw save`.
  const cli = (...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, '--no-env-file', TW, ...args], {
      env: { ...process.env, TREE_WEB_ROOT: sroot, TREE_WEB_PROFILE: 'personal' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  it('refuses the session names store and tls: both are <root> folders', () => {
    expect(() => loadSession(sroot, 'store')).toThrow(/holds the store's clone/);
    expect(() => loadSession(sroot, 'tls')).toThrow(/phone mode's certificates/);
  });

  it("GET /api/s/<s>/store: no store yet, and each repo's branch, commits not pushed and dirty entries (the page only: 401 without its token)", async () => {
    const res = await call('GET', '/api/s/sv/store');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      store: null,
      repos: [{ name: 'app', branch, ahead: 1, dirty: 0 }],
    });
    expect((await call('GET', '/api/s/sv/store', undefined, false)).status).toBe(401);
    expect((await call('GET', '/api/store', undefined, false)).status).toBe(401);
    expect(await (await call('GET', '/api/store')).json()).toEqual({ url: null });
  });

  it('POST close {save: true} with no store is 409 and the session stays open', async () => {
    const res = await call('POST', '/api/s/sv/close', { save: true });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/^no store set/);
    expect((await call('POST', '/api/s/sv/close', { save: 'yes' })).status).toBe(400);
    expect(loadSession(sroot, 'sv').closed).toBeUndefined();
  });

  it('POST /api/store is refused without a valid signature: no page token 401, no passkey 409, a bad URL, a challenge for another URL, a foreign key or a used challenge 400; nothing is written', async () => {
    expect((await call('POST', '/api/store/challenge', { url }, false)).status).toBe(401);
    expect((await call('POST', '/api/store', { url }, false)).status).toBe(401);
    expect((await call('POST', '/api/store/challenge', { url })).status).toBe(409);
    // The page's passkey, set up as the page does once.
    const options = (await (await call('POST', '/api/s/sv/passkey/challenge', {})).json()) as {
      challenge: string;
    };
    const reg = await call('POST', '/api/s/sv/passkey/register', {
      challenge: options.challenge,
      ...key.register(options.challenge, origin),
    });
    expect(reg.status).toBe(200);
    expect((await call('POST', '/api/store/challenge', { url: 'ext::sh -c x' })).status).toBe(400);
    const other = await storeChallenge('/tmp/another-store.git');
    const forOther = { url, challenge: other, assertion: await key.sign(other, origin) };
    expect((await call('POST', '/api/store', forOther)).status).toBe(400);
    const c = await storeChallenge(url);
    const evil = await softKey();
    const foreign = { url, challenge: c, assertion: await evil.sign(c, origin) };
    expect((await call('POST', '/api/store', foreign)).status).toBe(400);
    // The challenge counted once, even refused.
    const used = { url, challenge: c, assertion: await key.sign(c, origin) };
    expect((await call('POST', '/api/store', used)).status).toBe(400);
    expect(existsSync(join(sroot, 'store.json'))).toBe(false);
    expect(existsSync(join(sroot, 'store'))).toBe(false);
  });

  it('POST /api/store with the passkey sets the store, by the page; GET /api/store shows it', async () => {
    const c = await storeChallenge(url);
    const res = await call('POST', '/api/store', {
      url,
      challenge: c,
      assertion: await key.sign(c, origin),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, store: { url, by: 'page', cloned: true } });
    expect(await (await call('GET', '/api/store')).json()).toMatchObject({
      url,
      by: 'page',
      last: null,
      ahead: 0,
    });
  });

  it('POST close {save: true}: saved first (a save card that needs no summary), then closed; the close line carries the save', async () => {
    const res = await call('POST', '/api/s/sv/close', { save: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: true; kind: string; save: { run: string } };
    expect(body).toMatchObject({ ok: true, save: { url, branch: 'main', tries: 1 } });
    expect(loadSession(sroot, 'sv').closed).toBeDefined();
    const run = runOf('sv', body.save.run);
    expect(run).toMatchObject({ chain: 'save', ok: true, state: 'done' });
    expect(needsSummary(run)).toBe(false);
    const lines = chatOf('sv');
    expect(lines.slice(-2).map((l) => l.kind)).toEqual(['run', 'close']);
    // The line tw watch hands on says the save landed: its run and its level (▲ is `warning`).
    expect(lines.at(-1)).toMatchObject({
      from: 'user',
      source: 'page',
      kind: 'close',
      save: { run: body.save.run, level: 'success' },
    });
    const fresh = join(temp('tw-store-fresh-'), 'c');
    git(dirname(fresh), 'clone', '-q', bare, 'c');
    const [stamp = ''] = readdirSync(join(fresh, 'sessions', 'sv'));
    const saved = JSON.parse(
      readFileSync(join(fresh, 'sessions', 'sv', stamp, 'save.json'), 'utf8'),
    ) as { profile: string; left_out: { path: string; why: string }[] };
    expect(readFileSync(join(fresh, 'sessions', 'sv', stamp, 'brief.md'), 'utf8')).toContain(
      'sv · Guard Crew on /x · profile work\n',
    );
    // The page's server runs in work: its save records it.
    expect(saved.profile).toBe('work');
    // The save's own record was still running: left out of itself.
    expect(saved.left_out).toContainEqual({
      path: `runs/${body.save.run}.json`,
      why: "this save's own run record, still running",
    });
  });

  it('a save that cannot push: POST close {save: true} is 502 with the reason and the run, after a save line tw watch hands on; the session stays open; tw save pushes it later', async () => {
    write(bare, { 'hooks/pre-receive': '#!/bin/sh\necho "no pushes today" >&2\nexit 1\n' });
    chmodSync(hook, 0o755);
    const res = await call('POST', '/api/s/sx/close', { save: true });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; run: string };
    expect(body.error).toMatch(
      /^not saved, so the session stays open: push: push failed: remote: no pushes today/,
    );
    expect(loadSession(sroot, 'sx').closed).toBeUndefined();
    expect(needsSummary(runOf('sx', body.run))).toBe(true);
    // The page's line for it, after the save's card: the agent summarizes that run with --re it.
    const lines = chatOf('sx');
    expect(lines.slice(-2).map((l) => l.kind)).toEqual(['run', 'save']);
    const line = lines.at(-1) ?? {};
    const id = String(line.id);
    expect(id).toMatch(/^m-\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(line).toMatchObject({
      from: 'user',
      source: 'page',
      kind: 'save',
      run: body.run,
      closed: false,
    });
    expect(brief(sroot, 'sx')).toContain(
      `next: answer page message ${id}: tw summarize sx ${body.run} --re ${id} (the save that failed)`,
    );
    expect(brief(sroot, 'sx')).toContain(
      `Save and close, not saved (run ${body.run}): the session stays open`,
    );
    await summarize(sroot, 'sx', body.run, 'The store refused the push.', id);
    expect(brief(sroot, 'sx')).not.toContain(`page message ${id}`);
    rmSync(hook);
    // The save that failed made its folder in this second: the next one makes its own.
    await Bun.sleep(1000 - (Date.now() % 1000));
    const own = startServer({ root: sroot, port: 0, profile: 'personal' });
    const app = { root: sroot, port: own.port };
    expect(await askApp(app, '/api/store')).toMatchObject({ url, by: 'page', ahead: 1 });
    const left = join(loadSession(sroot, 'sx').repos[0]?.path ?? '', 'left-here.txt');
    writeFileSync(left, 'x');
    const saved = (await noGitLab(() =>
      askApp(app, '/api/s/sx/act', { do: 'save', job: newSecret() }),
    )) as { run: Run; says: string[] };
    rmSync(left);
    expect(saved.says.join('\n')).toMatch(
      /tell the user what stays on this machine: .*1 file not committed/,
    );
    expect(saved.run).toMatchObject({ chain: 'save', ok: true, needs_summary: false });
    expect(await askApp(app, '/api/store')).toMatchObject({ ahead: 0 });
    own.stop();
    const fresh = join(temp('tw-store-fresh-'), 'c');
    git(dirname(fresh), 'clone', '-q', bare, 'c');
    const last =
      readdirSync(join(fresh, 'sessions', 'sx'))
        .sort()
        .at(-1) ?? '';
    expect(readFileSync(join(fresh, 'sessions', 'sx', last, 'brief.md'), 'utf8')).toContain(
      'sx · Guard Crew on /x · profile personal\n',
    );
    expect(
      JSON.parse(readFileSync(join(fresh, 'sessions', 'sx', last, 'save.json'), 'utf8')),
    ).toMatchObject({ s: 'sx', profile: 'personal' });
    // This computer has a passkey: no address is taken from the terminal, and nothing changes.
    const before = readFileSync(join(sroot, 'store.json'), 'utf8');
    for (const to of [url, 'ext::sh -c x']) {
      const refused = cli('store', 'set', to);
      expect(refused).toMatchObject({ code: 1, out: '' });
      expect(refused.err).toMatch(/^this computer's passkey has to sign .* \^B \?, Store\n$/);
    }
    expect(readFileSync(join(sroot, 'store.json'), 'utf8')).toBe(before);
    expect(cli('store', 'set')).toMatchObject({ code: 2, err: 'store | store set <url>\n' });
    expect(cli('store', '--push').code).toBe(2);
  });

  it("GET chat: a held line whose guard record isn't here (a resumed session's: a save leaves guard records out) has record: false, so the page asks for none", async () => {
    const kept = '20261217-090000-aaaa';
    const gone = '20261217-090001-bbbb';
    const record = { id: kept, chain: 'guard', steps: [], output: [], ok: false };
    write(join(sroot, 'sx'), { [`runs/${kept}.json`]: JSON.stringify(record) });
    const held = (run: string) =>
      `${JSON.stringify({ ts: '2026-12-17T09:00:00.000Z', from: 'user', source: 'page', kind: 'held', run, id: `m-${run}` })}\n`;
    writeFileSync(join(sroot, 'sx', 'chat.jsonl'), held(kept) + held(gone), { flag: 'a' });
    const { entries } = (await (await call('GET', '/api/s/sx/chat')).json()) as {
      entries: Record<string, unknown>[];
    };
    const of = (run: string) => entries.find((e) => e.kind === 'held' && e.run === run);
    expect(of(kept)).toBeDefined();
    expect(of(kept)).not.toHaveProperty('record');
    expect(of(gone)).toMatchObject({ record: false });
  });
});

chatsFit([
  'chain:passkey',
  'chain:run',
  'claude:ask',
  'claude:summary',
  'claude:window',
  'user:answer',
  'user:close',
  'user:held',
  'user:save',
]);
