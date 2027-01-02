/**
 * No text is lost: `tw forget` removes a session only when the store's remote holds every file of
 * it as it is here, `tw resume` replaces only a folder the store has, and what either takes away is
 * set aside first. Real git, local bare repos as the store, two roots as two machines.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { KEPT_SAVES, runGit, setStore, storeSessions, storeState } from '../app/store';
import { forgetSession } from '../app/tw';
import { FAKE_PAT, git, write } from './testkit';
import { resumeQuery } from './door.suite';
import {
  IMAGE,
  type Resume,
  after,
  clean,
  deps,
  failing,
  forget,
  holder,
  later,
  onRemote,
  printed,
  quiet,
  resume,
  save,
  savedOnce,
  shut,
  text,
  world,
} from './keep.suite';

afterAll(clean);

describe('tw forget removes only what the remote holds', () => {
  it("H1: an ignore file of the store's or a rule in the clone keeps no file out of the save", async () => {
    const w = world();
    const root = await w.machine();
    w.edited((c) => {
      write(c, { '.gitignore': 'assets/\n*-notes/\n' });
    });
    w.session(root, 'x-1');
    expect((await forget(root, 'x-1')).why).toBe('');
    const there = onRemote(w.bare);
    expect(there).toContain(`sessions/x-1/assets/${IMAGE}`);
    expect(there.some((f) => f.endsWith('/1-notes/0-n.md'))).toBe(true);
  });

  it("H1: the user's own git settings (ignore, attributes, line ends) change no file of the save", async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1');
    const crlf = 'one\r\ntwo\n';
    write(join(root, 'x-1'), { '1-notes/1-crlf.md': crlf });
    const config = join(w.dir, 'config');
    write(join(config, 'git'), {
      ignore: 'assets/\n*-notes/\n*.jsonl\n',
      attributes: '* text eol=crlf\n*.md -diff ident\n',
    });
    write(w.dir, {
      gitconfig: `[core]\n\texcludesFile = ${join(config, 'git/ignore')}\n\tattributesFile = ${join(config, 'git/attributes')}\n\tautocrlf = true\n\tsafecrlf = true\n`,
    });
    const names = ['XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL'] as const;
    const old = names.map((k) => process.env[k]);
    // First the default places of the two files, then the user's config naming them.
    try {
      for (const [s, env] of [
        ['x-1', [config, undefined]],
        ['y-1', [undefined, join(w.dir, 'gitconfig')]],
      ] as const) {
        names.forEach((k, i) => {
          if (env[i] === undefined) Reflect.deleteProperty(process.env, k);
          else process.env[k] = env[i];
        });
        if (s === 'y-1') {
          w.session(root, s);
          write(join(root, s), { '1-notes/1-crlf.md': crlf });
        }
        expect((await forget(root, s)).why).toBe('');
        const there = onRemote(w.bare).filter((f) => f.startsWith(`sessions/${s}/`));
        expect(there).toContain(`sessions/${s}/assets/${IMAGE}`);
        const file = there.find((f) => f.endsWith('/1-notes/1-crlf.md')) ?? '';
        const blob = Bun.spawnSync(['git', '-C', w.bare, 'cat-file', 'blob', `main:${file}`]);
        expect(blob.stdout.toString()).toBe(crlf);
        expect((await resume(root, s, w.app)).ok).toBe(true);
        expect(text(root, s, '1-notes/1-crlf.md')).toBe(crlf);
      }
    } finally {
      names.forEach((k, i) => {
        if (old[i] === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = old[i];
      });
    }
  });

  it('H2: a save the store lost a pane, an image or the bytes of an image of is saved again before the folder goes', async () => {
    const w = world();
    const [root, other] = [await w.machine(), await w.machine()];
    w.session(root, 'x-1');
    const saved = await forget(root, 'x-1');
    expect(saved.why).toBe('');
    expect((await resume(root, 'x-1', w.app)).ok).toBe(true);
    shut(root, 'x-1');
    // Saved as it is now, then the store loses the pane and the image's bytes.
    expect((await forget(root, 'x-1', { git: failing('sparse-checkout', 'list') })).ok).toBe(false);
    w.edited((c) => {
      for (const f of onRemote(w.bare)) if (f.endsWith('/1-notes/0-n.md')) rmSync(join(c, f));
      writeFileSync(join(c, `sessions/x-1/assets/${IMAGE}`), 'other');
    });
    expect((await forget(root, 'x-1')).why).toBe('');
    expect(git(w.bare, 'show', `main:sessions/x-1/assets/${IMAGE}`)).toBe('pixels');
    expect((await resume(other, 'x-1', w.app)).ok).toBe(true);
    expect(text(other, 'x-1', '1-notes/0-n.md')).toBe('note\n');
  });

  it('H2: a remote made again empty gets every save again, or the folder stays', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1');
    w.session(root, 'y-1');
    expect((await forget(root, 'y-1')).why).toBe('');
    // x-1 is saved, and unchanged since when the remote is lost.
    expect((await forget(root, 'x-1', { git: failing('sparse-checkout', 'list') })).ok).toBe(false);
    rmSync(w.bare, { recursive: true });
    git(w.dir, 'init', '-q', '--bare', '-b', 'main', w.bare);
    expect((await forget(root, 'x-1')).why).toBe('');
    const there = onRemote(w.bare).join('\n');
    expect(there).toContain('sessions/x-1/');
    expect(there).toContain('sessions/y-1/');
  });

  it('H3: a pane written, or a session opened again, while the save is pushed keeps the folder', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1');
    const late = await forget(root, 'x-1', {
      git: after('push', () => {
        write(join(root, 'x-1'), { '1-notes/1-late.md': 'LATE\n' });
      }),
    });
    expect(late.why).toContain('x-1 stays on this machine: ');
    expect(late.why).toContain('1-notes/1-late.md');
    expect(text(root, 'x-1', '1-notes/1-late.md')).toBe('LATE\n');
    const opened = await forget(root, 'x-1', {
      git: after('push', () => {
        const { closed: _closed, ...open } = JSON.parse(text(root, 'x-1', 'session.json')) as {
          closed?: string;
        };
        write(join(root, 'x-1'), { 'session.json': JSON.stringify(open) });
      }),
    });
    expect(opened.why).toContain('it is open');
    expect(existsSync(join(root, 'x-1/session.json'))).toBe(true);
  });

  it('H3: what another process wrote right before the folder goes is kept, at whatever moment', async () => {
    const w = world();
    const root = await w.machine();
    const child = join(w.dir, 'writer.ts');
    // Waits for `go`, then some ms, then adds lines by path for as long as the pane is there.
    writeFileSync(
      child,
      `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [pane, go, log, ms] = process.argv.slice(2);
writeFileSync(log, '');
while (!existsSync(go)) await Bun.sleep(1);
Bun.sleepSync(Number(ms));
for (let n = 0; n < 300 && existsSync(pane); n++) {
  try { appendFileSync(pane, \`line \${n}\\n\`); } catch { break; }
  appendFileSync(log, \`line \${n}\\n\`);
}
`,
    );
    const ends = { kept: 0, gone: 0 };
    for (const ms of [0, 4, 8, 12, 16, 20, 30, 200]) {
      const s = `x-${String(ms)}`;
      w.session(root, s);
      const [go, log, pane] = [join(w.dir, `go-${s}`), join(w.dir, `log-${s}`), '1-notes/0-n.md'];
      const p = Bun.spawn([
        ...[process.execPath, '--no-env-file', child],
        ...[join(root, s, pane), go, log, String(ms)],
      ]);
      while (!existsSync(log)) await Bun.sleep(5);
      const start = () => {
        writeFileSync(go, '');
        // The first one surely writes before the last look, however slow the machine is.
        while (ms === 0 && !readFileSync(log, 'utf8')) Bun.sleepSync(1);
      };
      const { ok } = await forget(root, s, { git: after('set', start) });
      expect(await p.exited).toBe(0);
      const wrote = readFileSync(log, 'utf8');
      ends[ok ? 'gone' : 'kept'] += 1;
      if (ok) expect(wrote).toBe('');
      else expect(text(root, s, pane)).toBe(`note\n${wrote}`);
    }
    expect(ends.kept).toBeGreaterThan(0);
    expect(ends.gone).toBeGreaterThan(0);
  }, 90_000);

  it("H3: forget's last look waits for a tw that is writing in the session, and sees what it wrote", async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1');
    const other = holder(root, 'x-1', w.dir);
    // `sparse-checkout set` is forget's last git command, right before its last look.
    const { why } = await forget(root, 'x-1', { git: after('set', other.held) });
    expect(await other.end()).toBe('wrote\n');
    expect(why).toContain('it changed while it was being saved');
    expect(text(root, 'x-1', '1-notes/3-locked.md')).toBe('LOCKED\n');
    expect(existsSync(join(root, '.aside'))).toBe(false);
  });

  it('H4: a save with a redacted copy keeps the folder, names the file, and goes on once the user confirmed', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1', { t: `API_TOKEN=${FAKE_PAT} bun test` });
    for (const _ of [1, 2]) {
      const r = await forget(root, 'x-1');
      expect(r.why).toContain('session.json');
      expect(r.why).toContain('--redacted');
    }
    expect(text(root, 'x-1', 'session.json')).toContain(FAKE_PAT);
    expect((await forget(root, 'x-1', { redacted: true })).r?.redacted).toEqual(['session.json']);
  });

  it('deletes the folder at once when the remote has every file as it is, and says what that freed', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1');
    write(join(root, 'x-1'), { 'runs/.20261216-101600-cd34.worker.log': 'raw\n' });
    // --redacted with nothing redacted is no reason to keep a copy.
    const { r, why } = await forget(root, 'x-1', { redacted: true });
    expect(why).toBe('');
    expect(existsSync(join(root, 'x-1'))).toBe(false);
    expect(readdirSync(join(root, '.aside'))).toEqual([]);
    expect(r).toMatchObject({ gone: ['runs/.20261216-101600-cd34.worker.log'] });
    expect(r?.freed).toBeGreaterThan('raw\n'.length + 'pixels'.length);
    expect(r).not.toHaveProperty('aside');
  });

  it('sets a folder with a redacted copy aside, says where, until when and how to remove it now, and a later one past it goes', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1', { t: `API_TOKEN=${FAKE_PAT} bun test` });
    w.session(root, 'y-1', { t: `API_TOKEN=${FAKE_PAT} bun test` });
    const { r } = await forget(root, 'x-1', { redacted: true });
    const aside = r?.aside ?? '';
    expect(existsSync(join(root, 'x-1'))).toBe(false);
    expect(readFileSync(join(aside, 'session.json'), 'utf8')).toContain(FAKE_PAT);
    expect(Date.parse(r?.until ?? '')).toBeGreaterThan(Date.now());
    expect(r).not.toHaveProperty('freed');
    const old = join(root, '.aside/20200101-000000-abcdef/z-1');
    const mine = join(root, '.aside/mine');
    write(old, { 'a.md': 'a' });
    write(mine, { 'a.md': 'a' });
    expect((await forget(root, 'y-1', { redacted: true })).why).toBe('');
    expect([existsSync(old), existsSync(mine), existsSync(aside)]).toEqual([false, true, true]);
    expect(Bun.spawnSync(['sh', '-c', r?.remove ?? 'false']).exitCode).toBe(0);
    expect(existsSync(aside)).toBe(false);
  });

  it('L3: refuses for a file beside an approval, and for a dot folder or dot file that is not known', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1');
    const ask = '20261216-101600-cd34';
    const put = { [`asks/${ask}.json`]: '{"state":"approved"}', [`asks/${ask}/log.txt`]: 'x' };
    write(join(root, 'x-1'), { ...put, '.drafts/a.md': 'x', '.env.local': 'x', '.DS_Store': 'x' });
    const { why } = await forget(root, 'x-1');
    expect(why).toContain(`asks/${ask}/log.txt`);
    expect(why).toContain('.drafts');
    expect(why).toContain('.env.local');
    expect(why).not.toContain('.DS_Store');
  });

  it('killed at any git command, the text is here or whole on the remote, and running it again finishes', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1');
    const here = import.meta.dir;
    const scripts = join(here, '../app');
    const child = join(w.dir, 'kill.ts');
    writeFileSync(
      child,
      `import { runGit } from ${JSON.stringify(join(scripts, 'store'))};
import { forgetSession } from ${JSON.stringify(join(scripts, 'tw'))};
let n = Number(process.argv[2]);
const git = async (a, o) => { const r = await runGit(a, o); if (--n === 0) process.kill(process.pid, 'SIGKILL'); return r; };
await forgetSession(${JSON.stringify(root)}, 'x-1', 'work', { git, deps: { guard: { gitleaks: async () => [], judge: async () => [] }, findMr: async () => undefined } });
`,
    );
    let kills = 0;
    for (let at = 1; ; at += 3) {
      const p = Bun.spawnSync([process.execPath, '--no-env-file', child, String(at)]);
      if (p.exitCode === 0) break;
      expect(p.signalCode).toBe('SIGKILL');
      kills += 1;
      expect(text(root, 'x-1', '1-notes/0-n.md')).toBe('note\n');
      if (kills > 30) throw new Error('never finished');
    }
    expect(kills).toBeGreaterThan(3);
    expect(onRemote(w.bare).some((f) => f.endsWith('/1-notes/0-n.md'))).toBe(true);
  }, 60_000);
});

describe('H6: a guess never replaces anything', () => {
  it('--force, --at and --repo need the exact id, and a query like an id picks no other session', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'be-21-old');
    expect((await forget(root, 'be-21-old')).why).toBe('');
    expect((await resume(root, 'be-21-old', w.app)).ok).toBe(true);
    write(join(root, 'be-21-old'), { '1-notes/1-mine.md': 'MINE\n' });
    const ask = (q: string, opts: Resume) =>
      resumeQuery(root, q, { ...opts, guard: quiet, port: 1, profile: 'work' }).catch(String);
    expect((await printed(() => ask('be-21', {}))).code).toBe(1);
    for (const opts of [{ force: true }, { at: '20261218-180000' }, { repos: { app: w.app } }])
      expect((await printed(() => ask('old demo', opts))).code).toContain('need the exact id');
    expect(text(root, 'be-21-old', '1-notes/1-mine.md')).toBe('MINE\n');
  });
});

describe('a save always gets to the store', () => {
  const note = (root: string, s: string, line: string) => {
    write(join(root, s), { '1-notes/0-n.md': `${line}\n` });
  };

  it("M1: a save whose push failed does not block the store once another machine's pruned the same one", async () => {
    const w = world();
    const [a, b] = [await w.machine(), await w.machine()];
    w.session(a, 'x-1');
    for (let i = 1; i <= KEPT_SAVES; i++) {
      note(a, 'x-1', `v${String(i)}`);
      expect((await save(a, 'x-1')).why).toBe('');
    }
    expect((await resume(b, 'x-1', w.app)).ok).toBe(true);
    note(b, 'x-1', 'from B');
    expect((await save(b, 'x-1', { git: failing('push') })).why).toStartWith('push: ');
    note(a, 'x-1', 'from A');
    expect((await save(a, 'x-1')).why).toBe('');
    note(b, 'x-1', 'from B again');
    const next = await save(b, 'x-1');
    expect(next.why).toBe('');
    expect(next.steps.find((x) => x.name === 'pull')?.note).toBe(undefined);
    const log = git(w.bare, 'log', '-p', 'main');
    for (const line of ['+from A', '+from B', '+from B again']) expect(log).toContain(`${line}\n`);
  });

  it('two saves come together where git has no name and no email set', async () => {
    const w = world();
    const config = join(w.bare, '..', 'no-name.gitconfig');
    // As on Linux, where git can't make an email up: without this a Mac's git goes on with its own.
    writeFileSync(config, '[user]\n\tuseConfigOnly = true\n');
    const was = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      const [a, b] = [await w.machine(), await w.machine()];
      w.session(a, 'x-1');
      w.session(b, 'x-2');
      expect((await save(b, 'x-2', { git: failing('push') })).why).toStartWith('push: ');
      expect((await save(a, 'x-1')).why).toBe('');
      expect((await save(b, 'x-2')).why).toBe('');
    } finally {
      if (was === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = was;
    }
  });

  it('M1: a waiting save that conflicts with another one is dropped with a word, and the ones beside it arrive', async () => {
    const w = world();
    const [a, b] = [await w.machine(), await w.machine()];
    w.session(a, 'x-1');
    w.session(b, 'x-1');
    w.session(b, 'y-1');
    w.session(b, 'z-1');
    const now = new Date(later());
    note(b, 'x-1', 'from B');
    const offline = { git: failing('push') };
    for (const s of ['z-1', 'x-1', 'y-1'])
      expect((await save(b, s, { ...offline, now })).why).toStartWith('push: ');
    expect((await save(a, 'x-1', { now })).why).toBe('');
    const next = await save(b, 'y-1');
    expect(next.why).toBe('');
    const pull = next.steps.find((x) => x.name === 'pull')?.note;
    expect(pull).toContain('sessions/x-1/');
    expect(pull).toContain('dropped');
    const there = onRemote(w.bare).join('\n');
    for (const s of ['x-1', 'y-1', 'z-1']) expect(there).toContain(`sessions/${s}/`);
    expect((await save(b, 'x-1')).why).toBe('');
    expect(git(w.bare, 'log', '-p', 'main')).toContain('+from B\n');
  });

  it('M2: with saves in the store from a clock that is ahead, a save stays, comes last, and is what a resume brings', async () => {
    const { w, root } = await savedOnce();
    w.edited((c) => {
      const from = onRemote(w.bare).filter((f) => /^sessions\/x-1\/\d/.test(f));
      for (let i = 1; i <= KEPT_SAVES; i++)
        for (const f of from) {
          const old = readFileSync(join(c, f), 'utf8');
          const at = `2099-01-01T00:00:0${String(i)}.000Z`;
          const ahead = f.replace(/\d{8}-\d{6}/, `20990101-00000${String(i)}`);
          write(c, { [ahead]: old.replace(/"at": "[^"]+"/, `"at": "${at}"`) });
        }
    });
    note(root, 'x-1', 'NEW WORK');
    const run = await save(root, 'x-1');
    expect(run.why).toBe('');
    expect(run.output?.pruned).toHaveLength(2);
    expect(run.output?.result.level).toBe('warning');
    expect(run.output?.result.text).toContain('20990101-000005');
    expect(git(w.bare, 'grep', '-h', 'NEW WORK', 'main')).toBe('NEW WORK');
    // As it is now, though an older save with a later stamp is the same.
    note(root, 'x-1', 'note');
    expect((await forget(root, 'x-1')).why).toBe('');
    expect((await resume(root, 'x-1', w.app)).ok).toBe(true);
    expect(text(root, 'x-1', '1-notes/0-n.md')).toBe('note\n');
  });
});

describe('the clone on this machine', () => {
  it('L1: store set keeps a clone whose waiting save a cut-off rebase hides, or that git can not read; else it is set aside', async () => {
    const w = world();
    const [a, b] = [await w.machine(), await w.machine()];
    for (const [root, s] of [
      [a, 'x-1'],
      [b, 'y-1'],
      [a, 'z-1'],
    ] as const)
      w.session(root, s);
    expect((await save(a, 'x-1')).why).toBe('');
    expect((await save(b, 'y-1', { git: failing('push') })).why).toStartWith('push: ');
    expect((await save(a, 'z-1')).why).toBe('');
    // A rebase on the way, as a kill leaves it: HEAD is the remote's, the save is on the branch only.
    const clone = join(b, 'store');
    git(clone, 'fetch', '-q', 'origin');
    expect(Bun.spawnSync(['git', '-C', clone, 'rebase', 'origin/main']).exitCode).not.toBe(0);
    expect(storeState(b)).toMatchObject({ ahead: 1 });
    const other = `file://${join(w.dir, 'other.git')}`;
    git(w.dir, 'init', '-q', '--bare', '-b', 'main', join(w.dir, 'other.git'));
    expect(await setStore(b, other, 'terminal').catch(String)).toContain('1 commit(s) not pushed');
    // The next save aborts the rebase and pushes both.
    w.session(b, 'q-1');
    expect((await save(b, 'q-1')).why).toBe('');
    expect(onRemote(w.bare).some((f) => f.startsWith('sessions/y-1/'))).toBe(true);
    const unread = await setStore(b, other, 'terminal', failing('rev-list')).catch(String);
    expect(unread).toContain('commits not pushed');
    expect(existsSync(join(clone, 'sessions/q-1'))).toBe(true);
    const { note } = await setStore(b, other, 'terminal');
    const [aside = ''] = readdirSync(join(b, '.aside'));
    expect(note).toContain(join(b, '.aside', aside, 'store'));
    expect(git(join(b, '.aside', aside, 'store'), 'log', '--format=%s')).toContain('save y-1');
  });

  it('L7: a broken or short index.json hides no session, in the list and after the next save', async () => {
    const w = world();
    const [a, b] = [await w.machine(), await w.machine()];
    for (const s of ['be-1', 'be-2']) w.session(a, s);
    w.session(b, 'qq-9');
    expect((await save(a, 'be-1')).why).toBe('');
    expect((await save(a, 'be-1', { again: true })).why).toBe('');
    expect((await save(a, 'be-2')).why).toBe('');
    const index = () => JSON.parse(git(w.bare, 'show', 'main:index.json')) as { sessions: unknown };
    const whole = index();
    const names = async (root: string) =>
      (await storeSessions(root, { guard: quiet })).sessions.map((x) => x.s);
    for (const text of ['<<<<<<< x\n', '{"sessions":[{"s":"be-1"}]}\n']) {
      w.edited((c) => {
        write(c, { 'index.json': text });
      });
      expect(await names(b)).toEqual(['be-2', 'be-1']);
    }
    expect((await save(b, 'qq-9')).why).toBe('');
    expect(index()).toMatchObject({ sessions: [{ s: 'qq-9' }, ...(whole.sessions as object[])] });
  });

  it('L8: a lock file git left in the clone is named, with what to do', async () => {
    const { root } = await savedOnce();
    write(join(root, 'x-1'), { '1-notes/1-b.md': 'b\n' });
    const lock = join(root, 'store/.git/index.lock');
    writeFileSync(lock, '');
    const { why } = await save(root, 'x-1');
    expect(why).toContain(`when no git runs there, remove ${lock}`);
    rmSync(lock);
    expect((await save(root, 'x-1')).why).toBe('');
  });
});
