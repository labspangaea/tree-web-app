/** No text is lost: what `tw resume` replaces, and the store's lock (see keep.test.ts). */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type GuardDeps } from '../app/guard';
import { runGit } from '../app/store';
import { resumeSession } from '../app/tw';
import { git, write } from './testkit';
import {
  after,
  clean,
  forget,
  holder,
  later,
  quiet,
  resume,
  save,
  shut,
  temp,
  text,
  world,
} from './keep.suite';

afterAll(clean);

describe('tw resume replaces only what a save has', () => {
  /** x-1 saved by machine A and resumed by machine B. */
  const two = async () => {
    const w = world();
    const [a, b] = [await w.machine(), await w.machine()];
    w.session(a, 'x-1');
    expect((await forget(a, 'x-1')).why).toBe('');
    expect((await resume(b, 'x-1', w.app)).ok).toBe(true);
    return { ...w, a, b };
  };

  it("H5: work here that no save has is refused, however old its files' times; --force sets it aside", async () => {
    const { a, b, app } = await two();
    write(join(b, 'x-1'), { '1-notes/1-mine.md': 'MINE\n' });
    // A saves after B's work, as in the audit.
    expect((await resume(a, 'x-1', app)).ok).toBe(true);
    write(join(a, 'x-1'), { '1-notes/0-n.md': 'from A\n' });
    expect((await forget(a, 'x-1')).why).toContain('it is open');
    shut(a, 'x-1');
    expect((await forget(a, 'x-1')).why).toBe('');
    const long = new Date('2001-01-01');
    utimesSync(join(b, 'x-1', '1-notes/1-mine.md'), long, long);
    const no = await resume(b, 'x-1', app);
    expect(no.ok).toBe(false);
    expect(no.steps.at(-1)?.note).toContain('1-notes/1-mine.md');
    expect(no.steps.at(-1)?.note).toContain('--force');
    expect(text(b, 'x-1', '1-notes/1-mine.md')).toBe('MINE\n');
    const yes = await resume(b, 'x-1', app, { force: true });
    expect(yes.ok).toBe(true);
    const { aside } = yes.output as { aside: { dir: string } };
    expect(readFileSync(join(aside.dir, '1-notes/1-mine.md'), 'utf8')).toBe('MINE\n');
    expect(text(b, 'x-1', '1-notes/0-n.md')).toBe('from A\n');
  });

  it('H5: a folder as it was resumed, or as it was saved, is replaced without --force, whatever its times', async () => {
    const { b, app } = await two();
    const later = new Date(Date.now() + 86_400_000);
    utimesSync(join(b, 'x-1', '1-notes/0-n.md'), later, later);
    expect((await resume(b, 'x-1', app)).ok).toBe(true);
    appendFileSync(join(b, 'x-1', '1-notes/0-n.md'), 'more\n');
    expect((await resume(b, 'x-1', app)).ok).toBe(false);
  });

  it("the judge never reads tw's own checksum of a save or what it left out; a save.json it holds is named", async () => {
    const { b, app } = await two();
    const read: string[] = [];
    const judge = (hold: RegExp): GuardDeps => ({
      ...quiet,
      judge: (req) => {
        const items = req.items.map((i) => ({
          id: i.id,
          said: i.layers.map((l) => l.text).join(''),
        }));
        read.push(...items.map((i) => i.said));
        return Promise.resolve(
          items.map((i) => ({ id: i.id, breached: hold.test(i.said), verdicts: [] })),
        );
      },
    });
    const guard = judge(/"content"|a guard record/);
    expect((await resume(b, 'x-1', app, { force: true, guard })).ok).toBe(true);
    expect(read.filter((x) => x.includes('"left_out"'))).toHaveLength(1);
    const run = await resume(b, 'x-1', app, { force: true, guard: judge(/"left_out"/) });
    expect(run.steps.at(-1)?.note).toBe(
      'the guard held save.json, which every restore needs: nothing restored',
    );
  });

  it('H5: a pane written while the resume reads the save keeps the folder', async () => {
    const { b, app } = await two();
    const run = await resume(b, 'x-1', app, {
      guard: {
        ...quiet,
        judge: (req) => {
          write(join(b, 'x-1'), { '1-notes/2-late.md': 'LATE\n' });
          return quiet.judge(req);
        },
      },
    });
    expect(text(b, 'x-1', '1-notes/2-late.md')).toBe('LATE\n');
    expect(run.ok).toBe(false);
  });

  it("H5: resume's last look waits for a tw that is writing in the session, and sees what it wrote", async () => {
    const { b, app, dir } = await two();
    const other = holder(b, 'x-1', dir);
    const run = await resume(b, 'x-1', app, {
      guard: {
        ...quiet,
        judge: (req) => {
          other.held();
          return quiet.judge(req);
        },
      },
    });
    expect(await other.end()).toBe('wrote\n');
    expect(run.steps.at(-1)?.note).toContain('changed while the save was read');
    expect(text(b, 'x-1', '1-notes/3-locked.md')).toBe('LOCKED\n');
  });

  /** Resumes x-1 of `root` with --force in a process of its own, killed after its `at`-th step. */
  const resumer = (dir: string, root: string, app: string) => {
    const scripts = join(import.meta.dir, '../app');
    const file = join(dir, 'resume.ts');
    writeFileSync(
      file,
      `import { mock } from 'bun:test';
import * as fs from 'node:fs';
const real = { ...fs };
let left = Number(process.argv[2]);
const step = (r) => { if (--left === 0) process.kill(process.pid, 'SIGKILL'); return r; };
const stepped = Object.fromEntries(['renameSync', 'rmSync', 'mkdirSync'].map((k) => [k, (...a) => step(real[k](...a))]));
mock.module('node:fs', () => ({ ...real, ...stepped }));
const { runGit } = await import(${JSON.stringify(join(scripts, 'store'))});
const { resumeSession } = await import(${JSON.stringify(join(scripts, 'tw'))});
const guard = { gitleaks: async () => [], judge: async (q) => {
  await Bun.sleep(Number(process.argv[3]));
  return step(q.items.map((i) => ({ id: i.id, breached: false, verdicts: [{ name: 'g', safety_level: 'safe', reason: 'safe' }] })));
} };
const run = await resumeSession(${JSON.stringify(root)}, 'x-1', 'work', {
  force: true, repos: { app: ${JSON.stringify(app)} }, guard, progress: () => {},
  git: async (a, o) => step(await runGit(a, o)),
});
const failed = run.steps.find((x) => !x.ok);
console.log(failed ? failed.name + ': ' + failed.note : 'ok');
`,
    );
    return (at: number, judgeMs = 0) =>
      Bun.spawn([process.execPath, '--no-env-file', file, String(at), String(judgeMs)], {
        stderr: 'pipe',
      });
  };
  /** Every copy in `root`, the session's or one set aside, of the notes of x-1. */
  const notes = (root: string) => {
    const aside = join(root, '.aside');
    const kept = existsSync(aside) ? readdirSync(aside).map((x) => join(aside, x)) : [];
    return [root, ...kept]
      .map((x) => join(x, 'x-1/1-notes/1-mine.md'))
      .filter((f) => existsSync(f))
      .map((f) => readFileSync(f, 'utf8'));
  };

  it('killed after any step, the work here is in the session or set aside, and running it again finishes', async () => {
    const { b, app, dir } = await two();
    const run = resumer(dir, b, app);
    let kills = 0;
    for (let at = 1; ; at++) {
      const mine = `MINE ${String(at)}\n`;
      // A kill between the two renames leaves only the one set aside.
      if (!existsSync(join(b, 'x-1'))) expect((await resume(b, 'x-1', app)).ok).toBe(true);
      write(join(b, 'x-1'), { '1-notes/1-mine.md': mine });
      const p = run(at);
      await p.exited;
      expect(notes(b)).toContain(mine);
      if (p.signalCode === null) {
        expect(await new Response(p.stdout).text()).toBe('ok\n');
        break;
      }
      expect(p.signalCode).toBe('SIGKILL');
      kills += 1;
      if (existsSync(join(b, 'x-1'))) expect(text(b, 'x-1', '1-notes/0-n.md')).toBe('note\n');
    }
    expect(kills).toBeGreaterThan(20);
    expect(text(b, 'x-1', '1-notes/0-n.md')).toBe('note\n');
    expect(readdirSync(b).filter((f) => f.startsWith('.x-1'))).toEqual(['.x-1.resumed']);
  }, 120_000);

  it('two at once take turns: both finish, and the work here is set aside once', async () => {
    const { b, app, dir } = await two();
    const run = resumer(dir, b, app);
    for (const ms of [0, 150, 400, 800]) {
      const mine = `MINE ${String(ms)}\n`;
      write(join(b, 'x-1'), { '1-notes/1-mine.md': mine });
      const both = [run(0, 300), run(0, ms)];
      for (const p of both) expect(await new Response(p.stdout).text()).toBe('ok\n');
      expect(notes(b).filter((x) => x === mine)).toEqual([mine]);
      expect(text(b, 'x-1', '1-notes/0-n.md')).toBe('note\n');
      expect(readdirSync(b).filter((f) => f.startsWith('.x-1'))).toEqual(['.x-1.resumed']);
    }
  }, 60_000);

  it('replaces nothing when nobody waits for it any more, whenever that is', async () => {
    const { b, app } = await two();
    write(join(b, 'x-1'), { '1-notes/1-mine.md': 'MINE\n' });
    // Gone at the n-th look: as the guard goes on, before a worktree is made, and after.
    const stopped: unknown[] = [];
    for (let n = 1; ; n++) {
      let looks = 0;
      const wanted = () => {
        if (++looks === n) throw new Error('nobody waits');
      };
      const run = await resume(b, 'x-1', app, { force: true, wanted });
      if (looks < n) {
        expect(run.ok).toBe(true);
        break;
      }
      expect(run.steps.at(-1)).toMatchObject({ ok: false, note: 'nobody waits' });
      expect(text(b, 'x-1', '1-notes/1-mine.md')).toBe('MINE\n');
      stopped.push(run.steps.at(-1)?.name);
    }
    expect(stopped).toEqual(['guard', 'worktrees', 'worktrees']);
  });

  it('nothing is left beside the session but what was set aside', async () => {
    const { b, app } = await two();
    expect((await resume(b, 'x-1', app)).ok).toBe(true);
    expect(readdirSync(b).filter((f) => f.startsWith('.x-1'))).toEqual(['.x-1.resumed']);
  });
});

