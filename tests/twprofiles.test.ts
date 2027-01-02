/** tw.ts: the profiles work and personal. What they share is in tw.suite.ts. */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { homedir, hostname } from 'node:os';
import { softKey } from './softkey';
import { profileOf } from '../shared/verbs';
import { asTw, tree, write } from './testkit';
import { makeAuthority } from '../app/tls';
import { ensureTls, pair, signedText, type TreeWebServer } from '../app/tw';
import { ask, newSession } from './door.suite';
import { type SignedAsk, twKit } from './tw.suite';

const { startServer, fetch, temp, GLAB, root, spec, twSync, startAsk, chatsFit } = twKit();

describe('profiles: work and personal, each with its own root, ports, passkey and page', () => {
  /** What picks a profile, a root or a port: left out of the environment, so each test sets its own. */
  const PICKS = new Set([
    'TREE_WEB_PROFILE',
    'CLAUDE_CONFIG_DIR',
    'TREE_WEB_ROOT',
    'TREE_WEB_PORT',
    'TREE_WEB_LAN_PORT',
    'TREE_WEB_SETUP_PORT',
  ]);
  const bare = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !PICKS.has(k)));
  /** The authority's certificate, PEM, out of <root>/tls/authority.pem (certificate and key). */
  const authorityOf = (root: string) =>
    /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----\n/.exec(
      readFileSync(join(root, 'tls', 'authority.pem'), 'utf8'),
    )?.[0] ?? '';

  it('picks TREE_WEB_PROFILE, else the folder name of CLAUDE_CONFIG_DIR, else work; any other TREE_WEB_PROFILE is a usage error', () => {
    const pick = (env: Record<string, string>) => profileOf(env).profile;
    expect(pick({})).toBe('work');
    expect(pick({ CLAUDE_CONFIG_DIR: '/Users/x/.claude-personal' })).toBe('personal');
    expect(pick({ CLAUDE_CONFIG_DIR: '/Users/x/.claude-personal/' })).toBe('personal');
    expect(pick({ CLAUDE_CONFIG_DIR: '/Users/x/.claude-work' })).toBe('work');
    for (const other of ['/Users/x/.claude', '/Users/x/constructor', '/x/.claude-personal-2', ''])
      expect(pick({ CLAUDE_CONFIG_DIR: other })).toBe('work');
    expect(pick({ TREE_WEB_PROFILE: 'personal', CLAUDE_CONFIG_DIR: '/x/.claude-work' })).toBe(
      'personal',
    );
    expect(pick({ TREE_WEB_PROFILE: 'work', CLAUDE_CONFIG_DIR: '/x/.claude-personal' })).toBe(
      'work',
    );
    for (const bad of ['Personal', 'home', ''])
      expect(() => profileOf({ TREE_WEB_PROFILE: bad })).toThrow(
        `TREE_WEB_PROFILE is work or personal, not ${JSON.stringify(bad)}`,
      );
  });

  it("each profile's root is <base>/<profile>; TREE_WEB_ROOT replaces it whole, whatever the profile", () => {
    const base = join(homedir(), '.cache', 'tree-web');
    expect(profileOf({}).root).toBe(join(base, 'work'));
    expect(profileOf({ CLAUDE_CONFIG_DIR: '/x/.claude-personal' }).root).toBe(
      join(base, 'personal'),
    );
    expect(profileOf({ TREE_WEB_PROFILE: 'personal', TREE_WEB_ROOT: '/tmp/tw-r' })).toMatchObject({
      profile: 'personal',
      root: '/tmp/tw-r',
    });
  });

  it('default ports: work 4317 · 4318 · 4319, personal 4327 · 4328 · 4329; TREE_WEB_PORT, TREE_WEB_LAN_PORT and TREE_WEB_SETUP_PORT still override', () => {
    const ports = (env: Record<string, string>) => {
      const p = profileOf(env);
      const { lanPort, setupPort } = p.phonePorts();
      return [p.port, lanPort, setupPort];
    };
    expect(ports({})).toEqual([4317, 4318, 4319]);
    expect(ports({ TREE_WEB_PROFILE: 'work' })).toEqual([4317, 4318, 4319]);
    expect(ports({ CLAUDE_CONFIG_DIR: '/x/.claude-personal' })).toEqual([4327, 4328, 4329]);
    expect(
      ports({
        TREE_WEB_PROFILE: 'personal',
        TREE_WEB_PORT: '0',
        TREE_WEB_LAN_PORT: '5328',
        TREE_WEB_SETUP_PORT: '5329',
      }),
    ).toEqual([0, 5328, 5329]);
    expect(() => profileOf({ TREE_WEB_LAN_PORT: 'x' }).phonePorts()).toThrow(
      'TREE_WEB_LAN_PORT is a port',
    );
  });

  it('a new authority is named tree-web <profile> on <host>; one that could sign for any site, from an older version, is replaced', async () => {
    const dir = temp('tw-tls-profile-');
    const made = await ensureTls(dir, 'my-mac.local', 'personal');
    expect(new X509Certificate(made.ca).subject).toBe('CN=tree-web personal on my-mac.local');
    expect((await ensureTls(dir, 'my-mac.local', 'work')).fingerprint).toBe(made.fingerprint);
    expect(new X509Certificate((await ensureTls(temp('tw-tls-work-'), 'h.local')).ca).subject).toBe(
      'CN=tree-web work on h.local',
    );
    // One limited to its host is kept, whatever its name; an older version's is not, nor its key.
    const old = temp('tw-tls-old-');
    const before = await makeAuthority('tree-web on my-mac.local', 'my-mac.local');
    write(old, { 'tls/authority.pem': `${before.cert}${before.key}` });
    expect((await ensureTls(old, 'my-mac.local', 'personal')).ca).toBe(before.cert);
    const wide = await makeAuthority('tree-web on my-mac.local', 'elsewhere.local');
    write(old, { 'tls/authority.pem': `${wide.cert}${wide.key}` });
    const next = await ensureTls(old, 'my-mac.local', 'personal');
    expect(new X509Certificate(next.ca).subject).toBe('CN=tree-web personal on my-mac.local');
    expect(readFileSync(join(old, 'tls/authority.pem'), 'utf8')).not.toContain(wide.key);
  });

  describe('the CLI, without TREE_WEB_ROOT (HOME is a temporary folder)', () => {
    const home = temp('tw-home-');
    const base = join(home, '.cache', 'tree-web');
    const run = (args: string[], env: Record<string, string> = {}) =>
      twSync(args, { ...bare(), HOME: home, TREE_WEB_GLAB: GLAB, ...env });

    it('a TREE_WEB_PROFILE other than work or personal exits 2, whatever the verb', () => {
      for (const args of [['brief', 'pv'], ['up'], ['devices']]) {
        const res = run(args, { TREE_WEB_PROFILE: 'home', TREE_WEB_PORT: '0' });
        expect(res).toEqual({
          code: 2,
          out: '',
          err: 'TREE_WEB_PROFILE is work or personal, not "home"\n',
        });
      }
      expect(existsSync(base)).toBe(false);
    });

    it("tw pair in personal: phone mode's ports 4328 and 4329, and its own authority", () => {
      const res = run(['pair'], {
        TREE_WEB_PROFILE: 'personal',
        TREE_WEB_HOST: 'localhost',
        TREE_WEB_PORT: '0',
      });
      expect(res.code).toBe(0);
      expect(JSON.parse(res.out)).toMatchObject({
        lan_port: 4328,
        setup_port: 4329,
        server: 'down',
      });
      expect(res.err).toContain('https://localhost:4328/pair#');
      expect(new X509Certificate(authorityOf(join(base, 'personal'))).subject).toBe(
        'CN=tree-web personal on localhost',
      );
      expect(existsSync(join(base, 'work', 'tls'))).toBe(false);
    });
  });

  describe('sessions an older version left in the base itself, from before profiles (HOME is a temporary folder)', () => {
    it("tw up in work's own root starts nothing and says which sessions wait for the older version; personal and another root go on", () => {
      const home = temp('tw-flat-');
      const base = join(home, '.cache', 'tree-web');
      const work = join(base, 'work');
      for (const s of ['b', 'a']) write(join(base, s), { 'session.json': '{}', 'chat.jsonl': '' });
      write(base, { '.token': 'a'.repeat(64), 'tls/authority.pem': 'pem' });
      const before = readdirSync(base).sort();
      // Something else on the port, so a tw up that goes on ends there and starts no server.
      const other = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: { data: () => undefined },
      });
      const port = String(other.port);
      const up = (env: Record<string, string> = {}) =>
        twSync(['up'], { ...bare(), HOME: home, TREE_WEB_GLAB: GLAB, TREE_WEB_PORT: port, ...env });
      try {
        const refused = up();
        expect({ ...refused, err: asTw(refused.err) }).toEqual({
          code: 1,
          out: '',
          err: `tree-web profile work (root ${work})\nnothing was started: ${base} holds sessions of an older version of tree-web, from before profiles (a, b): convert them with that version first (its tw migrate), then run tw up again\n`,
        });
        expect(readdirSync(base).sort()).toEqual(before);
        const own = join(home, 'own');
        for (const [env, profile, root] of [
          [{ TREE_WEB_PROFILE: 'personal' }, 'personal', join(base, 'personal')],
          [{ TREE_WEB_ROOT: own }, 'work', own],
        ] as const)
          expect(up(env)).toEqual({
            code: 1,
            out: '',
            err: `tree-web profile ${profile} (root ${root})\nport ${port} is held by something else; set TREE_WEB_PORT\n`,
          });
        // Converted (here: gone), work gets as far as the port too.
        for (const s of ['a', 'b']) rmSync(join(base, s), { recursive: true });
        expect(up().err).toContain('is held by something else');
      } finally {
        other.stop(true);
      }
    });

    it('tw migrate and tw store migrate are no verbs: a usage error (exit 2)', () => {
      const env = { ...bare(), HOME: temp('tw-no-migrate-'), TREE_WEB_GLAB: GLAB };
      expect(twSync(['migrate'], env)).toMatchObject({ code: 2, out: '' });
      expect(twSync(['store', 'migrate'], env)).toEqual({
        code: 2,
        out: '',
        err: 'store | store set <url>\n',
      });
    });
  });

  describe('two servers side by side, one per profile, on their own roots', () => {
    const workRoot = temp('tw-work-');
    const personalRoot = temp('tw-personal-');
    let work: TreeWebServer;
    let personal: TreeWebServer;
    beforeAll(async () => {
      await newSession(workRoot, 'wk', spec(), GLAB);
      await newSession(personalRoot, 'pv', spec(), GLAB);
      work = startServer({ root: workRoot, port: 0, profile: 'work' });
      personal = startServer({
        root: personalRoot,
        port: 0,
        profile: 'personal',
        host: 'localhost',
        lanPort: 0,
        setupPort: 0,
      });
    });
    afterAll(() => {
      work.stop();
      personal.stop();
    });
    const tokenOf = (root: string) => readFileSync(join(root, '.token'), 'utf8');
    /** A request from that server's own page (its token and Origin). */
    const call = (srv: TreeWebServer, root: string, path: string, body?: unknown) =>
      fetch(new URL(path, srv.url), {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Origin: srv.url.slice(0, -1),
          'Content-Type': 'application/json',
          'X-Tree-Web-Token': tokenOf(root),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    /** The page's origin, where its passkey signs (RP ID localhost on both). */
    const originOf = (srv: TreeWebServer) => `http://localhost:${String(srv.port)}`;

    it("each page names its own profile and lists only its own sessions; the other root's session is not found there", async () => {
      expect(tokenOf(workRoot)).not.toBe(tokenOf(personalRoot));
      const both = [
        [work, workRoot, 'work', 'wk', 'pv'],
        [personal, personalRoot, 'personal', 'pv', 'wk'],
      ] as const;
      for (const [srv, root, profile, own, other] of both) {
        const html = await (await call(srv, root, '/')).text();
        expect(html).toContain(`<meta name="tw-profile" content="${profile}" />`);
        expect(html).toContain(`<meta name="tw-token" content="${tokenOf(root)}" />`);
        const listed = (await (await call(srv, root, '/api/sessions')).json()) as { id: string }[];
        expect(listed.map((x) => x.id)).toEqual([own]);
        expect((await call(srv, root, `/api/s/${other}/windows`)).status).toBe(404);
      }
    });

    it("a passkey set up on work's page can't approve personal's ask: refused there with none set up, and with personal's own; tw ask says invalid", async () => {
      const workKey = await softKey();
      const personalKey = await softKey();
      const register = async (
        root: string,
        s: string,
        srv: TreeWebServer,
        key: Awaited<ReturnType<typeof softKey>>,
      ) => {
        const res = await call(srv, root, `/api/s/${s}/passkey/challenge`, {});
        const options = (await res.json()) as {
          challenge: string;
          user: { id: string; name: string; displayName: string };
        };
        const done = await call(srv, root, `/api/s/${s}/passkey/register`, {
          challenge: options.challenge,
          ...key.register(options.challenge, originOf(srv)),
        });
        expect(await done.json()).toMatchObject({ registered: true });
        return options.user;
      };
      const workUser = await register(workRoot, 'wk', work, workKey);
      expect(workUser).toMatchObject({
        name: 'tree-web (work)',
        displayName: 'tree web approvals (work)',
      });

      const asking = () =>
        startAsk(personalRoot, 'pv', {
          action: 'comment',
          title: 'Open the MR into development',
          detail: '',
          minutes: 1,
          origin: originOf(personal),
        });
      const askFile = (id: string) => join(personalRoot, 'pv', 'asks', `${id}.json`);
      const record = (id: string) =>
        JSON.parse(readFileSync(askFile(id), 'utf8')) as Record<string, unknown> & SignedAsk;
      const approve = async (id: string, key: typeof workKey) =>
        call(personal, personalRoot, `/api/s/pv/asks/${id}/answer`, {
          answer: 'approve',
          assertion: await key.sign(signedText('pv', id, record(id)), originOf(personal)),
        });

      // Personal has no passkey: work's, though on the same RP ID, approves nothing there.
      const first = await asking();
      expect(
        (await call(personal, personalRoot, `/api/s/pv/asks/${first.id}/challenge`, {})).status,
      ).toBe(409);
      expect((await approve(first.id, workKey)).status).toBe(409);
      expect(record(first.id).state).toBe('pending');
      // Written into the record past the page, it is no approval.
      const forged = {
        ...record(first.id),
        state: 'approved',
        assertion: await workKey.sign(record(first.id).challenge, originOf(personal)),
      };
      writeFileSync(`${askFile(first.id)}.tmp`, JSON.stringify(forged));
      renameSync(`${askFile(first.id)}.tmp`, askFile(first.id));
      expect(await first.done).toMatchObject({
        answer: 'invalid',
        reason: 'not approved on the page',
      });

      // Personal's own passkey, named for it; work's still can't sign there.
      const personalUser = await register(personalRoot, 'pv', personal, personalKey);
      expect(personalUser).toMatchObject({
        name: 'tree-web (personal)',
        displayName: 'tree web approvals (personal)',
      });
      expect(personalUser.id).not.toBe(workUser.id);
      const second = await asking();
      const refused = await approve(second.id, workKey);
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toContain(
        'signed with another passkey',
      );
      expect(record(second.id).state).toBe('pending');
      expect((await approve(second.id, personalKey)).status).toBe(200);
      expect(await second.done).toMatchObject({ answer: 'approve', credential: personalKey.id });
    });

    it("personal's paired phone gets the cookie tw_device_personal (work keeps tw_device), and only that name pairs it there", async () => {
      const code = (
        await pair(personalRoot, {
          host: 'localhost',
          lanPort: 4328,
          setupPort: 4329,
          profile: 'personal',
        })
      ).code;
      const lanPort = (await personal.phone()).lan;
      expect(lanPort).toBeNumber();
      const ca = authorityOf(personalRoot);
      expect(new X509Certificate(ca).subject).toBe('CN=tree-web personal on localhost');
      const lan = (path: string, init: { headers?: Record<string, string>; body?: unknown } = {}) =>
        fetch(`https://localhost:${String(lanPort)}${path}`, {
          method: init.body === undefined ? 'GET' : 'POST',
          headers: {
            Origin: `https://localhost:${String(lanPort)}`,
            'Content-Type': 'application/json',
            ...init.headers,
          },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
          tls: { ca },
        });
      const paired = await lan('/pair', { body: { code } });
      expect(paired.status).toBe(200);
      const set =
        /^tw_device_personal=([A-Za-z0-9_-]{43}); HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=31536000$/.exec(
          paired.headers.get('set-cookie') ?? '',
        );
      expect(set).not.toBeNull();
      const token = set?.[1] ?? '';
      const listed = await lan('/api/sessions', {
        headers: { Cookie: `tw_device=other; tw_device_personal=${token}` },
      });
      expect(listed.status).toBe(200);
      expect(((await listed.json()) as { id: string }[]).map((x) => x.id)).toEqual(['pv']);
      // Work's cookie name, with the same token, is not this profile's. (Work's server sets and reads
      // tw_device, as before profiles: the phone mode tests above, on the default profile.)
      expect(
        (await lan('/api/sessions', { headers: { Cookie: `tw_device=${token}` } })).status,
      ).toBe(401);
    });
  });
});

chatsFit(['chain:passkey', 'chain:run', 'claude:ask', 'user:answer']);
