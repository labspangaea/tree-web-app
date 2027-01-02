/** tw.ts: `tw up` and `down`, and a phone that is paired from the CLI. What they share is in tw.suite.ts. */
import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { qrTerminal } from '../app/qr';
import { browser, freePort, tree } from './testkit';
import { makeHostCert } from '../app/tls';
import { pageToken, proofOf } from '../app/access';
import { ensureTls, pair, redeemPairing, waitForServer } from '../app/tw';
import { refusal } from './door.suite';
import { TW, twKit } from './tw.suite';

const { fetch, letIn, temp, GLAB, root, twSync, act, read } = twKit();

describe('up and down', () => {
  const upRoot = temp('tw-up-');
  const pidFile = join(upRoot, 'server.pid');
  afterAll(() => {
    // Only the pid this test's `up` wrote, if the test stopped before `down`.
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
    if (pid > 0) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
  });

  it('up refuses a port held by something else, starts the server detached once, in its profile, and down stops it by pid', async () => {
    const port = freePort();
    const other = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('hi') });
    const run = (verb: string) => {
      const p = Bun.spawnSync([process.execPath, '--no-env-file', TW, verb], {
        env: {
          ...process.env,
          TREE_WEB_ROOT: upRoot,
          TREE_WEB_PORT: port,
          TREE_WEB_PROFILE: 'personal',
          TREE_WEB_GLAB: GLAB,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    expect(run('up')).toMatchObject({
      code: 1,
      err: expect.stringContaining('held by something else') as string,
    });
    await other.stop(true);

    // The link is on localhost (passkeys need a host name); the server binds 127.0.0.1. The link is
    // alone on stdout (scripts read it); the profile and what the link does go to stderr.
    const link = new RegExp(`^http://localhost:${port}/enter#[\\w-]{43}\\n$`);
    const url = `http://127.0.0.1:${port}/`;
    const up = run('up');
    letIn(Number(port), upRoot);
    expect(up.code).toBe(0);
    expect(up.out).toMatch(link);
    expect(up.err).toBe(
      `tree-web profile personal (root ${upRoot})\nThis link lets one browser in, once, within 30 minutes: give it to the user as it is, and do not open it yourself. A browser let in before needs only http://localhost:${port}/\n`,
    );
    const pid = Number(readFileSync(pidFile, 'utf8'));
    // The server it started runs in the same profile: its page names it.
    expect(await (await fetch(url)).text()).toContain(
      '<meta name="tw-profile" content="personal" />',
    );
    expect(await (await fetch(`${url}health`)).json()).toEqual({
      ok: true,
      pid,
      root: upRoot,
      port: Number(port),
    });
    const again = run('up'); // already up: same server, a link of its own
    expect(again.out).toMatch(link);
    expect(again.out).not.toBe(up.out);
    expect(Number(readFileSync(pidFile, 'utf8'))).toBe(pid);

    expect(run('down')).toMatchObject({ code: 0, out: `stopped (pid ${String(pid)})\n` });
    expect(existsSync(pidFile)).toBe(false);
    await expect(fetch(`${url}health`)).rejects.toThrow();
    expect(run('down')).toMatchObject({ code: 0, out: 'not running\n' });
  }, 15_000);

  it('up waits for a server still starting after 3 s, and stops waiting when its process ends first', async () => {
    const port = Number(freePort());
    const slowRoot = temp('tw-slow-');
    // A stand-in for a slow start: it answers /health as tw.ts serve does, 3.5 s after it begins.
    const slow = Bun.spawn([
      process.execPath,
      '-e',
      `import { pageToken, proofOf } from ${JSON.stringify(join(dirname(TW), 'access.ts'))};
await Bun.sleep(3500); const token = pageToken(${JSON.stringify(slowRoot)});
Bun.serve({ hostname: '127.0.0.1', port: ${String(port)}, fetch: (r) => Response.json({ ok: true, pid: process.pid, proof: proofOf(token, new URL(r.url).searchParams.get('n')) }) }); await Bun.sleep(60_000);`,
    ]);
    try {
      const t0 = Date.now();
      expect(await waitForServer(slowRoot, port, slow.exited)).toBe('up');
      expect(Date.now() - t0).toBeGreaterThan(3000);
    } finally {
      slow.kill();
    }
    const dead = Bun.spawn([process.execPath, '-e', 'process.exit(3)']);
    expect(await waitForServer(slowRoot, port, dead.exited)).toBe('exited');
    const quiet = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60_000)']);
    try {
      expect(await waitForServer(slowRoot, port, quiet.exited, 300)).toBe('timeout');
    } finally {
      quiet.kill();
    }
  }, 15_000);

  it('up exits 1 as soon as the server fails at start, with the end of server.log', async () => {
    const broken = temp('tw-up-broken-');
    mkdirSync(join(broken, '.token')); // the server reads it at start: EISDIR
    const port = freePort();
    const t0 = Date.now();
    const p = Bun.spawnSync([process.execPath, '--no-env-file', TW, 'up'], {
      env: {
        ...process.env,
        TREE_WEB_ROOT: broken,
        TREE_WEB_PORT: port,
        TREE_WEB_PROFILE: 'work',
        TREE_WEB_GLAB: GLAB,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toBe(
      `tree-web profile work (root ${broken})\nthe server exited before it answered on http://localhost:${port}/; the end of ${join(broken, 'server.log')}:\nEISDIR: illegal operation on a directory, read\n`,
    );
  }, 15_000);
});

describe('phone mode: the TLS files', () => {
  it('makes the authority once and the host certificate again for another name or within 30 days of its expiry', async () => {
    const dir = temp('tw-tls-');
    const first = await ensureTls(dir, 'localhost');
    const again = await ensureTls(dir, 'localhost');
    expect(again).toEqual(first);
    const other = await ensureTls(dir, 'my-mac.local');
    // The authority signs for one name alone, so another name takes another authority.
    expect(other.fingerprint).not.toBe(first.fingerprint);
    expect(other.cert).not.toBe(first.cert);
    expect(new X509Certificate(other.cert).subjectAltName).toBe('DNS:my-mac.local');
    // A host certificate 20 days from its expiry, signed by the same authority.
    const auth = readFileSync(join(dir, 'tls', 'authority.pem'), 'utf8');
    const caKey = /-----BEGIN PRIVATE KEY-----[^-]+-----END PRIVATE KEY-----\n/.exec(auth)?.[0];
    const near = await makeHostCert({ cert: other.ca, key: caKey ?? '' }, 'my-mac.local', 20);
    writeFileSync(join(dir, 'tls', 'host.pem'), `${near.cert}${near.key}`);
    const due = await ensureTls(dir, 'my-mac.local');
    expect(due.cert).not.toBe(near.cert);
    expect(due.renewAt - Date.now()).toBeGreaterThan(300 * 86_400_000);
    expect(due.fingerprint).toBe(other.fingerprint);
    expect(new X509Certificate(due.cert).verify(new X509Certificate(other.ca).publicKey)).toBe(
      true,
    );
    // A torn file (a certificate without its key) is made again, never served half.
    writeFileSync(join(dir, 'tls', 'host.pem'), due.cert);
    expect((await ensureTls(dir, 'my-mac.local')).cert).not.toBe(due.cert);
  });
});

describe('phone mode: tw pair, devices and revoke (the CLI)', () => {
  const cliRoot = temp('tw-phone-cli-');
  const cli = (args: string[]) =>
    twSync(args, {
      ...process.env,
      TREE_WEB_ROOT: cliRoot,
      TREE_WEB_HOST: 'LocalHost',
      TREE_WEB_PORT: '0',
      TREE_WEB_LAN_PORT: '5318',
      TREE_WEB_SETUP_PORT: '5319',
    });

  it('pair prints the code on stderr only, with the setup URL, the SHA-256 and a QR code of each URL; devices lists without the hash; revoke forgets one', () => {
    const res = cli(['pair']);
    expect(res.code).toBe(0);
    const printed = JSON.parse(res.out) as Record<string, unknown>;
    // Read before toMatchObject, which leaves its matchers in the object it checked (Bun 1.3).
    const shown = [String(printed.setup_url), String(printed.fingerprint)];
    expect(printed).toMatchObject({
      host: 'localhost',
      lan_port: 5318,
      setup_port: 5319,
      setup_url: expect.stringMatching(/^http:\/\/[^/]+:5319\/$/) as unknown as string,
      fingerprint: expect.stringMatching(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/) as unknown as string,
      server: 'down',
    });
    expect(printed).not.toHaveProperty('code');
    expect(printed).not.toHaveProperty('pair_url');
    const code = /https:\/\/localhost:5318\/pair#([A-Za-z0-9_-]{43})/.exec(res.err)?.[1] ?? '';
    expect(code).not.toBe('');
    expect(res.out).not.toContain(code);
    for (const text of shown) expect(res.err).toContain(text);
    expect(res.err).toContain('/app/tree-web up`');
    // Each URL is drawn as a QR code too, for the phone's camera.
    expect(res.err).toContain(qrTerminal(shown[0] ?? ''));
    expect(res.err).toContain(qrTerminal(`https://localhost:5318/pair#${code}`));

    expect(JSON.parse(cli(['devices']).out)).toEqual([]);
    const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131 Mobile';
    const paired = redeemPairing(cliRoot, code, ANDROID);
    expect(paired?.device.name).toBe('Android');
    const listed = JSON.parse(cli(['devices']).out) as Record<string, unknown>[];
    expect(listed).toEqual([
      {
        id: paired?.device.id,
        name: 'Android',
        created: expect.any(String) as unknown as string,
        last_seen: expect.any(String) as unknown as string,
      },
    ]);

    expect(cli(['revoke', 'not-an-id']).code).toBe(2);
    const unknown = cli(['revoke', 'd-00000000']);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('no device d-00000000');
    const revoked = cli(['revoke', paired?.device.id ?? '']);
    expect(revoked.code).toBe(0);
    expect(JSON.parse(revoked.out)).toEqual({
      revoked: paired?.device.id,
      name: 'Android',
      devices: 0,
    });
    expect(JSON.parse(cli(['devices']).out)).toEqual([]);
  });

  it('refuses a session named tls: <root>/tls holds the certificates', async () => {
    const res = await refusal(act(cliRoot, 'tls', { do: 'window', name: 'plan' }));
    expect(res.exit).toBe(2);
    expect(res.message).toContain('taken');
  });

  it('pair says whether a server will act on it: a tree-web of another root, one of an older version, or one that will', async () => {
    const cases = [
      [{ root: join(cliRoot, 'elsewhere') }, 'other-root', 'serves another root'],
      [{ proof: 'x'.repeat(43) }, 'other-root', 'serves another root'],
      [{ root: cliRoot }, 'old', 'of an older version'],
      ['ours', 'up', 'Phone mode, on the same Wi-Fi:'],
    ] as const;
    for (const [health, want, first] of cases) {
      // A stand-in /health; Bun.spawn (not spawnSync) so this process can answer it meanwhile.
      const fake = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (req) => {
          const n = new URL(req.url).searchParams.get('n') ?? '';
          const said = health === 'ours' ? { proof: proofOf(pageToken(cliRoot), n) } : health;
          return Response.json({ ok: true, pid: 1, ...said });
        },
      });
      try {
        const p = Bun.spawn([process.execPath, '--no-env-file', TW, 'pair'], {
          env: {
            ...process.env,
            TREE_WEB_ROOT: cliRoot,
            TREE_WEB_HOST: 'localhost',
            TREE_WEB_PORT: String(fake.port),
            TREE_WEB_LAN_PORT: '5318',
            TREE_WEB_SETUP_PORT: '5319',
          },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [out, err] = await Promise.all([
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
        ]);
        expect(await p.exited).toBe(0);
        expect((JSON.parse(out) as { server: string }).server).toBe(want);
        expect(err.split('\n')[0]).toContain(first);
      } finally {
        await fake.stop(true);
      }
    }
  });
});
