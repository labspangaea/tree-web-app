import { afterAll, expect, it, setDefaultTimeout } from 'bun:test';
import { readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { splitWindow, type Run, type RunOutput } from '../app/tw';
import { stubbed } from './stubbed';
import { freePort, git } from './testkit';
import { addStep, asking, ladder, newSession, runStep } from './door.suite';
import { field } from '../shared/narrow';

/** What a step's run says when the shell's exit code says too little (a pipe, a child left running). */

setDefaultTimeout(20_000);
const { dirs, root, repo, tw, start, clean } = stubbed();
afterAll(clean);
const FAILS = `printf ' 0 pass\\n 1 fail\\nRan 1 test across 1 file. [5.00ms]\\n' | cat`;
const step = (s: string, name: string, cmd: string) => addStep(root, s, `app:${name}=${cmd}`);
/** Step `name` as an agent part reports it that ran it itself and wrote `log`: its record. */
const reported = async (s: string, name: string, log: string, end: object) => {
  const at = `/api/s/${s}/runs` as const;
  const ended = await asking(root, async (ask) => {
    const begun = await ask(at, { chain: 'run', step: name, pid: process.pid });
    const said = { seq: 1, log, end: { exit: 0, ms: 1, left: false, commit: '', ...end } };
    return ask(`${at}/${String(field(begun, 'run'))}/report`, said);
  });
  const file = join(root, s, 'runs', `${String(field(ended, 'id'))}.json`);
  return JSON.parse(readFileSync(file, 'utf8')) as Run<RunOutput>;
};

it('a step whose log shows an error is ✗ although the shell exits 0, and the ladder stops there', async () => {
  await start('pipe');
  await step('pipe', 't', FAILS);
  await step('pipe', 'a', 'echo fine');
  expect((await runStep(root, 'pipe', 't')).ok).toBe(false);
  const run = await ladder(root, 'pipe', ['t', 'a']);
  expect(run).toMatchObject({
    ok: false,
    output: {
      rungs: [
        { step: 't', level: 'error' },
        { step: 'a', run: null, text: 'not run: an earlier rung failed' },
      ],
    },
  });
});

it('the MR shows each rung as its latest run left it, with that run’s commit and time', async () => {
  await start('late');
  await step('late', 't', 'test ! -e broken');
  await step('late', 'a', 'echo fine');
  expect((await ladder(root, 'late', ['t', 'a'])).ok).toBe(true);
  const sha = git(repo, 'rev-parse', '--short=7', 'HEAD');
  const broke = { exit: 1, commit: `${sha} + uncommitted changes` };
  expect((await reported('late', 't', '', broke)).ok).toBe(false);
  expect((await reported('late', 'a', 'fine\n', { commit: sha })).ok).toBe(true);
  const mr = await asking(root, (ask) => ask('/api/s/late/read/mr?repo=app'));
  const text = String(field(mr, 'ladder'));
  expect(text).toMatch(new RegExp(`\\| t \\|.*\\| ✗ .*${sha} \\+ uncommitted changes, 20\\d\\d-`));
  expect(text).toMatch(new RegExp(`\\| a \\|.*\\| ✓ .*${sha}, 20\\d\\d-`));
});

it('a step whose child the agent part had to stop is ▲ at best, and says so', async () => {
  await start('child');
  await step('child', 't', 'echo done');
  const run = await reported('child', 't', 'done\n', { left: true });
  expect(run).toMatchObject({ ok: true, output: { exit: 0, tail: ['done'] } });
  expect(run.output?.result).toMatchObject({ level: 'warning' });
  expect(run.output?.result.text).toContain('left a process running');
});

it('a log gitleaks never read says so in the run', async () => {
  await start('noleaks');
  await step('noleaks', 't', 'echo fine');
  const before = process.env.TREE_WEB_GITLEAKS;
  process.env.TREE_WEB_GITLEAKS = '/nowhere/gitleaks';
  const run = await runStep(root, 'noleaks', 't').finally(() => {
    process.env.TREE_WEB_GITLEAKS = before;
  });
  expect(run.ok).toBe(true);
  expect(run.steps.find((x) => x.name === 'guard')?.note).toMatch(
    /gitleaks did not read the log.*brew install gitleaks/,
  );
});

it('without ps and the tools, the server stays up with a run going, `tw up` names what to install and `tw down` stops it', async () => {
  await start('bare');
  await step('bare', 't', 'sleep 6');
  const bin = dirs.temp('tw-bin-');
  for (const x of ['git', 'sh', 'sleep']) symlinkSync(Bun.which(x) ?? '', join(bin, x));
  const env = {
    PATH: bin,
    TREE_WEB_PORT: freePort(),
    TREE_WEB_GITLEAKS: 'gitleaks',
  };
  const run = runStep(root, 'bare', 't');
  const up = await tw(['up'], env).done;
  try {
    expect(up).toMatchObject({ code: 0 });
    expect(up.err).toMatch(/gitleaks is not installed \(brew install/);
    await Bun.sleep(4000); // longer than the timer that looks at the runs
    const health = await fetch(`http://localhost:${env.TREE_WEB_PORT}/health`);
    expect(health.status).toBe(200);
  } finally {
    expect(await tw(['down'], env).done).toMatchObject({ code: 0 });
  }
  await expect(fetch(`http://localhost:${env.TREE_WEB_PORT}/health`)).rejects.toThrow();
  expect((await run).ok).toBe(true);
});

it('a refresh keeps the panes the user put beside the issue, and drops only an issue’s that left', async () => {
  const issue = (...ids: number[]) =>
    newSession(root, 'keep', {
      issue: ids.map((i) => `app#${String(i)}`),
      repos: [{ name: 'app', path: repo, ref: 'HEAD' }],
      steps: {},
    });
  await issue(7, 8);
  await splitWindow(root, 'keep', 1, 'findings', 'md', 'mine');
  await splitWindow(root, 'keep', 1, 'app-9', 'md', 'mine too');
  expect((await issue(7)).ok).toBe(true);
  expect((await issue(8, 7)).ok).toBe(true);
  const names = readdirSync(join(root, 'keep/1-issue')).map((f) => f.replace(/^\d+-/, ''));
  expect(names.sort()).toEqual(['app-7.md', 'app-8.md', 'app-9.md', 'findings.md']);
});