describe("M10: the store's lock", () => {
  it('never has two holders among many processes, also after a crash left the old lock file', async () => {
    const dir = temp('keep-lock-');
    const store = join(import.meta.dir, '../app/store.ts');
    const child = join(dir, 'lock.ts');
    writeFileSync(
      child,
      `import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { withStoreLock } from ${JSON.stringify(store)};
const [dir, rounds] = [process.argv[2], Number(process.argv[3])];
for (let i = 0; i < rounds; i++) {
  const root = dir + '/r' + i;
  writeFileSync(root + '/ready-' + process.pid, '');
  while (!existsSync(root + '/go')) await Bun.sleep(0);
  await withStoreLock(root, async () => {
    writeFileSync(root + '/holder', '', { flag: 'wx' });
    await Bun.sleep(5);
    rmSync(root + '/holder');
  });
}
`,
    );
    const [rounds, holders] = [20, 6];
    for (let i = 0; i < rounds; i++)
      write(join(dir, `r${String(i)}`), i % 2 ? { '.store.lock': '999999' } : { x: '' });
    const all = Array.from({ length: holders }, () =>
      Bun.spawn([process.execPath, '--no-env-file', child, dir, String(rounds)], {
        stderr: 'pipe',
      }),
    );
    const ended = all.map(async (p) => [await new Response(p.stderr).text(), await p.exited]);
    for (let i = 0; i < rounds; i++) {
      const root = join(dir, `r${String(i)}`);
      const ready = () => readdirSync(root).filter((f) => f.startsWith('ready-')).length;
      // One that died on a second holder never comes: its error is what the test then shows.
      while (ready() < holders && all.every((p) => p.exitCode === null)) await Bun.sleep(1);
      writeFileSync(join(root, 'go'), '');
    }
    expect(await Promise.all(ended)).toEqual(all.map(() => ['', 0]));
  }, 60_000);
});
