/**
 * What `tw red` has to prove of a commit, read from git alone, never from the checkout: the tests that
 * are new or changed since the base, what the older tests lost, and what runs each test file. Then
 * what the results of the agent part prove of it (`judged`, `redResult`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { MAX_FAILED_CHARS } from '../shared/contract';
import { field } from '../shared/narrow';
import {
  MAX_RED_CHARS,
  RUNNER,
  type RedEnd,
  type RedFile,
  type RedRan,
  type RedResult,
  type Runner,
} from '../shared/red';
import { TEXT } from '../shared/shape';
import Joi from '../shared/vendor/joi';
import { DIFF_OPTIONS, gitSays } from './base';
import { LEVEL, type Level, type Result } from './chain';
import { parseUnifiedDiff, type Hunk } from './diff';
import {
  NEVER_RUNS,
  PLAIN_GROUP,
  SCRIPT,
  blocksOf,
  commentLines,
  isMarked,
  missingIn,
  type Block,
  type TestAt,
} from './testblocks';

/** What an older test lost, or what may keep one from running. */
export interface OlderChange {
  /**
   * `removed`: lines outside tests, or in what tests read; `skipped`: a `.skip`, an `.only` or a setting
   * of the runner was added; `stopped`: its text is as it was, but it does not run any more.
   */
  what: 'changed' | 'deleted' | 'removed' | 'skipped' | 'stopped';
  path: string;
  /** Where it was, when that is another path. */
  from?: string;
  /** The test's; none for lines outside tests. */
  name?: string;
  /** For lines outside tests: the one without indentation they are below, such as their function's. */
  under?: string;
  /** '' when it was not there, and `new` when it is gone. */
  old: string;
  new: string;
  /** The user's answer in the bell. */
  decided?: 'yes' | 'no';
}
interface Work {
  /** The new and changed tests: each has to fail on the old code. */
  tests: TestAt[];
  /** What git says of the older tests; `stoppedIn` has what the results add. */
  older: OlderChange[];
  /** The files with lines that were only added around older tests: no question, but the user is told. */
  around: string[];
  /** The older tests of `files`, as they are: each has to run still. */
  stay: (TestAt & { text: string })[];
  files: RedFile[];
  carry: string[];
  /** Why there is nothing to prove here. */
  nothing?: string;
}

/** The files each runner starts by itself. */
const STARTS: Readonly<Record<Runner, RegExp>> = {
  [RUNNER.BUN]: /[._](?:test|spec)\.[cm]?[jt]sx?$/,
  [RUNNER.VITEST]: /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  [RUNNER.JEST]: /(?:\.(?:test|spec)|(?:^|\/)__tests__\/.*)\.[cm]?[jt]sx?$/,
  [RUNNER.GO]: /_test\.go$/,
};
const TEST_FOLDER =
  /(?:^|\/)(?:tests?|e2e|testdata|fixtures|__(?:tests|fixtures|mocks|snapshots)__)\//;
/**
 * ponytail: a helper or a table of data beside the tests, such as src/testkit.ts or src/math.cases.json, is
 * not known as test code unless it imports a runner: a change of it is not shown.
 */
const isNamedTest = (path: string) =>
  TEST_FOLDER.test(path) || Object.values(STARTS).some((name) => name.test(path));
const SETTINGS = /(?:^|\/)(?:(?:vitest|jest)\.[\w.-]+|bunfig\.toml)$/;
const VITE = /(?:^|\/)vite\.config\.\w+$/;
/** Texts, images, and the settings of git and of editors. Not a CI file: it can switch tests off. */
const NO_CODE =
  /\.(?:md|mdx|txt|rst|adoc|png|jpe?g|gif|svg|webp|avif|ico|pdf|code-workspace)$|(?:^|\/)(?:LICENSE|\.gitignore|\.gitattributes|\.editorconfig|\.(?:vscode|idea)\/.*)$/i;
const PACKAGE = 'package.json';
const GO_MOD = 'go.mod';
const isPackage = (path: string) => posix.basename(path) === PACKAGE;

/** The runner a module belongs to; null: one tw does not know how to run. */
const MODULES = new Map<string, Runner | null>([
  ['bun:test', RUNNER.BUN],
  ['vitest', RUNNER.VITEST],
  ['@jest/globals', RUNNER.JEST],
  ['node:test', null],
  ['@playwright/test', null],
  ['mocha', null],
  ['ava', null],
  ['tap', null],
]);
const IMPORTED = `(from|import|require\\() *['"](${[...MODULES.keys()].join('|')})['"]`;
/** What a package's test script starts. */
const SCRIPTS: readonly (readonly [Runner, RegExp])[] = [
  [RUNNER.BUN, /\bbun(?: --\S+)* test\b/],
  [RUNNER.VITEST, /\bvitest\b/],
  [RUNNER.JEST, /\bjest\b/],
];

/** The texts of the blobs `ids` of `repo`, read by one git. */
function blobsOf(repo: string, ids: readonly string[]): string[] {
  if (!ids.length) return [];
  // It begins each text; no text can know it.
  const mark = randomUUID();
  const said = gitSays(repo, ['cat-file', `--batch=${mark}`], 0, `${ids.join('\n')}\n`);
  const texts = said.slice(mark.length + 1, -1).split(`\n${mark}\n`);
  if (!said.startsWith(mark) || texts.length !== ids.length)
    throw new Error(
      `git cat-file: ${String(ids.length)} texts asked, ${String(texts.length)} read`,
    );
  return texts;
}

