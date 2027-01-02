/**
 * The merge and pull requests a session opened, as session.json keeps them (`requests`), and the
 * server's look at whether one was merged. Read-only: tree-web never merges.
 */
import { REQUEST_STATE, hostOf, type MergeRequest } from '../shared/host';
import { HOST, kindOf, numberIn, repoUrl, wordsOf, type OnHost } from '../shared/links';
import type { Repo, RequestRef, Session } from './session';
import { CHAT_KIND, FROM, MS_PER_MINUTE, REQUEST_NEWS, SHORT_SHA } from '../shared/wire';

const same = (a: RequestRef, b: { repo: string; n: number }) => a.repo === b.repo && a.n === b.n;

/** `list` with the request as the host has it now; `list` itself when that changes nothing. */
export function withRequest(
  list: readonly RequestRef[],
  repo: string,
  now: Pick<MergeRequest, 'n' | 'state' | 'merged'>,
): readonly RequestRef[] {
  const next: RequestRef = {
    repo,
    n: now.n,
    state: now.state,
    ...(now.merged === undefined ? {} : { merged: now.merged }),
  };
  const was = list.find((x) => same(x, next));
  if (was?.state === next.state && was.merged === next.merged) return list;
  return was ? list.map((x) => (x === was ? next : x)) : [...list, next];
}

/** `backend!14`, or `backend#14` on GitHub. */
const requestName = (repo: OnHost & { name: string }, n: number) =>
  `${repo.name}${wordsOf(repo).mark}${String(n)}`;

/** The requests of `session` as `tw brief` lists them. */
export const requestLines = (session: Session): string[] =>
  (session.requests ?? []).flatMap((r) => {
    const repo = session.repos.find((x) => x.name === r.repo);
    if (!repo) return [];
    const at = r.merged === undefined ? '' : ` as ${r.merged.slice(0, SHORT_SHA)}`;
    const url = repoUrl(repo, 'request', r.n);
    return [`${requestName(repo, r.n)} · ${wordsOf(repo).short} ${r.state}${at} · ${url}`];
  });

/** What comes after a merge: the deploy when the repo has a dev URL, else what still waits. */
export function afterMerge(
  s: string,
  session: Session,
  repo: string,
  n: number,
  deploys: boolean,
): string {
  const merged = session.requests?.find((x) => same(x, { repo, n }))?.merged;
  if (deploys && merged !== undefined) return `tw deploy ${s} --app ${repo}=${merged} --detach`;
  const waits = (session.requests ?? []).filter((x) => x.state === REQUEST_STATE.OPEN);
  return waits.length
    ? `tw brief ${s} (still open: ${waits.map((x) => `${x.repo} ${String(x.n)}`).join(', ')})`
    : `tw send ${s} "Merged. Nothing here waits any more: close this session when you like (^B s, then x)."`;
}

/** What comes after the host's other news (`REQUEST_NEWS`) of request `n` of `repo`. */
export function afterNews(s: string, session: Session, name: string, n: number, state: unknown) {
  const repo = session.repos.find((x) => x.name === name);
  if (!repo) return;
  const url = repoUrl(repo, 'request', n);
  const { short } = wordsOf(repo);
  if (state === REQUEST_NEWS.CLOSED)
    return `tw question ${s} "${short} ${requestName(repo, n)} was closed without a merge: what now?" with the --option ways on that you see, and a --context`;
  if (state === REQUEST_NEWS.GREEN)
    return `nothing to do for ${url}: the page told the user that it is theirs to merge; its merge comes here by itself`;
  const look =
    kindOf(repo) === HOST.GITHUB
      ? `gh pr checks ${String(n)} --repo ${repo.web}`
      : `glab ci status, for ${url}`;
  return `${look}; read why it is red and repair it in the worktree; a push needs its own approval`;
}

