/**
 * Where a session repo's code is on this machine, and what to say once its folder is gone
 * (a worktree removed after its MR merged failed every decide, ❓ preview and tree
 * with Bun's raw spawn error, and nothing said why). `isCheckout` (git.ts) alone decides whether a repo's
 * folder can be used, and `goneText` alone words what to do, for the CLI, the chains and the page:
 *
 *   - reading code at the pinned sha (`codeAt`: a tree, a decide, a ❓'s preview; `codeFolder`: the
 *     shas in a text) goes on in another session's checkout of the same project that has the
 *     commit (`checkoutWith`), since the code at a commit is the same everywhere. It says where it
 *     read, and only reads: nothing is fetched or written there, nor in session.json. Only the
 *     sessions in the same root are looked at, so a session of the other profile never
 *     stands in: work and personal stay apart here as everywhere;
 *   - work in the folder itself (`needFolders`: run, ladder, deploy, changes) stops before it
 *     starts.
 *
 * Nothing is remembered between calls, so a folder put back works at once. store.ts's resume looks
 * for a project's checkouts with the same parts (`checkoutsHere`, `remotesFor`).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git, gitOut, isCheckout } from '../shared/git';
import { SESSION_SCHEMA, type Repo, type Session } from './session';
import { mustShape } from '../shared/shape';
import type { RepoAt } from './tree';
import { profileAt, shellWord } from '../shared/verbs';
import { SESSION_ID, SHORT_SHA } from '../shared/wire';
import { agentCommand } from './launcher';
import { ANY_CHECKOUT, BY_COMMAND, withCommand } from './paste';

/** The commit `ref` names in the checkout `path`, or '' when it names none there. */
export const commitOf = (path: string, ref: string): string =>
  ref.startsWith('-')
    ? ''
    : git(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).out.trim();

/** `git show <sha>:<file>`, null when the file is not there. */
export function gitShow(path: string, sha: string, file: string): string | null {
  const p = git(path, ['show', `${sha}:${file}`]);
  return p.code === 0 ? p.out : null;
}

// ---- a project's checkouts on this machine --------------------------------------------------

/**
 * A remote URL as one key for every way of writing it: `git@host:path`, `ssh://user@host/path` and
 * `https://user:token@host/path` are all `host/path` (lower-case host, no `.git`), a path or
 * `file://` URL its absolute path.
 */