/** What `repo` has at commit `rev`. */
function treeAt(repo: string, rev: string) {
  /** The object at each path; a submodule's is a commit, and no text. */
  const ids = new Map<string, string>();
  const all = new Set<string>();
  for (const entry of gitSays(repo, ['ls-tree', '-r', '-z', rev]).split('\0')) {
    const [, type, id = '', path = ''] = /^\d+ (\w+) (\w+)\t([^]*)$/.exec(entry) ?? [];
    if (!path) continue;
    ids.set(path, id);
    if (type === 'blob') all.add(path);
  }
  const paths = [...all];
  const texts = new Map<string, string>();
  /** Reads the texts at `wanted`, which `text` then has. */
  const read = (wanted: readonly string[]) => {
    const more = [...new Set(wanted)].filter((path) => all.has(path) && !texts.has(path));
    const found = blobsOf(
      repo,
      more.map((path) => ids.get(path) ?? ''),
    );
    for (const [i, path] of more.entries()) texts.set(path, found[i] ?? '');
  };
  const text = (path: string | undefined): string => {
    if (path === undefined || !all.has(path)) return '';
    read([path]);
    return texts.get(path) ?? '';
  };
  /** The folders above `path` that have one of `files`, the nearest first; '' is the repo's own. */
  const above = (path: string, ...files: string[]): string[] => {
    const parts = path.split('/').slice(0, -1);
    return [...parts.keys(), parts.length]
      .map((n) => parts.slice(0, parts.length - n).join('/'))
      .filter((dir) => files.some((file) => all.has(posix.join(dir, file))));
  };

  // As text (-a): git's settings for a file can't hide what it imports.
  const grep = ['grep', '-a', '-z', '-o', '-E', '--no-color', '--no-line-number', '--no-column'];
  const imports = new Map<string, Runner | null>();
  for (const found of gitSays(repo, [...grep, '-e', IMPORTED, rev], 1).split('\n')) {
    const [path = '', said = ''] = found.slice(rev.length + 1).split('\0');
    const runner = MODULES.get(/['"](.+)['"]/.exec(said)?.[1] ?? '');
    if (runner !== undefined) imports.set(path, imports.get(path) ?? runner);
  }
  const packages = new Map<string, Runner | undefined>();
  const ofPackage = (dir: string): Runner | undefined => {
    if (!packages.size) read(paths.filter(isPackage));
    if (!packages.has(dir)) {
      const pkg = jsonOf(text(posix.join(dir, PACKAGE)));
      const script = String(field(field(pkg, 'scripts'), 'test'));
      const has = (name: string) =>
        ['dependencies', 'devDependencies'].some((k) => field(field(pkg, k), name) !== undefined);
      packages.set(
        dir,
        SCRIPTS.find(([, starts]) => starts.test(script))?.[0] ??
          [RUNNER.VITEST, RUNNER.JEST].find(has),
      );
    }
    return packages.get(dir);
  };
  const runnerOf = (path: string): Runner | null => {
    if (STARTS.go.test(path)) return RUNNER.GO;
    if (!isNamedTest(path) || !SCRIPT.test(path)) return null;
    const imported = imports.get(path);
    const runner =
      imported === undefined
        ? above(path, PACKAGE)
            .map(ofPackage)
            .find((r) => r !== undefined)
        : imported;
    return runner && STARTS[runner].test(path) ? runner : null;
  };
  /** The test files a runner starts, each with no tests to prove yet. */
  const testFiles = (among: readonly string[] = paths): RedFile[] =>
    among.flatMap((path) => {
      const runner = runnerOf(path);
      if (!runner) return [];
      const [cwd = ''] = above(path, runner === RUNNER.GO ? GO_MOD : PACKAGE);
      return [{ path, runner, cwd, tests: [] }];
    });
  return { rev, ids, read, text, above, runnerOf, testFiles, imports };
}
type Tree = ReturnType<typeof treeAt>;
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ---- what changed -------------------------------------------------------------------------------

/** A changed file: where it was and where it is; one of them is missing for a new or a deleted one. */
interface Change {
  was?: string;
  now?: string;
}
/** One with its texts, and the tests in them. */
interface Read {
  change: Change;
  text: { was: string; now: string };
  was: Block[];
  now: Block[];
}
type Sides = readonly [before: Tree, after: Tree];
const pathsOf = ({ was, now }: Change) => [was, now].filter((path) => path !== undefined);

function changesIn(repo: string, base: string, commit: string): Change[] {
  const args = ['diff-tree', '-r', '-M', '-z', '--name-status', base, commit];
  const said = gitSays(repo, args).split('\0');
  const changes: Change[] = [];
  for (let i = 0; i + 1 < said.length; i += 2) {
    const [status = '', path = ''] = said.slice(i);
    if (status.startsWith('R')) changes.push({ was: path, now: said[++i + 1] ?? '' });
    else if (status === 'A') changes.push({ now: path });
    else if (status === 'D') changes.push({ was: path });
    else changes.push({ was: path, now: path });
  }
  return changes;
}

const IMPORT = /^import\b([^;'"]*)(['"])([^'"]+)\2/gm;
const SCRIPT_ENDS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
/** The imports in `text`, the file at `path` of `tree`: the file or the package, the names, and the lines. */
function importsIn(text: string, path: string, tree: Tree) {
  const fileOf = (from: string) => {
    if (!from.startsWith('.')) return from;
    const at = posix.join(posix.dirname(path), from);
    const files = ['', '/index'].flatMap((x) => SCRIPT_ENDS.map((end) => at + x + end));
    return [at, ...files, at.replace(/js(x?)$/, 'ts$1')].find((p) => tree.ids.has(p)) ?? at;
  };
  return [...text.matchAll(IMPORT)].map(({ 0: all, 1: names = '', 3: from = '', index }) => {
    const first = text.slice(0, index).split('\n').length;
    return {
      file: fileOf(from),
      names: names.match(/[\w$]+/g) ?? [],
      lines: Array.from(all.split('\n'), (_, i) => first + i),
    };
  });
}
type Imports = ReturnType<typeof importsIn>;
/**
 * The lines of `was` with an import that `now` still has, whatever it imports besides; of the same file also
 * when that has another name now (`renamed`) or the path to it is another one.
 */
function keptImports(was: Imports, now: Imports, renamed: ReadonlyMap<string, string>) {
  const has = new Map<string, string[]>();
  for (const { file, names } of now) has.set(file, [...(has.get(file) ?? []), ...names]);
  const kept = was.filter(({ file, names }) => {
    const still = has.get(renamed.get(file) ?? file);
    return still && names.every((name) => still.includes(name));
  });
  return new Set(kept.flatMap((x) => x.lines));
}

/** The line of `text` without indentation that line `n` is below, as git names it; no import. */
const lineAbove = (text: string, n: number) =>
  text
    .split('\n')
    .slice(0, Math.max(0, n - 1))
    .findLast((line) => /^(?!import\b)[A-Za-z_$]/.test(line))
    ?.trimEnd();
const BRACKETS = /^[\s)}\];,]*$/;
/** Whether a line says something by itself: one that only ends a group or begins a plain one does not. */
const says = (line: string) => !BRACKETS.test(line) && !PLAIN_GROUP.test(line);

