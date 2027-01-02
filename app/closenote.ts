/**
 * The comment Save, comment and close leaves on each of a session's issues: one that links the save,
 * changed at each later close, never a second. The prompt shows `ClosePlan`, the passkey signs it
 * (tw.ts `closeChallenge`), and `commentOn` posts that text with its two blanks filled in.
 */
import { basename } from 'node:path';
import { hostOf, pickHost, remoteWeb } from '../shared/host';
import { repoUrl, type HostKind, type OnHost } from '../shared/links';
import type { Session } from './session';
import { SESSIONS_DIR, timeOf } from './store';

type Hosts = Readonly<Record<string, HostKind>> | undefined;
/** What the prompt shows and the passkey signs: `text` with its blanks, the store, the issues. */
export interface ClosePlan {
  text: string;
  /** The store's web address. */
  store: string;
  issues: { ref: string; url: string; iid: number; repo: OnHost }[];
}
/** How an issue fared: `why` it has no comment, or null. */
interface Commented {
  ref: string;
  url: string;
  why: string | null;
}

/** What only the save tells. */
const BLANK = { TIME: '{time}', LINK: '{link}' } as const;
/** How long the prompt waits for a host to say whether a project is public: under Bun's 10 s. */
const VISIBILITY_MS = 5000;
const MINUTES_PER_HOUR = 60;

/** The hidden first line our comment on session `s` is known by, whichever computer wrote it. */
const markOf = (s: string) => `<!-- tree-web:session ${s} -->`;
const textOf = (s: string) =>
  `${markOf(s)}\n\nThe tree-web session **${s}** about this issue was saved on ${BLANK.TIME}: [open the save](${BLANK.LINK}). Only people with access to the session store can open it.`;

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The store's project on its host; a throw says why it has no address a comment could link to. */
function storeOn(url: string, hosts: Hosts): OnHost {
  const web = remoteWeb(url);
  if (web === null) throw new Error('the store has no web address to link to');
  return { web, host: pickHost(web, hosts) };
}

/** What a close of `s` would post where; a throw says why it can only save and close. */
export function closePlan(
  s: string,
  session: Session,
  { store, passkey, hosts }: { store: string | undefined; passkey: boolean; hosts: Hosts },
): ClosePlan {
  if (store === undefined) throw new Error('no store set: set one under Store (^B ?)');
  if (!passkey) throw new Error('it needs your passkey: set up Touch ID under Approvals');
  const { web } = storeOn(store, hosts);
  const issues = (session.issues ?? [session.issue]).flatMap(({ repo: name, iid, url }) => {
    const repo = session.repos.find((r) => r.name === name);
    return repo ? [{ ref: `${name}#${String(iid)}`, url, iid, repo }] : [];
  });
  if (!issues.length) throw new Error('the session has no issue');
  return { text: textOf(s), store: web, issues };
}

/** A plan as one string, from what the page posts or from the plan itself: equal when it is the same. */
export const shownAs = (text: unknown, store: unknown, issues: unknown) =>
  JSON.stringify([text, store, issues]);
export const planShown = (p: ClosePlan) =>
  shownAs(
    p.text,
    p.store,
    p.issues.map((i) => i.url),
  );

/** The plan for the prompt: whether anyone can read each issue, null when its host doesn't say in time. */
export async function planView({ text, store, issues }: ClosePlan) {
  const seen = issues.map(async ({ ref, url, repo }) => {
    const late = Bun.sleep(VISIBILITY_MS).then(() => null);
    const read = hostOf(repo)
      .isPublic()
      .catch(() => null);
    return { ref, url, public: await Promise.race([read, late]) };
  });
  return { text, store, issues: await Promise.all(seen) };
}

/** `2 January 2027, 10:30 (+07:00)`, in this machine's time zone. */
function timeText(ms: number): string {
  const at = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  const east = -at.getTimezoneOffset();
  const [hours, minutes] = [
    Math.floor(Math.abs(east) / MINUTES_PER_HOUR),
    Math.abs(east) % MINUTES_PER_HOUR,
  ];
  const day = at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const clock = `${two(at.getHours())}:${two(at.getMinutes())}`;
  return `${day}, ${clock} (${east < 0 ? '-' : '+'}${two(hours)}:${two(minutes)})`;
}

/**
 * Posts the signed plan on its issues, each by itself: `saved` is the save's folder, its store and a
 * commit there that holds it. Our comment is changed when there is one: it starts with the mark and the
 * login in use wrote it, so a copy of it by someone else stays. Never throws: the session is closed.
 */
export async function commentOn(
  s: string,
  plan: ClosePlan,
  saved: { dir: string; url: string; head: string },
  hosts: Hosts,
): Promise<Commented[]> {
  const stamp = basename(saved.dir);
  const body = () => {
    const path = `${saved.head}/${SESSIONS_DIR}/${s}/${stamp}`;
    return plan.text
      .replace(BLANK.TIME, () => timeText(timeOf(stamp)))
      .replace(BLANK.LINK, () => repoUrl(storeOn(saved.url, hosts), 'tree', path));
  };
  return Promise.all(
    plan.issues.map(async ({ ref, url, iid, repo }) => {
      try {
        const host = hostOf(repo);
        const own = await host.ownComment(iid, markOf(s));
        await (own === null
          ? host.comment({ kind: 'issue', n: iid }, body())
          : host.recomment(iid, own, body()));
        return { ref, url, why: null };
      } catch (err) {
        return { ref, url, why: reason(err) };
      }
    }),
  );
}