export function remoteKey(url: string): string {
  const u = url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  let m = /^[a-z][\w+.-]*:\/\/(?:[^@/]*@)?([^/:@]+)(?::\d+)?\/(.+)$/i.exec(u);
  if (m) return `${(m[1] ?? '').toLowerCase()}/${m[2] ?? ''}`;
  m = /^(?:[^@/:]+@)?([^/:@]+):(?!\/\/)(.+)$/.exec(u);
  if (m) return `${(m[1] ?? '').toLowerCase()}/${(m[2] ?? '').replace(/^\/+/, '')}`;
  return resolve(u.replace(/^file:\/\//i, ''));
}

/** The remotes of the checkout at `path` whose URL is `key`'s (`remoteKey`), by name. */
export function remotesFor(path: string, key: string): string[] {
  const names = gitOut(path, ['remote'])?.split('\n').filter(Boolean) ?? [];
  return names.filter((n) => {
    const url = gitOut(path, ['remote', 'get-url', n]);
    return url !== null && remoteKey(url) === key;
  });
}

/** A session repo's checkout: its folder, the repo's name and the session. */
interface Checkout {
  name: string;
  path: string;
  s: string;
}

/**
 * Every session repo's checkout in `root` that is still there (closed sessions' too), by its path,
 * then by session: the places a resume and `checkoutWith` look. `root` is one profile's, so
 * the other profile's checkouts are never among them.
 */
export function checkoutsHere(root: string): Checkout[] {
  const dirs = existsSync(root) ? readdirSync(root, { withFileTypes: true }) : [];
  return dirs
    .filter((d) => d.isDirectory() && SESSION_ID.test(d.name))
    .flatMap((d) => {
      try {
        const file = join(root, d.name, 'session.json');
        const session = mustShape(file, JSON.parse(readFileSync(file, 'utf8')), SESSION_SCHEMA);
        return session.repos.map((r) => ({ name: r.name, path: r.path, s: d.name }));
      } catch {
        return []; // no session, or one this version can't read
      }
    })
    .filter((x) => isCheckout(x.path))
    .sort((a, b) => a.path.localeCompare(b.path) || a.s.localeCompare(b.s));
}

/** Whether git may fetch an object of `path` by itself when it reads it (a partial clone). */
const fetchesAlone = (path: string) =>
  gitOut(path, ['config', '--get-regexp', String.raw`^remote\..*\.promisor$`]) !== null;

/**
 * Another checkout on this machine to read `repo`'s code in: the first of `checkoutsHere` whose
 * `origin` is the same project (what `new-session` pins from, so `goneText`'s command keeps the
 * project) and that has the pinned commit. A closed session's counts: the code at a commit is the
 * same there, and a finished session's checkout is often the one still around. A partial clone does
 * not: reading one can fetch.
 */
function checkoutWith(root: string, repo: Repo): Checkout | undefined {
  const key = remoteKey(repo.web);
  const seen = new Set<string>();
  return checkoutsHere(root).find((x) => {
    if (seen.has(x.path)) return false;
    seen.add(x.path);
    return (
      remotesFor(x.path, key).includes('origin') &&
      !fetchesAlone(x.path) &&
      git(x.path, ['cat-file', '-e', `${repo.sha}^{commit}`]).code === 0
    );
  });
}

// ---- what to say ----------------------------------------------------------------------------

/** A session repo's folder is gone and nothing stands in for it; the message says what to do. */
export class FolderGoneError extends Error {}

const isGone = (repo: Repo) =>
  `${repo.path} is ${existsSync(repo.path) ? 'no git checkout' : 'not there'} any more`;
const shortSha = (repo: Repo) => repo.sha.slice(0, SHORT_SHA);

/**
 * What to say about the session's repos whose folder is gone, or null when each is there. One
 * sentence per repo (its path, and the checkout that has its commit when there is one), what to do,
 * then on the last line the agent's command that points the session elsewhere: `tw repoint` with each
 * of them, which keeps everything else. The page shows a sentence for it (paste.ts `splitCommand`).
 */
export function goneText(root: string, s: string, session: Session): string | null {
  const gone = new Map(
    session.repos
      .filter((r) => !isCheckout(r.path))
      .map((r) => [r.name, { repo: r, found: checkoutWith(root, r) }]),
  );
  if (!gone.size) return null;
  const profile = profileAt(root);
  const others = profile ? `session of profile ${profile}` : 'session here';
  const said = [...gone.values()].map(({ repo, found }) =>
    found
      ? `${repo.name}: ${isGone(repo)}; ${found.path} (session ${found.s}) has its commit ${shortSha(repo)}`
      : `${repo.name}: ${isGone(repo)}, and no other ${others} has a checkout of ${remoteKey(repo.web)} with ${shortSha(repo)}`,
  );
  const fill = [...gone.values()].some((x) => !x.found)
    ? ` (write the checkout's path for ${ANY_CHECKOUT})`
    : '';
  const todo = `Put the folder back, or point session ${s} at another checkout ${BY_COMMAND}, which keeps everything else${fill}:`;
  const command = [
    agentCommand(root),
    'repoint',
    s,
    ...[...gone.values()].flatMap(({ repo, found }) => [
      shellWord(repo.name),
      shellWord(found?.path ?? ANY_CHECKOUT),
    ]),
  ].join(' ');
  return withCommand(`${said.join('; ')}. ${todo}`, command);
}

/**
 * For work in the folder itself (a step, a fetch, the uncommitted changes): throws `goneText` when
 * one of `repos` (session repos) is gone. No other checkout will do: the work needs these files.
 */
export function needFolders(
  root: string,
  s: string,
  session: Session,
  repos: readonly Repo[] = session.repos,
): void {
  if (repos.every((r) => isCheckout(r.path))) return;
  const said = goneText(root, s, session);
  if (said !== null) throw new FolderGoneError(said);
}

// ---- reading code at the pinned sha ---------------------------------------------------------

/** The folder to read `repo`'s commits in: its own, else `checkoutWith`'s, else undefined. */
export const codeFolder = (root: string, repo: Repo): string | undefined =>
  isCheckout(repo.path) ? repo.path : checkoutWith(root, repo)?.path;

/** A session's repos for tree.ts's `validate`, and where they were read when not in their folder. */
export interface CodeAt {
  repos: Record<string, RepoAt>;
  /** One line per repo read in another checkout so far: which folder is gone, where it read. */
  elsewhere: string[];
}

/** How a file at a sha is read in the checkout at `path`: `gitShow`, or the server's cached one. */
export type Show = (path: string, sha: string, file: string) => string | null;

/**
 * Each session repo at its pinned sha. A repo is looked for only when a file of it is read, so a
 * repo that is gone stops nothing that does not cite it: then its code comes from another checkout
 * (`checkoutWith`, noted in `elsewhere`), and with none the read throws `goneText`
 * (FolderGoneError). "Not there" (null) is always git's answer, never a missing folder's: one that
 * goes while it is read is looked for again.
 */
export function codeAt(root: string, s: string, session: Session, show: Show = gitShow): CodeAt {
  const elsewhere: string[] = [];
  const reader = (repo: Repo): RepoAt => {
    let found: Checkout | undefined;
    let none: FolderGoneError | undefined;
    const folder = (): string => {
      if (isCheckout(repo.path)) return repo.path;
      if (found && isCheckout(found.path)) return found.path;
      if (none) throw none; // looked for once: every tree pane may ask
      found = checkoutWith(root, repo);
      if (!found) {
        none = new FolderGoneError(goneText(root, s, session) ?? isGone(repo));
        throw none;
      }
      elsewhere.push(
        `${repo.name}: ${isGone(repo)}, so its code at ${shortSha(repo)} was read in ${found.path} (session ${found.s})`,
      );
      return found.path;
    };
    const read = (file: string): string | null => {
      const path = folder();
      const text = show(path, repo.sha, file);
      return text === null && !isCheckout(path) ? read(file) : text;
    };
    return { sha: repo.sha, gitShow: read };
  };
  return { repos: Object.fromEntries(session.repos.map((r) => [r.name, reader(r)])), elsewhere };
}
