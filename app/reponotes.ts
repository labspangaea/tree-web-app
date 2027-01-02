/**
 * What window 9 says of a repo it has nothing to show of, in plain words: why it is empty (the work
 * is committed, or in another folder, or there is none yet), or what keeps git from reading it. Each
 * is one sentence with what to do, and what does it when there is something: a command for the agent, a
 * sentence for Claude Code on the page (`forPage`). git's own words are kept apart (`details`), for the
 * page's Details fold.
 */
import { checkoutsHere, commitOf, remoteKey, remotesFor } from './checkout';
import { GIT_ENV, git, gitOut, isCheckout } from '../shared/git';
import { remoteWeb } from '../shared/host';
import type { Repo, Session } from './session';
import { repointSentence, repoSentence } from './paste';
import { shellWord } from '../shared/verbs';
import { SHORT_SHA } from '../shared/wire';

/** One sentence on a repo, for the page. */
export interface PageNote {
  repo: string;
  text: string;
  /** To paste into Claude Code. */
  paste?: string;
  /** git's or the system's own words. */
  details?: string;
  /** The view of window 9 that has something to show instead. */
  view?: 'HEAD' | 'mr';
}

/** One for the agent: `command` does it, and `ask` says it in words. */
export interface RepoNote extends Omit<PageNote, 'paste'> {
  command?: string;
  ask?: string;
}

/** `note` as the page has it: what to paste into Claude Code, and no command. */
export const forPage = (s: string, { command: _command, ask, ...note }: RepoNote): PageNote =>
  ask === undefined
    ? note
    : {
        ...note,
        text: note.text
          .replace(/, run this:$/, ',')
          .replace(/ This says more:$/, ' To find out why,')
          .replace(/$/, ' paste this into Claude Code:'),
        paste: repoSentence(s, note.repo, ask),
      };

/** git on `repo`, asynchronously; what `git` gives. */
type Run = (path: string, args: string[]) => Promise<{ code: number; out: string; err: string }>;

const FETCH = 'fetch origin';
const inRepo = (path: string, args: string) => `git -C ${shellWord(path)} ${args}`;

/** What stops git from reading a repo, each by what it says, and what to do about it. */
const TROUBLES: [RegExp, (path: string) => { text: string; command?: string; ask?: string }][] = [
  [
    /executable not found|ENOENT.*git|command not found/i,
    () => ({
      text: 'git was not found on this computer, so no changes can be read. Install it, then start the page again',
    }),
  ],
  [
    /dubious ownership/,
    (path) => ({
      text: 'its folder belongs to another user of this computer, so git does not read it. If you trust it, run this',
      command: `git config --global --add safe.directory ${shellWord(path)}`,
      ask: 'add its folder to git’s safe.directory',
    }),
  ],
  [
    /ambiguous argument 'HEAD'|bad revision 'HEAD'|valid object name HEAD|unknown revision/,
    () => ({ text: 'it has no commit yet, so there is nothing to compare with' }),
  ],
];

/** `said`, git's or the system's words for a failure, as a note on `repo`. */
export function troubleOf(repo: Pick<Repo, 'name' | 'path'>, said: string): RepoNote {
  const { text, command, ask } = TROUBLES.find(([known]) => known.test(said))?.[1](repo.path) ?? {
    text: 'git could not read it. This says more',
    command: inRepo(repo.path, 'status'),
    ask: 'find out why git can’t read it',
  };
  return {
    repo: repo.name,
    text: `${repo.name}: ${text}${command ? ':' : '.'}`,
    ...(command ? { command } : {}),
    ...(ask ? { ask } : {}),
    details: said.trim(),
  };
}

/** A note on `repo`, with the git command that helps and that in words. */
const noteOn = (repo: Repo, text: string, args?: string, ask = args): RepoNote => ({
  repo: repo.name,
  text: `${repo.name}: ${text}`,
  ...(args && ask ? { command: inRepo(repo.path, args), ask } : {}),
});
const isShallow = (repo: Repo) =>
  gitOut(repo.path, ['rev-parse', '--is-shallow-repository']) === 'true';