/** The lines of `text.was` outside its tests that are as they were, but in a comment now. */
function hiddenLines(
  { text, was }: Read,
  hunks: readonly Hunk[],
): { line: number; text: string }[] {
  const [before, after] = [commentLines(text.was), commentLines(text.now)];
  const skip = new Set([...before, ...linesOf(was)]);
  const gone = new Set<number>();
  /** How far each old line moved down, from the line after each hunk. */
  const moves = hunks.map((h) => ({
    from: h.oldLines ? h.oldStart + h.oldLines : h.oldStart + 1,
    by:
      h.newStart +
      h.newLines -
      (h.oldStart + h.oldLines) +
      Number(!h.newLines) -
      Number(!h.oldLines),
  }));
  for (const h of hunks) for (let i = 0; i < h.oldLines; i++) gone.add(h.oldStart + i);
  return text.was.split('\n').flatMap((line, i) => {
    const n = i + 1;
    if (skip.has(n) || gone.has(n) || !says(line)) return [];
    const by = moves.findLast(({ from }) => from <= n)?.by ?? 0;
    return after.has(n + by) ? [{ line: n, text: line }] : [];
  });
}
const linesOf = (blocks: readonly Block[]) =>
  new Set(blocks.flatMap((b) => Array.from({ length: b.end - b.line + 1 }, (_, i) => b.line + i)));

/** How many changed files one git compares: their names have to fit in its command. */
const MAX_COMPARED = 500;
const DIFF_STARTS = 'diff --git ';
/**
 * What git prints of the lines that differ in each of `changes`, by few gits: a diff is known by the two
 * objects it is between. One that git paired in another way among the others is read alone.
 */
function diffsOf(repo: string, [before, after]: Sides, changes: readonly Change[]) {
  const args = ['diff-tree', '-p', '-r', '-M', '-U0', '--full-index', ...DIFF_OPTIONS];
  const read = (of: readonly Change[]) =>
    gitSays(repo, [...args, before.rev, after.rev, '--', ...new Set(of.flatMap(pathsOf))]);
  const idsOf = ({ was = '', now = '' }: Change) =>
    [before.ids.get(was) ?? '', after.ids.get(now) ?? ''] as const;
  const known = new Map<string, string>();
  for (let i = 0; i < changes.length; i += MAX_COMPARED)
    for (const diff of read(changes.slice(i, i + MAX_COMPARED)).split(`\n${DIFF_STARTS}`)) {
      const [, old = '', now = ''] = /\nindex (\w+)\.\.(\w+)/.exec(diff) ?? [];
      known.set([old, now].map((id) => id.replace(/^0+$/, '')).join(), diff);
    }
  return (change: Change): string => {
    const ids = idsOf(change);
    return ids[0] === ids[1] ? '' : (known.get(ids.join()) ?? read([change]));
  };
}

/**
 * The changes of one file outside its tests that took a line away, or that may keep tests from running; and
 * in `more` the lines that were only added.
 */
