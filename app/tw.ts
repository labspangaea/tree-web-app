#!/usr/bin/env bun
/**
 * The tree-web app: its server, and the commands that are its own (`main`). It alone reads and writes
 * the session files. `tw` (tw-cli.ts) asks it for all else over HTTP (contract.ts), and starts this
 * program for those. Named after tmux: a session is one issue, a window one topic, a
 * pane one view, addressed as `<s>:<n>.<pane>` (e.g. `fe-16:1.ui-tree`). Every verb that runs a
 * chain prints the run record as JSON on stdout (without `input`, which the agent supplied, and
 * with `needs_summary`: whether the agent must summarize it, see `needsSummary`; a run that needs
 * none prints without its log's `tail`) and exits 1 when the run is ✗. The record is also saved,
 * whole, as <root>/<s>/runs/<id>.json and announced in <root>/<s>/chat.jsonl, where the page picks
 * it up. A chain saves its record as `state: running` before its steps run, so the page shows its
 * window as busy, and as `done` at the end; the server serves a running record whose process is
 * gone as `lost`.
 *
 * The agent's Monitor runs `tw watch`, which prints each page message (a `from: 'user'` line of
 * chat.jsonl); the server then acks it `delivered`. A chain run with `--re <msg>` acks that page message itself:
 * `working` when it starts, and `done` with its run (the record's `answered`) when it ends needing
 * no summary and is what the message asked for (a run or ladder for a page Run, a decide for an
 * answer in words). Otherwise the agent answers it, with `summarize --re` or `send --re`.
 *
 * verbs.ts has every verb and flag: `tw --help` and `tw <verb> --help` print them.
 *
 * `tw` is the launcher in the skill's folder (`bun --no-env-file tw-cli.ts`). Every command runs in a
 * profile, work or personal (`profileOf`): TREE_WEB_PROFILE, else the folder name of
 * CLAUDE_CONFIG_DIR (.claude-work, .claude-personal), else work. Each has its own <root> =
 * ~/.cache/tree-web/<profile> (TREE_WEB_ROOT replaces it whole), its own port, 4317
 * for work and 4327 for personal (TREE_WEB_PORT; 0 = any free port, for tests), and so its own
 * server, passkey, paired phones and page. The server binds 127.0.0.1, checks Host and the page's token on every request (access.ts
 * says how a browser gets it) and Origin on every POST,
 * watches <root> and the sessions' repos, and pushes SSE; it never runs a step (a page `run` only
 * lands in chat.jsonl, and the agent runs `tw run` in its terminal). Phone mode adds two listeners
 * on the LAN, and only while a pairing code is live (`tw pair`, or Pair a phone on the page) or a
 * phone is paired: https on 4318, personal's 4328 (TREE_WEB_LAN_PORT), for paired phones at
 * https://<host>.local (TREE_WEB_HOST), and http on 4319, personal's 4329 (TREE_WEB_SETUP_PORT),
 * which serves only the certificate authority to install (see `startServer`). `run` needs
 * `bun --no-env-file`: plain `bun` loads the .env of the CURRENT directory into this process and
 * the step would inherit it. TREE_WEB_GLAB and TREE_WEB_GH
 * replace `glab` and `gh` (tests use stubs); host.ts says which a repo gets.
 *
 * Every text going into the agent (page messages, issue text, a run's tail and failure names,
 * changed paths) and every text it puts out (send, summarize, split-window panes, tree renders)
 * passes the guard first (guard.ts: normalize, decode, redact; judge.py: DeepTeam on DeepEval,
 * judged by Claude through `claude -p`). Only redacted text is written; a held page message
 * reaches the chat as `kind: 'held'` with no text, a held part of a chain's output is a marker,
 * and a held outgoing text is not written (the verb exits 1). If the guard can't run, it holds:
 * it fails closed. Each guard is a `guard` run record. TREE_WEB_JUDGE and TREE_WEB_GITLEAKS
 * replace judge.py and gitleaks (tests use stubs). `tw watch` hands the agent page lines as the
 * server wrote them, already guarded; a chain's ack note is code's text, from checked values.
 * Only the page turns a session's judge off (`guard` in session.json, with the user's
 * passkey), and it stays off until turned on, on the page or with `tw guard <s> --on`: no verb
 * turns it off, since the agent runs this CLI. Off skips the judge alone; redaction and code's
 * holds still run, and each guard run record says `judge: 'off'`.
 *
 * A session repo's folder can go (a worktree removed after its merge): checkout.ts says which and
 * what to paste. The verbs that read code at the pinned sha (split-window's trees, decide, tree, mr,
 * a ❓'s preview) go on in another session's checkout of the project; run, ladder, deploy and changes
 * stop before they start. A folder put back works at once, in the server too.
 *
 * Bun's fs.watch on macOS drops events (of a burst it reports one path, often a temp file's), so
 * an event is only a trigger: the server then re-reads <root> (a stat walk) or the repo
 * (`git status`, then the files whose stat changed), and also does both every 2 s.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  watch,
  writeFileSync,
  type FSWatcher,
  type Stats,
} from 'node:fs';
import {
  X509Certificate,
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import { hostname, networkInterfaces } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import Joi from '../shared/vendor/joi';
import { setAside } from './aside';
import {
  askFirst,
  confirmSteps,
  confirmText,
  mayRun,
  toConfirm,
  trustSteps,
  waitsForUser,
} from './steps';
import {
  ENTER_CSP,
  ENTER_PATH,
  LINK_MINUTES,
  csp,
  enterHtml,
  notLetIn,
  agentDoor,
  agentKey,
  isProof,
  newLink,
  pageToken,
  privateRoot,
  proofOf,
  redeemLink,
  subCookie,
} from './access';
import {
  AGENT_HEADER,
  CODE,
  CONTRACT,
  MAX_FAILED_CHARS,
  MAX_JSON,
  SHA,
  WAIT_S,
  agentProof,
  answerSignature,
  bodyHash,
  codeOf,
  contractMisfit,
  SECRET,
  newSecret,
  pickContract,
  sameSecret,
  TO_WRITE,
  type CollectEnd,
  type DeployApp,
  type DeployEnd,
  type Follow,
  type Followed,
  type ImageEnd,
  type PageEvent,
  type Place,
  pastTheProxy,
  type Material,
} from '../shared/contract';
import { closePlan, commentOn, planShown, planView, shownAs, type ClosePlan } from './closenote';
import { configFile, jiraOf, readConfig, setConfig, type Config } from './config';
import {
  MAX_IMAGE,
  REQUEST_STATE,
  hostOf,
  pickHost,
  remoteWeb,
  type Comment,
  type Host,
  type Issue,
  type MergeRequest,
} from '../shared/host';
import {
  HOST,
  ambiguousRefs,
  kindByName,
  kindOf as hostKind,
  numberIn,
  projectOf,
  repoUrl,
  wordsOf,
  type OnHost,
} from '../shared/links';
import {
  ACTIONS_SCHEMA,
  obeyed,
  checkPlanned,
  repoFor,
  sayActions,
  sayCommand,
  sayWords,
  type Action,
  requestIn,
  type Did,
  type Step,
} from '../shared/actions';
import {
  afterMerge,
  afterNews,
  lookAtRequests,
  requestLines,
  withRequest,
  type News,
} from './requests';
import {
  LEVEL,
  extractFailures,
  runChain,
  pipe,
  runId,
  stripAnsi,
  summarizeLog,
  worst,
  type Failure,
  type Level,
  type Result,
  type RunRecord,
  type Steps,
} from './chain';
import {
  FolderGoneError,
  codeAt,
  codeFolder,
  commitOf,
  gitShow,
  goneText,
  needFolders,
  type CodeAt,
  type Show,
} from './checkout';
import { GIT_ENV, git, gitOut, isCheckout, viaFile } from '../shared/git';
import { DIFF_OPTIONS, baseOf, gitSays, requestBase, type Going } from './base';
import { EDITING_MS, fileState, parseUnifiedDiff, type FileTrack, type ParsedDiff } from './diff';
import {
  RED_END,
  changesOf,
  judged,
  keptTests,
  namesOf,
  nothingIn,
  olderOf,
  olderText,
  provedOf,
  readWork,
  redResult,
  type Judged,
  type OlderChange,
  type RedChange,
  type RedTest,
} from './red';
import { renderTree } from './render';
import {
  PROFILE_PORTS,
  profileOf,
  CONFIG_USAGE,
  DECIDE_USAGE,
  MINUTES_USAGE,
  PRIORITIES,
  PRIORITY,
  UsageError,
  helpText,
  isProfileRoot,
  isVerb,
  minutesFlag,
  parseArgs,
  rootsBase,
  shellWord,
  type Priority,
} from '../shared/verbs';
import { imageStem, letterDigest } from './digest';
import { imageKind, type ImageKind } from '../shared/images';
import {
  JUDGE_CHARS,
  defaultDeps,
  guardTexts,
  normalize,
  guardSelftest,
  installJudge,
  redactAll,
  redactFast,
  missingTools,
  type Direction,
  type GuardResult,
} from './guard';
import { startError } from '../shared/tools';
import { judgeSaid, resumeSays, saveSays, whatNext } from './hints';
import {
  ASSERTION_SCHEMA,
  ES256,
  REGISTRATION_SCHEMA,
  RP_ID,
  SHA256_BYTES,
  hasPasskey,
  loadPasskey,
  loadPasskeys,
  newChallenge,
  passkeysFile,
  verifyAssertion,
  verifyRegistration,
  type Assertion,
  type Expected,
  type Passkey,
  type StoredPasskey,
} from './passkey';
import { qrSvg, qrTerminal } from './qr';
import type { ActiveSession, Asked } from '../shared/question';
import type { RedEnd, RedPlan } from '../shared/red';
import {
  ANSWERS,
  addFeedback,
  OTHER_VERB,
  isSetState,
  lessonHint,
  logCommand,
  mayPropose,
  proposed,
  runLessons,
  setLesson,
  toFile,
  whyPrivate,
} from './lessons';
import { withLock, withLongLock } from './lock';
import {
  branchAt,
  repointed,
  troubleOf,
  whyEmpty,
  forPage,
  type PageNote,
  type RepoNote,
} from './reponotes';
import { agentCommand, appCommand, ownHelp, sayRunnable, upCommand } from './launcher';
import { heldNames, PROGRESS_FILE } from './savename';
import { isLimitedTo, makeAuthority, makeHostCert } from './tls';
import {
  altText,
  firstChange,
  imagesIn,
  localLinks,
  swapImages,
  unwrittenIn,
  wrongUpload,
} from './mrtext';
import { field, isObject, isOneOf, isString } from '../shared/narrow';
import { STRING_MAP_SCHEMA, TEXT, mustShape, shaped } from '../shared/shape';
import {
  PATCH_FIELDS,
  QUESTIONS,
  allNodes,
  decide,
  drawable,
  nodeTexts,
  renderAscii,
  renderHtml,
  treeSchema,
  validate,
  type RepoAt,
  type Tree,
  type Validated,
  withOption,
  withQuestion,
  type Patch,
} from './tree';
import {
  ACK,
  ANSWER,
  ASK_STATE,
  ASSET_NAME,
  CHAT_FILE,
  CHAT_KIND,
  FROM,
  GUARD_MODE,
  HTTP,
  KIB,
  MAX_BODY,
  MAX_SHAS,
  MS_PER_MINUTE,
  MS_PER_SECOND,
  MSG_ID,
  MSG_STATE,
  PAGE_META,
  PANE_FILE,
  PROFILE,
  PROFILES,
  PROGRESS,
  REQUEST_NEWS,
  RUN_ID,
  SECONDS_PER_DAY,
  SECONDS_PER_MINUTE,
  SESSION_ID,
  SHORT_SHA,
  SURE_SHA,
  SOURCE,
  WINDOW_DIR,
  assetUrl,
  jiraPattern,
  jiraUrl,
  type GuardMode,
  type MsgState,
  type Profile,
  isQuestionsPane,
} from '../shared/wire';
import { asRequest, blocked, metOutage, nextStep, outageOf } from './outage';
import { mayAskAgain, waitingIn } from './waiting';
import {
  beat,
  forgetBeat,
  HEARTBEAT_MS,
  isWatched,
  unwatched,
  watchCommand,
  WATCHING_DIR,
} from './watching';
import {
  lineFields,
  liveTracker,
  newestStep,
  stepsOf,
  type LiveAnswer,
  type LiveReport,
} from './live';
import {
  findItem,
  PROGRESS_DROP,
  PROGRESS_WORDS,
  progressHint,
  progressLine,
  progressList,
  readProgress,
  withItem,
} from './progress';
import {
  ahead,
  aheadDo,
  aheadLines,
  allTemplates,
  readTemplate,
  templateList,
  templateText,
  TEMPLATES_DIR,
  withRoute,
  type Template,
} from './templates';
import { heldNameFiles, isHeldMarker } from './chatline';
import {
  PICKED_BY,
  STORE_BY,
  onlyHere,
  printHere,
  STORE_FILE,
  WHY,
  findSession,
  fetchStore,
  heldInSave,
  readStore,
  refusePublic,
  repoStates,
  resumeHeld,
  runGit,
  setStore,
  storeResume,
  storeSave,
  storeSessions,
  storeState,
  storeUrl,
  uncheckSession,
  withFolderLock,
  withStoreLock,
  type GitRunner,
  type StoreResumeOptions,
} from './store';
import {
  REPO_SCHEMA,
  STEP_DEF_SCHEMA,
  GUARD_MODES,
  SESSION_SCHEMA,
  type Repo,
  type Session,
  type SessionGuard,
  type StepDef,
} from './session';

// ---- the trust boundary: every id and path from the page or the CLI matches one of these ----

/** A window (`1-plan`) or a pane in it (`1-plan/2-ui-tree.tree.json`), relative to the session. */
const PANE_PATH = /^\d+-[\w-]+(\/\d+-[\w-]+\.(tree\.json|md|log))?$/;
/** A run record's path under <root>, as `scanRoot` lists it. */
const RUN_PATH = /^[a-z0-9-]+\/runs\/\d{8}-\d{6}-[0-9a-f]{4}\.json$/;
const QUESTION_ID = /^q[1-9]\d*$/;
/** A pane of the session's own windows, for `--tree` and `--pin`: `<window n>.<pane>`. */
const LOCAL_PANE_REF = /^(\d+)\.([\w-]+)$/;
/** Repo names, option and node ids (tree.ts's slug). */
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
/** Window, pane and step names. */
const NAME = /^[\w-]+$/;
/** An option's id. */
const OPTION_ID = /^[a-z0-9][a-z0-9-]*$/;
const WINDOW_REF = /^([a-z0-9-]+):(\d+)$/;
const PANE_REF = /^([a-z0-9-]+):(\d+)\.([\w-]+?)(?:\.(?:tree\.json|md|log))?$/;
const ISSUE_REF = /^([a-z0-9][a-z0-9-]*)#([1-9]\d*)$/;
/** A changed file asked for by the page: relative to the repo, no `..` segment. */
const REL_PATH = /^(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))[^\0\r\n]+$/;

// ---- units and limits -----------------------------------------------------------------------

const MIB = KIB * KIB;
/** A file only its owner may read or write (0600): a key, a token, a secret's hash. */
const OWNER_ONLY = 0o600;
/** The highest TCP port. */
/** In an ISO time (`2026-12-04T10:20:30.000Z`): where the clock starts, minutes and seconds end. */
const ISO_AT = { TIME: 11, MINUTE_END: 16, SECOND_END: 19 } as const;

/** The contract versions the server speaks with the agent part, one per major. */
const SERVES = [CONTRACT];
/** The contract that has `tw red`. */
const WITH_RED = ['1.1'];
/** Error `err` for a plugin that speaks `contract`: one from before `tw red` can't run what it names. */
function forOlder(contract: string | null, err: unknown): unknown {
  if (
    err instanceof Error &&
    err.message.includes('tw red ') &&
    !pickContract([contract ?? ''], WITH_RED)
  )
    err.message += '. This plugin has no tw red yet, so update it first: /plugin update tree-web';
  return err;
}
const TAIL_LINES = 40;
const DEBOUNCE_MS = 300;
const FS_COALESCE_MS = 50;
const POLL_MS = 2000;
const DROP_REVERTED_MS = 2000;
/** The most diffs (one git process each) a repo's sweep runs at once. */
const DIFF_BATCH = 25;
/** How long after the first editing file's EDITING_MS runs out the changes view sweeps again. */
const SETTLE_MARGIN_MS = 20;
/**
 * How long `tw up` waits for the server it started, at most: its /health answering, or the process
 * ending, stops the wait first (a fixed 3 s gave up on a server still starting).
 */
const UP_WAIT_MS = 30_000;
/** How long a start waits for another one's: that one may wait UP_WAIT_MS. */
const START_LOCK_MS = 35_000;
/** The last lines of server.log `tw up` prints when the server it started never answered. */
const UP_LOG_LINES = 20;
/** How often `tw up` asks the new server's /health. */
const UP_POLL_MS = 100;
/** How often a port that is held and does not answer is asked again. */
const HELD_TRIES = 3;
const HELD_MS = 20;
/** How long a /health request (ours, or on [::1]) may take. */
const HEALTH_TIMEOUT_MS = 1000;
/** How long `tw down` waits for the server to exit after SIGTERM, looking this often. */
const DOWN_WAIT_MS = 2000;
const DOWN_POLL_MS = 50;
const WAIT_POLL_MS = 500;
/** How often `tw watch` reads each chat it follows. */
const WATCH_POLL_MS = 300;
/** An ack's note: one line of at most this many characters. */
const NOTE_CHARS = 200;
/** Window 9 is the changes view, served from the watcher and never written to disk. */
const CHANGES_WINDOW = {
  id: '9-changes',
  n: 9,
  name: 'changes',
  virtual: true,
  panes: [],
};
/**
 * The progress window, on every session: drawn by the page from `<s>/progress.json` and the runs.
 * Window 0; without a number (-1) in a session numbered before that (`issueFirst`).
 */
const PROGRESS_WINDOW = { id: 'progress', n: 0, name: 'progress', virtual: true, panes: [] };
/** Where the runs' logs go. */
const RUNS_WINDOW = 'runs';
/** Lines of context around a hunk: git's 3, or for `context=full` the whole file (`-U<large>`). */
const CONTEXT = 3;
const FULL_CONTEXT = 1_000_000;
/** A log's generation, as the page sends it back (`gen` of an earlier read). */
const LOG_GEN = /^[\w.:-]{1,64}$/;
/** Commit-like hex the page saw in text and asks about (`/commits?q=`). */
const SHA_HEX = /^[0-9a-f]{7,40}$/;
/** Raw HTML in markdown is escaped, not passed through (checked: `<script>` → `&lt;script&gt;`). */
const MARKDOWN = { noHtmlBlocks: true, noHtmlSpans: true };
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
};
/** The Content-Type of an HTML page tw.ts serves. */
const HTML_TYPE = 'text/html; charset=utf-8';
const HTML_HEADERS = {
  ...HEADERS,
  'Content-Type': HTML_TYPE,
  'Content-Security-Policy': csp(),
};
/** What the page loads without a header, so with a cookie of its own (access.ts `subCookie`). */
const SUBRESOURCE = /^\/(?:page\.js|api\/s\/[^/]+\/asset\/[^/]+)$/;
/** GIT_ENV with optional locks allowed: only for the index refresh a repo's watch makes at its start. */
const GIT_REFRESH_ENV = { ...GIT_ENV, GIT_OPTIONAL_LOCKS: '1' };
/** bun's flag that skips the current directory's .env: tw starts itself with it; run, ladder and deploy require it. */
const NO_ENV_FILE = '--no-env-file';

// ---- types ----------------------------------------------------------------------------------

export const PANE_KIND = { TREE: 'tree', MD: 'md', LOG: 'log' } as const;
export type PaneKind = (typeof PANE_KIND)[keyof typeof PANE_KIND];
const EXTENSION: Readonly<Record<PaneKind, string>> = {
  tree: 'tree.json',
  md: 'md',
  log: 'log',
};
const kindOf = (file: string): PaneKind | undefined =>
  file.endsWith('.tree.json')
    ? 'tree'
    : file.endsWith('.md')
      ? 'md'
      : file.endsWith('.log')
        ? 'log'
        : undefined;

/** The chains, as a run record's `chain` names them. */
const CHAIN = {
  COLLECT: 'collect',
  TREE: 'tree',
  DECIDE: 'decide',
  RUN: 'run',
  LADDER: 'ladder',
  DEPLOY: 'deploy',
  RED: 'red',
  GUARD: 'guard',
  SAVE: 'save',
  RESUME: 'resume',
} as const;

/** A run record's `state` (see Run.state). */
const RUN_STATE = { RUNNING: 'running', DONE: 'done', LOST: 'lost' } as const;

/** A run record as saved in `<s>/runs/<id>.json`, with the agent's summary once written. */
export interface Run<O = unknown> extends RunRecord<O> {
  summary?: { text: string; ts: string };
  /**
   * `running` from `begin` until `finish` writes `done`. The server serves a running record whose
   * process is gone as `lost`. A record without it (written before this field, or a guard run) is
   * done.
   */
  state?: (typeof RUN_STATE)[keyof typeof RUN_STATE];
  started?: string;
  ended?: string;
  /** The process running the chain: the CLI, the server (decide), or a detached run's worker. */
  pid?: number;
  /** The pane (or window) the chain writes to: the page shows that window as busy meanwhile. */
  pane?: string;
  /** A run that must run alone (a ladder rung marked `!`): no other run of the session beside it. */
  alone?: boolean;
  /** A ladder's rung: the ladder's run id. The ladder's summary covers its rungs. */
  parent?: string;
  /** The page message the chain works on (`--re`), acked `working` when it starts. */
  re?: string;
  /** `re` again when the chain answered that message itself, with a `done` ack naming the run. */
  answered?: string;
}

/**
 * A run record's shape, checked on every read (`loadRun`); `input` and `output` are the chain's.
 * A record without `steps` or `ok` (only its head written) reads as `begin` writes one: no steps
 * ran, not ok.
 */
const RUN_SCHEMA = Joi.object<Run>({
  id: TEXT.required(),
  chain: TEXT.required(),
  input: Joi.any(),
  steps: Joi.array()
    .items(
      Joi.object({
        name: TEXT.required(),
        ok: Joi.boolean().required(),
        ms: Joi.number().required(),
        note: TEXT,
      }),
    )
    .default([]),
  output: Joi.any(),
  ok: Joi.boolean().default(false),
  summary: Joi.object({ text: TEXT.required(), ts: TEXT.required() }),
  state: Joi.valid(...Object.values(RUN_STATE)),
  started: TEXT,
  ended: TEXT,
  pid: Joi.number(),
  pane: TEXT,
  alone: Joi.boolean(),
  parent: TEXT,
  re: TEXT,
  answered: TEXT,
});

/** One line of `<s>/chat.jsonl` (each line also starts with `ts`). */
export interface ChatEntry {
  from: (typeof FROM)[keyof typeof FROM];
  kind: string;
  [field: string]: unknown;
}

interface PaneInfo {
  /** The file name, e.g. `2-ui-tree.tree.json`. */
  id: string;
  n: number;
  name: string;
  kind: PaneKind;
  /** Relative to the session: `<window>/<id>`, the API's `/w/:w/:p`. */
  path: string;
  mtime: number;
  size: number;
}

interface WindowDir {
  id: string;
  n: number;
  name: string;
}

/**
 * The CLI's exit codes: FAILED for a ✗ run, a held text or an error; USAGE for a UsageError;
 * NOT_NOW for a BusyError, and for `tw wait` on a run still running.
 */
const EXIT = { OK: 0, FAILED: 1, USAGE: 2, NOT_NOW: 3 } as const;
/** Not now: a run that must run alone is running, or one would have to: the CLI exits 3. */
class BusyError extends Error {}
/** The guard held a text, or can't run. */
class HeldError extends Error {}
/** There is no such session here, or no such run in it. */
class NoSessionError extends Error {}
/** `--minutes` when not given: how long `tw ask` waits for an answer. */
const ASK_MINUTES = 60;

// ---- files and the chat ---------------------------------------------------------------------

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Writes through a temp file and a rename, so a reader never sees half a file. `mode` (e.g. 0o600
 * for a file holding a key) is the new file's, set when the temp file is made.
 */
function writeAtomic(file: string, text: string | Uint8Array, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.${String(process.pid)}.tmp`);
  if (mode === undefined) writeFileSync(tmp, text);
  else {
    rmSync(tmp, { force: true }); // a crash's leftover would keep its own mode
    writeFileSync(tmp, text, { mode });
  }
  renameSync(tmp, file);
}

/**
 * Runs `fn` holding session `s`'s lock: every read-change-write of the session's files goes through
 * here, so two `tw` (or one and the page) never write over each other's change. What takes long
 * (glab, the judge, a person) comes before it, and `fn` reads what it changes again.
 */
const inSession = <T>(root: string, s: string, fn: () => T): T => withLock(root, s, fn);

const sessionFile = (root: string, s: string) => join(root, s, 'session.json');
const runFile = (root: string, s: string, id: string) => join(root, s, 'runs', `${id}.json`);
/** The session's screenshots (`tw shot`), a JSON list of Shot. */
const screensFile = (root: string, s: string) => join(root, s, 'screens.json');

function checkId(s: string): void {
  if (!SESSION_ID.test(s))
    throw new UsageError(`session id ${JSON.stringify(s)} must match ${String(SESSION_ID)}`);
  if (s === PHONE_FILE.TLS_DIR)
    throw new UsageError(`session id ${s} is taken: <root>/${s} holds phone mode's certificates`);
  if (s === STORE_FILE.CLONE)
    throw new UsageError(`session id ${s} is taken: <root>/${s} holds the store's clone`);
  if (s === TEMPLATES_DIR)
    throw new UsageError(`session id ${s} is taken: <root>/${s} holds the profile's templates`);
}

/**
 * The sessions an older version, from before profiles, left in the profiles' base itself (a folder
 * with a session.json, but the profiles' roots); that version alone can move them into a profile.
 */
function oldSessions(base: string): string[] {
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .filter((n) => !isOneOf(PROFILES, n) && existsSync(sessionFile(base, n)))
    .sort();
}

/**
 * Why session `s` is not in `root`. In a profile's own root (`isProfileRoot`) an older version may
 * have left it in the base itself (`oldSessions`), or the other profile has it: then it says so.
 */
function noSession(root: string, s: string): Error {
  const said = `no session ${s} in ${root} (run new-session first)`;
  const base = rootsBase();
  const own = PROFILES.some((p) => isProfileRoot(root, p));
  const old = own && oldSessions(base).includes(s);
  const other =
    own &&
    PROFILES.find((p) => !isProfileRoot(root, p) && existsSync(sessionFile(join(base, p), s)));
  if (other)
    return new NoSessionError(
      `no session ${s} in ${root}; profile ${other} has it: put TREE_WEB_PROFILE=${other} before every command for it, up and the watch too`,
    );
  return new NoSessionError(
    old
      ? `${said}; ${base} holds it, from an older version of tree-web (before profiles): convert it with that version first (its tw migrate)`
      : said,
  );
}

export function loadSession(root: string, s: string): Session {
  checkId(s);
  const file = sessionFile(root, s);
  if (!existsSync(file)) throw noSession(root, s);
  return mustShape(file, JSON.parse(readFileSync(file, 'utf8')), SESSION_SCHEMA);
}

/** The run record in `file`; a throw names the file when it is not a run's shape. */
const loadRun = (file: string): Run =>
  mustShape(file, JSON.parse(readFileSync(file, 'utf8')), RUN_SCHEMA);

/**
 * Whether the page closed session `s` (^B s, then x); one being rewritten reads as open. Only
 * `closed` is read, so a session.json `loadSession` refuses still reads as what it says.
 */
function isClosed(root: string, s: string): boolean {
  try {
    checkId(s);
    return field(JSON.parse(readFileSync(sessionFile(root, s), 'utf8')), 'closed') !== undefined;
  } catch {
    return false;
  }
}

/** The session's directory; a first new-session that failed leaves one without session.json. */
function sessionDir(root: string, s: string): string {
  checkId(s);
  const dir = join(root, s);
  if (!existsSync(dir)) throw noSession(root, s);
  return dir;
}

function sessionIds(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .flatMap((d) =>
      d.isDirectory() && SESSION_ID.test(d.name) && existsSync(sessionFile(root, d.name))
        ? [d.name]
        : [],
    )
    .sort();
}

/** Appends one compact JSON line (one entry, as the page and `tw watch` read them); returns its `ts`. */
function chat(root: string, s: string, entry: ChatEntry): string {
  const ts = new Date().toISOString();
  // Never made here: a `tw forget` that just took the folder would leave one with the chat alone.
  if (!existsSync(join(root, s))) throw noSession(root, s);
  // ponytail: the CLI and the server may append at the same moment; O_APPEND keeps a short line
  // whole on a local disk, which is all this needs. No lock.
  appendFileSync(join(root, s, CHAT_FILE), `${JSON.stringify({ ts, ...entry })}\n`);
  return ts;
}

/** A page line: like `chat`, plus an `id` (`m-<run id>`; `ts` can repeat) for `tw ack` and `--re`. */
function userChat(root: string, s: string, entry: ChatEntry): { ts: string; id: string } {
  const id = `m-${runId()}`;
  return { ts: chat(root, s, { ...entry, id }), id };
}

/** Writes a run's record, unless `tw forget` (which renames under the same lock) took the folder meanwhile. */
const writeRun = (root: string, s: string, run: Run) => {
  inSession(root, s, () => {
    if (!existsSync(join(root, s))) throw noSession(root, s);
    writeAtomic(runFile(root, s, run.id), json(run));
  });
};

/** Every line of the session's chat, parsed; a line still being written waits for the next read. */
function chatLines(root: string, s: string): Record<string, unknown>[] {
  const file = join(root, s, CHAT_FILE);
  return existsSync(file) ? parseLines(readFileSync(file, 'utf8')) : [];
}

/**
 * The record a chat line points to, as its path in the session (`runs/<id>.json`, or
 * `asks/<id>.json` for an approval and its answer); undefined when it names none.
 */
function recordOf(e: Record<string, unknown>): string | undefined {
  if (typeof e.run === 'string' && RUN_ID.test(e.run)) return `runs/${e.run}.json`;
  if (typeof e.ask === 'string' && RUN_ID.test(e.ask)) return `asks/${e.ask}.json`;
  return undefined;
}

/** The places the resumes of session `s` held (store.ts `resumeHeld`), from its run records. */
function heldOnResume(root: string, s: string): Set<string> {
  const dir = join(root, s, 'runs');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
  return resumeHeld(
    files.flatMap((f) => {
      try {
        return [readFileSync(join(dir, f), 'utf8')];
      } catch {
        return []; // replaced since the listing
      }
    }),
  );
}

/**
 * How many chat lines the page counts as entries, the unit of its unread counts: every line it
 * reads (one that parses) but Claude's acks, which only change the status under a message.
 */
function chatEntryCount(lines: readonly string[]): number {
  return lines.filter((l) => {
    try {
      const e: unknown = JSON.parse(l);
      if (!isObject(e)) return false;
      const { from, kind } = e;
      return !(from === 'claude' && kind === 'ack');
    } catch {
      return false;
    }
  }).length;
}

/** The page line `id` names: an ack or a reply always points at a page message that exists. */
function pageLine(root: string, s: string, id: string): Record<string, unknown> {
  if (!MSG_ID.test(id)) throw new UsageError(`${id} is not a page message id (m-<run id>)`);
  const line = chatLines(root, s).find((e) => e.from === 'user' && e.id === id);
  if (!line) throw new UsageError(`no page message ${id} in session ${s}`);
  return line;
}

/**
 * The page message `id` names, for an ack in `state`: it exists (`pageLine`), and `working` only on
 * a message Claude acts on, never a script's line or a held one (the agent only reports those).
 * `tw ack` and the chains' `--re` share it; a refusal is a UsageError (exit 2).
 */
function ackTarget(root: string, s: string, id: string, state: AckState): Record<string, unknown> {
  const line = pageLine(root, s, id);
  const held = isOneOf([CHAT_KIND.HELD, CHAT_KIND.WAITING, CHAT_KIND.DROPPED], line.kind);
  if (state === ACK.WORKING && (line.source === SOURCE.SCRIPT || held))
    throw new UsageError(
      `${id} is ${held ? 'a held message' : "a script's line"}: nothing to work on`,
    );
  return line;
}

/**
 * The chains that take minutes: their card shows from the start. The short ones (collect, tree,
 * decide) announce themselves when done, so the chat keeps a decision right before its run and the
 * Monitor never hands the agent an unfinished run.
 */
const LONG_CHAINS = new Set<string>([CHAIN.RUN, CHAIN.LADDER, CHAIN.DEPLOY, CHAIN.RED]);

/**
 * The chains that answer a page message of each kind (`--re`), when their run needs no summary: a
 * page Run by a run or a ladder, an answer in words by a decide. A deploy answers none.
 */
const ANSWERED_BY = new Map<string, readonly string[]>([
  [CHAT_KIND.RUN, [CHAIN.RUN, CHAIN.LADDER]],
  [CHAT_KIND.DECISION, [CHAIN.DECIDE]],
]);

/**
 * The note of a chain's `working` ack, built by code from its checked input, so it needs no guard:
 *   run order-http · ladder order-http → be-ci → integration! · deploy backend@f273163 · decide q1
 * One line of at most NOTE_CHARS characters; a longer one (a long ladder) is cut with `…`.
 */
function workNote(run: Run): string {
  const input = (run.input ?? {}) as {
    step?: string;
    rungs?: string[];
    apps?: { repo: string; target: string }[];
    q?: string;
  };
  let what: string | undefined;
  if (run.chain === CHAIN.RUN) what = input.step;
  else if (run.chain === CHAIN.LADDER) what = input.rungs?.join(' → ');
  else if (run.chain === CHAIN.DEPLOY)
    what = input.apps?.map((x) => `${x.repo}@${x.target.slice(0, SHORT_SHA)}`).join(', ');
  // The decide chain checks its question when it runs: only a question id goes in.
  else if (run.chain === CHAIN.DECIDE && QUESTION_ID.test(input.q ?? '')) what = input.q;
  const note = what ? `${run.chain} ${what}` : run.chain;
  return note.length > NOTE_CHARS ? `${note.slice(0, NOTE_CHARS - 1)}…` : note;
}

/**
 * Saves a chain's running record before its steps run (the page shows `pane`'s window as busy
 * until `finish`), and for a long chain its chat line. With `extra.re` (`--re`, which `ackTarget`
 * checked before anything ran) it then acks that page message `working`, noted by `workNote`.
 * Returns the record `finish` completes.
 */
export function begin(
  root: string,
  s: string,
  id: string,
  chain: string,
  input: unknown,
  pane: string,
  extra: Partial<Run> = {},
): Run {
  const run: Run = {
    id,
    chain,
    input,
    steps: [],
    output: null,
    ok: false,
    state: RUN_STATE.RUNNING,
    started: new Date().toISOString(),
    pid: process.pid,
    pane,
    ...extra,
  };
  // A new session's folder starts with its collect.
  if (chain === CHAIN.COLLECT) mkdirSync(join(root, s), { recursive: true });
  writeRun(root, s, run);
  if (LONG_CHAINS.has(chain)) chat(root, s, { from: FROM.CHAIN, kind: CHAT_KIND.RUN, run: id });
  if (run.re !== undefined) {
    const note = workNote(run);
    chat(root, s, {
      from: FROM.CLAUDE,
      kind: CHAT_KIND.ACK,
      re: run.re,
      state: ACK.WORKING,
      note,
    });
  }
  return run;
}

/**
 * Whether finished run `run` answers page message `re` by itself: it needs no summary, and it is
 * the chain that message asked for (`ANSWERED_BY`).
 */
function answersItself(root: string, s: string, run: Run, re: string): boolean {
  if (needsSummary(run)) return false;
  const kind = chatLines(root, s).find((e) => e.from === FROM.USER && e.id === re)?.kind;
  return typeof kind === 'string' && (ANSWERED_BY.get(kind)?.includes(run.chain) ?? false);
}

/**
 * Saves the finished run as `done` and returns it; a short chain is announced in the chat now,
 * after `before` (e.g. the user's decision). A run that answers its page message (`re`) by itself
 * says so as `answered` in the same write, and a `done` ack naming the run follows the run's chat
 * lines. Otherwise its `working` ack stands until the agent answers (`summarize --re`, `send --re`).
 */
function finish<O>(root: string, s: string, run: Run<O>, before?: ChatEntry): Run<O> {
  const ended: Run<O> = {
    ...run,
    state: RUN_STATE.DONE,
    ended: new Date().toISOString(),
  };
  const { re } = ended;
  const file = runFile(root, s, run.id);
  const done = inSession(root, s, (): Run<O> => {
    // `tw summarize` may have written on the record while the run went on.
    const summary = existsSync(file) ? loadRun(file).summary : undefined;
    const last: Run<O> = {
      ...ended,
      ...(summary ? { summary } : {}),
      ...(re !== undefined && answersItself(root, s, ended, re) ? { answered: re } : {}),
    };
    writeAtomic(file, json(last));
    return last;
  });
  if (!LONG_CHAINS.has(run.chain)) {
    if (before) chat(root, s, { ...before, run: run.id });
    chat(root, s, { from: FROM.CHAIN, kind: CHAT_KIND.RUN, run: run.id });
  }
  if (done.answered !== undefined)
    chat(root, s, {
      from: FROM.CLAUDE,
      kind: CHAT_KIND.ACK,
      re: done.answered,
      state: ACK.DONE,
      run: run.id,
    });
  return done;
}

/**
 * Runs `steps` as chain `chain` between `begin` and `finish`; `post` may adjust the record before
 * it is saved (the run chain marks a non-zero exit ✗). `begun`: the record, when the caller called
 * `begin` itself.
 */
async function chained<I, O>(
  root: string,
  s: string,
  chain: string,
  input: I,
  pane: string,
  typed: Steps<I, O>,
  opts: {
    id?: string;
    before?: ChatEntry | undefined;
    post?: (run: Run<O>) => void;
    extra?: Partial<Run>;
    begun?: Run;
  } = {},
): Promise<Run<O>> {
  const base = opts.begun ?? begin(root, s, opts.id ?? runId(), chain, input, pane, opts.extra);
  const run: Run<O> = { ...base, ...(await runChain(chain, input, typed, { id: base.id })) };
  opts.post?.(run);
  return finish(root, s, run, opts.before);
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether a run's process still runs: this process, or a live pid whose command is `tw`'s
 * (tw-cli.ts; tw.ts too, the app and an older version's `tw`). A recycled pid is not.
 */
function runAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  if (pid === process.pid) return true;
  if (!alive(pid)) return false;
  const command = commandOf(pid);
  return command === null || /\btw(?:-cli)?\.ts\b/.test(command);
}

/**
 * The command process `pid` runs, '' when there is none; null when this machine can't tell (no
 * /proc and no `ps`, as in a slim container): the caller then takes the live pid for tw's.
 */
function commandOf(pid: number): string | null {
  try {
    if (existsSync('/proc/self/cmdline'))
      return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').replaceAll('\0', ' ');
    const ps = ['ps', '-p', String(pid), '-o', 'command='];
    return viaFile((stdout) => Bun.spawnSync(ps, { stdout })).out;
  } catch {
    return existsSync('/proc/self') ? '' : null; // with /proc, the process went just now
  }
}

/** The chains the agent part works on: it reports every few seconds (runner.ts). */
const REPORTED = new Set<string>([CHAIN.RUN, CHAIN.LADDER, CHAIN.DEPLOY, CHAIN.RED, CHAIN.COLLECT]);
/** A run nobody reported on for this long is lost, until the next report. */
const QUIET_MINUTES = 2;
const QUIET_MS = QUIET_MINUTES * MS_PER_MINUTE;
/**
 * When this server last heard of each run the agent part works on, or first looked at it: nothing is
 * heard while it is off. Infinity: the step is over, and its result is being worked out here.
 */
const heard = new Map<string, number>();
const isQuiet = (id: string): boolean => {
  const at = heard.get(id) ?? Date.now();
  heard.set(id, at);
  return Date.now() - at >= QUIET_MS;
};
const isGoing = (run: Run): boolean => {
  if (!REPORTED.has(run.chain)) return runAlive(run.pid);
  return heard.get(run.id) === Infinity || (!isQuiet(run.id) && runAlive(run.pid));
};

/**
 * The run as the page and `tw wait` see it: a running record is lost when its process is gone, or
 * when nothing was heard of it for QUIET_MS. Worked out at each look, never stored.
 */
const asSeen = (run: Run): Run =>
  run.state === RUN_STATE.RUNNING && !isGoing(run) ? { ...run, state: RUN_STATE.LOST } : run;

const LEVELS: readonly Level[] = Object.values(LEVEL);

/** A run's result (`output.result`, chain.ts `Result`): its level and text, each when of its type. */
function resultOf(run: Run): {
  level: Level | undefined;
  text: string | undefined;
} {
  const result = field(run.output, 'result');
  const level = field(result, 'level');
  const text = field(result, 'text');
  return {
    level: LEVELS.find((l) => l === level),
    text: typeof text === 'string' ? text : undefined,
  };
}

/**
 * Whether the agent must summarize `run`, because its card can't speak for itself: a `collect` run
 * and a `tree` run (a new tree on a pane), and any run that is lost, not ok, or ✗ or ‼ (its
 * `output.result.level`). Not while it runs, never for a ladder's rung (the ladder's summary covers
 * it) or a guard's record (no card), and not for ✓ and ▲ runs, nor decides and deploys that went
 * through. The printed and the served run carry it as `needs_summary`.
 */
export function needsSummary(run: Run): boolean {
  if (run.state === RUN_STATE.RUNNING || run.parent !== undefined || run.chain === CHAIN.GUARD)
    return false;
  if (run.chain === CHAIN.COLLECT) return true;
  if (run.chain === CHAIN.TREE && !isQuestionsPane(run.pane ?? '')) return true;
  const { level } = resultOf(run);
  return (
    run.state === RUN_STATE.LOST || !run.ok || level === LEVEL.ERROR || level === LEVEL.CRITICAL
  );
}

interface Guarded {
  /** The `guard` run record: the verdicts, with redacted text only. */
  run: string;
  results: GuardResult[];
}

/**
 * Guards `texts` going `direction` (`in` to the agent, `out` from it; see guard.ts) and saves the
 * verdicts as a `guard` run record. The record is the guard's log: it gets no chat line, since
 * the message or chain it guards refers to it. `ok` is false when any text is held. With the
 * session's judge off (`judgeIsOff`) the judge is skipped: the record's input says
 * `judge: 'off'`, and each text it would have read is `judge_off`. `again`: a try once more, which
 * leaves a record only when the guard could run.
 */
async function guard(
  root: string,
  s: string,
  direction: Direction,
  flow: string,
  texts: string[],
  again = false,
): Promise<Guarded> {
  const judge = judgeIsOff(root, s) ? GUARD_MODE.OFF : GUARD_MODE.ON;
  // Not the id of the run it guards for, whose record it would write over.
  let id = runId();
  while (existsSync(runFile(root, s, id))) id = runId();
  const run = await runChain(
    'guard',
    { direction, flow, texts: texts.length, judge },
    pipe<unknown>().then('guard', () =>
      guardTexts(direction, texts, defaultDeps(root), {
        judge: judge === GUARD_MODE.ON,
      }),
    ),
    { id },
  );
  const results = run.output ?? [];
  if (!again || !results.some((r) => r.failed))
    writeRun(root, s, { ...run, ok: results.every((r) => r.ok) });
  return { run: run.id, results };
}

/**
 * Whether session `s` has the guard's judge off, read on every guard. Only `guard.mode` is
 * read, and anything but `off` (no session.json, one being rewritten, another shape) is on: the
 * judge is skipped only when the file says so.
 */
function judgeIsOff(root: string, s: string): boolean {
  try {
    const raw: unknown = JSON.parse(readFileSync(sessionFile(root, s), 'utf8'));
    return field(field(raw, 'guard'), 'mode') === GUARD_MODE.OFF;
  } catch {
    return false;
  }
}

/** What `tw guard <s> --status` prints: the judge's mode, and when and where it was last set. */
function guardStatus(root: string, s: string): { s: string } & Partial<SessionGuard> {
  return { s, ...(loadSession(root, s).guard ?? { mode: GUARD_MODE.ON }) };
}

/**
 * `tw guard <s> --on`: the judge on again, from the terminal, with a chat line so the page shows
 * who did it. Already on: nothing written. There is no `--off`: the agent runs this CLI, so the
 * judge goes off only on the page, with the user's passkey (`guardSet` in `startServer`).
 */
function guardOn(root: string, s: string): ReturnType<typeof guardStatus> & { changed: boolean } {
  return inSession(root, s, () => {
    const session = loadSession(root, s);
    if ((session.guard?.mode ?? GUARD_MODE.ON) === GUARD_MODE.ON)
      return { ...guardStatus(root, s), changed: false };
    const next: SessionGuard = {
      mode: GUARD_MODE.ON,
      at: new Date().toISOString(),
      by: 'terminal',
    };
    writeAtomic(sessionFile(root, s), json({ ...session, guard: next }));
    chat(root, s, { from: FROM.CLAUDE, kind: CHAT_KIND.GUARD, mode: GUARD_MODE.ON });
    return { s, ...next, changed: true };
  });
}

/** What the agent may read about a hold: code's words, never the judge's (see GuardResult.held). */
const heldLabel = (r: GuardResult | undefined) => r?.held ?? 'held by the guard';

/**
 * The one text of an outgoing guard, redacted, or a throw when it is held. The agent wrote the
 * text, so the judge's full reason helps it rewrite; nothing has been written yet.
 */
function passedOut(guarded: Guarded): string {
  const r = guarded.results[0];
  if (r?.ok) return r.text;
  const reason = (r?.reason ?? '').replace(/[.\s]+$/, '');
  // Nothing is wrong with the text: `next:`, which main prints, says what to do (outage.ts).
  if (r?.failed)
    throw new HeldError(
      `held by the guard (${heldLabel(r)}): ${reason}. Nothing was written, and the text was not read (guard run ${guarded.run})`,
    );
  throw new HeldError(
    `held by the guard (${heldLabel(r)}): ${reason}. Nothing was written; rewrite it without ` +
      `that, and never encode or split it to get past the guard (guard run ${guarded.run})`,
  );
}

// ---- windows and panes ----------------------------------------------------------------------

function windowDirs(root: string, s: string): WindowDir[] {
  const dir = join(root, s);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((d) => {
      const m = d.isDirectory() ? WINDOW_DIR.exec(d.name) : null;
      const n = Number(m?.[1]);
      return m && n !== CHANGES_WINDOW.n ? [{ id: d.name, n, name: m[2] ?? '' }] : [];
    })
    .sort((a, b) => a.n - b.n);
}

function panesOf(root: string, s: string, w: string): PaneInfo[] {
  const dir = join(root, s, w);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((id) => {
      const m = PANE_FILE.exec(id);
      const kind = kindOf(id);
      const st = m && kind ? statSync(join(dir, id), { throwIfNoEntry: false }) : undefined;
      return m && kind && st
        ? [
            {
              id,
              n: Number(m[1]),
              name: m[2] ?? '',
              kind,
              path: `${w}/${id}`,
              ...stamp(st),
            },
          ]
        : [];
    })
    .sort((a, b) => a.n - b.n);
}

const stamp = (st: { mtimeMs: number; size: number }) => ({
  mtime: st.mtimeMs,
  size: st.size,
});

/**
 * Whether session `s` keeps the numbers from before progress was window 0: the issue is 0 and the
 * first window after it 1. Its windows say so: elsewhere no folder is 0, and 1 is the issue's.
 */
const issueFirst = (windows: readonly WindowDir[]) =>
  windows.some((w) => w.n === 0 || (w.n === 1 && w.name !== ISSUE));

/** The window with the issue's texts: the one that is there, else as the session's numbers go. */
function issueWindow(root: string, s: string): string {
  const all = windowDirs(root, s);
  return all.find((w) => w.name === ISSUE)?.id ?? `${issueFirst(all) ? '0' : '1'}-${ISSUE}`;
}

function windowAt(root: string, s: string, n: number): string {
  const all = windowDirs(root, s);
  const w = all.find((d) => d.n === n);
  if (!w && n === PROGRESS_WINDOW.n && !issueFirst(all))
    throw new UsageError(`window 0 of session ${s} is progress, which takes no panes`);
  if (!w) {
    const known = all.map((d) => d.id).join(', ') || 'none';
    throw new UsageError(`no window ${String(n)} in session ${s} (windows: ${known})`);
  }
  return w.id;
}

/**
 * Where pane `name` goes: its own number when it exists (replaced in place), else the next one. That
 * one is taken once the pane is written: ask and write in one `inSession`.
 */
function paneSlot(root: string, s: string, w: string, name: string, kind: PaneKind) {
  const all = panesOf(root, s, w);
  const old = all.find((p) => p.name === name);
  const n = old?.n ?? Math.max(0, ...all.map((p) => p.n)) + 1;
  const path = `${w}/${String(n)}-${name}.${EXTENSION[kind]}`;
  return { path, replaces: old && old.path !== path ? old.path : undefined };
}

function putPane(root: string, s: string, slot: ReturnType<typeof paneSlot>, text: string): void {
  writeAtomic(join(root, s, slot.path), text);
  if (slot.replaces) rmSync(join(root, s, slot.replaces), { force: true });
}

/** `fe-16:1.ui-tree` → the session and the pane (by name, in window 1). */
function resolvePaneRef(root: string, ref: string): { s: string; pane: PaneInfo } {
  const m = PANE_REF.exec(ref);
  if (!m?.[1] || !m[3]) throw new UsageError(`${ref}: expected <session>:<window>.<pane>`);
  const s = m[1];
  loadSession(root, s);
  const w = windowAt(root, s, Number(m[2]));
  const pane = panesOf(root, s, w).find((p) => p.name === m[3]);
  if (!pane) throw new UsageError(`no pane ${m[3]} in window ${w} of session ${s}`);
  return { s, pane };
}

/** `1.flow` → that pane of session `s`, for `--tree` and `--pin` (`flag` names it in errors). */
function localPane(root: string, s: string, ref: string, flag: string): PaneInfo {
  const m = LOCAL_PANE_REF.exec(ref);
  if (!m) throw new UsageError(`${flag} ${ref}: expected <window n>.<pane>`);
  const w = windowAt(root, s, Number(m[1]));
  const pane = panesOf(root, s, w).find((p) => p.name === m[2]);
  if (!pane) throw new UsageError(`${flag} ${ref}: no pane ${m[2] ?? ''} in window ${w}`);
  return pane;
}

/** Throws a new pane's tree problems: nobody saw that tree, so it leaves no run and no card. */
function firstTree(input: unknown, repos: Record<string, RepoAt>): void {
  try {
    checked(typeof input === 'string' ? JSON.parse(input) : input, repos);
  } catch (err) {
    throw new Error(`the tree is not valid, so there is no pane yet:\n${message(err)}`, {
      cause: err,
    });
  }
}

/** A step's note on the code it read in another checkout (`CodeAt.elsewhere`), each line once. */
function sayElsewhere(code: CodeAt, say: (note: string) => void): void {
  const read = code.elsewhere.splice(0);
  if (read.length) say(read.join('\n'));
}

const linksOf = (session: Session) =>
  Object.fromEntries(session.repos.map((r) => [r.name, { web: r.web, host: r.host, sha: r.sha }]));

/** Validates or throws with one problem per line (a step's `note` is where they show). */
/** The tree pane `file`, in a tree's shape (treeSchema); else a throw naming `pane`. */
const readTree = (file: string, pane: string): Tree =>
  mustShape(pane, JSON.parse(readFileSync(file, 'utf8')), treeSchema);

function checked(input: unknown, repos: Record<string, RepoAt>): Extract<Validated, { ok: true }> {
  const v = validate(input, repos);
  if (!v.ok) throw new Error(v.problems.join('\n'));
  return v;
}

// ---- markdown -------------------------------------------------------------------------------

/** A URL with a scheme other than http(s) or mailto (`javascript:` …) is not kept. */
const SAFE_URL = /^(?:(?:https?|mailto):|[^&:/?#]*(?:[/?#]|$))/i;

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);
/** The last Unicode code point: a numeric entity above it stays as written. */
const MAX_CODE_POINT = 0x10ffff;
/** Bun.markdown's escaped text or attribute value back to plain text. */
const unescapeHtml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (!e.startsWith('#')) return HTML_ENTITIES[e.toLowerCase()] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= MAX_CODE_POINT ? String.fromCodePoint(code) : all;
  });

/**
 * Where a link really goes, for a reader who sees only its text: the host of an http(s) link (the
 * address of a mailto), or null when its text already reads as that address and nothing in the
 * address can mislead (no user:password@, no punycode label), or when it stays on this server
 * (a relative link, `#`).
 */
function linkHost(href: string, text: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const web = url.protocol === 'https:' || url.protocol === 'http:';
  if (!web && url.protocol !== 'mailto:') return null;
  const where = web ? url.host : url.pathname;
  const bare = (x: string) =>
    x
      .trim()
      .toLowerCase()
      .replace(/^(?:https?:\/\/|mailto:)/, '')
      .replace(/\/$/, '');
  const tricky = url.username !== '' || url.password !== '' || /(?:^|\.)xn--/.test(url.hostname);
  return where && (tricky || bare(text) !== bare(href)) ? where : null;
}

/**
 * Markdown to HTML for a pane, a summary, an approval's detail or one of Claude's chat lines.
 * MARKDOWN escapes raw HTML, but Bun.markdown keeps any link scheme, and issue text comes from
 * GitLab, not from the agent: an `href`/`src` outside SAFE_URL becomes `#`. Bun escapes `"` in
 * text, so every ` href="` in its output is an attribute. Against link-text spoofing
 * (`[the MR](https://evil.example)`), a link whose text is not its own address is followed by its
 * host: `the MR (evil.example)`.
 */
export function markdownHtml(src: string): string {
  return Bun.markdown
    .html(src, MARKDOWN)
    .replace(/ (href|src)="([^"]*)"/g, (all, attr: string, url: string) =>
      SAFE_URL.test(url) ? all : ` ${attr}="#"`,
    )
    .replace(/<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (all, href: string, inner: string) => {
      const host = linkHost(unescapeHtml(href), unescapeHtml(inner.replace(/<[^>]*>/g, '')));
      return host ? `${all} <span class="link-host">(${escapeHtml(host)})</span>` : all;
    });
}

/** A markdown table's head: the header row, then the rule under it (`---` a column). */
const tableHead = (...cols: string[]) => [
  `| ${cols.join(' | ')} |`,
  `|${'---|'.repeat(cols.length)}`,
];

// ---- the collect chain (new-session) --------------------------------------------------------

interface RepoSpec {
  name: string;
  path: string;
  /** A commit-ish; `HEAD` when not given. */
  ref: string;
}

/** What `tw new-session` asks for. */
interface CollectSpec {
  /**
   * `<repo>#<iid>`, the repo being one of `repos`; or several, for issues that share one fix
   * (#21–#23): each gets its own pane in the issue window.
   */
  issue: string[];
  repos: RepoSpec[];
  /** `[repo:]name=cmd` */
  steps: string[];
  /** Its template's name; none: the one it has, if any. */
  template?: string;
}

// ---- session images -------------------------------------------------------------------------

/** The name of the window with an issue's texts (`issueWindow`). */
const ISSUE = 'issue';
/** At most this many images per collect. */
const MAX_ISSUE_IMAGES = 20;
const IMAGE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
} as const satisfies Record<ImageKind, string>;
const IMAGE_KINDS: readonly ImageKind[] = ['png', 'jpg', 'gif', 'webp'];

/**
 * Saves an image into the session (named by its content, so the same image is kept once) and
 * returns its name. Not an image (by its bytes), or over 10 MB: a throw. SVG is never one.
 */
export function putAsset(root: string, s: string, bytes: Uint8Array): string {
  if (bytes.length > MAX_IMAGE) throw new Error(`the image is over ${String(MAX_IMAGE / MIB)} MB`);
  const kind = imageKind(bytes);
  if (!kind) throw new Error('not a PNG, JPEG, GIF or WebP image');
  const name = `${imageStem(bytes)}.${kind}`;
  const file = join(root, s, 'assets', name);
  if (!existsSync(file)) writeAtomic(file, bytes);
  return name;
}

function pin(spec: RepoSpec, hosts?: Config['hosts']): Repo {
  if (!existsSync(spec.path)) throw new Error(`${spec.name}: ${spec.path} does not exist`);
  const top = git(spec.path, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) throw new Error(`${spec.name}: ${spec.path} is not a git checkout`);
  const path = top.out.trim();
  const sha = commitOf(path, spec.ref);
  if (!sha) throw new Error(`${spec.name}: ${spec.ref} is not a commit in ${path}`);
  const remote = git(path, ['remote', 'get-url', 'origin']).out.trim();
  const web = remoteWeb(remote);
  if (!web) {
    const shown = remote.replace(/\/\/[^@/]*@/, '//');
    throw new Error(`${spec.name}: no GitHub or GitLab project in origin ${JSON.stringify(shown)}`);
  }
  const onRemote = git(path, ['branch', '-r', '--contains', sha]).out.trim() !== '';
  return {
    name: spec.name,
    path,
    ref: spec.ref,
    sha,
    web,
    // The name says it for most: kept only where a setting or a login did.
    ...(kindByName(new URL(web).hostname) ? {} : { host: pickHost(web, hosts) }),
    on_remote: onRemote,
  };
}

const minute = (iso: string) => iso.slice(0, ISO_AT.MINUTE_END).replace('T', ' ');
/** GitLab writes attachments as `/uploads/…` links relative to the project. */
const absoluteUploads = (md: string, web: string) =>
  md.replace(/\]\(\/uploads\//g, `](${web}/uploads/`);

function issueMarkdown(ref: string, issue: Issue, notes: Comment[], web: string): string {
  const meta = [
    `[${ref}](${issue.url})`,
    issue.state,
    `@${issue.author}`,
    minute(issue.created),
    ...(issue.labels.length ? [issue.labels.join(', ')] : []),
  ];
  const parts = [
    `# ${issue.title}`,
    meta.join(' · '),
    absoluteUploads(issue.body.trim() || '_No description._', web),
  ];
  for (const n of notes)
    parts.push(
      '---',
      `**@${n.author}** · ${minute(n.created)}`,
      absoluteUploads(n.body.trim(), web),
    );
  return `${parts.join('\n\n')}\n`;
}

/** The part of an issue at index `i` of its guarded texts: its title, description or a note. */
const partName = (i: number, notes: Comment[]) =>
  i === 0
    ? 'title'
    : i === 1
      ? 'description'
      : `note ${String(i - 1)} (@${notes[i - 2]?.author ?? '?'})`;

type Read = Extract<CollectEnd, { issues: unknown }>['issues'];
/** What a collect keeps beside its record. Never a text as it came: only what the guard left of it. */
interface Collect {
  repos: Repo[];
  issues: { ref: string; repo: string; iid: number }[];
  steps: Record<string, StepDef>;
  template?: string;
  /** When the session was closed, as this began. */
  closedBefore?: string;
  /** The steps of the chain that are through. */
  done: Run['steps'];
  /** Its texts came: no other ones are taken. */
  read?: true;
  /** Once they were guarded: a held part is its label here. */
  got?: {
    issues: Read;
    guard: { run: string; checked: number; held: { part: string; held: string }[] };
    /** The images to fetch, each once, and the name of each that came. */
    wants: { issue: number; url: string; key: string; asset?: string }[];
  };
  end?: ImageEnd[];
}
/** What the agent part is to fetch, by the issue's place; `seq` is the last report the app took. */
interface Wants {
  wants: { issue: number; url: string }[];
  seq: number;
}

/** An address that can stand in a link: no space, and nothing that ends it. */
const LINK = TEXT.pattern(/^https?:\/\/[^\s<>()[\]]+$/)
  .custom((url: string) => new URL(url) && url)
  .required();
const ONE_LINE = TEXT.pattern(/^[^\r\n]*$/).required();
const WHEN = TEXT.pattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d[\d:.,+Z-]*$/).required();
const READ = Joi.array()
  .items(
    Joi.object({
      issue: Joi.object<Issue>({
        title: TEXT.required(),
        body: TEXT.required(),
        url: LINK,
        state: ONE_LINE,
        created: WHEN,
        author: ONE_LINE,
        labels: Joi.array().items(ONE_LINE.optional()).required(),
      }).required(),
      notes: Joi.array()
        .items(
          Joi.object<Comment>({
            body: TEXT.required(),
            created: WHEN,
            author: ONE_LINE,
            url: LINK,
          }),
        )
        .required(),
    }),
  )
  .required();
const TOOK = Joi.number().integer().min(0).required();
const FAILED = TEXT.max(MAX_FAILED_CHARS).required();
const TEXTS_END = Joi.object({ ms: TOOK, issues: READ });
const COLLECT_END = Joi.alternatives<CollectEnd>(
  TEXTS_END,
  Joi.object({ ms: TOOK, failed: FAILED }),
);
const IMAGE_ENDS = Joi.array()
  .items(Joi.object({ asset: TEXT.pattern(ASSET_NAME).required() }), Joi.object({ failed: FAILED }))
  .required();
const IMAGES_END = Joi.alternatives<{ images: ImageEnd[] }>(Joi.object({ images: IMAGE_ENDS }));
const COLLECT_SCHEMA = Joi.object<Collect>({
  repos: Joi.array().items(REPO_SCHEMA).required(),
  issues: Joi.array()
    .items({ ref: TEXT.required(), repo: TEXT.required(), iid: Joi.number().required() })
    .required(),
  steps: Joi.object().pattern(Joi.string(), STEP_DEF_SCHEMA).required(),
  template: TEXT,
  closedBefore: TEXT,
  done: Joi.array().items(Joi.object()).required(),
  read: Joi.valid(true),
  got: Joi.object({
    issues: READ,
    guard: Joi.object().required(),
    wants: Joi.array()
      .items({
        issue: Joi.number().required(),
        url: TEXT.required(),
        key: TEXT.required(),
        asset: TEXT,
      })
      .required(),
  }),
  end: IMAGE_ENDS.optional(),
});

/** `run` after `more` of its steps: a collect goes on in parts, as its texts and its images come. */
async function goOn<O>(run: Run, more: Steps<unknown, O>): Promise<Run<O>> {
  const { steps, ...rest } = await runChain(run.chain, run.input, more, { id: run.id });
  return { ...run, ...rest, steps: [...run.steps, ...steps] };
}
const sessionAt = (root: string, s: string) =>
  existsSync(sessionFile(root, s)) ? loadSession(root, s) : null;

/**
 * Starts the `collect` chain for the agent part (`tw new-session`): checks the call and pins each
 * repo's sha. The agent part then reads each issue and its non-system notes with gh or glab. Every
 * title, description and note is guarded here (into the agent: other people write them); the images
 * that are left come into the session (`assets`); then one pane per issue in the issue window
 * (`1-issue.md` for one issue, `<n>-<repo>-<iid>.md` for several), where a held part is a link to its
 * host, and `session.json`. Output: `{title, labels, notes, repos: [{name, sha, on_remote}], pane,
 * assets: {saved, failed}, guard: {run, checked, held: [{part, held}]}}` for the first issue (notes:
 * all of them), plus `issues: [{ref, title, labels, notes, pane}]` when there are several. Running it
 * again refreshes the session: the steps are merged (a new `--step` wins, a step whose repo left
 * goes), the pane of an issue no longer given goes, a closed session opens again, and the guard's
 * judge stays as it was. A `template` it does not have yet puts its route into the progress list,
 * unguarded: like the settings, the text is a file of the skill's or the user's own (and a save
 * guards the list).
 */
async function startCollect(
  root: string,
  s: string,
  { issue: refs, repos: specs, steps: args, template }: CollectSpec,
  pid: number,
): Promise<Begun> {
  const { hosts } = readConfig(root);
  const steps = Object.fromEntries(args.map((arg) => stepSpec(arg, specs)));
  const names = specs.map((r) => r.name);
  if (!names.length) throw new UsageError('give at least one --repo <name>=<path>[@ref]');
  for (const name of names) {
    if (!SLUG.test(name)) throw new UsageError(`repo name ${name} must match ${String(SLUG)}`);
  }
  if (new Set(names).size !== names.length) throw new UsageError('repo names must be unique');
  if (!refs.length) throw new UsageError('give --issue <repo>#<iid> (it repeats)');
  if (new Set(refs).size !== refs.length) throw new UsageError('give each --issue once');
  const issues = refs.map((ref) => {
    const m = ISSUE_REF.exec(ref);
    if (!m?.[1] || !names.includes(m[1])) {
      throw new UsageError(
        `--issue ${ref}: expected <repo>#<iid> with <repo> one of ${names.join(', ')}`,
      );
    }
    return { ref, repo: m[1], iid: Number(m[2]) };
  });
  for (const [step, def] of Object.entries(steps)) {
    if (!NAME.test(step) || !names.includes(def.repo) || !def.cmd.trim())
      throw new UsageError(`--step ${step}: expected [repo:]name="cmd" with a known repo`);
  }
  if (template !== undefined) templateNamed(root, template);
  const closedBefore = sessionAt(root, s)?.closed;
  const more = template === undefined ? {} : { template };
  const id = runId();
  heard.set(id, Date.now());
  const input = { issue: refs, repos: specs, steps, ...more };
  const pane = issueWindow(root, s);
  const begun = begin(root, s, id, CHAIN.COLLECT, input, pane, { pid });
  const pinned = await goOn(
    begun,
    pipe<unknown>().then('pin', () => specs.map((r) => pin(r, hosts))),
  );
  const { output: repos, steps: done } = pinned;
  if (!repos) {
    finish(root, s, pinned);
    return { run: id, pane };
  }
  const collect = { repos, issues, steps, ...more, ...(closedBefore && { closedBefore }), done };
  keep(root, s, id, { seq: 0, collect });
  return {
    run: id,
    pane,
    issues: issues.map(({ repo, iid }) => {
      const { web, host } = repoOf(collect, repo);
      return { web, ...(host && { host }), iid };
    }),
  };
}
function repoOf({ repos }: Pick<Collect, 'repos'>, name: string): Repo {
  const repo = repos.find((r) => r.name === name);
  if (!repo) throw new Error(`no repo ${name}`); // checked at the start; pin keeps every repo
  return repo;
}

/**
 * What of the texts in `end` can't be used because of what the host said, such as an address with a
 * space: the field, never its value. Not what only a faulty caller gets wrong, which is refused.
 */
function badOfHost(c: Collect, end: object): string | undefined {
  if (!('issues' in end)) return undefined;
  const [first] = TEXTS_END.validate(end, { convert: false }).error?.details ?? [];
  if (!first || first.type === 'object.unknown') return undefined;
  const [, i, part, ...at] = first.path;
  const f = c.issues[Number(i)];
  const name = part === 'notes' ? at[1] : at[0];
  if (!f || name === undefined) return undefined;
  const whose = part === 'notes' ? ` of its comment ${String(Number(at[0]) + 1)}` : '';
  return `${f.ref} from ${wordsOf(repoOf(c, f.repo)).host} can't be used: the field ${String(name)}${whose} is not valid`;
}
/** The texts a collect asked for, checked; ones the host got wrong count as not read. */
function textsOf(c: Collect, end: object): CollectEnd {
  const given = field(end, 'issues');
  if (Array.isArray(given) && given.length !== c.issues.length)
    throw new UsageError('end: its issues are not the ones of this collect');
  const failed = badOfHost(c, end);
  const ms = field(end, 'ms');
  if (failed !== undefined && typeof ms === 'number') return { ms, failed };
  return mustEnd(COLLECT_END, end);
}
/** What to keep of how a collect ended: of its texts only that they came. */
function collectEnd(c: Collect, end: object): Partial<Collect> {
  if (!c.got) {
    textsOf(c, end);
    return { read: true };
  }
  const { images } = mustEnd(IMAGES_END, end);
  const { wants } = c.got;
  const own = (x: ImageEnd, i: number) => !('asset' in x) || x.asset === wants[i]?.asset;
  if (images.length !== wants.length || !images.every(own))
    throw new UsageError('end: its images are not the ones this collect wanted');
  return { end: images.map((x) => ('failed' in x ? { failed: redactFast(x.failed) } : x)) };
}

/** Keeps the image that collect `id` wants at `want`, once; its name in the session. */
function takeImage(root: string, s: string, id: string, want: number, bytes: Uint8Array): string {
  const kept = keptOf(root, s, runAt(root, s, id));
  const { collect } = kept;
  const wanted = collect?.got?.wants[want];
  if (!collect?.got || !wanted || collect.end)
    throw new UsageError(`run ${id} wants no image ${String(want)}`);
  if (wanted.asset !== undefined) return wanted.asset;
  const asset = putAsset(root, s, bytes);
  const wants = collect.got.wants.map((x) => (x === wanted ? { ...x, asset } : x));
  keep(root, s, id, { ...kept, collect: { ...collect, got: { ...collect.got, wants } } });
  return asset;
}

/**
 * Guards the texts of `issues`: other people write them (QA, PMs, developers), so nothing else is done
 * with them before. If the guard can't run it throws, and no pane is written (it fails closed).
 */
async function guardIssues(
  root: string,
  s: string,
  c: Collect,
  issues: Read,
): Promise<NonNullable<Collect['got']>> {
  const texts = issues.flatMap((f) => [f.issue.title, f.issue.body, ...f.notes.map((n) => n.body)]);
  const guarded = await guard(root, s, 'in', 'collect', texts);
  const failed = guarded.results.find((r) => r.failed);
  if (failed) throw new Error(`the guard could not run: ${failed.reason ?? ''}`);
  const held: { part: string; held: string }[] = [];
  const wants = new Map<string, { issue: number; url: string; key: string }>();
  let at = 0;
  const shown = c.issues.flatMap(({ ref, repo: name }, i) => {
    const read = issues[i];
    if (!read) return [];
    const { issue, notes } = read;
    const repo = repoOf(c, name);
    const results = guarded.results.slice(at, at + 2 + notes.length);
    at += results.length;
    // A held part stays on its host, behind a link; the pane shows only code's label for it.
    const part = (n: number, link: string) => {
      const r = results[n];
      if (!r?.ok)
        return `> Held by the guard (${heldLabel(r)}). Read it on ${wordsOf(repo).host}: <${link}>`;
      // Images are not text: the guard never sees them, and the agent never reads them through tw
      // (it may open the files itself).
      for (const { key, url } of hostOf(repo).images(r.text))
        if (!wants.has(key) && wants.size < MAX_ISSUE_IMAGES)
          wants.set(key, { issue: i, url, key });
      return r.text;
    };
    results.forEach((r, n) => {
      if (!r.ok)
        held.push({
          part: `${c.issues.length > 1 ? `${ref} ` : ''}${partName(n, notes)}`,
          held: heldLabel(r),
        });
    });
    return {
      issue: {
        ...issue,
        title: results[0]?.ok ? results[0].text : '(title held by the guard)',
        body: part(1, issue.url),
      },
      notes: notes.map((note, n) => ({
        ...note,
        body: part(n + 2, issue.url + new URL(note.url).hash),
      })),
    };
  });
  const checked = guarded.results.length;
  return { issues: shown, guard: { run: guarded.run, checked, held }, wants: [...wants.values()] };
}

/**
 * The rest of the `collect` chain, once its texts came, and once more when the images it wanted did.
 * What it was told before it was stopped is in `c`, so the same end sent again goes on from there.
 */
async function endCollect(
  root: string,
  s: string,
  base: Run,
  c: Collect,
  end: object,
): Promise<Run | Wants> {
  const run = { ...base, steps: c.done };
  let { got } = c;
  if (!got) {
    const told = textsOf(c, end);
    const read = await goOn(
      run,
      pipe<unknown>()
        .then('issue', () => {
          if ('failed' in told) throw new Error(redactFast(told.failed));
          return told.issues;
        })
        .then('guard', (issues) => guardIssues(root, s, c, issues)),
    );
    // It took its time in the agent part.
    const issueStep = read.steps[c.done.length];
    if (issueStep) issueStep.ms = told.ms;
    if (!read.output) return finish(root, s, read);
    got = read.output;
    run.steps = read.steps;
    const kept = keptOf(root, s, runAt(root, s, run.id));
    keep(root, s, run.id, { ...kept, collect: { ...c, done: read.steps, got } });
  }
  const { wants } = got;
  if (wants.length && !c.end) {
    const { seq } = keptOf(root, s, runAt(root, s, run.id));
    return { wants: wants.map(({ issue, url }) => ({ issue, url })), seq };
  }
  const { issues, guard: guarded } = got;
  const images = c.end ?? [];
  const typed = pipe<unknown>()
    .then('assets', () => {
      const failed: { file: string; why: string }[] = [];
      // The projects are private, so the page could not load an image from there: the text points at
      // the session's copy. One that did not come keeps its link (absoluteUploads).
      const local = (host: Host, text: string) => {
        let shown = text;
        for (const image of host.images(text)) {
          const { alt, url, key, file } = image;
          const came = images[wants.findIndex((x) => x.key === key)];
          const why = came
            ? 'failed' in came && came.failed
            : `over ${String(MAX_ISSUE_IMAGES)} images`;
          if (why !== false) failed.push({ file, why });
          const at = came && 'asset' in came ? assetUrl(s, came.asset) : url;
          shown = shown.replace(image.shown, () => `![${alt}](${at})`);
        }
        return shown;
      };
      const shown = c.issues.flatMap((f, i) => {
        const read = issues[i];
        if (!read) return [];
        const repo = repoOf(c, f.repo);
        const host = hostOf(repo);
        return {
          ...{ ...f, repo },
          issue: { ...read.issue, body: local(host, read.issue.body) },
          notes: read.notes.map((n) => ({ ...n, body: local(host, n.body) })),
          name: c.issues.length > 1 ? `${f.repo}-${String(f.iid)}` : 'issue',
        };
      });
      return { shown, assets: { saved: images.filter((x) => 'asset' in x).length, failed } };
    })
    .then('pane', ({ shown, assets }) => {
      const panes = writeCollected(root, s, c, shown);
      const [first] = shown;
      return {
        title: first?.issue.title,
        labels: first?.issue.labels,
        notes: shown.reduce((sum, f) => sum + f.notes.length, 0),
        repos: c.repos.map((r) => ({
          name: r.name,
          sha: r.sha,
          on_remote: r.on_remote,
        })),
        pane: panes[0],
        ...(shown.length > 1
          ? {
              issues: shown.map(({ ref, issue, notes }, i) => ({
                ref,
                title: issue.title,
                labels: issue.labels,
                notes: notes.length,
                pane: panes[i],
              })),
            }
          : {}),
        assets,
        guard: guarded,
      };
    });
  return finish(root, s, await goOn(run, typed));
}

/**
 * Writes what a collect made: a pane for each issue, whose paths it gives, the progress list, and
 * `session.json` last, so a session that was cut off never looks finished.
 */
function writeCollected(
  root: string,
  s: string,
  c: Collect,
  shown: { ref: string; repo: Repo; iid: number; issue: Issue; notes: Comment[]; name: string }[],
): string[] {
  const names = c.repos.map((r) => r.name);
  const template = c.template === undefined ? undefined : templateNamed(root, c.template);
  const [first] = shown;
  if (!first) throw new Error('no issue'); // startCollect refuses an empty --issue
  // What the session holds now, not what it held before the fetch and the guard.
  return inSession(root, s, () => {
    const old = sessionAt(root, s);
    const kept = Object.entries(old?.steps ?? {}).filter(([, d]) => names.includes(d.repo));
    const session: Session = {
      title: first.issue.title,
      issue: { repo: first.repo.name, iid: first.iid, url: first.issue.url },
      ...(shown.length > 1
        ? {
            issues: shown.map(({ repo, iid, issue }) => ({
              repo: repo.name,
              iid,
              url: issue.url,
              title: issue.title,
            })),
          }
        : {}),
      repos: c.repos,
      steps: { ...Object.fromEntries(kept), ...c.steps },
      ...(old?.requests ? { requests: old.requests.filter((r) => names.includes(r.repo)) } : {}),
      // A judge the page turned off stays off until turned on: a refresh is no way on.
      ...(old?.guard ? { guard: old.guard } : {}),
      ...(template
        ? { template: template.name }
        : old?.template === undefined
          ? {}
          : { template: old.template }),
      // Closed while this fetched: that is newer than the wish to open it.
      ...(old?.closed !== undefined && old.closed !== c.closedBefore ? { closed: old.closed } : {}),
    };
    const typed = Object.entries(c.steps).filter(
      ([, d]) => !old || !waitsForUser(root, s, old, d.cmd),
    );
    confirmSteps(
      root,
      session,
      typed.map(([step]) => step),
    );
    // Worked out before anything is written: the template it had may be broken by now.
    const had = old?.template;
    const list =
      template && template.name !== had
        ? withRoute(
            readProgress(root, s),
            template,
            had === undefined ? undefined : readTemplate(root, had),
          )
        : undefined;
    if (list) writeAtomic(join(root, s, PROGRESS_FILE), json(list));
    const window = issueWindow(root, s);
    mkdirSync(join(root, s, window), { recursive: true });
    // The pane of an issue no longer in the session goes; what else is there is the user's.
    const names0 = new Set(shown.map((x) => x.name));
    const were = new Set(old?.issues?.map((x) => `${x.repo}-${String(x.iid)}`) ?? ['issue']);
    for (const p of panesOf(root, s, window)) {
      if (p.kind === PANE_KIND.MD && were.has(p.name) && !names0.has(p.name))
        rmSync(join(root, s, p.path), { force: true });
    }
    const panes = shown.map(({ ref, repo, issue, notes, name }) => {
      const slot = paneSlot(root, s, window, name, 'md');
      putPane(root, s, slot, issueMarkdown(ref, issue, notes, repo.web));
      return slot.path;
    });
    writeAtomic(sessionFile(root, s), json(session));
    return panes;
  });
}

/** Template `name`, for a call that names one. */
function templateNamed(root: string, name: string): Template {
  const t = readTemplate(root, name);
  if (t) return t;
  const all = allTemplates(root).map((x) => x.name);
  throw new UsageError(`no template ${JSON.stringify(name)}: ${all.join(', ')}`);
}

/**
 * Where session `s` is in its template's route: the lines on it (rules first), and what to do next
 * (`aheadDo`). A template this machine lacks, or a broken own one, is said there and stops nothing:
 * the route stands in the progress list. Undefined without a template.
 */
function routeOf(
  root: string,
  s: string,
): { lines: string[]; next?: string | undefined } | undefined {
  // `tw progress` also takes a session whose first collect failed: it has no session.json.
  const name = existsSync(sessionFile(root, s)) ? loadSession(root, s).template : undefined;
  if (name === undefined) return undefined;
  try {
    const t = readTemplate(root, name);
    if (!t)
      return {
        lines: [`${name} is not on this machine; go on by the progress list, which has its route`],
      };
    const made = windowDirs(root, s).map((w) => w.name);
    const list = ahead(t, readProgress(root, s), made);
    const rules = list.length ? t.rules : [];
    return {
      lines: [...rules.map((r) => `rule: ${r}`), ...aheadLines(list)],
      next: aheadDo(s, list),
    };
  } catch (err) {
    return { lines: [`${message(err)}; go on by the progress list, which has its route`] };
  }
}

// ---- windows, panes and the tree chain ------------------------------------------------------

/** The number the next new window gets: after the issue's, and never 9. */
function nextNumber(windows: readonly WindowDir[]): number {
  const next = Math.max(issueFirst(windows) ? 0 : 1, ...windows.map((w) => w.n)) + 1;
  return next === CHANGES_WINDOW.n ? next + 1 : next;
}

/** The window named `name`, made with the next number (never 9) when the session has none. */
export function newWindow(root: string, s: string, name: string): { id: string; n: number } {
  if (!NAME.test(name))
    throw new UsageError(`window name ${JSON.stringify(name)} must match ${String(NAME)}`);
  return inSession(root, s, () => {
    loadSession(root, s); // in the lock: `tw forget` may have held it
    const all = windowDirs(root, s);
    const found = all.find((w) => w.name === name);
    if (found) return { id: found.id, n: found.n };
    const n = nextNumber(all);
    const id = `${String(n)}-${name}`;
    mkdirSync(join(root, s, id));
    chat(root, s, { from: 'claude', kind: 'window', window: id });
    return { id, n };
  });
}

/**
 * Adds pane `name` to window `n`, or replaces the pane of that name in place (same number). A
 * `tree` pane runs the `tree` chain (parse → validate at the pinned sha → render → guard → pane),
 * and the file is written only when it passes, so a ✗ run keeps the previous pane. Its output is
 * `{ok, problems, ascii, questions: [{id, answered}], pane}`; on ✗ the problems are in the
 * failing step's `note`. A new pane's tree is checked before that (`firstTree`). With a repo's folder gone its code is read in another checkout, as the
 * validate step's note says (checkout.ts `codeAt`). The guard step makes the run ✗ when the render
 * is held or carries a secret or personal data: a tree must say what the code says, so it is never
 * redacted silently.
 * `md` and `log` panes are the agent's text going out: they are guarded and written redacted, and
 * a held one is not written (this throws). `finish` makes the pane's text of the guarded one.
 */
export async function splitWindow(
  root: string,
  s: string,
  n: number,
  name: string,
  kind: PaneKind,
  text: string,
  finish = (clean: string) => clean,
): Promise<{ pane: string; run?: Run; guard?: string }> {
  const session = loadSession(root, s);
  if (!NAME.test(name))
    throw new UsageError(`pane name ${JSON.stringify(name)} must match ${String(NAME)}`);
  const w = windowAt(root, s, n);
  /** The pane written, in the slot that is its own at that moment. */
  const put = (clean: string): string =>
    inSession(root, s, () => {
      const slot = paneSlot(root, s, w, name, kind);
      putPane(root, s, slot, clean);
      return slot.path;
    });
  if (kind !== PANE_KIND.TREE) {
    const guarded = await guard(root, s, 'out', 'split-window', [text]);
    return { pane: put(finish(passedOut(guarded))), guard: guarded.run };
  }
  let input: unknown = text;
  try {
    input = JSON.parse(text) as unknown;
  } catch {
    // The parse step reports it.
  }
  let pane = paneSlot(root, s, w, name, kind).path;
  if (!existsSync(join(root, s, pane))) firstTree(input, codeAt(root, s, session).repos);
  const code = codeAt(root, s, session);
  const run = await chained(
    root,
    s,
    'tree',
    input,
    pane,
    pipe<unknown>()
      .then('parse', (value) => {
        if (typeof value === 'string') JSON.parse(value);
        return value;
      })
      .then('validate', (value, say) => {
        const v = checked(value, code.repos);
        sayElsewhere(code, say);
        return v;
      })
      // The validated tree goes on beside its render: the pane step reads its questions.
      .then('render', (v) => ({ tree: v.tree, ascii: renderAscii(v.tree) }))
      .then('guard', async ({ tree, ascii }) => {
        const guarded = await guard(root, s, 'out', 'tree', [ascii]);
        const r = guarded.results[0];
        passedOut(guarded);
        const kinds = Object.keys(r?.redactions ?? {});
        if (kinds.length) {
          throw new Error(
            `the tree carries ${kinds.join(', ')}: a tree is never redacted silently, so take ` +
              `it out of the input (guard run ${guarded.run})`,
          );
        }
        return { tree, ascii };
      })
      .then('pane', ({ tree, ascii }, say) => {
        pane = put(json(input));
        const bare = tree.questions.filter((q) => q.answer === undefined && !q.context);
        if (bare.length)
          say(`▲ no context for ${bare.map((q) => q.id).join(', ')}: say why it matters`);
        return {
          ok: true,
          problems: [],
          ascii,
          questions: tree.questions.map((q) => ({ id: q.id, answered: q.answer !== undefined })),
          pane,
        };
      }),
    {
      post: (done) => {
        done.pane = pane; // another pane may have taken the number since the start
      },
    },
  );
  return { pane, run };
}

/**
 * The `decide` chain on a tree pane (`<window>/<n>-<name>.tree.json`): read → decide → validate →
 * render → pane. Output: `{applied: {q, option, label}, open_questions, changed: [{node, before,
 * after}], ascii, pane}`, where `changed` is each node whose drawn line(s) the decision changed
 * (null: the node was not there, or is gone). An unknown question or option, or one already
 * answered, is a ✗ run that changes nothing. With a repo's folder gone its code is read in another
 * checkout, as the read step's note says; with none, that note says what to do (checkout.ts
 * `goneText`) and nothing changes either. `before` is the page's decision line, written to the
 * chat just before the run's own line. `re` (`tw decide --re`) is the page message the decision
 * comes from, usually an answer in words: acked `working` at the start, and answered when the run
 * went through (see `finish`).
 */
export async function decidePane(
  root: string,
  s: string,
  pane: string,
  q: string,
  option: string,
  opts: {
    before?: ChatEntry | undefined;
    re?: string | undefined;
    /** `tw decide --new`: the answer is an option to add, `option`'s label, with these patches. */
    add?: Patch[] | undefined;
  } = {},
): Promise<Run> {
  const session = loadSession(root, s);
  if (!PANE_PATH.exec(pane)?.[1] || kindOf(pane) !== PANE_KIND.TREE)
    throw new UsageError(`${pane} is not a tree pane`);
  if (opts.re !== undefined) ackTarget(root, s, opts.re, ACK.WORKING);
  const file = join(root, s, pane);
  const code = codeAt(root, s, session);
  // One decision at a time, each on the tree the last one left. A lock of its own: this one is held
  // while git reads the code.
  return withLongLock(root, `${s}.decide`, DECIDE_WAIT_MS, () =>
    chained(
      root,
      s,
      CHAIN.DECIDE,
      { pane, q, option },
      pane,
      pipe<{ pane: string; q: string; option: string }>()
        .then('read', (_input, say) => {
          const text = readFileSync(file, 'utf8');
          const old = readTree(file, pane);
          // What the tree drew before, to tell what the decision changed (none if it no longer
          // validates at the pinned sha).
          const v = validate(old, code.repos);
          sayElsewhere(code, say);
          return { old, text, before: v.ok ? nodeTexts(v.tree) : null };
        })
        .then('decide', async ({ old, ...v }) => {
          if (!opts.add) return { ...v, option, tree: decide(old, q, option) };
          await guardOption(root, s, option, opts.add);
          const added = withOption(old, q, option, opts.add);
          return { ...v, option: added.option, tree: decide(added.tree, q, added.option) };
        })
        .then('validate', (v, say) => {
          const resolved = checked(v.tree, code.repos).tree;
          sayElsewhere(code, say);
          return { ...v, resolved };
        })
        .then('render', ({ tree, text, before, resolved, option: chosen }) => {
          const after = nodeTexts(resolved);
          const changed = before ? changedNodes(before, after) : [];
          return { tree, text, changed, chosen, ascii: renderAscii(resolved) };
        })
        .then('pane', ({ tree, text, changed, chosen, ascii }) => {
          inSession(root, s, () => {
            if (readFileSync(file, 'utf8') !== text)
              throw new Error(`${pane} was replaced meanwhile: read it and decide again`);
            writeAtomic(file, json(tree));
          });
          const label = tree.questions
            .find((x) => x.id === q)
            ?.options.find((o) => o.id === chosen)?.label;
          return {
            applied: { q, option: chosen, label: label ?? chosen },
            open_questions: tree.questions.filter((x) => x.answer === undefined).map((x) => x.id),
            changed,
            ascii,
            pane,
          };
        }),
      { before: opts.before, ...(opts.re !== undefined ? { extra: { re: opts.re } } : {}) },
    ),
  );
}

/** Guards a new option's texts, as a tree's render is: held or redacted, it is not added. */
async function guardOption(root: string, s: string, label: string, apply: Patch[]) {
  const guarded = await guard(root, s, 'out', 'decide', [`${label}\n${JSON.stringify(apply)}`]);
  passedOut(guarded);
  const kinds = Object.keys(guarded.results[0]?.redactions ?? {});
  if (kinds.length) throw new Error(`the option carries ${kinds.join(', ')}: take it out`);
}

/** The one patch field that is no text. */
const VALUES = PATCH_FIELDS[0];
/** `--set <node>.<field>=<text>` (no text: the field goes; `values` takes JSON) as patches. */
function patchOf(arg: string): Patch {
  const [, node, name, value = ''] = /^([a-z0-9][a-z0-9-]*)\.(\w+)=(.*)$/.exec(arg) ?? [];
  if (node === undefined || !isOneOf(PATCH_FIELDS, name))
    throw new UsageError(
      `--set ${arg}: expected <node>.<field>=<text>, the field one of ${PATCH_FIELDS.join(', ')}`,
    );
  const set: unknown = value === '' ? null : name === VALUES ? JSON.parse(value) : value;
  // The tree's schema checks the value in the chain's `validate`.
  return { node, set: { [name]: set } as Patch['set'] };
}

/**
 * `tw question`: a plain question on the page, as the next ❓ of the session's `questions` pane
 * (question.ts). It approves nothing. A closed session is a BusyError: nobody would see it, so it is
 * asked in the terminal. `re` is the page message it goes back to, acked `working`.
 */
export async function question(
  root: string,
  s: string,
  asked: Asked,
  opts: { re?: string | undefined } = {},
): Promise<Run> {
  const session = loadSession(root, s);
  if (opts.re !== undefined) ackTarget(root, s, opts.re, ACK.WORKING);
  if (isClosed(root, s)) throw new BusyError(`session ${s} is closed: ask in the terminal`);
  const at = { issue: session.issue.iid, repo: session.repos[0]?.name ?? session.issue.repo };
  return withLongLock(root, `${s}.decide`, DECIDE_WAIT_MS, async () => {
    const w = newWindow(root, s, QUESTIONS);
    const old = panesOf(root, s, w.id).find((p) => p.name === QUESTIONS);
    const tree = old ? readTree(join(root, s, old.path), old.path) : null;
    const next = withQuestion(tree, at, asked).tree;
    const { run } = await splitWindow(root, s, w.n, QUESTIONS, PANE_KIND.TREE, json(next));
    if (!run) throw new Error('no run');
    if (opts.re !== undefined && run.ok)
      chat(root, s, {
        from: FROM.CLAUDE,
        kind: CHAT_KIND.ACK,
        re: opts.re,
        state: ACK.WORKING,
        note: 'a question waits for you in the bell',
      });
    return run;
  });
}

/** `treeAscii` of the pane `<s>:<n>.<pane>`, which must be a tree. */
function treeText(root: string, ref: string): ReturnType<typeof treeAscii> {
  const { s, pane } = resolvePaneRef(root, ref);
  if (pane.kind !== PANE_KIND.TREE)
    throw new UsageError(`${ref} is a ${pane.kind} pane, not a tree`);
  return treeAscii(root, s, pane.path);
}

const realPath = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * `tw sessions`: the open sessions, the newest activity first, with `cwd` only those one of whose
 * repos holds that folder. `port`: the page's.
 */
function activeSessions(root: string, port: number, cwd?: string): ActiveSession[] {
  const here = cwd === undefined ? undefined : realPath(cwd);
  const open = sessionIds(root).flatMap((s) => {
    try {
      const { title, repos, closed } = loadSession(root, s);
      const holds = (dir: string) => here === dir || here?.startsWith(`${dir}/`);
      if (closed !== undefined) return [];
      if (here !== undefined && !repos.some((r) => holds(realPath(r.path)))) return [];
      const last = statSync(join(root, s, CHAT_FILE), { throwIfNoEntry: false })?.mtimeMs ?? 0;
      return [{ s, title, last }];
    } catch {
      return []; // being written, or a folder that is no session
    }
  });
  open.sort((x, y) => y.last - x.last);
  return open.map(({ s, title }) => ({
    s,
    title,
    page: 'up',
    url: `http://localhost:${String(port)}/?s=${s}`,
    ...(isWatched(root, s) ? {} : { watch: watchCommand(root, s) }),
  }));
}

/** How long a decision waits for the one before it. */
const DECIDE_WAIT_MS = 30_000;
/** At most this many changed nodes in a decide run's output. */
const MAX_CHANGED = 20;

/** The nodes whose drawn text differs between two renders, in the order they are drawn after. */
function changedNodes(
  before: Map<string, string>,
  after: Map<string, string>,
): { node: string; before: string | null; after: string | null }[] {
  const out: { node: string; before: string | null; after: string | null }[] = [];
  for (const [node, text] of after) {
    const was = before.get(node);
    if (was !== text) out.push({ node, before: was ?? null, after: text });
  }
  for (const [node, text] of before)
    if (!after.has(node)) out.push({ node, before: text, after: null });
  return out.slice(0, MAX_CHANGED);
}

/**
 * The ASCII render of a tree pane at the session's pinned sha (`ok: false` lists the problems).
 * `elsewhere`: the repos whose folder is gone, read in another checkout (checkout.ts `codeAt`); a
 * cited repo that can be read nowhere throws what to do (FolderGoneError).
 */
export function treeAscii(
  root: string,
  s: string,
  pane: string,
): { ok: boolean; problems: string[]; ascii: string; elsewhere: string[] } {
  const code = codeAt(root, s, loadSession(root, s));
  const input: unknown = JSON.parse(readFileSync(join(root, s, pane), 'utf8'));
  const v = validate(input, code.repos);
  const { elsewhere } = code;
  return {
    ok: v.ok,
    problems: v.problems,
    ascii: v.ok ? renderAscii(v.tree) : '',
    elsewhere,
  };
}

// ---- the run chain --------------------------------------------------------------------------

export interface RunOutput {
  exit: number;
  ms: number;
  failures: Failure[];
  /** The result line and level read from the log (chain.ts `summarizeLog`): counts, never log text. */
  result: Result;
  /**
   * The log's last TAIL_LINES lines, redacted; a held tail is one marker line. The CLI prints it
   * only when the run needs a summary (`printRun`).
   */
  tail: string[];
  pane: string;
  /** The checkout's commit as the step started, `+ uncommitted changes` when it had any. */
  commit?: string;
  /** The guard over the tail and the failure names: its run, and code's label for each hold. */
  guard?: { run: string; held: string[] };
}

/** What a step's result says beside its log's counts; each makes a ✓ a ▲. */
const LEFT_NOTE = 'left a process running, now stopped';
const DROPPED_NOTE = 'lines are missing in the log';

/** A log line as a terminal leaves it: escapes stripped, and only what follows the last `\r`. */
function logLine(line: string): string {
  const plain = stripAnsi(line).replace(/\r$/, '');
  return plain.slice(plain.lastIndexOf('\r') + 1);
}

/** How a step ended, as the agent part (runner.ts) saw it; `failed`: why it did not start. */
type StepEnd = { exit: number; ms: number; left: boolean; commit: string } | { failed: string };
/** What became of a ladder's rung: its run, or why it was refused. */
type RungAt = { run: string } | { refused: string };
/**
 * What the app keeps beside the record of a run the agent part works on, until its result is written:
 * `runs/.<id>.report.json`. `seq` is the last report it took. Its log was `size` bytes long then, in
 * the file `gen` names: whatever is in it past `size` came from a report the app stopped in.
 */
interface Kept {
  seq: number;
  log?: { size: number; gen: string; dropped: boolean };
  step?: { cmd: string; repo: string; end?: StepEnd };
  deploy?: { apps: Wanted[]; end?: DeployEnd };
  red?: RedAsked & { end?: RedEnd };
  /** A ladder's, by the rung's place in its list. */
  rungs?: Record<string, RungAt>;
  collect?: Collect;
}
/** What a `red` checks: `files` are the ones its report may name. */
interface RedAsked {
  repo: string;
  commit: string;
  /** What `commit` holds: the same in a commit that only says it in other words. */
  tree: string;
  base: string;
  branch: string;
  /** There was work that is not in `commit`. */
  dirty: boolean;
  keeps?: string;
  files: string[];
}
/** What each state of an app at the end of a deploy counts as. */
const DEPLOY_LEVEL: Readonly<Record<DeployApp['state'], Level>> = {
  deployed: LEVEL.SUCCESS,
  waiting: LEVEL.ERROR,
  rolling: LEVEL.ERROR,
  'rolled-back': LEVEL.ERROR,
  reverted: LEVEL.ERROR,
  unreachable: LEVEL.CRITICAL,
};
const COMMIT = /^(?:[0-9a-f]{7,40}(?: \+ uncommitted changes)?)?$/;
const MAX_EXIT = 255;
const END_SCHEMA = Joi.alternatives<StepEnd>(
  Joi.object({
    exit: Joi.number().integer().min(0).max(MAX_EXIT).required(),
    ms: Joi.number().integer().min(0).required(),
    left: Joi.boolean().required(),
    commit: TEXT.pattern(COMMIT).required(),
  }),
  Joi.object({ failed: TEXT.max(MAX_FAILED_CHARS).required() }),
);
/** An app of `tw deploy`: a repo of the session, and the commit dev must run, or its start. */
interface Wanted {
  repo: string;
  target: string;
}
const WANTED = Joi.array().items(
  Joi.object<Wanted>({ repo: TEXT.required(), target: TEXT.required() }),
);
const MS = Joi.number().integer().min(0);
const WHOLE_SHA = /^[0-9a-f]{40,64}$/;
const DEPLOY_END = Joi.alternatives<DeployEnd>(
  Joi.object({
    fetch: MS.required(),
    wait: MS.required(),
    apps: Joi.array()
      .items(
        Joi.object<DeployApp>({
          repo: TEXT.required(),
          target: TEXT.pattern(WHOLE_SHA).required(),
          deployed: TEXT.pattern(SHA).allow(null).required(),
          state: Joi.valid(...Object.keys(DEPLOY_LEVEL)).required(),
          after_ms: MS,
          text: TEXT.max(MAX_FAILED_CHARS)
            .pattern(/^[^\r\n]+$/)
            .required(),
        }),
      )
      .required(),
  }),
  Joi.object({
    fetch: MS.required(),
    wait: MS,
    failed: TEXT.max(MAX_FAILED_CHARS).required(),
    gone: Joi.valid(true),
  }),
);
const KEPT_SCHEMA = Joi.object<Kept>({
  seq: Joi.number().required(),
  log: Joi.object({
    size: Joi.number().required(),
    gen: TEXT.required(),
    dropped: Joi.boolean().required(),
  }),
  step: Joi.object({ cmd: TEXT.required(), repo: TEXT.required(), end: END_SCHEMA }),
  deploy: Joi.object({ apps: WANTED.required(), end: DEPLOY_END }),
  red: Joi.object({
    ...{ repo: TEXT.required(), commit: TEXT.required(), tree: TEXT.required() },
    ...{ base: TEXT.required(), branch: TEXT.required(), dirty: Joi.boolean().required() },
    keeps: TEXT,
    files: Joi.array().items(TEXT).required(),
    end: RED_END,
  }),
  rungs: Joi.object().pattern(
    Joi.string(),
    Joi.alternatives(
      Joi.object({ run: TEXT.required() }),
      Joi.object({ refused: TEXT.required() }),
    ),
  ),
  collect: COLLECT_SCHEMA,
});
const keptFile = (root: string, s: string, id: string) =>
  join(root, s, 'runs', `.${id}.report.json`);
const readKept = (root: string, s: string, id: string): Kept | null => {
  const file = keptFile(root, s, id);
  if (!existsSync(file)) return null;
  return mustShape(file, JSON.parse(readFileSync(file, 'utf8')), KEPT_SCHEMA);
};
const keep = (root: string, s: string, id: string, kept: Kept) => {
  writeAtomic(keptFile(root, s, id), json(kept));
};

/** The log of a run the agent part works on, as `keep` has it; its file is `path` of session `s`. */
const logOf = (root: string, s: string, path: string): NonNullable<Kept['log']> => {
  const st = statSync(join(root, s, path));
  return { size: st.size, gen: genOf(st), dropped: false };
};

/** What the agent part gets of a run it began: `cmd` is the only command it may run, in `cwd`. */
interface Begun {
  run: string;
  pane: string;
  cmd?: string;
  cwd?: string;
  /** A collect's: where each issue is. None: a repo could not be pinned, and the run has ended. */
  issues?: (OnHost & { iid: number })[];
  /** A deploy's: where each app says what it runs, and its checkout. */
  apps?: (Wanted & { url: string; path: string })[];
  /** A red's: the tests to run on the old and the new code of the checkout `cwd`. */
  red?: RedPlan;
}
interface Who {
  /** The process that runs the step: the agent part's. */
  pid: number;
  re?: string | undefined;
}

/**
 * Starts the `run` chain of step `step` for the agent part (`tw run`), which runs it: checks the
 * step, takes its log pane `<n>-runs/<m>-<step>.log` (window `runs` made when missing) and writes the
 * running record. `alone`: no other run of the session may run beside it
 * (a ladder's `integration!`), and while it runs no other starts; `parent`: the ladder it is a
 * rung of, which does not count, kept on the rung's record. Either way a clash is a BusyError
 * (exit 3); a step nobody confirmed here and a repo whose folder is gone are refused too, saying what
 * to do (steps.ts `mayRun`, checkout.ts `needFolders`). `re`: the page message it works on (see
 * `begin` and `finish`). Whatever is refused gives no command.
 */
function startStep(
  root: string,
  s: string,
  step: string,
  { pid, re, alone, parent }: Who & { alone?: boolean; parent?: string },
): Begun {
  const session = loadSession(root, s);
  const { def, repo } = stepOf(root, s, session, step);
  if (re !== undefined) ackTarget(root, s, re, ACK.WORKING);
  // The check and the record it reads go together, or two runs started at once both pass it.
  const begun = inSession(root, s, () => {
    checkAlone(root, s, step, !!alone, parent);
    const slot = paneSlot(root, s, newWindow(root, s, RUNS_WINDOW).id, step, 'log');
    // A new file, not the last run's cut short: a reader at an offset in that one starts over.
    putPane(root, s, slot, `${redactFast(`$ ${def.cmd}`)}\n`);
    const id = runId();
    heard.set(id, Date.now());
    const log = logOf(root, s, slot.path);
    keep(root, s, id, { seq: 0, log, step: { cmd: redactFast(def.cmd), repo: repo.name } });
    return begin(root, s, id, CHAIN.RUN, { step }, slot.path, {
      pid,
      ...(alone ? { alone: true } : {}),
      ...(parent !== undefined ? { parent } : {}),
      ...(re !== undefined ? { re } : {}),
    });
  });
  return { run: begun.id, pane: begun.pane ?? '', cmd: def.cmd, cwd: repo.path };
}

/** A ladder's rungs, as its record names them (`integration!` runs alone). */
const rungSpecs = (specs: readonly string[]) =>
  specs.map((x) => ({ step: x.replace(/!$/, ''), alone: x.endsWith('!') }));

/**
 * Starts the `ladder` chain (`tw ladder`), whose rungs the agent part then starts one by one
 * (`startRung`), each a `run` of its own (its card, its log pane, its result). It is refused before
 * the first when any rung's step would be. `re`: the page message it works on, acked by the ladder
 * alone, never by its rungs (see `begin` and `finish`).
 */
function startLadder(root: string, s: string, specs: string[], { pid, re }: Who): Begun {
  const session = loadSession(root, s);
  if (!specs.length) throw new UsageError('ladder <s> <step>[!]…: name the steps in order');
  for (const r of rungSpecs(specs)) stepOf(root, s, session, r.step);
  if (re !== undefined) ackTarget(root, s, re, ACK.WORKING);
  const pane = newWindow(root, s, RUNS_WINDOW).id;
  const id = runId();
  heard.set(id, Date.now());
  keep(root, s, id, { seq: 0, rungs: {} });
  begin(root, s, id, CHAIN.LADDER, { rungs: specs }, pane, {
    pid,
    ...(re === undefined ? {} : { re }),
  });
  return { run: id, pane };
}

/** What a run the agent part works on has beside its record; throws for any other run. */
function keptOf(root: string, s: string, run: Run): Kept {
  const kept = readKept(root, s, run.id);
  if (!kept || run.state !== RUN_STATE.RUNNING)
    throw new Error(`run ${run.id} takes no report: it has ended, or is not the agent part's`);
  return kept;
}
/** Run `id` of session `s`, from its record. */
function runAt(root: string, s: string, id: string): Run {
  sessionDir(root, s);
  if (!RUN_ID.test(id))
    throw new UsageError(`run id ${JSON.stringify(id)} must match ${String(RUN_ID)}`);
  const file = runFile(root, s, id);
  if (!existsSync(file)) throw new NoSessionError(`no run ${id} in session ${s}`);
  return loadRun(file);
}

/**
 * Starts rung `rung` of ladder `ladder`: its step and whether it runs alone are the ladder's own.
 * Asked again, when the answer was lost, it gives the run it began already. Why a rung could not
 * start is kept for the ladder's result.
 */
function startRung(root: string, s: string, ladder: string, rung: number, pid: number): Begun {
  const parent = runAt(root, s, ladder);
  const kept = keptOf(root, s, parent);
  const spec = kept.rungs && rungSpecs(ladderSteps(parent))[rung];
  if (!spec) throw new UsageError(`run ${ladder} has no rung ${String(rung)}`);
  const at = (now: RungAt) => {
    keep(root, s, ladder, { ...kept, rungs: { ...kept.rungs, [rung]: now } });
  };
  const begun = unfinishedRuns(root, s).find(
    (r) =>
      r.parent === ladder &&
      r.pid === pid &&
      stepName(r) === spec.step &&
      readKept(root, s, r.id)?.seq === 0,
  );
  if (begun) {
    at({ run: begun.id });
    const { def, repo } = stepOf(root, s, loadSession(root, s), spec.step);
    return { run: begun.id, pane: begun.pane ?? '', cmd: def.cmd, cwd: repo.path };
  }
  const had = kept.rungs?.[rung];
  if (had && 'run' in had) throw new Error(`rung ${spec.step} ran already (run ${had.run})`);
  try {
    const now = startStep(root, s, spec.step, { pid, alone: spec.alone, parent: ladder });
    at({ run: now.run });
    return now;
  } catch (err) {
    at({ refused: message(err) });
    throw err;
  }
}

/** One report of the agent part about a run it works on. */
interface Report {
  seq: number;
  /** Whole lines of the step's output, as it wrote them. */
  log?: string;
  /** So many lines before `log` were let go: they waited too long for the app, or were too long. */
  dropped?: number;
  end?: object;
}

/** `kept` with how its run ended, which is checked. */
function withEnd(kept: Kept, end: object): Kept {
  const { step, deploy, red, collect } = kept;
  if (collect) return { ...kept, collect: { ...collect, ...collectEnd(collect, end) } };
  if (step) return { ...kept, step: { ...step, end: mustEnd(END_SCHEMA, end) } };
  if (deploy) {
    const told = mustEnd(DEPLOY_END, end);
    const { apps } = deploy;
    const same = (x: Wanted, i: number) =>
      x.repo === apps[i]?.repo && x.target.startsWith(apps[i].target);
    if ('apps' in told && !(told.apps.length === apps.length && told.apps.every(same)))
      throw new UsageError('end: its apps are not the ones of this deploy');
    return { ...kept, deploy: { apps, end: told } };
  }
  if (red) {
    const told = mustEnd(RED_END, end);
    const ran = 'failed' in told ? [] : [...told.old, ...told.now];
    const other = ran.find((x) => !red.files.includes(x.path));
    if (other) throw new UsageError(`end: ${other.path} is not a file of this check`);
    return { ...kept, red: { ...red, end: told } };
  }
  if (Object.keys(end).length) throw new UsageError('end: a ladder’s is empty');
  return kept;
}

/**
 * Takes a report. The next number's lines are redacted and go into the log, once: `seq` and the log's
 * length are saved after them, and what a report the app stopped in had written is cut off first. A
 * number it had already changes nothing. Returns whether the run is over and wants its result.
 */
function takeReport(root: string, s: string, id: string, report: Report): boolean {
  const run = runAt(root, s, id);
  // Its last answer was lost.
  if (run.state === RUN_STATE.DONE && report.end) return true;
  const kept = keptOf(root, s, run);
  const { log: at } = kept;
  const { seq, log = '', dropped = 0, end } = report;
  if (log && !log.endsWith('\n')) throw new UsageError('log: whole lines only');
  if (!at && (log || dropped)) throw new UsageError(`a ${run.chain} has no log`);
  const { collect } = kept;
  // The texts of a collect are never kept, so the same end comes with them once more.
  const again = collect?.read && seq <= kept.seq;
  const now = end && !again ? withEnd(kept, end) : { ...kept };
  const over = collect ? collect.read && (!collect.got || collect.end) : false;
  if ((kept.step?.end ?? kept.deploy?.end ?? kept.red?.end ?? over) && seq > kept.seq)
    throw new Error(`run ${id} takes no report: its ${run.chain} has ended`);
  if (seq > kept.seq + 1) throw new UsageError(`seq: ${String(kept.seq + 1)} is next`);
  if (seq === kept.seq + 1) {
    if (at) {
      const file = join(root, s, run.pane ?? '');
      if (genOf(statSync(file)) !== at.gen)
        throw new Error(`run ${id} was lost, and another run of ${stepName(run)} has its log now`);
      truncateSync(file, at.size);
      const lines = log
        .split('\n')
        .slice(0, -1)
        .map((line) => redactFast(logLine(line)));
      if (dropped) lines.unshift(droppedLine(dropped));
      // Every line is redacted (fixed-shape secrets, PII) before it reaches the disk; gitleaks
      // re-redacts the whole log once the step ends. ponytail: a secret only gitleaks knows can show
      // in the log until then.
      if (lines.length) appendFileSync(file, `${lines.join('\n')}\n`);
      now.log = { ...at, size: statSync(file).size, dropped: at.dropped || dropped > 0 };
    }
    keep(root, s, id, { ...now, seq });
  }
  if (heard.get(id) !== Infinity) heard.set(id, Date.now());
  return end !== undefined;
}
const droppedLine = (n: number) =>
  `[tw: ${String(n)} line${n === 1 ? ' is' : 's are'} missing here: over 1 MB long, or over 16 MB waited while the app was away]`;
function mustEnd<T>(schema: Joi.AlternativesSchema<T>, end: object): T {
  const read = schema.required().validate(end, { convert: false });
  if (read.error) throw new UsageError(`end: ${read.error.message}`);
  return read.value;
}

/**
 * The record of a run whose end was reported, its result worked out now unless it was before; a
 * collect whose texts came may first want images.
 */
async function endedRun(
  root: string,
  s: string,
  id: string,
  { end, origin }: { end: object; origin: string },
): Promise<Run | Wants> {
  const run = runAt(root, s, id);
  if (run.state === RUN_STATE.DONE) return run;
  const kept = keptOf(root, s, run);
  // It needs the agent part no more, so its going away changes nothing.
  heard.set(id, Infinity);
  try {
    const done = await (kept.step
      ? endStep(root, s, run, kept, kept.step)
      : kept.deploy
        ? endDeploy(root, s, run, kept.deploy, kept.log)
        : kept.red
          ? endRed(root, s, run, kept.red, origin)
          : kept.collect
            ? endCollect(root, s, run, kept.collect, end)
            : endLadder(root, s, run, kept));
    if ('wants' in done) return done;
    rmSync(keptFile(root, s, id), { force: true });
    return done;
  } finally {
    heard.delete(id);
  }
}

/** Lets gitleaks redact the whole log `file` once it has ended; `say` hears when it could not. */
async function redactLog(root: string, file: string, say: (note: string) => void): Promise<void> {
  try {
    const all = await redactAll(readFileSync(file, 'utf8'), defaultDeps(root));
    if (Object.keys(all.redactions).length) writeAtomic(file, all.text);
  } catch (err) {
    say(
      `gitleaks did not read the log, so it may show a secret of a kind tw does not know: ${message(err)}`,
    );
  }
}

/**
 * The rest of the `run` chain, once its step ended: pulls the failures out of the log, then guards
 * what the agent will read (the tail and the failure names, into the agent) after gitleaks re-redacts
 * the whole log. A held tail or failure list is replaced by a marker with code's label. A non-zero
 * exit does not stop the chain; the run is ✗ when the exit is not 0, or when the log shows an error
 * all the same (`bun test | tee log` exits as tee does), and never ✓ when lines are missing in the
 * log. Output: RunOutput.
 */
function endStep(
  root: string,
  s: string,
  begun: Run,
  kept: Kept,
  at: NonNullable<Kept['step']>,
): Promise<Run<RunOutput>> {
  const pane = begun.pane ?? '';
  const file = join(root, s, pane);
  const typed = pipe<unknown>()
    .then('exec', () => {
      const { end } = at;
      if (!end || 'failed' in end) {
        const session = loadSession(root, s);
        // It went since the check: say that, not Bun's ENOENT.
        needFolders(
          root,
          s,
          session,
          session.repos.filter((r) => r.name === at.repo),
        );
        throw new Error(redactFast(end?.failed ?? 'the step did not end'));
      }
      return end;
    })
    .then('failures', ({ exit, ms, left, commit }): Omit<RunOutput, 'guard'> => {
      const lines = readFileSync(file, 'utf8').split('\n').slice(1); // after the `$ cmd` line
      if (lines[lines.length - 1] === '') lines.pop();
      const log = lines.join('\n');
      const failures = extractFailures(log);
      const result = summarizeLog(log, exit, at.cmd);
      for (const note of [left && LEFT_NOTE, kept.log?.dropped && DROPPED_NOTE]) {
        if (!note) continue;
        result.text += ` · ${note}`;
        result.level = worst([result.level, LEVEL.WARNING]);
      }
      const tail = lines.slice(-TAIL_LINES);
      return { exit, ms, failures, result, tail, pane, ...(commit ? { commit } : {}) };
    })
    .then('guard', async (out, say): Promise<RunOutput> => {
      // When it fails the guard below can't run either, so that holds the tail.
      await redactLog(root, file, say);
      const names = out.failures.map((f) => f.name);
      const guarded = await guard(root, s, 'in', 'run', [out.tail.join('\n'), names.join('\n')]);
      const [tail, failed] = guarded.results;
      const marker = (r: GuardResult | undefined) => `[held by the guard: ${heldLabel(r)}]`;
      const cleanNames = failed?.ok ? failed.text.split('\n') : [];
      return {
        ...out,
        tail: tail?.ok ? tail.text.split('\n') : [marker(tail)],
        failures: out.failures.map((f, i) => ({
          ...f,
          name: failed?.ok ? (cleanNames[i] ?? '[redacted]') : marker(failed),
        })),
        guard: {
          run: guarded.run,
          held: guarded.results.filter((r) => !r.ok).map(heldLabel),
        },
      };
    });
  return chained(root, s, CHAIN.RUN, begun.input, pane, typed, {
    begun,
    post: (run) => {
      // The step took its time in the agent part.
      if (run.steps[0] && run.output) run.steps[0].ms = run.output.ms;
      if (!run.output) return;
      const { exit, result } = run.output;
      if (exit !== 0 || result.level === LEVEL.ERROR || result.level === LEVEL.CRITICAL)
        run.ok = false;
    },
  });
}

const RUNGS = Joi.array().items(TEXT).required();
/** The steps of a ladder, `!` included, as `tw ladder` got them. */
const ladderSteps = (run: Run): string[] => shaped(field(run.input, 'rungs'), RUNGS) ?? [];

/**
 * The rest of the `ladder` chain, once the agent part is through with its rungs, from their records.
 * Output: `{rungs: [{step, alone, run, level, text}], table}`, the table being the whole ladder's (an
 * MR shows only its repo's rungs, `mrDraft`). The ladder is ✓ when every rung ran and passed.
 */
function endLadder(root: string, s: string, base: Run, kept: Kept): Run {
  const steps: Run['steps'] = [];
  const rungs = rungSpecs(ladderSteps(base)).map((r, i): Rung => {
    const at = kept.rungs?.[i];
    if (!at) {
      const text = steps.some((x) => !x.ok) ? 'not run: an earlier rung failed' : 'not run';
      return { ...r, run: null, level: null, text };
    }
    const run = 'run' in at ? runAt(root, s, at.run) : null;
    const result = run && resultOf(run);
    const ok = run?.ok === true;
    const why = 'refused' in at ? at.refused : run?.state === RUN_STATE.DONE ? 'failed' : 'lost';
    const text = result?.text ?? why;
    const ms = run?.ended ? Date.parse(run.ended) - Date.parse(run.started ?? run.ended) : 0;
    steps.push({ name: r.step, ok, ms, ...(ok ? {} : { note: text }) });
    return {
      ...r,
      run: run?.id ?? null,
      level: result?.level ?? (ok ? LEVEL.SUCCESS : LEVEL.ERROR),
      text,
    };
  });
  return finish(root, s, {
    ...base,
    steps,
    output: { rungs, table: ladderTable(loadSession(root, s), rungs) },
    ok: rungs.every((r) => r.run !== null) && steps.every((x) => x.ok),
  });
}

/**
 * The session's records still saved as running, as the page and `tw wait` see them (`asSeen`):
 * `running` while their process is alive, else `lost`.
 */
function unfinishedRuns(root: string, s: string): Run[] {
  const dir = join(root, s, 'runs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    if (!RUN_ID.test(f.replace(/\.json$/, '')) || !f.endsWith('.json')) return [];
    try {
      const run = loadRun(join(dir, f));
      return run.state === RUN_STATE.RUNNING ? [asSeen(run)] : [];
    } catch {
      return [];
    }
  });
}

/** The session's runs still running (their process alive), from their records. */
function runningRuns(root: string, s: string): Run[] {
  return unfinishedRuns(root, s).filter((r) => r.state === RUN_STATE.RUNNING);
}

/** What a run is called among the others: a check of a repo as its log pane. */
const stepName = (run: Run): string => {
  const step =
    run.chain === CHAIN.RED ? redPane(String(field(run.input, 'repo'))) : field(run.input, 'step');
  return typeof step === 'string' ? step : run.chain;
};

/**
 * What may not run beside what. A step runs once at a time (its log pane is one file). And the rule
 * of a step that runs alone (`integration!`: suites beside it can time out
 * its hooks): nothing starts while one runs, and it starts only when nothing else runs (its own
 * ladder aside). Read from the running records, so no lock file can go stale.
 */
function checkAlone(root: string, s: string, step: string, alone: boolean, parent?: string): void {
  const others = runningRuns(root, s).filter((r) => r.id !== parent);
  const same = others.find(
    (r) => (r.chain === CHAIN.RUN || r.chain === CHAIN.RED) && stepName(r) === step,
  );
  if (same)
    throw new BusyError(`${step} is running already (run ${same.id}); run it again when that ends`);
  const lone = others.find((r) => r.alone);
  if (lone)
    throw new BusyError(
      `${step} waits: ${stepName(lone)} runs alone (run ${lone.id}); run it again when that ends`,
    );
  if (alone && others.length) {
    const busy = others.map((r) => `${stepName(r)} (run ${r.id})`).join(', ');
    throw new BusyError(`${step} runs alone, but ${busy} still runs`);
  }
}

interface Rung {
  step: string;
  alone: boolean;
  /** Its own run, or null when it did not run (an earlier rung failed). */
  run: string | null;
  level: Result['level'] | null;
  text: string;
}

const RUNGS_SCHEMA = Joi.array().items(
  Joi.object<Rung>({
    step: TEXT.required(),
    alone: Joi.boolean().required(),
    run: TEXT.allow(null).required(),
    level: Joi.valid(...Object.values(LEVEL), null).required(),
    text: TEXT.required(),
  }),
);

/** A ladder run's rungs (`output.rungs`); none when the record holds no list of rungs. */
const rungsOf = (r: Run): Rung[] => shaped(field(r.output, 'rungs'), RUNGS_SCHEMA) ?? [];

const LEVEL_MARK: Readonly<Record<Result['level'], string>> = {
  success: '✓',
  warning: '▲',
  error: '✗',
  critical: '‼',
};

/** The MR's `| Rung | Command / check | Result |` table, from a ladder's rungs. */
function ladderTable(session: Session, rungs: Rung[]): string {
  const cell = (t: string) => t.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const rows = rungs.map((r) => {
    const cmd = session.steps[r.step]?.cmd ?? '';
    const result = r.level ? `${LEVEL_MARK[r.level]} ${r.text}` : r.text;
    return `| ${r.step}${r.alone ? ' (alone)' : ''} | \`${cell(redactFast(cmd))}\` | ${cell(result)} |`;
  });
  return [...tableHead('Rung', 'Command / check', 'Result'), ...rows].join('\n');
}

/**
 * Step `step` of the session and the repo it runs in, whose folder is there (checkout.ts
 * `needFolders`); an unknown step is a usage error.
 */
function stepOf(
  root: string,
  s: string,
  session: Session,
  step: string,
): { def: StepDef; repo: Repo } {
  const def = Object.hasOwn(session.steps, step) ? session.steps[step] : undefined;
  if (!def) {
    const known = Object.keys(session.steps).join(', ') || 'none';
    throw new UsageError(`unknown step ${step} (steps: ${known})`);
  }
  const repo = session.repos.find((r) => r.name === def.repo);
  if (!repo) throw new Error(`step ${step} runs in repo ${def.repo}, which session ${s} lacks`);
  mayRun(root, s, session, step, hasPasskey(root));
  needFolders(root, s, session, [repo]);
  return { def, repo };
}

/**
 * Waits for run `id` to end and returns it (`lost` when its process went away). With `minutes`,
 * returns the record still running after that long.
 */
export async function waitRun(root: string, s: string, id: string, minutes?: number): Promise<Run> {
  const until = minutes === undefined ? Infinity : Date.now() + minutes * MS_PER_MINUTE;
  for (;;) {
    const run = asSeen(runAt(root, s, id));
    if (run.state !== RUN_STATE.RUNNING || Date.now() >= until) return run;
    await Bun.sleep(WAIT_POLL_MS);
  }
}

// ---- the deploy chain (tw deploy) -------------------------------------------------------------

/**
 * The deploy's arguments checked (before anything runs, or detaches): the session and the URLs, and
 * that each app's repo has its folder, which the deploy fetches in (checkout.ts `needFolders`).
 */
function checkDeploy(
  root: string,
  s: string,
  wanted: readonly Wanted[],
  minutes: number,
): { session: Session; urls: Record<string, string> } {
  const session = loadSession(root, s);
  if (!wanted.length) throw new UsageError('deploy <s> --app <repo>=<sha>…');
  // Each app's dev version URL, by its repo name; TREE_WEB_DEPLOY_URLS (JSON) wins, for tests.
  const urls: Record<string, string> = {
    ...readConfig(root).deploy,
    ...(process.env.TREE_WEB_DEPLOY_URLS
      ? mustShape(
          'TREE_WEB_DEPLOY_URLS',
          JSON.parse(process.env.TREE_WEB_DEPLOY_URLS),
          STRING_MAP_SCHEMA,
        )
      : {}),
  };
  for (const w of wanted) {
    if (!session.repos.some((r) => r.name === w.repo))
      throw new UsageError(`--app ${w.repo}: not a repo of session ${s}`);
    if (!urls[w.repo])
      throw new UsageError(
        `--app ${w.repo}: no dev version URL is set for it in this profile. Set it with: tw config set deploy.${w.repo} <url of a JSON whose "version" is the commit dev runs>`,
      );
    if (!SHA.test(w.target))
      throw new UsageError(`--app ${w.repo}=${w.target}: expected a commit sha`);
  }
  if (!(minutes > 0)) throw new UsageError(MINUTES_USAGE);
  const names = new Set(wanted.map((w) => w.repo));
  needFolders(
    root,
    s,
    session,
    session.repos.filter((r) => names.has(r.name)),
  );
  return { session, urls };
}

/**
 * Starts the `deploy` chain (the user's deployment window) for the agent part (`tw deploy`), which waits
 * until dev runs the merged MR (deployed.ts): it gets each app's address and checkout from here. Its log
 * is `deployment/<n>-deploy.log`, a new one each time, or `deploy-2` while another deploy has that. `re`:
 * the page message it works on, acked `working` at the start; a deploy never answers it itself.
 */
function startDeploy(
  root: string,
  s: string,
  { apps, minutes, pid, re }: Who & { apps: Wanted[]; minutes: number },
): Begun {
  const { session, urls } = checkDeploy(root, s, apps, minutes);
  if (re !== undefined) ackTarget(root, s, re, ACK.WORKING);
  const begun = inSession(root, s, () => {
    const w = newWindow(root, s, 'deployment').id;
    const taken = runningRuns(root, s).map((r) => r.pane);
    let slot = paneSlot(root, s, w, 'deploy', 'log');
    for (let n = 2; taken.includes(slot.path); n++)
      slot = paneSlot(root, s, w, `deploy-${String(n)}`, 'log');
    const what = apps.map((x) => `${x.repo}=${x.target.slice(0, SHORT_SHA)}`).join(' ');
    putPane(root, s, slot, `$ tw deploy ${what}\n`);
    const id = runId();
    heard.set(id, Date.now());
    keep(root, s, id, { seq: 0, log: logOf(root, s, slot.path), deploy: { apps } });
    return begin(root, s, id, CHAIN.DEPLOY, { apps, minutes }, slot.path, {
      pid,
      ...(re === undefined ? {} : { re }),
    });
  });
  const pathOf = (repo: string) => session.repos.find((r) => r.name === repo)?.path ?? '';
  return {
    run: begun.id,
    pane: begun.pane ?? '',
    apps: apps.map((x) => ({ ...x, url: urls[x.repo] ?? '', path: pathOf(x.repo) })),
  };
}

/**
 * The rest of the `deploy` chain, once the agent part is through with it. Output: `{apps: [{repo,
 * target, deployed, state, after_ms?}], result, pane}`; the result is success when every app is
 * deployed (warning when dev names too little of its commit), error when one is not, critical when
 * one's last answer named no commit. A repo's folder that went ends it ✗, and the log says what to do.
 * The dev check (screens, DOM checks) then goes into the same window (`tw shot … --when dev`).
 */
function endDeploy(
  root: string,
  s: string,
  begun: Run,
  { apps: wanted, end }: NonNullable<Kept['deploy']>,
  log: Kept['log'],
): Promise<Run> {
  const pane = begun.pane ?? '';
  const failed = end && 'failed' in end ? end : undefined;
  const fail = () => {
    let why = redactFast(failed?.failed ?? 'the deploy did not end');
    if (failed?.gone && log) {
      try {
        const session = loadSession(root, s);
        const names = wanted.map((x) => x.repo);
        needFolders(
          root,
          s,
          session,
          session.repos.filter((r) => names.includes(r.name)),
        );
      } catch (err) {
        why = message(err);
      }
      const file = join(root, s, pane);
      const at = new Date().toISOString().slice(ISO_AT.TIME, ISO_AT.SECOND_END);
      truncateSync(file, log.size); // it may have been written before the app stopped
      appendFileSync(file, `${at} ${why}\nSTOPPED\n`);
    }
    throw new Error(why);
  };
  const typed = pipe<unknown>()
    .then('fetch', () => (failed && failed.wait === undefined ? fail() : null))
    .then('wait', () => {
      if (!end || 'failed' in end) return fail();
      const apps = end.apps.map(({ text: _text, ...app }) => app);
      const parts = end.apps.map((x) => {
        const cut = x.state === 'deployed' && (x.deployed ?? '').length < SURE_SHA;
        const level = cut ? LEVEL.WARNING : DEPLOY_LEVEL[x.state];
        return { tool: x.repo, level, text: redactFast(x.text) };
      });
      const text = parts.map((p) => p.text).join(' · ');
      return { apps, result: { level: worst(parts.map((p) => p.level)), text, parts }, pane };
    });
  return chained(root, s, CHAIN.DEPLOY, begun.input, pane, typed, {
    begun,
    post: (run) => {
      // It took its time in the agent part.
      for (const [i, ms] of [end?.fetch, end?.wait].entries())
        if (run.steps[i] && ms !== undefined) run.steps[i].ms = ms;
      if (!run.output?.apps.every((x) => x.state === 'deployed')) run.ok = false;
    },
  });
}

// ---- the red chain (tw red) ---------------------------------------------------------------------

const redPane = (repo: string) => `red-${repo}`;

interface RedOutput extends Omit<RedAsked, 'files' | 'dirty'>, Judged {
  /** What the older tests lost, old and new: for the user to decide. */
  older: OlderChange[];
  /** The files with lines that were only added around them. */
  around: string[];
  /** Why there was nothing to prove. */
  nothing?: string;
  result: Result;
  pane: string;
  /** The guard over the names and texts from the repo and its tests. */
  guard: { run: string; held: string[] };
}

/**
 * The commit repo `name` is at, and what `tw red` compares it with: where it came from `into` or, when that
 * is not given, the branch its request goes into as far as tw knows. Refused without one, saying what to do.
 */
function redTarget(root: string, s: string, name: string, into?: string) {
  const session = loadSession(root, s);
  const repo = session.repos.find((r) => r.name === name);
  if (!repo) throw new UsageError(`red ${name}: not a repo of session ${s}`);
  needFolders(root, s, session, [repo]);
  if (into !== undefined && (into.startsWith('-') || !isBranchName(repo, into)))
    throw new UsageError(`red --into ${into}: no branch name`);
  const commit = gitSays(repo.path, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  return { repo, commit, ...redBase(repo, commit, { into }) };
}
const isBranchName = (repo: Repo, name: string) =>
  git(repo.path, ['check-ref-format', `refs/heads/${name}`]).code === 0;
function redBase(repo: Repo, commit: string, going: Going): { base: string; branch: string } {
  const against = requestBase(repo, commit, going);
  if ('problem' in against) {
    const { text, command } = against.problem;
    throw new Error(command === undefined ? text : `${text} ${command}`);
  }
  return { base: against.rev, branch: against.branch };
}
const treeOf = (repo: Repo, commit: string) =>
  gitSays(repo.path, ['rev-parse', '--verify', `${commit}^{tree}`]).trim();

/**
 * Starts the `red` chain for the agent part (`tw red`): whether the new tests of the repo's commit
 * fail on the code it started from. What to run is read from git here; `keeps` is the agent's reason
 * why tests that pass there are right, and is guarded first. Without a base it is refused, saying
 * what to fetch.
 */
async function startRed(
  root: string,
  s: string,
  { repo: name, keeps, into, pid }: { repo: string; keeps?: string; into?: string; pid: number },
): Promise<Begun> {
  const { repo, commit, base, branch } = redTarget(root, s, name, into);
  const { files, carry } = readWork(repo.path, base, commit);
  const why = keeps && passedOut(await guard(root, s, 'out', 'red', [keeps]));
  const asked: RedAsked = {
    ...{ repo: name, commit, tree: treeOf(repo, commit), base, branch },
    dirty: gitSays(repo.path, ['status', '--porcelain=v1']) !== '',
    ...(why ? { keeps: why } : {}),
    files: files.map((f) => f.path),
  };
  const pane = redPane(name);
  const begun = inSession(root, s, () => {
    checkAlone(root, s, pane, false);
    const slot = paneSlot(root, s, newWindow(root, s, RUNS_WINDOW).id, pane, 'log');
    const [old, now] = [base, commit].map((sha) => sha.slice(0, SHORT_SHA));
    putPane(root, s, slot, `$ tw red ${name}\nold ${old ?? ''} (${branch}), new ${now ?? ''}\n`);
    const id = runId();
    heard.set(id, Date.now());
    keep(root, s, id, { seq: 0, log: logOf(root, s, slot.path), red: asked });
    const input = { repo: name, ...(why ? { keeps: why } : {}) };
    return begin(root, s, id, CHAIN.RED, input, slot.path, { pid });
  });
  return {
    ...{ run: begun.id, pane: begun.pane ?? '', cwd: repo.path },
    red: { base, commit, files, carry },
  };
}

/** The verdict and the lost texts as the guard leaves them: all names are one text to it, as are all paths. */
async function guardRed(
  root: string,
  s: string,
  judgedNow: Judged,
  { older, around }: { older: readonly OlderChange[]; around: readonly string[] },
) {
  const files = around.map((path) => ({ path }));
  const named = [...judgedNow.tests, ...judgedNow.failing, ...older, ...files];
  const lists = (['name', 'path', 'said'] as const).map((key) =>
    named.map((x) => String(field(x, key) ?? '').replaceAll('\n', ' ')),
  );
  const texts = [...lists.map((list) => list.join('\n')), ...older.flatMap((x) => [x.old, x.new])];
  const { run, results } = await guard(root, s, 'in', 'red', texts);
  const held = results.filter((r) => !r.ok).map(heldLabel);
  const clean = (i: number) => {
    const r = results[i];
    return r?.ok ? r.text : `[held by the guard: ${heldLabel(r)}]`;
  };
  /** `x`, the `i`-th named, with what the guard left of its own words. */
  const cleaned = <T extends { path: string }>(x: T, i: number): T => {
    const own = (['name', 'path', 'said'] as const).flatMap((key, k): [string, string][] =>
      field(x, key) === undefined
        ? []
        : [[key, results[k]?.ok ? (clean(k).split('\n')[i] ?? '[redacted]') : clean(k)]],
    );
    return { ...x, ...Object.fromEntries<string>(own) };
  };
  const { tests, failing } = judgedNow;
  const before = tests.length + failing.length;
  return {
    tests: tests.map((t, i) => cleaned(t, i)),
    failing: failing.map((t, i) => cleaned(t, tests.length + i)),
    older: older.map((x, i) => {
      const at = lists.length + 2 * i;
      const { from: _from, under: _under, ...rest } = cleaned(x, before + i);
      return { ...rest, old: clean(at), new: clean(at + 1) };
    }),
    around: files.map((x, i) => cleaned(x, before + older.length + i).path),
    stopped: judgedNow.stopped,
    guard: { run, held },
  };
}

/**
 * `older`, all there are of repo `name`, each with what the user answered in the bell: a yes to just this
 * change, or a no to any change of that old test, or of the lines around the tests in that file. The last answer counts. A yes is checked as any approval is
 * (`signedAsk`), so none comes from an edited record, another session or a save.
 */
async function decidedOlder(
  root: string,
  s: string,
  name: string,
  older: readonly OlderChange[],
  origin: string,
): Promise<OlderChange[]> {
  const said = new Map<string, 'yes' | 'no'>();
  const answers = asksOf(root, s)
    .filter((a) => a.red)
    .sort((a, b) => Date.parse(a.answered_at ?? '') - Date.parse(b.answered_at ?? ''));
  for (const { id, state, red } of answers) {
    const yes =
      state === ASK_STATE.APPROVED &&
      (await signedAsk(root, s, id, origin).then(
        () => true,
        () => false,
      ));
    if (!yes && state !== ASK_STATE.DECLINED) continue;
    for (const { sha256: change, was } of red?.changes ?? []) {
      said.set(change, yes ? 'yes' : 'no');
      said.set(was, yes ? 'yes' : 'no');
    }
  }
  const changes = changesOf(name, older);
  return older.map((x, i) => {
    const { sha256: change = '', was = '' } = changes[i] ?? {};
    const decided = said.get(change) ?? (said.get(was) === 'no' ? 'no' : undefined);
    return decided ? { ...x, decided } : x;
  });
}

/**
 * The rest of the `red` chain, once the agent part ran the tests: the verdict, worked out here from git
 * and the results, then the guard over every word of the repo and its tests. It is ✓ when each new
 * test is proven (or kept), the older ones pass and lost nothing; with nothing to prove too.
 */
function endRed(
  root: string,
  s: string,
  begun: Run,
  { files: _files, dirty, end, ...asked }: NonNullable<Kept['red']>,
  origin: string,
): Promise<Run<RedOutput>> {
  const pane = begun.pane ?? '';
  let ok = false;
  const typed = pipe<unknown>()
    .then('tests', () => {
      if (!end || 'failed' in end) throw new Error(redactFast(end?.failed ?? 'it did not end'));
      return end;
    })
    .then('verdict', (ran) => {
      const session = loadSession(root, s);
      const repos = session.repos.filter((r) => r.name === asked.repo);
      needFolders(root, s, session, repos);
      const work = readWork(repos[0]?.path ?? '', asked.base, asked.commit);
      return { work, judged: judged(work, ran, asked.keeps !== undefined) };
    })
    .then('guard', async ({ work, judged: verdict }, say): Promise<RedOutput> => {
      await redactLog(root, join(root, s, pane), say);
      const { nothing } = work;
      const all = olderOf(work, verdict.stopped);
      const older = await decidedOlder(root, s, asked.repo, all, origin);
      const clean = await guardRed(root, s, verdict, { older, around: work.around });
      const said = redResult({ ...work, older: clean.older, around: clean.around }, clean, dirty);
      ({ ok } = said);
      return { ...asked, ...clean, ...(nothing && { nothing }), result: said.result, pane };
    });
  return chained(root, s, CHAIN.RED, begun.input, pane, typed, {
    begun,
    post: (run) => {
      // The tests took their time in the agent part.
      if (run.steps[0] && end && 'ms' in end) run.steps[0].ms = end.ms;
      run.ok &&= ok;
    },
  });
}

// ---- the MR description (tw mr) -------------------------------------------------------------

/** The window `tw mr` writes each MR text to, as pane `mr-<repo>`. */
const MR_WINDOW = 'ship';
const MR_PANE = 'mr-';
/** How much of a changed line an error repeats. */
const CHANGE_CHARS = 120;

/** Oldest first, by `started` (ms); a run without it (an older record) sorts first. */
const byStarted = (a: Run, b: Run): number => {
  const [x, y] = [a.started ?? '', b.started ?? ''];
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * The finished runs, oldest first. An id names its second only (a random suffix after it), so the
 * order is by `started` (`byStarted`); the sort is stable, so ties and records from before
 * `started` keep the id order.
 */
function doneRuns(root: string, s: string): Run[] {
  const dir = join(root, s, 'runs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && RUN_ID.test(f.slice(0, -'.json'.length)))
    .sort()
    .flatMap((f) => {
      try {
        const run = loadRun(join(dir, f));
        return run.state === RUN_STATE.DONE || (run.state === undefined && run.chain !== 'guard')
          ? [run]
          : [];
      } catch {
        return [];
      }
    })
    .sort(byStarted);
}

/**
 * What the app gives for the MR description of repo `name` (`tw mr`), which the agent part puts
 * together in tw's template (shipping.ts `sendMr`): the refs (`Closes #n` for this repo's issues,
 * `Refs <group>/<project>#n` for another's, the Jira keys of their titles when the profile's settings
 * say where they link), each of this repo's trees resolved, the screenshots (`screens.json`) and the
 * test ladder (this repo's rungs of the newest ladder that has any, else each of this repo's steps'
 * last run, else "No step of this repo ran."). All of it leaves the app, so it is guarded first.
 *
 * `trees` (`<n>.<pane>`) and `screens` choose what goes in: once either names one, only what they
 * name does, and a named tree must be this repo's and validate. Without them every tree of this
 * repo goes in, and every screenshot only in a one-repo session: a screenshot records no repo, so
 * with two repos none goes in unless named; `left_out` lists the ones left out. The folder is needed
 * only to read the trees' code, so one that is gone is read elsewhere (`treeAscii`), or stops the
 * draft before it is written.
 */
async function mrMaterial(
  root: string,
  s: string,
  { repo: repoName, trees: named, screens }: { repo: string; trees: string[]; screens: string[] },
): Promise<Material> {
  const session = loadSession(root, s);
  const repo = mrRepo(root, s, repoName);
  const out = async (texts: string[]) => {
    const { run, results } = await guard(root, s, 'out', 'mr', texts);
    return texts.map((_, i) => passedOut({ run, results: results.slice(i, i + 1) }));
  };
  /** An error that quotes a pane or a screen's name, which leave the app too. */
  const quoting = async (why: string) => new UsageError((await out([why])).join(''));
  const chosen = named.length > 0 || screens.length > 0;
  const issues = session.issues ?? [{ ...session.issue, title: session.title }];
  /** Another repo's issue, named so that it is found from this repo's project. */
  const refOf = (i: { iid: number; url: string }) => {
    const project = projectOf(i.url);
    if (project === repo.web) return `#${String(i.iid)}`;
    const [its, own] = [new URL(project), new URL(repo.web)];
    return its.host === own.host ? `${its.pathname.slice(1)}#${String(i.iid)}` : i.url;
  };
  const mine = issues.filter((i) => i.repo === repoName).map((i) => `#${String(i.iid)}`);
  const theirs = issues.filter((i) => i.repo !== repoName).map(refOf);
  const jira = jiraOf(readConfig(root));
  const keys = jira
    ? [...new Set(issues.flatMap((i) => i.title.match(new RegExp(jiraPattern(jira), 'g')) ?? []))]
    : [];
  const refs = [
    // GitHub closes only the issue right after the word.
    ...(mine.length
      ? [`Closes ${mine.join(hostKind(repo) === HOST.GITHUB ? ', closes ' : ', ')}`]
      : []),
    ...(theirs.length ? [`Refs ${theirs.join(', ')}`] : []),
    ...(jira && keys.length
      ? [`Jira: ${keys.map((k) => `[${k}](${jiraUrl(jira, k)})`).join(', ')}`]
      : []),
  ].join(' · ');
  const trees = chosen
    ? named.map((ref) => {
        const p = localPane(root, s, ref, '--tree');
        if (p.kind !== PANE_KIND.TREE)
          throw new UsageError(`--tree ${ref}: ${p.path} is not a tree`);
        return { ref, p };
      })
    : windowDirs(root, s).flatMap((w) =>
        panesOf(root, s, w.id)
          .filter((p) => p.kind === PANE_KIND.TREE)
          .map((p) => ({ ref: undefined, p })),
      );
  const elsewhere = new Set<string>();
  const drawn: string[] = [];
  for (const { ref, p } of trees) {
    const raw: unknown = JSON.parse(readFileSync(join(root, s, p.path), 'utf8'));
    const repo = field(raw, 'repo');
    if (repo !== repoName) {
      if (ref) throw await quoting(`--tree ${ref}: a tree of ${String(repo)}, not ${repoName}`);
      continue;
    }
    const r = treeAscii(root, s, p.path);
    for (const line of r.elsewhere) elsewhere.add(line);
    if (!r.ok && ref)
      throw await quoting(`--tree ${ref}: does not validate:\n${r.problems.join('\n')}`);
    // It validated just now (r.ok), so it has a tree's shape.
    const tree = shaped(raw, treeSchema);
    if (r.ok && tree)
      drawn.push(
        `## ${tree.kind === 'ui' ? 'UI tree' : 'Request flow'} (resolved): ${tree.title}`,
        `\`\`\`text\n${r.ascii}\n\`\`\``,
      );
  }
  const allShots = loadShots(root, s);
  const unknown = screens.filter((x) => !allShots.some((y) => y.screen === x));
  if (unknown.length)
    throw await quoting(
      `--screen ${unknown.join(', ')}: no such screen (screens: ${
        [...new Set(allShots.map((x) => x.screen))].join(', ') || 'none'
      })`,
    );
  // A screenshot records no repo: with two repos none goes in unless --screen names it.
  const shots = chosen
    ? allShots.filter((x) => screens.includes(x.screen))
    : session.repos.length > 1
      ? []
      : allShots;
  const leftOut = [...new Set(allShots.filter((x) => !shots.includes(x)).map((x) => x.screen))];
  const img = (x: Shot | undefined) => shotImage(s, x);
  const pairs = shots.filter((x) => x.when !== SHOT_WHEN.DEV);
  const shown: string[] = [];
  if (pairs.length) {
    shown.push('## Screenshots');
    for (const screen of [...new Set(pairs.map((x) => x.screen))]) {
      const rows = pairs.filter((x) => x.screen === screen);
      shown.push(`**${screen}**`, beforeAfter(rows, img));
    }
  }
  const dev = shots.filter((x) => x.when === SHOT_WHEN.DEV);
  if (dev.length) {
    shown.push(
      '## After deploy (dev)',
      [
        ...tableHead('Screen', 'Role', 'On dev', 'Note'),
        ...dev.map((x) => `| ${x.screen} | ${x.role} | ${img(x)} | ${x.note ?? ''} |`),
      ].join('\n'),
    );
  }
  // This repo's rungs of the newest ladder that has any, each as its latest run since that ladder
  // began left it (it may have run again alone), else each of its steps' last run.
  const runs = doneRuns(root, s);
  const own = (step: string) => session.steps[step]?.repo === repoName;
  const lastOwn = runs.findLast(
    (r) => r.chain === CHAIN.LADDER && rungsOf(r).some((g) => own(g.step)),
  );
  const latest = new Map<string, Run>();
  const since = lastOwn?.started ?? '';
  for (const r of runs.filter((x) => (x.started ?? '') >= since)) {
    const step = stepName(r);
    if (r.chain === CHAIN.RUN && own(step)) latest.set(step, r);
  }
  const asRung = (step: string, r: Run): Rung => {
    const result = resultOf(r);
    const commit = field(r.output, 'commit');
    const when = r.ended ?? r.started;
    const at = when ? `${when.slice(0, ISO_AT.MINUTE_END).replace('T', ' ')} UTC` : '';
    const seen = [typeof commit === 'string' ? commit : '', at].filter(Boolean).join(', ');
    return {
      step,
      alone: !!r.alone,
      run: r.id,
      level: result.level ?? (r.ok ? 'success' : 'error'),
      text: `${result.text ?? ''}${seen ? ` (${seen})` : ''}`,
    };
  };
  const rungs = lastOwn
    ? rungsOf(lastOwn)
        .filter((g) => own(g.step))
        .map((g) => {
          const r = latest.get(g.step);
          return r ? { ...asRung(g.step, r), alone: g.alone } : g;
        })
    : [...latest].map(([step, r]) => asRung(step, r));
  const table = rungs.length ? ladderTable(session, rungs) : 'No step of this repo ran.';
  const [safeRefs = '', safeTrees = '', safeScreens = '', ladder = '', ...left] = await out([
    refs,
    drawn.join('\n\n'),
    shown.join('\n\n'),
    table,
    ...leftOut,
  ]);
  return {
    repo: { web: repo.web, host: repo.host },
    refs: safeRefs,
    trees: safeTrees,
    screens: safeScreens,
    ladder,
    left_out: left,
    elsewhere: [...elsewhere],
  };
}

/**
 * `tw mr --final --ask`: the final from the draft that approval pinned instead of the live session.
 * The approval must still hold (`approvedPins`), and only the images change. From then on it is being
 * carried out: the agent may post this text, so it is not asked a second time (`replaced`).
 */
async function approvedMr(
  root: string,
  s: string,
  name: string,
  o: {
    ask: string;
    uploads: Record<string, string>;
    /** The page's origin, which the approval's signature is checked against. */
    origin: string;
  },
): Promise<MrText> {
  const repo = mrRepo(root, s, name);
  const pins = await approvedPins(root, s, o.ask, o.origin);
  const pin = pins.find((p) => p.name === `${MR_PANE}${name}`);
  if (!pin)
    throw new UsageError(
      `ask ${o.ask} pinned no mr-${name} pane: ask again with --pin <n>.mr-${name}`,
    );
  const pinned = readFileSync(join(root, s, pin.file), 'utf8');
  const left = pinned.includes(TO_WRITE) ? [`its ${TO_WRITE} … --> lines (then ask again)`] : [];
  const begin = () => {
    inSession(root, s, () => {
      const file = askFile(root, s, o.ask);
      const now = loadAsk(file);
      if (now.state !== ASK_STATE.APPROVED)
        throw new Error(`ask ${o.ask} is ${now.state}, not approved`);
      writeAtomic(file, json({ ...now, did: { ...now.did, final: { state: 'started' } } }));
    });
  };
  return writeMr(root, s, repo, pinned, { uploads: o.uploads, unwritten: left, begin });
}

interface MrText {
  pane: string;
  /** The pane's file: what the agent posts. */
  file: string;
  text: string;
  assets: { name: string; path: string }[];
  /** A final's: how its request is recorded once it is open. */
  next?: string;
  /** A draft's links that work only on this machine (`line <n>: <link>`): the final refuses them. */
  local_links?: string[];
}

/**
 * Throws what keeps `draft` from being a final text for `repo`'s host: an image not uploaded, a part
 * still to write, or a link that works only on this machine.
 */
function checkFinal(
  repo: Repo,
  draft: string,
  uploads: Record<string, string>,
  unwritten: readonly string[] = [],
): void {
  const wrong = wrongUpload(draft, uploads);
  if (wrong !== null) throw new UsageError(wrong);
  const missing = imagesIn(draft).filter((x) => !Object.hasOwn(uploads, x));
  if (missing.length) {
    const how =
      hostKind(repo) === HOST.GITHUB
        ? 'GitHub has no command for it: the user drops each into a comment box there, posts nothing, and copies the markdown it makes; map name → that. Or draft without them: name what goes in with --tree and --screen'
        : 'upload each to the GitLab project, then map name → the markdown it returned';
    throw new Error(`not uploaded yet: ${missing.join(', ')} (${how})`);
  }
  if (unwritten.length)
    throw new Error(`the draft still has parts to write: ${unwritten.join(', ')}`);
  const local = localLinks(draft);
  if (local.length)
    throw new Error(
      `the text has links that work only on this machine: ${local.join(', ')}. Take them out of the draft, or write them as code`,
    );
}

/** Repo `name` of session `s`, as `tw mr` names it. */
function mrRepo(root: string, s: string, name: string): Repo {
  const repo = loadSession(root, s).repos.find((r) => r.name === name);
  if (!repo) throw new UsageError(`mr <s> <repo>: ${name} is not a repo of session ${s}`);
  return repo;
}

/**
 * Keeps the request at `url`, one of the session's own repo, as it was read on its host, so the
 * server can say when it is merged and a bare `!n` has a repo.
 */
function openedRequest(
  root: string,
  s: string,
  {
    repo: name,
    url,
    ...now
  }: { repo: string; url: string } & Pick<MergeRequest, 'state' | 'merged'>,
) {
  const repo = mrRepo(root, s, name);
  const n = requestIn(repo, url);
  keepRequest(root, s, name, { n, ...now });
  return { opened: repoUrl(repo, 'request', n), state: now.state };
}

/**
 * Keeps a request as its host has it now; whether that changed the state the session knew. One it did not
 * know (`found`: the server found it itself) is news unless it is open.
 */
function keepRequest(
  root: string,
  s: string,
  repo: string,
  now: Pick<MergeRequest, 'n' | 'state' | 'merged'>,
  found = false,
): boolean {
  return inSession(root, s, () => {
    const session = loadSession(root, s);
    const list = session.requests ?? [];
    const next = withRequest(list, repo, now);
    if (next === list) return false;
    writeAtomic(sessionFile(root, s), json({ ...session, requests: next }));
    return (found || list.length === next.length) && now.state !== REQUEST_STATE.OPEN;
  });
}

/** Keeps what the server's look found of a request, and says in the chat what of it is news. */
function tellRequest(root: string, s: string, { repo, now, found, checks }: News): void {
  const { n, state, merged, head } = now;
  const say = (kind: string, more: object) =>
    chat(root, s, { from: FROM.CHAIN, kind, repo, n, ...more, id: `m-${runId()}` });
  if (keepRequest(root, s, repo, now, found)) {
    if (state === REQUEST_STATE.MERGED)
      say(CHAT_KIND.MERGED, merged === undefined ? {} : { commit: merged });
    else say(CHAT_KIND.REQUEST, { state: REQUEST_NEWS.CLOSED });
  }
  if (checks) say(CHAT_KIND.REQUEST, { ...checks, commit: head });
}

/**
 * Writes an MR text as pane `mr-<repo>` of window `ship`. With `uploads` it is the final: the
 * guarded text with its images swapped for their uploads (mrtext.ts), refused while anything is
 * `unwritten` or a link works only on this machine. `begin`: the text is the one the user
 * approved, so the guard may change nothing in it either; called right before it is written. A
 * refused one leaves the pane as it was.
 */
async function writeMr(
  root: string,
  s: string,
  repo: Repo,
  draft: string,
  o: { uploads: Record<string, string> | undefined; unwritten: string[]; begin?: () => void },
): Promise<MrText> {
  const { uploads, unwritten } = o;
  if (uploads) checkFinal(repo, draft, uploads, unwritten);
  const w = newWindow(root, s, MR_WINDOW);
  const finish = (clean: string): string => {
    const change = o.begin ? firstChange(draft, clean) : null;
    if (change)
      throw new Error(
        `line ${String(change.line)} of the approved text would change (${JSON.stringify(clip(change.now, CHANGE_CHARS))}): the guard redacts something it let through before. Nothing was written; draft and ask again`,
      );
    o.begin?.();
    return uploads ? swapImages(clean, uploads) : clean;
  };
  const name = `${MR_PANE}${repo.name}`;
  const res = await splitWindow(root, s, w.n, name, PANE_KIND.MD, draft, finish);
  const file = join(root, s, res.pane);
  const text = readFileSync(file, 'utf8');
  const local = localLinks(text);
  return {
    pane: res.pane,
    file,
    text,
    ...(uploads
      ? {
          next: `once it is open: tw mr ${s} ${repo.name} --opened ${repoUrl(repo, 'request', '<n>')}`,
        }
      : {}),
    assets: imagesIn(draft).map((x) => ({ name: x, path: join(root, s, 'assets', x) })),
    ...(local.length ? { local_links: local } : {}),
  };
}

// ---- summaries and chat lines ---------------------------------------------------------------

/**
 * Attaches (or replaces) the agent's summary on a run and announces it in the chat. The summary
 * goes out to the page, so it is guarded: written redacted, or not at all when held (this throws).
 * `re` names the page message it answers, which the page then shows as answered.
 */
export async function summarize(
  root: string,
  s: string,
  id: string,
  text: string,
  re?: string,
): Promise<Run> {
  sessionDir(root, s);
  if (!RUN_ID.test(id))
    throw new UsageError(`run id ${JSON.stringify(id)} must match ${String(RUN_ID)}`);
  if (!text.trim()) throw new UsageError('the summary is empty');
  const file = runFile(root, s, id);
  if (!existsSync(file)) throw new Error(`no run ${id} in session ${s}`);
  if (re !== undefined) pageLine(root, s, re);
  const clean = passedOut(await guard(root, s, 'out', 'summarize', [text.trim()]));
  const run = inSession(root, s, () => {
    const now = loadRun(file);
    now.summary = { text: clean, ts: new Date().toISOString() };
    writeAtomic(file, json(now));
    return now;
  });
  chat(root, s, { from: 'claude', kind: 'summary', run: id, ...(re ? { re } : {}) });
  return run;
}

/**
 * A chat line from Claude (markdown on the page), not tied to a run, guarded like a summary;
 * returns its `ts`. `re` names the page message it answers.
 */
export async function send(root: string, s: string, text: string, re?: string): Promise<string> {
  sessionDir(root, s);
  if (!text.trim()) throw new UsageError('the message is empty');
  if (re !== undefined) pageLine(root, s, re);
  const guarded = await guard(root, s, 'out', 'send', [text.trim()]);
  const clean = passedOut(guarded);
  return chat(root, s, {
    from: 'claude',
    kind: 'text',
    text: clean,
    guard: guarded.run,
    ...(re ? { re } : {}),
  });
}

/** How far Claude is with a page message (wire.ts `ACK`, which page.ts shares). */
export { ACK };
/** The states `tw ack` writes. */
const ACK_STATES = [ACK.RECEIVED, ACK.WORKING, ACK.DONE] as const;
type AckState = (typeof ACK_STATES)[number];

/**
 * `tw ack`: a `claude:ack` line about page message `id`. `working` only for a message Claude acts
 * on: never a script's line or a held one (the agent only reports those; see `ackTarget`). The
 * note goes out to the page, so it is guarded like a chat line. Returns the line's `ts`.
 */
export async function ack(
  root: string,
  s: string,
  id: string,
  state: string,
  note?: string,
): Promise<string> {
  sessionDir(root, s);
  if (!isOneOf(ACK_STATES, state))
    throw new UsageError(`the state is one of ${ACK_STATES.join(', ')}`);
  ackTarget(root, s, id, state);
  let clean: string | undefined;
  const text = note?.trim();
  if (text) {
    if (/[\n\r]/.test(text) || text.length > NOTE_CHARS)
      throw new UsageError(`--note: one line, at most ${String(NOTE_CHARS)} characters`);
    clean = passedOut(await guard(root, s, 'out', 'ack', [text]));
  }
  return chat(root, s, {
    from: FROM.CLAUDE,
    kind: CHAT_KIND.ACK,
    re: id,
    state,
    ...(clean ? { note: clean } : {}),
  });
}

/**
 * `tw progress`: sets each of `words` (an item's text or number) to `status`, a new one last, and
 * says where the list stands. What it does not hold yet goes through the guard first; an item
 * already there needs no judge, so its number is the quick way to change it.
 */
export async function setProgress(
  root: string,
  s: string,
  words: string[],
  status: string,
  note?: string,
): Promise<string> {
  sessionDir(root, s);
  if (!words.length || !isOneOf(PROGRESS_WORDS, status)) throw new UsageError(helpText('progress'));
  if (note !== undefined && words.length > 1) throw new UsageError('--note is for one item');
  const items = readProgress(root, s);
  const known = words.map((w) => findItem(items, w));
  const texts = [...words.filter((_, i) => !known[i]), ...(note?.trim() ? [note] : [])].map((t) =>
    t.trim(),
  );
  if (texts.some((t) => !t || /[\n\r]/.test(t) || t.length > NOTE_CHARS))
    throw new UsageError(
      `an item and its note: one line each, at most ${String(NOTE_CHARS)} characters`,
    );
  if (status === PROGRESS_DROP && note?.trim())
    throw new UsageError('drop takes no --note: the item goes, and its note with it');
  if (status === PROGRESS_DROP && texts.length)
    throw new UsageError(`no item ${JSON.stringify(texts[0])}: tw progress ${s} lists them`);
  const guarded = texts.length ? await guard(root, s, 'out', 'progress', texts) : undefined;
  const clean = texts.map((_, i) => {
    const r = guarded?.results[i];
    return passedOut({ run: guarded?.run ?? '', results: r ? [r] : [] });
  });
  const cleanNote = note?.trim() ? clean.pop() : note?.trim();
  // An item by its text: another tw may have changed the list, and so the numbers, meanwhile.
  const named = known.map((x) => x?.item ?? clean.shift() ?? '');
  return inSession(root, s, () => {
    const next = named.reduce(
      (list, item) => withItem(list, item, { status, note: cleanNote }),
      readProgress(root, s),
    );
    writeAtomic(join(root, s, PROGRESS_FILE), json(next));
    return progressLine(next);
  });
}

// ---- screenshots (tw shot) ------------------------------------------------------------------

export const SHOT_WHEN = {
  BEFORE: 'before',
  AFTER: 'after',
  DEV: 'dev',
} as const;
const SHOT_WHENS = [SHOT_WHEN.BEFORE, SHOT_WHEN.AFTER, SHOT_WHEN.DEV] as const;
type ShotWhen = (typeof SHOT_WHEN)[keyof typeof SHOT_WHEN];

/** One screenshot of `<s>/screens.json`. */
interface Shot {
  screen: string;
  role: string;
  when: ShotWhen;
  /** Its session image. */
  asset: string;
  note?: string;
  ts: string;
}

const SHOTS_SCHEMA = Joi.array().items(
  Joi.object<Shot>({
    screen: TEXT.required(),
    role: TEXT.required(),
    when: Joi.valid(...SHOT_WHENS).required(),
    asset: TEXT.required(),
    note: TEXT,
    ts: TEXT.required(),
  }),
);

/** The session's screenshots (screens.json; none before the first); a throw on a bad shape. */
function loadShots(root: string, s: string): Shot[] {
  const file = screensFile(root, s);
  return existsSync(file)
    ? mustShape(file, JSON.parse(readFileSync(file, 'utf8')), SHOTS_SCHEMA)
    : [];
}

/** A screen or role name: one line, no table pipe, at most 80 characters. */
const LABEL = /^[^\n\r|]{1,80}$/;

/** A screenshot as a markdown image, or a dash for none. */
const shotImage = (s: string, x: Shot | undefined): string =>
  x ? `![${altText(`${x.screen} · ${x.role} · ${x.when}`)}](${assetUrl(s, x.asset)})` : '—';

/** One screen's table, a row per role, before | after: in the screens pane and the MR. */
function beforeAfter(rows: Shot[], img: (x: Shot | undefined) => string): string {
  const roles = [...new Set(rows.map((x) => x.role))];
  const find = (role: string, when: ShotWhen) =>
    rows.find((x) => x.role === role && x.when === when);
  return [
    ...tableHead('Role', 'Before', 'After'),
    ...roles.map((r) => `| ${r} | ${img(find(r, 'before'))} | ${img(find(r, 'after'))} |`),
  ].join('\n');
}

/** The screens pane: one table per screen, a row per role, before | after. */
function screensMarkdown(s: string, shots: Shot[]): string {
  const img = (x: Shot | undefined) => shotImage(s, x);
  const parts = ['# Screens', 'Before and after, per role. An image opens full size.'];
  for (const screen of [...new Set(shots.map((x) => x.screen))]) {
    const rows = shots.filter((x) => x.screen === screen);
    parts.push(`## ${screen}`, beforeAfter(rows, img));
    const notes = rows.filter((x) => x.note).map((x) => `- ${x.role}, ${x.when}: ${x.note ?? ''}`);
    if (notes.length) parts.push(notes.join('\n'));
  }
  return `${parts.join('\n\n')}\n`;
}

/** The deployment window's dev check: the screenshots taken on dev, with their notes. */
function devCheckMarkdown(s: string, shots: Shot[]): string {
  const rows = shots.map(
    (x) => `| ${x.screen} | ${x.role} | ${shotImage(s, x)} | ${x.note ?? ''} |`,
  );
  return `# Dev check\n\n${tableHead('Screen', 'Role', 'On dev', 'Note').join('\n')}\n${rows.join('\n')}\n`;
}

/**
 * `tw shot`: keeps a screenshot, its `bytes` as the agent part sent them, as a session image and lists it in `<s>/screens.json` (one per
 * screen, role and moment; a new one replaces the old), then writes the pane that shows them: the
 * `screens` window's before | after tables, or for `dev` the `deployment` window's dev check.
 * The labels and the note are the agent's text going out, so the pane is guarded like any.
 */
async function shot(
  root: string,
  s: string,
  bytes: Uint8Array,
  o: { screen: string; role: string; when: string; note?: string | undefined },
): Promise<{ asset: string; pane: string; shots: number }> {
  loadSession(root, s);
  if (!LABEL.test(o.screen) || !LABEL.test(o.role))
    throw new UsageError('--screen and --role: one line each, no |, at most 80 characters');
  const { when } = o;
  if (!isOneOf(SHOT_WHENS, when)) throw new UsageError(`--when is one of ${SHOT_WHENS.join(', ')}`);
  if (o.note !== undefined && !/^[^\n\r|]{1,300}$/.test(o.note))
    throw new UsageError('--note: one line, no |, at most 300 characters');
  const asset = putAsset(root, s, bytes);
  const listFile = screensFile(root, s);
  const dev = when === SHOT_WHEN.DEV;
  const w = newWindow(root, s, dev ? 'deployment' : 'screens');
  for (;;) {
    const list = loadShots(root, s);
    const next: Shot[] = [
      ...list.filter((x) => !(x.screen === o.screen && x.role === o.role && x.when === when)),
      {
        screen: o.screen,
        role: o.role,
        when,
        asset,
        ...(o.note ? { note: o.note } : {}),
        ts: new Date().toISOString(),
      },
    ];
    const md = dev
      ? devCheckMarkdown(
          s,
          next.filter((x) => x.when === SHOT_WHEN.DEV),
        )
      : screensMarkdown(
          s,
          next.filter((x) => x.when !== SHOT_WHEN.DEV),
        );
    const res = await splitWindow(root, s, w.n, dev ? 'dev-check' : 'screens', 'md', md);
    // The guard read the pane meanwhile. With another shot listed since, the pane lacks it: again.
    const listed = inSession(root, s, () => {
      if (json(loadShots(root, s)) !== json(list)) return false;
      writeAtomic(listFile, json(next));
      return true;
    });
    if (listed) return { asset, pane: res.pane, shots: next.length };
  }
}

// ---- approvals (tw ask) ---------------------------------------------------------------------

const ASK_ACTION = {
  PUSH: 'push',
  MR: 'mr',
  COMMENT: 'comment',
  CLOSE: 'close',
  OTHER: 'other',
  /** The commands a resume brought may run: only `tw step confirm --bell` asks this. */
  STEPS: 'steps',
} as const;
type AskAction = (typeof ASK_ACTION)[keyof typeof ASK_ACTION];
const ASK_ACTIONS: readonly AskAction[] = Object.values(ASK_ACTION);
/** An action an older version asked for: its records still load, and nothing asks it any more. */
const OLD_ASK_ACTION = 'watch';
export type AskState = (typeof ASK_STATE)[keyof typeof ASK_STATE];

/** `<s>/asks/<id>.json`: one request for the user's approval of an outward action. */
interface AskRecord {
  id: string;
  action: AskAction;
  title: string;
  /** What will happen, in markdown: the MR text, the comment body, the branch and its commits. */
  detail: string;
  created: string;
  expires: string;
  /** Random, base64url: what makes this ask's signature its own (`signedText`). */
  challenge: string;
  state: AskState;
  /** Set on approval: the page's signed assertion, and the passkey that made it. */
  assertion?: Assertion;
  credential?: string;
  answered_at?: string;
  /** Who answered: the page (approve or decline) or the terminal (`tw ask --cancel`). */
  by?: 'page' | 'terminal';
  /** The paired device it was answered on (a phone's page), when it was. */
  device?: DeviceRef;
  /** The panes the approval covers, each as it was when asked (a write-once copy). */
  pins?: Pin[];
  /**
   * The ids of the passkeys `tw ask` read when it asked (its snapshot), so the server refuses a
   * device's key set up since, as `tw ask` will (`trustedPasskey`). A list, not a time: a key set
   * up in the same millisecond, or while the pins were guarded, is still not in it. The app checks
   * against its own copy in memory (`HeldAsk`).
   */
  passkeys?: string[];
  /** Each session repo's commit when asked, by name: Ask again needs the same (`whyNotAgain`). */
  commits?: Record<string, string>;
  /** What `tw do` carries out once approved (actions.ts); signed, and shown at the detail's end. */
  do?: Action[];
  /** How far `tw do` is with each of them, by its number; `final`: `tw mr --final --ask` made its text. */
  did?: Record<string, Did>;
  /** The `tw do` that works on it (`claimAsk`). */
  carrying?: { claim: string; pid: number; ts: string };
  /** Why it ended with no answer of the user's, when time alone did not end it. */
  why?: string;
  /** The request of the agent part that asked it: sent again after a restart, it finds this ask. */
  key?: string;
  /** The changes to older tests it is about (`tw red`); signed. */
  red?: RedAnswer;
}
interface RedAnswer {
  repo: string;
  /** The branch the commit was compared with, when it was named: Ask again compares with it too. */
  into?: string;
  changes: RedChange[];
}

/**
 * A pane pinned to an approval: copied write-once to `file` (relative to the session) when asked,
 * after the guard read all of it. An approval counts only while every copy still hashes to
 * `sha256`, and the agent posts the copies, never the live panes.
 */
interface Pin {
  /** `<window n>.<pane>`, as given to `--pin`. */
  pane: string;
  name: string;
  /** The pane's path when it was pinned. */
  path: string;
  sha256: string;
  file: string;
}

/** An ask record's shape, checked on every read (`loadAsk`). */
const ASK_SCHEMA = Joi.object<AskRecord>({
  id: TEXT.required(),
  action: Joi.valid(...ASK_ACTIONS, OLD_ASK_ACTION).required(),
  title: TEXT.required(),
  detail: TEXT.required(),
  created: TEXT.required(),
  expires: TEXT.required(),
  challenge: TEXT.required(),
  state: Joi.valid(...Object.values(ASK_STATE)).required(),
  assertion: ASSERTION_SCHEMA,
  credential: TEXT,
  answered_at: TEXT,
  by: Joi.valid('page', 'terminal'),
  do: ACTIONS_SCHEMA,
  did: Joi.object(),
  why: TEXT,
  pins: Joi.array().items(
    Joi.object<Pin>({
      pane: TEXT.required(),
      name: TEXT.required(),
      path: TEXT.required(),
      sha256: TEXT.required(),
      file: TEXT.required(),
    }),
  ),
  commits: Joi.object().pattern(Joi.string(), TEXT),
  red: Joi.object<RedAnswer>({
    into: TEXT,
    repo: TEXT.required(),
    changes: Joi.array()
      .items(Joi.object<RedChange>({ sha256: TEXT.required(), was: TEXT.required() }))
      .required(),
  }),
});

/** The ask record in `file`; a throw names the file when it is not an ask's shape. */
const loadAsk = (file: string): AskRecord =>
  mustShape(file, JSON.parse(readFileSync(file, 'utf8')), ASK_SCHEMA);

/** The same, or null for a file of another shape: no approval either (`approvedAsk`). */
const shapedAsk = (file: string): AskRecord | null => {
  try {
    return loadAsk(file);
  } catch {
    return null;
  }
};

/** Every ask of session `s` whose record has its shape. */
function asksOf(root: string, s: string): AskRecord[] {
  const dir = join(root, s, 'asks');
  return (existsSync(dir) ? readdirSync(dir) : []).flatMap((f) => {
    const a = f.endsWith('.json') ? shapedAsk(join(dir, f)) : null;
    return a ? [a] : [];
  });
}

export interface AskResult {
  ask: string;
  action: AskAction;
  answer: 'approve' | 'decline' | 'expired' | 'cancelled' | 'invalid';
  ts: string;
  /** On approve: what proved it, and which passkey. */
  proof?: 'passkey';
  credential?: string;
  /** On approve on a paired phone: which one (its passkey's device, as `tw ask` read it). */
  device?: DeviceRef;
  /** On approve: the pinned copies to post, by their absolute path. */
  pins?: { pane: string; file: string; sha256: string }[];
  /** On invalid: why the signature in the record does not hold. */
  reason?: string;
  /** On approve of typed actions: the command that carries them out. */
  next?: string;
  /** On approve of steps from the store: the ones it confirmed. */
  confirmed?: string[];
}

const askFile = (root: string, s: string, id: string) => join(root, s, 'asks', `${id}.json`);
/** An approval's state as the page shows it: a pending one past its expiry is expired. */
const askState = (a: AskRecord, now = Date.now()): AskState =>
  a.state === ASK_STATE.PENDING && now > Date.parse(a.expires) ? ASK_STATE.EXPIRED : a.state;

/** A paired device as a chat line, an ask record and `tw ask` name it. */
interface DeviceRef {
  id: string;
  name: string;
}

/** Writes the passkeys (0600), or removes the file when none is left. Under `withPhoneLock`. */
function writePasskeys(root: string, list: readonly StoredPasskey[]): void {
  if (list.length) writeAtomic(passkeysFile(root), json(list), OWNER_ONLY);
  else rmSync(passkeysFile(root), { force: true });
}

/**
 * What an approval signed with `key` must say: the key's RP ID and an origin, the local page's
 * as it is now (`pageOrigin`: a passkey is bound to its RP ID, not a port, and TREE_WEB_PORT may
 * change) for the local page's key, and the one it was set up on for a device's.
 */
function expectedFor(key: StoredPasskey, challenge: string, pageOrigin: string): Expected {
  return {
    challenge,
    origin: key.device === undefined ? pageOrigin : (key.origin ?? ''),
    rpId: key.rp_id,
  };
}

/**
 * The passkey an approval names (`id`, its assertion's), as `tw ask` trusts it: the one in
 * `snapshot` (the file when it asked); or, only where the local page had no key when it asked, the
 * local page's key set up since (trust on first use, as before phone mode). A device's key must be
 * in the snapshot: otherwise a process that can write the root could pair a device during the ask
 * and approve with a key of its own. Null for any other, such as a key put in place of one.
 */
function trustedPasskey(
  snapshot: readonly StoredPasskey[],
  now: readonly StoredPasskey[],
  id: string,
): StoredPasskey | null {
  const kept = snapshot.find((k) => k.id === id);
  if (kept) return kept;
  const late = now.find((k) => k.id === id);
  const firstLocal = late?.device === undefined && !snapshot.some((k) => k.device === undefined);
  return late && firstLocal ? late : null;
}

/** The device a passkey belongs to, named as `devices.json` names it now (else `device`). */
function deviceOfKey(root: string, key: StoredPasskey): DeviceRef | null {
  if (key.device === undefined) return null;
  const d = loadDevices(root).find((x) => x.id === key.device);
  return { id: key.device, name: d?.name ?? UNKNOWN_DEVICE };
}

const ASK_POLL_MS = 500;
/** What the judge reads in one go (guard.ts JUDGE_CHARS); a longer text belongs in a pinned pane. */
const MAX_DETAIL = JUDGE_CHARS;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * What an approval of ask `id` in session `s` signs: SHA-256 over all the user is shown (action,
 * title, detail, expiry, the pinned copies' hashes), where it was asked, and the record's random
 * `challenge`. The server, `tw ask` and `approvedPins` each work it out from the record they hold,
 * so a signature holds for no other text, ask or session.
 */
export function signedText(s: string, id: string, a: AskRecord): string {
  const pins = (a.pins ?? []).map((p) => [p.pane, p.name, p.path, p.file, p.sha256]);
  const own = [s, id, a.challenge, a.action, a.title, a.detail, a.expires, pins];
  const said = [...own, ...(a.do ? [a.do] : []), ...(a.red ? [{ red: a.red }] : [])];
  return createHash('sha256').update(JSON.stringify(said)).digest('base64url');
}

/** Why `a`, answered `approved`, was not in time, or null. */
const answeredLate = (a: AskRecord): string | null =>
  Date.parse(a.answered_at ?? '') <= Date.parse(a.expires) ? null : 'approved after it expired';

/**
 * Copies each `--pin <n>.<pane>` (md panes only) write-once under `<s>/asks/<id>/`, after the
 * guard read it again. The copy is the guard's text (redacted if anything was).
 */
async function pinPanes(root: string, s: string, id: string, refs: string[]): Promise<Pin[]> {
  const read: { ref: string; p: PaneInfo; clean: string }[] = [];
  for (const ref of refs) {
    const p = localPane(root, s, ref, '--pin');
    if (p.kind !== PANE_KIND.MD)
      throw new UsageError(
        `--pin ${ref}: pin an md pane (an MR draft, a comment); a tree or a log can't be pinned`,
      );
    const text = readFileSync(join(root, s, p.path), 'utf8');
    read.push({ ref, p, clean: passedOut(await guard(root, s, 'out', 'pin', [text])) });
  }
  // Nothing is copied until every pane passed.
  return read.map(({ ref, p, clean }, k) => {
    const file = `asks/${id}/${String(k + 1)}-${p.name}.md`;
    mkdirSync(join(root, s, 'asks', id), { recursive: true });
    writeFileSync(join(root, s, file), clean, { flag: 'wx', mode: 0o444 });
    return {
      pane: ref,
      name: p.name,
      path: p.path,
      sha256: sha256(clean),
      file,
    };
  });
}

/** Why an approval no longer covers its pinned copies (one changed or is gone), or null. */
function pinsChanged(root: string, s: string, pins: readonly Pin[]): string | null {
  for (const p of pins) {
    const file = join(root, s, p.file);
    if (!existsSync(file) || sha256(readFileSync(file, 'utf8')) !== p.sha256)
      return `the pinned copy of ${p.pane} changed since it was asked`;
  }
  return null;
}

/**
 * The pins of approval `id` for an MR once it holds, as `tw ask` checked it: asked for an MR,
 * approved on the page in time, its passkey's signature over this very text, every pinned copy
 * unchanged, and none of its panes pinned again by a later ask. Throws why not.
 */
async function approvedPins(root: string, s: string, id: string, origin: string): Promise<Pin[]> {
  const a = await approvedAsk(root, s, id, origin);
  if (a.action !== ASK_ACTION.MR)
    throw new Error(`ask ${id} approved a ${a.action}, not an MR: ask with --action mr`);
  return a.pins ?? [];
}

/** The record of ask `id` once the user's signature holds for it and its pinned copies. */
async function signedAsk(root: string, s: string, id: string, origin: string): Promise<AskRecord> {
  if (!RUN_ID.test(id))
    throw new UsageError(`ask id ${JSON.stringify(id)} must match ${String(RUN_ID)}`);
  const file = askFile(root, s, id);
  if (!existsSync(file)) throw new UsageError(`no ask ${id} in session ${s}`);
  const a = loadAsk(file);
  if (a.state !== ASK_STATE.APPROVED) throw new Error(`ask ${id} is ${a.state}, not approved`);
  const late = answeredLate(a);
  if (late) throw new Error(`ask ${id}: ${late}`);
  const key = loadPasskeys(root).find((k) => k.id === a.assertion?.id);
  if (!key || !a.assertion) throw new Error(`ask ${id}: no passkey or no signature`);
  try {
    await verifyAssertion(key, a.assertion, expectedFor(key, signedText(s, id, a), origin));
  } catch (err) {
    throw new Error(
      `ask ${id}: what was signed is not this text (it changed, or an older version asked): ask again (${message(err)})`,
      { cause: err },
    );
  }
  const changed = pinsChanged(root, s, a.pins ?? []);
  if (changed) throw new Error(`ask ${id}: ${changed}`);
  return a;
}

/** The record of ask `id` once its approval holds (as `approvedPins`, whatever it approved). */
async function approvedAsk(
  root: string,
  s: string,
  id: string,
  origin: string,
): Promise<AskRecord> {
  const a = await signedAsk(root, s, id, origin);
  const file = askFile(root, s, id);
  const pins = a.pins ?? [];
  for (const name of readdirSync(dirname(file))) {
    if (!name.endsWith('.json') || name === basename(file)) continue;
    const other = loadAsk(join(dirname(file), name));
    const again = pins.find((p) => other.pins?.some((x) => x.pane === p.pane));
    if (again && other.created > a.created)
      throw new Error(`ask ${id}: ${again.pane} was asked about again since, in ask ${other.id}`);
  }
  return a;
}

/** Each session repo's commit now, by name; one git can't read is left out. */
const commitsOf = (session: Session): Record<string, string> =>
  Object.fromEntries(
    session.repos.flatMap((r) => {
      const sha = gitOut(r.path, ['rev-parse', 'HEAD']);
      return sha ? [[r.name, sha]] : [];
    }),
  );

/** Ask `id` of session `s`; a UsageError for none. */
function askOf(root: string, s: string, id: string): AskRecord {
  if (!RUN_ID.test(id) || !existsSync(askFile(root, s, id)))
    throw new UsageError(`no approval ${JSON.stringify(id)} in session ${s}`);
  return loadAsk(askFile(root, s, id));
}

/**
 * Why expired approval `a` can't be asked again as it was, or null: the text the user would sign
 * must still say what will happen, so each pinned pane and each repo's commit is the one it was.
 * The commands a resume brought are read anew by their own verb, so nothing is compared.
 */
function whyNotAgain(root: string, s: string, a: AskRecord): string | null {
  const state = askState(a);
  if (state !== ASK_STATE.EXPIRED) return `approval ${a.id} is ${state}, not expired`;
  const pinned = (x: AskRecord) => (x.pins ?? []).map((p) => [p.pane, p.sha256]);
  const text = (x: AskRecord) => JSON.stringify([x.action, x.title, x.detail, pinned(x), x.do]);
  const waiting = openAsks(root, s).find((x) => text(x) === text(a));
  if (waiting) return `it waits already as ${waiting.id}`;
  if (a.action === ASK_ACTION.STEPS) return null;
  for (const p of a.pins ?? []) {
    const file = join(root, s, p.path);
    if (!existsSync(file) || sha256(readFileSync(file, 'utf8')) !== p.sha256)
      return `pane ${p.pane} changed since it was asked`;
  }
  const now = commitsOf(loadSession(root, s));
  const names = new Set([...Object.keys(now), ...Object.keys(a.commits ?? {})]);
  const moved = [...names].filter((name) => now[name] !== a.commits?.[name]);
  return moved.length ? `${moved.join(', ')} is at another commit than when it was asked` : null;
}

/** Why expired approval `a` is not for `planned`, its typed actions as they would be pinned now, or null. */
function whyNotDo(root: string, s: string, a: AskRecord, planned?: Action[]): string | null {
  if (!a.do && !planned) return null;
  if (!a.do || !Bun.deepEquals(planned, a.do))
    return 'a project or an issue it acts on changed since it was asked';
  const { repos } = loadSession(root, s);
  checkPlanned(a.do, repos);
  return a.detail.endsWith(sayActions(a.do, repos))
    ? null
    : 'its text does not name its actions as they are said now';
}

/** The command that asks again what page line `e` (`again`) names, and answers that line. */
function againCommand(root: string, s: string, e: Record<string, unknown>): string {
  const [id, msg] = [String(e.ask), String(e.id)];
  return askOf(root, s, id).action === ASK_ACTION.STEPS
    ? `tw step confirm ${s} --bell; tw ack ${s} ${msg} done`
    : `tw ask --again ${s} ${id} --re ${msg}`;
}

/** What an ask is asked with. */
interface AskSpec {
  action: string;
  title: string;
  detail: string;
  minutes: number;
  pins?: string[] | undefined;
  /** Refuse a detail the guard would change: the approval is for exactly this text. */
  exact?: boolean;
  /** The texts its pins must be, as the user read them before: refuse when a copy made now is another. */
  same?: readonly Pick<Pin, 'pane' | 'sha256'>[] | undefined;
  /** The typed actions it approves (`tw ask --do`), as `planActions` pinned them. */
  actions?: Action[] | undefined;
  /** The agent part's request, and the ask it lost to a restart and asks again (`replaced`). */
  key?: string;
  instead?: string | undefined;
  red?: RedAnswer;
}
/** An ask as it was asked, in the memory of who checks its answer: never read from the files again. */
interface HeldAsk {
  rec: AskRecord;
  /** The passkeys there were when it was asked. */
  snapshot: readonly StoredPasskey[];
  /** Set by the app once it ended. */
  result?: AskResult;
}

const askResult = (
  rec: AskRecord,
  answer: AskResult['answer'],
  extra: Partial<AskResult> = {},
): AskResult => ({
  ask: rec.id,
  action: rec.action,
  answer,
  ts: new Date().toISOString(),
  ...extra,
});

/** How ask `rec` ended without an approval, by its record `cur` now; null while it waits. */
function endedAsk(root: string, s: string, rec: AskRecord, cur: AskRecord): AskResult | null {
  if (cur.state === ASK_STATE.PENDING) {
    if (Date.now() < Date.parse(rec.expires)) return null;
    // False when it was answered at the last moment.
    return answerAsk(root, s, rec.id, () => ({ state: 'expired' }))
      ? askResult(rec, 'expired')
      : null;
  }
  return askResult(
    rec,
    cur.state === ASK_STATE.DECLINED
      ? 'decline'
      : cur.state === ASK_STATE.CANCELLED
        ? 'cancelled'
        : 'expired',
  );
}

/**
 * Approval `cur` of `held`, checked against what only this process holds: `approve` or `invalid`. It
 * counts only when its signature covers the text as it was asked (`signedText`) with one of the passkeys
 * there were then, on its RP ID and origin (or, where the local page had none, with its key set up since: see
 * `trustedPasskey`), and every pinned copy is unchanged. So a copied old approval, a record edited to say
 * "approved", a key put in place of one, or a device's key set up during the ask is `invalid`.
 */
async function judgedAsk(
  root: string,
  s: string,
  { rec, snapshot }: HeldAsk,
  cur: AskRecord,
  origin: string,
): Promise<AskResult> {
  const pins = rec.pins ?? [];
  if (!cur.assertion) return askResult(rec, 'invalid', { reason: 'no signature' });
  const key = trustedPasskey(snapshot, loadPasskeys(root), cur.assertion.id);
  if (!key) return askResult(rec, 'invalid', { reason: 'signed with another passkey' });
  try {
    await verifyAssertion(key, cur.assertion, expectedFor(key, signedText(s, rec.id, rec), origin));
  } catch (err) {
    return askResult(rec, 'invalid', { reason: message(err) });
  }
  const wrong = pinsChanged(root, s, pins) ?? answeredLate({ ...cur, expires: rec.expires });
  if (wrong) return askResult(rec, 'invalid', { reason: wrong });
  const device = deviceOfKey(root, key);
  return askResult(rec, 'approve', {
    proof: 'passkey',
    credential: key.id,
    ...(device ? { device } : {}),
    ...(pins.length
      ? {
          pins: pins.map((p) => ({ pane: p.pane, file: join(root, s, p.file), sha256: p.sha256 })),
        }
      : {}),
    ...(rec.do ? { next: doCommand(s, rec.id, rec.do) } : {}),
  });
}

/**
 * The asks a new one replaces after a restart: the one it names (`instead`) and any the same request
 * (`key`) made before its answer was lost. With `end`, an approval among them ends here, so that only
 * the new one can count. Refused once `tw do` has begun with it; one the user turned down or took back
 * is its answer still. Under the session's lock with `end`.
 */
function replaced(
  root: string,
  s: string,
  { key, instead }: Pick<AskSpec, 'key' | 'instead'>,
  end = false,
): HeldAsk | null {
  const lost = asksOf(root, s).filter(
    (a) => a.id === instead || (key !== undefined && a.key === key),
  );
  if (instead !== undefined && !lost.some((a) => a.id === instead))
    throw new UsageError(`no ask ${JSON.stringify(instead)} in session ${s}`);
  for (const a of lost) {
    if (a.state === ASK_STATE.DECLINED || a.state === ASK_STATE.CANCELLED) {
      const result = endedAsk(root, s, a, a);
      if (result) return { rec: a, snapshot: [], result };
    }
    // Approved steps were confirmed with it: it is carried out.
    if (a.state !== ASK_STATE.APPROVED || a.action === ASK_ACTION.STEPS) continue;
    if (Object.keys(a.did ?? {}).length)
      throw new Error(
        `not asked again: ask ${a.id} was approved, and its approval is already being carried out`,
      );
    if (!end) continue;
    const { assertion: _assertion, credential: _credential, ...rest } = a;
    const why = 'asked again after the app restarted';
    writeAtomic(askFile(root, s, a.id), json({ ...rest, state: ASK_STATE.EXPIRED, why }));
  }
  return null;
}

/**
 * Guards `o`, pins its panes and puts the ask on the page; or one it `replaced`, with its answer. The title
 * and the detail go out to the page: a held one is not asked, this throws.
 */
export async function openAsk(root: string, s: string, o: AskSpec): Promise<HeldAsk> {
  const session = loadSession(root, s);
  const { action } = o;
  if (!isOneOf(ASK_ACTIONS, action))
    throw new UsageError(`--action is one of ${ASK_ACTIONS.join(', ')}`);
  if (!/^[^\n\r]{1,120}$/.test(o.title))
    throw new UsageError('--title: one line, at most 120 characters');
  if (o.detail.length > MAX_DETAIL)
    throw new UsageError('the detail is over 16 KB: put the long text in an md pane and --pin it');
  if (!(o.minutes > 0)) throw new UsageError(MINUTES_USAGE);
  const guarded = await guard(root, s, 'out', 'ask', [o.title, o.detail.trim() || '_No detail._']);
  const [title, detail] = guarded.results;
  // A held title or detail is not asked: passedOut throws with the guard's reason.
  for (const r of [title, detail])
    if (!r?.ok) passedOut({ run: guarded.run, results: r ? [r] : [] });
  if (o.exact && (title?.text !== o.title || detail?.text !== o.detail))
    throw new Error('the guard would change this text, so an approval would not cover it as it is');
  const snapshot = loadPasskeys(root);
  const id = runId();
  const pins = await pinPanes(root, s, id, o.pins ?? []);
  const other = o.same?.find((p, k) => p.sha256 !== pins[k]?.sha256);
  if (other)
    throw new Error(
      `pane ${other.pane} changed since the user read it, or the guard would change it: nothing was asked`,
    );
  const now = Date.now();
  const rec: AskRecord = {
    id,
    action,
    title: title?.text ?? '',
    detail: detail?.text ?? '',
    created: new Date(now).toISOString(),
    expires: new Date(now + o.minutes * MS_PER_MINUTE).toISOString(),
    challenge: newChallenge(),
    state: 'pending',
    ...(pins.length ? { pins } : {}),
    ...(o.actions ? { do: o.actions } : {}),
    ...(o.red ? { red: o.red } : {}),
    passkeys: snapshot.map((k) => k.id),
    commits: commitsOf(session),
    ...(o.key === undefined ? {} : { key: o.key }),
  };
  const late = inSession(root, s, () => {
    const answered = replaced(root, s, o, true);
    if (!answered) writeAtomic(askFile(root, s, id), json(rec));
    return answered;
  });
  if (late) return late;
  chat(root, s, { from: 'claude', kind: 'ask', ask: id });
  return { rec, snapshot };
}

/**
 * What the newest `tw red` of repo `name` proved of `work`: of this content and this base; null when there
 * is none. Its names are as the guard left them.
 */
function checkedRed(
  root: string,
  s: string,
  { repo, commit, base }: { repo: Repo; commit: string; base: string },
  work: ReturnType<typeof readWork>,
) {
  const wanted = { repo: repo.name, tree: treeOf(repo, commit), base };
  const run = doneRuns(root, s).findLast(
    (x) =>
      x.chain === CHAIN.RED &&
      Object.entries(wanted).every(([key, value]) => field(x.output, key) === value),
  );
  return provedOf(run?.output, work);
}

/** How many tests that pass on the old code, by the agent's reason, a request names. */
const MAX_KEPT_NAMED = 50;
/**
 * What `tw red` proved of `commit`, as the user reads it in a request to let it out. Throws, with the next
 * command, when it was not checked as it is now (content and base), when the user said no to a changed
 * older test, or when it is not proven and there is no `reason`.
 */
async function provenFor(
  root: string,
  s: string,
  repo: Repo,
  {
    commit,
    reason,
    origin,
    ...going
  }: Going & { commit: string; reason?: string | undefined; origin: string },
): Promise<string> {
  const { name, path } = repo;
  const at = `${name} at ${commit.slice(0, SHORT_SHA)}`;
  const says = (text: string, branch?: string) =>
    `**What \`tw red\` says of ${at}${branch === undefined ? '' : `, compared with ${branch}`}:** ${text}`;
  const unknown =
    'problem' in requestBase(repo, commit, going) ? nothingIn(path, commit) : undefined;
  if (unknown !== undefined) return says(`nothing was proven: ${unknown}`);
  const { base, branch } = redBase(repo, commit, going);
  // `tw red` knows neither branch of the actions: it is told when it would compare with another one.
  const plain = requestBase(repo, commit);
  const same = 'branch' in plain && plain.branch === branch;
  const into = same ? '' : ` --into ${shellWord(branch.replace(/^origin\//, ''))}`;
  const red = `tw red ${s} ${name}${into}`;
  const work = readWork(path, base, commit);
  if (work.nothing !== undefined) return says(`nothing was proven: ${work.nothing}`, branch);
  const kept = checkedRed(root, s, { repo, commit, base }, work);
  if (!kept)
    throw new Error(
      `not asked: ${at} was not checked as it is now, compared with ${branch}. Check it out and run ${red}, then ask again; a reason does not stand in for that`,
    );
  const decided = await decidedOlder(root, s, name, olderOf(work, kept.stopped), origin);
  // The names as the guard left them; the answer as it is now, not as it was when it was checked.
  const older = decided.map((x, i) => {
    const { path: where = '', name: test } = kept.older[i] ?? {};
    return { ...x, path: where, ...(test === undefined ? {} : { name: test }) };
  });
  const { ok, result } = redResult({ ...work, older, around: kept.around }, kept, false);
  const answers = new Set(decided.map((x) => x.decided));
  if (answers.has('no'))
    throw new Error(
      `not asked: ${at}: ${result.text}. Put that test back, or ask the user again with ${red}; no reason changes their no`,
    );
  if ((!ok || !work.tests.length) && reason === undefined)
    throw new Error(
      `not asked: ${at}: ${result.text}. ${answers.has(undefined) ? `The user decides on the older tests: ${red} asks them. ` : ''}Put it right and run ${red}, or say why it may go as it is: "reason" on the push or open action of tw ask ${s} --do <actions.json>`,
    );
  const before = keptTests(kept);
  const why = before.length
    ? `\n\nThese tests pass on the old code too: ${namesOf(before, MAX_KEPT_NAMED)}. Claude's reason why that is right: ${(kept.keeps ?? '').replace(/\s+/g, ' ').trim()}`
    : '';
  return says(result.text, branch) + why;
}

/**
 * `provenFor` each commit that ask `o` lets out: those its typed actions push or open a request for, and
 * for a request's text (`mr` with pane `mr-<repo>`) the one its repo is at. What is asked in free words
 * alone is refused: nothing says what it pushes, or opens a request for.
 */
async function proofs(
  root: string,
  s: string,
  o: Pick<AskSpec, 'action' | 'actions' | 'pins'>,
  origin: string,
): Promise<string[]> {
  const byHand = (list: string, then: string) =>
    new UsageError(
      `--action ${o.action} says in free words what tw can't check: ask with tw ask ${s} --do <actions.json>, which has [${list}]; tw do then ${then}`,
    );
  if (o.action === ASK_ACTION.PUSH && !o.actions)
    throw byHand('{"do":"push","repo":"<repo>","branch":"<branch>"}', 'pushes it');
  const { repos } = loadSession(root, s);
  const out = new Map<
    string,
    Going & { repo: Repo; commit: string; reason?: string | undefined }
  >();
  for (const { repo, commit, branch: to, ...a } of o.actions ?? []) {
    if (commit === undefined) continue;
    const beside = (o.actions ?? []).filter((x) => x.repo === repo && x.commit === commit);
    // A push beside the request that is opened from it goes where that goes.
    const into = a.into ?? beside.find((x) => x.do === 'open' && x.branch === to)?.into;
    // ponytail: with two pushes of one commit, a reason on one counts for both. It is shown, by the first.
    const reason = a.reason ?? beside.find((x) => x.reason !== undefined)?.reason;
    const isPushed = beside.some((x) => x.do === 'push' && x.branch === to);
    const going = { to: isPushed ? to : undefined, into };
    out.set(json([repo, commit, going]), {
      ...{ repo: repoFor(repos, { do: a.do, repo }), commit, reason },
      ...going,
    });
  }
  const asked = new Set([...out.values()].map((x) => x.repo.name));
  const texts = (o.action === ASK_ACTION.MR ? (o.pins ?? []) : []).flatMap((ref) => {
    const { name } = localPane(root, s, ref, '--pin');
    return repos.filter((x) => name === `${MR_PANE}${x.name}`);
  });
  if (o.action === ASK_ACTION.MR && !asked.size && !texts.length)
    throw byHand(
      '{"do":"open","repo":"<repo>","branch":"<branch>","into":"<branch>","title":"<title>","pin":"<n>.<pane>"}',
      `opens it. Or pin the text tw mr wrote: --pin <n>.${MR_PANE}<repo>`,
    );
  for (const repo of texts) {
    if (asked.has(repo.name)) continue;
    const commit = gitSays(repo.path, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    out.set(repo.name, { repo, commit });
  }
  const said: string[] = [];
  for (const { repo, ...x } of out.values())
    said.push(await provenFor(root, s, repo, { ...x, origin }));
  return [...new Set(said)];
}

/** What `tw ask --do <file>` asks: `actions`, their panes pinned with them, and the detail that says them. */
async function askDo(
  root: string,
  s: string,
  { do: actions, detail, pins = [], ...o }: AskText & { do: Action[] },
  origin: string,
) {
  const session = loadSession(root, s);
  checkPlanned(actions, session.repos);
  const texts = actions.flatMap((a) => a.pin ?? []);
  for (const a of actions) {
    if (a.pin === undefined) continue;
    const text = readFileSync(join(root, s, localPane(root, s, a.pin, '--do').path), 'utf8');
    const repo = session.repos.find((r) => r.name === a.repo);
    const wrong = text.includes(TO_WRITE)
      ? 'it still has parts to write'
      : repo && obeyed(repo, text);
    if (wrong) throw new Error(`${a.pin}: ${wrong}`);
  }
  const typed = { push: 'push', open: 'mr', comment: 'comment', close: 'close', edit: 'other' }[
    actions[0]?.do ?? 'edit'
  ];
  const spec = {
    ...{ actions, title: o.title, action: o.action ?? typed },
    pins: [...new Set([...pins, ...texts])],
  };
  const said = [...(await proofs(root, s, spec, origin)), sayActions(actions, session.repos)];
  return { ...spec, detail: [detail.trim(), ...said].filter(Boolean).join('\n\n') };
}

/** What `tw ask --again` asks: expired approval `o.again` as it was; a throw when it would not be that now. */
async function askAgain(
  root: string,
  s: string,
  o: { again: string; do?: Action[]; re?: string },
  origin: string,
) {
  const old = askOf(root, s, o.again);
  const pinned = old.pins?.map((p) => p.pane);
  /** The user signs the text as it was, so what it says of the proof must be so still. */
  const unproven = async () => {
    const { action, do: actions } = old;
    const said = await proofs(root, s, { action, actions, pins: pinned }, origin);
    if (actions) said.push(sayActions(actions, loadSession(root, s).repos));
    return old.detail.endsWith(said.join('\n\n'))
      ? null
      : 'what tw red says of its commit changed since it was asked';
  };
  const why = whyNotAgain(root, s, old) ?? whyNotDo(root, s, old, o.do) ?? (await unproven());
  if (why !== null)
    throw new Error(
      `not asked again: ${why}. When it is still needed, ask anew: tw ask ${s} --action ${old.action} …${o.re === undefined ? '' : `. Say so: tw send ${s} "<why>" --re ${o.re}`}`,
    );
  const { action, title, detail, pins } = old;
  return { action, title, detail, pins: pinned, same: pins, actions: old.do };
}

/** What a request for an approval says beside its text. */
type AskRequest = Pick<AskSpec, 'key' | 'instead' | 'minutes'>;

/**
 * What `tw step confirm <s> --bell` asks: whether the steps a resume brought may run, signed over every
 * command as it is; null when none waits. The approval itself confirms them (`shownSteps`). A text
 * that can't be shown as it is (held or changed by the guard, too long, hidden characters) is not
 * asked: the terminal is the other way, and with a passkey there is none.
 */
async function askSteps(root: string, s: string, o: AskRequest): Promise<HeldAsk | null> {
  const session = loadSession(root, s);
  const { steps, code } = toConfirm(root, s, session);
  if (!steps.length) return null;
  const many = steps.length === 1 ? '1 command' : `${String(steps.length)} commands`;
  try {
    const detail = confirmText(session, steps);
    const title = `Let ${many} from the store run here (session ${s})`;
    return await openAsk(root, s, { action: ASK_ACTION.STEPS, title, detail, exact: true, ...o });
  } catch (err) {
    const other = hasPasskey(root)
      ? `only the passkey confirms commands here, so one the bell can't show as it is can't be confirmed at all. Show the user every command and leave it to them: they run it themselves in a terminal of their own, or word the command that takes its place, for tw step add. Don't word one yourself, nor change one to fit`
      : `the other way: show the user every command, and on their yes in the terminal run tw step confirm ${s} ${code}`;
    throw new Error(`not asked in the bell: ${message(err)}\n${other}`, { cause: err });
  }
}

/**
 * What `tw lessons file <id>` asks: to post the text the user said File it to, pinned as they read it. In
 * the lesson's own session, `s`.
 */
function askLesson(root: string, id: string) {
  const { s, pane, text } = toFile(root, id);
  publicOnly(root, text); // the list may have grown since
  const at = paneRef(pane);
  const spec = {
    action: ASK_ACTION.OTHER,
    title: 'File a lesson as an issue',
    detail: 'Opens one issue on the tree-web project with exactly the pinned text.',
    pins: [at],
    same: [{ pane: at, sha256: sha256(text) }],
  };
  return { s, open: (o: AskRequest) => openAsk(root, s, { ...spec, ...o }) };
}

const olderPane = (repo: string) => `older-${repo}`;
/**
 * What `tw red` asks when a commit changed older tests: the user's yes to each change that has none, old
 * and new side by side in a pinned pane. The texts are read from git here, and from the last check which
 * tests did not run. A text the guard holds is not
 * shown: the card says so and how the user reads it in a terminal, and the answer covers it too.
 */
async function askOlder(
  root: string,
  s: string,
  name: string,
  { origin, into, ...o }: AskRequest & { origin: string; into?: string | undefined },
): Promise<HeldAsk> {
  const { repo, commit, base, branch } = redTarget(root, s, name, into);
  const work = readWork(repo.path, base, commit);
  const stopped = checkedRed(root, s, { repo, commit, base }, work)?.stopped ?? [];
  const all = olderOf(work, stopped);
  const waits = (await decidedOlder(root, s, name, all, origin)).map((x) => x.decided !== 'yes');
  const older = all.filter((_x, i) => waits[i]);
  const changes = changesOf(name, all).filter((_x, i) => waits[i]);
  if (!older.length || work.nothing !== undefined)
    throw new Error(
      `nothing was asked: no changed older test of ${name} waits for the user at ${commit.slice(0, SHORT_SHA)}`,
    );
  const texts = older.map(olderText);
  const { run, results } = await guard(root, s, 'out', 'red', [
    ...texts,
    ...older.map((x) => x.path),
  ]);
  const range = [base, commit].map((sha) => sha.slice(0, SHORT_SHA)).join(' ');
  /** How the user reads change `i` whole. */
  const read = (i: number) => {
    const [path, passed] = [older[i]?.path ?? '', results[texts.length + i]];
    const only = passed?.ok && passed.text === path ? ` -- ${shellWord(path)}` : '';
    return `Read it in a terminal:\n\n\`\`\`\`sh\ngit -C ${shellWord(repo.path)} diff ${range}${only}\n\`\`\`\``;
  };
  const write = async (shown: readonly (string | null)[]) => {
    const parts = texts.map((text, i) => {
      const is = shown[i] ?? '**Not shown: the guard holds its text.**';
      if (is === text) return `## ${String(i + 1)}\n\n${is}`;
      const cut =
        shown[i] == null ? '' : '**Not all of it is shown: the guard took something out.** ';
      return `## ${String(i + 1)}\n\n${is}\n\n${cut}${read(i)}`;
    });
    const md = [`# Older tests of ${name}: before and after`, ...parts].join('\n\n');
    const { n } = newWindow(root, s, RUNS_WINDOW);
    let clean = '';
    await splitWindow(root, s, n, olderPane(name), 'md', `${md}\n`, (text) => (clean = text));
    return { pane: `${String(n)}.${olderPane(name)}`, sha256: sha256(clean) };
  };
  const failed = results.find((r) => r.failed);
  if (failed) passedOut({ run, results: [failed] });
  // Each passed alone; what is held only beside the others is not shown either.
  const pin = await write(results.map((r) => (r.ok ? r.text : null))).catch((err: unknown) => {
    if (!(err instanceof HeldError)) throw err;
    return write([]);
  });
  const many =
    older.length === 1 ? 'a changed older test' : `${String(older.length)} changed older tests`;
  return openAsk(root, s, {
    action: ASK_ACTION.OTHER,
    title: `Accept ${many} of ${name}`,
    detail: `Commit ${commit.slice(0, SHORT_SHA)} of ${name} changes what tests from before expect, compared with ${branch}. The pinned text has each change, before and after.\n\nApprove accepts just these changes, in later commits too. Decline: the tests are put back, or you are asked again.`,
    pins: [pin.pane],
    same: [pin],
    red: { repo: name, ...(into === undefined ? {} : { into }), changes },
    ...o,
  });
}

/** The steps approval `rec` showed, while they are still just the ones to confirm; null once they changed. */
function shownSteps(root: string, s: string, rec: AskRecord) {
  const session = loadSession(root, s);
  const { steps } = toConfirm(root, s, session);
  try {
    if (!steps.length || confirmText(session, steps) !== rec.detail) return null;
  } catch {
    return null; // one that can't be shown is new
  }
  return { session, names: steps.map((x) => x.step) };
}

/** The whole command that carries out approval `id`: it says each action, for a permission rule. */
const doCommand = (s: string, id: string, actions: readonly Action[]) =>
  `tw do ${s} ${id} ${sayCommand(actions)}`;

/** What one request of `tw do` says: the whole command each time, so each is checked whole. */
interface CarryBody {
  /** Random, one per `tw do`, with its process: while that lives and speaks, no other may work on this approval. */
  claim: string;
  pid: number;
  /** The actions in the words of the command. */
  said: string[];
  /** Swaps a text's session images, as `tw mr --final`. */
  uploads: Record<string, string>;
  /** The action it asks for, from 0; with `did`, how far that is. */
  at?: number;
  did?: Did;
}
/** A `tw do` that says nothing for this long holds its approval no more. */
const CLAIM_MINUTES = 10;
const CLAIM_MS = CLAIM_MINUTES * MS_PER_MINUTE;

/**
 * Takes approval `id` for the claim of `o`, or keeps it, and puts `o.did` on record; how far each action
 * is then. In one step under the session's lock, where it looks at the state again: asked again
 * meanwhile (`replaced`), the approval lets nothing begin. The claim is in the record, so an app that
 * was restarted knows it.
 */
function claimAsk(root: string, s: string, id: string, { claim, pid, at, did }: CarryBody) {
  return inSession(root, s, () => {
    const file = askFile(root, s, id);
    const now = loadAsk(file);
    if (now.state !== ASK_STATE.APPROVED)
      throw new Error(`ask ${id} is ${now.state}, not approved`);
    const { carrying: by, do: actions = [] } = now;
    const works = by && alive(by.pid) && Date.now() - Date.parse(by.ts) < CLAIM_MS;
    // What is done is said by who began it.
    if (by?.claim !== claim && (works || did?.state === 'done'))
      throw new BusyError(`another tw is at work on ask ${id}`);
    const all = { ...now.did };
    const isDone = (i: number) => all[String(i)]?.state === 'done';
    if (at !== undefined) {
      if (!actions[at]) throw new UsageError(`ask ${id} has no action ${String(at + 1)}`);
      const first = actions.findIndex((_a, i) => !isDone(i));
      if (first >= 0 && first < at)
        throw new Error(`action ${String(first + 1)} of ask ${id} comes first`);
      if (did?.state === 'started' && isDone(at))
        throw new Error(`action ${String(at + 1)} of ask ${id} is carried out already`);
      // Began before: how it was then is what tells whether it was done.
      if (did && !isDone(at))
        all[String(at)] = did.state === 'done' ? did : (all[String(at)] ?? did);
    }
    const carrying = actions.every((_a, i) => isDone(i))
      ? undefined
      : { claim, pid, ts: new Date().toISOString() };
    writeAtomic(file, json({ ...now, ...(did ? { did: all } : {}), carrying }));
    return all;
  });
}

/**
 * One request of `tw do <s> <ask-id> <the actions in words>`: with no `at`, the names of the typed
 * actions approval `id` signed (actions.ts); with it, that action and its text, for the agent part to
 * carry out. Before each answer everything is checked anew: the approval (`approvedAsk`), that `said`
 * names the same actions, that every text is ready to post, and the action's project. Only that an
 * action is done is kept without: it is, whatever became of the approval meanwhile.
 */
async function carryAsk(
  root: string,
  s: string,
  id: string,
  o: CarryBody & { origin: string },
): Promise<{ actions: string[] } | Step | object> {
  const { at, did, said, uploads } = o;
  if (did && at === undefined) throw new UsageError('did goes with at');
  if (did?.state === 'done') {
    askOf(root, s, id);
    claimAsk(root, s, id, o);
    return {};
  }
  const { do: actions, pins = [] } = await approvedAsk(root, s, id, o.origin);
  if (!actions)
    throw new UsageError(`ask ${id} signed no typed actions: ask with --do <actions.json>`);
  if (JSON.stringify(said) !== JSON.stringify(sayWords(actions)))
    throw new UsageError(
      `the command does not say what was approved, so nothing was done; run it as: ${doCommand(s, id, actions)}`,
    );
  const { repos } = loadSession(root, s);
  const drafts = pins.map((p) => readFileSync(join(root, s, p.file), 'utf8'));
  const images = new Set(drafts.flatMap(imagesIn));
  const stray = Object.keys(uploads).find((x) => !images.has(x));
  if (stray !== undefined) throw new UsageError(`uploads.json, ${stray}: no text shows it`);
  const draftOf = (a: Action) => drafts[pins.findIndex((p) => p.pane === a.pin)];
  for (const a of actions) {
    const repo = repos.find((r) => r.name === a.repo);
    const draft = draftOf(a);
    if (!repo || draft === undefined) continue;
    const own = Object.entries(uploads).filter(([x]) => imagesIn(draft).includes(x));
    checkFinal(repo, draft, Object.fromEntries(own));
  }
  const action = at === undefined ? undefined : actions[at];
  if (at === undefined || !action) {
    claimAsk(root, s, id, o);
    return { actions: actions.map((a) => a.do) };
  }
  const { name, path, web, host } = repoFor(repos, action);
  const draft = draftOf(action);
  if (action.pin !== undefined && draft === undefined)
    throw new Error(`ask ${id} pinned no ${action.pin}`);
  const text = swapImages(draft ?? '', uploads);
  const { [String(at)]: far } = claimAsk(root, s, id, o);
  return { action, repo: { name, path, web, host }, text, did: far };
}

/**
 * Writes `answer` on ask `id` if nobody has answered it: false when somebody has. The one way an
 * ask's state changes, so of two answers at once the first stands.
 */
function answerAsk(root: string, s: string, id: string, answer: () => Partial<AskRecord>): boolean {
  return inSession(root, s, () => {
    const file = askFile(root, s, id);
    const cur = loadAsk(file);
    if (cur.state !== ASK_STATE.PENDING) return false;
    writeAtomic(file, json({ ...cur, ...answer() }));
    return true;
  });
}

/**
 * The page messages still open, each with the command that closes it, on stderr after a reply that
 * names none (`--re`): so an answered message doesn't stay "Delivered" on the page.
 */
function openLines(root: string, s: string): string[] {
  return openMessages(root, s).map((m) => {
    const said = typeof m.line.text === 'string' ? ` "${clip(m.line.text, NOTE_CHARS)}"` : '';
    return `still open: ${m.id} (${m.state})${said}; answered by this? tw ack ${s} ${m.id} done`;
  });
}

/** `tw ask --cancel`: the user answered in the terminal; the page's card says so. */
export function cancelAsk(root: string, s: string, id: string): { ask: string; state: AskState } {
  sessionDir(root, s);
  if (!RUN_ID.test(id))
    throw new UsageError(`ask id ${JSON.stringify(id)} must match ${String(RUN_ID)}`);
  const file = askFile(root, s, id);
  if (!existsSync(file)) throw new Error(`no ask ${id} in session ${s}`);
  answerAsk(root, s, id, () => ({
    state: 'cancelled',
    by: 'terminal',
    answered_at: new Date().toISOString(),
  }));
  return { ask: id, state: loadAsk(file).state };
}

// ---- what waits on the user (the page's bell and its "waiting on you" popup) ----------------

/** What waits on the user: an approval (`tw ask`), or a ❓ of a tree pane. */
const PENDING_KIND = { APPROVAL: 'approval', DECISION: 'decision' } as const;
/** A ❓'s state: open (the user's to answer), or answered in words, which waits on the guard, then on Claude. */
const DECISION_STATE = {
  OPEN: 'open',
  WAITING_ON_GUARD: 'waiting_on_guard',
  WAITING_ON_CLAUDE: 'waiting_on_claude',
} as const;

interface PendingApproval {
  kind: typeof PENDING_KIND.APPROVAL;
  ask: string;
  action: AskAction;
  title: string;
  expires: string;
}

interface PendingDecision {
  kind: typeof PENDING_KIND.DECISION;
  /** `<window>/<n>-<name>.tree.json`, as the page posts a decision. */
  pane: string;
  window: string;
  name: string;
  title: string;
  q: string;
  level: string;
  text: string;
  context?: string;
  priority: Priority;
  options: { id: string; label: string; recommended?: true }[];
  /** How the asking nodes are drawn, one text per node. */
  lines: string[];
  state: (typeof DECISION_STATE)[keyof typeof DECISION_STATE];
  /** The answer in words: its `text`, or while the guard has not checked it the `run` that has it. */
  other?: { id: string; text?: string; run?: string; ts: string };
}

type PendingItem = PendingApproval | PendingDecision;

const PRIORITY_RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

/** Session `s`'s open approvals: pending and not expired at `now`, read from their records now. */
function openAsks(root: string, s: string, now = Date.now()): AskRecord[] {
  const asksDir = join(root, s, 'asks');
  const open: AskRecord[] = [];
  for (const f of existsSync(asksDir) ? readdirSync(asksDir) : []) {
    const id = f.slice(0, -'.json'.length);
    if (!f.endsWith('.json') || !RUN_ID.test(id)) continue;
    try {
      const a = loadAsk(join(asksDir, f));
      if (a.state === ASK_STATE.PENDING && Date.parse(a.expires) > now) open.push(a);
    } catch {
      // Being written: the next read has it.
    }
  }
  return open;
}

/** An approval's pinned copy as it is now (empty once gone), and whether it is still as asked. */
function pinnedCopy(root: string, s: string, p: Pin): { text: string; matches: boolean } {
  const file = join(root, s, p.file);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return { text, matches: sha256(text) === p.sha256 };
}

/**
 * The names of session `s`'s images that a pinned copy of one of its open approvals shows: an
 * `<img>` of the copy as the server renders it (a link to an image, or its URL in text, is no
 * image), the copy still as asked. What a paired device may read of `asset/:name`
 * (`READ_WHEN.SHOWN_BY_OPEN_ASK`); read from the records on each call, never kept, so an answer,
 * a cancel or the expiry refuses the image from the next request on.
 */
function openAskImages(root: string, s: string, now = Date.now()): Set<string> {
  const own = assetUrl(s, '');
  const names = new Set<string>();
  for (const a of openAsks(root, s, now))
    for (const p of a.pins ?? []) {
      const copy = pinnedCopy(root, s, p);
      if (!copy.matches) continue;
      for (const [, src = ''] of markdownHtml(copy.text).matchAll(/<img src="([^"]*)"/g)) {
        const name = src.slice(own.length);
        if (src.startsWith(own) && ASSET_NAME.test(name)) names.add(name);
      }
    }
  return names;
}

/**
 * What waits on the user in session `s`, in the page's order: approvals (the soonest to expire
 * first), then open questions of every window by priority, then window, pane and question number.
 * `count` is the bell's: a question answered in words waits on Claude, not the user, until the
 * latest of Claude's acks and replies about that answer is a `done` ack (its own, or a `decide
 * --re` chain's) or a reply (`send --re`, `summarize --re`). A `delivered` ack (`tw watch`) only
 * says the agent was told, and changes nothing. `next`: when the first approval expires (no file
 * changes then).
 */
function pendingItems(
  root: string,
  s: string,
  now = Date.now(),
): { items: PendingItem[]; count: number; next?: number } {
  const session = loadSession(root, s);
  const approvals: PendingApproval[] = openAsks(root, s, now).map((a) => ({
    kind: PENDING_KIND.APPROVAL,
    ask: a.id,
    action: a.action,
    title: a.title,
    expires: a.expires,
  }));
  approvals.sort((x, y) => Date.parse(x.expires) - Date.parse(y.expires));
  // The newest answer in words per question, and how far Claude is with each.
  const others = new Map<string, NonNullable<PendingDecision['other']>>();
  const acks = new Map<string, unknown>();
  for (const e of chatLines(root, s)) {
    if (e.from === 'user' && e.kind === 'decision' && typeof e.other === 'string')
      others.set(`${String(e.pane)}#${String(e.q)}`, {
        id: String(e.id),
        text: e.other,
        ts: String(e.ts),
      });
    if (e.from !== FROM.CLAUDE || typeof e.re !== 'string') continue;
    if (e.kind === CHAT_KIND.ACK && e.state !== ACK.DELIVERED) acks.set(e.re, e.state);
    // A reply answers it, as `done` does.
    if (e.kind === CHAT_KIND.TEXT || e.kind === CHAT_KIND.SUMMARY) acks.set(e.re, ACK.DONE);
  }
  // While one waits for the guard every later one does too, so these are the newest.
  for (const { line } of waitingOf(root, s))
    if (typeof line.q === 'string')
      others.set(`${String(line.pane)}#${line.q}`, {
        id: line.id,
        run: line.run,
        ts: String(line.ts),
      });
  const code = codeAt(root, s, session);
  const decisions: (PendingDecision & { order: number[] })[] = [];
  for (const w of windowDirs(root, s)) {
    for (const p of panesOf(root, s, w.id).filter((x) => x.kind === PANE_KIND.TREE)) {
      let tree: Tree;
      try {
        const raw: unknown = JSON.parse(readFileSync(join(root, s, p.path), 'utf8'));
        // A pane not in a tree's shape (being written, or edited by hand) shows its own problems.
        const shape = treeSchema.validate(raw);
        if (shape.error) continue;
        tree = shape.value;
      } catch {
        continue;
      }
      const open = tree.questions.filter((q) => q.answer === undefined);
      if (!open.length) continue;
      const drawn = drawnLines(tree, code);
      for (const q of open) {
        const other = others.get(`${p.path}#${q.id}`);
        const waiting = other !== undefined && acks.get(other.id) !== ACK.DONE;
        const priority = q.priority ?? PRIORITY.NORMAL;
        decisions.push({
          kind: PENDING_KIND.DECISION,
          pane: p.path,
          window: w.id,
          name: p.name,
          title: tree.title,
          q: q.id,
          level: q.level,
          text: q.text,
          ...(q.context === undefined ? {} : { context: q.context }),
          priority,
          options: q.options.map((o) => ({
            id: o.id,
            label: o.label,
            ...(o.recommended ? { recommended: true as const } : {}),
          })),
          lines: allNodes(tree.nodes)
            // A plain question's node only repeats its number.
            .filter((n) => !isQuestionsPane(p.path) && n.ask?.includes(q.id))
            .flatMap((n) => drawn.get(n.id) ?? []),
          state: !waiting
            ? DECISION_STATE.OPEN
            : other.run === undefined
              ? DECISION_STATE.WAITING_ON_CLAUDE
              : DECISION_STATE.WAITING_ON_GUARD,
          ...(waiting ? { other } : {}),
          order: [PRIORITY_RANK[priority], w.n, p.n, Number(q.id.slice(1))],
        });
      }
    }
  }
  const byOrder = (x: number[], y: number[]) => x.reduce((d, v, i) => d || v - (y[i] ?? 0), 0);
  decisions.sort((x, y) => byOrder(x.order, y.order));
  const first = approvals[0];
  return {
    items: [...approvals, ...decisions.map(({ order: _order, ...d }) => d)],
    count: approvals.length + decisions.filter((d) => d.state === DECISION_STATE.OPEN).length,
    ...(first ? { next: Date.parse(first.expires) } : {}),
  };
}

/**
 * Each node's drawn lines at the pinned sha, none when the tree no longer validates there. With a
 * repo that can be read nowhere, the lines as the tree holds them: the question still shows.
 */
function drawnLines(tree: Tree, code: CodeAt): Map<string, string> {
  try {
    const v = validate(tree, code.repos);
    return v.ok ? nodeTexts(v.tree) : new Map<string, string>();
  } catch (err) {
    if (err instanceof FolderGoneError) return nodeTexts(tree);
    throw err;
  }
}

// ---- where a fresh session starts (tw brief) --------------------------------------------------

/** A page message no reply or `done` ack has closed yet. */
interface OpenMessage {
  id: string;
  line: Record<string, unknown>;
  state: MsgState;
  /** The note of its latest `working` ack. */
  note: string;
}

/**
 * The page messages still waiting for Claude, oldest first, each in the state its status row shows
 * (page.ts `applyAck`, `applyReply`): a reply (`send --re`, `summarize --re`) or a `done` ack
 * closes one, and a later `working` opens it again; `delivered` moves only a sent one, `received`
 * a sent or delivered one. An approval's `answer` and an option picked for a ❓ (the server ran its
 * decide) wait for nothing. A held line and a script's wait, though nobody works on them, until
 * Claude acks them `done` (having told the user in the terminal).
 */
function openMessages(root: string, s: string): OpenMessage[] {
  const all = new Map<string, OpenMessage>();
  for (const e of chatLines(root, s)) {
    if (e.from === FROM.USER) {
      const picked = e.kind === CHAT_KIND.DECISION && typeof e.other !== 'string';
      const none =
        isOneOf([CHAT_KIND.ANSWER, CHAT_KIND.WAITING, CHAT_KIND.DROPPED], e.kind) || picked;
      if (typeof e.id === 'string' && MSG_ID.test(e.id) && !none)
        all.set(e.id, { id: e.id, line: e, state: MSG_STATE.SENT, note: '' });
      continue;
    }
    const m = e.from === FROM.CLAUDE && typeof e.re === 'string' ? all.get(e.re) : undefined;
    if (!m) continue;
    if (e.kind === CHAT_KIND.TEXT || (e.kind === CHAT_KIND.SUMMARY && RUN_ID.test(String(e.run))))
      m.state = MSG_STATE.ANSWERED;
    if (e.kind !== CHAT_KIND.ACK) continue;
    const early = m.state === MSG_STATE.SENT || m.state === MSG_STATE.DELIVERED;
    if (e.state === ACK.DELIVERED && m.state === MSG_STATE.SENT) m.state = MSG_STATE.DELIVERED;
    else if (e.state === ACK.RECEIVED && early) m.state = MSG_STATE.RECEIVED;
    else if (e.state === ACK.WORKING) {
      m.state = MSG_STATE.WORKING;
      m.note = typeof e.note === 'string' ? e.note : '';
    } else if (e.state === ACK.DONE) m.state = MSG_STATE.DONE;
  }
  return [...all.values()].filter(
    (m) => m.state !== MSG_STATE.DONE && m.state !== MSG_STATE.ANSWERED,
  );
}

/** All that `tw brief` prints, in bytes (about 2k tokens). */
const BRIEF_KIB = 6;
const BRIEF_BYTES = BRIEF_KIB * KIB;
/** How many items of each list and characters of each text `tw brief` shows: the first that fits. */
const BRIEF_FITS = [
  { items: 8, chars: 160 },
  { items: 4, chars: 80 },
] as const;

/** `text` on one line, cut to `n` characters with `…` (never between the halves of a surrogate pair). */
function clip(text: string, n: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  if (one.length <= n) return one;
  const cut = one.slice(0, n - 1);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/** The first `n` of `items` as `show` writes them, then `…and N more`. */
function capped<T>(items: readonly T[], n: number, show: (x: T) => string): string[] {
  const shown = items.slice(0, n).map(show);
  return items.length > n ? [...shown, `…and ${String(items.length - n)} more`] : shown;
}

/** A time as local `HH:MM`, after its `MM-DD` when it is not on `now`'s day. */
function clock(iso: unknown, now: number): string {
  const d = new Date(String(iso));
  if (Number.isNaN(d.getTime())) return '?';
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
}

/** `2-flows/1-flow.tree.json` → `2.flow`: a pane as `--pin` takes it (and, after `<s>:`, `decide`). */
function paneRef(path: unknown): string {
  const [w = '', p = ''] = String(path).split('/');
  const n = WINDOW_DIR.exec(w)?.[1];
  const name = PANE_FILE.exec(p)?.[2];
  return n !== undefined && name !== undefined ? `${n}.${name}` : String(path);
}

/** A run's level: critical when lost, else its result's, else success or error by `ok`. */
function runLevel(run: Run): Result['level'] {
  if (run.state === RUN_STATE.LOST) return LEVEL.CRITICAL;
  return resultOf(run).level ?? (run.ok ? LEVEL.SUCCESS : LEVEL.ERROR);
}

const runMark = (run: Run) => LEVEL_MARK[runLevel(run)];

/** What a run ran: its step (or its chain), and the pane of a tree or a decide. */
const runLabel = (run: Run) =>
  run.chain === CHAIN.TREE || run.chain === CHAIN.DECIDE
    ? `${stepName(run)} ${paneRef(run.pane)}`
    : stepName(run);

/** A run's result line (code's text: counts, never log text), or `no result`. */
function resultText(run: Run): string {
  return resultOf(run).text ?? 'no result';
}

/** `tw brief`'s line on the watch, only while none follows an open session. */
const watchBrief = (root: string, s: string, session: Session): string[] =>
  session.closed !== undefined || isWatched(root, s)
    ? []
    : [
        `watch: none is running, so page messages wait. Start one with Monitor: ${watchCommand(root, s)}`,
      ];

/** What stops the texts of `session` now, with the judge on or off as it has it (outage.ts). */
const blockedOf = (root: string, session: Session, now?: number, tw?: string) =>
  blocked(root, session.guard?.mode === GUARD_MODE.OFF, now, tw);

/**
 * The text of page message `e`, whose guard run `e.run` could not have it judged, as that run's record
 * has it: redacted. Undefined when the record is not here (a session resumed on another machine).
 */
function waitingText(root: string, s: string, e: { run: string }): string | undefined {
  try {
    const run: unknown = JSON.parse(readFileSync(runFile(root, s, e.run), 'utf8'));
    const results = field(run, 'output');
    const text = field(Array.isArray(results) ? results[0] : undefined, 'text');
    return typeof text === 'string' ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The page messages and answers in words of `s` that wait for the guard, oldest first, each with its text. */
const waitingOf = (root: string, s: string) =>
  waitingIn(chatLines(root, s)).flatMap((line) => {
    const text = waitingText(root, s, line);
    return text === undefined ? [] : [{ line, text }];
  });

/** Whether waiting line `line` answers a question that was decided meanwhile, or is gone. */
function isDecided(root: string, s: string, line: Record<string, unknown>): boolean {
  const { pane, q } = line;
  if (typeof pane !== 'string' || typeof q !== 'string') return false;
  const file = join(root, s, pane);
  if (!existsSync(file)) return true;
  try {
    const question = readTree(file, pane).questions.find((x) => x.id === q);
    return !question || question.answer !== undefined;
  } catch {
    return false; // no tree just now: the answer changes nothing by itself
  }
}

/** `tw brief`'s line on the page messages that wait for the judge. */
function waitingBrief(root: string, s: string): string[] {
  const n = waitingOf(root, s).length;
  const what = n === 1 ? '1 page message waits' : `${String(n)} page messages wait`;
  return n ? [`chat: ${what} for the guard; tw watch hands on each once it is checked`] : [];
}

/** `tw brief`'s lines on the guard: while it can't run, and while the page has the judge off. */
function guardBrief(root: string, session: Session, now: number): string[] {
  const g = session.guard;
  const down = blockedOf(root, session, now, agentCommand(root));
  const said = down
    ? [`guard: ${down.title}. ${down.text}${down.paste === undefined ? '' : ` ${down.paste}`}`]
    : [];
  if (g?.mode !== GUARD_MODE.OFF) return said;
  return [
    ...said,
    `guard: the judge is off since ${clock(g.at, now)} (the user turned it off on the page with the passkey; redaction and code's holds still run)`,
  ];
}

/**
 * `tw brief`'s lines on what a resume held, when there is any: how many chat lines,
 * and how many files it left out for their names, never what they said. The page shows the user
 * each marker (`heldLine`, `heldNameLine`).
 */
function heldBrief(root: string, s: string): string[] {
  const markers = chatLines(root, s).filter(isHeldMarker);
  const files = markers.reduce((n, e) => n + heldNameFiles(e), 0);
  const n = markers.filter((e) => !heldNameFiles(e)).length;
  const lines = n === 1 ? '1 line was' : `${String(n)} lines were`;
  return [
    ...(n
      ? [
          `chat: ${lines} held by the guard on a resume; the page shows the user where (no text here)`,
        ]
      : []),
    ...(files
      ? [
          `files: left out on a resume: ${heldNames(files)}; the page shows the user which (no name here)`,
        ]
      : []),
  ];
}

/** The whole `tw new-session` that opens `s` again as it was: its issues, and its repos at their refs. */
const reopenCommand = (root: string, s: string, session: Session) =>
  [
    agentCommand(root),
    'new-session',
    s,
    ...(session.issues ?? [session.issue]).flatMap((i) => [
      '--issue',
      shellWord(`${i.repo}#${String(i.iid)}`),
    ]),
    ...session.repos.flatMap((r) => ['--repo', shellWord(`${r.name}=${r.path}@${r.ref}`)]),
  ].join(' ');

/**
 * `tw brief <s>`: where a fresh session (after /clear) picks the work up, in at most BRIEF_BYTES of
 * plain text. The session (its title and the profile it runs in on the first line, its issues,
 * repos at their pinned sha, those whose folder is gone with the command that points the session
 * elsewhere (checkout.ts `goneText`), steps and windows); what waits on the user (`pendingItems`); the
 * page messages not answered yet (`openMessages`); the last run of each step, the last ladder and
 * deploy, the runs still running or lost, and those that need a summary; the MR panes (draft or
 * final) and their approvals; the screenshots; where the session is in its template's route
 * (`routeOf`), when it has one; then `next:`, the first thing to do. A list shows at
 * most 8 items (then `…and N more`; the windows all) and a text 160 characters; a session too big
 * for that gets 4 and 80, and is then cut at a line, keeping `next:`. A section with nothing in it
 * is left out.
 *
 * Read-only: no chat line, no ack, no file or folder made, and no guard. Every text it prints was
 * guarded when it was written (page lines, issue titles, a tree's questions, approval titles, ack
 * notes) or made by code (a run's `output.result.text`, ids, states), and a held page line carries
 * no text: the reasoning `tw watch` hands page lines on by. The lines a resume held are counted
 * (`heldBrief`), and are no messages to answer.
 */
export function brief(
  root: string,
  s: string,
  profile: Profile = PROFILE.WORK,
  now = Date.now(),
): string {
  const session = loadSession(root, s);
  // Everything is read once; only how much of it shows changes, to fit BRIEF_BYTES.
  const windows = windowDirs(root, s).map((w) => ({
    ...w,
    panes: panesOf(root, s, w.id),
  }));
  const { items } = pendingItems(root, s, now);
  const approvals = items.filter((x): x is PendingApproval => x.kind === PENDING_KIND.APPROVAL);
  const decisions = items.filter((x): x is PendingDecision => x.kind === PENDING_KIND.DECISION);
  const messages = openMessages(root, s);
  const heldLines = heldBrief(root, s);
  const waits = waitingBrief(root, s);
  const watchLine = watchBrief(root, s, session);
  const progress = readProgress(root, s);
  const route = routeOf(root, s);
  const folderGone = goneText(root, s, session);
  const done = doneRuns(root, s);
  const unfinished = unfinishedRuns(root, s).sort(byStarted);
  const running = unfinished.filter((r) => r.state === RUN_STATE.RUNNING);
  const lost = unfinished.filter((r) => r.state === RUN_STATE.LOST);
  const ended = [...done, ...lost].sort(byStarted);
  // Newest first: the work stopped at the latest.
  const unsummarized = ended.filter((r) => needsSummary(r) && !r.summary).reverse();
  const steps = Object.keys(session.steps);
  const lastOf = new Map<string, Run>();
  for (const r of done) if (r.chain === CHAIN.RUN) lastOf.set(stepName(r), r);
  const rank = (r: Run) =>
    steps.includes(stepName(r)) ? steps.indexOf(stepName(r)) : steps.length;
  const lastRuns = [...lastOf.values()].sort((a, b) => rank(a) - rank(b));
  const lastLadder = done.filter((r) => r.chain === CHAIN.LADDER).at(-1);
  const lastDeploy = done.filter((r) => r.chain === CHAIN.DEPLOY).at(-1);
  // A draft still has a part to write or a session image to upload (`writeMr`).
  const mrPanes = windows
    .filter((w) => w.name === MR_WINDOW)
    .flatMap((w) => w.panes.filter((p) => p.kind === PANE_KIND.MD && p.name.startsWith(MR_PANE)))
    .map((p) => {
      let text = '';
      try {
        text = readFileSync(join(root, s, p.path), 'utf8');
      } catch {
        // Replaced since the listing: the next brief reads the new one.
      }
      const left = [
        ...(text.includes(TO_WRITE) ? ['parts to write'] : []),
        ...(text.includes(assetUrl(s, '')) ? ['images to upload'] : []),
      ];
      const state = left.length ? `draft (${left.join(', ')})` : 'final';
      return `${p.name.slice(MR_PANE.length)}: ${state}, ${p.path}`;
    });
  const asksDir = join(root, s, 'asks');
  const mrAsks = (existsSync(asksDir) ? readdirSync(asksDir) : [])
    .filter((f) => f.endsWith('.json') && RUN_ID.test(f.slice(0, -'.json'.length)))
    .sort()
    .reverse()
    .flatMap((f) => {
      try {
        const a = loadAsk(join(asksDir, f));
        return a.action === ASK_ACTION.MR ? [a] : [];
      } catch {
        return []; // being written: the next brief has it
      }
    });
  let shots: Shot[] | undefined;
  try {
    const raw: unknown = JSON.parse(readFileSync(screensFile(root, s), 'utf8'));
    shots = shaped(raw, SHOTS_SCHEMA);
  } catch {
    // No screenshots yet.
  }

  /** How to answer page message `m`: by its kind, and the run that worked on it. */
  const answer = (m: OpenMessage): string => {
    const e = m.line;
    // The judge turned off or on: nothing to do but say so (SKILL.md's routing).
    if (e.kind === CHAT_KIND.GUARD) return judgeSaid(s, m.id, e.mode);
    // Save and close whose save was ✗: that save's card is the answer, with a summary.
    if (e.kind === CHAT_KIND.AGAIN)
      return `answer page message ${m.id}: ${againCommand(root, s, e)}`;
    if (e.kind === CHAT_KIND.SAVE && RUN_ID.test(String(e.run)))
      return `answer page message ${m.id}: tw summarize ${s} ${String(e.run)} --re ${m.id} (the save that failed)`;
    const ran = ended.filter((r) => r.re === m.id).at(-1);
    const how =
      ran && needsSummary(ran) && !ran.summary
        ? `tw summarize ${s} ${ran.id} --re ${m.id}`
        : e.kind === CHAT_KIND.RUN && !ran
          ? `tw run ${s} ${String(e.step)} --re ${m.id}`
          : e.kind === CHAT_KIND.DECISION
            ? `tw decide ${s}:${paneRef(e.pane)} ${String(e.q)} <option> --re ${m.id} (an option that does what the user said), or tw send ${s} --re ${m.id}`
            : `tw send ${s} --re ${m.id}`;
    return `answer page message ${m.id}: ${how}`;
  };

  /**
   * The first that applies; a message a running chain works on waits for that run. A held line and
   * a script's are listed but never next: SKILL.md's routing says what they get (the user told in
   * the terminal, then a wait), and a session before this one had them in hand.
   */
  const next = (): string => {
    if (session.closed)
      return `next: closed since ${clock(session.closed, now)}; only when the user wants to go on, reopen it: ${reopenCommand(root, s, session)}`;
    const working = new Set(running.map((r) => r.re));
    const theirs = (x: OpenMessage) =>
      x.line.kind === CHAT_KIND.HELD || x.line.source === SOURCE.SCRIPT;
    const m = messages.find((x) => !working.has(x.id) && !theirs(x));
    if (m) return `next: ${answer(m)}`;
    const [unsum] = unsummarized;
    if (unsum)
      return `next: tw summarize ${s} ${unsum.id} (${runLabel(unsum)} ${runMark(unsum)} needs a summary)`;
    const [busy] = running;
    if (busy)
      return `next: tw wait ${s} ${busy.id} (${runLabel(busy)}, running since ${clock(busy.started, now)})`;
    const [approval] = approvals;
    if (approval)
      return `next: remind the user of the pending approval ${approval.ask} (it expires at ${clock(approval.expires, now)})`;
    const q = decisions.find((d) => d.state === DECISION_STATE.OPEN);
    if (q) return `next: the user decides ❓${q.q.slice(1)} in ${s}:${paneRef(q.pane)}`;
    const broken = lastRuns.find((r) =>
      [LEVEL.ERROR, LEVEL.CRITICAL].some((l) => l === runLevel(r)),
    );
    if (broken)
      return `next: fix step ${stepName(broken)}, whose last run is ${runMark(broken)} (run ${broken.id})`;
    return `next: ${route?.next ?? 'nothing pending'}`;
  };

  const render = ({ items: n, chars }: { items: number; chars: number }): string[] => {
    const half = chars / 2;
    const indent = (line: string) => `  ${line}`;
    const out = [
      `${s} · ${clip(session.title, chars)} · profile ${profile}`,
      `dir: ${join(root, s)}`,
      ...watchLine,
      ...(progress.length ? [`progress: ${clip(progressLine(progress, now), chars * 2)}`] : []),
      ...(route?.lines.length
        ? [`template ${String(session.template)}:`, ...route.lines.map(indent)]
        : []),
    ];
    const issues = session.issues ?? [{ ...session.issue, title: session.title }];
    const issue = (i: (typeof issues)[number]) =>
      `${i.repo}#${String(i.iid)}${issues.length > 1 ? ` ${clip(i.title, half)}` : ''}`;
    out.push(`issues: ${capped(issues, n, issue).join(' · ')}`, 'repos:');
    const repo = (r: Repo) =>
      `${r.name} @ ${r.sha.slice(0, SHORT_SHA)} (${r.ref}) in ${r.path}${r.on_remote ? '' : ' ⚠ not on remote'}`;
    out.push(...capped(session.repos, n, repo).map(indent));
    if (folderGone !== null) out.push(`folder gone: ${folderGone}`);
    if (steps.length) out.push(`steps: ${capped(steps, n, (x) => x).join(', ')}`);
    out.push(...guardBrief(root, session, now), ...waits, ...heldLines);
    const panes = (w: (typeof windows)[number]) =>
      capped(w.panes, n, (p) => `${p.name} (${p.kind})`).join(', ') || 'no panes';
    // Every window: the other sections name panes in any of them.
    if (windows.length)
      out.push(`windows: ${windows.map((w) => `${w.id}: ${panes(w)}`).join(' · ')}`);

    const ask = (a: PendingApproval) =>
      `approval ${a.ask} (${a.action}) "${clip(a.title, chars)}", expires ${clock(a.expires, now)}`;
    const decision = (d: PendingDecision) => {
      const q = `❓${d.q.slice(1)} ${s}:${paneRef(d.pane)}`;
      if (d.state === DECISION_STATE.WAITING_ON_GUARD)
        return `${q}: the user answered in words, which waits for the guard (no text here)`;
      if (d.state === DECISION_STATE.WAITING_ON_CLAUDE)
        return `${q} waiting on Claude: the user answered in words (${d.other?.id ?? '?'}) "${clip(d.other?.text ?? '', half)}"`;
      const priority = d.priority === PRIORITY.NORMAL ? '' : ` (${d.priority})`;
      const option = (o: PendingDecision['options'][number]) =>
        `${o.recommended ? '★' : ''}${o.id} ${clip(o.label, half)}`;
      return `${q}${priority}: ${clip(d.text, chars)} [${capped(d.options, n, option).join(' | ')}]`;
    };
    const waiting = [...approvals.map(ask), ...decisions.map(decision)];
    if (waiting.length) out.push('needs the user:', ...capped(waiting, n, (x) => x).map(indent));

    /** What a page message asked, by its kind. */
    const asked = (e: OpenMessage['line']): string => {
      if (e.kind === CHAT_KIND.HELD) return 'held by the guard (no text)';
      if (e.kind === CHAT_KIND.RUN) return `Run ${String(e.step)}`;
      if (e.kind === CHAT_KIND.AGAIN) return `Ask again (approval ${String(e.ask)})`;
      if (e.kind === CHAT_KIND.DECISION)
        return `❓${String(e.q).slice(1)} ${s}:${paneRef(e.pane)} in words "${clip(String(e.other), chars)}"`;
      if (e.kind === CHAT_KIND.TEXT) return `"${clip(String(e.text), chars)}"`;
      if (e.kind === CHAT_KIND.SAVE)
        return `Save and close, not saved (run ${String(e.run)}): the session stays open`;
      return String(e.kind);
    };
    const said = (m: OpenMessage) => {
      const e = m.line;
      const what = asked(e);
      const state =
        m.state === MSG_STATE.WORKING && m.note ? `working (${clip(m.note, half)})` : m.state;
      const script = e.source === SOURCE.SCRIPT ? ' (from a script)' : '';
      return `${m.id} ${clock(e.ts, now)} ${state}: ${what}${script}`;
    };
    if (messages.length)
      out.push(
        'page messages not answered yet, oldest first:',
        ...capped(messages, n, said).map(indent),
      );

    const runs = capped(
      lastRuns,
      n,
      (r) => `${stepName(r)} ${runMark(r)} ${clip(resultText(r), chars)} (run ${r.id})`,
    );
    if (lastLadder) {
      const rungs = rungsOf(lastLadder);
      const rung = (g: Rung) =>
        `${g.step}${g.alone ? '!' : ''} ${g.level === null ? '–' : LEVEL_MARK[g.level]}`;
      runs.push(
        `ladder ${runMark(lastLadder)} ${capped(rungs, n, rung).join(' → ')} (run ${lastLadder.id})`,
      );
    }
    if (lastDeploy)
      runs.push(
        `deploy ${runMark(lastDeploy)} ${clip(resultText(lastDeploy), chars)} (run ${lastDeploy.id})`,
      );
    if (runs.length) out.push('runs, the last of each step:', ...runs.map(indent));
    const since = (r: Run) => `${runLabel(r)} since ${clock(r.started, now)} (run ${r.id})`;
    if (running.length) out.push(`running: ${capped(running, n, since).join(', ')}`);
    const gone = (r: Run) => `${runLabel(r)} (run ${r.id})`;
    if (lost.length) out.push(`lost (its process is gone): ${capped(lost, n, gone).join(', ')}`);
    const unsum = (r: Run) => `${runLabel(r)} ${runMark(r)} (run ${r.id})`;
    if (unsummarized.length)
      out.push(`needs summary, newest first: ${capped(unsummarized, n, unsum).join(', ')}`);

    const mrAsk = (a: AskRecord) => {
      const state = askState(a, now);
      const until = state === ASK_STATE.PENDING ? ` until ${clock(a.expires, now)}` : '';
      return `ask ${a.id} ${state}${until}: "${clip(a.title, half)}"`;
    };
    const mr = [...requestLines(session), ...mrPanes, ...mrAsks.map(mrAsk)];
    if (mr.length) out.push('MR:', ...capped(mr, n, (x) => x).map(indent));
    if (shots) {
      const of = (when: ShotWhen) => shots.filter((x) => x.when === when).length;
      out.push(`screens: ${SHOT_WHENS.map((w) => `${String(of(w))} ${w}`).join(' · ')}`);
    }
    return out;
  };

  const last = next();
  let lines: string[] = [];
  for (const fit of BRIEF_FITS) {
    lines = render(fit);
    const text = `${[...lines, last].join('\n')}\n`;
    if (Buffer.byteLength(text) <= BRIEF_BYTES) return text;
  }
  // Still over (long names): the start of the smaller render, cut at a line end, then `next:`.
  const tail = `…cut to ${String(BRIEF_BYTES)} bytes; the rest is in ${join(root, s)}\n${last}\n`;
  const body = Buffer.from(`${lines.join('\n')}\n`);
  const end = body.lastIndexOf('\n', Math.max(0, BRIEF_BYTES - Buffer.byteLength(tail) - 1));
  return `${end < 0 ? '' : body.subarray(0, end + 1).toString()}${tail}`;
}

/**
 * What each option of an open question would change: the nodes it redraws, before and after (as
 * a decide run's `changed`). For the slide on screen only, so its cost is one question's.
 * `elsewhere`: as `treeAscii`'s, and as there a cited repo that can be read nowhere throws.
 */
function previewQuestion(
  root: string,
  s: string,
  pane: string,
  q: string,
): {
  q: string;
  options: {
    id: string;
    changed: ReturnType<typeof changedNodes>;
    problem?: string;
  }[];
  elsewhere: string[];
} {
  const session = loadSession(root, s);
  if (!PANE_PATH.exec(pane)?.[1] || kindOf(pane) !== PANE_KIND.TREE)
    throw new UsageError(`${pane} is not a tree pane`);
  const file = join(root, s, pane);
  if (!existsSync(file)) throw new UsageError(`no pane ${pane}`);
  const tree = readTree(file, pane);
  const question = tree.questions.find((x) => x.id === q);
  if (!question) throw new UsageError(`no ${q} in ${pane}`);
  const { repos, elsewhere } = codeAt(root, s, session);
  const v = validate(tree, repos);
  const before = v.ok ? nodeTexts(v.tree) : null;
  return {
    q,
    elsewhere,
    options: question.options.map((o) => {
      try {
        const after = nodeTexts(checked(decide(tree, q, o.id), repos).tree);
        return { id: o.id, changed: before ? changedNodes(before, after) : [] };
      } catch (err) {
        return { id: o.id, changed: [], problem: message(err) };
      }
    }),
  };
}

/** `tw repoint`: session `s` reads each repo of `moves` in another checkout (reponotes.ts); those. */
export function repoint(root: string, s: string, moves: ReadonlyMap<string, string>): Repo[] {
  return inSession(root, s, () => {
    const next = repointed(loadSession(root, s), moves);
    writeAtomic(sessionFile(root, s), json(next));
    return next.repos.filter((r) => moves.has(r.name));
  });
}

// ---- changes from git -----------------------------------------------------------------------

interface ChangedFile {
  repo: string;
  path: string;
  state: FileTrack['state'];
  add: number;
  del: number;
  hunks: number;
  /** The HEAD a `committed` file went into. */
  commit?: string;
  /**
   * The work tree has no such file now: deleted (or a new file removed again), so there is
   * nothing to open in an editor (the page's VS Code links leave it out).
   */
  deleted?: true;
}

/** `{deleted: true}` when the work tree has no file at `path` in `repo`, else nothing. */
const deletedAt = (repo: string, path: string): { deleted?: true } =>
  statSync(join(repo, path), { throwIfNoEntry: false }) ? {} : { deleted: true };

/**
 * The `git diff` of one file against `rev` (an untracked file against /dev/null) with `context`
 * lines around each hunk. `--no-index` exits 1 when the files differ: only the text counts.
 */
function diffArgs(rev: string, path: string, untracked: boolean, context = CONTEXT): string[] {
  const options = [...DIFF_OPTIONS, `-U${String(context)}`];
  return untracked
    ? ['diff', '--no-index', ...options, '--', '/dev/null', path]
    : ['diff', ...options, rev, '--', path];
}

/** One file's diff text (`diffArgs`), from git now; '' when none. */
function diffText(
  repo: string,
  rev: string,
  path: string,
  untracked: boolean,
  context = CONTEXT,
): string {
  return git(repo, diffArgs(rev, path, untracked, context)).out;
}

/** Where the path starts in a `git status --porcelain=v1` field: after `XY` and a space. */
const PORCELAIN_PATH_AT = 3;

/**
 * `git status`, async (the server's sweep): each dirty path (tracked changes and untracked files;
 * never ignored ones) → untracked? Git's words when it failed: no list, rather than every file clean.
 */
async function dirtyPaths(repo: string): Promise<Map<string, boolean> | string> {
  const status = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
  const p = await runGit(status, { cwd: repo, env: GIT_ENV });
  if (p.code !== 0) return p.err || `git status: exit ${String(p.code)}`;
  const fields = p.out.split('\0');
  const dirty = new Map<string, boolean>();
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i] ?? '';
    if (f.length < PORCELAIN_PATH_AT + 1) continue;
    const xy = f.slice(0, 2);
    dirty.set(f.slice(PORCELAIN_PATH_AT), xy === '??');
    // A staged rename or copy: the next field is its source path.
    if (xy.startsWith('R') || xy.startsWith('C')) {
      const from = fields[++i];
      if (from) dirty.set(from, false);
    }
  }
  return dirty;
}

/** The paths that differ from `rev` in the work tree: [path, untracked]. Throws what git says when it can't read it. */
function changedPaths(repo: string, rev: string): [string, boolean][] {
  const list = (args: string[]) => gitSays(repo, args).split('\0').filter(Boolean);
  return [
    ...list(['diff', '--name-only', '-z', '--no-renames', rev]).map((p): [string, boolean] => [
      p,
      false,
    ]),
    ...list(['ls-files', '--others', '--exclude-standard', '-z']).map((p): [string, boolean] => [
      p,
      true,
    ]),
  ];
}

/** What `tw changes` prints: for `mr`, each repo's base branch and the repos that have none. */
interface ChangesFromGit {
  base: 'HEAD' | 'mr';
  files: ChangedFile[];
  bases?: Record<string, string>;
  no_base?: RepoNote[];
  /** The repos git could not read. */
  failed?: RepoNote[];
}

/**
 * The `changes` chain's output for the agent (`tw changes`), straight from git, no server: every
 * file whose work-tree diff against the base is not empty, as `changed` (`deleted` when the work
 * tree no longer has it). `mr` diffs against the merge-base with each repo's own base
 * (`mrBase`, named in `bases`), so it holds the branch's commits and the uncommitted work; a repo
 * with none is in `no_base`, one git can't read in `failed`, and the others still show.
 */
export function changesFromGit(session: Session, base: 'HEAD' | 'mr'): ChangesFromGit {
  const bases: Record<string, string> = {};
  const noBase: RepoNote[] = [];
  const failed: RepoNote[] = [];
  const filesOf = (r: Repo): ChangedFile[] => {
    const against = baseOf(r, base);
    if ('problem' in against) {
      noBase.push(against.problem);
      return [];
    }
    const { rev, branch } = against;
    if (branch) bases[r.name] = branch;
    return changedPaths(r.path, rev).flatMap(([path, untracked]): ChangedFile[] => {
      const text = diffText(r.path, rev, path, untracked);
      if (!text) return [];
      const d = parseUnifiedDiff(text);
      return [
        {
          repo: r.name,
          path,
          state: 'changed',
          add: d.add,
          del: d.del,
          hunks: d.hunks.length,
          ...deletedAt(r.path, path),
        },
      ];
    });
  };
  const files = session.repos.flatMap((r) => {
    try {
      return filesOf(r);
    } catch (err) {
      failed.push(troubleOf(r, message(err)));
      return [];
    }
  });
  return {
    base,
    files,
    ...(Object.keys(bases).length && { bases }),
    ...(noBase.length && { no_base: noBase }),
    ...(failed.length && { failed }),
  };
}

// ---- phone mode: the TLS files, the pairing code and paired devices (tw pair) ---------------

/** Phone mode's files under <root>. */
const PHONE_FILE = {
  /** The one live pairing code, as its SHA-256 (`Pairing`); gone once used. */
  PAIRING: 'pairing.json',
  /** The paired devices (`Device[]`). */
  DEVICES: 'devices.json',

  /** The directory of the two files below; no session may take its name (`checkId`). */
  TLS_DIR: 'tls',
  /** The authority's certificate and key, PEM, in one 0600 file: never one without the other. */
  AUTHORITY: 'authority.pem',
  /** The host certificate and its key, PEM, in one 0600 file. */
  HOST: 'host.pem',
} as const;
/**
 * The cookie a paired device sends: its token, which the server keeps only as a hash. One name per
 * profile, since a cookie ignores the port: with one name, pairing a phone with one profile would
 * overwrite its cookie for the other. Work's keeps the name from before profiles, so a phone
 * paired then stays paired.
 */
const DEVICE_COOKIE: Record<Profile, string> = {
  [PROFILE.WORK]: 'tw_device',
  [PROFILE.PERSONAL]: 'tw_device_personal',
};
/** The one LAN route a device reaches before it is paired. */
const PAIR_PATH = '/pair';
/** What the setup listener serves, and all it serves. */
const SETUP_PATH = { PAGE: '/', CA: '/ca.crt' } as const;
/** How long a pairing code stays live, in minutes. */
const PAIRING_MINUTES = 5;
const PAIRING_MS = PAIRING_MINUTES * MS_PER_MINUTE;
/** How long a paired device's cookie lasts, in days. */
const DEVICE_COOKIE_DAYS = 365;
const DEVICE_COOKIE_MAX_AGE_S = DEVICE_COOKIE_DAYS * SECONDS_PER_DAY;
/** A device's `last_seen` is written at most this often. */
const LAST_SEEN_MS = 60_000;
/** The host certificate is made again this many days before its expiry. */
const RENEW_DAYS = 30;
const RENEW_MS = RENEW_DAYS * SECONDS_PER_DAY * MS_PER_SECOND;
/** The lock around every read-change-write of the files in PHONE_FILE; no session's (SESSION_ID). */
const PHONE_LOCK = '.phone';

const DEVICE_ID = /^d-[0-9a-f]{8}$/;
/** A device id's random part, in bytes (8 hex digits, DEVICE_ID). */
const DEVICE_ID_BYTES = 4;
/** A device's name, from the first of these its User-Agent matches. */
const DEVICE_NAMES: readonly (readonly [RegExp, string])[] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Macintosh/, 'Mac'],
  [/Windows/, 'Windows'],
  [/Linux|CrOS/, 'Linux'],
];
const UNKNOWN_DEVICE = 'device';
const PEM_BLOCK = {
  CERT: /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\n/,
  KEY: /-----BEGIN PRIVATE KEY-----[A-Za-z0-9+/=\s]+-----END PRIVATE KEY-----\n/,
} as const;

/** `<root>/devices.json`: one entry per paired device. Its token is only in the device's cookie. */
export interface Device {
  id: string;
  /** From its User-Agent when it paired: `iPhone`, `Android`, … (`DEVICE_NAMES`). */
  name: string;
  /** SHA-256 of its token, hex. */
  token_sha256: string;
  created: string;
  last_seen: string;
}

/**
 * One entry of `devices.json` as read: one without a device id or its token's hash, or of another
 * shape, is left out, as before the schema.
 */
const DEVICE_SCHEMA = Joi.object<Device>({
  id: Joi.string().pattern(DEVICE_ID).required(),
  name: TEXT,
  token_sha256: TEXT.required(),
  created: TEXT,
  last_seen: TEXT,
});

/** `<root>/pairing.json`: the live pairing code, as its hash. */
interface Pairing {
  code_sha256: string;
  created: string;
  expires: string;
}

/** `pairing.json` as read: what makes it a live code (nothing reads `created` back). */
type LivePairing = Omit<Pairing, 'created'>;
const LIVE_PAIRING_SCHEMA = Joi.object<LivePairing>({
  code_sha256: TEXT.required(),
  expires: TEXT.required(),
});

/**
 * The name a phone reaches this computer by, lowercased (as browsers send it; the certificate and
 * the LAN listener's Host and Origin checks use it): TREE_WEB_HOST when set (tests use
 * `localhost`), else `<LocalHostName>.local` on macOS (`scutil`, the name Bonjour answers), else
 * `os.hostname()` up to its first dot, `.local` (Avahi on Linux, mDNS on Windows 10 and later).
 */
function lanHost(env: Record<string, string | undefined> = process.env): string {
  const forced = env.TREE_WEB_HOST?.trim();
  if (forced) return forced.toLowerCase();
  let name = '';
  if (process.platform === 'darwin') {
    const { ran, out } = viaFile((stdout) =>
      Bun.spawnSync(['scutil', '--get', 'LocalHostName'], { stdout, stderr: 'ignore' }),
    );
    if (ran.exitCode === 0) name = out.trim();
  }
  name ||= hostname().split('.')[0] ?? '';
  return `${name}.local`.toLowerCase();
}

/** The first non-internal IPv4 address: the setup URL's host (the phone trusts no name yet). */
function lanIpv4(): string | null {
  for (const list of Object.values(networkInterfaces()))
    for (const i of list ?? []) if (!i.internal && i.family === 'IPv4') return i.address;
  return null;
}

/**
 * Runs `fn` holding the phone files' lock, so the server and the CLI never
 * write over each other's change: a revoke undone by a `last_seen` write, a new pairing code
 * removed as the old one is used.
 */
function withPhoneLock<T>(root: string, fn: () => T): T {
  return withLock(root, PHONE_LOCK, fn);
}

/** A phone file's JSON, unchecked, or undefined when it is missing or not JSON. */
function readPhoneJson(root: string, name: string): unknown {
  try {
    return JSON.parse(readFileSync(join(root, name), 'utf8'));
  } catch {
    return undefined;
  }
}

/** Two hex SHA-256 digests compared in constant time. */
function sameDigest(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === SHA256_BYTES && y.length === SHA256_BYTES && timingSafeEqual(x, y);
}

// The TLS files.

/** Bun.serve's `tls` for the LAN listener, and what the setup listener hands out. */
export interface LanTls {
  /** The host certificate and its key, PEM. */
  cert: string;
  key: string;
  /** The authority's certificate, PEM (a client's `tls.ca`) and DER (what a phone downloads). */
  ca: string;
  caDer: Uint8Array;
  /** SHA-256 of `caDer`, uppercase hex with colons, as the phone shows it. */
  fingerprint: string;
  /** When the host certificate is due to be made again (RENEW_MS before it expires). */
  renewAt: number;
}

interface Identity {
  cert: string;
  key: string;
  x509: X509Certificate;
}

const spki = (key: KeyObject) => key.export({ format: 'der', type: 'spki' });

/** A TLS file's certificate and key when they belong together and the certificate is valid now. */
function readIdentity(file: string, now: number): Identity | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const cert = PEM_BLOCK.CERT.exec(text)?.[0];
  const key = PEM_BLOCK.KEY.exec(text)?.[0];
  if (!cert || !key) return null;
  try {
    const x509 = new X509Certificate(cert);
    if (!spki(createPublicKey(createPrivateKey(key))).equals(spki(x509.publicKey))) return null;
    if (now < Date.parse(x509.validFrom) || now >= Date.parse(x509.validTo)) return null;
    return { cert, key, x509 };
  } catch {
    return null;
  }
}

/**
 * `<root>/tls/`: the authority, which can sign for `host` alone, and the host certificate for `host`, made again when missing, within 30 days of its expiry, made
 * for another name or signed by another authority (tls.ts makes both). Each file holds a
 * certificate and its key, mode 0600. A new one is made outside the lock (WebCrypto is async) and
 * written under it only if no other process wrote a good one meanwhile. A new authority is named
 * `tree-web <profile> on <host>`, so a phone that trusts both profiles' tells them apart. One of an
 * older version could sign for any site: it is replaced and its key goes with the file, so what a
 * phone still trusts can sign nothing more; so is one for another host name. The phones then
 * install the new one (`OLD_AUTHORITY`).
 */
export async function ensureTls(
  root: string,
  host: string,
  profile: Profile = PROFILE.WORK,
  now = Date.now(),
): Promise<LanTls> {
  const dir = join(root, PHONE_FILE.TLS_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keep = (file: string, fits: (id: Identity) => boolean) => {
    const id = readIdentity(file, now);
    return id && fits(id) ? id : null;
  };
  const put = (
    file: string,
    made: { cert: string; key: string },
    fits: (id: Identity) => boolean,
  ) =>
    withPhoneLock(root, () => {
      const other = keep(file, fits);
      if (other) return other;
      writeAtomic(file, `${made.cert}${made.key}`, OWNER_ONLY);
      const id = keep(file, fits);
      if (!id) throw new Error(`${file}: the certificate just made does not read back`);
      return id;
    });
  const authFile = join(dir, PHONE_FILE.AUTHORITY);
  const limited = (id: Identity) => isLimitedTo(id.x509.raw, host);
  const ca =
    keep(authFile, limited) ??
    put(authFile, await makeAuthority(`tree-web ${profile} on ${host}`, host), limited);
  const fits = (id: Identity) =>
    id.x509.subjectAltName === `DNS:${host}` &&
    Date.parse(id.x509.validTo) - now > RENEW_MS &&
    id.x509.verify(ca.x509.publicKey);
  const hostFile = join(dir, PHONE_FILE.HOST);
  const leaf = keep(hostFile, fits) ?? put(hostFile, await makeHostCert(ca, host), fits);
  return {
    cert: leaf.cert,
    key: leaf.key,
    ca: ca.cert,
    caDer: new Uint8Array(ca.x509.raw),
    fingerprint: ca.x509.fingerprint256,
    renewAt: Date.parse(leaf.x509.validTo) - RENEW_MS,
  };
}

/** Whether paired phones trust an authority `ensureTls` will replace. */
function oldAuthority(root: string): boolean {
  const id = readIdentity(join(root, PHONE_FILE.TLS_DIR, PHONE_FILE.AUTHORITY), Date.now());
  return id !== null && loadDevices(root).length > 0 && !isLimitedTo(id.x509.raw, lanHost());
}
const OLD_AUTHORITY =
  "The certificate your phones trust is made again now, for this computer's name alone (the old one could sign for any site). On each phone: remove the old tree-web certificate, then on the page press ^B ?, Pair a phone, and scan both codes. Then revoke the phone's old entry there.";

// The pairing code.

/** The live pairing code's record, or null (none, used, or past its expiry). */
function livePairing(root: string, now = Date.now()): LivePairing | null {
  const p = shaped(readPhoneJson(root, PHONE_FILE.PAIRING), LIVE_PAIRING_SCHEMA);
  return p && Date.parse(p.expires) > now ? p : null;
}

/**
 * Pair a phone closed with its code unused: drops the live code when it is `code` (any live one
 * without), so the listeners can follow at once. A code made since (`tw pair`, or the dialog in
 * another tab) stays live. Whether one was dropped.
 */
function dropPairing(root: string, code?: string, now = Date.now()): boolean {
  return withPhoneLock(root, () => {
    const live = livePairing(root, now);
    if (!live || (code !== undefined && !sameDigest(live.code_sha256, sha256(code)))) return false;
    rmSync(join(root, PHONE_FILE.PAIRING), { force: true });
    return true;
  });
}

export interface PairResult {
  host: string;
  lan_port: number;
  setup_port: number;
  /** The code (once, on stderr only) and the URL that carries it in its fragment. */
  code: string;
  pair_url: string;
  /** Where a phone downloads the authority: http on the LAN IPv4 (the host name without one). */
  setup_url: string;
  fingerprint: string;
  expires: string;
}

/**
 * A pairing's two URLs: the pairing link, with the code in its fragment (which no server ever
 * sees), and the setup page on the LAN IPv4 (the host name when there is none).
 */
function pairLinks(
  host: string,
  lanPort: number,
  setupPort: number,
  code: string,
): Pick<PairResult, 'pair_url' | 'setup_url'> {
  return {
    pair_url: `https://${host}:${String(lanPort)}${PAIR_PATH}#${code}`,
    setup_url: `http://${lanIpv4() ?? host}:${String(setupPort)}${SETUP_PATH.PAGE}`,
  };
}

/**
 * tw pair: the TLS files, then a new one-time pairing code that replaces any earlier one, live for
 * 5 minutes. Only its hash is written; the server's listeners follow the file.
 */
export async function pair(
  root: string,
  opts: {
    host: string;
    lanPort: number;
    setupPort: number;
    profile?: Profile;
    now?: number;
  },
): Promise<PairResult> {
  const now = opts.now ?? Date.now();
  const host = opts.host.toLowerCase();
  const tls = await ensureTls(root, host, opts.profile, now);
  const code = newSecret();
  const record: Pairing = {
    code_sha256: sha256(code),
    created: new Date(now).toISOString(),
    expires: new Date(now + PAIRING_MS).toISOString(),
  };
  withPhoneLock(root, () => {
    writeAtomic(join(root, PHONE_FILE.PAIRING), json(record), OWNER_ONLY);
  });
  return {
    host,
    lan_port: opts.lanPort,
    setup_port: opts.setupPort,
    code,
    ...pairLinks(host, opts.lanPort, opts.setupPort, code),
    fingerprint: tls.fingerprint,
    expires: record.expires,
  };
}

/**
 * Whether a server will act on this pairing: `up` (ours, on this root, with phone mode), `down`
 * (nothing, or something else, answers), `other-root` (a tree-web serving another root) or `old`
 * (this root's, of an older version).
 */
type PairServer = 'up' | 'down' | 'other-root' | 'old';

/** What `tw pair` says first about the server, or nothing when it is up. */
const PAIR_SERVER_SAYS: Record<PairServer, string | null> = {
  up: null,
  down: 'The server is not running: `tw up` starts it, with the LAN listeners.',
  'other-root':
    'The tree-web on this port serves another root, so nothing here will listen: set TREE_WEB_PORT, then `tw up`.',
  old: 'The running server is of an older version: `tw down`, then `tw up`.',
};

/** What `tw pair` says off macOS, where nothing makes sure that a phone finds `host` by its name. */
export const mdnsNote = (host: string, platform: string, named = process.env.TREE_WEB_HOST) =>
  platform === 'darwin' || named
    ? []
    : [
        `The phone must find this computer as ${host}: on Linux that needs mDNS (avahi-daemon), and in WSL also ports that Windows forwards. If it has another name, set TREE_WEB_HOST to it, then tw down, tw up.`,
      ];

/** What `tw pair` prints for the person with the phone (stderr): each URL, and its QR code. */
function pairingText(p: PairResult, server: PairServer): string {
  const until = new Date(p.expires).toLocaleTimeString();
  const says = PAIR_SERVER_SAYS[server];
  return [
    ...(says ? [says] : []),
    ...mdnsNote(p.host, process.platform),
    'Phone mode, on the same Wi-Fi:',
    `  1. Once per phone, install the authority: ${p.setup_url}`,
    `     It must show SHA-256 ${p.fingerprint}`,
    qrTerminal(p.setup_url),
    `  2. Then open (once, until ${until}): ${p.pair_url}`,
    qrTerminal(p.pair_url),
    '  3. On the phone, set up its passkey: it approves on that phone only.',
  ].join('\n');
}

// Paired devices.

/** The paired devices, read from the file every time: a revoke counts from the next request. */
export function loadDevices(root: string): Device[] {
  const list = readPhoneJson(root, PHONE_FILE.DEVICES);
  if (!Array.isArray(list)) return [];
  return list.flatMap((d: unknown) => {
    const device = shaped(d, DEVICE_SCHEMA);
    return device ? [device] : [];
  });
}

const writeDevices = (root: string, list: readonly Device[]) => {
  writeAtomic(join(root, PHONE_FILE.DEVICES), json(list), OWNER_ONLY);
};

/** `tw devices` and GET /api/phone: each paired device, without its token's hash. */
function listDevices(root: string): Omit<Device, 'token_sha256'>[] {
  return loadDevices(root).map(({ token_sha256: _hash, ...shown }) => shown);
}

/** A short name from a User-Agent (`DEVICE_NAMES`). */
function deviceName(userAgent: string): string {
  return DEVICE_NAMES.find(([re]) => re.test(userAgent))?.[1] ?? UNKNOWN_DEVICE;
}

/**
 * POST /pair: when `code` is the live pairing code, uses it up (it works once) and adds a device
 * named from `userAgent`. Returns the device and its new token (only the token's hash is kept),
 * or null for a wrong, used or expired code.
 */
export function redeemPairing(
  root: string,
  code: string,
  userAgent: string,
  now = Date.now(),
): { device: Device; token: string } | null {
  if (!SECRET.test(code)) return null;
  return withPhoneLock(root, () => {
    const live = livePairing(root, now);
    if (!live || !sameDigest(live.code_sha256, sha256(code))) return null;
    rmSync(join(root, PHONE_FILE.PAIRING), { force: true });
    const devices = loadDevices(root);
    let id: string;
    do id = `d-${randomBytes(DEVICE_ID_BYTES).toString('hex')}`;
    while (devices.some((d) => d.id === id));
    const token = newSecret();
    const at = new Date(now).toISOString();
    const device: Device = {
      id,
      name: deviceName(userAgent),
      token_sha256: sha256(token),
      created: at,
      last_seen: at,
    };
    writeDevices(root, [...devices, device]);
    return { device, token };
  });
}

/** The paired device whose token `token` is, or null; every hash is compared in constant time. */
function deviceByToken(root: string, token: string): Device | null {
  if (!SECRET.test(token)) return null;
  const digest = sha256(token);
  let found: Device | null = null;
  for (const d of loadDevices(root)) if (sameDigest(d.token_sha256, digest)) found = d;
  return found;
}

/** Sets `last_seen` when it is a minute old or more, on the file as it is now (a revoke wins). */
function touchDevice(root: string, device: Device, now = Date.now()): void {
  if (now - Date.parse(device.last_seen) < LAST_SEEN_MS) return;
  withPhoneLock(root, () => {
    const list = loadDevices(root);
    const d = list.find((x) => x.id === device.id);
    if (!d) return;
    d.last_seen = new Date(now).toISOString();
    writeDevices(root, list);
  });
}

/**
 * `tw revoke` (and Revoke on the page): forgets the device and its passkey; its next request gets
 * 401. Returns it, or null when unknown.
 */
export function revokeDevice(root: string, id: string): Device | null {
  return withPhoneLock(root, () => {
    const list = loadDevices(root);
    const left = list.filter((d) => d.id !== id);
    if (left.length === list.length) return null;
    writeDevices(root, left);
    const keys = loadPasskeys(root);
    const kept = keys.filter((k) => k.device !== id);
    if (kept.length !== keys.length) writePasskeys(root, kept);
    return list.find((d) => d.id === id) ?? null;
  });
}

/** The cookie that keeps a device paired: script can't read it, and it goes over https only. */
const deviceCookie = (profile: Profile, token: string) =>
  `${DEVICE_COOKIE[profile]}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${String(DEVICE_COOKIE_MAX_AGE_S)}`;

/** A cookie's value from a Cookie header, or null. */
function cookieValue(header: string | null, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

const HTML_HEAD =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,">';

/**
 * GET /pair on the LAN: reads the code from the URL's fragment (which no server ever sees), drops
 * it from the history, and POSTs it once.
 */
const PAIR_JS = `
const code = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const m = document.getElementById('m');
if (!code) m.textContent = 'No pairing code here: choose Pair a phone on the computer again, and open its new link.';
else
  fetch('${PAIR_PATH}', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  })
    .then(async (r) => {
      const b = await r.json();
      if (r.ok) location.replace(b.go);
      else m.textContent = b.error;
    })
    .catch((e) => (m.textContent = String(e)));
`;
const PAIR_HTML = `${HTML_HEAD}<title>tree web: pair</title>
<p id="m">Pairing…</p>
<script>${PAIR_JS}</script>
`;
/** GET / on the LAN from a phone that isn't paired, or no longer. */
const UNPAIRED_HTML = `${HTML_HEAD}<title>tree web: not paired</title>
<h1>This phone is not paired</h1>
<p>On the computer, open tree web, press ^B ? and choose Pair a phone. Then scan its two codes.</p>
`;

/** GET / on the setup listener: the download, the fingerprint to compare, and how to trust it. */
const setupHtml = (fingerprint: string) => `${HTML_HEAD}<title>tree web: trust this computer</title>
<h1>Trust this computer</h1>
<p><a href="${SETUP_PATH.CA}">Download the certificate</a>, once per phone.</p>
<p>Before you trust it, check that the phone shows this SHA-256, the one the
computer shows with the codes:<br><code>${fingerprint}</code></p>
<h2>iPhone, iPad</h2>
<ol>
<li>Open this page in Safari, tap the link and allow the download.</li>
<li>Settings › General › VPN &amp; Device Management: install the downloaded profile.</li>
<li>Settings › General › About › Certificate Trust Settings: turn on full trust for it.</li>
</ol>
<h2>Android</h2>
<ol>
<li>Tap the link to download the file.</li>
<li>Settings › Security › More security settings › Encryption &amp; credentials › Install a
certificate › CA certificate, and pick the file (the order names differ a little by maker).</li>
</ol>
<p>Then open the pairing link from the computer (it works once, for 5 minutes).</p>
`;

// ---- the server -----------------------------------------------------------------------------

/** One changed file in a watched repo. */
interface Tracked {
  /** The order files were first changed in: the page's row order. */
  seq: number;
  track: FileTrack;
  /** `mtime:size`, or `-` when the file is gone: a change means a write landed. */
  stat: string;
  lastWrite: number;
  diff: ParsedDiff;
  commit?: string;
  /** What the last `changes` event said, to send one only when something changed. */
  sig: string;
}

/** A dirty file whose diff is still to make: untracked or not, as `git status` said, and whether the watch's first sweep found it. */
interface Due {
  untracked: boolean;
  seed: boolean;
}

interface RepoWatch {
  path: string;
  head: string;
  files: Map<string, Tracked>;
  /** None when the system can't watch the folder: the poll alone finds its changes. */
  watcher: FSWatcher | undefined;
  debounce?: ReturnType<typeof setTimeout>;
  settle?: ReturnType<typeof setTimeout>;
  /** The diffs a sweep queued: made DIFF_BATCH at a time (`drain`). */
  due: Map<string, Due>;
  /** The sweep in flight (at most one per repo), and whether another was asked for meanwhile. */
  busy?: Promise<void>;
  again?: boolean;
  /** The drain in flight: a reader that needs every diff waits for it. */
  draining?: Promise<void>;
  /** The first sweep (with the index refresh): a reader waits for it, as nothing is listed before. */
  seeded: Promise<void>;
  /** What git said when the last sweep could not read the repo. */
  trouble?: string | undefined;
}

/** `mtime:size` of a file, or `-` when it is gone. */
const statKey = (st: { mtimeMs: number; size: number } | undefined): string =>
  st ? `${String(st.mtimeMs)}:${String(st.size)}` : '-';

/** Folders under <root> that are no session's and nothing the page shows: phone mode's certificates, the store's clone, the profile's templates. */
const NOT_SESSIONS: ReadonlySet<string> = new Set([
  PHONE_FILE.TLS_DIR,
  STORE_FILE.CLONE,
  WATCHING_DIR,
  TEMPLATES_DIR,
]);

/** What each session.json said of `closed`, by session, with the file's `mtime:size` when read. */
type ClosedCache = Map<string, { stat: string; closed: boolean }>;

/**
 * Every file and directory under <root> but dot files, at most three levels down, with `mtime:size`
 * (`d` for dirs). A closed session gives only its directory and its session.json: its windows,
 * `runs/` and `asks/` are not walked, as they never change and the page shows no closed session
 * (33 closed sessions were 3,260 of the 5,751 files stat'ed every 2 s). One that
 * reopens is walked again, from the scan that sees its session.json changed. `closed` keeps what
 * each session.json said, so one is read again only when its stat changed.
 */
export function scanRoot(root: string, closed: ClosedCache = new Map()): Map<string, string> {
  const seen = new Map<string, string>();
  /** Whether session dir `s` is closed; its session.json goes in `seen` either way. */
  const shut = (s: string): boolean => {
    const st = statSync(sessionFile(root, s), { throwIfNoEntry: false });
    if (!st) return false;
    const stat = statKey(st);
    seen.set(`${s}/session.json`, stat);
    const known = closed.get(s);
    if (known?.stat === stat) return known.closed;
    const now = isClosed(root, s);
    closed.set(s, { stat, closed: now });
    return now;
  };
  const walk = (rel: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      // writeAtomic's temp files: no SSE event, nothing on the page.
      if (e.name.startsWith('.')) continue;
      // Session images never change (named by their content) and the page asks for them by name.
      if (depth === 1 && e.name === 'assets') continue;
      if (depth === 0 && NOT_SESSIONS.has(e.name)) continue;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth >= 2) continue;
        seen.set(path, 'd');
        if (depth > 0 || !shut(e.name)) walk(path, depth + 1);
      } else if (depth > 0 && !seen.has(path)) {
        // Root files are the server's and phone mode's (server.pid, devices.json…), no session's.
        const st = statSync(join(root, path), { throwIfNoEntry: false });
        if (st) seen.set(path, statKey(st));
      }
    }
  };
  walk('', 0);
  for (const s of closed.keys()) if (!seen.has(s)) closed.delete(s);
  return seen;
}

/** A log's `gen` has its birth time in microseconds. */
const US_PER_MS = 1000;
const genOf = (st: Stats) => `${String(st.ino)}.${String(Math.round(st.birthtimeMs * US_PER_MS))}`;
/** The byte of `\n`. */
const LF = 0x0a;

/**
 * A log pane from byte `from`, whole lines only; `next` is the `from` of the next read. `gen` names
 * the file (`tw run` writes a new one per run, see `startStep`). The read starts over at 0 with
 * `reset: true` when the caller's `gen` (from an earlier read) is not the file's, or `from` is past
 * the end: the step ran again, and its new log may already be longer than the old offset.
 * ponytail: on a file system without birth times that reuses a freed inode at once, a re-run can
 * keep the same `gen`; macOS (APFS) does neither.
 */
function readLog(file: string, from: number, gen: string | null) {
  const fd = openSync(file, 'r');
  try {
    const st = fstatSync(fd);
    const now = genOf(st);
    const reset = from > st.size || (gen !== null && gen !== now);
    const start = reset ? 0 : from;
    const buf = Buffer.alloc(st.size - start);
    readSync(fd, buf, 0, buf.length, start);
    const end = buf.lastIndexOf(LF) + 1;
    return {
      text: buf.subarray(0, end).toString('utf8'),
      from: start,
      next: start + end,
      gen: now,
      ...(reset ? { reset: true } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

// ---- the page's messages for the agent's Monitor (tw watch) -----------------------------------

/** The whole lines of a chat read, parsed; a line that does not parse is skipped. */
function parseLines(text: string): Record<string, unknown>[] {
  return text
    .split('\n')
    .slice(0, -1)
    .flatMap((l) => {
      try {
        const e: unknown = JSON.parse(l);
        return isObject(e) ? [e] : [];
      } catch {
        return [];
      }
    });
}

/** The command that follows the merge of chat line `e` (requests.ts `afterMerge`). */
function mergedNext(root: string, s: string, e: Record<string, unknown>): string {
  const repo = String(e.repo);
  const deploys = readConfig(root).deploy?.[repo] !== undefined;
  return afterMerge(s, loadSession(root, s), repo, Number(e.n), deploys);
}

/** The `tw do` that chat line `e` lets run: an approval of typed actions was given on the page. */
function approvedNext(root: string, s: string, e: Record<string, unknown>): string | undefined {
  if (e.kind !== CHAT_KIND.ANSWER || e.answer !== ANSWER.APPROVE || typeof e.ask !== 'string')
    return;
  if (!RUN_ID.test(e.ask) || !existsSync(askFile(root, s, e.ask))) return;
  const actions = loadAsk(askFile(root, s, e.ask)).do;
  return actions && doCommand(s, e.ask, actions);
}

/** What the agent needs beside page line `e`: a ❓'s text and picked label, and the next command. */
export function eventHint(
  root: string,
  s: string,
  e: Record<string, unknown>,
): { question?: string; label?: string; next?: string } {
  if (e.kind === CHAT_KIND.AGAIN) return { next: againCommand(root, s, e) };
  if (e.kind === CHAT_KIND.MERGED) return { next: mergedNext(root, s, e) };
  if (e.kind === CHAT_KIND.REQUEST) {
    const then = afterNews(s, loadSession(root, s), String(e.repo), Number(e.n), e.state);
    return then === undefined ? {} : { next: then };
  }
  const approved = approvedNext(root, s, e);
  if (approved) return { next: approved };
  const next = whatNext(s, e);
  if (next !== undefined) return { next };
  if (e.kind !== CHAT_KIND.DECISION || typeof e.pane !== 'string') return {};
  try {
    const tree = readTree(join(root, s, e.pane), e.pane);
    const q = tree.questions.find((x) => x.id === e.q);
    if (!q) return {};
    const label = q.options.find((o) => o.id === e.option)?.label;
    const said = { question: q.text, ...(label === undefined ? {} : { label }) };
    if (label === undefined && typeof e.other === 'string') {
      const words = `tw decide ${s}:${paneRef(e.pane)} ${q.id} --new "<label>"`;
      const patch = isQuestionsPane(e.pane) ? '' : ' [--set <node>.change="…"]';
      return { ...said, next: `${words}${patch} --re ${String(e.id)}` };
    }
    // The option was applied by the server; a decide that failed is still to explain.
    if (RUN_ID.test(String(e.run)) && !loadRun(runFile(root, s, String(e.run))).ok)
      return { ...said, next: `tw summarize ${s} ${String(e.run)} --re ${String(e.id)}` };
    if (!isQuestionsPane(e.pane)) return said;
    return { ...said, next: `tw send ${s} "<your reply>" --re ${String(e.id)}` };
  } catch {
    return {}; // the pane went, or is being written: the line says enough by itself
  }
}

/** What a message the agent will work on adds: how to say so on the page, while nothing is `doing`. */
export const workHint = (
  root: string,
  s: string,
  e: Record<string, unknown>,
): { progress?: string } =>
  e.kind === CHAT_KIND.TEXT ||
  e.kind === CHAT_KIND.RUN ||
  e.kind === CHAT_KIND.MERGED ||
  (e.kind === CHAT_KIND.REQUEST && e.state === REQUEST_NEWS.RED) ||
  typeof e.other === 'string'
    ? progressHint(root, s)
    : {};

/** The page messages Claude has acked (any state) or replied to in `lines`. */
const handledIn = (lines: readonly Record<string, unknown>[]) =>
  new Set(
    lines.flatMap((e) => {
      const reply = e.kind === CHAT_KIND.TEXT || e.kind === CHAT_KIND.SUMMARY;
      const by = e.from === FROM.CLAUDE && (e.kind === CHAT_KIND.ACK || reply);
      return by && typeof e.re === 'string' ? [e.re] : [];
    }),
  );
const messageId = (e: Record<string, unknown>) =>
  typeof e.id === 'string' && MSG_ID.test(e.id) ? e.id : undefined;

/** Whether `tw watch` prints line `e`. */
function isForWatch(root: string, s: string, e: Record<string, unknown>): boolean {
  // A new passkey or phone is the server's line, for the agent to tell the user.
  if (e.from === FROM.CHAIN)
    return (
      e.kind === CHAT_KIND.PASSKEY ||
      e.kind === CHAT_KIND.PAIRED ||
      e.kind === CHAT_KIND.MERGED ||
      e.kind === CHAT_KIND.REQUEST
    );
  if (e.from !== FROM.USER) return false;
  // An approval's answer is reported by the `tw ask` that waits for it, but one of typed actions
  // comes here too, with the command it lets run (which checks it again).
  if (e.kind === CHAT_KIND.ANSWER) return approvedNext(root, s, e) !== undefined;
  // Handed on once it is checked, or never.
  return e.kind !== CHAT_KIND.WAITING && e.kind !== CHAT_KIND.DROPPED;
}

/** Page line `e` for the agent, with what it needs beside it. */
function pageEvent(root: string, s: string, e: Record<string, unknown>): PageEvent {
  const own = eventHint(root, s, e);
  const lesson = lessonHint(root, s, e);
  // What a close asks for stays, before the lessons it may bring.
  if (e.kind === CHAT_KIND.CLOSE && own.next !== undefined && lesson.next !== undefined)
    lesson.next = `${own.next}; then ${lesson.next}`;
  return { s, line: e, hint: { ...own, ...lesson, ...workHint(root, s, e) } };
}

/**
 * The page lines of session `s` from `place` on, and the next place. From the start (null, or the file
 * was replaced: `readLog`) only the messages with an id that no ack or reply of Claude names yet.
 */
function pageEvents(root: string, s: string, place: Place | null) {
  const file = join(root, s, CHAT_FILE);
  const from = place ?? { at: 0, gen: null };
  let read: ReturnType<typeof readLog>;
  try {
    read = readLog(file, from.at, from.gen);
  } catch {
    return { events: [], place: from }; // not written yet
  }
  const lines = parseLines(read.text);
  const handled = place === null || read.reset ? handledIn(lines) : undefined;
  const isOpen = (id?: string) => !handled || (id !== undefined && !handled.has(id));
  const events = lines
    .filter((e) => isForWatch(root, s, e) && isOpen(messageId(e)))
    .map((e) => pageEvent(root, s, e));
  return { events, place: { at: read.next, gen: read.gen } };
}

/** Acks `delivered` the messages `ids` that a watch printed, unless one of Claude's lines names them. */
function deliver(root: string, s: string, ids: readonly string[]): void {
  if (!existsSync(join(root, s))) return;
  const lines = chatLines(root, s);
  const handled = handledIn(lines);
  for (const e of lines) {
    const id = messageId(e);
    if (id === undefined || !ids.includes(id) || handled.has(id) || !isForWatch(root, s, e))
      continue;
    chat(root, s, { from: FROM.CLAUDE, kind: CHAT_KIND.ACK, re: id, state: ACK.DELIVERED });
    handled.add(id);
  }
}

/**
 * What `tw watch` asks for (follow.ts): the new page lines of the sessions it follows, as soon as there
 * are any, else after `wait` seconds. First it acks what the watch printed since. Nothing is kept from
 * one request to the next, so an answer that was lost is given again. While the request is open its
 * sessions count as watched (`beat`); that ends with the request (`left`: the watch or the server
 * went). A session the page closed is `ended` in the answer that has its `close` line. An unknown or
 * closed session fails, but only at the start (a null place), and a start is answered at once: its
 * place must be known before a line comes that has no id.
 */
async function followChats(
  root: string,
  { follow, delivered, wait }: Follow,
  left: AbortSignal,
): Promise<Followed> {
  for (const [s, place] of Object.entries(follow)) {
    checkId(s);
    if (place !== null) continue;
    sessionDir(root, s);
    if (isClosed(root, s))
      throw new UsageError(
        `session ${s} is closed on the page: tw brief ${s} says how to reopen it`,
      );
  }
  for (const [s, ids] of Object.entries(delivered)) deliver(root, s, ids);
  const starts = Object.values(follow).includes(null);
  const until = Date.now() + wait * MS_PER_SECOND;
  let places = follow;
  let beaten = 0;
  for (;;) {
    if (Date.now() - beaten >= HEARTBEAT_MS) {
      beaten = Date.now();
      for (const s of Object.keys(follow)) beat(root, s);
    }
    const said: Followed = { events: [], follow: {}, ended: [], gone: [] };
    for (const [s, place] of Object.entries(places)) {
      const dir = join(root, s);
      if (!existsSync(dir)) {
        said.gone.push({ s, dir });
        continue;
      }
      // Looked at before the read: the page writes its `close` line first, so this read has it.
      const closed = isClosed(root, s);
      const read = pageEvents(root, s, place);
      said.events.push(...read.events);
      said.follow[s] = read.place;
      if (!closed) continue;
      said.ended.push(s);
      forgetBeat(root, s);
    }
    const news = said.events.length + said.ended.length + said.gone.length > 0;
    if (news || starts || Date.now() >= until) return said;
    places = said.follow;
    await Bun.sleep(WATCH_POLL_MS);
    if (left.aborted) return said;
  }
}

const respond = (status: number, body: unknown) =>
  Response.json(body, { status, headers: HEADERS });
const fail = (status: number, error: string) => respond(status, { error });

/** A query number ≥ 0, 0 when absent, null when malformed. */
function count(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  if (v === null) return 0;
  return /^\d+$/.test(v) ? Number(v) : null;
}

/**
 * Who sent a request: the local page (its token), a paired device (its cookie, on the LAN listener)
 * or the agent part (signed with the agent's key, on the local listener).
 */
const CALLER = { PAGE: 'page', DEVICE: 'device', AGENT: 'agent' } as const;
type CallerKind = (typeof CALLER)[keyof typeof CALLER];
/** Each caller in a 403: its name, and what it may do or read instead. */
const CALLER_TEXT: Readonly<Record<CallerKind, { name: string; does: string; reads: string }>> = {
  [CALLER.PAGE]: { name: 'the page', does: '', reads: '' },
  [CALLER.DEVICE]: {
    name: 'a paired device',
    does: ': it answers the bell (approve, decline, or an option) and nothing else',
    reads: ': it answers the bell and reads only what the bell shows',
  },
  [CALLER.AGENT]: {
    name: 'the agent part',
    does: ': that is the user’s to do',
    reads: ': it reads only what its commands need',
  },
};

/** What a POST does, as `MAY` names it (a GET's read: `GET_READ`, `MAY_READ`). */
export const POST_ACTION = {
  /** `event` kind text: a message into the chat. */
  TEXT: 'text',
  /** `event` kind run: a step to run. */
  RUN: 'run',
  /** `event` kind again: an expired approval asked once more. */
  AGAIN: 'again',
  /** `event` kind decision with an `option`: the decide chain on a ❓. */
  OPTION: 'option',
  /** `event` kind decision with `other`: an answer in words. */
  OTHER: 'other',
  /** `passkey/challenge|register`: set up the caller's own passkey. */
  PASSKEY: 'passkey',
  /** `asks/:id/challenge|answer`: approve (with the caller's own passkey) or decline. */
  ANSWER: 'answer',
  KILL: 'kill',
  CLOSE: 'close',
  /** `guard[/challenge]`: the guard's judge off (with the local page's passkey) or on. */
  GUARD: 'guard',
  /** `phone/pair[/challenge]`: a new pairing code (the host page's Pair a phone), with its passkey. */
  PAIR: 'pair',
  /** `phone/pair/cancel`: the page's code dropped unused, as Pair a phone closes. */
  PAIR_CANCEL: 'pair-cancel',
  /** `phone/devices/:id/revoke`: a paired device cut off, as `tw revoke`. */
  REVOKE: 'revoke',
  /** `store[/challenge]`: the store's URL set or changed, with the local page's passkey. */
  STORE: 'store',
} as const;
/**
 * What the agent part's `act` does, as `MAY` names it: the `do` of its body. A session's own are
 * `/api/s/:s/act`, the profile's `/api/act` (`SESSION_ACTS`, `PROFILE_ACTS`).
 */
export const AGENT_ACT = {
  WINDOW: 'window',
  PANE: 'pane',
  SEND: 'send',
  SUMMARIZE: 'summarize',
  ACK: 'ack',
  PROGRESS: 'progress',
  QUESTION: 'question',
  DECIDE: 'decide',
  REPOINT: 'repoint',
  STEP: 'step',
  /** Only on: off is the page's, with the passkey (`POST_ACTION.GUARD`). */
  JUDGE_ON: 'judge-on',
  CHECK: 'check',
  CONFIG: 'config',
  LESSON_ADD: 'lesson-add',
  LESSON_PROPOSE: 'lesson-propose',
  LESSON_SET: 'lesson-set',
  RENDER: 'render',
  /** `tw mr --opened`: a request of the session's own project, as its host has it. */
  REQUEST: 'request',
  /** `tw mr --draft` and `--final` without `--ask`: the text the agent part put together. */
  MR: 'mr',
  /** `tw mr --final --ask`: the final of an approved text, from its pinned copy. */
  MR_FINAL: 'mr-final',
  /** A command of `tw` that failed, by its verb and exit code: what `tw lessons` counts. */
  FAILED: 'failed',
  SAVE: 'save',
  FORGET: 'forget',
  /** Of a session no longer here, or by a query: the profile's. */
  RESUME: 'resume',
  GUARD_SELFTEST: 'guard-selftest',
  GUARD_INSTALL: 'guard-install',
} as const;
type AgentAct = (typeof AGENT_ACT)[keyof typeof AGENT_ACT];
/** What the agent part does with runs, as `MAY` names it: `/api/s/:s/runs`, `/api/s/:s/runs/:id/report`. */
export const AGENT_RUN = {
  /** `chain: run`: a step, or a rung of a ladder. The app checks it and gives its command. */
  STEP: 'start-step',
  /** `chain: ladder`. */
  LADDER: 'start-ladder',
  /** `chain: deploy`. The addresses of dev come from the app. */
  DEPLOY: 'start-deploy',
  /** `chain: red`. What is run comes from git, read by the app. */
  RED: 'start-red',
  /** `chain: collect`. The app pins the repos; the issues come with its report. */
  COLLECT: 'start-collect',
  /** `assets`: an image a collect wants. */
  ASSET: 'add-asset',
  /** `assets`: a screenshot, with what it shows. */
  SHOT: 'shot',
  REPORT: 'report',
} as const;
type AgentRun = (typeof AGENT_RUN)[keyof typeof AGENT_RUN];
/** What the agent part does with approvals, as `MAY` names it. To answer one is not among it. */
export const AGENT_ASK = {
  /** `/api/s/:s/asks`. */
  OPEN: 'open-ask',
  /** `/api/s/:s/asks/:id/cancel`. */
  CANCEL: 'cancel-ask',
  /** `/api/s/:s/asks/:id/carry`: the approved actions one by one, as `tw do` carries them out. */
  CARRY: 'carry-ask',
} as const;
type AgentAsk = (typeof AGENT_ASK)[keyof typeof AGENT_ASK];
/** `/api/follow`, as `MAY` names it: the page's messages for `tw watch`, which acks them. */
export const AGENT_FOLLOW = 'follow';
/** `/api/live`, as `MAY` names it: what the agent does, for the line under every window (live.ts). */
export const AGENT_LIVE = 'live';
type PostAction =
  | (typeof POST_ACTION)[keyof typeof POST_ACTION]
  | AgentAct
  | AgentRun
  | AgentAsk
  | typeof AGENT_FOLLOW
  | typeof AGENT_LIVE;
/** What an `event` may do: its body says which. */
const EVENT_ACTIONS: readonly PostAction[] = [
  POST_ACTION.TEXT,
  POST_ACTION.RUN,
  POST_ACTION.AGAIN,
  POST_ACTION.OPTION,
  POST_ACTION.OTHER,
];

/**
 * The one place that decides what a POST may do, by who sent it. The local page may
 * do everything of its own (`POST_ACTION`). A paired device answers the bell and nothing else: an
 * approval, signed with its own passkey (which it sets up itself, for its own origin), and a ❓'s option; never a message, a
 * run, an answer in words, a kill, a close, a pairing or a revoke, the guard's judge or the store's
 * URL. The agent part does what its list names, each `do` by itself, and no page or phone may, since
 * those lines are Claude's: a new action is refused to it until it is named there. Anyone else has
 * no access at all (`localFetch`, `lanFetch`).
 */
export const MAY: Readonly<Record<CallerKind, readonly PostAction[]>> = {
  [CALLER.PAGE]: Object.values(POST_ACTION),

  [CALLER.DEVICE]: [POST_ACTION.OPTION, POST_ACTION.PASSKEY, POST_ACTION.ANSWER],

  [CALLER.AGENT]: [
    AGENT_ACT.WINDOW,
    AGENT_ACT.PANE,
    AGENT_ACT.SEND,
    AGENT_ACT.SUMMARIZE,
    AGENT_ACT.ACK,
    AGENT_ACT.PROGRESS,
    AGENT_ACT.QUESTION,
    AGENT_ACT.DECIDE,
    AGENT_ACT.REPOINT,
    AGENT_ACT.STEP,
    AGENT_ACT.JUDGE_ON,
    AGENT_ACT.CHECK,
    AGENT_ACT.CONFIG,
    AGENT_ACT.LESSON_ADD,
    AGENT_ACT.LESSON_PROPOSE,
    AGENT_ACT.LESSON_SET,
    AGENT_ACT.RENDER,
    AGENT_ACT.REQUEST,
    AGENT_ACT.MR,
    AGENT_ACT.MR_FINAL,
    AGENT_ACT.FAILED,
    AGENT_ACT.SAVE,
    AGENT_ACT.FORGET,
    AGENT_ACT.RESUME,
    AGENT_ACT.GUARD_SELFTEST,
    AGENT_ACT.GUARD_INSTALL,
    AGENT_RUN.STEP,
    AGENT_RUN.LADDER,
    AGENT_RUN.DEPLOY,
    AGENT_RUN.RED,
    AGENT_RUN.COLLECT,
    AGENT_RUN.ASSET,
    AGENT_RUN.SHOT,
    AGENT_RUN.REPORT,
    AGENT_ASK.OPEN,
    AGENT_ASK.CANCEL,
    AGENT_ASK.CARRY,
    AGENT_FOLLOW,
    AGENT_LIVE,
  ],
};

/** Each POST action in words, for a 403. */
const POST_ACTION_TEXT: Readonly<Record<PostAction, string>> = {
  [POST_ACTION.TEXT]: 'send a message',
  [POST_ACTION.RUN]: 'ask for a run',
  [POST_ACTION.AGAIN]: 'ask for an approval again',
  [POST_ACTION.OPTION]: 'choose an option',
  [POST_ACTION.OTHER]: 'answer a ❓ in words',
  [POST_ACTION.PASSKEY]: 'set up a passkey',
  [POST_ACTION.ANSWER]: 'answer an approval',
  [POST_ACTION.KILL]: 'kill a pane or a window',
  [POST_ACTION.CLOSE]: 'close a session',
  [POST_ACTION.GUARD]: 'turn the guard’s judge off or on',
  [POST_ACTION.PAIR]: 'pair a phone',
  [POST_ACTION.PAIR_CANCEL]: 'cancel a pairing code',
  [POST_ACTION.REVOKE]: 'revoke a paired device',
  [POST_ACTION.STORE]: 'set the store',
  [AGENT_ACT.WINDOW]: 'make a window as Claude',
  [AGENT_ACT.PANE]: 'write a pane as Claude',
  [AGENT_ACT.SEND]: 'send a message as Claude',
  [AGENT_ACT.SUMMARIZE]: 'summarize a run',
  [AGENT_ACT.ACK]: 'acknowledge a message',
  [AGENT_ACT.PROGRESS]: 'change the progress list',
  [AGENT_ACT.QUESTION]: 'ask a question',
  [AGENT_ACT.DECIDE]: 'decide as Claude',
  [AGENT_ACT.REPOINT]: 'repoint a repo',
  [AGENT_ACT.STEP]: 'add a step',
  [AGENT_ACT.JUDGE_ON]: 'turn the guard’s judge on as Claude',
  [AGENT_ACT.CHECK]: 'check a text',
  [AGENT_ACT.CONFIG]: 'change the settings',
  [AGENT_ACT.LESSON_ADD]: 'add a lesson',
  [AGENT_ACT.LESSON_PROPOSE]: 'propose a lesson',
  [AGENT_ACT.LESSON_SET]: 'set a lesson',
  [AGENT_ACT.RENDER]: 'render a tree',
  [AGENT_ACT.REQUEST]: 'record a merge request',
  [AGENT_ACT.MR]: 'write a merge request’s text',
  [AGENT_ACT.MR_FINAL]: 'write an approved merge request’s text',
  [AGENT_ACT.FAILED]: 'count a failed command',
  [AGENT_ACT.SAVE]: 'save a session',
  [AGENT_ACT.FORGET]: 'forget a session',
  [AGENT_ACT.RESUME]: 'resume a session',
  [AGENT_ACT.GUARD_SELFTEST]: 'test the guard’s programs',
  [AGENT_ACT.GUARD_INSTALL]: 'install the guard’s judge',
  [AGENT_RUN.STEP]: 'start a step',
  [AGENT_RUN.LADDER]: 'start a ladder',
  [AGENT_RUN.DEPLOY]: 'wait for a deployment',
  [AGENT_RUN.RED]: 'check the new tests on the old code',
  [AGENT_RUN.COLLECT]: 'collect issues',
  [AGENT_RUN.ASSET]: 'add an issue’s image',
  [AGENT_RUN.SHOT]: 'add a screenshot',
  [AGENT_RUN.REPORT]: 'report on a run',
  [AGENT_ASK.OPEN]: 'ask for an approval as Claude',
  [AGENT_ASK.CANCEL]: 'take an approval back',
  [AGENT_ASK.CARRY]: 'carry out an approval',
  [AGENT_FOLLOW]: 'follow the page’s messages',
  [AGENT_LIVE]: 'report what Claude does',
};

/** Why `caller` may not do `action` (a 403's message), or null when `MAY` lets it. */
function refusal(caller: CallerKind, action: PostAction): string | null {
  if (MAY[caller].includes(action)) return null;
  const { name, does } = CALLER_TEXT[caller];
  return `${name} may not ${POST_ACTION_TEXT[action]}${does}`;
}

/** What a GET reads, as `MAY_READ` names it: one name per GET route (see `startServer`). */
export const GET_READ = {
  /** `/`: the page; on the LAN, a paired device's own view (phone.html). */
  VIEW: 'view',
  PAGE_JS: 'page.js',
  PHONE_JS: 'phone.js',
  /** `/health`: a device's carries `ok` alone. */
  HEALTH: 'health',
  /** `/events`: a device's carries `ping`, the `fs` events of `BELL_PATH` and each session's line only. */
  EVENTS: 'events',
  /** `/api/sessions`: a device's carries each session's id, pending count and line only. */
  SESSIONS: 'sessions',
  /** `/api/phone`: the paired devices, as `tw devices`. */
  DEVICES: 'devices',
  WINDOWS: 'windows',
  PANE: 'pane',
  /** `live`: what the agent's hooks reported, for the line under every window. */
  LIVE: 'live',
  PENDING: 'pending',
  PREVIEW: 'preview',
  CHAT: 'chat',
  RUNS: 'runs',
  CHANGES: 'changes',
  COMMITS: 'commits',
  ASSET: 'asset',
  /** `passkey`: whether the caller has its own. */
  PASSKEY: 'passkey',
  /** `asks/:id`: an approval request. */
  ASK: 'ask',
  /** `/api/store`: the store setting. */
  STORE: 'store',
  /**
   * What the close prompt shows: `/api/s/:s/store`, the store and where the session's code stands, and
   * `/api/s/:s/close`, the comment it can leave on the issues.
   */
  CODE: 'code',
} as const;
/**
 * What the agent part reads, guarded as `tw` prints it, never the page's raw form of it:
 * `/api/s/:s/read/<what>`, the profile's `/api/read/<what>`, and `/api/jobs/:id`, the answer of a
 * slow request (`inTime`).
 */
export const AGENT_READ = {
  BRIEF: 'read/brief',
  PROGRESS: 'read/progress',
  JUDGE: 'read/judge',
  /** The commands a resume brought that wait for the user, as `tw step confirm` prints them. */
  STEPS: 'read/steps',
  TREE: 'read/tree',
  CHANGES: 'read/changes',
  CONFIG: 'read/config',
  LESSONS: 'read/lessons',
  SESSIONS: 'read/sessions',
  /** The store's sessions, the store pulled first. */
  SAVES: 'read/saves',
  TEMPLATES: 'read/templates',
  /** `/api/s/:s/runs/:id?wait=`: one run, as `tw wait` prints it. */
  RUN: 'read/run',
  /** `/api/s/:s/asks/:id?wait=`: how an approval it asked for ended. */
  ASK: 'read/ask',
  /** One repo of a session: where its host is. */
  REPO: 'read/repo',
  /** Each repo of a session: its folder and its host, to plan typed actions with. */
  REPOS: 'read/repos',
  /** The typed actions of an expired approval that may be asked again. */
  AGAIN: 'read/again',
  /** What the app gives for a merge request's text. */
  MR: 'read/mr',
  JOB: 'job',
} as const;
type AgentRead = (typeof AGENT_READ)[keyof typeof AGENT_READ];
type GetRead = (typeof GET_READ)[keyof typeof GET_READ] | AgentRead;

/**
 * A condition on a read `MAY_READ` gives only while it holds, checked on every request
 * from the records on disk (`READ_WHEN_HOLDS`), never cached: what ends it refuses the read from
 * the next request on.
 */
const READ_WHEN = {
  /**
   * A session image an approval's pinned copy shows (an `<img>` of the copy as the server renders
   * it), while that approval is open (pending, not expired) and the copy still as asked.
   */
  SHOWN_BY_OPEN_ASK: 'shown-by-open-ask',
} as const;
type ReadWhen = (typeof READ_WHEN)[keyof typeof READ_WHEN];
/** A `MAY_READ` entry: a read always, or only `when` its condition holds. */
type ReadRule = GetRead | { read: GetRead; when: ReadWhen };
/** What a GET reads, for a condition: an image's session and name. */
interface ReadTarget {
  s: string;
  name: string;
}

/**
 * The one place that decides what a GET may read, by who sent it, as `MAY` does for a
 * POST. The local page reads everything. A paired
 * device reads only what its bell view (phone.ts) needs: the view and its script, `/health`,
 * `/events`, the sessions with the line of each (the user's choice: with its sentence), what waits in one, an approval request and its own passkey's state,
 * and a session image only while an open approval's pinned copy shows it (`READ_WHEN`: the view
 * shows those copies, ❓7). Never a pane, a preview, the chat, runs, changes, commits, any other
 * image, the page's script or the device list. The agent part reads what its list names: the
 * server's health, the open sessions, the store's state and its own forms (`AGENT_READ`).
 */
export const MAY_READ: Readonly<Record<CallerKind, readonly ReadRule[]>> = {
  [CALLER.PAGE]: Object.values(GET_READ),

  [CALLER.DEVICE]: [
    GET_READ.VIEW,
    GET_READ.PHONE_JS,
    GET_READ.HEALTH,
    GET_READ.EVENTS,
    GET_READ.SESSIONS,
    GET_READ.PENDING,
    GET_READ.ASK,
    GET_READ.PASSKEY,
    { read: GET_READ.ASSET, when: READ_WHEN.SHOWN_BY_OPEN_ASK },
  ],

  [CALLER.AGENT]: [
    GET_READ.HEALTH,
    GET_READ.SESSIONS,
    GET_READ.STORE,
    AGENT_READ.BRIEF,
    AGENT_READ.PROGRESS,
    AGENT_READ.JUDGE,
    AGENT_READ.STEPS,
    AGENT_READ.TREE,
    AGENT_READ.CHANGES,
    AGENT_READ.CONFIG,
    AGENT_READ.LESSONS,
    AGENT_READ.SESSIONS,
    AGENT_READ.SAVES,
    AGENT_READ.TEMPLATES,
    AGENT_READ.RUN,
    AGENT_READ.ASK,
    AGENT_READ.REPO,
    AGENT_READ.REPOS,
    AGENT_READ.AGAIN,
    AGENT_READ.MR,
    AGENT_READ.JOB,
  ],
};

/** Whether each `READ_WHEN` holds for a read of `at`, from `root`'s records as they are now. */
const READ_WHEN_HOLDS: Readonly<Record<ReadWhen, (root: string, at: ReadTarget) => boolean>> = {
  [READ_WHEN.SHOWN_BY_OPEN_ASK]: (root, at) => openAskImages(root, at.s).has(at.name),
};
/** Each `READ_WHEN` in words, for a 403. */
const READ_WHEN_TEXT: Readonly<Record<ReadWhen, string>> = {
  [READ_WHEN.SHOWN_BY_OPEN_ASK]: 'while an open approval’s pinned copy shows it',
};

/** Each GET read in words, for a 403. */
const GET_READ_TEXT: Readonly<Record<GetRead, string>> = {
  [GET_READ.VIEW]: 'the page',
  [GET_READ.PAGE_JS]: 'the page’s script',
  [GET_READ.PHONE_JS]: 'the phone’s script',
  [GET_READ.HEALTH]: 'the server’s health',
  [GET_READ.EVENTS]: 'the event stream',
  [GET_READ.SESSIONS]: 'the sessions',
  [GET_READ.DEVICES]: 'the paired devices',
  [GET_READ.WINDOWS]: 'the windows',
  [GET_READ.PANE]: 'a pane',
  [GET_READ.LIVE]: 'what Claude does now',
  [GET_READ.PENDING]: 'what waits',
  [GET_READ.PREVIEW]: 'a ❓’s previews',
  [GET_READ.CHAT]: 'the chat',
  [GET_READ.RUNS]: 'the runs',
  [GET_READ.CHANGES]: 'the changed files',
  [GET_READ.COMMITS]: 'the commits',
  [GET_READ.ASSET]: 'a session image',
  [GET_READ.PASSKEY]: 'its passkey',
  [GET_READ.ASK]: 'an approval request',
  [GET_READ.STORE]: 'the store',
  [GET_READ.CODE]: 'where the session’s code stands',
  [AGENT_READ.BRIEF]: 'the brief',
  [AGENT_READ.PROGRESS]: 'the progress list as text',
  [AGENT_READ.JUDGE]: 'whether the judge is on',
  [AGENT_READ.STEPS]: 'the steps to confirm',
  [AGENT_READ.TREE]: 'a tree as text',
  [AGENT_READ.CHANGES]: 'the guarded list of changes',
  [AGENT_READ.CONFIG]: 'the settings',
  [AGENT_READ.LESSONS]: 'the lessons',
  [AGENT_READ.SESSIONS]: 'the open sessions by their folders',
  [AGENT_READ.SAVES]: 'the saved sessions',
  [AGENT_READ.TEMPLATES]: 'the templates',
  [AGENT_READ.RUN]: 'a run’s record',
  [AGENT_READ.ASK]: 'how an approval ended',
  [AGENT_READ.REPO]: 'where a repo’s host is',
  [AGENT_READ.REPOS]: 'where the repos are',
  [AGENT_READ.AGAIN]: 'the actions of an expired approval',
  [AGENT_READ.MR]: 'what a merge request’s text is made of',
  [AGENT_READ.JOB]: 'a slow request’s answer',
};

/**
 * Why `caller` may not read `read` (a 403's message), or null when `MAY_READ` lets it: always, or
 * when a condition of its holds for `at` (what the GET reads) in `root`'s records now.
 */
function readRefusal(
  caller: CallerKind,
  read: GetRead,
  root: string,
  at?: ReadTarget,
): string | null {
  const rules = MAY_READ[caller].filter((r) => (typeof r === 'string' ? r : r.read) === read);
  const holds = (r: ReadRule) =>
    typeof r === 'string' || (at !== undefined && READ_WHEN_HOLDS[r.when](root, at));
  if (rules.some(holds)) return null;
  const what = GET_READ_TEXT[read];

  const only = rules.flatMap((r) => (typeof r === 'string' ? [] : [READ_WHEN_TEXT[r.when]]));
  const may = only.length ? `read ${what} only ${only.join(' or ')}` : `not read ${what}`;
  const { name, reads } = CALLER_TEXT[caller];
  return `${name} may ${may}${reads}`;
}

/**
 * The `fs` paths a paired device's event stream carries: what `pendingItems` reads, so
 * what can change the bell: a session's dir, its `session.json` (closed, the pinned shas) and
 * `chat.jsonl` (an answer in words and Claude's reply to it), its asks, a window's dir and a tree
 * pane. Not a run, a log, an md pane or anything else under the root; and no `changes` event.
 */
export const BELL_PATH =
  /^[a-z0-9-]+(?:\/(?:session\.json|chat\.jsonl|asks(?:\/\d{8}-\d{6}-[0-9a-f]{4}\.json)?|\d+-[\w-]+(?:\/\d+-[\w-]+\.tree\.json)?))?$/;

/** The action of an `event` POST, from its body; null for a kind it doesn't know (400). */
function eventAction(body: Record<string, unknown>): PostAction | null {
  if (body.kind === CHAT_KIND.TEXT) return POST_ACTION.TEXT;
  if (body.kind === CHAT_KIND.RUN) return POST_ACTION.RUN;
  if (body.kind === CHAT_KIND.AGAIN) return POST_ACTION.AGAIN;
  if (body.kind === CHAT_KIND.DECISION)
    return body.other === undefined ? POST_ACTION.OPTION : POST_ACTION.OTHER;
  return null;
}

// ---- what the agent part asks (`act` and `read`) ----------------------------------------------

/** Where a request of the agent part works; `s` is '' for the profile's own. */
interface AgentAt extends Partial<Talk> {
  root: string;
  s: string;
  profile: Profile;
  /** The page's. */
  port: number;
}
/** What a job and the `tw` that waits for it have to do with each other while it works. */
interface Talk {
  /** A line for its stderr, now. */
  say: (line: string) => void;
  /** Throws once nobody waits for the job any more: `tw` was stopped. */
  wanted: () => void;
  /**
   * Before what can't be undone: done as soon as a request waits for the job. Between two of them nobody
   * can tell a `tw` that was stopped from one about to ask again; it throws when none comes.
   */
  awaited: () => Promise<void>;
}
interface ActSpec {
  /** The most bytes its body may have. */
  max: number;
  run: (at: AgentAt, body: unknown) => unknown;
}
/** A body that holds a text, and one that holds names and short lines. */
const TEXT_BODY = MAX_JSON;
const SHORT_BODY_KIB = 64;
const SHORT_BODY = SHORT_BODY_KIB * KIB;

/** `raw` with exactly `fields`: another one, such as `from` or `source`, is a UsageError. */
function onlyFields<T>(fields: Joi.PartialSchemaMap<T>, raw: unknown): T {
  const read = Joi.object<T>(fields).required().validate(raw, { convert: false });
  if (read.error) throw new UsageError(read.error.message);
  return read.value;
}
const act = <T>(
  max: number,
  fields: Joi.PartialSchemaMap<T>,
  go: (at: AgentAt, body: T) => unknown,
): ActSpec => ({ max, run: (at, raw) => go(at, onlyFields(fields, raw)) });

const NEEDED = TEXT.required();
/** The random name `tw` gives slow work: sent again, or its answer lost, it is the same one (`actPost`). */
const JOB = Joi.string().pattern(SECRET).required();
/** `--at`: a save's time as `tw resume` lists it. */
const SAVE_AT = /^\d{8}-\d{6}$/;
/** A folder from the agent part, which knows what a relative one is relative to. */
const FOLDER = Joi.string().pattern(/^\//, 'an absolute path').required();
const openUnless = (root: string, s: string, re?: string) =>
  re === undefined ? openLines(root, s) : [];

/** Each `do` of `/api/s/:s/act`, by the function its verb always had. It answers what `tw` prints. */
const SESSION_ACTS: Partial<Record<AgentAct, ActSpec>> = {
  [AGENT_ACT.WINDOW]: act<{ name: string }>(SHORT_BODY, { name: NEEDED }, ({ root, s }, b) =>
    newWindow(root, s, b.name),
  ),
  [AGENT_ACT.PANE]: act<{ window: number; name: string; kind: PaneKind; text: string }>(
    TEXT_BODY,
    {
      window: Joi.number().integer().min(0).required(),
      name: NEEDED,
      kind: Joi.valid(...Object.values(PANE_KIND)).required(),
      text: NEEDED,
    },
    async ({ root, s }, b) => {
      const made = await splitWindow(root, s, b.window, b.name, b.kind, b.text);
      if (made.run) return { run: shownRun(made.run) };
      const own = b.kind === PANE_KIND.MD ? notLinked(root, s, b.text) : {};
      return { pane: made.pane, guard: made.guard, ...own };
    },
  ),
  [AGENT_ACT.SEND]: act<{ text: string; re?: string }>(
    TEXT_BODY,
    { text: NEEDED, re: TEXT },
    async ({ root, s }, { text, re }) => {
      const ts = await send(root, s, text, re);
      return { ts, ...notLinked(root, s, text), open: openUnless(root, s, re) };
    },
  ),
  [AGENT_ACT.SUMMARIZE]: act<{ run: string; text: string; re?: string }>(
    TEXT_BODY,
    { run: NEEDED, text: NEEDED, re: TEXT },
    async ({ root, s }, { run: id, text, re }) => {
      const run = await summarize(root, s, id, text, re);
      return { run: run.id, ts: run.summary?.ts, open: openUnless(root, s, re) };
    },
  ),
  [AGENT_ACT.ACK]: act<{ msg: string; state: string; note?: string }>(
    SHORT_BODY,
    { msg: NEEDED, state: NEEDED, note: TEXT },
    async ({ root, s }, b) => ({ ts: await ack(root, s, b.msg, b.state, b.note) }),
  ),
  [AGENT_ACT.PROGRESS]: act<{ items: string[]; state: string; note?: string }>(
    SHORT_BODY,
    { items: Joi.array().items(TEXT).required(), state: NEEDED, note: TEXT },
    async ({ root, s }, { items, state, note }) => {
      const before = routeOf(root, s)?.lines.join();
      const line = await setProgress(root, s, items, state, note);
      // A window of the route is behind: what the next one needs.
      const behind = state === PROGRESS.DONE || state === PROGRESS_DROP;
      const now = behind ? (routeOf(root, s)?.lines ?? []) : [];
      return { line, route: now.join() === before ? [] : now };
    },
  ),
  [AGENT_ACT.QUESTION]: act<Asked & { re?: string }>(
    SHORT_BODY,
    {
      text: Joi.string().required(),
      options: Joi.array()
        .items({ id: Joi.string().pattern(OPTION_ID).required(), label: Joi.string().required() })
        .min(2)
        .required(),
      recommend: Joi.string(),
      context: TEXT,
      priority: Joi.valid(...PRIORITIES),
      re: TEXT,
    },
    async ({ root, s }, { re, ...asked }) => {
      if (asked.recommend !== undefined && !asked.options.some((o) => o.id === asked.recommend))
        throw new UsageError('recommend is the id of one of the options');
      return { run: shownRun(await question(root, s, asked, { re })) };
    },
  ),
  [AGENT_ACT.DECIDE]: act<{
    pane: string;
    q: string;
    option?: string;
    new?: string;
    set?: string[];
    re?: string;
  }>(
    SHORT_BODY,
    { pane: NEEDED, q: NEEDED, option: TEXT, new: TEXT, set: Joi.array().items(TEXT), re: TEXT },
    async ({ root, s }, { pane: ref, q, option, new: label, set = [], re }) => {
      if (label === undefined ? set.length > 0 : option !== undefined)
        throw new UsageError(DECIDE_USAGE);
      const { pane } = resolvePaneRef(root, `${s}:${ref}`);
      const add = label === undefined ? undefined : set.map(patchOf);
      const run = await decidePane(root, s, pane.path, q, label ?? option ?? '', { re, add });
      return { run: shownRun(run) };
    },
  ),
  [AGENT_ACT.REPOINT]: act<{ moves: Record<string, string> }>(
    SHORT_BODY,
    { moves: Joi.object().pattern(TEXT, FOLDER).min(1).required() },
    ({ root, s }, { moves }) => ({
      repos: repoint(root, s, new Map(Object.entries(moves))).map((r) => ({
        name: r.name,
        path: r.path,
        branch: branchAt(r.path),
      })),
    }),
  ),
  [AGENT_ACT.STEP]: act<{ step: string }>(
    SHORT_BODY,
    { step: NEEDED },
    ({ root, s }, { step }) => ({ steps: addStep(root, s, step) }),
  ),
  [AGENT_ACT.JUDGE_ON]: act<object>(SHORT_BODY, {}, ({ root, s }) => guardOn(root, s)),
  [AGENT_ACT.CHECK]: act<{ direction: 'in' | 'out'; text: string }>(
    TEXT_BODY,
    { direction: Joi.valid('in', 'out').required(), text: NEEDED },
    async ({ root, s }, { direction, text }) => {
      sessionDir(root, s);
      const { run } = await guard(root, s, direction, 'cli', [text]);
      return { run: agentRun(loadRun(runFile(root, s, run))) };
    },
  ),
  [AGENT_ACT.REQUEST]: act<Parameters<typeof openedRequest>[2]>(
    SHORT_BODY,
    {
      repo: NEEDED,
      url: NEEDED,
      state: Joi.valid(...Object.values(REQUEST_STATE)).required(),
      merged: Joi.string().pattern(SHA),
    },
    ({ root, s }, b) => openedRequest(root, s, b),
  ),
  [AGENT_ACT.MR]: act<{ repo: string; text: string; uploads?: Record<string, string> }>(
    TEXT_BODY,
    { repo: NEEDED, text: NEEDED, uploads: STRING_MAP_SCHEMA },
    async ({ root, s }, { repo, text, uploads }) => ({
      mr: await writeMr(root, s, mrRepo(root, s, repo), text, {
        uploads,
        unwritten: unwrittenIn(text),
      }),
    }),
  ),
  [AGENT_ACT.MR_FINAL]: act<{ repo: string; ask: string; uploads: Record<string, string> }>(
    TEXT_BODY,
    { repo: NEEDED, ask: NEEDED, uploads: STRING_MAP_SCHEMA.required() },
    async ({ root, s, port }, { repo, ask, uploads }) => ({
      mr: await approvedMr(root, s, repo, {
        ask,
        uploads,
        origin: `http://localhost:${String(port)}`,
      }),
    }),
  ),
  [AGENT_ACT.SAVE]: act<{ job: string }>(SHORT_BODY, { job: JOB }, async ({ root, s, profile }) => {
    const run = await saveSession(root, s, profile);
    return { run: shownRun(run), says: saveSays(run.output) };
  }),
  [AGENT_ACT.FORGET]: act<{ job: string; redacted: boolean }>(
    SHORT_BODY,
    { job: JOB, redacted: Joi.boolean().required() },
    async ({ root, s, profile, wanted, awaited }, { redacted }) => ({
      gone: await forgetSession(root, s, profile, { redacted, wanted, awaited }),
    }),
  ),
};

/** Each `do` of `/api/act`. */
const PROFILE_ACTS: Partial<Record<AgentAct, ActSpec>> = {
  [AGENT_ACT.CONFIG]: act<{ key: string; value: string | null }>(
    SHORT_BODY,
    { key: NEEDED, value: NEEDED.allow(null) },
    ({ root, profile }, { key, value }) => configState(root, profile, { key, value }),
  ),
  [AGENT_ACT.LESSON_ADD]: act<{ session: string; msg: string; as?: string }>(
    SHORT_BODY,
    { session: NEEDED, msg: NEEDED, as: TEXT },
    ({ root }, b) => addLesson(root, b.session, b.msg, b.as),
  ),
  [AGENT_ACT.LESSON_PROPOSE]: act<{ session: string; lesson: string; title: string; text: string }>(
    TEXT_BODY,
    { session: NEEDED, lesson: NEEDED, title: NEEDED, text: NEEDED },
    ({ root }, { session, lesson, title, text }) =>
      proposeLesson(root, session, lesson, { title, text }),
  ),
  [AGENT_ACT.LESSON_SET]: act<{ lesson: string; state: string }>(
    SHORT_BODY,
    { lesson: NEEDED, state: NEEDED },
    ({ root }, { lesson, state }) => {
      if (!isSetState(state)) throw new UsageError(helpText('lessons'));
      return setLesson(root, lesson, state);
    },
  ),
  [AGENT_ACT.RENDER]: act<{
    name: string;
    tree: string;
    repos: RepoSpec[];
    answers: [string, string][];
  }>(
    TEXT_BODY,
    {
      name: NEEDED,
      tree: NEEDED,
      repos: Joi.array().items({ name: NEEDED, path: FOLDER, ref: NEEDED }).min(1).required(),
      answers: Joi.array().items(Joi.array().items(TEXT).length(2)).required(),
    },
    (_at, b) => renderTree(b.name, b.tree, b.repos, b.answers),
  ),
  [AGENT_ACT.FAILED]: act<{ verb: string; exit: number }>(
    SHORT_BODY,
    { verb: NEEDED, exit: Joi.number().integer().min(1).max(MAX_EXIT).required() },
    ({ root }, { verb, exit }) => {
      if (verb !== OTHER_VERB && !isVerb(verb)) throw new UsageError('verb is one of tw’s');
      logCommand(root, verb, exit);
      return {};
    },
  ),
  [AGENT_ACT.RESUME]: act<{
    job: string;
    query: string;
    at?: string;
    repos: Record<string, string>;
    force: boolean;
  }>(
    SHORT_BODY,
    {
      job: JOB,
      query: NEEDED,
      at: Joi.string().pattern(SAVE_AT),
      repos: Joi.object().pattern(NEEDED, FOLDER).required(),
      force: Joi.boolean().required(),
    },
    ({ root, profile, say, wanted, awaited }, { job: _job, query, ...asked }) =>
      resumeQuery(root, query, profile, { ...asked, say, wanted, awaited }),
  ),
  [AGENT_ACT.GUARD_SELFTEST]: act<{ job: string }>(
    SHORT_BODY,
    { job: JOB },
    async ({ root, say = () => undefined }) => ({ tested: await guardSelftest(root, say) }),
  ),
  [AGENT_ACT.GUARD_INSTALL]: act<{ job: string }>(SHORT_BODY, { job: JOB }, ({ say }) =>
    installJudge(say ?? (() => undefined), { force: true }),
  ),
};

const PID = Joi.number().integer().min(1).required();
/** `/api/s/:s/runs`, by its action: what it may say, and what starts. No field holds a command. */
const RUN_STARTS = {
  [AGENT_RUN.STEP]: act<{
    step?: string;
    parent?: string;
    rung?: number;
    re?: string;
    pid: number;
  }>(
    SHORT_BODY,
    {
      step: TEXT,
      parent: TEXT,
      rung: Joi.number().integer().min(0),
      re: TEXT,
      pid: PID,
    },
    ({ root, s }, { step, parent, rung, re, pid }) => {
      if (step !== undefined && parent === undefined && rung === undefined)
        return startStep(root, s, step, { pid, re });
      if (step === undefined && parent !== undefined && rung !== undefined && re === undefined)
        return startRung(root, s, parent, rung, pid);
      throw new UsageError('a run is a step, or a parent and its rung');
    },
  ),
  [AGENT_RUN.LADDER]: act<{ steps: string[]; re?: string; pid: number }>(
    SHORT_BODY,
    { steps: Joi.array().items(TEXT).required(), re: TEXT, pid: PID },
    ({ root, s }, { steps, re, pid }) => startLadder(root, s, steps, { pid, re }),
  ),
  [AGENT_RUN.DEPLOY]: act<{ apps: Wanted[]; minutes: number; re?: string; pid: number }>(
    SHORT_BODY,
    { apps: WANTED.required(), minutes: Joi.number().required(), re: TEXT, pid: PID },
    ({ root, s }, b) => startDeploy(root, s, b),
  ),
  [AGENT_RUN.RED]: act<{ repo: string; keeps?: string; into?: string; pid: number }>(
    SHORT_BODY,
    {
      ...{ repo: NEEDED, into: NEEDED.optional(), pid: PID },
      keeps: TEXT.pattern(/\S/).max(MAX_FAILED_CHARS),
    },
    ({ root, s }, b) => startRed(root, s, b),
  ),
  [AGENT_RUN.COLLECT]: act<CollectSpec & { pid: number }>(
    TEXT_BODY,
    {
      issue: Joi.array().items(TEXT).required(),
      repos: Joi.array().items({ name: NEEDED, path: FOLDER, ref: NEEDED }).required(),
      steps: Joi.array().items(TEXT).required(),
      template: TEXT,
      pid: PID,
    },
    ({ root, s }, { pid, ...spec }) => startCollect(root, s, spec, pid),
  ),
} satisfies Partial<Record<AgentRun, ActSpec>>;
/** What a request for an approval has in each of its forms. */
interface AskBody {
  /** Random: the same ask sent again, its answer lost, is one ask. */
  key: string;
  minutes?: number;
  re?: string;
  /** The ask this one replaces: the app that held it was restarted. */
  instead?: string;
}
const ASK_FIELDS: Joi.PartialSchemaMap<AskBody> = {
  key: Joi.string().pattern(SECRET).required(),
  minutes: Joi.number(),
  re: TEXT,
  instead: Joi.string().pattern(RUN_ID),
};
/** The agent's own words, and the panes it pins. */
interface AskText {
  action?: string;
  title: string;
  detail: string;
  pins?: string[];
}
const TEXT_FIELDS: Joi.PartialSchemaMap<AskText> = {
  action: TEXT,
  title: NEEDED,
  detail: NEEDED,
  pins: Joi.array().items(TEXT),
};
const CARRY_FIELDS: Joi.PartialSchemaMap<CarryBody> = {
  claim: Joi.string().pattern(SECRET).required(),
  pid: Joi.number().integer().min(1).required(),
  said: Joi.array().items(TEXT).required(),
  uploads: STRING_MAP_SCHEMA.required(),
  at: Joi.number().integer().min(0),
  did: Joi.object<Did>({
    state: Joi.valid('started', 'done').required(),
    had: Joi.number().integer().min(0),
    url: Joi.string().pattern(/^https?:/),
  }),
};
type AskForm = AskBody & {
  /** The session it is asked in, when the request's path names none. */
  s?: string;
  open: (o: AskRequest) => Promise<HeldAsk | null>;
};
/**
 * The forms of `POST /api/s/:s/asks`: the agent's own words; typed actions (`do`), which the app says
 * under them; an expired approval `again`, whose text is the record's; the changed older tests of a repo
 * (`red`), whose text is git's; the `steps` a resume brought, whose
 * text is the app's. `POST /api/asks` (`s` is '') has one, a `lesson` to file. A field of another form is a 400.
 */
function askForm(root: string, s: string, raw: Record<string, unknown>, origin: string): AskForm {
  const read = <T>(fields: Joi.PartialSchemaMap<T>) =>
    onlyFields<AskBody & T>({ ...ASK_FIELDS, ...fields } as Joi.PartialSchemaMap<AskBody & T>, raw);
  if (!s) {
    const o = read<{ lesson: string; re?: string }>({ lesson: NEEDED, re: Joi.forbidden() });
    return { ...o, ...askLesson(root, o.lesson) };
  }
  if ('again' in raw) {
    const o = read<{ again: string; do?: Action[] }>({ again: NEEDED, do: ACTIONS_SCHEMA });
    const old = askOf(root, s, o.again);
    notSteps(old.action);
    const { red } = old;
    if (red) {
      const state = askState(old);
      if (state !== ASK_STATE.EXPIRED)
        throw new Error(`not asked again: approval ${old.id} is ${state}, not expired`);
      return {
        ...o,
        open: (more) => askOlder(root, s, red.repo, { ...more, origin, into: red.into }),
      };
    }
    return {
      ...o,
      open: async (more) =>
        openAsk(root, s, { ...(await askAgain(root, s, o, origin)), exact: true, ...more }),
    };
  }
  if ('red' in raw) {
    const o = read<{ red: string; into?: string }>({ red: NEEDED, into: NEEDED.optional() });
    const { into } = o;
    return { ...o, open: (more) => askOlder(root, s, o.red, { ...more, origin, into }) };
  }
  if ('do' in raw) {
    const o = read<AskText & { do: Action[] }>({ ...TEXT_FIELDS, do: ACTIONS_SCHEMA });
    notSteps(o.action);
    const open = async (more: AskRequest) =>
      openAsk(root, s, { ...(await askDo(root, s, o, origin)), exact: true, ...more });
    return { ...o, open };
  }
  if (raw.action === ASK_ACTION.STEPS && !('title' in raw)) {
    const o = read<{ action: string; re?: string }>({ action: NEEDED, re: Joi.forbidden() });
    return { ...o, open: (more) => askSteps(root, s, more) };
  }
  const o = read<AskText>({ ...TEXT_FIELDS, action: NEEDED });
  notSteps(o.action);
  const { action = '', title, detail, pins } = o;
  const open = async (more: AskRequest) => {
    const said = [detail, ...(await proofs(root, s, { action, pins }, origin))].filter(Boolean);
    return openAsk(root, s, { action, title, detail: said.join('\n\n'), pins, ...more });
  };
  return { ...o, open };
}
function notSteps(action?: string): void {
  if (action === ASK_ACTION.STEPS)
    throw new UsageError('steps from the store are asked with tw step confirm <s> --bell');
}
/** `/api/s/:s/assets`: its body is the image, so what it is for stands in its query. */
const ASSETS_PATH = /^\/api\/s\/[^/]+\/assets$/;
const ASSET_FIELDS = {
  run: NEEDED,
  want: Joi.string()
    .pattern(/^\d{1,2}$/)
    .required(),
};
const SHOT_FIELDS = { screen: NEEDED, role: NEEDED, when: NEEDED, note: TEXT };
const REPORT_FIELDS: Joi.PartialSchemaMap<Report> = {
  seq: Joi.number().integer().min(1).required(),
  log: TEXT,
  dropped: Joi.number().integer().min(1),
  end: Joi.object(),
};
const PLACE = Joi.object({
  at: Joi.number().integer().min(0).required(),
  gen: Joi.string().allow(null).required(),
});
const FOLLOW_FIELDS: Joi.PartialSchemaMap<Follow> = {
  follow: Joi.object().pattern(SESSION_ID, PLACE.allow(null)).required(),
  delivered: Joi.object()
    .pattern(SESSION_ID, Joi.array().items(Joi.string().pattern(MSG_ID)))
    .required(),
  wait: Joi.number().integer().min(0).max(WAIT_S).required(),
};
const LIVE_ID = Joi.string().pattern(/^[\w.:-]{1,128}$/);
/** The longest sentence a report may send, and the longest one kept. */
const MAX_LIVE_SENT = 2000;
const MAX_LIVE_TEXT = 200;
const MAX_LIVE_TASKS = 100;
/** The characters of an answer that the page's chat shows. */
const MAX_LIVE_ANSWER = 4000;
/** One line, redacted whole and only then cut, so no secret is left in part. */
const LIVE_TEXT = Joi.string()
  .pattern(/\S/)
  .max(MAX_LIVE_SENT)
  .custom((text: string) => {
    const line = redactFast(text.replace(/[\s\p{C}]+/gu, ' ').trim());
    return [...line].slice(0, MAX_LIVE_TEXT).join('');
  });
const IN_TURN = { turn: LIVE_ID.required() };
const OF_HELPER = { ...IN_TURN, helper: LIVE_ID };
/** What each report says besides its conversation and time. */
const LIVE_FIELDS: Record<LiveReport['event'] | 'session', Joi.SchemaMap> = {
  session: { session: Joi.string().pattern(SESSION_ID).required() },
  prompt: { ...IN_TURN, task: LIVE_ID },
  start: {
    ...OF_HELPER,
    call: LIVE_ID.required(),
    text: LIVE_TEXT.required(),
    asks: Joi.valid(true),
  },
  end: { ...OF_HELPER, call: LIVE_ID.required(), task: LIVE_ID },
  batch: OF_HELPER,
  permission: OF_HELPER,
  'helper-end': { helper: LIVE_ID.required() },
  stop: {
    ...IN_TURN,
    tasks: Joi.array()
      .items(Joi.object({ id: LIVE_ID.required(), text: LIVE_TEXT }))
      .max(MAX_LIVE_TASKS)
      .required(),
    answer: Joi.string().allow('', null),
  },
  interrupt: IN_TURN,
  close: {},
};
type Told = { conversation: string } & (
  LiveReport | { event: 'session'; session: string; at: number }
);
function liveReport(raw: Record<string, unknown>): Told {
  const own = Object.entries(LIVE_FIELDS).find(([event]) => event === raw.event);
  if (!own) throw new UsageError(`unknown event ${JSON.stringify(raw.event)}`);
  const [event, more] = own;
  const fields: Joi.PartialSchemaMap<Told> = {
    event: Joi.valid(event),
    conversation: LIVE_ID.required(),
    at: Joi.number().integer().min(0).required(),
    ...more,
  };
  return onlyFields<Told>(fields, raw);
}
/** The longest the agent part may let a request wait for a run's end, in seconds: up to 25. */
const WAIT = /^(?:1?\d|2[0-5])$/;
const waitIn = (query: Record<string, string>): number =>
  Number(onlyFields<{ wait?: string }>({ wait: Joi.string().pattern(WAIT) }, query).wait ?? '0');

interface ReadSpec {
  /** What its query may have. */
  fields: Joi.PartialSchemaMap;
  go: (
    at: AgentAt,
    query: Record<string, string | undefined>,
    /** Every value of a field that may repeat; `query` has its last. */
    all: (name: string) => string[],
  ) => unknown;
}
/** Each `/api/s/:s/read/<what>`. */
const SESSION_READS: Partial<Record<AgentRead, ReadSpec>> = {
  [AGENT_READ.BRIEF]: {
    fields: {},
    go: ({ root, s, profile }) => ({ text: brief(root, s, profile) }),
  },
  [AGENT_READ.PROGRESS]: {
    fields: {},
    go: ({ root, s }) => {
      sessionDir(root, s);
      return { text: progressList(readProgress(root, s)) };
    },
  },
  [AGENT_READ.JUDGE]: { fields: {}, go: ({ root, s }) => guardStatus(root, s) },
  [AGENT_READ.STEPS]: { fields: {}, go: ({ root, s }) => ({ shown: stepsToConfirm(root, s) }) },
  [AGENT_READ.TREE]: {
    fields: { pane: NEEDED },
    go: ({ root, s }, { pane = '' }) => treeText(root, `${s}:${pane}`),
  },
  [AGENT_READ.CHANGES]: {
    fields: { base: Joi.valid('HEAD', 'mr') },
    go: ({ root, s }, { base }) => guardedChanges(root, s, base === 'mr' ? 'mr' : 'HEAD'),
  },
  [AGENT_READ.REPO]: {
    fields: { name: NEEDED },
    go: ({ root, s }, { name = '' }) => {
      const { web, host } = mrRepo(root, s, name);
      return { web, host };
    },
  },
  [AGENT_READ.REPOS]: {
    fields: {},
    go: ({ root, s }) => ({
      repos: loadSession(root, s).repos.map(({ name, path, web, host }) => ({
        name,
        path,
        web,
        host,
      })),
    }),
  },
  [AGENT_READ.AGAIN]: {
    fields: { ask: NEEDED },
    go: ({ root, s }, { ask: id = '' }) => {
      const old = askOf(root, s, id);
      return { do: whyNotAgain(root, s, old) === null ? old.do : undefined };
    },
  },
  [AGENT_READ.MR]: {
    fields: { repo: NEEDED, tree: TEXT, screen: TEXT },
    go: ({ root, s }, { repo = '' }, all) =>
      mrMaterial(root, s, { repo, trees: all('tree'), screens: all('screen') }),
  },
};
/** Each `/api/read/<what>`. */
const PROFILE_READS: Partial<Record<AgentRead, ReadSpec>> = {
  [AGENT_READ.CONFIG]: {
    fields: {},
    go: ({ root, profile }) => configState(root, profile),
  },
  [AGENT_READ.LESSONS]: { fields: {}, go: ({ root }) => runLessons(root) },
  [AGENT_READ.SESSIONS]: {
    fields: { cwd: FOLDER.optional() },
    go: ({ root, port }, { cwd }) => ({ sessions: activeSessions(root, port, cwd) }),
  },
  [AGENT_READ.SAVES]: { fields: {}, go: ({ root }) => storeSessions(root) },
  [AGENT_READ.TEMPLATES]: {
    fields: { name: Joi.string() },
    go: ({ root }, { name }) => ({
      text:
        name === undefined
          ? templateList(allTemplates(root))
          : templateText(templateNamed(root, name)),
    }),
  },
};

/** The status of what a request of the agent part threw; `code` where the status has two. */
function failedAs(err: unknown): { status: number; code?: string } {
  if (err instanceof UsageError) return { status: HTTP.BAD_REQUEST };
  if (err instanceof BusyError) return { status: HTTP.CONFLICT, code: CODE.BUSY };
  if (err instanceof NoSessionError) return { status: HTTP.NOT_FOUND };
  if (err instanceof FolderGoneError) return { status: HTTP.GONE };
  if (err instanceof HeldError) return { status: HTTP.UNPROCESSABLE_CONTENT };
  // A mistake in the code, and not something the code found out.
  const broken = [TypeError, RangeError, ReferenceError].some((kind) => err instanceof kind);
  return { status: broken ? HTTP.INTERNAL_SERVER_ERROR : HTTP.CONFLICT };
}

interface Answer {
  status: number;
  body: object;
}
/** What `work` answers, or why it failed; with `next` when the guard couldn't run (outage.ts). */
const agentAnswer = (root: string, work: () => unknown): Promise<Answer> =>
  asRequest(async () => {
    const next = () => {
      const down = metOutage();
      return down ? { next: nextStep(root, down) } : {};
    };
    try {
      const said = await work();
      return { status: HTTP.OK, body: { ...(isObject(said) ? said : {}), ...next() } };
    } catch (err) {
      const { status, ...code } = failedAs(err);
      return { status, body: { error: message(err), ...code, ...next() } };
    }
  });

/** The body of `req`, or null once it is over `max` bytes: the rest is not read. */
async function bodyUpTo(req: Request, max: number): Promise<ArrayBuffer | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const body: AsyncIterable<Uint8Array> | null = req.body;
  if (!body) return new ArrayBuffer(0);
  for await (const part of body) {
    size += part.byteLength;
    if (size > max) return null;
    parts.push(part);
  }
  return Bun.concatArrayBuffers(parts);
}

/** What a route needs of the Bun server that took the request. */
interface Srv {
  port: number | undefined;
  timeout: (req: Request, seconds: number) => void;
}
type Listener = ReturnType<typeof Bun.serve>;

/** How long a passkey registration challenge stays good. */
const REGISTER_CHALLENGE_MS = 120_000;
/** How long a challenge to pair a phone stays good. */
const PAIR_CHALLENGE_MS = 120_000;
/** How long a challenge to turn the guard's judge off stays good (once, for its session). */
const GUARD_CHALLENGE_MS = 120_000;
const BAD_ASK_ID = 'bad ask id';
/** Why an approval of steps confirms none of them. */
const STEPS_CHANGED = (s: string) => `the steps of ${s} changed while the bell asked: ask again`;
/** The 409 for an act that needs the caller's own passkey (an approval, the judge off) without one. */
const SET_UP_PASSKEY = 'set up a passkey first';
/** The passkey's WebAuthn user id, in random bytes. */
const PASSKEY_USER_ID_BYTES = 16;
/** How long a page request may wait for the guard (its judge takes seconds), in seconds. */
const GUARD_WAIT_S = 180;
/** A waiting message is given up after this many tries that failed while the guard read HARMLESS. */
const MAX_TRIES = 3;
const HARMLESS = 'a line with nothing in it';
/** How long the agent part's request waits for its answer before it gets a job's id to ask with. */
const JOB_WAIT_MS = 20_000;
/** Bun ends a silent request after this, in seconds: past JOB_WAIT_MS, before `askApp` gives up. */
const JOB_TIMEOUT_S = 28;
/** How long an answer is kept for who lost it. */
const JOB_KEPT_MINUTES = 10;
const JOB_KEPT_MS = JOB_KEPT_MINUTES * MS_PER_MINUTE;
/** `tw` asks again at once when an answer says "not yet": after this long it is gone. */
const JOB_LEFT_MS = 10_000;
/** How often a job that may not go on alone looks whether one asks again. */
const JOB_LOOK_MS = 20;
/**
 * How long a page request may wait for a save (the guard, a pull and a push) or a store's clone, in
 * seconds: Bun allows at most 255.
 */
const STORE_WAIT_S = 240;
/** How long a challenge to comment at a close stays good (once, for its session and what it showed). */
const CLOSE_CHALLENGE_MS = 120_000;
/** How long a challenge to set the store stays good (once, for its URL). */
const STORE_CHALLENGE_MS = 120_000;
/** `/api/store/challenge`, in path segments. */
const STORE_CHALLENGE_SEGS = 3;
/** `/api/s/<s>`: the path segments before a session route's own (`<what>[/<a>[/<b>]]`). */
const SESSION_SEGS = 3;
/**
 * A route's own `<what>/<a>/<b>`, in segments: a session's, or `devices/<id>/revoke` past
 * `/api/phone`.
 */
const WHAT_A_B = 3;

export interface TreeWebServer {
  port: number;
  url: string;
  stop: () => void;
  /**
   * Phone mode after syncing the listeners with <root>'s files now (the poll does it every 2 s):
   * the host name, and the LAN and setup ports listening (null when not).
   */
  phone: () => Promise<{
    host: string;
    lan: number | null;
    setup: number | null;
  }>;
}

/**
 * The server: the page's listener on 127.0.0.1:<port>, and phone mode's two on 0.0.0.0, which run
 * only as <root>'s files say (checked on every change under <root> and every 2 s):
 *   - the setup listener, http on <setup port>, while a pairing code is live (`tw pair`'s for its
 *     5 min; Pair a phone's until the dialog closes with it unused, POST /api/phone/pair/cancel):
 *     GET / (how to install the authority, its SHA-256) and GET /ca.crt (the authority, DER),
 *     else 404; nothing private;
 *   - the LAN listener, https on <lan port> with <root>/tls's host certificate, while a code is
 *     live or a device is paired. Host must be <host>:<lan port> (lowercased, e.g.
 *     my-mac.local:4318), else 403; a POST also needs Origin https://<host>:<lan port>, else 403.
 *     GET /pair is a page that POSTs the code in its URL's fragment to POST /pair {code}, which
 *     uses the live code up and pairs the device: cookie `tw_device`, personal's
 *     `tw_device_personal` (`DEVICE_COOKIE`; HttpOnly, Secure, SameSite=Strict, a year) and
 *     {ok, device, name, go: '/'}; 401 for a wrong, used or expired code. Every other request
 *     needs a paired device's cookie (else 401, from the very next request after `tw revoke` or
 *     Revoke on the page; a revoked device's event stream is closed), and is then routed as below,
 *     but GET / is the phone's own view (phone.html, which loads /phone.js: the bell across the
 *     open sessions, nothing else), never the page.
 * With no live code and no device, nothing listens on the LAN.
 *
 * On 127.0.0.1 every request needs the page's token (access.ts), else 401, but GET / and /enter (the
 * page that takes `tw up`'s link), POST /enter {code} → {token}, and /health ({ok, pid}, and for ?n=
 * `proof`, `contract` and `agent_proof`). The agent part sends no token but signs each request with the
 * agent's key (contract.ts, `agentFetch`): X-Tree-Web-Agent in place of an Origin, and
 * X-Tree-Web-Contract, the version it speaks (426 when the server doesn't). Its errors are
 * {error, code, next?}.
 *
 * Who may POST what is decided in one place, `MAY` (403 otherwise): the local page (its token)
 * everything; a paired device answers the bell and nothing else: its own passkey's set up, an approval signed with it
 * (or a decline), and a ❓'s option. Its answer and its decision are chat lines `source: page`
 * with `device: {id, name}`; its passkey's set-up is the chain's line (`from: chain`, no source),
 * with `device` too. Who may GET what is decided in one place too, `MAY_READ` (403 otherwise): the
 * page everything; a paired device only what its bell
 * needs: GET /, /phone.js, /health ({ok} alone), /events (`ping`, and only the `fs` events of
 * `BELL_PATH`, and `live` without its lists and answers; no `changes`), /api/sessions ([{id, pending}]
 * and the line), and under /api/s/:s
 * `pending`, `asks/:id` (with its pinned copies' HTML: the phone shows what the approval would
 * post), `passkey`, and `asset/:name` only while a pinned copy of an open approval there (pending,
 * not expired, the copy still as asked) shows that image, checked from the records on each
 * request (`READ_WHEN`); otherwise 403, again from the request after an answer, a cancel or the
 * expiry. The agent part reads and POSTs what its lists name, and no command comes with it.
 *
 * Routes (on 127.0.0.1, Host must be 127.0.0.1:<port> or localhost:<port>, else 403; a POST also
 * needs that Origin, else 403; a bad id or path is 400; a body over 8 KB is 413):
 *   GET  /                          page.html, or a placeholder until it exists (a device: phone.html)
 *   GET  /page.js, /phone.js        page.ts, phone.ts, bundled for the browser by Bun on each load
 *   GET  /health                    {ok, pid, root, port} (a device: {ok}; without access, see above)
 *   GET  /events?key=               SSE: `fs` {path, gone?}, `changes` (see `announce`), `repos` {s},
 *                                   (see `tellRepos`), `live` {s, live} (live.ts), `ping` {} every 5 s
 *                                   (a device: `ping`, `BELL_PATH`'s `fs`, and `live` {s, live?, run?}:
 *                                   what `lineOf` needs, no more)
 *   GET  /api/sessions              [{id, ...session.json, chat: lines, entries: n, pending: n,
 *                                   last: ISO}]; `entries` counts the chat lines but Claude's acks;
 *                                   a repo whose folder is gone has `gone: true`; a closed session
 *                                   is left out; `unwatched` {text, paste} while no tw watch follows
 *                                   it (a device: [{id, pending, unwatched?: true,
 *                                   blocked?: {title, why}, live?, run?}])
 *   GET  /api/phone                 Pair a phone: {host, lan, setup (the ports listening, or null),
 *                                   error?, pairing: {expires} | null (never the code), devices: as
 *                                   tw devices}; the page only (`MAY_READ`: a device 403)
 *   POST /api/phone/pair/challenge  {sign}: what the local page's passkey signs to pair a phone, or
 *                                   null while none is set up; the page only (403)
 *   POST /api/phone/pair {challenge, assertion}   signed so (400 without, once a passkey is set
 *                                   up): a new pairing code, as tw pair (it replaces any live one), and
 *                                   the listeners started: {...tw pair's fields with the ports
 *                                   listening, code and pair_url included, qr: {setup, pair} as SVG};
 *                                   the one answer that carries the code; the page only (403), 503
 *                                   when the LAN listeners can't start
 *   POST /api/phone/pair/cancel {code?}   Pair a phone closed with its code unused: drops the live
 *                                   code when it is `code` (any live one without; a newer one from
 *                                   tw pair stays) and syncs the listeners at once (setup stops, LAN
 *                                   too with no phone paired): {dropped, lan, setup}, 200 with no
 *                                   live code too, never the code; the page only (403)
 *   POST /api/phone/devices/:id/revoke   as tw revoke: {revoked, name, devices: n left}; its next
 *                                   request is 401 and its event stream ends; the page only (403),
 *                                   404 for a device not paired
 *   GET  /api/s/:s/windows         [{id, n, name, panes: [PaneInfo]}…], the virtual progress (with its
 *                                 `items`) first and 9-changes last; a virtual `runs` before the first run
 *   GET  /api/s/:s/w/:w/:p          a pane: tree {html, problems}, md {html},
 *                                   log ?from=&gen= {text, from, next, gen, reset?} (see `readLog`)
 *   GET  /api/s/:s/pending          what waits on the user, in order (see `pendingItems`)
 *   GET  /api/s/:s/pending/preview?pane=&q=   what each option of one ❓ would redraw, and
 *                                   `elsewhere`: a line per repo whose folder is gone and whose code
 *                                   was read in another checkout; 410 and what to do when there is none
 *   GET  /api/s/:s/chat?from=n      {entries, next}; Claude's text lines with `html` (markdown); a
 *                                   line whose run, approval or guard record isn't here with
 *                                   `record: false`, and `resume_held` when a resume held it
 *   GET  /api/s/:s/runs[/:id]       run records with `needs_summary`, `summary_html` added when
 *                                   summarized. The agent part gets one run only, `?wait=<s>` (up to
 *                                   25) for its end, as `tw wait` prints it; a guard record of a page
 *                                   message is 403
 *   POST /api/s/:s/runs             the agent part's: {chain: run, step, re?, pid} or {chain: run,
 *                                   parent, rung, pid} or {chain: ladder, steps, re?, pid}: checked,
 *                                   then its running record: {run, pane, cmd, cwd} (a ladder: no cmd).
 *                                   {chain: collect, issue, repos, steps, template?, pid}: {run, pane,
 *                                   issues}, where to read them
 *   POST /api/s/:s/runs/:id/report  {seq, log?, dropped?, end?}: whole lines of its output, each seq
 *                                   once; with `end` the finished record (`takeReport`), or the images
 *                                   a collect wants: {wants, seq}, and then its end is their names
 *   POST /api/s/:s/assets?run=&want=   the agent part's: one of those images, as bytes: {asset}
 *   POST /api/follow                the agent part's: the page's new messages for `tw watch`, which
 *                                   may wait for one up to 25 s (`followChats`)
 *   POST /api/live                  the agent part's: what the agent's hooks saw, for the line under
 *                                   every window: {conversation, event, at, …} (`LIVE_FIELDS`). 404:
 *                                   the conversation has named no open session (event `session`)
 *   GET  /api/s/:s/live             {live, answers}: that, and Claude's last answers, as the SSE `live`
 *                                   {s, live, answers?} brings them; live null: nothing reported
 *   GET  /api/s/:s/changes[?base=mr][&repo=&path=[&context=full]]   the changed files, or one
 *                                   file's hunks (with the whole file as context: git diff -U<large>);
 *                                   while a repo's folder is gone the list has `gone`, what to do,
 *                                   and a file of that repo is 410
 *   GET  /api/s/:s/commits?q=hex,…  {hex: {repo, sha}} for each that is a commit of a session repo
 *   GET  /api/s/:s/asset/:name      a session image (an issue's upload, or a `tw shot`), cached for
 *                                   good (a device: only one an open approval's pinned copy shows,
 *                                   `no-store`; else 403)
 *   POST /api/s/:s/event            {kind: text|run|decision|again, …}: chat line with an `id` (+ decide
 *                                   run, with `needs_summary`; a decision with `other` is guarded and
 *                                   never changes the tree), `source: page` from the page (its
 *                                   token) or a device, else `script`; 409 once the session is
 *                                   closed; a device's text, run or `other` is 403
 *   GET  /api/s/:s/passkey          {registered, created?}: the caller's own (the page's, a device's)
 *   POST /api/s/:s/passkey/challenge|register   set up the caller's own passkey: the page's on
 *                                   http://localhost:<port> (RP ID localhost), a device's on its LAN
 *                                   origin (RP ID its host name); 409 once that one is set; every
 *                                   open session's chat says so
 *   GET  /api/s/:s/asks/:id         an approval request, without its challenge or signature; its
 *                                   pinned copies rendered, each with `matches` (still as asked);
 *                                   `passkey`: whether the caller has its own; `shown`: what
 *                                   approving this text signs (`signedText`)
 *   POST /api/s/:s/asks/:id/challenge {shown} | answer    the options for the caller's own passkey
 *                                   only (409 when `shown` is not the ask's text now);
 *                                   approve (signed with it, on its RP ID and origin: another's is
 *                                   400; 409 when a pinned copy changed) or decline; the page or a
 *                                   device (named in the record and the chat line)
 *   POST /api/s/:s/asks             the agent part's: {key, action, title, detail, pins?, minutes?, re?}
 *                                   asks for an approval, once per `key`: {ask, left_ms}. Its GET
 *                                   asks/:id?wait=<s> (up to 25) is {state, result?}, 404 for one asked
 *                                   before the server's start
 *   POST /api/s/:s/asks/:id/cancel  the agent part's: takes it back, if nobody answered: {ask, state}
 *   POST /api/s/:s/kill/:w[/:p]     ^B & or ^B x after the page's yes: deletes the window dir or the
 *                                   pane (its window too when it was the last); the page only (403),
 *                                   409 while a running chain writes there, 404 for one not listed
 *   POST /api/s/:s/close {save?}    ^B s, x on the page after its yes: a `close` chat line, then
 *                                   `closed` in session.json, so its `tw watch` ends (see
 *                                   `followChats`); the page only (403), 409 once closed. With
 *                                   `save: true` it saves first (`tw save`, no passkey: the store
 *                                   is one the user chose): 409 with no store set; when the save
 *                                   is ✗, a `save` chat line {run, closed: false} and 502 {error,
 *                                   run} (the session stays open); else closed as without, the
 *                                   `close` line with `save: {run, level}`, the answer with
 *                                   `save: {run, url, commit, …}`. With `comment: true,
 *                                   challenge, assertion` too, the passkey's signature over a
 *                                   challenge for what the prompt showed (400 when it doesn't
 *                                   hold, before anything is saved), each issue gets a comment that
 *                                   links the save, after the close: `comments: [{ref, url, why}]`,
 *                                   `why` null or the reason it has none
 *   GET  /api/s/:s/close            {comment: {text, store, issues: [{ref, url, public}]} | null,
 *                                   why}: the comment a signed close would leave (`public` null
 *                                   when the host doesn't say), or why none; the page only (403)
 *   POST /api/s/:s/close/challenge {text, store, issues}   the options for the local page's
 *                                   passkey, with a challenge for this session and what it showed
 *                                   (`issues` by url; 2 min, used once); 409 when a close would
 *                                   post something else now, or nothing
 *   GET  /api/s/:s/store            {store: url | null, repos: [{name, branch, ahead, dirty,
 *                                   missing?}]}: what the close prompt warns about (commits not
 *                                   pushed, changes not committed); `branch` is null on a detached
 *                                   HEAD, and a checkout that is not there is `missing: true` with
 *                                   null, 0, 0; the page only (403)
 *   GET  /api/store                 the store: {url: null}, or {url, set, by, clone, last:
 *                                   {commit, at, subject} | null, ahead}; not a device (403)
 *   POST /api/store/challenge {url}   the options for the local page's passkey, with a challenge for
 *                                   that URL (2 min, used once); 400 for a URL the store refuses,
 *                                   409 for a public repo or with no passkey set up; the page only
 *   POST /api/store {url, challenge, assertion}   that passkey's signature over a challenge made for
 *                                   this URL (400 when it doesn't hold), then the public check
 *                                   before anything is written, the clone and store.json `by: page`
 *                                   (409 when one of them refuses): {ok, store}, `store.note` when
 *                                   the clone is in full or a GitLab protects the branch against the
 *                                   user's push; the page only (403)
 *   POST /api/s/:s/guard/challenge  the options for the local page's passkey, with a challenge for
 *                                   this session (2 min, used once); 409 with no passkey set up or
 *                                   the judge off already
 *   POST /api/s/:s/guard            {mode: 'off', challenge, assertion} (that passkey's signature,
 *                                   checked as an approval's: 400 when it doesn't hold) or {mode:
 *                                   'on'} (no passkey): `guard` in session.json, then a chat line
 *                                   {kind: guard, mode} that `tw watch` hands on; the page only
 *                                   (403), 409 once closed or in that mode already
 */
export function startServer(opts: {
  /** For tests: JOB_WAIT_MS. */
  jobWaitMs?: number;
  /** For tests: JOB_LEFT_MS. */
  jobLeftMs?: number;
  root: string;
  port: number;
  /**
   * The profile it serves (default work): the page names it, and it names the passkey set up, the
   * paired phone's cookie and a new authority, and gives phone mode's default ports.
   */
  profile?: Profile;
  /** A save's and the store's stand-ins (git, the time, the host), in tests. */
  save?: SaveOptions;
  /** Phone mode's host name (default `lanHost()`), LAN and setup ports (0: any free, for tests). */
  host?: string;
  lanPort?: number;
  setupPort?: number;
  /** The `ping` interval; tests shorten it. */
  heartbeatMs?: number;
  /** The rescan interval (and the check for lost runs); tests shorten it. */
  pollMs?: number;
  /** How often the open requests are read from their host; tests shorten it. */
  requestMs?: number;
  /** How long after a failed check the guard is asked again for what waits; tests shorten it. */
  recheckMs?: number;
  /** node:fs's watch; tests give one that fails. */
  watch?: typeof watch;
  /** Called after each rescan of <root>; tests count them. */
  onRescan?: () => void;
}): TreeWebServer {
  const root = resolve(opts.root);
  const profile = opts.profile ?? PROFILE.WORK;
  const lanPort = opts.lanPort ?? PROFILE_PORTS[profile].lan;
  const setupPort = opts.setupPort ?? PROFILE_PORTS[profile].setup;
  privateRoot(root);
  const token = pageToken(root);
  const signKey = agentKey(root);
  const encoder = new TextEncoder();
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  /** The event streams of paired devices (LAN), by device id: a revoke closes them. */
  const deviceStreams = new Map<ReadableStreamDefaultController<Uint8Array>, string>();
  const sessions = new Map<string, Session>();
  const liveNow = liveTracker();
  const watches = new Map<string, RepoWatch>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  // ponytail: kept for the server's life; one entry per (repo, sha, file) a tree pane cites.
  const shown = new Map<string, string | null>();
  const trees = new Map<string, { key: string; html: string; problems: string[] }>();
  let order = 0;
  let decisions: Promise<unknown> = Promise.resolve();

  const later = (ms: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };
  /** `chunk` to every event stream; to a paired device's only when `devices` (see `emit`). */
  const push = (chunk: Uint8Array, devices = true) => {
    for (const c of clients) {
      if (!devices && deviceStreams.has(c)) continue;
      try {
        c.enqueue(chunk);
      } catch {
        clients.delete(c);
      }
    }
  };
  /**
   * An event to every stream but a paired device's, which hears only an `fs` of `BELL_PATH` (and the
   * line, by `tellPhones`).
   */
  const emit = (event: 'fs' | 'changes' | 'repos' | 'live', data: object) => {
    const bell = event === 'fs' && BELL_PATH.test(String(field(data, 'path')));
    push(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`), bell);
  };
  /**
   * What a paired device gets of session `s`'s line: what `lineOf` reads, with the newest step of
   * `tw run` in place of the runs. Never what runs, what ended or Claude's answers.
   */
  const phoneLine = (s: string) => {
    const view = liveNow.of(s);
    const own = [...running].flatMap(([path, run]) =>
      path.startsWith(`${s}/`) && isGoing(run) ? [run] : [],
    );
    const run = newestStep(stepsOf(own));
    return { ...(view && { live: lineFields(view) }), ...(run && { run }) };
  };
  /** The line of `s` to the paired devices; one revoked a moment ago may still have its stream. */
  const tellPhones = (s: string) => {
    if (!deviceStreams.size) return;
    const paired = new Set(loadDevices(root).map((d) => d.id));
    const line = encoder.encode(`event: live\ndata: ${JSON.stringify({ s, ...phoneLine(s) })}\n\n`);
    for (const [c, id] of deviceStreams)
      if (paired.has(id))
        try {
          c.enqueue(line);
        } catch {
          deviceStreams.delete(c);
        }
  };
  /** The line of `s` to everyone who sees it; `more` and the lists to the page alone. */
  const tellLive = (s: string, more: { answers?: LiveAnswer[] } = {}) => {
    emit('live', { s, live: liveNow.of(s), ...more });
    tellPhones(s);
  };
  /** `git show` at a pinned sha never changes; "not there" is kept only when git said it. */
  const show: Show = (path, sha, file) => {
    const key = `${path}\0${sha}\0${file}`;
    const kept = shown.get(key);
    if (kept !== undefined) return kept;
    const text = gitShow(path, sha, file);
    if (text !== null || isCheckout(path)) shown.set(key, text);
    return text;
  };

  /** `{deleted: true}` for a tracked file the work tree no longer has (its stat is `-`). */
  const gone = (f: Tracked): { deleted?: true } => (f.stat === '-' ? { deleted: true } : {});

  /**
   * SSE `changes`, once per session holding the repo:
   * `{s, repo, path, state, add, del, hunks: Hunk[], commit?, deleted?, dropped?}`. `deleted: true`
   * while the work tree has no such file. `dropped: true` is the last event of a `reverted` file,
   * 2 s after it turned reverted: remove its row.
   */
  const announce = (w: RepoWatch, path: string, f: Tracked, dropped = false) => {
    for (const [s, session] of sessions) {
      for (const r of session.repos) {
        if (r.path !== w.path) continue;
        emit('changes', {
          s,
          repo: r.name,
          path,
          state: f.track.state,
          add: f.diff.add,
          del: f.diff.del,
          hunks: f.diff.hunks,
          ...(f.commit ? { commit: f.commit } : {}),
          ...gone(f),
          ...(dropped ? { dropped: true } : {}),
        });
      }
    }
  };

  /** Whether `w` is still its repo's watch: a sweep checks it after each git call it awaited. */
  const live = (w: RepoWatch) => watches.get(w.path) === w;
  const unwatch = (w: RepoWatch) => {
    clearTimeout(w.debounce);
    clearTimeout(w.settle);
    w.watcher?.close();
    watches.delete(w.path);
  };
  /** Said once, though several git calls of a sweep can find the repo gone; `tellRepos` tells the page. */
  const repoGone = (w: RepoWatch) => {
    if (!live(w)) return;
    unwatch(w);
    console.error(`changes: ${w.path} is gone; stopped watching it`);
  };
  /** A git call of the sweep threw: the repo is gone (the watch ends), or the log says why. */
  const sweepFailed = (w: RepoWatch, err: unknown) => {
    if (!isCheckout(w.path)) repoGone(w);
    else if (live(w)) {
      w.trouble = message(err);
      console.error(`changes: ${w.path}: ${w.trouble}`);
    }
  };
  /** A file the first sweep found, whose diff waits its turn: listed meanwhile as `changed`, no diff. */
  const listWaiting = (w: RepoWatch, path: string, head: string, stat: string) => {
    const diff = parseUnifiedDiff('');
    const track: FileTrack = { state: 'changed', head };
    w.files.set(path, {
      seq: ++order,
      track,
      stat,
      lastWrite: 0,
      diff,
      sig: '',
    });
  };

  /** A file that just turned `reverted`: its row goes DROP_REVERTED_MS later, unless it changed again. */
  const dropIfReverted = (w: RepoWatch, path: string, was: FileTrack | null, now: FileTrack) => {
    if (now.state !== 'reverted' || was?.state === 'reverted') return;
    later(DROP_REVERTED_MS, () => {
      const cur = w.files.get(path);
      if (cur?.track.state !== 'reverted') return;
      w.files.delete(path);
      announce(w, path, cur, true);
    });
  };

  /**
   * One file's new diff `text` (made from the work tree at `at.st`; '' when git lists it no more)
   * into the watch, announced when its state, commit or diff changed. diff.ts's `fileState` decides
   * the state; the first sweep's (`at.seed`) dirty files are `changed`.
   */
  const apply = (
    w: RepoWatch,
    path: string,
    text: string,
    at: { st: Stats | undefined; seed: boolean },
  ) => {
    const { st, seed } = at;
    const f = w.files.get(path);
    // A write that left no diff, on a file not listed (or listed only to wait for its diff).
    if (!text && !f?.sig) {
      w.files.delete(path);
      return;
    }
    const now = Date.now();
    const stat = statKey(st);
    const written = stat !== f?.stat;
    const lastWrite = seed ? 0 : written ? Math.min(now, st?.mtimeMs ?? now) : f.lastWrite;
    const prev = f?.track ?? null;
    const head = w.head;
    const track: FileTrack = seed
      ? { state: 'changed', head }
      : fileState(prev, { at: now, lastWrite, head, empty: !text });
    // The HEAD that first showed the diff empty: the commit that took the change.
    const commit = track.state === 'committed' ? (track.emptyHead ?? head) : undefined;
    const diff = parseUnifiedDiff(text);
    const sig = JSON.stringify([track.state, commit, diff]);
    const next: Tracked = {
      seq: f?.seq ?? ++order,
      track,
      stat,
      lastWrite,
      diff,
      sig,
      ...(commit ? { commit } : {}),
    };
    w.files.set(path, next);
    if (sig !== f?.sig) announce(w, path, next);
    dropIfReverted(w, path, prev, track);
  };

  /** One queued diff, from git now (the stat taken first, so a later write reads as one), then `apply`. */
  const fillOne = async (w: RepoWatch, path: string, due: Due) => {
    try {
      const st = statSync(join(w.path, path), { throwIfNoEntry: false });
      const diff = diffArgs('HEAD', path, due.untracked);
      const text = (await runGit(diff, { cwd: w.path, env: GIT_ENV })).out;
      if (live(w)) apply(w, path, text, { st, seed: due.seed });
    } catch (err) {
      sweepFailed(w, err);
    }
  };

  /**
   * Makes the diffs in `due`, DIFF_BATCH git processes at a time, until none is left (480
   * untracked files are 480 diffs). One drain at a time per watch: a second caller (a reader, or the
   * next sweep) gets the one running, which also takes what was queued meanwhile.
   */
  const drain = (w: RepoWatch): Promise<void> => {
    if (w.draining) return w.draining;
    if (!w.due.size) return Promise.resolve();
    const run = async () => {
      while (w.due.size && live(w)) {
        const batch = [...w.due].slice(0, DIFF_BATCH);
        for (const [path] of batch) w.due.delete(path);
        await Promise.all(batch.map(([path, due]) => fillOne(w, path, due)));
      }
    };
    w.draining = run().finally(() => {
      w.draining = undefined;
    });
    return w.draining;
  };

  /** A sweep at the earliest end of `editing` among the repo's files, so that one turns `changed` on time. */
  const settleLater = (w: RepoWatch) => {
    const ends = [...w.files.values()]
      .filter((t) => t.track.state === 'editing')
      .map((t) => t.lastWrite + EDITING_MS);
    clearTimeout(w.settle);
    if (!ends.length) return;
    w.settle = setTimeout(
      () => {
        void sweep(w);
      },
      Math.max(0, Math.min(...ends) - Date.now()) + SETTLE_MARGIN_MS,
    );
  };

  /**
   * `git update-index -q --refresh`, once per watch, at its start, with optional locks allowed: the
   * index then holds the stat of every file whose content matches it. The sweep's `git status` runs
   * without them (GIT_ENV) and never writes the index back, so an index left stale (a fresh clone, a
   * fetch's racily clean entries) made each status read those files again, every poll
   * (1.72 s in a 371 MB clone, 0.02 s once refreshed). An index another git holds
   * (its lock exists) is left as it is, without a word: the next watch start tries again.
   */
  const refreshIndex = async (w: RepoWatch) => {
    await runGit(['update-index', '-q', '--refresh'], {
      cwd: w.path,
      env: GIT_REFRESH_ENV,
    });
  };

  /**
   * Of the files `w` lists and those git status calls `dirty`, each whose stat changed, whose
   * `editing` time ran out, or all of them when HEAD `moved`: one git lists no more and nobody wrote
   * is settled at once, any other queued in `due` (at `seed`, listed as `changed` meanwhile).
   */
  const queueChanged = (
    w: RepoWatch,
    dirty: Map<string, boolean>,
    moved: boolean,
    seed: boolean,
  ) => {
    const now = Date.now();
    for (const path of new Set([...w.files.keys(), ...dirty.keys()])) {
      const f = w.files.get(path);
      const st = statSync(join(w.path, path), { throwIfNoEntry: false });
      const written = statKey(st) !== f?.stat;
      const settling = f?.track.state === 'editing' && now - f.lastWrite >= EDITING_MS;
      if (f && !written && !moved && !settling) continue;
      const untracked = dirty.get(path);
      if (untracked === undefined) {
        // Written since the last look, perhaps after this `git status` read it: git says what it is.
        if (written) w.due.set(path, { untracked: false, seed });
        else {
          w.due.delete(path);
          apply(w, path, '', { st, seed });
        }
        continue;
      }
      if (seed && !f) listWaiting(w, path, w.head, statKey(st));
      w.due.set(path, { untracked, seed });
    }
  };

  /**
   * Re-reads one repo: HEAD and `git status` (which never lists ignored files), then the files
   * `queueChanged` picks; `drain` makes their diffs (a reader that needs them all waits for it:
   * `settleDiffs`). Runs 300 ms after the repo's last fs event, every POLL_MS, at the earliest end
   * of `editing`, and once at start (`seed`: the index refreshed first, and every dirty file listed
   * as `changed` before its diff is made). Every git call is async (in two repos
   * with stale indexes each `git status` read the files again, 1.72 s and 1.46 s, and the server
   * answered nothing for about 4 s of each 2 s poll); a status that fails changes nothing. A repo
   * deleted under its watch (a worktree removed) ends the watch, with one line in the log, also
   * when it goes in the middle of the sweep and a git call finds no working directory.
   */
  const sweepOnce = async (w: RepoWatch, seed: boolean) => {
    if (!isCheckout(w.path)) {
      repoGone(w);
      return;
    }
    try {
      if (seed) await refreshIndex(w);
      const rev = ['rev-parse', '--verify', '--quiet', 'HEAD'];
      const found = await runGit(rev, { cwd: w.path, env: GIT_ENV });
      const head = found.out.trim();
      if (!live(w)) return;
      const dirty = head ? await dirtyPaths(w.path) : found.err || "unknown revision 'HEAD'";
      if (!live(w)) return;
      w.trouble = typeof dirty === 'string' ? dirty : undefined;
      if (typeof dirty === 'string') return;
      const moved = head !== w.head;
      w.head = head;
      queueChanged(w, dirty, moved, seed);
      await drain(w);
      if (live(w)) settleLater(w);
    } catch (err) {
      sweepFailed(w, err);
    }
  };

  /**
   * A sweep of `w` (`sweepOnce`), at most one in flight per repo: one asked for while another runs
   * (an fs event, the end of `editing`) runs once that one ends, so a write the running one may
   * have missed is still read. The poll skips a repo whose sweep still runs instead.
   */
  const sweep = (w: RepoWatch, seed = false): Promise<void> => {
    if (w.busy) {
      w.again = true;
      return w.busy;
    }
    const run = sweepOnce(w, seed).finally(() => {
      w.busy = undefined;
      if (!w.again || !live(w)) return;
      w.again = false;
      void sweep(w);
    });
    w.busy = run;
    return run;
  };

  const pollMs = opts.pollMs ?? POLL_MS;
  /**
   * Watches the folder at `path` and all in it; undefined when the system can't (Linux: more
   * folders than inotify's limit), said once in the log. The poll finds its changes then. A folder
   * that went away is not said here: the poll sees that.
   */
  const watchTree = (path: string, on: (file: string | null) => void): FSWatcher | undefined => {
    let said = false;
    const failed = (err: unknown) => {
      if (said || !existsSync(path)) return;
      said = true;
      console.error(
        `${path} is not watched (${message(err)}): what changes in it shows at the next poll, every ${String(pollMs / MS_PER_SECOND)} s, not at once. On Linux, raise fs.inotify.max_user_watches and start tw again`,
      );
    };
    try {
      const watcher = (opts.watch ?? watch)(path, { recursive: true }, (_event, file) => {
        on(file);
      });
      return watcher.on('error', failed);
    } catch (err) {
      failed(err);
      return undefined;
    }
  };

  const watchRepo = (path: string) => {
    if (watches.has(path) || !isCheckout(path)) return;
    const w: RepoWatch = {
      path,
      head: '',
      files: new Map(),
      due: new Map(),
      seeded: Promise.resolve(),
      watcher: watchTree(path, (file) => {
        if (typeof file === 'string' && /^\.git(?:\/|$)/.test(file)) return;
        clearTimeout(w.debounce);
        w.debounce = setTimeout(() => {
          void sweep(w);
        }, DEBOUNCE_MS);
      }),
    };
    watches.set(path, w);
    w.seeded = sweep(w, true);
  };

  /**
   * For a reader that shows the diffs (the changes list, one file): waits for the repo's first
   * sweep, then makes every diff still due, so it never sees a file listed without its diff. A
   * later sweep still in `git status` is not waited for: the files keep the last sweep's diffs.
   */
  const settleDiffs = async (path: string) => {
    const w = watches.get(path);
    if (!w) return;
    await w.seeded;
    await drain(w);
  };

  /** Each open session's repos as `tellRepos` last saw them (`repoStamp`). */
  const repoStamps = new Map<string, string>();
  /** A session's repos: each path and pinned sha, whether the folder is there and git reads it. */
  const repoStamp = (session: Session) =>
    session.repos
      .map((r) => {
        const state = isCheckout(r.path) ? (watches.get(r.path)?.trouble ?? '') : 'gone';
        return `${r.path}@${r.sha} ${state}`;
      })
      .join('|');
  /**
   * SSE `repos` {s}: a repo's folder of session `s` went or came back, or the session points at
   * another checkout now. What the page read from them (the changes, a ❓'s preview, a tree whose
   * code could not be read) is read again.
   */
  const tellRepos = (open: readonly [string, Session][]) => {
    for (const [s, session] of open) {
      const stamp = repoStamp(session);
      const was = repoStamps.get(s);
      repoStamps.set(s, stamp);
      if (was !== undefined && was !== stamp) emit('repos', { s });
    }
  };

  /** The open sessions nobody watches, as the page last heard. */
  let alone = new Set<string>();
  /** A session's watch went (for a while: watching.ts) or came back: the page reads the sessions again. */
  const tellWatches = () => {
    const now = new Set(
      [...sessions].flatMap(([s, x]) => (!x.closed && unwatched(root, s) ? [s] : [])),
    );
    for (const s of now.symmetricDifference(alone)) emit('fs', { path: `${s}/session.json` });
    alone = now;
  };

  /** The sessions with a page message that waits for the guard. */
  const waits = new Set<string>();
  /** The checks under way of what waits, by session: one at a time, so the order stays. */
  const releases = new Map<string, Promise<void>>();
  const recheckMs = opts.recheckMs ?? MS_PER_MINUTE;
  /**
   * By session, the waiting message that failed last: when, and how often while the guard could read
   * another text. ponytail: in memory, so a restart counts from 0 again.
   */
  const failures = new Map<string, { id: string; n: number; at: number }>();
  const mayRelease = (s: string) =>
    !releases.has(s) &&
    existsSync(sessionFile(root, s)) &&
    !isClosed(root, s) &&
    Date.now() - (failures.get(s)?.at ?? 0) >= recheckMs &&
    mayAskAgain(root, recheckMs, judgeIsOff(root, s));
  /**
   * Whether waiting message `id`, which just failed, is given up: the guard read a harmless line right
   * after it failed, MAX_TRIES times, each `recheckMs` after the last. An outage alone counts nothing.
   */
  const givenUp = async (s: string, id: string): Promise<boolean> => {
    const last = failures.get(s);
    const was = last?.id === id ? last : { n: 0, at: 0 };
    // A usage limit can be one model's, and the harmless line is read by another.
    if (Date.now() - was.at < recheckMs || outageOf(root)?.kind === 'limit') return false;
    const judge = !judgeIsOff(root, s);
    const [other] = await guardTexts('in', [HARMLESS], defaultDeps(root), { judge });
    const n = was.n + (other && !other.failed ? 1 : 0);
    failures.set(s, { id, n, at: Date.now() });
    if (n < MAX_TRIES) return false;
    failures.delete(s);
    return true;
  };
  /**
   * Settles waiting line `line` of `s` with `entry`, under the session's lock, unless a line has
   * settled it already. An answer in words whose question was decided meanwhile is `dropped`
   * instead; without `entry` only that is done.
   */
  const settle = (
    s: string,
    line: Record<string, unknown>,
    entry?: { kind: string; [field: string]: unknown },
  ) => {
    inSession(root, s, () => {
      if (isClosed(root, s) || !waitingOf(root, s).some((x) => x.line.id === line.id)) return;
      const { source, device, run, pane, q } = line;
      const what = isDecided(root, s, line) ? { kind: CHAT_KIND.DROPPED, run, pane, q } : entry;
      if (!what) return;
      const who = { from: FROM.USER, source, ...(device === undefined ? {} : { device }) };
      userChat(root, s, { ...who, ...what, waited: line.id });
    });
  };
  const dropDecided = (s: string) => {
    for (const { line } of waitingOf(root, s)) if (isDecided(root, s, line)) settle(s, line);
  };
  /**
   * Checks what waits in `s`, in order, up to the first the guard still can't read and does not give
   * up; each goes into the chat (`settle`).
   */
  const releaseAll = async (s: string) => {
    for (const { line, text } of waitingOf(root, s)) {
      if (isDecided(root, s, line)) {
        settle(s, line);
        continue;
      }
      const { quote, pane, q } = line;
      const about = q === undefined ? (quote === undefined ? {} : { quote }) : { pane, q };
      const guarded = await guard(root, s, 'in', 'page', [text], true);
      const r = guarded.results[0];
      if (!r || r.failed) {
        if (!(await givenUp(s, line.id))) return;
        settle(s, line, { kind: CHAT_KIND.HELD, failed: true, run: line.run, ...about });
        continue;
      }
      const passed =
        q === undefined
          ? { kind: CHAT_KIND.TEXT, text: r.text }
          : { kind: CHAT_KIND.DECISION, other: r.text };
      settle(
        s,
        line,
        r.ok
          ? { ...passed, guard: guarded.run, ...about }
          : { kind: CHAT_KIND.HELD, run: guarded.run },
      );
    }
    if (!waitingOf(root, s).length) waits.delete(s);
  };
  const release = (s: string): Promise<void> => {
    const now =
      releases.get(s) ??
      releaseAll(s)
        .catch((err: unknown) => {
          console.error(`waiting messages of ${s}: ${message(err)}`);
        })
        .finally(() => {
          releases.delete(s);
        });
    releases.set(s, now);
    return now;
  };

  /** What stops the guard, as the page last heard: it came, changed, or is over. */
  let down = '';
  const tellOutage = () => {
    const now = JSON.stringify(blocked(root, false)) ?? '';
    if (now !== down) emit('fs', { path: 'guard' });
    down = now;
  };

  /**
   * Watches the repos of open sessions only, and ends the watch of a repo no open session uses
   *: a closed session's repos were watched and swept (git, synchronously) at every start,
   * which made the start slower with each session in the root. A session closing or reopening
   * comes through `load`, so its watches follow. Every poll runs it too, so a repo
   * whose folder went is watched again once it is back, and the page hears both (`tellRepos`).
   */
  const syncWatches = () => {
    const open = [...sessions].filter(([, x]) => !x.closed);
    const wanted = new Set(open.flatMap(([, x]) => x.repos.map((r) => r.path)));
    for (const w of watches.values()) {
      if (!wanted.has(w.path)) unwatch(w);
      else if (!isCheckout(w.path)) repoGone(w);
    }
    for (const path of wanted) watchRepo(path);
    tellRepos(open);
  };

  const load = (s: string): Session | undefined => {
    try {
      const session = loadSession(root, s);
      sessions.set(s, session);
      return session;
    } catch {
      sessions.delete(s);
      liveNow.forget(s);
      return undefined;
    } finally {
      syncWatches();
    }
  };

  /** Running records, by `<s>/runs/<id>.json`, the poll checks, so a lost run reaches the page. */
  const running = new Map<string, Run>();
  const track = (path: string) => {
    try {
      const run = loadRun(join(root, path));
      if (run.state === RUN_STATE.RUNNING) running.set(path, run);
      else running.delete(path);
    } catch {
      running.delete(path);
    }
  };

  /** What each session.json says of `closed` (scanRoot's), and the sessions closed at the last scan. */
  const closedBy: ClosedCache = new Map();
  const closedNow = () => new Set([...closedBy].flatMap(([s, c]) => (c.closed ? [s] : [])));
  let snapshot = scanRoot(root, closedBy);
  let shut = closedNow();
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * SSE `fs` {path} for every file or window dir under <root> that changed, appeared or left
   * (`gone`). A session that closed or reopened since the last scan sends only its session.json's:
   * its other files leave the scan, or come back to it, without an event each (the page shows no
   * closed session, and that one event makes it read the session list again).
   */
  const rescan = () => {
    const next = scanRoot(root, closedBy);
    const nowShut = closedNow();
    const turned = new Set([
      ...[...nowShut].filter((s) => !shut.has(s) && snapshot.has(s)),
      ...[...shut].filter((s) => !nowShut.has(s) && next.has(s)),
    ]);
    shut = nowShut;
    const heard = (path: string) => {
      const [s = '', file] = path.split('/');
      return file === undefined || file === 'session.json' || !turned.has(s);
    };
    const changed = [...next]
      .filter(([p, key]) => snapshot.get(p) !== key && heard(p))
      .map(([p]) => p);
    const gone = [...snapshot.keys()].filter((p) => !next.has(p) && heard(p));
    snapshot = next;
    for (const path of changed) emit('fs', { path });
    for (const path of gone) emit('fs', { path, gone: true });
    for (const path of [...changed, ...gone]) {
      const m = /^([a-z0-9-]+)\/session\.json$/.exec(path);
      if (m?.[1]) load(m[1]);
      if (RUN_PATH.test(path)) {
        track(path);
        tellPhones(path.split('/')[0] ?? '');
      }
    }
    // Phone mode's files are root files, which scanRoot leaves out: every rescan reads them.
    void syncPhone();
    opts.onRescan?.();
  };
  /** A running record that is lost by now: the page refetches it and sees that. */
  const sweepRuns = () => {
    for (const [path, run] of running) {
      if (isGoing(run)) continue;
      running.delete(path);
      emit('fs', { path });
      tellPhones(path.split('/')[0] ?? '');
    }
  };
  const rootWatcher = watchTree(root, (file) => {
    // The store's clone (a save writes thousands of files there) and phone mode's certificates:
    // scanRoot never looks in them, so their events start no rescan.
    const parts = typeof file === 'string' ? file.split(/[\\/]/) : [];
    if (NOT_SESSIONS.has(parts[0] ?? '')) return;
    scanTimer ??= setTimeout(() => {
      scanTimer = undefined;
      rescan();
    }, FS_COALESCE_MS);
  });
  for (const s of sessionIds(root)) load(s);
  // A step that goes on since before a restart.
  for (const path of snapshot.keys()) if (RUN_PATH.test(path)) track(path);
  const poll = setInterval(() => {
    rescan();
    sweepRuns();
    syncWatches();
    tellWatches();
    tellOutage();
    for (const s of waits)
      if (mayRelease(s)) void release(s);
      else if (existsSync(sessionFile(root, s))) dropDecided(s);
    // A repo whose sweep still runs (a slow `git status`) is skipped: one sweep per repo at a time.
    for (const w of watches.values()) if (!w.busy) void sweep(w);
  }, pollMs);
  for (const s of sessionIds(root)) if (waitingOf(root, s).length) waits.add(s);
  let looking = false;
  const strangers = new Set<string>();
  const requests = setInterval(() => {
    if (looking) return;
    looking = true;
    const linesOf = (s: string) => chatLines(root, s);
    void lookAtRequests(new Map(sessions), linesOf, strangers, (s, news) => {
      if (isClosed(root, s)) return;
      tellRequest(root, s, news);
      load(s); // the next look goes by what is on record now
    })
      .catch((err: unknown) => {
        console.error(`requests: ${message(err)}`);
      })
      .finally(() => {
        looking = false;
      });
  }, opts.requestMs ?? MS_PER_MINUTE);
  // A named event, not an SSE comment: EventSource never shows comments to the page, which treats
  // about 12 s without any event as a dropped connection.
  const heartbeat = setInterval(() => {
    push(encoder.encode('event: ping\ndata: {}\n\n'));
  }, opts.heartbeatMs ?? HEARTBEAT_MS);

  /**
   * The requests that came in on the LAN listener, each with its paired device and the origin it
   * was reached on (`https://<host>:<lan port>`): GET / is the phone's view (no token), `events`
   * ties the stream to the device (closed on a revoke, hearing only the bell's events), and
   * `MAY_READ` and `MAY` say what it may read and POST.
   */
  const lanCaller = new WeakMap<Request, { device: Device; origin: string }>();
  /** The agent part's requests, each let in by its signature (`agentFetch`), and their bodies. */
  const agentCalls = new WeakMap<Request, ArrayBuffer>();
  type Caller =
    | { kind: typeof CALLER.PAGE | typeof CALLER.AGENT }
    | { kind: typeof CALLER.DEVICE; device: Device; origin: string };
  /** Who sent `req` (`CALLER`), past its listener's gate: a device on the LAN's, the agent part, else the page. */
  const callerOf = (req: Request): Caller => {
    const lan = lanCaller.get(req);
    if (lan) return { kind: CALLER.DEVICE, ...lan };
    return { kind: agentCalls.has(req) ? CALLER.AGENT : CALLER.PAGE };
  };
  /** The 403 for a POST its caller may not make (`MAY`), or null. */
  const refuse = (caller: Caller, action: PostAction): Response | null => {
    const why = refusal(caller.kind, action);
    return why === null ? null : fail(HTTP.FORBIDDEN, why);
  };

  /** `{device: {id, name}}` for what a device wrote (a chat line, an ask record), else nothing. */
  const byDevice = (caller: Caller): { device?: DeviceRef } =>
    caller.kind === CALLER.DEVICE
      ? { device: { id: caller.device.id, name: caller.device.name } }
      : {};

  /** An HTML file of this folder, read on each load (an edit shows on reload), or a placeholder. */
  const html = (name: string, fill: (text: string) => string = (text) => text) => {
    const file = join(import.meta.dir, name);
    return new Response(
      existsSync(file)
        ? fill(readFileSync(file, 'utf8'))
        : `<!doctype html><title>tree web</title><p>${name} is not built yet.</p>\n`,
      { headers: { ...HTML_HEADERS } },
    );
  };
  /**
   * A tag of page.html the server fills in (`PAGE_META`), exactly as Prettier writes
   * it there (` />`): only that text is replaced.
   */
  const meta = (name: string, value: string) => `<meta name="${name}" content="${value}" />`;
  /** The Jira links' setting for the page, '' with none; settings that don't read turn them off. */
  const jiraMeta = () => {
    try {
      const jira = jiraOf(readConfig(root));
      return jira ? Bun.escapeHTML(JSON.stringify(jira)) : '';
    } catch (err) {
      console.error(`Jira links are off: ${message(err)}`);
      return '';
    }
  };
  /**
   * The page, on the local listener only, with the token, the profile it belongs to, its Jira links and
   * the command of the app's own program (launcher.ts).
   */
  const page = () => {
    const res = html('page.html', (text) =>
      text
        .replace(meta(PAGE_META.TOKEN, ''), meta(PAGE_META.TOKEN, token))
        .replace(meta(PAGE_META.EVENTS, ''), meta(PAGE_META.EVENTS, sub.events))
        .replace(meta(PAGE_META.PROFILE, ''), meta(PAGE_META.PROFILE, profile))
        .replace(meta(PAGE_META.JIRA, ''), () => meta(PAGE_META.JIRA, jiraMeta()))
        .replace(meta(PAGE_META.CLI, ''), () =>
          meta(PAGE_META.CLI, Bun.escapeHTML(appCommand(root))),
        ),
    );
    res.headers.set('Set-Cookie', `${sub.name}=${sub.value}; HttpOnly; SameSite=Strict; Path=/`);
    return res;
  };
  /** A paired device's own view: the bell, and no token (`MAY` knows a device by its cookie). */
  const phonePage = () => html('phone.html');

  /**
   * page.ts or phone.ts bundled for the browser on each load, as the HTML is read on each load: no
   * restart after an edit.
   */
  const bundle = async (name: 'page.ts' | 'phone.ts') => {
    try {
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, name)],
        target: 'browser',
      });
      const js = await built.outputs[0]?.text();
      if (js === undefined) return fail(HTTP.INTERNAL_SERVER_ERROR, `${name} built nothing`);
      return new Response(js, {
        headers: {
          ...HEADERS,
          'Content-Type': 'text/javascript; charset=utf-8',
        },
      });
    } catch (err) {
      return fail(HTTP.INTERNAL_SERVER_ERROR, `${name} does not build: ${String(err)}`);
    }
  };

  const events = (req: Request, srv: { timeout: (req: Request, seconds: number) => void }) => {
    srv.timeout(req, 0);
    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    const drop = () => {
      if (!ctrl) return;
      clients.delete(ctrl);
      deviceStreams.delete(ctrl);
    };
    const device = lanCaller.get(req)?.device.id;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
        clients.add(c);
        if (device) deviceStreams.set(c, device);
        c.enqueue(encoder.encode('retry: 1000\n\n'));
      },
      cancel: drop,
    });
    req.signal.addEventListener('abort', drop);
    return new Response(stream, {
      headers: { ...HEADERS, 'Content-Type': 'text/event-stream' },
    });
  };

  const listSessions = () =>
    sessionIds(root).flatMap((s) => {
      const session = sessions.get(s) ?? load(s);
      if (!session || session.closed) return [];
      const chatFile = join(root, s, CHAT_FILE);
      const text = existsSync(chatFile) ? readFileSync(chatFile, 'utf8') : '';
      // A line still being written has no `\n` yet and is not counted.
      const lines = text.split('\n').slice(0, -1);
      const st = statSync(chatFile, { throwIfNoEntry: false }) ?? statSync(sessionFile(root, s));
      // The page shows each step's command; a secret in one stays in session.json, where the step
      // needs it, but never reaches the page.
      const steps = Object.fromEntries(
        Object.entries(session.steps).map(([name, d]) => [name, { ...d, cmd: redactFast(d.cmd) }]),
      );
      let pending = 0;
      try {
        pending = pendingOf(s).count;
      } catch {
        // A session that can't be read yet counts nothing.
      }
      return [
        {
          id: s,
          ...session,
          repos: session.repos.map((r) => (isCheckout(r.path) ? r : { ...r, gone: true })),
          steps,
          chat: lines.length,
          entries: chatEntryCount(lines),
          pending,
          last: new Date(st.mtimeMs).toISOString(),
          unwatched: unwatched(root, s),
          blocked: blockedOf(root, session),
        },
      ];
    });
  /**
   * GET /api/sessions for a paired device: what its bell view reads, each open session's id and
   * pending count, whether nobody watches it, and its line; never its repos, steps, title or chat.
   */
  const bellSessions = () =>
    listSessions().map(({ id, pending, unwatched: alone, blocked: down }) => ({
      id,
      pending,
      ...(alone ? { unwatched: true } : {}),
      ...(down ? { blocked: { title: down.title, why: down.why } } : {}),
      ...phoneLine(id),
    }));

  /**
   * What waits on the user, cached until a tree pane, an ask or the chat changes, a repo does (its
   * pinned sha, its folder gone or back), or the first approval expires (that changes no file).
   */
  const pendingCache = new Map<string, { key: string; value: ReturnType<typeof pendingItems> }>();
  const pendingOf = (s: string) => {
    const session = sessions.get(s) ?? load(s);
    const at = (rel: string) => statSync(join(root, s, rel), { throwIfNoEntry: false });
    const key = [
      ...windowDirs(root, s).flatMap((w) =>
        panesOf(root, s, w.id)
          .filter((p) => p.kind === PANE_KIND.TREE)
          .map((p) => `${p.path}@${String(p.mtime)}`),
      ),
      `asks@${String(at('asks')?.mtimeMs ?? 0)}`,
      `chat@${String(at(CHAT_FILE)?.size ?? 0)}`,
      session ? repoStamp(session) : '',
    ].join('|');
    const hit = pendingCache.get(s);
    if (hit?.key === key && !(hit.value.next !== undefined && Date.now() >= hit.value.next))
      return hit.value;
    const value = pendingItems(root, s);
    pendingCache.set(s, { key, value });
    return value;
  };

  /**
   * One question's per-option previews, cached until its pane or a pinned sha changes; not one read
   * in another checkout, which says so only while the repo's own folder is gone, nor one with a
   * problem, which may be a git that failed for a moment.
   */
  const previews = new Map<string, { key: string; value: ReturnType<typeof previewQuestion> }>();
  const previewView = (s: string, session: Session, url: URL) => {
    const pane = url.searchParams.get('pane') ?? '';
    const q = url.searchParams.get('q') ?? '';
    if (!PANE_PATH.exec(pane)?.[1] || kindOf(pane) !== PANE_KIND.TREE || !QUESTION_ID.test(q))
      return fail(HTTP.BAD_REQUEST, 'preview needs pane=<window>/<n>-<name>.tree.json and q=q<n>');
    const st = statSync(join(root, s, pane), { throwIfNoEntry: false });
    if (!st?.isFile()) return fail(HTTP.NOT_FOUND, `no pane ${pane}`);
    const id = `${s}/${pane}#${q}`;
    const key = `${String(st.mtimeMs)}:${session.repos.map((r) => r.sha).join(',')}`;
    const hit = previews.get(id);
    if (hit?.key === key) return respond(HTTP.OK, hit.value);
    try {
      const value = previewQuestion(root, s, pane, q);
      if (!value.elsewhere.length && !value.options.some((o) => o.problem))
        previews.set(id, { key, value });
      return respond(HTTP.OK, value);
    } catch (err) {
      return fail(err instanceof FolderGoneError ? HTTP.GONE : HTTP.NOT_FOUND, message(err));
    }
  };

  /**
   * A tree pane's HTML and its problems. A tree whose locations or content rules failed still draws;
   * one not in a tree's shape shows only its problems. `gone`: the code it cites could not be read
   * (checkout.ts `codeAt`), so it is drawn without it, beside what to do.
   */
  const treeView = (s: string, session: Session, file: string) => {
    const draw = (tree: Tree | undefined) => (tree ? renderHtml(tree, linksOf(session)) : '');
    let input: unknown;
    try {
      input = JSON.parse(readFileSync(file, 'utf8'));
      const v = validate(input, codeAt(root, s, session, show).repos);
      return {
        html: draw(v.ok ? v.tree : drawable(v.tree)),
        problems: v.problems,
        gone: false,
      };
    } catch (err) {
      const gone = err instanceof FolderGoneError;
      return {
        html: gone ? draw(drawable(input)) : '',
        problems: [message(err)],
        gone,
      };
    }
  };

  const paneView = (s: string, session: Session, pane: string, url: URL) => {
    if (!PANE_PATH.exec(pane)?.[1]) return fail(HTTP.BAD_REQUEST, 'bad pane path');
    const file = join(root, s, pane);
    const st = statSync(file, { throwIfNoEntry: false });
    const kind = kindOf(pane);
    if (!st?.isFile() || !kind) return fail(HTTP.NOT_FOUND, `no pane ${pane}`);
    const head = { kind, path: pane, mtime: st.mtimeMs };
    if (kind === PANE_KIND.MD)
      return respond(HTTP.OK, {
        ...head,
        html: markdownHtml(readFileSync(file, 'utf8')),
      });
    if (kind === PANE_KIND.LOG) {
      const from = count(url, 'from');
      if (from === null) return fail(HTTP.BAD_REQUEST, 'from is a byte offset');
      const gen = url.searchParams.get('gen');
      if (gen !== null && !LOG_GEN.test(gen))
        return fail(HTTP.BAD_REQUEST, 'gen is the gen of an earlier read');
      return respond(HTTP.OK, { ...head, ...readLog(file, from, gen) });
    }
    // Rendered again when the file or a pinned sha changes.
    const key = `${String(st.mtimeMs)}:${session.repos.map((r) => r.sha).join(',')}`;
    const kept = trees.get(file);
    const view = kept?.key === key ? { ...kept, gone: false } : treeView(s, session, file);
    // One whose code could not be read is checked again on the next read: the folder may be back.
    if (!view.gone) trees.set(file, { key, html: view.html, problems: view.problems });
    return respond(HTTP.OK, {
      ...head,
      html: view.html,
      problems: view.problems,
    });
  };

  /**
   * GET chat: the entries from line `from` on. A line whose record isn't here (`recordOf`) has
   * `record: false`, so the page draws it without asking for one (no 404): in a resumed session a
   * held message's guard record, which a save leaves out, and a run or an approval the resume
   * held, which is then `resume_held` too (`heldOnResume`).
   */
  const chatView = (s: string, url: URL) => {
    /** Read once, and only when a record is missing: it opens every run record. */
    let held: ReadonlySet<string> | undefined;
    const from = count(url, 'from');
    if (from === null) return fail(HTTP.BAD_REQUEST, 'from is a line number');
    const file = join(root, s, CHAT_FILE);
    // A line still being written has no `\n` yet and waits for the next read.
    const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1) : [];
    const entries = lines.slice(from).flatMap((l) => {
      try {
        const e: unknown = JSON.parse(l);
        if (!isObject(e)) return [];
        // Claude's lines are markdown (raw HTML escaped, unsafe links dropped); the user's stay as
        // typed, their code drawn by the page.
        if (e.from === 'claude' && e.kind === 'text' && typeof e.text === 'string')
          return [{ ...e, html: markdownHtml(e.text) }];
        const path = recordOf(e);
        if (path === undefined || existsSync(join(root, s, path))) return [e];
        held ??= heldOnResume(root, s);
        return [
          {
            ...e,
            record: false,
            ...(held.has(path) ? { resume_held: true } : {}),
          },
        ];
      } catch {
        return [];
      }
    });
    return respond(HTTP.OK, { entries, next: lines.length });
  };

  /** A run record as the page sees it, with `needs_summary`, and `summary_html` once summarized. */
  const readRun = (s: string, id: string) => {
    try {
      const run = asSeen(loadRun(runFile(root, s, id)));
      if (run.state === RUN_STATE.RUNNING) running.set(`${s}/runs/${id}.json`, run);
      const shown = { ...run, needs_summary: needsSummary(run) };
      return run.summary ? { ...shown, summary_html: markdownHtml(run.summary.text) } : shown;
    } catch {
      return null;
    }
  };
  const runList = (s: string) => {
    const dir = join(root, s, 'runs');
    const ids = existsSync(dir)
      ? readdirSync(dir)
          .map((f) => f.replace(/\.json$/, ''))
          .filter((id) => RUN_ID.test(id))
          .sort()
      : [];
    return ids.flatMap((id) => readRun(s, id) ?? []);
  };

  /**
   * A session image, by its content name only: the type from the name (checked by its bytes when
   * saved), inert if opened on its own (CSP sandbox), and cached for good on the local page. A
   * device reads one only while an open approval shows it (`MAY_READ`), so its copy is never
   * stored (`no-store`): no cache on the phone outlives the approval.
   */
  const assetView = (s: string, name: string, device: boolean) => {
    const kind = ASSET_NAME.exec(name)?.[1];
    if (!isOneOf(IMAGE_KINDS, kind)) return fail(HTTP.BAD_REQUEST, 'bad image name');
    const file = join(root, s, 'assets', name);
    if (!existsSync(file)) return fail(HTTP.NOT_FOUND, `no image ${name}`);
    return new Response(Bun.file(file), {
      headers: {
        ...HEADERS,
        'Content-Type': IMAGE_TYPES[kind],
        'Cache-Control': device ? 'no-store' : 'private, max-age=31536000, immutable',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    });
  };

  /**
   * Which of the hex strings in `q` are commits of a session repo: `{<hex>: {repo, sha}}`, the
   * others left out. The page links a sha in text only when it is one (no false links). A repo
   * whose folder is gone is asked in another checkout (checkout.ts `codeFolder`), or left out.
   * ponytail: `git cat-file` per call, no cache; it answers in milliseconds.
   */
  const commitsView = (session: Session, url: URL) => {
    const q = [...new Set((url.searchParams.get('q') ?? '').split(',').filter(Boolean))];
    if (!q.length || q.length > MAX_SHAS || !q.every((x) => SHA_HEX.test(x)))
      return fail(
        HTTP.BAD_REQUEST,
        `q is 1 to ${String(MAX_SHAS)} hex strings of 7 to 40, comma-separated`,
      );
    const found: Record<string, { repo: string; sha: string }> = {};
    for (const r of session.repos) {
      const todo = q.filter((x) => !found[x]);
      if (!todo.length) break;
      const folder = codeFolder(root, r);
      if (folder === undefined) continue;
      const check = ['cat-file', '--batch-check=%(objectname) %(objecttype)'];
      const lines = git(folder, check, `${todo.join('\n')}\n`).out.split('\n');
      todo.forEach((x, i) => {
        const m = /^([0-9a-f]{40}) commit$/.exec(lines[i] ?? '');
        if (m?.[1]) found[x] = { repo: r.name, sha: m[1] };
      });
    }
    return respond(HTTP.OK, found);
  };

  /** Why `at.repo` has nothing to show in `view` (reponotes.ts). */
  const emptyNotes = async (
    at: { root: string; s: string; repo: Repo },
    view: 'HEAD' | 'mr',
  ): Promise<PageNote[]> => {
    const run = (cwd: string, args: string[]) => runGit(args, { cwd, env: GIT_ENV });
    try {
      const against = baseOf(at.repo, 'mr');
      const { rev, branch = '' } = 'problem' in against ? {} : against;
      return await whyEmpty(run, at, view, rev === undefined ? undefined : { rev, branch });
    } catch (err) {
      // `failed` says so on the page. Logged too: a git that failed once looks like "nothing" there.
      console.error(`changes of ${at.s}, ${at.repo.name}: ${message(err)}`);
      return [];
    }
  };

  /**
   * GET changes: the files of the repos that are there, and `gone` {repos, text} (what to do,
   * checkout.ts `goneText`) when a repo's folder is not; one file of such a repo is 410 with that
   * text. One git can't read is in `failed`. With `why`, instead of the files: a sentence on each
   * repo that has none in that view (reponotes.ts `whyEmpty`).
   */
  const changesView = async (s: string, session: Session, url: URL) => {
    const base = url.searchParams.get('base') ?? 'HEAD';
    if (base !== 'HEAD' && base !== 'mr') return fail(HTTP.BAD_REQUEST, 'base is HEAD or mr');
    const context = url.searchParams.get('context');
    if (context !== null && context !== 'full')
      return fail(HTTP.BAD_REQUEST, 'context is full (or left out)');
    const repoName = url.searchParams.get('repo');
    const path = url.searchParams.get('path');
    if (repoName === null && path === null) {
      if (context !== null)
        return fail(HTTP.BAD_REQUEST, 'context=full is for one file (repo and path)');
      const here = session.repos.filter((r) => isCheckout(r.path));
      const text = goneText(root, s, session);
      const repos = session.repos.filter((r) => !here.includes(r)).map((r) => r.name);
      const missing = text === null ? {} : { gone: { repos, text } };
      if (url.searchParams.has('why')) {
        const notes = await Promise.all(here.map((repo) => emptyNotes({ root, s, repo }, base)));
        return respond(HTTP.OK, { notes: notes.flat() });
      }
      if (base === 'mr') {
        const { no_base, failed, ...out } = changesFromGit({ ...session, repos: here }, 'mr');
        return respond(HTTP.OK, {
          ...out,
          ...(no_base && { no_base: no_base.map((x) => forPage(s, x)) }),
          ...(failed && { failed: failed.map((x) => forPage(s, x)) }),
          ...missing,
        });
      }
      await Promise.all(here.map((r) => settleDiffs(r.path)));
      // Of the repos there now: a watch outlives its folder until the next poll.
      const files = here
        .flatMap((r) =>
          [...(watches.get(r.path)?.files ?? [])].map(([p, f]) => ({
            r,
            p,
            f,
          })),
        )
        .sort((x, y) => x.f.seq - y.f.seq)
        .map(({ r, p, f }) => ({
          repo: r.name,
          path: p,
          state: f.track.state,
          add: f.diff.add,
          del: f.diff.del,
          hunks: f.diff.hunks.length,
          ...(f.commit ? { commit: f.commit } : {}),
          ...gone(f),
        }));
      const failed = here.flatMap((r) => {
        const said = watches.get(r.path)?.trouble;
        return said === undefined ? [] : [forPage(s, troubleOf(r, said))];
      });
      return respond(HTTP.OK, { base, files, ...(failed.length && { failed }), ...missing });
    }
    const repo = session.repos.find((r) => r.name === repoName);
    if (!repo || path === null || !REL_PATH.test(path))
      return fail(HTTP.BAD_REQUEST, 'repo is one of the session repos and path is relative to it');
    try {
      needFolders(root, s, session, [repo]);
    } catch (err) {
      return fail(HTTP.GONE, message(err));
    }
    // HEAD: a file the watcher tracks, with its state; its hunks come from the watcher's last sweep
    // unless the whole file is asked for as context, which the watcher does not keep.
    if (base === 'HEAD') await settleDiffs(repo.path);
    const f = base === 'HEAD' ? watches.get(repo.path)?.files.get(path) : undefined;
    if (base === 'HEAD' && !f) return fail(HTTP.NOT_FOUND, `${path} has no change`);
    if (f && context === null) {
      return respond(HTTP.OK, {
        repo: repo.name,
        path,
        state: f.track.state,
        add: f.diff.add,
        del: f.diff.del,
        hunks: f.diff.hunks,
        ...(f.commit ? { commit: f.commit } : {}),
        ...gone(f),
      });
    }
    // From git, now: only a path git lists as changed, so an ignored file is never read. These git
    // calls (and the merge-base list's) stay synchronous: the reply needs them, once per request.
    const against = baseOf(repo, base);
    if ('problem' in against) return fail(HTTP.NOT_FOUND, against.problem.text);
    const { rev, branch } = against;
    const hit = changedPaths(repo.path, rev).find(([p]) => p === path);
    const lines = context === null ? CONTEXT : FULL_CONTEXT;
    const text = hit ? diffText(repo.path, rev, path, hit[1], lines) : '';
    if (!text)
      return fail(HTTP.NOT_FOUND, `${path} has no change against ${branch ?? 'the last commit'}`);
    const d = parseUnifiedDiff(text);
    return respond(HTTP.OK, {
      repo: repo.name,
      path,
      // A committed file has no diff, so it never gets here.
      state: f?.track.state ?? 'changed',
      add: d.add,
      del: d.del,
      hunks: d.hunks,
      ...deletedAt(repo.path, path),
    });
  };

  /** A POST's body as a JSON object of at most MAX_BODY bytes, or the error response. */
  const readBody = async (req: Request): Promise<Record<string, unknown> | Response> => {
    if (Number(req.headers.get('content-length') ?? '0') > MAX_BODY)
      return fail(HTTP.PAYLOAD_TOO_LARGE, `the body is over ${String(MAX_BODY)} bytes`);
    const raw = await bodyUpTo(req, MAX_BODY);
    if (!raw) return fail(HTTP.PAYLOAD_TOO_LARGE, `the body is over ${String(MAX_BODY)} bytes`);
    try {
      const value: unknown = JSON.parse(new TextDecoder().decode(raw));
      if (!isObject(value) || Array.isArray(value)) throw new Error();
      return value;
    } catch {
      return fail(HTTP.BAD_REQUEST, 'the body is not a JSON object');
    }
  };

  const event = async (
    req: Request,
    s: string,
    session: Session,
    srv: { timeout: (req: Request, seconds: number) => void },
    caller: Caller,
  ) => {
    // Nobody watches a closed session: a message there would wait unread, as on fe-27.
    if (session.closed)
      return fail(HTTP.CONFLICT, `session ${s} is closed: tw brief ${s} says how to reopen it`);
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const action = eventAction(body);
    const refused = action && refuse(caller, action);
    if (refused) return refused;
    /** Who wrote the line: the page, or a device, whose POST counts as the page's and names it. */
    const who = { source: SOURCE.PAGE, ...byDevice(caller) };
    /**
     * Text from the page into the agent (a message, an answer in words): guarded first; the judge
     * takes seconds, and the request waits. Held: the agent learns that a message was held, never
     * what it said; the page gets the reason (the judge's own words) for the user who typed it.
     * One the guard can't check now waits instead (waiting.ts), and so does one sent while an earlier
     * one still does: its line then has `about`, a message's quote or the question it answers.
     */
    const guardIn = async (
      text: string,
      about: { quote?: { pane: string; node: string } } | { pane: string; q: string },
    ) => {
      srv.timeout(req, GUARD_WAIT_S);
      const guarded = await guard(root, s, 'in', 'page', [text]);
      const r = guarded.results[0];
      if (r?.ok && waits.has(s)) await release(s);
      if (r?.ok ? waits.has(s) : r?.failed) {
        const line = {
          from: FROM.USER,
          ...who,
          kind: CHAT_KIND.WAITING,
          run: guarded.run,
          ...about,
        };
        const sent = userChat(root, s, line);
        waits.add(s);
        return respond(HTTP.OK, { ok: true, ...sent, waiting: true, run: guarded.run });
      }
      if (r?.ok) return { text: r.text, run: guarded.run };
      const held = userChat(root, s, {
        from: 'user',
        ...who,
        kind: 'held',
        run: guarded.run,
      });
      return respond(HTTP.OK, {
        ok: true,
        ...held,
        held: true,
        run: guarded.run,
        reason: r?.reason,
      });
    };
    if (body.kind === 'text') {
      const { text, quote } = body;
      if (typeof text !== 'string' || !text.trim()) return fail(HTTP.BAD_REQUEST, 'text is empty');
      let q: { pane: string; node: string } | undefined;
      if (quote !== undefined) {
        const pane = field(quote, 'pane');
        const node = field(quote, 'node');
        if (
          typeof pane !== 'string' ||
          !PANE_PATH.exec(pane)?.[1] ||
          typeof node !== 'string' ||
          !SLUG.test(node)
        )
          return fail(HTTP.BAD_REQUEST, 'quote is {pane: <window>/<pane file>, node: <node id>}');
        q = { pane, node };
      }
      const passed = await guardIn(text, q ? { quote: q } : {});
      if (passed instanceof Response) return passed;
      const line = {
        from: 'user',
        ...who,
        kind: 'text',
        text: passed.text,
        guard: passed.run,
      } as const;
      const sent = userChat(root, s, q ? { ...line, quote: q } : line);
      return respond(HTTP.OK, { ok: true, ...sent, run: passed.run });
    }
    if (body.kind === 'run') {
      const { step } = body;
      if (typeof step !== 'string' || !Object.hasOwn(session.steps, step))
        return fail(
          HTTP.BAD_REQUEST,
          `step is one of: ${Object.keys(session.steps).join(', ') || 'none'}`,
        );
      return respond(HTTP.OK, {
        ok: true,
        ...userChat(root, s, { from: 'user', ...who, kind: 'run', step }),
      });
    }
    if (body.kind === CHAT_KIND.AGAIN) {
      const id = String(body.ask);
      const a = RUN_ID.test(id) ? readAsk(s, id) : null;
      if (!a) return fail(HTTP.BAD_REQUEST, 'again is {ask: <an approval of this session>}');
      const why = toldAgain(s, id) ? 'Claude was told already' : whyNotAgain(root, s, a);
      if (why !== null) return fail(HTTP.CONFLICT, `Not asked again: ${why}`);
      const line = { from: FROM.USER, ...who, kind: CHAT_KIND.AGAIN, ask: id };
      return respond(HTTP.OK, { ok: true, ...userChat(root, s, line) });
    }
    if (body.kind === 'decision') {
      const { pane, q, option, other } = body;
      if (
        typeof pane !== 'string' ||
        !PANE_PATH.exec(pane)?.[1] ||
        kindOf(pane) !== PANE_KIND.TREE ||
        typeof q !== 'string' ||
        !QUESTION_ID.test(q) ||
        (other === undefined) === (option === undefined)
      )
        return fail(
          HTTP.BAD_REQUEST,
          'decision is {pane: <window>/<n>-<name>.tree.json, q: q<n>, and option or other}',
        );
      const file = join(root, s, pane);
      if (!existsSync(file)) return fail(HTTP.NOT_FOUND, `no pane ${pane}`);
      if (other !== undefined) {
        if (typeof other !== 'string' || !other.trim())
          return fail(HTTP.BAD_REQUEST, 'other is the answer, in words');
        let tree: Tree;
        try {
          tree = readTree(file, pane);
        } catch {
          return fail(HTTP.CONFLICT, `${pane} is not a tree yet`);
        }
        const question = tree.questions.find((x) => x.id === q);
        if (!question) return fail(HTTP.NOT_FOUND, `no ${q} in ${pane}`);
        if (question.answer !== undefined) return fail(HTTP.CONFLICT, `${q} is already answered`);
        // An answer in words goes into the agent, guarded like a message, before any queue: the
        // decisions queue is shared, and a judge inside it would hold every decision up. It never
        // changes the tree (Claude does that, or replies) and is never an approval.
        const passed = await guardIn(other, { pane, q });
        if (passed instanceof Response) return passed;
        const line = {
          from: 'user',
          ...who,
          kind: 'decision',
          pane,
          q,
          other: passed.text,
        } as const;
        const sent = userChat(root, s, { ...line, guard: passed.run });
        return respond(HTTP.OK, { ok: true, ...sent, run: passed.run });
      }
      if (typeof option !== 'string' || !SLUG.test(option))
        return fail(HTTP.BAD_REQUEST, 'option is the id of one of its options');
      // One decision at a time: two quick clicks must not both read the same tree.
      // ponytail: a `tw decide` in the terminal on the same pane at the same moment is not queued.
      // No `re`: an option picked on the page is no message Claude answers (`tw watch` delivers it).
      const run = decisions.then(() =>
        decidePane(root, s, pane, q, option, {
          before: {
            from: 'user',
            ...who,
            kind: 'decision',
            id: `m-${runId()}`,
            pane,
            q,
            option,
          },
        }),
      );
      decisions = run.catch(() => undefined);
      // The page keeps this as the run's record, as it would the served one (`readRun`).
      const done = await run;
      return respond(HTTP.OK, { ...done, needs_summary: needsSummary(done) });
    }
    return fail(HTTP.BAD_REQUEST, 'kind is text, run, decision or again');
  };

  // ---- passkeys and approvals: the local page and each paired device sign with their own key ---

  /** The origin the page's WebAuthn calls are made on: an IP address can't be a relying party. */
  const webOrigin = () => `http://localhost:${String(port)}`;
  /**
   * Where a caller's passkey lives and signs: the local page's (RP ID localhost, the page's origin)
   * or a paired device's (its LAN host name and origin).
   */
  const placeOf = (caller: Caller): { rpId: string; origin: string; device?: string } =>
    caller.kind === CALLER.DEVICE
      ? { rpId: phoneHost(), origin: caller.origin, device: caller.device.id }
      : { rpId: RP_ID, origin: webOrigin() };
  /** The caller's own passkey (see `placeOf`), or null. */
  const keyOf = (caller: Caller) => loadPasskey(root, placeOf(caller).device);
  /** The options for `navigator.credentials.get`: `challenge`, to be signed by `key` alone. */
  const signOptions = (key: StoredPasskey, challenge: string) => ({
    challenge,
    rpId: key.rp_id,
    allowCredentials: [{ type: 'public-key', id: key.id }],
    userVerification: 'required',
    timeout: 60_000,
  });
  /**
   * `raw` as an assertion `key` signed over `challenge`, on its RP ID and origin (`expectedFor`),
   * with the user verified; throws why not. An approval and the judge turned off check the same.
   */
  const signedBy = async (key: StoredPasskey, raw: unknown, challenge: string) => {
    const assertion = mustShape('the assertion', raw, ASSERTION_SCHEMA);
    await verifyAssertion(key, assertion, expectedFor(key, challenge, webOrigin()));
    return assertion;
  };
  /** Registration challenges this server made: challenge → when it expires (ms), for which device ('' the local page). */
  const regChallenges = new Map<string, { until: number; device: string }>();
  /** One answer at a time, as with decisions: an approval is recorded once. */
  let answers: Promise<unknown> = Promise.resolve();
  /**
   * The approvals this app asked for, by `<s>/<id>`: their answers are checked against these and never
   * against the files alone. ponytail: kept for the server's life, a few KB each.
   */
  const heldAsks = new Map<string, HeldAsk>();

  const passkeyView = (caller: Caller) => {
    const key = keyOf(caller);
    return respond(
      HTTP.OK,
      key ? { registered: true, created: key.created } : { registered: false },
    );
  };

  /**
   * POST passkey/challenge → the options for `navigator.credentials.create`; POST
   * passkey/register → checks and keeps the passkey, and says so in the chat. One passkey per
   * place, for the caller's own: the local page's on `http://localhost:<port>` (`tw passkey reset`
   * removes it), a device's on its LAN origin with its host name as RP ID (`tw revoke` removes
   * it). The first set up is trusted. `MAY` decides who reaches this (the page, a device).
   */
  const passkeyPost = async (req: Request, s: string, what: string, caller: Caller) => {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const place = placeOf(caller);
    const taken = () =>
      fail(
        HTTP.CONFLICT,
        place.device
          ? 'this device has a passkey already (revoking it on the computer forgets the device and its passkey)'
          : `a passkey is set up already (${appCommand(root)} passkey reset removes it)`,
      );
    if (keyOf(caller)) return taken();
    const now = Date.now();
    for (const [c, made] of regChallenges) if (made.until < now) regChallenges.delete(c);
    if (what === 'challenge') {
      const challenge = newChallenge();
      regChallenges.set(challenge, {
        until: now + REGISTER_CHALLENGE_MS,
        device: place.device ?? '',
      });
      return respond(HTTP.OK, {
        challenge,
        rp: { id: place.rpId, name: 'tree web' },
        user: {
          id: randomBytes(PASSKEY_USER_ID_BYTES).toString('base64url'),
          // The profile in the name, so the Passwords app tells work's passkey from personal's.
          name: `tree-web (${profile})`,
          displayName: `tree web approvals (${profile})`,
        },
        pubKeyCredParams: [{ type: 'public-key', alg: ES256 }],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required',
          residentKey: 'discouraged',
        },
        attestation: 'none',
        timeout: 60_000,
      });
    }
    if (what !== 'register') return fail(HTTP.NOT_FOUND, 'not found');
    const challenge = typeof body.challenge === 'string' ? body.challenge : '';
    // A challenge made for one place sets up nothing for another.
    if (regChallenges.get(challenge)?.device !== (place.device ?? ''))
      return fail(HTTP.BAD_REQUEST, 'that challenge is unknown or expired');
    regChallenges.delete(challenge);
    let key: Passkey;
    try {
      key = await verifyRegistration(mustShape('the registration', body, REGISTRATION_SCHEMA), {
        challenge,
        origin: place.origin,
        rpId: place.rpId,
      });
    } catch (err) {
      return fail(HTTP.BAD_REQUEST, `the passkey was not set up: ${message(err)}`);
    }
    const stored: StoredPasskey = {
      ...key,
      rp_id: place.rpId,
      origin: place.origin,
      ...(place.device ? { device: place.device } : {}),
    };
    // Under the phone lock, as `tw revoke` drops a device's key: a device revoked meanwhile gets none.
    const added = withPhoneLock(root, () => {
      const list = loadPasskeys(root);
      if (list.some((k) => k.device === place.device)) return false;
      if (place.device && !loadDevices(root).some((d) => d.id === place.device)) return false;
      writePasskeys(root, [...list, stored]);
      return true;
    });
    if (!added) return taken();
    tellAll({ kind: CHAT_KIND.PASSKEY, created: key.created, ...byDevice(caller) });
    return respond(HTTP.OK, { registered: true, created: key.created });
  };

  /**
   * A new passkey or phone, which can approve from now on: said in the chat of every open session,
   * whose `tw watch` hands it to the terminal (`followChats`), and in the server's log, so the user hears
   * of one that isn't theirs.
   */
  const tellAll = (line: Omit<ChatEntry, 'from'> & { kind: string }) => {
    for (const s of sessionIds(root))
      if (!load(s)?.closed) chat(root, s, { from: FROM.CHAIN, ...line });
    console.error(`access: ${JSON.stringify(line)}`);
  };

  const readAsk = (s: string, id: string): AskRecord | null => {
    try {
      return loadAsk(askFile(root, s, id));
    } catch {
      return null;
    }
  };

  /**
   * An approval request for the page's card: without its challenge and signature; `passkey` says
   * whether the caller (the local page, or this device) has its own set up.
   */
  /** Whether Ask again was pressed for ask `id`: once is enough, the message waits for Claude. */
  const toldAgain = (s: string, id: string) =>
    chatLines(root, s).some((e) => e.kind === CHAT_KIND.AGAIN && e.ask === id);

  const askView = (s: string, id: string, caller: Caller) => {
    if (!RUN_ID.test(id)) return fail(HTTP.BAD_REQUEST, BAD_ASK_ID);
    const a = readAsk(s, id);
    if (!a) return fail(HTTP.NOT_FOUND, `no ask ${id}`);
    const { challenge: _c, assertion: _a, key: _k, carrying: _by, ...shown } = a;
    return respond(HTTP.OK, {
      ...shown,
      /** What approving this view signs: POST challenge takes it back. */
      shown: signedText(s, id, a),
      state: askState(a),
      detail_html: markdownHtml(a.detail),
      passkey: keyOf(caller) !== null,
      again:
        askState(a) === ASK_STATE.EXPIRED && isOneOf(ASK_ACTIONS, a.action) && !toldAgain(s, id),
      // The pinned copies the approval covers, as they are now: what it would post. A device reads
      // the images they show while the approval is open (`READ_WHEN.SHOWN_BY_OPEN_ASK`).
      ...(a.pins
        ? {
            pins: a.pins.map((p) => {
              const { text, matches } = pinnedCopy(root, s, p);
              return {
                pane: p.pane,
                sha256: p.sha256,
                matches,
                html: markdownHtml(text),
              };
            }),
          }
        : {}),
    });
  };

  /**
   * POST kill/:w[/:p]: ^B & (a window) or ^B x (a pane) on the page, after its yes or no. Only the
   * page kills (`MAY`): the agent has the files anyway. The names must be ones
   * the server lists, so never window 9 (changes, not a dir) and never a path; nothing a running
   * chain writes to (409). A pane that was its window's last takes the window, as in tmux. No chat
   * line: the page sees the `fs` events, and a chain that writes there again brings it back.
   */
  const killPost = (s: string, w: string, pane: string) => {
    if (!windowDirs(root, s).some((d) => d.id === w)) return fail(HTTP.NOT_FOUND, `no window ${w}`);
    if (pane && !panesOf(root, s, w).some((p) => p.id === pane)) {
      return fail(HTTP.NOT_FOUND, `no pane ${w}/${pane}`);
    }
    const target = pane ? `${w}/${pane}` : w;
    const busy = unfinishedRuns(root, s).find(
      (r) =>
        r.state === RUN_STATE.RUNNING &&
        (r.pane === w || r.pane === target || (!pane && !!r.pane?.startsWith(`${w}/`))),
    );
    if (busy) return fail(HTTP.CONFLICT, `run ${busy.id} is writing to ${busy.pane ?? target}`);
    const dir = join(root, s, w);
    if (pane) rmSync(join(dir, pane));
    // A window goes with its last pane, unless files that are no pane (a .csv) are still in it.
    const kept = pane ? readdirSync(dir).filter((f) => !f.startsWith('.')) : [];
    const whole = kept.length === 0;
    if (whole) rmSync(dir, { recursive: true, force: true });
    rescan();
    const others = kept.length && !panesOf(root, s, w).length ? { kept } : {};
    return respond(HTTP.OK, {
      ok: true,
      killed: whole ? 'window' : 'pane',
      path: target,
      ...others,
    });
  };

  /** Challenges to comment at a close: challenge → its session, the plan shown, and its expiry (ms). */
  const closeChallenges = new Map<string, { s: string; plan: ClosePlan; until: number }>();
  /** What a close of `s` would post now (`closePlan`); the 409 that says why it can't. */
  const planNow = (s: string, caller: Caller): ClosePlan | string => {
    try {
      return closePlan(s, loadSession(root, s), {
        store: readStore(root)?.url,
        passkey: keyOf(caller) !== null,
        hosts: readConfig(root).hosts,
      });
    } catch (err) {
      return message(err);
    }
  };

  /** GET close: `{comment, why}`, the comment the prompt can offer (`planView`), or why none. */
  const closeView = async (s: string, caller: Caller) => {
    const plan = planNow(s, caller);
    return respond(
      HTTP.OK,
      typeof plan === 'string'
        ? { why: plan, comment: null }
        : { why: null, comment: await planView(plan) },
    );
  };

  /**
   * POST close/challenge {text, store, issues}: what the prompt showed → the options for
   * `navigator.credentials.get`, a challenge for this session and that very plan (good once, for
   * CLOSE_CHALLENGE_MS) and the local page's passkey only. 409 when it is not what a close would post
   * now, or there is nothing to post.
   */
  const closeChallenge = async (req: Request, s: string, caller: Caller) => {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const plan = planNow(s, caller);
    if (typeof plan === 'string') return fail(HTTP.CONFLICT, plan);
    const key = keyOf(caller);
    if (!key) return fail(HTTP.CONFLICT, SET_UP_PASSKEY);
    if (shownAs(body.text, body.store, body.issues) !== planShown(plan))
      return fail(HTTP.CONFLICT, 'the comment is not the one shown any more: look at it again');
    const now = Date.now();
    for (const [c, made] of closeChallenges) if (made.until < now) closeChallenges.delete(c);
    const challenge = newChallenge();
    closeChallenges.set(challenge, { s, plan, until: now + CLOSE_CHALLENGE_MS });
    return respond(HTTP.OK, signOptions(key, challenge));
  };

  /**
   * The plan once `body` holds the local page's passkey's signature over a challenge `closeChallenge`
   * made for session `s`, while a close would still post that plan; else the failure to answer.
   */
  const closeSigned = async (
    body: Record<string, unknown>,
    s: string,
    caller: Caller,
  ): Promise<ClosePlan | Response> => {
    const key = keyOf(caller);
    if (!key) return fail(HTTP.CONFLICT, SET_UP_PASSKEY);
    const challenge = typeof body.challenge === 'string' ? body.challenge : '';
    const made = closeChallenges.get(challenge);
    closeChallenges.delete(challenge);
    if (made?.s !== s || made.until < Date.now())
      return fail(
        HTTP.BAD_REQUEST,
        'that challenge is unknown, expired or made for another session',
      );
    const plan = planNow(s, caller);
    if (typeof plan === 'string' || planShown(plan) !== planShown(made.plan))
      return fail(HTTP.BAD_REQUEST, 'the comment changed since it was signed: look at it again');
    try {
      await signedBy(key, body.assertion, challenge);
      return made.plan;
    } catch (err) {
      return fail(HTTP.BAD_REQUEST, `the signature does not hold: ${message(err)}`);
    }
  };

  /** The sessions a close is under way in (a save first can take a while): a second one is 409. */
  const closing = new Set<string>();

  /**
   * The save before a close (`{save: true}`): its run when ✓ (or ▲), else the 502 that says why,
   * after a `save` chat line that `tw watch` hands on (`{run, closed: false}`, source page: only
   * the page closes), so the agent summarizes the ✗ run with `--re` that line.
   */
  const saveBeforeClose = async (req: Request, s: string, srv: Srv): Promise<Run | Response> => {
    srv.timeout(req, STORE_WAIT_S);
    const saved = await saveSession(root, s, profile, opts.save);
    if (saved.ok) return saved;
    const bad = saved.steps.find((x) => !x.ok);
    const why = bad ? `${bad.name}: ${bad.note ?? 'failed'}` : 'the save stopped';
    const line = {
      from: FROM.USER,
      source: SOURCE.PAGE,
      kind: CHAT_KIND.SAVE,
      run: saved.id,
    };
    userChat(root, s, { ...line, closed: false });
    return respond(HTTP.BAD_GATEWAY, {
      error: `not saved, so the session stays open: ${why}`,
      run: saved.id,
    });
  };

  /**
   * POST close: ^B s, then x on the page, after its yes, as tmux's kill-session but nothing is
   * deleted. Only the page closes (its token; `MAY`). The `close` line goes first and `closed` after, so
   * a watch that sees `closed` has the line to hand on (`followChats`), which tells the agent
   * and ends its Monitor. With `{save: true}` the session is saved first (`saveSession`): no
   * passkey, since it can only reach the store the user set. The `close` line then carries the
   * save, `save: {run, level}` (`success`, or `warning` when the guard held files), so the agent
   * learns it from the line its watch hands on. A ✗ save is a 502 with its reason and run, after
   * a `save` line (`saveBeforeClose`), and the session stays open. The save awaits git and the
   * guard, so the server answers other requests meanwhile. With `{save: true, comment: true,
   * challenge, assertion}` the passkey signed a comment too (`closeSigned`, before anything else):
   * once closed, each issue gets it (`commentOn`), and `comments` says which did not and why.
   */
  const closePost = async (
    req: Request,
    s: string,
    { session, srv, caller }: { session: Session; srv: Srv; caller: Caller },
  ) => {
    if (session.closed) return fail(HTTP.CONFLICT, `session ${s} is already closed`);
    const body = await readBody(req);
    if (body instanceof Response) return body;
    if (body.save !== undefined && typeof body.save !== 'boolean')
      return fail(HTTP.BAD_REQUEST, 'save is true or false');
    if (body.comment !== undefined && typeof body.comment !== 'boolean')
      return fail(HTTP.BAD_REQUEST, 'comment is true or false');
    if (body.comment === true && body.save !== true)
      return fail(HTTP.BAD_REQUEST, 'a comment links the save: save must be true');
    const plan = body.comment === true ? await closeSigned(body, s, caller) : undefined;
    if (plan instanceof Response) return plan;
    const { hosts } = plan ? readConfig(root) : {}; // read now: nothing may fail once it is closed
    if (closing.has(s)) return fail(HTTP.CONFLICT, `session ${s} is being closed already`);
    if (body.save === true && !readStore(root))
      return fail(HTTP.CONFLICT, 'no store set: set one under Store (^B ?)');
    closing.add(s);
    try {
      const saved = body.save === true ? await saveBeforeClose(req, s, srv) : undefined;
      if (saved instanceof Response) return saved;
      const level = field(field(saved?.output, 'result'), 'level');
      const sent = inSession(root, s, () => {
        // Read again: the session may have changed while it was saved.
        const now = loadSession(root, s);
        if (now.closed) return null;
        const line = userChat(root, s, {
          from: FROM.USER,
          source: SOURCE.PAGE,
          kind: CHAT_KIND.CLOSE,
          ...(saved ? { save: { run: saved.id, level } } : {}),
        });
        const next: Session = { ...now, closed: line.ts };
        writeAtomic(sessionFile(root, s), json(next));
        sessions.set(s, next);
        return line;
      });
      if (!sent) return fail(HTTP.CONFLICT, `session ${s} is already closed`);
      syncWatches(); // its repos' watches end now, not at the next rescan
      const store = field(saved?.output, 'store');
      if (plan) srv.timeout(req, STORE_WAIT_S); // the save may have taken most of it
      const made = {
        dir: String(field(saved?.output, 'dir')),
        url: String(field(store, 'url')),
        head: String(field(store, 'head')),
      };
      return respond(HTTP.OK, {
        ok: true,
        ...sent,
        ...(saved && isObject(store) ? { save: { run: saved.id, ...store } } : {}),
        ...(plan ? { comments: await commentOn(s, plan, made, hosts) } : {}),
      });
    } finally {
      closing.delete(s);
    }
  };

  // ---- the store: its URL set with the local page's passkey (`MAY`: the page only) ----

  /** Challenges to set the store: challenge → the URL it was made for, and its expiry (ms). */
  const storeChallenges = new Map<string, { url: string; until: number }>();

  /**
   * POST store/challenge {url} → the options for `navigator.credentials.get`: a challenge made for
   * that URL (good once, for STORE_CHALLENGE_MS) and the local page's passkey only. 400 for a URL
   * the store refuses; 409 for a public repo (checked here too, so nobody signs for nothing) or with
   * no passkey set up.
   */
  const storeChallenge = async (req: Request, srv: Srv, caller: Caller) => {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    let url: string;
    try {
      url = storeUrl(typeof body.url === 'string' ? body.url : '').url;
    } catch (err) {
      return fail(HTTP.BAD_REQUEST, message(err));
    }
    const key = keyOf(caller);
    if (!key) return fail(HTTP.CONFLICT, SET_UP_PASSKEY);
    srv.timeout(req, STORE_WAIT_S);
    try {
      await refusePublic(url, opts.save?.git);
    } catch (err) {
      return fail(HTTP.CONFLICT, message(err));
    }
    const now = Date.now();
    for (const [c, made] of storeChallenges) if (made.until < now) storeChallenges.delete(c);
    const challenge = newChallenge();
    storeChallenges.set(challenge, { url, until: now + STORE_CHALLENGE_MS });
    return respond(HTTP.OK, signOptions(key, challenge));
  };

  /**
   * POST store {url, challenge, assertion}: the local page's passkey signed a challenge that
   * `storeChallenge` made for this very URL (checked as an approval's: 400 when it doesn't hold),
   * then `setStore`: the public check before anything is written, the clone, and store.json with
   * `by: page` (409 when one of them refuses, with why).
   */
  const storeSet = async (req: Request, srv: Srv, caller: Caller) => {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const key = keyOf(caller);
    if (!key) return fail(HTTP.CONFLICT, SET_UP_PASSKEY);
    const challenge = typeof body.challenge === 'string' ? body.challenge : '';
    const url = typeof body.url === 'string' ? body.url.trim() : '';
    // A challenge made for one URL sets no other, and counts once.
    const made = storeChallenges.get(challenge);
    storeChallenges.delete(challenge);
    if (made?.url !== url || made.until < Date.now())
      return fail(HTTP.BAD_REQUEST, 'that challenge is unknown, expired or made for another URL');
    try {
      await signedBy(key, body.assertion, challenge);
    } catch (err) {
      return fail(HTTP.BAD_REQUEST, `not set: ${message(err)}`);
    }
    srv.timeout(req, STORE_WAIT_S);
    try {
      return respond(HTTP.OK, {
        ok: true,
        store: await setStore(root, url, STORE_BY.PAGE, opts.save?.git),
      });
    } catch (err) {
      return fail(HTTP.CONFLICT, message(err));
    }
  };

  // ---- the guard's judge, off or on: the page only (`MAY`) ----

  /** Challenges to turn the judge off: challenge → the session it was made for, and its expiry (ms). */
  const guardChallenges = new Map<string, { s: string; until: number }>();
  /** One change of the judge at a time, as with answers: two quick clicks write one line. */
  let guardChanges: Promise<unknown> = Promise.resolve();

  /**
   * POST guard/challenge → the options for `navigator.credentials.get`: a challenge made for this
   * session (good once, for GUARD_CHALLENGE_MS) and the local page's passkey only. 409 while the
   * judge is off already, or with no passkey set up.
   */
  const guardChallenge = (s: string, caller: Caller) => {
    const key = keyOf(caller);
    if (judgeIsOff(root, s)) return fail(HTTP.CONFLICT, 'the guard’s judge is off already');
    if (!key) return fail(HTTP.CONFLICT, SET_UP_PASSKEY);
    const now = Date.now();
    for (const [c, made] of guardChallenges) if (made.until < now) guardChallenges.delete(c);
    const challenge = newChallenge();
    guardChallenges.set(challenge, { s, until: now + GUARD_CHALLENGE_MS });
    return respond(HTTP.OK, signOptions(key, challenge));
  };

  /**
   * The id of the local page's passkey once `body` holds its signature over a challenge
   * `guardChallenge` made for session `s`, checked as an approval's; else the failure to answer.
   */
  const offSigned = async (
    body: Record<string, unknown>,
    s: string,
    caller: Caller,
  ): Promise<string | Response> => {
    const key = keyOf(caller);
    if (!key) return fail(HTTP.CONFLICT, SET_UP_PASSKEY);
    const challenge = typeof body.challenge === 'string' ? body.challenge : '';
    // A challenge made for one session turns nothing off in another, and counts once.
    const made = guardChallenges.get(challenge);
    guardChallenges.delete(challenge);
    if (made?.s !== s || made.until < Date.now())
      return fail(HTTP.BAD_REQUEST, 'that challenge is unknown or expired');
    try {
      await signedBy(key, body.assertion, challenge);
      return key.id;
    } catch (err) {
      return fail(HTTP.BAD_REQUEST, `not turned off: ${message(err)}`);
    }
  };

  /**
   * POST guard: `{mode: 'off', challenge, assertion}` (the local page's passkey, see `offSigned`)
   * or `{mode: 'on'}`, which needs none: on only ever puts the judge back. `guard` in session.json
   * goes first and the chat line after, so the judge is as the line says when `tw watch` hands it
   * to the agent. 409 once the session is closed, or with the judge in that mode already.
   */
  const guardSet = async (req: Request, s: string, caller: Caller) => {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const { mode } = body;
    if (!isOneOf(GUARD_MODES, mode)) return fail(HTTP.BAD_REQUEST, 'mode is on or off');
    const result = guardChanges.then(async () => {
      // Read now, not from the cache: `tw guard <s> --on` writes it too.
      const session = loadSession(root, s);
      if (session.closed) return fail(HTTP.CONFLICT, `session ${s} is closed`);
      if ((session.guard?.mode ?? GUARD_MODE.ON) === mode)
        return fail(HTTP.CONFLICT, `the guard’s judge is ${mode} already`);
      const proof = mode === GUARD_MODE.OFF ? await offSigned(body, s, caller) : null;
      if (proof instanceof Response) return proof;
      const guard: SessionGuard = {
        mode,
        at: new Date().toISOString(),
        by: 'page',
        ...(proof === null ? {} : { credential: proof }),
      };
      inSession(root, s, () => {
        const next: Session = { ...loadSession(root, s), guard }; // read again after the signature
        writeAtomic(sessionFile(root, s), json(next));
        sessions.set(s, next);
      });
      const line = { from: FROM.USER, source: SOURCE.PAGE, kind: CHAT_KIND.GUARD, mode };
      return respond(HTTP.OK, { ok: true, ...userChat(root, s, line), guard });
    });
    guardChanges = result.catch(() => undefined);
    return result;
  };

  /**
   * POST asks/:id/challenge → the options for `navigator.credentials.get`, with this request's
   * challenge and the caller's own passkey only (the local page's, or this device's);
   * POST asks/:id/answer → `{answer: 'approve', assertion}` (that passkey's signature, checked
   * here on its RP ID and origin: another place's key is refused, and so is a device's key set up
   * after the ask was made, 409, as `tw ask` would refuse it) or `{answer: 'decline'}` (no
   * signature needed: it only blocks). Recorded once; on a device, the record and the chat line
   * name it. `MAY` decides who reaches this (the page, a device).
   */
  const askPost = async (req: Request, s: string, id: string, what: string, caller: Caller) => {
    if (!RUN_ID.test(id)) return fail(HTTP.BAD_REQUEST, BAD_ASK_ID);
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const result = answers.then(async () => {
      const a = readAsk(s, id);
      if (!a) return fail(HTTP.NOT_FOUND, `no ask ${id}`);
      const held = heldAsks.get(`${s}/${id}`);
      const now = Date.now();
      const at = new Date(now).toISOString();
      const state = askState({ ...a, expires: held?.rec.expires ?? a.expires }, now);
      if (state !== ASK_STATE.PENDING || held?.result)
        return fail(HTTP.CONFLICT, `this approval is ${held?.result?.answer ?? state}`);
      // Nothing to check an answer against but its file, which anyone may have written.
      if (!held)
        return fail(
          HTTP.CONFLICT,
          'this approval was not asked by the app that runs now: ask again',
        );
      const asked = held.rec;
      /** Ends it for good, unapproved: what the user was shown or signed with is not what was asked. */
      const invalid = (reason: string) => {
        held.result = askResult(asked, 'invalid', { reason });
        answerAsk(root, s, id, () => ({ state: ASK_STATE.EXPIRED, why: reason }));
        return fail(HTTP.CONFLICT, `not approved: ${reason}`);
      };
      /** What was edited in the files since `asked` was asked, or null. */
      const edited = () =>
        signedText(s, id, a) === signedText(s, id, asked)
          ? pinsChanged(root, s, asked.pins ?? [])
          : 'this approval was changed in its file while it waited';
      const key = keyOf(caller);
      const place = placeOf(caller);
      // A device's key is checked against the origin it was set up on (`expectedFor`): reached on
      // another one now (another port or name), it can't sign there.
      const moved =
        key?.device !== undefined && key.origin !== place.origin
          ? fail(
              HTTP.CONFLICT,
              `this device's passkey was set up on ${String(key.origin)}, not ${place.origin}: revoke it on the computer (^B ?, Pair a phone) and pair again`,
            )
          : null;
      // `tw ask` trusts a device's key only if it was there when it asked (`trustedPasskey`):
      // refused here too, so the phone never shows approved while `tw ask` says invalid. By the
      // ids the ask recorded from that same snapshot, not by time (see `AskRecord.passkeys`).
      const late =
        key?.device !== undefined && !(asked.passkeys ?? []).includes(key.id)
          ? fail(
              HTTP.CONFLICT,
              'this device’s passkey was set up after this approval was asked: it can approve the next one; answer this one on the host',
            )
          : null;
      if (what === 'challenge') {
        if (!key) return fail(HTTP.CONFLICT, SET_UP_PASSKEY);
        if (moved) return moved;
        if (late) return late;
        const other = () =>
          asked.action === ASK_ACTION.STEPS && !shownSteps(root, s, asked)
            ? STEPS_CHANGED(s)
            : null;
        const why = edited() ?? other();
        if (why !== null) return invalid(why);
        // What the card showed, not what the record says by now, is what the user agrees to.
        const signed = signedText(s, id, asked);
        if (body.shown !== signed)
          return fail(HTTP.CONFLICT, 'this approval changed since it was shown: read it again');
        return respond(HTTP.OK, signOptions(key, signed));
      }
      if (what !== 'answer') return fail(HTTP.NOT_FOUND, 'not found');
      const steps: { confirmed?: string[]; changed?: boolean } = {};
      const answer = (
        state: AskState,
        extra: Partial<AskRecord>,
        said: (typeof ANSWER)[keyof typeof ANSWER],
      ) => {
        const record = {
          // What was asked, whatever the file says by now.
          ...asked,
          state,
          ...extra,
          by: 'page',
          ...byDevice(caller),
          answered_at: at,
        } as const;
        /** The approval of steps confirms them, before it is on record: a crash leaves no approval without them. */
        const confirming = (): Partial<AskRecord> => {
          if (state !== ASK_STATE.APPROVED || asked.action !== ASK_ACTION.STEPS) return record;
          const shown = shownSteps(root, s, asked);
          steps.changed = !shown;
          if (!shown) return { state: ASK_STATE.EXPIRED, why: STEPS_CHANGED(s) };
          confirmSteps(root, shown.session, shown.names);
          steps.confirmed = shown.names;
          return record;
        };
        if (!answerAsk(root, s, id, confirming))
          return fail(HTTP.CONFLICT, 'this approval was answered meanwhile');
        if (steps.changed) return invalid(STEPS_CHANGED(s));
        chat(root, s, {
          from: FROM.USER,
          source: SOURCE.PAGE,
          kind: CHAT_KIND.ANSWER,
          ask: id,
          answer: said,
          ...byDevice(caller),
        });
        return respond(HTTP.OK, { ask: id, state });
      };
      if (body.answer === ANSWER.DECLINE) return answer(ASK_STATE.DECLINED, {}, ANSWER.DECLINE);
      if (body.answer !== ANSWER.APPROVE)
        return fail(HTTP.BAD_REQUEST, 'answer is approve or decline');
      if (!key) return fail(HTTP.CONFLICT, SET_UP_PASSKEY);
      if (moved) return moved;
      if (late) return late;
      if (typeof body.assertion !== 'object' || body.assertion === null)
        return fail(HTTP.BAD_REQUEST, 'approve needs the passkey’s assertion');
      let assertion: Assertion;
      try {
        assertion = await signedBy(key, body.assertion, signedText(s, id, asked));
      } catch (err) {
        return fail(HTTP.BAD_REQUEST, `not approved: ${message(err)}`);
      }
      const changed = edited();
      if (changed !== null) return invalid(changed);
      const signed = { assertion, credential: key.id };
      const cur = { ...asked, ...signed, answered_at: at };
      const result = await judgedAsk(root, s, held, cur, webOrigin());
      if (result.answer !== 'approve') return invalid(result.reason ?? '');
      const said = answer(ASK_STATE.APPROVED, signed, ANSWER.APPROVE);
      if (said.ok) held.result = { ...result, confirmed: steps.confirmed };
      return said;
    });
    answers = result.catch(() => undefined);
    return result;
  };

  /** Whether `req` may go on: the page's token, or for what loads without a header, its stand-in. */
  const letIn = (req: Request, url: URL): boolean => {
    if (sameSecret(req.headers.get('x-tree-web-token') ?? '', token)) return true;
    if (req.method !== 'GET') return false;
    if (!sameSecret(cookieValue(req.headers.get('cookie'), sub.name) ?? '', sub.value))
      return false;
    if (SUBRESOURCE.test(url.pathname)) return true;
    // An EventSource sends no header. A browser's console shows its URL, and another server on
    // localhost gets the cookie: neither is enough without the other.
    return url.pathname === '/events' && sameSecret(url.searchParams.get('key') ?? '', sub.events);
  };

  /** What anyone gets: the page that takes a link's code, its exchange, and that a server is here. */
  const openRoute = async (req: Request, url: URL): Promise<Response> => {
    const { pathname } = url;
    // Not to a token that is no longer good: that page asks with it, and is told so (401).
    const stale = req.headers.has('x-tree-web-token');
    if (req.method === 'GET' && !stale && (pathname === '/' || pathname === ENTER_PATH))
      // 200, though it lets nobody in: every load of the page starts with it, and a browser logs
      // any other status as an error.
      return new Response(enterHtml(upCommand(root)), {
        headers: { ...HTML_HEADERS, 'Content-Security-Policy': ENTER_CSP },
      });
    if (req.method === 'GET' && pathname === '/health') {
      const n = url.searchParams.get('n');
      return respond(HTTP.OK, {
        ok: true,
        pid: process.pid,
        ...(n && SECRET.test(n)
          ? {
              proof: proofOf(token, n),
              contract: SERVES,
              agent_proof: agentProof(signKey, n, port, SERVES),
            }
          : {}),
      });
    }
    if (req.method === 'POST' && pathname === ENTER_PATH) {
      const body = await readBody(req);
      if (body instanceof Response) return body;
      if (typeof body.code === 'string' && redeemLink(root, body.code))
        return respond(HTTP.OK, { token });
    }
    return fail(HTTP.UNAUTHORIZED, notLetIn(upCommand(root)));
  };

  /**
   * A request of the agent part, on the local listener: signed with the agent's key (`agentDoor`,
   * before its body is read) and without an Origin, which a browser sends with every POST. Its answer
   * is signed as well, but for a refusal here, which says nothing to who has no key. Each error has
   * its `code`.
   */
  const agentFetch = async (req: Request, srv: Srv, url: URL): Promise<Response> => {
    const refused = (status: number, error: string) =>
      respond(status, { error, code: codeOf(status) });
    if (req.headers.has('origin'))
      return refused(HTTP.FORBIDDEN, 'the agent’s key does not work from a browser');
    const contract = req.headers.get(AGENT_HEADER.CONTRACT) ?? '';
    const asked = { method: req.method, path: url.pathname + url.search, contract };
    const signed = letAgentIn(asked, req.headers.get(AGENT_HEADER.REQUEST) ?? '');
    const unsigned = 'not signed with the agent’s key, too old, or sent before';
    if (!signed) return refused(HTTP.UNAUTHORIZED, unsigned);
    const max = ASSETS_PATH.test(url.pathname) ? MAX_IMAGE : MAX_JSON;
    const sent = await bodyUpTo(req, max);
    if (!sent) return refused(HTTP.PAYLOAD_TOO_LARGE, `the body is over ${String(max / MIB)} MB`);
    if (!sameSecret(bodyHash(sent), signed.body)) return refused(HTTP.UNAUTHORIZED, unsigned);
    agentCalls.set(req, sent);
    let res: Response;
    try {
      res =
        pickContract(SERVES, [contract]) === null
          ? fail(HTTP.UPGRADE_REQUIRED, contractMisfit(SERVES, [contract]))
          : await route(req, srv);
    } catch (err) {
      res = fail(HTTP.INTERNAL_SERVER_ERROR, message(err));
    }
    const { status, headers } = res;
    const text = await res.text();
    const said: unknown = res.ok ? null : JSON.parse(text);
    const body = isObject(said) ? JSON.stringify({ code: codeOf(status), ...said }) : text;
    headers.set(AGENT_HEADER.ANSWER, answerSignature(signKey, signed.n, status, body));
    return new Response(body, { status, headers });
  };

  /**
   * The local listener: Host on every request, against DNS rebinding (GETs serve private issue
   * text); then what names the agent's key is the agent part's (`agentFetch`), whatever else it
   * carries; for the rest Origin on every POST, then the page's token (`letIn`), and without it only
   * `openRoute`. The LAN listener has its own gate (`lanFetch`).
   */
  const localFetch = async (req: Request, srv: Srv): Promise<Response> => {
    if (!hosts.has(req.headers.get('host') ?? '')) return fail(HTTP.FORBIDDEN, 'foreign Host');
    const url = new URL(req.url);
    if (req.headers.has(AGENT_HEADER.REQUEST)) return agentFetch(req, srv, url);
    if (req.method === 'POST' && !origins.has(req.headers.get('origin') ?? ''))
      return fail(HTTP.FORBIDDEN, 'foreign or missing Origin');
    // A link's code is used up also in a browser that is let in already.
    if (url.pathname === ENTER_PATH || !letIn(req, url)) return openRoute(req, url);
    return route(req, srv);
  };

  /**
   * `/api/s/:s/<what>[/a[/b]]`: the session (400 for a bad id, 404 for none), what is asked of it
   * and `n`, the segments from `what` on; a Response for any other path (404).
   */
  const sessionPath = (seg: string[]) => {
    if (seg[1] !== 's' || seg.length < SESSION_SEGS + 1) return fail(HTTP.NOT_FOUND, 'not found');
    const s = seg[2] ?? '';
    if (!SESSION_ID.test(s)) return fail(HTTP.BAD_REQUEST, 'bad session id');
    const session = sessions.get(s) ?? load(s);
    if (!session) return fail(HTTP.NOT_FOUND, `no session ${s}`);
    const [what = '', a = '', b = ''] = seg.slice(SESSION_SEGS);
    return { s, session, what, a, b, n: seg.length - SESSION_SEGS };
  };

  /**
   * A GET's read, which `MAY_READ` checks before anything answers, what answers it, and what it
   * reads when a rule's condition needs that (an image's session and name).
   */
  type Get = readonly [GetRead, () => Response | Promise<Response>, ReadTarget?];
  /**
   * The GET routes: each one names its read (`GET_READ`), so none answers before `MAY_READ` let its
   * caller read it; a Response for a path that is bad (400) or none (404).
   */
  const getRoute = (req: Request, srv: Srv, seg: string[], caller: Caller): Get | Response => {
    const url = new URL(req.url);
    const device = caller.kind === CALLER.DEVICE;
    if (seg.length === 1) {
      if (seg[0] === '') return [GET_READ.VIEW, () => (device ? phonePage() : page())];
      if (seg[0] === 'page.js') return [GET_READ.PAGE_JS, () => bundle('page.ts')];
      if (seg[0] === 'phone.js') return [GET_READ.PHONE_JS, () => bundle('phone.ts')];
      if (seg[0] === 'health')
        return [
          GET_READ.HEALTH,
          () =>
            respond(
              HTTP.OK,

              device ? { ok: true } : { ok: true, pid: process.pid, root, port },
            ),
        ];
      if (seg[0] === 'events') return [GET_READ.EVENTS, () => events(req, srv)];
    }
    if (seg[0] !== 'api') return fail(HTTP.NOT_FOUND, 'not found');
    if (seg.length === 2 && seg[1] === 'sessions')
      return [GET_READ.SESSIONS, () => respond(HTTP.OK, device ? bellSessions() : listSessions())];
    if (seg.length === 2 && seg[1] === 'phone') return [GET_READ.DEVICES, phoneView];
    if (seg.length === 2 && seg[1] === 'store')
      return [GET_READ.STORE, () => respond(HTTP.OK, storeState(root))];
    if (seg.length === WHAT_A_B && seg[1] === 'jobs')
      return [AGENT_READ.JOB, () => inTime(seg[2] ?? '', srv, req)];
    if (seg.length === WHAT_A_B && seg[1] === 'read') return agentGet(req, srv, '', seg[2] ?? '');
    // Before the session is looked up: a verb says itself why there is none, or does without.
    if (seg.length === SESSION_SEGS + 2 && seg[1] === 's' && seg[SESSION_SEGS] === 'read')
      return agentGet(req, srv, seg[2] ?? '', seg[SESSION_SEGS + 1] ?? '');
    const ofAgent = caller.kind === CALLER.AGENT;
    if (
      ofAgent &&
      seg.length === SESSION_SEGS + 2 &&
      seg[1] === 's' &&
      seg[SESSION_SEGS] === 'runs'
    )
      return [
        AGENT_READ.RUN,
        () => runForAgent(req, srv, seg[2] ?? '', seg[SESSION_SEGS + 1] ?? ''),
      ];
    if (
      ofAgent &&
      seg.length === SESSION_SEGS + 2 &&
      seg[1] === 's' &&
      seg[SESSION_SEGS] === 'asks'
    )
      return [
        AGENT_READ.ASK,
        () => askForAgent(req, srv, seg[2] ?? '', seg[SESSION_SEGS + 1] ?? ''),
      ];
    const at = sessionPath(seg);
    if (at instanceof Response) return at;
    const { s, session, what, a, b, n } = at;
    if (what === 'passkey' && n === 1) return [GET_READ.PASSKEY, () => passkeyView(caller)];
    if (what === 'store' && n === 1)
      return [
        GET_READ.CODE,
        async () =>
          respond(HTTP.OK, {
            store: readStore(root)?.url ?? null,
            repos: await repoStates(session),
          }),
      ];
    if (what === 'close' && n === 1) return [GET_READ.CODE, () => closeView(s, caller)];
    if (what === 'asks' && n === 2) return [GET_READ.ASK, () => askView(s, a, caller)];
    if (what === 'windows' && n === 1)
      return [
        GET_READ.WINDOWS,
        () => {
          const windows = windowDirs(root, s).map((w) => ({
            ...w,
            panes: panesOf(root, s, w.id),
          }));
          // Before the first run: its window as that run will make it.
          const n = nextNumber(windows);
          const runs = windows.some((w) => w.name === RUNS_WINDOW)
            ? []
            : [{ id: `${String(n)}-runs`, n, name: RUNS_WINDOW, virtual: true, panes: [] }];
          const progress = {
            ...PROGRESS_WINDOW,
            ...(issueFirst(windows) ? { n: -1 } : {}),
            items: readProgress(root, s),
          };
          return respond(HTTP.OK, [progress, ...windows, ...runs, CHANGES_WINDOW]);
        },
      ];
    if (what === 'w' && n === WHAT_A_B)
      return [GET_READ.PANE, () => paneView(s, session, `${a}/${b}`, url)];
    if (what === 'live' && n === 1)
      return [
        GET_READ.LIVE,
        () => respond(HTTP.OK, { live: liveNow.of(s), answers: liveNow.answersOf(s) }),
      ];
    if (what === 'pending' && n === 1)
      return [GET_READ.PENDING, () => respond(HTTP.OK, pendingOf(s))];
    if (what === 'pending' && n === 2 && a === 'preview')
      return [GET_READ.PREVIEW, () => previewView(s, session, url)];
    if (what === 'chat' && n === 1) return [GET_READ.CHAT, () => chatView(s, url)];
    if (what === 'runs' && n === 1) return [GET_READ.RUNS, () => respond(HTTP.OK, runList(s))];
    if (what === 'runs' && n === 2)
      return [
        GET_READ.RUNS,
        () => {
          if (!RUN_ID.test(a)) return fail(HTTP.BAD_REQUEST, 'bad run id');
          const run = readRun(s, a);
          return run ? respond(HTTP.OK, run) : fail(HTTP.NOT_FOUND, `no run ${a}`);
        },
      ];
    if (what === 'changes' && n === 1)
      return [GET_READ.CHANGES, () => changesView(s, session, url)];
    if (what === 'commits' && n === 1) return [GET_READ.COMMITS, () => commitsView(session, url)];
    if (what === 'asset' && n === 2)
      return [GET_READ.ASSET, () => assetView(s, a, device), { s, name: a }];
    return fail(HTTP.NOT_FOUND, 'not found');
  };

  // ---- what the agent part asks ----

  interface Job {
    answer: Promise<Answer>;
    /** The lines it said so far, and what the next one ends. */
    said: string[];
    more: PromiseWithResolvers<null>;
    /** The requests that wait for it now; with none, when the last one had its answer, 0 when it was cut off. */
    waiting: number;
    left: number;
  }
  /** The requests still at work, or done a moment ago, by their job's id. */
  const jobs = new Map<string, Job>();
  /**
   * The answer of job `id` when it comes within `jobWaitMs`, else 202 `{job}` to ask for it. Lines it
   * said that `?from=` has not seen come first, as soon as there are any: 202 with `said`.
   */
  const inTime = async (id: string, srv: Srv, req: Request): Promise<Response> => {
    const job = jobs.get(id);
    if (!job) return fail(HTTP.NOT_FOUND, 'no such job: the app was restarted since');
    const waitMs = opts.jobWaitMs ?? JOB_WAIT_MS;
    const from = Number(new URL(req.url).searchParams.get('from') ?? 0);
    const isNews = () => job.said.length > from;
    srv.timeout(req, JOB_TIMEOUT_S);
    const cut = Promise.withResolvers<null>();
    req.signal.addEventListener('abort', () => {
      cut.resolve(null);
    });
    job.waiting++;
    const { answer, more } = job;
    const slept = Bun.sleep(waitMs).then(() => null);
    const done = isNews() ? null : await Promise.race([answer, more.promise, cut.promise, slept]);
    job.waiting--;
    job.left = req.signal.aborted ? 0 : Date.now();
    if (isNews()) return respond(HTTP.ACCEPTED, { job: id, said: job.said.slice(from) });
    return done ? respond(done.status, done.body) : respond(HTTP.ACCEPTED, { job: id });
  };
  /** Starts `work` for the agent part: a text may wait minutes for the guard. */
  const startJob = (
    req: Request,
    srv: Srv,
    work: (talk: Talk) => unknown,
    id = newSecret(),
  ): Promise<Response> => {
    const said: string[] = [];
    const say = (line: string) => {
      said.push(line);
      job.more.resolve(null);
      job.more = Promise.withResolvers();
    };
    const wanted = () => {
      if (!job.waiting && Date.now() - job.left > (opts.jobLeftMs ?? JOB_LEFT_MS))
        throw new Error('stopped: the tw that asked for it waits no longer');
    };
    const awaited = async () => {
      while (!job.waiting) {
        wanted();
        await Bun.sleep(JOB_LOOK_MS);
      }
    };
    const job: Job = {
      // Begun once the job is there for it to talk with.
      answer: agentAnswer(root, async () => {
        await Promise.resolve();
        return work({ say, wanted, awaited });
      }),
      said,
      more: Promise.withResolvers(),
      waiting: 0,
      left: Date.now(),
    };
    jobs.set(id, job);
    void job.answer.then(() => {
      later(JOB_KEPT_MS, () => jobs.delete(id));
    });
    return inTime(id, srv, req);
  };
  /** The agent part's body, a JSON object; anyone else is refused `action`. */
  const agentBody = (req: Request, caller: Caller, action: PostAction) => {
    const sent = agentCalls.get(req);
    if (!sent) return refuse(caller, action) ?? fail(HTTP.NOT_FOUND, 'not found');
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(sent));
    } catch {
      // Said below: it is no object.
    }
    if (!isObject(body) || Array.isArray(body))
      return fail(HTTP.BAD_REQUEST, 'the body is not a JSON object');
    return { body, bytes: sent.byteLength };
  };
  /** `runs`: a step, a ladder, a rung, a deploy, a red or a collect starts (`RUN_STARTS`); the command comes from here alone. */
  const runPost = async (req: Request, s: string, caller: Caller): Promise<Response> => {
    const sent = agentBody(req, caller, AGENT_RUN.STEP);
    if (sent instanceof Response) return sent;
    const { chain, ...fields } = sent.body;
    const action = {
      [CHAIN.RUN]: AGENT_RUN.STEP,
      [CHAIN.LADDER]: AGENT_RUN.LADDER,
      [CHAIN.DEPLOY]: AGENT_RUN.DEPLOY,
      [CHAIN.RED]: AGENT_RUN.RED,
      [CHAIN.COLLECT]: AGENT_RUN.COLLECT,
    }[String(chain)];
    if (!action) return fail(HTTP.BAD_REQUEST, `unknown chain ${JSON.stringify(chain)}`);
    const { max, run } = RUN_STARTS[action];
    const why = refuse(caller, action);
    if (why) return why;
    if (sent.bytes > max)
      return fail(HTTP.PAYLOAD_TOO_LARGE, `runs: the body is over ${String(max / KIB)} KB`);
    const { status, body } = await agentAnswer(root, () => {
      checkId(s);
      return run({ root, s, profile, port: 0 }, fields);
    });
    return respond(status, body);
  };
  /**
   * `runs/:id/report`: the output of a run the agent part works on, and its signs of life. With `end`
   * the answer is the record, once its result is worked out: a job, as that takes the guard. Asked
   * again, also after a restart, the same end gives the same record.
   */
  const reportPost = async (
    req: Request,
    srv: Srv,
    { s, id, caller }: { s: string; id: string; caller: Caller },
  ): Promise<Response> => {
    const sent = agentBody(req, caller, AGENT_RUN.REPORT);
    if (sent instanceof Response) return sent;
    const why = refuse(caller, AGENT_RUN.REPORT);
    if (why) return why;
    const path = `${s}/runs/${id}.json`;
    let end: object | undefined;
    const { status, body } = await agentAnswer(root, () => {
      const report = onlyFields<Report>(REPORT_FIELDS, sent.body);
      const wasQuiet = heard.has(id) && isQuiet(id);
      if (takeReport(root, s, id, report)) ({ end } = report);
      if (!wasQuiet) return;
      // It was shown as lost.
      track(path);
      emit('fs', { path });
      tellPhones(s);
    });
    if (status !== HTTP.OK || !end) return respond(status, body);
    const over = end;
    // A collect ends twice: with its texts, then with its images.
    const job = `${s}.${id}${'images' in over ? '.images' : ''}`;
    if (jobs.has(job)) return inTime(job, srv, req);
    const work = async () => {
      const done = await endedRun(root, s, id, { end: over, origin: webOrigin() });
      if ('wants' in done) return done;
      const routed = done.chain === CHAIN.COLLECT && done.ok && field(done.input, 'template');
      return { ...agentRun(done), ...(routed ? { route: routeOf(root, s)?.lines } : {}) };
    };
    return startJob(req, srv, work, job);
  };
  /**
   * `assets`: an image, by its bytes. With `?run=&want=` one a collect waits for (`takeImage`), with
   * `?screen=&role=&when=` a screenshot, whose pane is written with it (`shot`).
   */
  const assetPost = async (
    req: Request,
    srv: Srv,
    s: string,
    caller: Caller,
  ): Promise<Response> => {
    const query = Object.fromEntries(new URL(req.url).searchParams.entries());
    const isShot = 'screen' in query;
    const why = refuse(caller, isShot ? AGENT_RUN.SHOT : AGENT_RUN.ASSET);
    if (why) return why;
    const bytes = new Uint8Array(agentCalls.get(req) ?? new ArrayBuffer(0));
    if (isShot)
      return startJob(req, srv, () => {
        checkId(s);
        return shot(root, s, bytes, onlyFields<Parameters<typeof shot>[3]>(SHOT_FIELDS, query));
      });
    const { status, body } = await agentAnswer(root, () => {
      const { run, want } = onlyFields<{ run: string; want: string }>(ASSET_FIELDS, query);
      return { asset: takeImage(root, s, run, Number(want), bytes) };
    });
    return respond(status, body);
  };
  /** `follow`: the page's messages for `tw watch` (`followChats`). */
  const followPost = async (req: Request, srv: Srv, caller: Caller): Promise<Response> => {
    const sent = agentBody(req, caller, AGENT_FOLLOW);
    if (sent instanceof Response) return sent;
    const why = refuse(caller, AGENT_FOLLOW);
    if (why) return why;
    srv.timeout(req, JOB_TIMEOUT_S);
    const { status, body } = await agentAnswer(root, () =>
      followChats(root, onlyFields<Follow>(FOLLOW_FIELDS, sent.body), req.signal),
    );
    return respond(status, body);
  };
  /**
   * Claude's last answer of a turn, for the page's chat and nothing else: redacted whole and only then
   * cut, so no secret is left in part. None when the agent sent the same text itself since `from`.
   */
  const keepAnswer = async (s: string, from: number, at: number, answer: string | null) => {
    const kept: LiveAnswer = { at };
    try {
      if (answer === null) throw new Error('too long to send');
      // As the guard reads what `tw send` gets, so that the same text stays the same.
      const { text } = await redactAll(normalize(answer).text, defaultDeps(root));
      const plain = (x: unknown) => String(x).replace(/\s+/g, ' ').trim();
      const sent = chatLines(root, s).some(
        (e) =>
          e.from === FROM.CLAUDE &&
          e.kind === 'text' &&
          Date.parse(String(e.ts)) >= from &&
          plain(e.text) === plain(text),
      );
      if (sent) return;
      const all = [...text];
      kept.html = markdownHtml(all.slice(0, MAX_LIVE_ANSWER).join(''));
      if (all.length > MAX_LIVE_ANSWER) kept.cut = true;
    } catch {
      // The chat says that it is in the terminal.
    }
    if (!sessions.has(s)) return;
    liveNow.answer(s, kept);
    tellLive(s, { answers: liveNow.answersOf(s) });
  };
  /** `live`: what the agent's hooks saw. Never saved, and never given to an agent. */
  const livePost = async (req: Request, caller: Caller): Promise<Response> => {
    const sent = agentBody(req, caller, AGENT_LIVE);
    if (sent instanceof Response) return sent;
    const why = refuse(caller, AGENT_LIVE);
    if (why) return why;
    if (sent.bytes > SHORT_BODY)
      return fail(HTTP.PAYLOAD_TOO_LARGE, `live: the body is over ${String(SHORT_BODY_KIB)} KB`);
    const { status, body } = await agentAnswer(root, () => {
      const { conversation: id, ...told } = liveReport(sent.body);
      const s = told.event === 'session' ? told.session : liveNow.sessionOf(id);
      const session = s === undefined ? undefined : (sessions.get(s) ?? load(s));
      if (s === undefined || !session || session.closed)
        throw new NoSessionError(`conversation ${id} has named no open session`);
      const now = Date.now();
      let changed = [s];
      if (told.event === 'stop' && (told.answer === null || told.answer?.trim())) {
        const { turn = '', answer, at } = told;
        const from = liveNow.answering(id, `${turn} ${letterDigest(String(answer))}`);
        if (from !== undefined) void keepAnswer(s, from, Math.min(at, now), answer);
      }
      if (told.event === 'session') changed = liveNow.bind(id, s, now);
      else liveNow.report(id, told, now);
      for (const x of changed) tellLive(x);
    });
    return respond(status, body);
  };
  /** A run for `tw wait`, which may wait for its end; never what the page said and the guard held. */
  const runForAgent = async (req: Request, srv: Srv, s: string, id: string): Promise<Response> => {
    srv.timeout(req, JOB_TIMEOUT_S);
    const query = Object.fromEntries(new URL(req.url).searchParams.entries());
    let page = false;
    const { status, body } = await agentAnswer(root, async () => {
      const wait = waitIn(query);
      const run = await waitRun(root, s, id, wait / SECONDS_PER_MINUTE);
      page = run.chain === CHAIN.GUARD && field(run.input, 'flow') === 'page';
      return agentRun(run);
    });
    return page
      ? fail(HTTP.FORBIDDEN, 'the agent part may not read what the guard said of a page message')
      : respond(status, body);
  };
  /** `asks` of session `path`, or of the profile (''): asks for an approval, which this app holds from then on (`heldAsks`). */
  const openAskPost = (req: Request, srv: Srv, path: string, caller: Caller) => {
    const sent = agentBody(req, caller, AGENT_ASK.OPEN);
    if (sent instanceof Response) return sent;
    const why = refuse(caller, AGENT_ASK.OPEN);
    if (why) return why;
    const job = `${path}.ask.${String(sent.body.key)}`;
    if (jobs.has(job)) return inTime(job, srv, req);
    const work = async () => {
      if (path) checkId(path);
      const form = askForm(root, path, sent.body, webOrigin());
      const { key, re, minutes = ASK_MINUTES, instead, s = path, open } = form;
      if (re !== undefined) ackTarget(root, s, re, ACK.WORKING);
      if (instead !== undefined && heldAsks.has(`${s}/${instead}`))
        throw new UsageError(`the app still holds ask ${instead}: it is not to be replaced`);
      // Sent again when its job is forgotten already, or after a restart.
      const known =
        [...heldAsks.values()].find((x) => x.rec.key === key) ??
        replaced(root, s, { key, instead });
      const held =
        known ??
        (await open({ key, instead, minutes }).catch((err: unknown) => {
          throw forOlder(req.headers.get(AGENT_HEADER.CONTRACT), err);
        }));
      if (held === null) return { result: { confirmed: [] } }; // no step waits for the user
      if (re !== undefined)
        chat(root, s, { from: FROM.CLAUDE, kind: CHAT_KIND.ACK, re, state: ACK.DONE });
      if (held.result) return { result: held.result };
      const { id, action, expires } = held.rec;
      heldAsks.set(`${s}/${id}`, held);
      const { detail } = held.rec;
      const changed =
        action === ASK_ACTION.STEPS &&
        instead !== undefined &&
        askOf(root, s, instead).detail !== detail;
      return {
        ask: id,
        action,
        left_ms: Date.parse(expires) - Date.now(),
        ...(changed ? { changed } : {}),
        ...(path ? {} : { s }),
      };
    };
    return startJob(req, srv, work, job);
  };
  /**
   * How ask `id` ended, waiting for it up to `?wait=`: `{state, result?}`. 404 for one this app does not
   * hold, whatever its file says: `tw ask` then asks again.
   */
  const askForAgent = async (req: Request, srv: Srv, s: string, id: string): Promise<Response> => {
    srv.timeout(req, JOB_TIMEOUT_S);
    const query = Object.fromEntries(new URL(req.url).searchParams.entries());
    const held = heldAsks.get(`${s}/${id}`);
    const { status, body } = await agentAnswer(root, async () => {
      const wait = waitIn(query);
      if (!RUN_ID.test(id)) throw new UsageError(BAD_ASK_ID);
      if (!held) return {};
      const until = Date.now() + wait * MS_PER_SECOND;
      for (;;) {
        const cur = held.result ? null : loadAsk(askFile(root, s, id));
        // Approved in its file alone: nobody approved it here.
        if (cur?.state === ASK_STATE.APPROVED)
          held.result = askResult(held.rec, 'invalid', { reason: 'not approved on the page' });
        else if (cur) held.result ??= endedAsk(root, s, held.rec, cur) ?? undefined;
        if (held.result) return { state: 'ended', result: held.result };
        if (Date.now() >= until || req.signal.aborted) return { state: ASK_STATE.PENDING };
        await Bun.sleep(ASK_POLL_MS);
      }
    });
    return status === HTTP.OK && !held
      ? fail(HTTP.NOT_FOUND, `the app does not hold ask ${id}: it was restarted since`)
      : respond(status, body);
  };
  const cancelPost = async (req: Request, s: string, id: string, caller: Caller) => {
    const sent = agentBody(req, caller, AGENT_ASK.CANCEL);
    if (sent instanceof Response) return sent;
    const why = refuse(caller, AGENT_ASK.CANCEL);
    if (why) return why;
    const { status, body } = await agentAnswer(root, () => {
      onlyFields({}, sent.body);
      checkId(s);
      return cancelAsk(root, s, id);
    });
    return respond(status, body);
  };
  /** `asks/:id/carry`: what `tw do` may do next (`carryAsk`). Safe to repeat. */
  const carryPost = async (req: Request, s: string, id: string, caller: Caller) => {
    const sent = agentBody(req, caller, AGENT_ASK.CARRY);
    if (sent instanceof Response) return sent;
    const why = refuse(caller, AGENT_ASK.CARRY);
    if (why) return why;
    const { status, body } = await agentAnswer(root, () => {
      const o = onlyFields<CarryBody>(CARRY_FIELDS, sent.body);
      checkId(s);
      return carryAsk(root, s, id, { ...o, origin: webOrigin() });
    });
    return respond(status, body);
  };
  /** `act` on session `s`, or on the profile (''): its `do`, one `MAY` allows, with its own fields. */
  const actPost = (req: Request, srv: Srv, s: string, caller: Caller) => {
    const sent = agentBody(req, caller, AGENT_ACT.WINDOW);
    if (sent instanceof Response) return sent;
    const { body, bytes } = sent;
    const { do: name, ...fields } = body;
    const action = Object.values(AGENT_ACT).find((x) => x === name);
    const spec = action && (s ? SESSION_ACTS : PROFILE_ACTS)[action];
    if (!action || !spec) return fail(HTTP.BAD_REQUEST, `unknown do ${JSON.stringify(name)}`);
    const { max, run } = spec;
    const why = refuse(caller, action);
    if (why) return why;
    if (bytes > max)
      return fail(HTTP.PAYLOAD_TOO_LARGE, `${action}: the body is over ${String(max / KIB)} KB`);
    const job = isString(fields.job) && SECRET.test(fields.job) ? fields.job : undefined;
    if (job !== undefined && jobs.has(job)) return inTime(job, srv, req);
    const work = (talk: Talk) => {
      if (s) checkId(s);
      return run({ root, s, profile, port: srv.port ?? 0, ...talk }, fields);
    };
    return startJob(req, srv, work, job);
  };
  /** `read/<what>` of session `s`, or of the profile (''). */
  const agentGet = (req: Request, srv: Srv, s: string, what: string): Get | Response => {
    const read = Object.values(AGENT_READ).find((x) => x === `read/${what}`);
    const spec = read && (s ? SESSION_READS : PROFILE_READS)[read];
    if (!read || !spec) return fail(HTTP.NOT_FOUND, 'not found');
    const { searchParams } = new URL(req.url);
    const query = Object.fromEntries(searchParams.entries());
    const go = () => {
      if (s) checkId(s);
      const asked = onlyFields<Record<string, string>>(spec.fields, query);
      return spec.go({ root, s, profile, port: srv.port ?? 0 }, asked, (name) =>
        searchParams.getAll(name),
      );
    };
    return [read, () => startJob(req, srv, go)];
  };

  /** The routes, past a listener's gate: the local page's requests and a paired device's. */
  const route = async (req: Request, srv: Srv): Promise<Response> => {
    const post = req.method === 'POST';
    if (!post && req.method !== 'GET') return fail(HTTP.METHOD_NOT_ALLOWED, 'GET or POST only');
    const url = new URL(req.url);
    let seg: string[];
    try {
      // Decoded per segment: `%2e%2e%2f` becomes `../` inside one segment and fails its check.
      seg = url.pathname.split('/').slice(1).map(decodeURIComponent);
    } catch {
      return fail(HTTP.BAD_REQUEST, 'bad percent-encoding');
    }
    const caller = callerOf(req);
    if (!post) {
      const get = getRoute(req, srv, seg, caller);
      if (get instanceof Response) return get;
      const [read, answer, at] = get;
      const why = readRefusal(caller.kind, read, root, at);
      if (why !== null) return fail(HTTP.FORBIDDEN, why);
      // What an older app doesn't know it must not drop quietly. `read/` checks its own fields.
      const plain = caller.kind === CALLER.AGENT && !read.startsWith('read/');
      const own = read === AGENT_READ.JOB ? 'from' : undefined;
      const extra = plain ? [...url.searchParams.keys()].find((x) => x !== own) : undefined;
      return extra === undefined ? answer() : fail(HTTP.BAD_REQUEST, `unknown field ${extra}`);
    }
    if (seg[0] !== 'api') return fail(HTTP.NOT_FOUND, 'not found');
    // Each POST is one action that `MAY` allows its caller or not (403); `event` reads its action
    // from its body.
    const gate = (action: PostAction, go: () => Response | Promise<Response>) =>
      refuse(caller, action) ?? go();
    if (seg[1] === 'phone') {
      const [verb = '', id = '', last = ''] = seg.slice(2);
      const m = seg.length - 2;
      if (m === 1 && verb === 'pair')
        return gate(POST_ACTION.PAIR, () => pairFromPage(req, caller));
      if (m === 2 && verb === 'pair' && id === 'challenge')
        return gate(POST_ACTION.PAIR, () => pairChallenge(caller));
      if (m === 2 && verb === 'pair' && id === 'cancel')
        return gate(POST_ACTION.PAIR_CANCEL, () => cancelPairFromPage(req));
      if (m === WHAT_A_B && verb === 'devices' && last === 'revoke')
        return gate(POST_ACTION.REVOKE, () => revokeFromPage(id));
      return fail(HTTP.NOT_FOUND, 'not found');
    }
    if (seg[1] === 'store') {
      if (seg.length === 2) return gate(POST_ACTION.STORE, () => storeSet(req, srv, caller));
      if (seg.length === STORE_CHALLENGE_SEGS && seg[2] === 'challenge')
        return gate(POST_ACTION.STORE, () => storeChallenge(req, srv, caller));
      return fail(HTTP.NOT_FOUND, 'not found');
    }
    if (seg.length === 2 && seg[1] === 'act') return actPost(req, srv, '', caller);
    if (seg.length === 2 && seg[1] === 'asks') return openAskPost(req, srv, '', caller);
    if (seg.length === 2 && seg[1] === 'follow') return followPost(req, srv, caller);
    if (seg.length === 2 && seg[1] === 'live') return livePost(req, caller);
    if (seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'act')
      return actPost(req, srv, seg[2] ?? '', caller);
    if (seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'runs')
      return runPost(req, seg[2] ?? '', caller);
    if (seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'assets')
      return assetPost(req, srv, seg[2] ?? '', caller);
    if (seg.length === SESSION_SEGS + 1 && seg[1] === 's' && seg[SESSION_SEGS] === 'asks')
      return openAskPost(req, srv, seg[2] ?? '', caller);
    const [run = '', last] = seg.slice(SESSION_SEGS + 1);
    if (
      seg.length === SESSION_SEGS + WHAT_A_B &&
      seg[1] === 's' &&
      seg[SESSION_SEGS] === 'asks' &&
      last === 'cancel'
    )
      return cancelPost(req, seg[2] ?? '', run, caller);
    if (
      seg.length === SESSION_SEGS + WHAT_A_B &&
      seg[1] === 's' &&
      seg[SESSION_SEGS] === 'asks' &&
      last === 'carry'
    )
      return carryPost(req, seg[2] ?? '', run, caller);
    if (seg.length === SESSION_SEGS + WHAT_A_B && seg[1] === 's' && last === 'report')
      return seg[SESSION_SEGS] === 'runs'
        ? reportPost(req, srv, { s: seg[2] ?? '', id: run, caller })
        : fail(HTTP.NOT_FOUND, 'not found');
    const at = sessionPath(seg);
    if (at instanceof Response) return at;
    const { s, session, what, a, b, n } = at;
    if (what === 'event' && n === 1) {
      // Who may do none of its kinds is refused before the body is read, whatever it says.
      const any = EVENT_ACTIONS.find((action) => refusal(caller.kind, action) === null);
      return gate(any ?? POST_ACTION.TEXT, () => event(req, s, session, srv, caller));
    }
    if (what === 'passkey' && n === 2)
      return gate(POST_ACTION.PASSKEY, () => passkeyPost(req, s, a, caller));
    if (what === 'asks' && n === WHAT_A_B)
      return gate(POST_ACTION.ANSWER, () => askPost(req, s, a, b, caller));
    if (what === 'kill' && (n === 2 || n === WHAT_A_B))
      return gate(POST_ACTION.KILL, () => killPost(s, a, b));
    if (what === 'close' && n === 1)
      return gate(POST_ACTION.CLOSE, () => closePost(req, s, { session, srv, caller }));
    if (what === 'close' && n === 2 && a === 'challenge')
      return gate(POST_ACTION.CLOSE, () => closeChallenge(req, s, caller));
    if (what === 'guard' && n === 1) return gate(POST_ACTION.GUARD, () => guardSet(req, s, caller));
    if (what === 'guard' && n === 2 && a === 'challenge')
      return gate(POST_ACTION.GUARD, () => guardChallenge(s, caller));
    return fail(HTTP.NOT_FOUND, 'not found');
  };

  // ---- phone mode: the setup and LAN listeners (see the docblock) ----

  let lanName: string | undefined;
  const phoneHost = () => (lanName ??= (opts.host ?? lanHost()).toLowerCase());
  const phone: {
    lan: Listener | null;
    setup: Listener | null;
    tls: LanTls | null;
    /** `tlsStamp()` when `tls` was read. */
    stamp: string;
    /** The last error said, so the poll says it once. */
    error: string;
    stopped: boolean;
  } = {
    lan: null,
    setup: null,
    tls: null,
    stamp: '',
    error: '',
    stopped: false,
  };
  const report = (text: string) => {
    if (text !== phone.error) console.error(`phone mode: ${text}`);
    phone.error = text;
  };
  /** The TLS files' stat: it changes when another process (tw pair) makes one again. */
  const tlsStamp = () =>
    [PHONE_FILE.AUTHORITY, PHONE_FILE.HOST]
      .map((f) => {
        const st = statSync(join(root, PHONE_FILE.TLS_DIR, f), {
          throwIfNoEntry: false,
        });
        return st ? `${String(st.mtimeMs)}:${String(st.size)}:${String(st.ino)}` : '-';
      })
      .join('|');

  /** POST /pair {code}: uses the live code up and pairs the device (see `redeemPairing`). */
  const pairPost = async (req: Request) => {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const code = typeof body.code === 'string' ? body.code : '';
    const paired = redeemPairing(root, code, req.headers.get('user-agent') ?? '');
    if (!paired)
      return fail(
        HTTP.UNAUTHORIZED,
        'this pairing code is used, expired or wrong: choose Pair a phone on the computer again',
      );
    void syncPhone(); // the code is used up: the setup listener stops
    const { id, name } = paired.device;
    tellAll({ kind: CHAT_KIND.PAIRED, device: { id, name } });
    return Response.json(
      { ok: true, device: id, name, go: '/' },
      {
        headers: {
          ...HEADERS,
          'Set-Cookie': deviceCookie(profile, paired.token),
        },
      },
    );
  };

  /** The LAN listener's gate (see the docblock), then the same routes as the local page's. */
  const lanFetch = async (req: Request, srv: Srv): Promise<Response> => {
    // Host on every request (DNS rebinding), Origin on every POST; browsers send them lowercased.
    const self = `${phoneHost()}:${String(srv.port)}`;
    if (req.headers.get('host') !== self) return fail(HTTP.FORBIDDEN, 'foreign Host');
    if (req.headers.has(AGENT_HEADER.REQUEST))
      return fail(HTTP.FORBIDDEN, 'the agent’s key works on this computer alone');
    const post = req.method === 'POST';
    if (post && req.headers.get('origin') !== `https://${self}`)
      return fail(HTTP.FORBIDDEN, 'foreign or missing Origin');
    if (new URL(req.url).pathname === PAIR_PATH) {
      if (post) return pairPost(req);
      if (req.method !== 'GET') return fail(HTTP.METHOD_NOT_ALLOWED, 'GET or POST only');
      return new Response(PAIR_HTML, {
        headers: {
          ...HTML_HEADERS,
          'Content-Security-Policy': csp(PAIR_JS),
          'Referrer-Policy': 'no-referrer',
        },
      });
    }
    const cookie = cookieValue(req.headers.get('cookie'), DEVICE_COOKIE[profile]);
    const device = cookie === null ? null : deviceByToken(root, cookie);
    if (!device && !post && new URL(req.url).pathname === '/')
      return new Response(UNPAIRED_HTML, { status: HTTP.UNAUTHORIZED, headers: HTML_HEADERS });
    if (!device)
      return fail(
        HTTP.UNAUTHORIZED,
        'this device is not paired: choose Pair a phone on the computer and open its link',
      );
    touchDevice(root, device);
    lanCaller.set(req, { device, origin: `https://${self}` });
    return route(req, srv);
  };

  /** The setup listener: the page and the authority's certificate, nothing else. */
  const setupFetch = (req: Request): Response => {
    const tls = phone.tls;
    const path = new URL(req.url).pathname;
    if (req.method !== 'GET' || !tls) return fail(HTTP.NOT_FOUND, 'not found');
    if (path === SETUP_PATH.PAGE)
      return new Response(setupHtml(tls.fingerprint), {
        headers: HTML_HEADERS,
      });
    if (path === SETUP_PATH.CA)
      return new Response(tls.caDer, {
        headers: {
          ...HEADERS,
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': 'attachment; filename="tree-web-ca.crt"',
        },
      });
    return fail(HTTP.NOT_FOUND, 'not found');
  };

  /** A listener on every interface (https with `tls`), or null, said once, when it can't bind. */
  const listen = (
    port: number,
    handler: (req: Request, srv: Srv) => Response | Promise<Response>,
    tls?: LanTls,
  ): Listener | null => {
    const fetch = async (req: Request, srv: Srv) => {
      try {
        return await handler(req, srv);
      } catch (err) {
        return fail(HTTP.INTERNAL_SERVER_ERROR, message(err));
      }
    };
    const common = {
      hostname: '0.0.0.0',
      port,
      maxRequestBodySize: MAX_JSON,
      fetch,
    };
    try {
      return tls
        ? Bun.serve({ ...common, tls: { cert: tls.cert, key: tls.key } })
        : Bun.serve(common);
    } catch (err) {
      report(`can't listen on port ${String(port)}: ${message(err)}`);
      return null;
    }
  };
  /**
   * Stops a listener and drops its connections. Its port is free at once; the promise is not
   * awaited, as Bun 1.3's never settles for a TLS listener whose event stream was closed just
   * before (a revoked device's, see below).
   */
  const close = (l: Listener | null) => {
    void l?.stop(true);
  };

  /**
   * The listeners as the files say: setup while a pairing code is live, LAN while a code is live
   * or a device is paired, neither otherwise. The TLS files are read again (and the LAN listener
   * started again) when another process changed them or the host certificate is due.
   */
  const syncPhoneNow = async () => {
    if (phone.stopped) return;
    const now = Date.now();
    const devices = loadDevices(root);
    // A revoked device's open event stream ends now, not at its next request.
    for (const [c, id] of deviceStreams) {
      if (devices.some((d) => d.id === id)) continue;
      deviceStreams.delete(c);
      clients.delete(c);
      try {
        c.close();
      } catch {
        // Closed by the device already.
      }
    }
    const live = livePairing(root, now) !== null;
    if (!live) {
      close(phone.setup);
      phone.setup = null;
    }
    if (!live && !devices.length) {
      close(phone.lan);
      phone.lan = null;
      phone.error = '';
      return;
    }
    if (!phone.tls || now >= phone.tls.renewAt || tlsStamp() !== phone.stamp) {
      const tls = await ensureTls(root, phoneHost(), profile, now);
      phone.stamp = tlsStamp();
      if (tls.cert !== phone.tls?.cert) {
        close(phone.lan); // started again below, with the new certificate
        phone.lan = null;
      }
      phone.tls = tls;
    }
    if (phone.stopped) return;
    phone.lan ??= listen(lanPort, lanFetch, phone.tls);
    if (live) phone.setup ??= listen(setupPort, setupFetch);
  };
  let phoneSync: Promise<void> = Promise.resolve();
  /** One sync at a time, in order; a failure is said once and the next sync tries again. */
  const syncPhone = () => {
    phoneSync = phoneSync.then(syncPhoneNow).catch((err: unknown) => {
      report(message(err));
    });
    return phoneSync;
  };

  // ---- Pair a phone, on the local page (the page only: `MAY_READ`, `MAY`) ----

  /** GET /api/phone: what the dialog shows; the pairing's expiry, never its code. */
  const phoneView = async () => {
    await syncPhone();
    const live = livePairing(root);
    const devices = listDevices(root);
    const down = phone.lan === null && (live !== null || devices.length > 0);
    return respond(HTTP.OK, {
      host: phoneHost(),
      lan: phone.lan?.port ?? null,
      setup: phone.setup?.port ?? null,
      ...(down && phone.error ? { error: phone.error } : {}),
      pairing: live ? { expires: live.expires } : null,
      devices,
    });
  };

  /** Challenges to pair a phone: challenge → its expiry (ms). */
  const pairChallenges = new Map<string, number>();
  /**
   * POST /api/phone/pair/challenge → `{sign}`: what the local page's passkey signs to pair a phone
   * (good once, for PAIR_CHALLENGE_MS), or null while it has none.
   */
  const pairChallenge = (caller: Caller) => {
    const key = keyOf(caller);
    if (!key) return respond(HTTP.OK, { sign: null });
    const now = Date.now();
    for (const [c, until] of pairChallenges) if (until < now) pairChallenges.delete(c);
    const challenge = newChallenge();
    pairChallenges.set(challenge, now + PAIR_CHALLENGE_MS);
    return respond(HTTP.OK, { sign: signOptions(key, challenge) });
  };

  /**
   * POST /api/phone/pair {challenge, assertion}: `tw pair` from the page, with the URLs on the ports
   * the listeners got (tests ask for any free one) and each URL's QR code. The only answer that
   * carries the code. A phone approves with its own passkey, so the local one, when there is one,
   * has to agree: its signature over a challenge `pairChallenge` made (400 when it doesn't hold).
   */
  const pairFromPage = async (req: Request, caller: Caller) => {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const key = keyOf(caller);
    if (key) {
      const challenge = typeof body.challenge === 'string' ? body.challenge : '';
      const until = pairChallenges.get(challenge) ?? 0;
      pairChallenges.delete(challenge);
      if (until < Date.now())
        return fail(HTTP.BAD_REQUEST, 'this computer’s passkey has to agree to a new phone');
      try {
        await signedBy(key, body.assertion, challenge);
      } catch (err) {
        return fail(HTTP.BAD_REQUEST, `not paired: ${message(err)}`);
      }
    }
    const host = phoneHost();
    const made = await pair(root, { host, lanPort, setupPort, profile });
    await syncPhone();
    const lan = phone.lan?.port;
    const setup = phone.setup?.port;
    if (lan === undefined || setup === undefined)
      return fail(
        HTTP.SERVICE_UNAVAILABLE,
        `phone mode can't listen on the LAN: ${phone.error || 'see the server log'}`,
      );
    const links = pairLinks(host, lan, setup, made.code);
    return respond(HTTP.OK, {
      ...made,
      ...links,
      lan_port: lan,
      setup_port: setup,
      qr: { setup: qrSvg(links.setup_url), pair: qrSvg(links.pair_url) },
    });
  };

  /**
   * POST /api/phone/pair/cancel {code?}: Pair a phone closed with its code unused. Drops the live
   * code when it is `code` (any live one without), and the listeners follow now, not at the next
   * poll: the setup one stops, and the LAN one too with no phone paired. 200 with no live code as
   * well; never the code.
   */
  const cancelPairFromPage = async (req: Request) => {
    const body = await readBody(req);
    if (body instanceof Response) return body;
    const code = body.code;
    if (code !== undefined && typeof code !== 'string')
      return fail(HTTP.BAD_REQUEST, 'code must be a string');
    const dropped = dropPairing(root, code);
    await syncPhone();
    return respond(HTTP.OK, {
      dropped,
      lan: phone.lan?.port ?? null,
      setup: phone.setup?.port ?? null,
    });
  };

  /** POST /api/phone/devices/:id/revoke: `tw revoke` from the page; its stream ends at once. */
  const revokeFromPage = async (id: string) => {
    if (!DEVICE_ID.test(id)) return fail(HTTP.BAD_REQUEST, 'bad device id');
    const gone = revokeDevice(root, id);
    if (!gone) return fail(HTTP.NOT_FOUND, `no device ${id}`);
    await syncPhone();
    return respond(HTTP.OK, {
      revoked: gone.id,
      name: gone.name,
      devices: loadDevices(root).length,
    });
  };

  const listenHere = () =>
    Bun.serve({
      hostname: '127.0.0.1',
      port: opts.port,
      // A backstop, for the largest body there is: each route answers 413 above its own limit itself.
      maxRequestBodySize: MAX_IMAGE,
      fetch: async (req, srv) => {
        try {
          return await localFetch(req, srv);
        } catch (err) {
          return fail(HTTP.INTERNAL_SERVER_ERROR, message(err));
        }
      },
    });
  const server = onceFree(listenHere);
  const port = server.port ?? opts.port;
  const hosts = new Set([`127.0.0.1:${String(port)}`, `localhost:${String(port)}`]);
  const origins = new Set([...hosts].map((h) => `http://${h}`));
  const sub = subCookie(token, port);
  const letAgentIn = agentDoor(signKey, port);
  // Only once the port is this server's: one that can't start leaves the running one's approvals.
  // What it held to check their answers against went with the last server.
  for (const s of sessionIds(root))
    for (const { id } of openAsks(root, s))
      answerAsk(root, s, id, () => ({ state: ASK_STATE.EXPIRED, why: 'the app restarted' }));
  void syncPhone();

  return {
    port,
    url: `http://127.0.0.1:${String(port)}/`,
    phone: async () => {
      await syncPhone();
      return {
        host: phoneHost(),
        lan: phone.lan?.port ?? null,
        setup: phone.setup?.port ?? null,
      };
    },
    stop: () => {
      phone.stopped = true;
      void phone.lan?.stop(true);
      void phone.setup?.stop(true);
      clearInterval(poll);
      clearInterval(requests);
      clearInterval(heartbeat);
      clearTimeout(scanTimer);
      for (const t of timers) clearTimeout(t);
      rootWatcher?.close();
      for (const w of watches.values()) unwatch(w);
      for (const c of clients) {
        try {
          c.close();
        } catch {
          // Closed by the client already.
        }
      }
      void server.stop(true);
    },
  };
}

// ---- up / down ------------------------------------------------------------------------------

interface Health {
  ok: true;
  pid: number;
  /** Its answer to our random number: what only this root's server can make (`isProof`). */
  proof?: string;
  /** Named to anyone by a server from before the page's access, and by no other. */
  root?: string;
}

const HEALTH_SCHEMA = Joi.object<Health>({
  ok: Joi.valid(true).required(),
  pid: Joi.number().required(),
  proof: TEXT,
  root: TEXT,
});

/**
 * What answers on `port`: `ours` (this root's server), `old` (this root's, of a version from before
 * the page's access), `other-root` (another tree-web), `other` (something else) or `down`.
 */
async function health(
  root: string,
  port: number,
): Promise<{ is: 'ours' | 'old' | 'other-root' | 'other' | 'down'; pid?: number }> {
  pastTheProxy();
  let res: Response;
  const n = newSecret();
  try {
    res = await fetch(`http://127.0.0.1:${String(port)}/health?n=${n}`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  } catch {
    return { is: 'down' };
  }
  const h = shaped(await res.json().catch(() => null), HEALTH_SCHEMA);
  if (!h) return { is: 'other' };
  const old = h.root !== undefined && resolve(h.root) === resolve(root);
  return { is: isProof(root, n, h.proof) ? 'ours' : old ? 'old' : 'other-root', pid: h.pid };
}

/** What `listen` starts, tried again when the port is held: a `tw` that finds no app looks at it with `portFree`. */
function onceFree<T>(listen: () => T): T {
  for (let i = 0; ; i++)
    try {
      return listen();
    } catch (err) {
      if (i === HELD_TRIES || field(err, 'code') !== 'EADDRINUSE') throw err;
      Bun.sleepSync(HELD_MS);
    }
}

/** Whether `port` can be had: by having it for a moment. */
function portFree(port: number): boolean {
  try {
    Bun.listen({
      hostname: '127.0.0.1',
      port,
      socket: { data: () => undefined },
    }).stop(true);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether something other than a tree-web answers on [::1]:<port>. Chrome tries ::1 first for
 * `localhost`, so the page (on localhost, for passkeys) would reach that instead of the server,
 * which binds 127.0.0.1 only.
 */
async function otherOnIpv6(port: number): Promise<boolean> {
  pastTheProxy();
  try {
    const res = await fetch(`http://[::1]:${String(port)}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const body: unknown = await res.json().catch(() => null);
    return !(field(body, 'ok') === true && typeof field(body, 'pid') === 'number');
  } catch {
    return false;
  }
}

/** Who can approve: the local page's passkey and each paired device, for the terminal (`tw up`). */
function approvers(root: string): string[] {
  const day = (iso?: string) => (iso ? ` (${iso.slice(0, ISO_AT.TIME - 1)})` : '');
  const local = loadPasskey(root);
  const devices = loadDevices(root).map(
    (d) => `${d.name} ${d.id}${day(d.created)}${loadPasskey(root, d.id) ? '' : ', no passkey yet'}`,
  );
  return [
    ...(local ? [`Approvals: this computer's passkey${day(local.created)}`] : []),
    ...(devices.length ? [`Paired: ${devices.join('; ')}. Not yours? tw revoke <id>`] : []),
  ];
}

/** Whether `root`'s server runs on `port`; throws why none can start there when something else holds it. */
async function isUp(root: string, port: number): Promise<boolean> {
  let { is } = await health(root, port);
  let free = is === 'down' && portFree(port);
  // Another start may have taken the port since, or holds it for a moment as `portFree` looks.
  for (let i = 0; is === 'down' && !free && i < HELD_TRIES; i++) {
    await Bun.sleep(UP_POLL_MS);
    ({ is } = await health(root, port));
    free = is === 'down' && portFree(port);
  }
  if (is === 'ours') return true;
  if (is === 'old')
    throw new Error(
      'the running server is of an older version, which any program on this computer can read: run tw down, then tw up',
    );
  if (is === 'other-root')
    throw new Error(`port ${String(port)} runs a tree-web with another root; set TREE_WEB_PORT`);
  if (!free) throw new Error(`port ${String(port)} is held by something else; set TREE_WEB_PORT`);
  return false;
}

/**
 * Starts the server detached, with this process's environment, unless it runs; throws why it can't.
 * `prepare` comes before that, also when it runs: a verb of `tw` may have started it, without. Two at
 * once start one (the lock `.start`). In work's own root it
 * starts nothing while the base itself holds sessions of an older version (`oldSessions`): that
 * version moves them into this root, and refuses once a server wrote there.
 */
async function start(
  root: string,
  port: number,
  profile: Profile,
  prepare = () => Promise.resolve(),
): Promise<void> {
  const base = rootsBase();
  const old = isProfileRoot(root, PROFILE.WORK) ? oldSessions(base) : [];
  if (old.length)
    throw new Error(
      `nothing was started: ${base} holds sessions of an older version of tree-web, from before profiles (${old.join(', ')}): convert them with that version first (its tw migrate), then run tw up again`,
    );
  if (await otherOnIpv6(port))
    throw new Error(
      `something else answers on [::1]:${String(port)}; the browser would reach it for localhost. Set TREE_WEB_PORT`,
    );
  await isUp(root, port); // throws why none can start here
  privateRoot(root);
  await prepare();
  await withLongLock(root, '.start', START_LOCK_MS, async () => {
    if (await isUp(root, port)) return;
    const logFile = join(root, 'server.log');
    const from = statSync(logFile, { throwIfNoEntry: false })?.size ?? 0; // this start's lines only
    const log = openSync(logFile, 'a');
    const child = Bun.spawn([process.execPath, NO_ENV_FILE, import.meta.path, 'serve'], {
      windowsHide: true,
      // Not the folder of whoever ran the command: bun would run what a bunfig.toml there names.
      cwd: root,
      env: {
        ...process.env,
        TREE_WEB_PROFILE: profile,
        TREE_WEB_ROOT: root,
        TREE_WEB_PORT: String(port),
      },
      stdin: 'ignore',
      stdout: log,
      stderr: log,
      detached: true,
    });
    closeSync(log);
    child.unref();
    writeFileSync(join(root, 'server.pid'), String(child.pid));
    const result = await waitForServer(root, port, child.exited);
    if (result === 'up') return;
    const url = `http://localhost:${String(port)}/`;
    const said = readFileSync(logFile).subarray(from).toString().trimEnd().split('\n');
    const why =
      result === 'exited'
        ? `the server exited before it answered on ${url}`
        : `no answer on ${url} after ${String(UP_WAIT_MS / MS_PER_SECOND)} s`;
    throw new Error(`${why}; the end of ${logFile}:\n${said.slice(-UP_LOG_LINES).join('\n')}`);
  });
}

/**
 * Starts the server unless it runs (`start`); prints a link that lets one browser in (access.ts; on
 * localhost: passkeys need a host name), alone on stdout (scripts read it), and on stderr the
 * profile first and who can approve (`approvers`).
 */
async function up(root: string, port: number, profile: Profile): Promise<number> {
  if (!port) throw new UsageError('up needs a fixed port (TREE_WEB_PORT is 0)');
  console.error(`tree-web profile ${profile} (root ${root})`);
  await start(root, port, profile, async () => {
    for (const missing of missingTools()) console.error(missing);
    // The page works without it, and says what is missing.
    if (Bun.which('uv'))
      await installJudge(console.error).catch((err: unknown) => {
        console.error(message(err));
      });
    if (oldAuthority(root)) console.error(OLD_AUTHORITY);
  });
  for (const line of approvers(root)) console.error(line);
  console.error(
    `This link lets one browser in, once, within ${String(LINK_MINUTES)} minutes: give it to the user as it is, and do not open it yourself. A browser let in before needs only http://localhost:${String(port)}/`,
  );
  console.log(newLink(root, port));
  return EXIT.OK;
}

/**
 * Waits for `root`'s server just started: `up` once its /health answers, `exited` as soon as its process
 * ends first (it failed at start), `timeout` after `ms` with neither.
 */
export async function waitForServer(
  root: string,
  port: number,
  exited: Promise<unknown>,
  ms = UP_WAIT_MS,
): Promise<'up' | 'exited' | 'timeout'> {
  let gone = false;
  void exited.then(() => {
    gone = true;
  });
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if ((await health(root, port)).is === 'ours') return 'up';
    if (gone) return 'exited';
    await Bun.sleep(UP_POLL_MS);
  }
  return 'timeout';
}

/**
 * `<root>/server.pid` (`file`), the pid in it (0 without one) and whether `ps` shows that pid is a
 * live `tw.ts serve` (`serving`).
 */
async function serverPid(
  root: string,
  port: number,
): Promise<{ file: string; pid: number; serving: boolean }> {
  const file = join(root, 'server.pid');
  const pid = existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0;
  const command = pid > 0 && alive(pid) ? commandOf(pid) : '';
  // Can't tell: ask the port. A pid that something else reused is never stopped.
  const serving =
    command === null
      ? (await health(root, port)).pid === pid
      : command.trim().endsWith('/tw.ts serve');
  return { file, pid, serving };
}

/** Stops the pid in server.pid, and only when `ps` shows it is a `tw.ts serve`. */
async function down(root: string, port: number): Promise<number> {
  const { file: pidFile, pid, serving } = await serverPid(root, port);
  if (!serving) {
    rmSync(pidFile, { force: true });
    console.log(pid > 0 ? `not running (pid ${String(pid)} is not tw.ts serve)` : 'not running');
    return 0;
  }
  const group = -pid;
  try {
    // With what it started, as ^C would: a git of a save that goes on alone meets the next one in the clone.
    process.kill(group, 'SIGTERM');
  } catch {
    process.kill(pid, 'SIGTERM'); // no group of its own: `tw serve` in a terminal's script
  }
  const until = Date.now() + DOWN_WAIT_MS;
  while (Date.now() < until && alive(pid)) Bun.sleepSync(DOWN_POLL_MS);
  rmSync(pidFile, { force: true });
  console.log(`stopped (pid ${String(pid)})`);
  return 0;
}

// ---- the CLI --------------------------------------------------------------------------------

/** `[repo:]name=cmd`; the repo defaults to the first --repo. */
function stepSpec(arg: string, repos: RepoSpec[]): [string, StepDef] {
  const eq = arg.indexOf('=');
  const left = arg.slice(0, eq);
  const colon = left.indexOf(':');
  const repo = colon >= 0 ? left.slice(0, colon) : (repos[0]?.name ?? '');
  if (eq <= 0) throw new UsageError(`--step ${arg}: expected [repo:]name="cmd"`);
  return [colon >= 0 ? left.slice(colon + 1) : left, { repo, cmd: arg.slice(eq + 1) }];
}

/** `tw save`'s and the page's close-and-save's options: git and the snapshot's stand-ins, in tests. */
type SaveOptions = Pick<Parameters<typeof storeSave>[2], 'git' | 'deps' | 'now' | 'host' | 'again'>;

/**
 * `tw save <s>`: store.ts's `storeSave` chain (store, public, pull, the save's own steps,
 * commit, push) as chain `save`, between `begin` and `finish` like `collect`, so its record is
 * `runs/<id>.json` and a card on the page; the save leaves that running record out of itself.
 * Holds the store's lock for the whole run, so a save in the terminal and one from the page take
 * turns. No pane: the save writes none, so no window shows as busy. Needs no summary unless ✗.
 * Its save.json records `profile`, and its brief.md names it as `tw brief` there does.
 */
async function saveSession(
  root: string,
  s: string,
  profile: Profile,
  opts: SaveOptions = {},
): Promise<Run> {
  loadSession(root, s);
  return withStoreLock(root, () => saveLocked(root, s, profile, opts));
}

/** `saveSession` for a caller that holds the store's lock. */
async function saveLocked(root: string, s: string, profile: Profile, opts: SaveOptions) {
  inSession(root, s, () => {
    trustSteps(root, s, loadSession(root, s));
  });
  const id = runId();
  const views = {
    brief: (r: string, x: string) => brief(r, x, profile),
    treeAscii,
  };
  const { input, steps } = storeSave(root, s, {
    views,
    self: id,
    profile,
    ...opts,
  });
  return chained(root, s, CHAIN.SAVE, input, '', steps, { id });
}

/** What `tw forget` reads of a save's output (store.ts `storeSave`'s report). */
const SAVED_SCHEMA = Joi.object<{
  dir: string;
  unchanged: string | null;
  store: { branch: string };
  left_out: { path: string; why: string }[];
}>({
  dir: TEXT.required(),
  unchanged: TEXT.required().allow(null),
  store: Joi.object({ branch: TEXT.required() }).required(),
  left_out: Joi.array()
    .items(Joi.object({ path: TEXT.required(), why: TEXT.required() }))
    .required(),
});

/** `tw forget`'s report: the folder deleted (`freed`), or set aside for its `redacted` files. */
interface Forgotten {
  s: string;
  save: string;
  freed?: number;
  redacted?: string[];
  aside?: string;
  until?: string;
  /** The command that removes the folder set aside now. */
  remove?: string;
  size?: number;
  gone: string[];
  back: string;
}

/** The bytes of every file under `dir`. */
const bytesIn = (dir: string): number =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).reduce((n, rel) => {
    const st = statSync(join(dir, rel), { throwIfNoEntry: false });
    return n + (st?.isFile() ? st.size : 0);
  }, 0);

/**
 * `tw forget <s>`: takes a closed session off this machine once the store's remote has all of it,
 * holding the store's lock throughout. It saves the session first (`saveLocked`), then fetches and
 * compares every file here with the save as the remote holds it (`onlyHere`); an "unchanged" save
 * the store has lost files of is saved again, once. Then the save leaves the clone's checkout
 * (`uncheckSession`) and the folder is deleted, in one go with a last look that nothing changed since
 * the comparison: `freed`, its bytes. With `redacted` files it is set aside instead (`setAside`:
 * `aside`, removed after `until`, or now by `remove`). Throws with the folder where it was
 * when: the session is open (closing is the user's, on the page), a run of it is running or an
 * approval waits, the save failed (the failing step's note), a file differs from the remote's or the
 * guard held it (`heldInSave`), one is there only redacted (unless `redacted`: the user confirmed
 * it), or one is no part of a session. `wanted` throws at each of these looks once nobody waits
 * for the forget, and `awaited` before the folder goes, so a `tw forget` that was stopped deletes nothing. `gone` lists what no save holds: raw worker logs, guard
 * records. `tw resume` brings the session back.
 */
export async function forgetSession(
  root: string,
  s: string,
  profile: Profile,
  {
    redacted = false,
    wanted,
    awaited,
    ...opts
  }: Omit<SaveOptions, 'again'> & { redacted?: boolean } & Partial<
      Pick<Talk, 'wanted' | 'awaited'>
    > = {},
): Promise<Forgotten> {
  const stays = (why: string) => new Error(`${s} stays on this machine: ${why}`);
  const mayGo = () => {
    wanted?.();
    if (!loadSession(root, s).closed)
      throw stays('it is open, and the user closes it on the page (^B s, then x on its row)');
    const [running] = runningRuns(root, s);
    if (running) throw stays(`run ${running.id} (${stepName(running)}) is still running`);
    const [asked] = openAsks(root, s);
    if (asked) throw stays(`approval ${asked.id} still waits (tw ask --cancel ${s} ${asked.id})`);
  };
  const io = {
    git: opts.git ?? runGit,
    deps: { ...defaultDeps(root), ...opts.deps?.guard },
  };
  /** The session saved, and what of it the remote's copy lacks. */
  const saveAndLook = async (again: boolean) => {
    const run = await saveLocked(root, s, profile, { ...opts, again });
    const saved = shaped(run.output, SAVED_SCHEMA);
    if (!run.ok || !saved) {
      const failed = run.steps.find((x) => !x.ok);
      throw stays(`its save failed at ${failed?.name ?? 'start'}: ${failed?.note ?? 'no reason'}`);
    }
    const held = heldInSave(root, s, saved.dir);
    if (held.length)
      throw stays(
        `the guard held ${held.join(', ')} in its save, so only this machine has it whole`,
      );
    await fetchStore(root, io.git);
    const at = { branch: saved.store.branch, stamp: basename(saved.dir) };
    return { saved, only: await onlyHere(root, s, at, io) };
  };
  mayGo();
  const forgotten = async (): Promise<Forgotten> => {
    let { saved, only } = await saveAndLook(false);
    if (only.missing.length && saved.unchanged !== null)
      ({ saved, only } = await saveAndLook(true));
    mayGo();
    if (only.strays.length)
      throw stays(`no save holds ${only.strays.join(', ')}: move what you need first`);
    if (only.missing.length)
      throw stays(`the store does not have ${only.missing.join(', ')} as it is here: run it again`);
    if (only.redacted.length && !redacted)
      throw stays(
        `the store has only a redacted copy of ${only.redacted.join(', ')}, and tw resume brings that one back: when the user says that is fine, tw forget ${s} --redacted`,
      );
    await awaited?.();
    await uncheckSession(root, s, opts.git);
    const dir = join(root, s);
    // The last look and the rename under the session's lock: no other tw writes in between. What a
    // running step or a chat line, which take no lock, still writes is in the folder set aside.
    const { size, aside } = inSession(root, s, () => {
      mayGo();
      if (printHere(root, s) !== only.print)
        throw stays('it changed while it was being saved: run it again');
      return { size: bytesIn(dir), aside: setAside(root, dir) };
    });
    const report = {
      s,
      save: basename(saved.dir),
      gone: saved.left_out.filter((x) => x.why !== WHY.SELF).map((x) => x.path),
      back: `tw resume ${s}`,
    };
    if (only.redacted.length)
      return {
        ...report,
        redacted: only.redacted,
        size,
        aside: aside.dir,
        until: aside.until,
        remove: `rm -rf ${shellWord(dirname(aside.dir))}`,
      };
    // One more look before it is deleted, for what was written without the lock until the rename.
    if (printHere(dirname(aside.dir), s) !== only.print) {
      inSession(root, s, () => {
        renameSync(aside.dir, dir);
      });
      throw stays('it changed while it was being saved: run it again');
    }
    rmSync(dirname(aside.dir), { recursive: true, force: true });
    return { ...report, freed: size };
  };
  return withFolderLock(root, s, () => withStoreLock(root, forgotten));
}

/** `tw resume <s>`'s save and checkouts, who hears of it, and the guard's stand-ins in tests. */
type ResumeOptions = Omit<StoreResumeOptions, 'profile'>;

/**
 * `tw resume <s>`: store.ts's `storeResume` chain (store, pull, pick, guard, repos,
 * worktrees, then the restore's own steps) as chain `resume`, in `profile`: pick refuses a save of
 * the other profile. Its record is saved only once the session is in place, in the restored
 * session (`finish`: runs/<id>.json and its chat line, so it is a card on the page): never into a
 * local session it did not replace, whose newest file a retry compares with the save, nor as a
 * folder with no session in it. How far the guard's in-check is goes to `progress`. The server sees the
 * new session.json, so the session shows on the page, open. Needs no summary unless ✗.
 */
export async function resumeSession(
  root: string,
  s: string,
  profile: Profile,
  opts: ResumeOptions = {},
): Promise<Run> {
  checkId(s);
  const started = new Date();
  const { input, steps, tmp } = storeResume(root, s, {
    ...opts,
    profile,
  });
  const resumed = async () => {
    const record = await runChain(CHAIN.RESUME, input, steps, {
      id: runId(started),
    });
    const run: Run = {
      ...record,
      state: RUN_STATE.RUNNING,
      started: started.toISOString(),
      pid: process.pid,
      pane: '',
    };
    if (!record.ok) return { ...run, state: RUN_STATE.DONE, ended: new Date().toISOString() };
    return finish(root, s, run);
  };
  return withFolderLock(root, s, () =>
    resumed().finally(() => {
      rmSync(tmp, { recursive: true, force: true });
    }),
  );
}

/**
 * `tw resume <query>`: the session picked in code (store.ts `findSession`: an id
 * the store holds, else the one match clear of the rest), then resumed as `tw resume <s>`, the pick
 * and the clone's notes said (`say`): `{run, s?, brief?, says?}`, the last three once it is in place.
 * A query that picks none is `{none}`, the ranked candidates, resuming nothing. The pick is any
 * profile's session: the resume, in `profile`, refuses a save of the other one at its pick step
 * (`resumeSession`), and the brief after it names `profile`.
 */
export async function resumeQuery(
  root: string,
  query: string,
  profile: Profile,
  opts: ResumeOptions & Partial<Pick<Talk, 'say'>> = {},
) {
  const { git, guard: deps, say = () => undefined } = opts;
  const { notes, ...found } = await findSession(root, query, {
    ...(git ? { git } : {}),
    ...(deps ? { guard: deps } : {}),
  });
  for (const note of notes) say(`resume: ${note}`);
  if (found.s === null) return { none: found };
  // These act on one save of one session, or replace what is here: never on a guess.
  if (
    found.by === PICKED_BY.MATCH &&
    (opts.force || opts.at !== undefined || Object.keys(opts.repos ?? {}).length)
  )
    throw new UsageError(
      `${JSON.stringify(query)} is not the id of a session (the closest is ${found.s}): --force, --at and --repo need the exact id`,
    );
  if (found.by === PICKED_BY.MATCH)
    say(
      `resume: ${JSON.stringify(query)} picks ${found.s} (${String(found.score)} of 100, the next ${String(found.next)})`,
    );
  const { s } = found;
  const progress = (line: string) => {
    say(`resume ${s}: ${line}`);
  };
  const run = await resumeSession(root, s, profile, { progress, ...opts });
  if (!run.ok) return { run: shownRun(run) };
  const { steps } = toConfirm(root, s, loadSession(root, s));
  const unconfirmed = steps.length
    ? [
        `${String(steps.length)} step(s) from the store run only once the user confirmed them: ${askFirst(s, hasPasskey(root))}`,
      ]
    : [];
  return {
    run: shownRun(run),
    s,
    brief: brief(root, s, profile),
    says: [...resumeSays(run.output), ...unconfirmed],
  };
}

/**
 * The record without `input` (the agent supplied it, and the file under runs/ keeps it), with
 * `needs_summary` (see `needsSummary`). A run chain's record that needs no summary prints without
 * its log's `tail` too: nothing reads those lines then, and every later step of the agent would
 * read them again. The record on disk and the server's copy keep it.
 */
function shownRun(run: Run) {
  const { input: _input, ...shown } = run;
  const needs = needsSummary(run);
  let { output } = run;
  if (!needs && run.chain === CHAIN.RUN && isObject(output)) {
    const { tail: _tail, ...quiet } = output;
    output = quiet;
  }
  return { ...shown, output, needs_summary: needs };
}

/** `shownRun` for the agent part. A text the guard held may be one it never read: of it only the label. */
function agentRun(run: Run) {
  const shown = shownRun(run);
  if (run.chain !== CHAIN.GUARD || !Array.isArray(run.output)) return shown;
  const output = (run.output as unknown[]).map((r) => {
    if (!isObject(r) || r.ok === true) return r;
    const { text: _text, layers: _layers, ...label } = r;
    return label;
  });
  return { ...shown, output };
}

/**
 * The profile's settings (config.ts), changed first when asked, as `{profile, file, config}`. Half
 * of the Jira setting has no effect: `hint` says which half is missing.
 */
function configState(
  root: string,
  profile: Profile,
  change?: { key: string; value: string | null },
) {
  const config = change ? setConfig(root, change.key, change.value) : readConfig(root);
  if (config === undefined) throw new UsageError(CONFIG_USAGE);
  const hint =
    config.jira && !jiraOf(config)
      ? `Jira links are off until jira.${config.jira.base === undefined ? 'base' : 'keys'} is set too`
      : undefined;
  return { shown: { profile, file: configFile(root), config }, hint };
}

/** Throws when `text` may not become public (lessons.ts `whyPrivate`); how many words were checked. */
function publicOnly(root: string, text: string): number {
  const { problems, words } = whyPrivate(root, text);
  if (problems.length)
    throw new Error(
      `this text could become public, and ${problems.join('; ')}. Nothing was written: say it in general words`,
    );
  return words;
}

/**
 * `tw lessons propose`: the text a lesson would be filed with, as pane `<id>` of window `lessons`,
 * and the question whether to file it, in the bell. Private words and quotes stop it before anything
 * is written, and so does the guard.
 */
async function proposeLesson(
  root: string,
  s: string,
  id: string,
  o: { title: string; text: string },
): Promise<
  | { run: ReturnType<typeof shownRun> }
  | { shown: { id: string; pane: string; q: string; private_words: number } }
> {
  if (!/^[^\n\r]{1,100}$/.test(o.title))
    throw new UsageError('--title: one line, at most 100 characters');
  const { count, sessions } = mayPropose(root, id);
  const text = `# ${o.title}\n\n${o.text}`;
  const words = publicOnly(root, text);
  if (isClosed(root, s)) throw new BusyError(`session ${s} is closed: name an open one`);
  const clean = passedOut(await guard(root, s, 'out', 'lessons', [text]));
  const w = newWindow(root, s, 'lessons');
  const pane = inSession(root, s, () => {
    const slot = paneSlot(root, s, w.id, id, PANE_KIND.MD);
    putPane(root, s, slot, clean);
    return slot.path;
  });
  const asked: Asked = {
    text: `File this lesson as an issue: ${o.title}?`,
    options: [
      { id: ANSWERS.FILE, label: 'File it' },
      { id: ANSWERS.LATER, label: 'Not now' },
      { id: ANSWERS.NEVER, label: 'Never' },
    ],
    context: `Seen ${String(count)} times in ${String(sessions)} sessions. The whole text is in window ${w.id}. Filing it still asks for your approval; Never keeps it quiet for good.`,
  };
  const run = await question(root, s, asked);
  if (!run.ok) return { run: shownRun(run) };
  const listed = field(run.output, 'questions');
  const q = String(field(Array.isArray(listed) ? listed.at(-1) : undefined, 'id'));
  proposed(root, id, { s, q, pane, text: readFileSync(join(root, s, pane), 'utf8') });
  return { shown: { id, pane, q, private_words: words } };
}

/** `tw lessons add`: the page message `msg` of session `s` kept as feedback, and acked. */
async function addLesson(root: string, s: string, msg: string, as?: string) {
  const { lesson, added } = addFeedback(root, s, ackTarget(root, s, msg, ACK.WORKING), as);
  if (added) await ack(root, s, msg, ACK.DONE);
  return lesson;
}

/**
 * `tw step confirm <s>`: the steps a resume brought that nobody confirmed on this machine, each with
 * its command, and the `code` for exactly these; none with a passkey, which alone confirms them then.
 */
function stepsToConfirm(root: string, s: string) {
  const { steps, code } = toConfirm(root, s, loadSession(root, s));
  if (!steps.length) return { steps };
  const next = (passkey: boolean, how: string) =>
    `${askFirst(s, passkey)}: tw step confirm ${s} ${how}`;
  return hasPasskey(root)
    ? { steps, next: next(true, '--bell') }
    : { steps, code, next: next(false, code) };
}

/**
 * `tw step confirm <s> <code>`: confirms them. A step changed in between has another code. Refused once
 * there is a passkey: a code can't prove who said yes.
 */
export function confirmVerb(root: string, s: string, code: string): number {
  if (hasPasskey(root))
    throw new Error(
      `this computer's passkey has to confirm these commands, a code no longer does: tw step confirm ${s} --bell asks the user in the page's bell`,
    );
  const session = loadSession(root, s);
  const now = toConfirm(root, s, session);
  if (!now.steps.length || code !== now.code)
    throw new UsageError(
      `step confirm ${s} ${code}: not the code of the steps to confirm now: ${askFirst(s, false)}`,
    );
  const names = now.steps.map((x) => x.step);
  confirmSteps(root, session, names); // the session as read above, whose code the user confirmed
  console.log(JSON.stringify({ confirmed: names }));
  return EXIT.OK;
}

/** `{not_linked}`: the bare refs of `text` that no one repo of the session has (links.ts); else {}. */
export function notLinked(root: string, s: string, text: string): { not_linked?: string[] } {
  if (!existsSync(sessionFile(root, s))) return {};
  const refs = ambiguousRefs(loadSession(root, s), text);
  return refs.length ? { not_linked: refs } : {};
}

/** `tw changes`: the changed files of session `s`, their paths past the guard. */
async function guardedChanges(root: string, s: string, base: 'HEAD' | 'mr') {
  const session = loadSession(root, s);
  needFolders(root, s, session);
  const out = changesFromGit(session, base);
  // Into the agent: paths are text too, and a file can be named to carry an instruction.
  const paths = out.files.map((f) => `${f.repo}:${f.path}`).join('\n');
  const guarded = await guard(root, s, 'in', 'changes', [paths]);
  const r = guarded.results[0];
  const held = r?.ok ? [] : [heldLabel(r)];
  // Git's own words stay on the page: they can hold any path.
  const failed = out.failed?.map(({ details: _details, ask: _ask, ...x }) => x);
  const noBase = out.no_base?.map(({ ask: _ask, ...x }) => x);
  const shown = {
    ...out,
    ...(noBase && { no_base: noBase }),
    ...(failed && { failed }),
    files: r?.ok ? out.files : [],
  };
  return { ...shown, guard: { run: guarded.run, held } };
}

/** Adds or replaces step `name` in session.json, without collecting the issue again. */
function addStep(root: string, s: string, arg: string): string[] {
  return inSession(root, s, () => {
    const session = loadSession(root, s);
    const [name, def] = stepSpec(
      arg,
      session.repos.map((r) => ({ name: r.name, path: r.path, ref: r.ref })),
    );
    if (!NAME.test(name) || !session.repos.some((r) => r.name === def.repo) || !def.cmd.trim())
      throw new UsageError(`step add ${arg}: expected [repo:]name="cmd" with a session repo`);
    if (waitsForUser(root, s, session, def.cmd))
      throw new UsageError(
        `step add ${arg}: a step from the store has this command: ${askFirst(s, hasPasskey(root))}`,
      );
    session.steps[name] = def;
    confirmSteps(root, session, [name]);
    writeAtomic(sessionFile(root, s), json(session));
    return Object.keys(session.steps);
  });
}

/** The verbs of the app's own program. `tw` starts it for these (start.ts); no request does what they do. */
async function main(argv: string[]): Promise<number> {
  const { pos, values, flags, help } = parseArgs(argv);
  if (help) {
    console.log(ownHelp());
    return EXIT.OK;
  }
  const { profile, root, port, phonePorts } = profileOf();
  const [verb = '', a = '', b = '', c] = pos;
  // `up` looks for sessions of an older version before it makes a root (`oldSessions`).
  if (existsSync(root) || verb === 'pair' || a === 'set') privateRoot(root);
  switch (verb) {
    case 'up':
      return up(root, port, profile);
    case 'down':
      return down(root, port);
    case 'serve': {
      // How the agent part starts the server (start.ts): in the background, and no link is made.
      if (flags.has('detach')) {
        await start(root, port, profile);
        return EXIT.OK;
      }
      try {
        const srv = startServer({ root, port, profile, ...phonePorts() });
        console.log(
          `tree-web on ${srv.url} (profile ${profile}, root ${root}, pid ${String(process.pid)})`,
        );
      } catch (err) {
        // A start that fails ends the process: the watches made before it would keep the process
        // alive, listening on nothing, and `tw up` would wait for it to its limit.
        console.error(message(err));
        process.exit(EXIT.FAILED);
      }
      return 0; // the server keeps the process alive
    }
    case 'step': {
      if (a === 'confirm') {
        if (values.has('re'))
          throw new UsageError(`step confirm takes no --re: ${askFirst(b, hasPasskey(root))}`);
        if (flags.has('bell')) throw new UsageError('step confirm <s> --bell takes no code');
        return confirmVerb(root, b, c ?? '');
      }
      throw new UsageError(
        `step add <s> [repo:]name="cmd" | step confirm <s> [${hasPasskey(root) ? '' : '<code> | '}--bell]`,
      );
    }
    case 'pair': {
      if (loadPasskey(root))
        throw new Error(
          "this computer's passkey has to agree to a new phone: open the page (tw up prints a link), ^B ?, Pair a phone",
        );
      const res = await pair(root, { host: lanHost(), profile, ...phonePorts() });
      const { is } = port > 0 ? await health(root, port) : { is: 'down' as const };
      const server: PairServer = is === 'ours' ? 'up' : is === 'other' ? 'down' : is;
      // The code only on stderr, for the person with the phone; stdout is what the agent keeps.
      console.error(pairingText(res, server));
      const { code: _code, pair_url: _url, ...shown } = res;
      console.log(JSON.stringify({ ...shown, server }, null, 2));
      return 0;
    }
    case 'devices':
      console.log(JSON.stringify(listDevices(root), null, 2));
      return 0;
    case 'revoke': {
      if (!DEVICE_ID.test(a)) throw new UsageError('revoke <device-id> (tw devices lists them)');
      const gone = revokeDevice(root, a);
      if (!gone) {
        console.error(`no device ${a} (tw devices lists them)`);
        return 1;
      }
      const left = listDevices(root).length;
      console.log(JSON.stringify({ revoked: gone.id, name: gone.name, devices: left }));
      return 0;
    }
    case 'passkey': {
      if (a !== 'reset') throw new UsageError('passkey reset');
      // The local page's only: a device's passkey goes with the device (`tw revoke`).
      const removed = withPhoneLock(root, () => {
        const keys = loadPasskeys(root);
        const kept = keys.filter((k) => k.device !== undefined);
        writePasskeys(root, kept);
        return kept.length !== keys.length;
      });
      console.log(JSON.stringify({ removed }));
      return 0;
    }
    case 'store': {
      if (a === 'set' && b && c === undefined) {
        if (hasPasskey(root))
          throw new Error(
            "this computer's passkey has to sign the store's address: open the page (tw up prints a link), ^B ?, Store",
          );
        console.log(JSON.stringify(await setStore(root, b, STORE_BY.TERMINAL), null, 2));
        return 0;
      }
      throw new UsageError('store | store set <url>');
    }
    // Requests of `tw` too. Here for the user, who needs them when the guard blocks all, Claude too.
    case 'guard': {
      if (flags.has('install')) {
        await installJudge(console.error, { force: true });
        return EXIT.OK;
      }
      if (flags.has('selftest')) {
        const tested = await guardSelftest(root, console.error);
        console.log(JSON.stringify(tested, null, 2));
        return tested.ok ? EXIT.OK : EXIT.FAILED;
      }
      throw new UsageError('guard --selftest | --install');
    }
    default:
      throw new UsageError(helpText(verb));
  }
}

if (import.meta.main) {
  sayRunnable();
  try {
    // The launcher starts bun in this folder: back to the user's.
    const from = process.env.TW_FROM;
    delete process.env.TW_FROM;
    if (from) process.chdir(from);
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    console.error(message(err));
    process.exitCode =
      err instanceof UsageError
        ? EXIT.USAGE
        : err instanceof BusyError
          ? EXIT.NOT_NOW
          : EXIT.FAILED;
  }
}