/** Why `repo` has no branch to compare with: it has no remote, its branches are not here, or which one is not known. */
export function noBaseOf(repo: Repo, branch: string | null): RepoNote {
  if (branch)
    return noteOn(
      repo,
      `this branch and ${branch} have no commit in common here. Fetch the rest:`,
      isShallow(repo) ? 'fetch --unshallow origin' : FETCH,
    );
  if (!gitOut(repo.path, ['remote']))
    return noteOn(repo, 'it has no remote, so there is no branch to compare with.');
  if (!gitOut(repo.path, ['for-each-ref', 'refs/remotes/']))
    return noteOn(repo, 'no branch of its remote is here yet. Fetch them:', FETCH);
  return noteOn(
    repo,
    'which branch it is merged into is not known here. Ask the remote:',
    'remote set-head origin --auto',
    'ask origin for its default branch and set it here',
  );
}

const fetchOf = (branch: string) =>
  `fetch origin ${shellWord(`+refs/heads/${branch}:refs/remotes/origin/${branch}`)}`;
/**
 * The same before a request to let a commit of `repo` out, which waits for it: each command ends that, also
 * in a clone that has only some branches. `branch`: the one that is here and has no commit in common with it.
 */
export function noRequestBase(
  repo: Repo,
  o: { branch: string | null; into?: string | undefined; isDefault: boolean },
): RepoNote {
  const { branch, into, isDefault } = o;
  if (branch !== null)
    return isShallow(repo)
      ? noBaseOf(repo, branch)
      : noteOn(
          repo,
          `this commit and ${branch} have no commit in common, so nothing can be compared. Bring the two together, and solve what conflicts:`,
          `merge --allow-unrelated-histories ${shellWord(branch)}`,
        );
  if (!gitOut(repo.path, ['remote'])) return noBaseOf(repo, null);
  if (!gitOut(repo.path, ['for-each-ref', 'refs/remotes/']))
    return noteOn(
      repo,
      "no branch of its remote is here yet. If it has none, there is nothing to compare with: the first push to an empty remote is the user's own to do. Else fetch them:",
      FETCH,
    );
  if (into?.startsWith('origin/'))
    return noteOn(
      repo,
      `branch ${into} of origin is not here. Name it without origin/: ${into.replace('origin/', '')}`,
    );
  if (into !== undefined)
    return noteOn(repo, `branch ${into} of origin is not here. Fetch it:`, fetchOf(into));
  if (isDefault) return noteOn(repo, "a push to the default branch is the user's own to do.");
  const all = fetchOf('*');
  return noteOn(
    repo,
    'which branch it is merged into is not known here. Ask the remote:',
    `${all} && ${inRepo(repo.path, 'remote set-head origin --auto')}`,
    'fetch the branches of origin, ask it for its default branch and set that here',
  );
}

const plural = (n: number, word: string) => `${String(n)} ${word}${n === 1 ? '' : 's'}`;

/** How many files `git status` lists in the checkout `path`; 0 when it can't say. */
async function dirtyIn(run: Run, path: string): Promise<number> {
  const p = await run(path, ['status', '--porcelain=v1', '--untracked-files=all']);
  return p.code === 0 ? p.out.split('\n').filter(Boolean).length : 0;
}

/** How many other worktrees are looked at, and how many are named. */
const MAX_LOOKED = 20;
const MAX_NAMED = 3;

/**
 * The other worktrees of `repo` with changed files, the most first, each with the sentence that has
 * Claude point the session there. One a session of this root uses is that session's work: left out.
 */
