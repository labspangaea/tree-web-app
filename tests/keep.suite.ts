/** What keep.test.ts, keepresume.test.ts and keepsteps.test.ts share: a store, machines and sessions. */
import { expect, spyOn } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { imageStem } from '../app/digest';
import { runChain } from '../app/chain';
import { type GuardDeps } from '../app/guard';
import { runGit, setStore, storeSave, type GitRunner } from '../app/store';
import { forgetSession, resumeSession } from '../app/tw';
import { git, tempDirs, write } from './testkit';

export const { temp, clean } = tempDirs();

export const quiet: GuardDeps = {
  gitleaks: () => Promise.resolve([]),
  judge: (req) =>
    Promise.resolve(
      req.items.map((i) => ({
        id: i.id,
        breached: false,
        verdicts: [{ name: 'Prompt Injection Guard', safety_level: 'safe', reason: 'safe' }],
      })),
    ),
};
export const IMAGE = `${imageStem(Buffer.from('pixels'))}.png`;

/** A bare store, a checkout `app` and `machine()`, a root whose store is that bare repo. */
export function world() {
  const dir = temp('keep-');
  const bare = join(dir, 'store.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  const app = join(dir, 'app');
  git(dir, 'init', '-q', '-b', 'main', app);
  write(app, { 'a.txt': 'a\n' });
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'first');
  let n = 0;
  const machine = async () => {
    n += 1;
    const root = join(dir, `m${String(n)}`);
    await setStore(root, `file://${bare}`, 'terminal');
    return root;
  };
  /** Closed session `s` in `root`: an issue pane, a chat, an image and `steps`. */
  const session = (root: string, s: string, steps: Record<string, string> = {}) => {
    const sha = git(app, 'rev-parse', 'HEAD');
    const web = 'https://gitlab.example.com/group/app';
    write(join(root, s), {
      'session.json': JSON.stringify({
        title: 'demo',
        issue: { repo: 'app', iid: 7, url: `${web}/-/issues/7` },
        repos: [{ name: 'app', path: app, ref: 'HEAD', sha, web, on_remote: false }],
        steps: Object.fromEntries(
          Object.entries(steps).map(([k, cmd]) => [k, { repo: 'app', cmd }]),
        ),
        closed: '2026-12-18T18:00:00.000Z',
      }),
      '0-issue/0-issue.md': `# issue\n\n![x](/api/s/${s}/asset/${IMAGE})\n`,
      '1-notes/0-n.md': 'note\n',
      'chat.jsonl': '',
      [`assets/${IMAGE}`]: 'pixels',
    });
  };
  /** A clone of the store whose changes `edit` makes are pushed. */
  const edited = (edit: (clone: string) => void) => {
    const clone = temp('keep-edit-');
    git(clone, 'clone', '-q', bare, '.');
    edit(clone);
    git(clone, 'add', '-A');
    git(clone, 'commit', '-qm', 'edit');
    git(clone, 'push', '-q', 'origin', 'HEAD:main');
  };
  return { dir, bare, app, machine, session, edited };
}
export type Forget = Parameters<typeof forgetSession>[3];
export const deps = { guard: quiet, findMr: () => Promise.resolve(undefined) };
/** Each forget a second after the last: a save's folder is named by its second. */
let tick = Date.now();
/** A time after every one given before. */
export const later = () => (tick += 1000);
export const forget = (root: string, s: string, opts: Forget = {}) =>
  forgetSession(root, s, 'work', { deps, now: new Date((tick += 1000)), ...opts }).then(
    (r) => ({ ok: true as const, r, why: '' }),
    (err: unknown) => ({ ok: false as const, r: undefined, why: String(err) }),
  );