/** A request counts as the session's when Claude posts its link this soon after it was opened. */
const FRESH_MINUTES = 60;
const FRESH_MS = FRESH_MINUTES * MS_PER_MINUTE;
const LINK = /https?:\/\/[^\s<>()[\]"'`]+/g;
type Line = Record<string, unknown>;
interface Linked {
  repo: Repo;
  n: number;
  /** When Claude first posted its link. */
  at: number;
}

/** The requests of the session's own repos whose link is in Claude's chat `lines`. */
function linkedIn(session: Session, lines: readonly Line[]): Linked[] {
  const found = new Map<string, Linked>();
  for (const e of lines) {
    if (e.from !== FROM.CLAUDE || e.kind !== CHAT_KIND.TEXT || typeof e.text !== 'string') continue;
    for (const [link] of e.text.matchAll(LINK))
      for (const repo of session.repos) {
        const n = numberIn(repo, 'request', link.replace(/[.,;:!?*_]+$/, ''));
        const key = `${repo.name} ${String(n)}`;
        if (n !== null && !found.has(key))
          found.set(key, { repo, n, at: Date.parse(String(e.ts)) });
      }
  }
  return [...found.values()];
}

/** A check's name as the chat shows it: a short plain one, since the host's text is not checked. */
const CHECK_NAME = /^[\w ./():-]{1,40}$/;

/** What `tell` gets: the request as the host has it now, and what of it is news. */
export interface News {
  repo: string;
  now: MergeRequest;
  /** The session has it on record only from now on. */
  found: boolean;
  checks?: { state: typeof REQUEST_NEWS.RED | typeof REQUEST_NEWS.GREEN; check?: string };
}

/** The news in the checks of `now`, when chat `lines` have not told it of that commit yet. */
async function checksOf(
  repo: Repo,
  now: MergeRequest,
  lines: readonly Line[],
): Promise<News['checks']> {
  if (now.state !== REQUEST_STATE.OPEN || now.head === undefined) return;
  const told = (state: string) =>
    lines.some(
      (e) =>
        e.from === FROM.CHAIN &&
        e.kind === CHAT_KIND.REQUEST &&
        e.repo === repo.name &&
        e.n === now.n &&
        e.state === state &&
        e.commit === now.head,
    );
  if (told(REQUEST_NEWS.GREEN)) return;
  const { red, green } = await hostOf(repo).checks(now.n, now.head);
  if (green) return { state: REQUEST_NEWS.GREEN };
  if (red === undefined || told(REQUEST_NEWS.RED)) return;
  return { state: REQUEST_NEWS.RED, ...(CHECK_NAME.test(red) ? { check: red } : {}) };
}

/** The requests to ask about: those on record that are open, and those only Claude's `lines` name. */
function askable(
  session: Session,
  lines: readonly Line[],
): (Omit<Linked, 'at'> & { at?: number })[] {
  const known = session.requests ?? [];
  const kept = known.flatMap((r) => {
    const repo = session.repos.find((x) => x.name === r.repo);
    return repo && r.state === REQUEST_STATE.OPEN ? [{ repo, n: r.n }] : [];
  });
  const isKnown = (x: Linked) => known.some((r) => same(r, { repo: x.repo.name, n: x.n }));
  return [...kept, ...linkedIn(session, lines).filter((x) => !isKnown(x))];
}

/** Whether `now` was opened too long before `at`, its link's time, to be this session's. */
const isStranger = (now: MergeRequest, at: number) =>
  now.created === undefined || at - Date.parse(now.created) >= FRESH_MS;

/**
 * Reads each open request of the open `sessions`, those on record and those Claude posted the link of,
 * and hands on what the host says. One that can't be read (offline, no login) is skipped without a
 * word: the next look tells. `strangers` keeps those that are not their session's: asked about once.
 */
export async function lookAtRequests(
  sessions: ReadonlyMap<string, Session>,
  linesOf: (s: string) => readonly Line[],
  strangers: Set<string>,
  tell: (s: string, news: News) => void,
): Promise<void> {
  for (const [s, session] of sessions) {
    if (session.closed !== undefined) continue;
    const lines = linesOf(s);
    for (const { repo, n, at } of askable(session, lines)) {
      const name = `${s} ${repo.name} ${String(n)}`;
      if (strangers.has(name)) continue;
      const now = await hostOf(repo)
        .request(n)
        .catch(() => null);
      if (!now) continue;
      if (at !== undefined && isStranger(now, at)) {
        strangers.add(name);
        continue;
      }
      const checks = await checksOf(repo, now, lines).catch(() => undefined);
      tell(s, { repo: repo.name, now, found: at !== undefined, ...(checks ? { checks } : {}) });
    }
  }
}