function outsideTests(
  x: Read,
  [before, after]: Sides,
  {
    diff,
    settings,
    renamed,
  }: { diff: string; settings: boolean; renamed: ReadonlyMap<string, string> },
): { older: OlderChange[]; more: string[] } {
  const { change, text, was, now } = x;
  const path = change.now ?? change.was ?? '';
  const moved = change.was !== undefined && change.was !== path;
  const from = moved ? { from: change.was } : {};
  if (change.was !== undefined && diff.includes('\nBinary files ')) {
    const id = (tree: Tree, at = '') =>
      tree.ids.has(at) ? `no text: ${tree.ids.get(at) ?? ''}` : '';
    const sides = { old: id(before, change.was), new: id(after, change.now) };
    return { older: [{ what: 'removed', path, ...from, ...sides }], more: [] };
  }
  const [inOld, inNew] = [linesOf(was), linesOf(now)];
  const imported = {
    was: importsIn(text.was, change.was ?? path, before),
    now: importsIn(text.now, path, after),
  };
  // What a file that is gone imported is no loss by itself.
  const isGone = change.now === undefined;
  const kept = keptImports(
    imported.was,
    isGone ? imported.was : imported.now,
    isGone ? new Map() : renamed,
  );
  const isCode = SCRIPT.test(path) || STARTS.go.test(path);
  // An import without a name is there for what it does.
  const quiet = new Set([
    ...imported.now.filter(({ names }) => names.length).flatMap(({ lines }) => lines),
    ...(isCode ? commentLines(text.now) : []),
  ]);
  const more: string[] = [];
  const { hunks } = parseUnifiedDiff(diff);
  const below = (line: number) => {
    const under = lineAbove(text.was, line);
    return under === undefined ? {} : { under };
  };
  const changed = hunks.flatMap((hunk): OlderChange[] => {
    const side = (kind: '-' | '+', start: number, ...skip: ReadonlySet<number>[]) =>
      hunk.lines
        .filter((l) => l.kind === kind)
        .flatMap(({ text: line }, i) => (skip.some((x) => x.has(start + i)) ? [] : [line]));
    const added = side('+', hunk.newStart, inNew);
    const still = new Set(added.map((l) => l.trim()).concat(''));
    const old = side('-', hunk.oldStart, inOld, kept);
    // The tests of a group are looked at one by one, so its name is no loss.
    const isLost = !old.every((l) => still.has(l.trim()) || PLAIN_GROUP.test(l));
    // A line put into the runner's settings can leave tests out.
    const marked = isMarked(path, added) || (settings && !isLost && added.some((l) => l.trim()));
    if (!marked && !isLost) {
      if (isCode) more.push(...side('+', hunk.newStart, inNew, quiet).filter(says));
      return [];
    }
    const what = marked ? 'skipped' : 'removed';
    const at = below(hunk.oldStart + Number(!hunk.oldLines));
    return [{ what, path, ...from, ...at, old: old.join('\n'), new: added.join('\n') }];
  });
  const hidden = isCode ? hiddenLines(x, hunks) : [];
  if (hidden[0])
    changed.push({
      ...{ what: 'removed', path, ...from, ...below(hidden[0].line) },
      ...{ old: hidden.map((l) => l.text).join('\n'), new: '' },
    });
  // The runner finds its settings by their name.
  if (settings && moved)
    changed.unshift({ what: 'removed', path, ...from, old: change.was ?? '', new: path });
  return { older: changed, more };
}

/**
 * The lines that older tests of a file are inside of now and were not before, such as an `if`, each with
 * those tests; not a plain group, nor a line that `shown` has already. `had`: what each was inside of.
 */
function putInside(
  { change: { now: path = '' }, now }: Read,
  isNew: ReadonlySet<Block>,
  { had, shown }: { had: ReadonlyMap<string, ReadonlySet<string>>; shown: readonly OlderChange[] },
): OlderChange[] {
  const seen = shown.flatMap((x) => x.new.split('\n').map((l) => l.trim())).filter(says);
  const found = new Map<number, string[]>();
  for (const b of now.filter((x) => !isNew.has(x)))
    for (const { line, text } of b.inside) {
      if (PLAIN_GROUP.test(text) || had.get(b.same)?.has(text)) continue;
      if (seen.some((l) => text.endsWith(l))) continue;
      found.set(line, [...(found.get(line) ?? [text]), (b.lines[0] ?? '').trim()]);
    }
  return [...found.values()].map((lines) => ({
    ...{ what: 'skipped', path, old: '', new: lines.join('\n') },
  }));
}

/** What `package.json` at `path` says to its test runner, where that changed. */
function packageSettings(path: string, { was, now }: Read['text']): OlderChange[] {
  const said = (text: string) => {
    const pkg = jsonOf(text);
    return [field(field(pkg, 'scripts'), 'test'), field(pkg, 'jest')].map(
      (value) => JSON.stringify(value) as string | undefined,
    );
  };
  const after = said(now);
  return said(was).flatMap((old, i): OlderChange[] =>
    old === after[i]
      ? []
      : [
          {
            ...{ what: old === undefined ? 'skipped' : 'removed', path },
            ...{ old: old ?? '', new: after[i] ?? '' },
          },
        ],
  );
}

const NO_RUNNER = 'no test here is one of Bun, Vitest, Jest or Go';
/** Why there is nothing to prove of `commit`, when that is so whatever it is compared with. */
export const nothingIn = (repo: string, commit: string): string | undefined =>
  treeAt(repo, commit).testFiles().length ? undefined : NO_RUNNER;

