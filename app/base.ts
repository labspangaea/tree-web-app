/** What a repo's work is compared with, read from git alone. */
import { git, gitOut } from '../shared/git';
import { noBaseOf, noRequestBase, type RepoNote } from './reponotes';
import type { Repo } from './session';

const REMOTE_REFS = 'refs/remotes/';
/** For each git call that prints a diff: no program of the user's git settings makes or changes it. */
export const DIFF_OPTIONS = ['--no-color', '--no-ext-diff', '--no-textconv'];

/** What git prints in `repo`; a throw with its words when it fails, unless `no` is its exit code for "none". */
export function gitSays(repo: string, args: string[], no = 0, stdin?: string): string {
  const p = git(repo, args, stdin);
  if (p.code !== 0 && p.code !== no)
    throw new Error(p.err || `git ${args[0] ?? ''}: exit ${String(p.code)}`);
  return p.out;
}

/** The branches of `repo`'s remotes here, as `origin/<branch>`, and the default one. */
function remoteBranches(repo: Repo): { branches: string[]; head?: string | undefined } {
  const known = gitSays(repo.path, ['for-each-ref', '--format=%(refname) %(symref)', REMOTE_REFS])
    .split('\n')
    .filter(Boolean)
    .map((l) => l.replaceAll(REMOTE_REFS, '').split(' '));
  const branches = known.flatMap(([name, target]) => (name && !target ? [name] : []));
  const head = known.find(([name]) => name === 'origin/HEAD')?.[1];
  return { branches, head };
}

/**
 * The branch a repo's MR goes into, as `origin/<branch>`: the remote branch the session pinned the
 * repo to; else (pinned at a sha, or that branch is gone) the remote's default branch, or its only
 * one here. Null when none of them is known. It is never `to`, the one that is pushed to, and `here`, the
 * one checked out, only when it is the default one.
 */
function mrBase(repo: Repo, { here, to }: { here?: string; to?: string } = {}): string | null {
  const ref = repo.ref.replace(REMOTE_REFS, '');
  const { branches, head } = remoteBranches(repo);
  if (ref !== here && ref !== to && branches.includes(ref)) return ref;
  if (head && branches.includes(head)) return head;
  const origin = branches.filter((b) => b.startsWith('origin/') && b !== (to ?? here));
  return origin.length === 1 ? (origin[0] ?? null) : null;
}

/** What to compare a repo's work tree with: `rev`, and for `mr` the branch it comes from. */
type Base = { rev: string; branch?: string } | { problem: RepoNote };

/** HEAD, or for `mr` the merge-base of HEAD and the repo's own `mrBase`. Throws what git says when it can't read it. */
export function baseOf(repo: Repo, base: 'HEAD' | 'mr'): Base {
  if (base === 'HEAD') return { rev: 'HEAD' };
  const branch = mrBase(repo);
  const rev = branch && gitSays(repo.path, ['merge-base', 'HEAD', branch], 1).trim();
  return rev ? { rev, branch } : { problem: noBaseOf(repo, branch) };
}
/** Where a commit is to go: the branch it is pushed to, and the one its request goes into. */
export interface Going {
  to?: string | undefined;
  into?: string | undefined;
}
/**
 * The commit that `commit` of `repo` is compared with before a request to merge it: its merge-base with
 * the branch the request goes into (`into`, else `mrBase`). Never the branch it is pushed to, nor the one
 * checked out unless that is the default one: with those, only what came after the last push would count.
 */
export function requestBase(
  repo: Repo,
  commit: string,
  { to, into }: Going = {},
): { rev: string; branch: string } | { problem: RepoNote } {
  const here = gitOut(repo.path, ['symbolic-ref', '--short', 'HEAD']);
  const own = {
    ...(here ? { here: `origin/${here}` } : {}),
    ...(to ? { to: `origin/${to}` } : {}),
  };
  const { branches, head } = remoteBranches(repo);
  // A push to the default branch is the user's own, whatever has the commit or is asked beside it. Which one
  // that is may not be known here: then it can be the one the session is pinned to.
  const isDefault = head !== undefined && head === own.to;
  const mayBe = head === undefined && own.to === repo.ref.replace(REMOTE_REFS, '');
  if (isDefault || mayBe) return { problem: noRequestBase(repo, { branch: null, isDefault }) };
  const branch = into === undefined ? mrBase(repo, own) : `origin/${into}`;
  const isHere = branch !== null && branches.includes(branch);
  const rev = isHere && gitSays(repo.path, ['merge-base', commit, branch], 1).trim();
  if (rev) return { rev, branch };
  return {
    problem: noRequestBase(repo, { branch: isHere ? branch : null, into, isDefault: false }),
  };
}