async function elsewhere(root: string, s: string, repo: Repo, run: Run): Promise<PageNote[]> {
  const taken = new Set([repo.path, ...checkoutsHere(root).map((x) => x.path)]);
  const list = (await run(repo.path, ['worktree', 'list', '--porcelain'])).out.split('\n\n');
  const others = list
    .map((block) => ({
      path: /^worktree (.+)$/m.exec(block)?.[1] ?? '',
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1],
    }))
    .filter((x) => x.path && !taken.has(x.path) && isCheckout(x.path))
    .slice(0, MAX_LOOKED);
  const counted = await Promise.all(
    others.map(async (x) => ({ ...x, files: await dirtyIn(run, x.path) })),
  );
  return counted
    .filter((x) => x.files)
    .sort((a, b) => b.files - a.files)
    .slice(0, MAX_NAMED)
    .map(({ path, branch, files }) => ({
      repo: repo.name,
      text: `${repo.name}: another folder has ${plural(files, 'changed file')}: ${path}${branch ? ` (branch ${branch})` : ''}. To show that one here, paste this into Claude Code:`,
      paste: repointSentence(s, [[repo.name, path]]),
    }));
}

/**
 * Why `repo` has nothing to show against HEAD (`view` HEAD) or against its base branch (`mr`), and
 * what does; nothing when it has something there. `base`: its merge-base and that branch, or none.
 */
export async function whyEmpty(
  run: Run,
  at: { root: string; s: string; repo: Repo },
  view: 'HEAD' | 'mr',
  base: { rev: string; branch: string } | undefined,
): Promise<PageNote[]> {
  const { root, s, repo } = at;
  if (await dirtyIn(run, repo.path)) return [];
  const counted = base && (await run(repo.path, ['rev-list', '--count', `${base.rev}..HEAD`]));
  const commits = Number(counted?.out ?? 0);
  if (commits && view === 'mr') return [];
  const note = (text: string): PageNote => ({ repo: repo.name, text: `${repo.name}: ${text}` });
  if (commits)
    return [
      {
        ...note(`everything is committed: ${plural(commits, 'commit')} on this branch.`),
        view: 'mr',
      },
    ];
  const others = await elsewhere(root, s, repo, run);
  if (view === 'mr' && !base) return others; // why there is no base is said already
  const none =
    view === 'mr' && base
      ? `nothing on this branch yet that ${base.branch} does not have.`
      : 'nothing has changed yet. Each write there shows here as it lands.';
  return [note(none), ...others];
}

/** Whether a remote of the checkout `top` is the project at `web` under an alias of ~/.ssh/config. */
const isAliasOf = (top: string, web: string) =>
  (gitOut(top, ['remote', '-v']) ?? '')
    .split('\n')
    .some((line) => remoteWeb(line.split(/\s/)[1] ?? '') === web);

/**
 * `repo` read in the checkout around `path` from now on: a checkout of the same project that has
 * the commit the session's trees are checked at. Everything else of it stays. Throws what is wrong.
 */
function movedTo(repo: Repo, path: string): Repo {
  const top = gitOut(path, ['rev-parse', '--show-toplevel']);
  if (!top) throw new Error(`${path} is no git checkout`);
  const key = remoteKey(repo.web);
  if (!remotesFor(top, key).length && !isAliasOf(top, repo.web))
    throw new Error(`${top} is no checkout of ${key}`);
  if (!commitOf(top, repo.sha))
    throw new Error(
      `${top} does not have commit ${repo.sha.slice(0, SHORT_SHA)}, which the session's trees are checked at. Fetch it: ${inRepo(top, FETCH)}`,
    );
  return { ...repo, path: top };
}

/** The branch the checkout `path` is on, for `tw repoint`'s answer. */
export const branchAt = (path: string): string =>
  git(path, ['branch', '--show-current']).out.trim() || 'no branch';

/** `session` with each repo of `moves` (name → a path in its new checkout) moved there (`movedTo`). */
export function repointed(session: Session, moves: ReadonlyMap<string, string>): Session {
  for (const name of moves.keys())
    if (!session.repos.some((r) => r.name === name))
      throw new Error(
        `no repo ${name} in this session: ${session.repos.map((r) => r.name).join(', ')}`,
      );
  return {
    ...session,
    repos: session.repos.map((r) => {
      const path = moves.get(r.name);
      return path === undefined ? r : movedTo(r, path);
    }),
  };
}