/** Which of the tests `was` are gone, what became of each (`lostOf`), and the new ones that replace none. */
function pairing(
  sides: Sides,
  { was, now, added }: { was: readonly Block[]; now: readonly Block[]; added: readonly Block[] },
) {
  const [before, after] = sides;
  const ran = was.filter((b) => before.runnerOf(b.path));
  const runs = now.filter((b) => after.runnerOf(b.path));
  // One that ran has to be where a runner starts it; of the others only the text counts.
  const gone = new Set([
    ...missingIn(runs, ran),
    ...missingIn(now, was).filter((b) => !before.runnerOf(b.path)),
  ]);
  /** Where a test is now that no runner starts. */
  const idle = new Map(
    now.filter((b) => !after.runnerOf(b.path)).map((b) => [b.same, b.path] as const),
  );
  const unpaired = Map.groupBy(added, (b) => b.name);
  const lostOf = (b: Block, path: string): OlderChange => {
    const old = b.lines.join('\n');
    const at = before.runnerOf(b.path) ? idle.get(b.same) : undefined;
    if (at !== undefined) return { what: 'stopped', path: at, name: b.name, old, new: '' };
    const named = unpaired.get(b.name) ?? [];
    const next = named.find((x) => x.path === path) ?? named[0];
    if (!next) return { what: 'deleted', path: b.path, name: b.name, old, new: '' };
    named.splice(named.indexOf(next), 1);
    return { what: 'changed', path: next.path, name: b.name, old, new: next.lines.join('\n') };
  };
  return { gone, lostOf, unpaired };
}

/** What became of the older tests of `read`, by git alone. */
function olderIn(
  repo: string,
  sides: Sides,
  {
    read,
    added,
    isTestCode,
  }: {
    read: readonly Read[];
    added: readonly Block[];
    isTestCode: (path: string) => boolean;
  },
): Pick<Work, 'older' | 'around'> {
  const [before] = sides;
  const [was, now] = [read.flatMap((x) => x.was), read.flatMap((x) => x.now)];
  const { gone, lostOf, unpaired } = pairing(sides, { was, now, added });
  const tested = before.testFiles().map(({ path }) => path);
  /** Whether a test file was there that the settings in the folder of a changed file are for. */
  const hadTests = ({ change }: Read) =>
    pathsOf(change).some((p) => {
      const dir = posix.dirname(p);
      return tested.some((test) => dir === '.' || test.startsWith(`${dir}/`));
    });
  const isSettings = ({ change, text }: Read) =>
    pathsOf(change).some(
      (p) => SETTINGS.test(p) || (VITE.test(p) && /\btest\s*:/.test(`${text.was}\n${text.now}`)),
    );
  const looked = read.filter((x) => pathsOf(x.change).some(isTestCode) || isSettings(x));
  const diffOf = diffsOf(
    repo,
    sides,
    looked.map((x) => x.change),
  );
  const isLooked = new Set(looked);
  const renamed = new Map(
    read.flatMap(({ change: { was: from, now: to } }) =>
      from !== undefined && to !== undefined && from !== to ? [[from, to] as const] : [],
    ),
  );
  const isNew = new Set(added);
  const had = new Map(
    [...Map.groupBy(was, (b) => b.same)].map(
      ([same, blocks]) =>
        [same, new Set(blocks.flatMap((b) => b.inside.map((x) => x.text)))] as const,
    ),
  );
  const around: string[] = [];
  const older = read.flatMap((x): OlderChange[] => {
    const path = x.change.now ?? x.change.was ?? '';
    const lost = x.was.filter((b) => gone.has(b)).map((b) => lostOf(b, path));
    if (isPackage(path))
      return [
        ...lost,
        ...packageSettings(path, x.text).filter(({ what }) => what === 'removed' || hadTests(x)),
      ];
    if (!isLooked.has(x)) return lost;
    const settings = isSettings(x) && hadTests(x);
    const outside = outsideTests(x, sides, { diff: diffOf(x.change), settings, renamed });
    const put = putInside(x, isNew, { had, shown: outside.older });
    const wasThere = x.change.was !== undefined || x.now.some((b) => !isNew.has(b));
    const isShown = (line: string) => put.some((p) => p.new.split('\n')[0]?.endsWith(line.trim()));
    if (wasThere && !outside.more.every(isShown)) around.push(path);
    return [...lost, ...outside.older, ...put];
  });
  for (const b of [...unpaired.values()].flat())
    if (isMarked(b.path, b.lines))
      older.push({
        ...{ what: 'skipped', path: b.path, name: b.name },
        ...{ old: '', new: b.lines.join('\n') },
      });
  return { older, around };
}

/** The older tests in `files`, which have to run still; one that could be skipped before may be so now. */
function staysOf(
  files: readonly RedFile[],
  after: Tree,
  { read, added }: { read: readonly Read[]; added: readonly Block[] },
): Work['stay'] {
  after.read(files.map((f) => f.path));
  const known = new Map(read.map((x) => [x.change.now, x.now]));
  const isNew = new Set(added);
  const before = Map.groupBy(
    read.flatMap((x) => x.was),
    (b) => b.same,
  );
  return files
    .flatMap(({ path }) => known.get(path) ?? blocksOf(path, after.text(path)))
    .filter((b) => !isNew.has(b) && !(before.get(b.same) ?? [b]).every((x) => x.idle))
    .map(({ path, name, line, end, lines }) => ({ path, name, line, end, text: lines.join('\n') }));
}