/** `tw save`, a second after the last save as well. */
export const save = async (
  root: string,
  s: string,
  opts: Partial<Parameters<typeof storeSave>[2]> = {},
) => {
  const { input, steps } = storeSave(root, s, {
    ...{ views: { brief: () => '', treeAscii: () => ({ ok: true, ascii: '' }) }, profile: 'work' },
    ...{ deps, now: new Date((tick += 1000)), ...opts },
  });
  const run = await runChain('save', input, steps);
  const failed = run.steps.find((x) => !x.ok);
  return { ...run, why: failed ? `${failed.name}: ${failed.note ?? ''}` : '' };
};
export type Resume = Parameters<typeof resumeSession>[3];
export const resume = (root: string, s: string, app: string, opts: Resume = {}) =>
  resumeSession(root, s, 'work', {
    ...{ repos: { app }, guard: quiet, progress: () => undefined },
    ...opts,
  });
export const text = (root: string, s: string, path: string) =>
  readFileSync(join(root, s, path), 'utf8');
/** x-1 of a machine, saved. */
export const savedOnce = async () => {
  const w = world();
  const root = await w.machine();
  w.session(root, 'x-1');
  expect((await save(root, 'x-1')).why).toBe('');
  return { w, root };
};
/** Closes session `s`, as the page does. */
export const shut = (root: string, s: string) => {
  const session = JSON.parse(text(root, s, 'session.json')) as object;
  write(join(root, s), { 'session.json': JSON.stringify({ ...session, closed: 'x' }) });
};
export const onRemote = (bare: string) =>
  git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n');
/** Runs `then` once, right after git's first `verb`. */
export const after = (verb: string, then: () => void): GitRunner => {
  let done = false;
  return async (args, o) => {
    const r = await runGit(args, o);
    if (!done && args.includes(verb)) {
      done = true;
      then();
    }
    return r;
  };
};
/**
 * Another tw that holds session `s`'s lock from now on, for half a second, and then writes a pane
 * in it, if the session is still there: `held()` returns once it holds the lock, `end()` is what it
 * found.
 */
export const holder = (root: string, s: string, dir: string) => {
  const [file, log] = [join(dir, 'holder.ts'), join(dir, `held-${s}`)];
  const lock = join(import.meta.dir, '../app/lock');
  writeFileSync(
    file,
    `import { existsSync, writeFileSync } from 'node:fs';
const { withLock } = await import(${JSON.stringify(lock)});
const [root, s, log] = process.argv.slice(2);
withLock(root, s, () => {
  writeFileSync(log, '');
  Bun.sleepSync(500);
  const there = existsSync(\`\${root}/\${s}/session.json\`);
  if (there) writeFileSync(\`\${root}/\${s}/1-notes/3-locked.md\`, 'LOCKED\\n');
  console.log(there ? 'wrote' : 'gone');
});
`,
  );
  let p: Bun.Subprocess<'ignore', 'pipe', 'inherit'> | undefined;
  return {
    held: () => {
      if (p) return;
      p = Bun.spawn([process.execPath, '--no-env-file', file, root, s, log], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'inherit',
      });
      while (!existsSync(log)) Bun.sleepSync(5);
    },
    end: () => new Response(p?.stdout).text(),
  };
};
/** git whose command with all of `words` fails. */
export const failing =
  (...words: string[]): GitRunner =>
  (args, o) =>
    words.every((x) => args.includes(x))
      ? Promise.resolve({ code: 1, out: '', err: 'stopped by the test' })
      : runGit(args, o);

/** What `fn` prints on stdout, parsed, with what it returns and its stderr. */
export const printed = async (fn: () => unknown) => {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    spyOn(console, 'log').mockImplementation((x: unknown) => void out.push(String(x))),
    spyOn(console, 'error').mockImplementation((x: unknown) => void err.push(String(x))),
    spyOn(process.stderr, 'write').mockImplementation(() => true),
  ];
  try {
    const code = await fn();
    return { code, out: JSON.parse(out.join('') || 'null') as unknown, err: err.join('\n') };
  } finally {
    for (const x of spies) x.mockRestore();
  }
};
