import { afterAll, expect, it, setDefaultTimeout } from 'bun:test';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasNoFreeText } from '../app/chatline';
import { afterMerge } from '../app/requests';
import { eventHint, workHint, loadSession, notLinked, startServer } from '../app/tw';
import { stubbed } from './stubbed';
import { act, asking, newSession, openedRequest, refusal } from './door.suite';
import { field } from '../shared/narrow';
import { git } from './testkit';

/** The requests a session opened: `tw mr --opened`, the merge the server notices, GitHub's words. */

setDefaultTimeout(20_000);
const { root, stub, repo, start, clean } = stubbed();
const ghBefore = process.env.TREE_WEB_GH;
afterAll(() => {
  process.env.TREE_WEB_GH = ghBefore;
  clean();
});

const WEB = 'https://gitlab.example.com/g/demo';
const HUB = 'https://github.com/acme/demo';
/** `glab` and `gh` as the hosts answer request 14, `state` read from a file. */
const answer = (state: string) => {
  writeFileSync(join(stub, 'state'), state);
};
const lab = { iid: 14, web_url: 'x', title: 'T', description: '', merge_commit_sha: 'abcdef1234' };
const issue = {
  title: 'T',
  html_url: `${HUB}/issues/7`,
  state: 'open',
  created_at: '2026-11-20T03:04:05Z',
};
const own = readFileSync(join(stub, 'glab'), 'utf8').replace('#!/bin/sh\n', '');
writeFileSync(
  join(stub, 'glab'),
  `#!/bin/sh\ncase "$2" in */merge_requests/14) S=$(cat ${stub}/state); [ "$S" = off ] && exit 1; printf '%s' '${JSON.stringify(lab)}' | sed "s/{/{\\"state\\":\\"$S\\",/"; exit ;; esac\n${own}`,
);
writeFileSync(
  join(stub, 'gh'),
  `#!/bin/sh\ncase "$2" in */comments*) echo '[]' ;; *) printf '%s' '${JSON.stringify(issue)}' ;; esac\n`,
);
chmodSync(join(stub, 'gh'), 0o755);
process.env.TREE_WEB_GH = join(stub, 'gh');

const merges = (s: string) =>
  readFileSync(join(root, s, 'chat.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.includes('"merged"'));

it('a merge is noticed once, offline is quiet, and a closed session is not looked at', async () => {
  answer('opened');
  for (const s of ['ask', 'shut']) {
    await start(s);
    const url = `${WEB}/-/merge_requests/14`;
    expect(await openedRequest(root, s, 'app', url)).toEqual({ opened: url, state: 'open' });
  }
  const shut = join(root, 'shut/session.json');
  const session = JSON.parse(readFileSync(shut, 'utf8')) as object;
  writeFileSync(shut, JSON.stringify({ ...session, closed: '2026-11-20T03:04:05Z' }));

  const srv = startServer({ root, port: 0, lanPort: 0, setupPort: 0, requestMs: 50 });
  try {
    answer('off');
    await Bun.sleep(400);
    expect(merges('ask')).toEqual([]);
    answer('merged');
    for (let i = 0; i < 100 && !merges('ask').length; i++) await Bun.sleep(50);
    await Bun.sleep(300);
  } finally {
    srv.stop();
  }
  const [line = '', more] = merges('ask');
  expect(more).toBeUndefined();
  expect(JSON.parse(line)).toMatchObject({ from: 'chain', kind: 'merged', repo: 'app', n: 14 });
  expect(hasNoFreeText(line)).toBe(true);
  expect(merges('shut')).toEqual([]);
  expect(loadSession(root, 'ask').requests).toEqual([
    { repo: 'app', n: 14, state: 'merged', merged: 'abcdef1234' },
  ]);
  const brief = await asking(root, (ask) => ask('/api/s/ask/read/brief'));
  expect(field(brief, 'text')).toContain(
    `app!14 · MR merged as abcdef1 · ${WEB}/-/merge_requests/14`,
  );
  await start('ask'); // a refresh keeps it
  expect(loadSession(root, 'ask').requests).toHaveLength(1);
  const merge = { kind: 'merged', repo: 'app', n: 14 };
  expect(eventHint(root, 'ask', merge).next).toStartWith('tw ');
  // What follows a merge is work too: the page's progress window can say so.
  expect(workHint(root, 'ask', merge).progress).toStartWith('tw progress ask ');
});

it('after a merge: the deploy when one is set, else what still waits, else the close', () => {
  const session = loadSession(root, 'ask');
  expect(afterMerge('ask', session, 'app', 14, true)).toBe(
    'tw deploy ask --app app=abcdef1234 --detach',
  );
  expect(afterMerge('ask', session, 'app', 14, false)).toContain('close this session');
  const requests = [...(session.requests ?? []), { repo: 'app', n: 15, state: 'open' as const }];
  expect(afterMerge('ask', { ...session, requests }, 'app', 14, false)).toBe(
    'tw brief ask (still open: app 15)',
  );
});

it('--opened takes only a request of that repo', async () => {
  await start('wrong');
  for (const url of [`${WEB}/-/issues/14`, `${HUB}/pull/14`]) {
    const record = { do: 'request', repo: 'app', url, state: 'open' };
    expect(await refusal(act(root, 'wrong', record))).toMatchObject({
      exit: 2,
      message: expect.stringContaining(`expected ${WEB}/-/merge_requests/<n>`) as unknown,
    });
  }
});

it('names the bare refs of a text that link nowhere, and none when each links', () => {
  expect(notLinked(root, 'nobody', 'see #9')).toEqual({});
  expect(notLinked(root, 'wrong', 'see #9')).toEqual({});
});

it('on GitHub a request closes with GitHub’s words, and the images say what to do', async () => {
  git(repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/demo.git');
  const repos = [{ name: 'app', path: repo, ref: 'HEAD' }];
  const made = await newSession(root, 'hub', { issue: ['app#7', 'app#8'], repos, steps: {} });
  expect(made.ok).toBe(true);
  const material = await asking(root, (ask) => ask('/api/s/hub/read/mr?repo=app'));
  expect(field(material, 'refs')).toBe('Closes #7, closes #8');
  const image = `/api/s/hub/asset/${'a'.repeat(52)}.png`;
  const text = [
    ...['## What', `![x](${image})`],
    ...['## Endpoint changes: request and response, before vs after', 'c'],
    ...['## Words around the code', 'x'],
  ].join('\n\n');
  const final = async (uploads: object) =>
    field(await act(root, 'hub', { do: 'mr', repo: 'app', text, uploads }), 'mr');
  expect((await refusal(final({}))).message).toContain('GitHub has no command for it');
  const link = 'https://github.com/user-attachments/assets/25addea2-357a-42c0-a1c8-fba0163382cc';
  for (const value of [`![x](${link})`, `<img width="9" alt="x" src="${link}" />`]) {
    const made = await final({ [`${'a'.repeat(52)}.png`]: value });
    expect(field(made, 'text')).toContain(`![x](${link})`);
    expect(field(made, 'next')).toBe(`once it is open: tw mr hub app --opened ${HUB}/pull/<n>`);
  }
});