/** What commit `commit` of the checkout at `repo` has to prove, compared with `base`. */
export function readWork(repo: string, base: string, commit: string): Work {
  const [before, after] = [treeAt(repo, base), treeAt(repo, commit)];
  const changes = changesIn(repo, base, commit);
  const paths = [...new Set(changes.flatMap(pathsOf))];
  /** Test files, what imports a runner, and all in their folders: the old code is tested with the commit's. */
  const isTestCode = (path: string) =>
    isNamedTest(path) || [before, after].some((tree) => tree.imports.has(path));
  // A file no runner starts any more, though it is as it was: its package says so now.
  const changed = new Set(paths);
  const stopped = before
    .testFiles()
    .filter(({ path }) => !changed.has(path) && !after.runnerOf(path))
    .map(({ path }): Change => ({ was: path, now: path }));
  // Only what is looked at is read: a commit may have thousands of other files.
  const looked = [...paths, ...stopped.flatMap(pathsOf)].filter(
    (p) => isTestCode(p) || isPackage(p) || SETTINGS.test(p) || VITE.test(p),
  );
  const wanted = new Set(looked);
  for (const tree of [before, after]) tree.read(looked);
  const blocks = (path: string | undefined, text: string) =>
    path !== undefined && isTestCode(path) ? blocksOf(path, text) : [];
  const read = [...changes, ...stopped].map((change): Read => {
    const [was, now] = [change.was, change.now].map((p) => (p && wanted.has(p) ? p : undefined));
    const text = { was: before.text(was), now: after.text(now) };
    return { change, text, was: blocks(was, text.was), now: blocks(now, text.now) };
  });
  const added = missingIn(
    read.flatMap((x) => x.was),
    read.flatMap((x) => x.now),
  );
  const tests = added
    .filter((b) => !NEVER_RUNS.test(b.lines[0] ?? ''))
    .map(({ path, name, line, end }) => ({ path, name, line, end }));

  /** The changed test files; with no test to prove all of the changed packages, and of every one when those have none. */
  const filesToRun = (): RedFile[] => {
    if (tests.length)
      return after.testFiles(paths.filter((p) => after.ids.has(p))).map((file) => ({
        ...file,
        tests: tests.filter((t) => t.path === file.path).map(({ name, line }) => ({ name, line })),
      }));
    const packages = new Set(paths.map((path) => after.above(path, PACKAGE, GO_MOD)[0] ?? ''));
    const all = after.testFiles();
    const mine = all.filter((file) => packages.has(file.cwd));
    return mine.length ? mine : all;
  };
  const nothing = paths.every((path) => NO_CODE.test(path) && !isTestCode(path))
    ? 'no code was changed'
    : after.testFiles().length || before.testFiles().length
      ? undefined
      : NO_RUNNER;
  const files = nothing === undefined ? filesToRun() : [];

  return {
    ...{
      tests,
      stay: staysOf(files, after, { read, added }),
      files,
      carry: paths.filter(isTestCode).sort(),
    },
    ...olderIn(repo, [before, after], { read, added, isTestCode }),
    ...(nothing === undefined ? {} : { nothing }),
  };
}
/** What git says of the older tests of `work`, and those of `stay` that did not run (`Judged.stopped`). */
export const olderOf = ({ older, stay }: Work, stopped: readonly number[]): OlderChange[] => [
  ...older,
  ...stopped
    .flatMap((i) => stay[i] ?? [])
    .map(({ path, name, text }): OlderChange => ({
      ...{ what: 'stopped', path, name, old: text, new: '' },
    })),
];

// ---- the user's yes to a changed older test -----------------------------------------------------

/** A change as the user's answer names it, by its text in git: not as the guard left it. */
export interface RedChange {
  /**
   * Over the repo, the path, the line above, the old and the new text, and which one of equal changes it is: a yes is for
   * just this, and for as many as its card had.
   */
  sha256: string;
  /** Over the repo and the old test, or the file the lines are in: a no is for every change of it. */
  was: string;
}
const hashOf = (...said: string[]) =>
  createHash('sha256').update(JSON.stringify(said)).digest('hex');
/** Each of `older`, all there are of `repo`, as an answer names it. */
export function changesOf(repo: string, older: readonly OlderChange[]): RedChange[] {
  const seen = new Map<string, number>();
  return older.map(({ path, from = path, name, ...x }) => {
    const change = hashOf(repo, path, x.under ?? '', x.old, x.new);
    const nth = seen.get(change) ?? 0;
    seen.set(change, nth + 1);
    return {
      sha256: hashOf(change, String(nth)),
      // What a hunk holds depends on the lines beside it, so a no to lines is for their file.
      was: name !== undefined && x.old ? hashOf('test', repo, x.old) : hashOf('file', repo, from),
    };
  });
}

