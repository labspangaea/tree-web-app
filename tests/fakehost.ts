/**
 * Stands in for `gh` and `glab` with an issue tracker's state in a folder, so a test sees what the host
 * would hold: `fakeHost(dir)` writes both programs. A comment is a file, `<thread>/<id>.json`, and every
 * write is a line of `writes`. `set` changes what the host says: who is signed in, whether its projects
 * are public, and the endpoint parts it fails on (`down`) or never answers (`hangs`).
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { field } from '../shared/narrow';
import { mustShape, TEXT } from '../shared/shape';
import Joi from '../shared/vendor/joi';

const EXECUTABLE = 0o755;
const NEVER_MS = 30_000;
const AT = '2026-11-20T03:04:05Z';

interface Says {
  login: string;
  public: boolean;
  down: string[];
  hangs: string[];
}
interface Held {
  id: number;
  author: string;
  body: string;
}
const HELD = Joi.object<Held>({
  id: Joi.number().required(),
  author: TEXT.required(),
  body: TEXT.required(),
});
const SAID = Joi.object<Partial<Says>>();
const SAYS: Says = { login: 'me', public: false, down: [], hangs: [] };

const threadOf = (project: string, issue: string) => `${decodeURIComponent(project)}#${issue}`;
const heldIn = (dir: string, thread: string): Held[] => {
  const at = join(dir, encodeURIComponent(thread));
  if (!existsSync(at)) return [];
  const files = readdirSync(at).sort();
  return files.map((f) => mustShape(f, JSON.parse(readFileSync(join(at, f), 'utf8')), HELD));
};
const keep = (dir: string, thread: string, held: Held) => {
  const at = join(dir, encodeURIComponent(thread));
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, `${String(held.id)}.json`), JSON.stringify(held));
};
const saysIn = (dir: string) => ({
  ...SAYS,
  ...mustShape('says', JSON.parse(readFileSync(join(dir, 'says.json'), 'utf8')), SAID),
});

export function fakeHost(dir: string) {
  const set = (says: Partial<Says>) => {
    writeFileSync(join(dir, 'says.json'), JSON.stringify(says));
  };
  set({});
  const tool = (kind: string) => {
    const bin = join(dir, kind);
    writeFileSync(
      bin,
      `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${import.meta.path}' '${dir}' ${kind} "$@"\n`,
    );
    chmodSync(bin, EXECUTABLE);
    return bin;
  };
  const writes = join(dir, 'writes');
  return {
    gh: tool('gh'),
    glab: tool('glab'),
    set,
    /** The comments of `<project>#<issue>`, oldest first. */
    comments: (thread: string) => heldIn(dir, thread),
    /** A comment that is there already. */
    add: (thread: string, author: string, body: string) => {
      keep(dir, thread, { id: 1 + heldIn(dir, thread).length, author, body });
    },
    writes: () => (existsSync(writes) ? readFileSync(writes, 'utf8').trim().split('\n') : []),
  };
}

const ISSUE = /^(?:repos|projects)\/(.+?)\/issues\/(\d+)$/;
const COMMENTS = /^(?:repos|projects)\/(.+?)\/issues\/(\d+)\/(?:comments|notes)$/;
const ONE_OF_HUB = /^repos\/(.+?)\/issues\/comments\/(\d+)$/;
const ONE_OF_LAB = /^projects\/(.+?)\/issues\/(\d+)\/notes\/(\d+)$/;
const ID_PER_ISSUE = 1000;

/** The host's answer to one call; a throw is its refusal. */
function answer(
  { dir, hostname }: { dir: string; hostname: string },
  endpoint: string,
  method: string,
  body: string,
): unknown {
  const path = endpoint.split('?')[0] ?? '';
  const says = saysIn(dir);
  const shown = (c: Held) => ({
    ...{ id: c.id, body: c.body, created_at: AT, system: false, html_url: 'https://x.example/c' },
    ...{ user: { login: c.author }, author: { username: c.author } },
  });
  if (path === 'user') return { login: says.login, username: says.login };
  const list = COMMENTS.exec(path);
  if (list) {
    const thread = threadOf(list[1] ?? '', list[2] ?? '');
    const held = heldIn(dir, thread);
    if (method === 'GET') return held.map(shown);
    const id = Number(list[2]) * ID_PER_ISSUE + held.length + 1;
    const made = { id, author: says.login, body };
    keep(dir, thread, made);
    return shown(made);
  }
  const hub = ONE_OF_HUB.exec(path);
  const lab = ONE_OF_LAB.exec(path);
  const id = Number(hub?.[2] ?? lab?.[3]);
  if (hub || lab) {
    const thread = threadOf(
      (hub ?? lab)?.[1] ?? '',
      lab?.[2] ?? String(Math.floor(id / ID_PER_ISSUE)),
    );
    const held = heldIn(dir, thread).find((c) => c.id === id);
    if (method !== (hub ? 'PATCH' : 'PUT') || held?.author !== says.login)
      throw new Error('Not Found (HTTP 404)');
    keep(dir, thread, { ...held, body });
    return shown({ ...held, body });
  }
  const issue = ISSUE.exec(path);
  if (issue) {
    const lab = path.startsWith('projects/') ? '/-' : '';
    const url = `https://${hostname}/${decodeURIComponent(issue[1] ?? '')}${lab}/issues/${issue[2] ?? ''}`;
    const texts = { title: 'Totals are wrong', body: 'b', description: 'b', state: 'open' };
    return { ...texts, html_url: url, web_url: url, created_at: AT };
  }
  return { private: !says.public, visibility: says.public ? 'public' : 'private' };
}

if (import.meta.main) {
  const [dir = '', , verb, endpoint = '', ...rest] = process.argv.slice(2);
  const option = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const method = option('--method') ?? 'GET';
  const at = { dir, hostname: option('--hostname') ?? '' };
  const sent = method === 'GET' ? '' : await Bun.stdin.text();
  const says = saysIn(dir);
  if (says.hangs.some((x) => endpoint.includes(x))) await Bun.sleep(NEVER_MS);
  try {
    if (verb !== 'api') throw new Error(`no ${String(verb)} here`);
    if (says.down.some((x) => endpoint.includes(x))) throw new Error('Bad Gateway (HTTP 502)');
    const body = sent ? String(field(JSON.parse(sent), 'body')) : '';
    if (sent) appendFileSync(join(dir, 'writes'), `${method} ${endpoint}\n`);
    console.log(JSON.stringify(answer(at, endpoint, method, body)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