const CHANGED: Readonly<Record<OlderChange['what'], string>> = {
  changed: 'Changed test',
  deleted: 'Deleted test',
  removed: 'Lines taken out around the tests',
  skipped: 'May keep tests from running',
  stopped: 'Test that does not run any more',
};
/** `text`, one line, as markdown code that shows it as it is, in a table too. */
function inCode(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((x) => x.length));
  const fence = '`'.repeat(longest + 1);
  return (
    text
      .replaceAll('\r', '␍')
      // A `|` ends a cell unless it is escaped, which Bun can't after a backslash: that one goes between two codes.
      .split(/(?<=\\)\|/)
      .map((part) => (part.trim() ? `${fence} ${part.replaceAll('|', '\\|')} ${fence}` : ''))
      .join('&#124;')
  );
}
/** What the card shows of a change: old and new side by side, line by line. */
export function olderText({ what, path, name, under, ...x }: OlderChange): string {
  const [old, now] = [x.old.split('\n'), x.new.split('\n')];
  const rows = (old.length > now.length ? old : now).map(
    (_, i) => `| ${inCode(old[i] ?? '')} | ${inCode(now[i] ?? '')} |`,
  );
  const named = [
    ...[CHANGED[what], ...(name === undefined ? [] : [inCode(name)]), 'in', inCode(path)],
    ...(under === undefined ? [] : ['below', inCode(under)]),
  ];
  return [named.join(' '), '', '| Before | After |', '|---|---|', ...rows].join('\n');
}

// ---- what the results prove ---------------------------------------------------------------------

const LINE = TEXT.max(MAX_RED_CHARS).pattern(/^[^\r\n]*$/);
const RAN = Joi.array()
  .items(
    Joi.object<RedRan>({
      path: TEXT.required(),
      tests: Joi.array()
        .items(
          Joi.object<RedResult>({
            name: LINE.required(),
            line: Joi.number().integer().min(1),
            state: Joi.valid('pass', 'fail', 'skip').required(),
            expected: Joi.valid(true),
            said: LINE,
          }),
        )
        .required(),
      broken: LINE,
    }),
  )
  .required();
export const RED_END = Joi.alternatives<RedEnd>(
  Joi.object({ ms: Joi.number().integer().min(0).required(), old: RAN, now: RAN }),
  Joi.object({ failed: TEXT.max(MAX_FAILED_CHARS).required() }),
);

/** What is known of a new or changed test; the first three are good. */
const PROOF = {
  /** An expectation of it failed on the old code, and it passes now. */
  PROVEN: 'proven',
  /** It failed there for something else, such as a function that was not there yet. */
  WEAKER: 'weaker',
  /** It passed there, and `--keeps` says why that is right. */
  KEPT: 'kept',
  PASSES_BEFORE: 'passes-before',
  FAILS: 'fails',
  NOT_RUN: 'not-run',
  /** No runner tw knows starts its file. */
  NO_RUNNER: 'no-runner',
} as const;
export interface RedTest {
  path: string;
  name: string;
  said?: string;
}
export interface Judged {
  tests: (RedTest & { state: (typeof PROOF)[keyof typeof PROOF] })[];
  /** The older tests that fail now, and the files that ran none. */
  failing: RedTest[];
  /** Which of `Work.stay` did not run, though their file did. */
  stopped: number[];
}

const RED_TEST = { path: TEXT.required(), name: TEXT.required(), said: TEXT };
type Kept = Judged & {
  keeps?: string;
  older: Pick<OlderChange, 'path' | 'name'>[];
  around: string[];
};
const KEPT = Joi.object<Kept>({
  tests: Joi.array()
    .items(Joi.object({ ...RED_TEST, state: Joi.valid(...Object.values(PROOF)).required() }))
    .required(),
  failing: Joi.array().items(Joi.object(RED_TEST)).required(),
  stopped: Joi.array().items(Joi.number().integer().min(0)).unique().required(),
  keeps: TEXT,
  older: Joi.array()
    .items(Joi.object({ path: TEXT.required(), name: TEXT }).unknown())
    .required(),
  around: Joi.array().items(TEXT).required(),
})
  .unknown()
  .required();
/**
 * What the `output` of an earlier check proved of `work`; null when it names more or fewer tests than git
 * has, or lost the reason of `--keeps`: it was edited, or another version made it.
 */
export function provedOf(output: unknown, work: Work): Kept | null {
  const read = KEPT.validate(output, { convert: false });
  if (read.error) return null;
  const { value } = read;
  const { tests, older, around, stopped, keeps } = value;
  const isWhole =
    tests.length === work.tests.length &&
    stopped.every((i) => i < work.stay.length) &&
    older.length === work.older.length + stopped.length &&
    around.length === work.around.length &&
    (keeps !== undefined || keptTests(value).length === 0);
  return isWhole ? value : null;
}
/** The tests that are right to pass on the old code, by the reason of `--keeps`. */
export const keptTests = ({ tests }: Pick<Judged, 'tests'>): RedTest[] =>
  tests.filter((t) => t.state === PROOF.KEPT);

const isOf = (test: TestAt, { name, line = 0 }: RedResult) =>
  STARTS.go.test(test.path)
    ? name === test.name || name.startsWith(`${test.name}/`)
    : test.line <= line && line <= test.end;
const saying = (said: string | undefined) => (said ? { said } : {});

/** What the results prove of `work`. What is missing in them counts as not run. */
export function judged(
  work: Work,
  { old, now }: { old: readonly RedRan[]; now: readonly RedRan[] },
  keeps: boolean,
): Judged {
  const at = (side: readonly RedRan[], path: string) => side.find((ran) => ran.path === path);
  const planned = new Set(work.files.map((file) => file.path));
  const stateOf = (test: TestAt): Omit<Judged['tests'][number], keyof TestAt> => {
    if (!planned.has(test.path)) return { state: PROOF.NO_RUNNER };
    const [before, after] = [at(old, test.path), at(now, test.path)];
    const of = (ran?: RedRan) => ran?.tests.filter((result) => isOf(test, result)) ?? [];
    const failure = of(after).find((x) => x.state === 'fail');
    if (failure) return { state: PROOF.FAILS, ...saying(failure.said) };
    if (after?.broken !== undefined || !of(after).some((x) => x.state === 'pass'))
      return { state: PROOF.NOT_RUN, ...saying(after?.broken) };
    const failures = of(before).filter((x) => x.state === 'fail');
    if (failures.some((x) => x.expected)) return { state: PROOF.PROVEN };
    if (failures[0]) return { state: PROOF.WEAKER, ...saying(failures[0].said) };
    if (of(before).some((x) => x.state === 'pass'))
      return { state: keeps ? PROOF.KEPT : PROOF.PASSES_BEFORE };
    return before?.broken === undefined
      ? { state: PROOF.NOT_RUN }
      : { state: PROOF.WEAKER, ...saying(before.broken) };
  };
  const failing = work.files.flatMap(({ path }): RedTest[] => {
    const mine = work.tests.filter((t) => t.path === path);
    const ran = at(now, path);
    const older = ran?.tests.filter((x) => x.state === 'fail' && !mine.some((t) => isOf(t, x)));
    if (older?.length) return older.map(({ name, said }) => ({ path, name, ...saying(said) }));
    return mine.length || (ran?.tests.length && ran.broken === undefined)
      ? []
      : [{ path, name: 'the whole file', said: ran?.broken ?? 'no test of it ran' }];
  });
  return {
    tests: work.tests.map((test) => ({ path: test.path, name: test.name, ...stateOf(test) })),
    failing,
    stopped: work.stay.flatMap((test, i) => {
      const ran = at(now, test.path);
      // Of a file that did not load all is said already.
      if (!ran || ran.broken !== undefined) return [];
      return ran.tests.some((x) => x.state !== 'skip' && isOf(test, x)) ? [] : [i];
    }),
  };
}

/** How many tests a result names of each kind. */
const MAX_NAMED = 5;
const count = (n: number, one: string, more: string) => `${String(n)} ${n === 1 ? one : more}`;
/** The first `most` of `list`, each with its file, and how many more there are. */
export function namesOf(list: readonly RedTest[], most = MAX_NAMED): string {
  const more = list.length - most;
  const some = list.slice(0, most).map((t) => `${t.name} (${t.path})`);
  return `${some.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
}

/** The result line of a check, and whether the commit may pass without the user or a reason. */
export function redResult(
  { nothing, older, around, files }: Pick<Work, 'nothing' | 'older' | 'around' | 'files'>,
  { tests, failing }: Omit<Judged, 'stopped'>,
  dirty: boolean,
): { ok: boolean; result: Result } {
  const good: string[] = [];
  const bad: string[] = [];
  const warned: string[] = [];
  const of = (state: string) => tests.filter((t) => t.state === state);
  const named = (what: string, list: readonly RedTest[]) => {
    if (list.length) bad.push(`${what}: ${namesOf(list)}`);
  };
  const [proven, weaker, kept] = [of(PROOF.PROVEN), of(PROOF.WEAKER), of(PROOF.KEPT)];
  if (nothing !== undefined) warned.push(`nothing was proven: ${nothing}`);
  else {
    if (proven.length) good.push(count(proven.length, 'test proven', 'tests proven'));
    if (kept.length) good.push(`${count(kept.length, 'test', 'tests')} for what was there already`);
    if (weaker.length) warned.push(`${count(weaker.length, 'test', 'tests')} with weaker proof`);
    named('passes on the old code', of(PROOF.PASSES_BEFORE));
    named('fails now', [...of(PROOF.FAILS), ...failing]);
    named('not run', of(PROOF.NOT_RUN));
    named('tw red has no runner for it', of(PROOF.NO_RUNNER));
    if (!tests.length && !files.length) bad.push('no new test, and no test ran');
    else if (!tests.length) warned.push('no new test: this shows only that nothing tested broke');
    const answered = (x?: 'yes' | 'no') =>
      // Tests by name come first: only some are named.
      older
        .filter(({ decided }) => decided === x)
        .sort((a, b) => Number(a.name === undefined) - Number(b.name === undefined))
        .map(({ path, name = 'lines around the tests' }) => ({ path, name }));
    const [open, yes] = [answered(), answered('yes')];
    named('the user said no to', answered('no'));
    const changed = (n: number) =>
      `${count(n, 'older test or what it reads', 'older tests or what they read')} changed`;
    if (yes.length) good.push(`${changed(yes.length)}, with the user's yes`);
    if (open.length) warned.push(`${changed(open.length)}: the user decides: ${namesOf(open)}`);
    const some = around.slice(0, MAX_NAMED).join(', ');
    const rest = around.length - MAX_NAMED;
    if (some)
      warned.push(
        `lines were added around older tests, in: ${some}${rest > 0 ? ` and ${String(rest)} more` : ''}`,
      );
  }
  if (dirty) warned.push('uncommitted work was not checked');
  const level: Level = bad.length ? LEVEL.ERROR : warned.length ? LEVEL.WARNING : LEVEL.SUCCESS;
  return {
    ok: nothing !== undefined || (!bad.length && older.every(({ decided }) => decided === 'yes')),
    result: { level, text: [...bad, ...good, ...warned].join(' · '), parts: [] },
  };
}
