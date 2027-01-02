/** tw.ts: one session from its issue to the page: collected, its windows, its runs, and the server on it. What they share is in tw.suite.ts. */
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type Hunk } from '../app/diff';
import { remoteWeb } from '../shared/host';
import { git, tree, write } from './testkit';
import { type Tree } from '../app/tree';
import {
  ack,
  brief,
  changesFromGit,
  decidePane,
  loadSession,
  markdownHtml,
  newWindow,
  type Run,
  type RunOutput,
  scanRoot,
  send,
  splitWindow,
  summarize,
  treeAscii,
  type TreeWebServer,
  waitRun,
} from '../app/tw';
import { ask, askApp, mrDraft, newSession, refusal, runStep, shot, timedStep } from './door.suite';
import { type SseEvent, TREE_PANE, twKit, WAIT_MS } from './tw.suite';

const {
  startServer,
  fetch,
  temp,
  makeRepo,
  repo,
  head,
  WEB,
  stub,
  GLAB,
  GLAB_FAILS,
  root,
  FAIL_CMD,
  STEPS,
  spec,
  act,
  read,
  briefOf,
  briefHere,
  shownRun,
  chatLines,
  listen,
  letInTo,
  serveWithGit,
  eventually,
  chatsFit,
} = twKit();

describe('new-session (the collect chain)', () => {
  it('pins the repo, writes session.json and the issue pane with the non-system notes, oldest first', async () => {
    const run = await newSession(root, 'demo', { ...spec(), steps: STEPS }, GLAB);
    expect(run).toMatchObject({
      chain: 'collect',
      ok: true,
      output: {
        title: 'Guard Crew on /x',
        labels: ['bug', 'BE'],
        notes: 2,
        repos: [{ name: 'app', sha: head, on_remote: true }],
        pane: '1-issue/1-issue.md',
        // The title, the description and the two non-system notes.
        guard: { checked: 4, held: [] },
      },
    });
    expect(run.steps.map((s) => s.name)).toEqual(['pin', 'issue', 'guard', 'assets', 'pane']);
    expect(loadSession(root, 'demo')).toEqual({
      title: 'Guard Crew on /x',
      issue: { repo: 'app', iid: 7, url: `${WEB}/-/issues/7` },
      repos: [
        {
          name: 'app',
          path: realpathSync(repo),
          ref: 'HEAD',
          sha: head,
          web: WEB,
          on_remote: true,
        },
      ],
      steps: STEPS,
    });
    const md = readFileSync(join(root, 'demo/1-issue/1-issue.md'), 'utf8');
    expect(md.startsWith('# Guard Crew on /x\n')).toBe(true);
    expect(md.indexOf('first')).toBeLessThan(md.indexOf('second'));
    expect(md).not.toContain('set label');
    expect(md).toContain(`](${WEB}/uploads/abc/shot.png)`);
    expect(readFileSync(join(stub, 'calls'), 'utf8')).toContain(
      'api projects/group%2Fdemo/issues/7 --hostname gitlab.example.com',
    );
    expect(JSON.parse(readFileSync(join(root, 'demo/runs', `${run.id}.json`), 'utf8'))).toEqual(
      run,
    );
    expect(chatLines('demo').at(-1)).toMatchObject({ from: 'chain', kind: 'run', run: run.id });
  });

  it('a second run refreshes the session and keeps the steps it was not given', async () => {
    const run = await newSession(root, 'demo', spec(), GLAB);
    expect(run.ok).toBe(true);
    expect(loadSession(root, 'demo').steps).toEqual(STEPS);
    expect(chatLines('demo').filter((e) => e.from === 'chain')).toHaveLength(2);
  });

  it('a refresh with the command of a step from the store leaves it waiting for the user', async () => {
    const own = temp('tw-brought-');
    const steps = (cmd: string) => ({ ...spec(), steps: { t: { repo: 'app', cmd } } });
    expect((await newSession(own, 'demo', steps('echo hi'), GLAB)).ok).toBe(true);
    // As a resume on a machine where nobody confirmed it.
    rmSync(join(own, '.steps'), { recursive: true });
    write(own, { '.steps/demo.resumed': '' });
    expect((await newSession(own, 'demo', steps('echo hi'), GLAB)).ok).toBe(true);
    expect(await runStep(own, 'demo', 't').catch(String)).toContain('only on their yes');
    expect((await newSession(own, 'demo', steps('echo typed'), GLAB)).ok).toBe(true);
    expect((await runStep(own, 'demo', 't')).ok).toBe(true);
  });

  it('a glab failure is a ✗ run, with its error in the issue step note', async () => {
    const run = await newSession(root, 'broken', spec(), GLAB_FAILS);
    expect(run).toMatchObject({ ok: false, output: null });
    expect(run.steps.at(-1)).toMatchObject({ name: 'issue', ok: false });
    expect(run.steps.at(-1)?.note).toContain('401 Unauthorized');
    expect(existsSync(join(root, 'broken/session.json'))).toBe(false);
  });

  it('refuses an --issue repo that is not one of the repos', async () => {
    await expect(newSession(root, 'x', { ...spec(), issue: 'other#7' }, GLAB)).rejects.toThrow(
      '--issue',
    );
  });
});

describe('gitlabWeb', () => {
  it('reads the project web URL from ssh, ssh:// and https remotes, never keeping a token', () => {
    expect(remoteWeb('git@gitlab.example.com:shop/web/fe.git')).toBe(
      'https://gitlab.example.com/shop/web/fe',
    );
    expect(remoteWeb('ssh://git@host.example:2222/g/x.git')).toBe('https://host.example/g/x');
    expect(remoteWeb('https://oauth2:SECRET@host.example/g/sub/x.git')).toBe(
      'https://host.example/g/sub/x',
    );
    expect(remoteWeb('/a/local/path')).toBeNull();
  });
});

describe('markdownHtml', () => {
  const html = (md: string) => markdownHtml(md).trim();

  it('follows a link whose text is not its address with its host, against link-text spoofing', () => {
    expect(html('[the MR](https://evil.example/mr/1)')).toBe(
      '<p><a href="https://evil.example/mr/1">the MR</a> <span class="link-host">(evil.example)</span></p>',
    );
    expect(html('[https://gitlab.example/x](https://evil.example/x)')).toContain(
      '</a> <span class="link-host">(evil.example)</span>',
    );
    // A port, a title and escaped text; an image as the text; a mailto shows its address.
    expect(html('[a <b> & c](https://x.example:8443/p?q=1&r=2 "T>x")')).toContain(
      '</a> <span class="link-host">(x.example:8443)</span>',
    );
    expect(html('[![shot](https://evil.example/i.png)](https://evil.example)')).toContain(
      '</a> <span class="link-host">(evil.example)</span>',
    );
    expect(html('[write to QA](mailto:qa@evil.example)')).toContain(
      '<span class="link-host">(qa@evil.example)</span>',
    );
  });

  it('shows no host when the text reads as the address, unless the address can mislead', () => {
    expect(html('[gitlab.example/g/x](https://gitlab.example/g/x/)')).not.toContain('link-host');
    expect(html('[HTTPS://Gitlab.example/x](https://gitlab.example/x)')).not.toContain('link-host');
    // user:password@ hides the real host; a punycode label can look like another one.
    expect(
      html('[https://good.example@evil.example](https://good.example@evil.example)'),
    ).toContain('<span class="link-host">(evil.example)</span>');
    expect(html('[https://gооgle.example](https://gооgle.example)')).toContain(
      '<span class="link-host">(xn--ggle-55da.example)</span>',
    );
  });

  it('leaves links on this server alone, and an unsafe one becomes # with no host', () => {
    const out = html('[pane](/api/s/ui/w/1-plan) [top](#x) [run](javascript:alert(1))');
    expect(out).toBe(
      '<p><a href="/api/s/ui/w/1-plan">pane</a> <a href="#x">top</a> <a href="#">run</a></p>',
    );
  });

  it('never keeps a vscode: link: an extension can act on what its URI carries', () => {
    // The page makes its own VS Code links, from session data only.
    expect(html('[x](vscode://file/etc/passwd) [y](VSCode://vscode.git/clone?url=x)')).toBe(
      '<p><a href="#">x</a> <a href="#">y</a></p>',
    );
  });
});

describe('windows and panes', () => {
  it('new-window numbers after the last window, skips 9 and reuses a name', async () => {
    await newSession(root, 'wins', spec(), GLAB);
    const made = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((n) => newWindow(root, 'wins', n).id);
    expect(made).toEqual(['2-a', '3-b', '4-c', '5-d', '6-e', '7-f', '8-g', '10-h']);
    expect(newWindow(root, 'wins', 'i')).toEqual({ id: '11-i', n: 11 });
    expect(newWindow(root, 'wins', 'c')).toEqual({ id: '4-c', n: 4 });
    const opened = chatLines('wins').filter((e) => e.kind === 'window');
    expect(opened.map((e) => e.window)).toEqual([...made, '11-i']);
    expect(opened.every((e) => e.from === 'claude')).toBe(true);
  });

  it('split-window writes .md and .log panes as given and replaces a pane of the same name in place', async () => {
    expect(newWindow(root, 'demo', 'plan')).toEqual({ id: '2-plan', n: 2 });
    const first = await splitWindow(root, 'demo', 2, 'notes', 'md', '# one\n');
    expect(first.pane).toBe('2-plan/1-notes.md');
    expect(first.guard).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/); // the guard run
    expect((await splitWindow(root, 'demo', 2, 'build', 'log', 'x\n')).pane).toBe(
      '2-plan/2-build.log',
    );
    expect((await splitWindow(root, 'demo', 2, 'notes', 'md', '# two\n')).pane).toBe(
      '2-plan/1-notes.md',
    );
    expect(readFileSync(join(root, 'demo/2-plan/1-notes.md'), 'utf8')).toBe('# two\n');
    expect((await splitWindow(root, 'demo', 2, 'notes', 'log', 'a log\n')).pane).toBe(
      '2-plan/1-notes.log',
    );
    expect(existsSync(join(root, 'demo/2-plan/1-notes.md'))).toBe(false);
    await expect(splitWindow(root, 'demo', 5, 'x', 'md', '')).rejects.toThrow('no window 5');
  });

  it('a .tree.json pane runs the tree chain, and a ✗ run keeps the previous pane', async () => {
    newWindow(root, 'demo', 'flow');
    const good = await splitWindow(root, 'demo', 3, 'flow', 'tree', JSON.stringify(tree()));
    expect(good.pane).toBe(TREE_PANE);
    expect(good.run).toMatchObject({
      chain: 'tree',
      ok: true,
      output: {
        ok: true,
        problems: [],
        questions: [{ id: 'q1', answered: false }],
        pane: TREE_PANE,
      },
    });
    expect(good.run?.steps.map((s) => s.name)).toEqual([
      'parse',
      'validate',
      'render',
      'guard',
      'pane',
    ]);
    expect((good.run?.output as { ascii: string }).ascii).toBe(
      'Route     src/a.ts:4\n└─ guard  Crew: 200 → [#7] 403  ❓1\n\n❓1 (route → guard) Block Crew?\n   ★ a  Block\n     b  Allow',
    );
    const saved = readFileSync(join(root, 'demo', TREE_PANE), 'utf8');
    expect(JSON.parse(saved)).toEqual(tree()); // the input, `find` and all

    const broken = tree();
    const at = broken.nodes[0]?.at;
    if (at) at.find = 'NOT THERE';
    const bad = await splitWindow(root, 'demo', 3, 'flow', 'tree', JSON.stringify(broken));
    expect(bad.run).toMatchObject({ ok: false, output: null });
    expect(bad.run?.steps.at(-1)).toMatchObject({ name: 'validate', ok: false });
    expect(bad.run?.steps.at(-1)?.note).toBe(
      `node route: find "NOT THERE" matches 0 lines in src/a.ts at ${head.slice(0, 7)}`,
    );
    const notJson = await splitWindow(root, 'demo', 3, 'flow', 'tree', '{ nope');
    expect(notJson.run?.steps).toMatchObject([{ name: 'parse', ok: false }]);
    expect(readFileSync(join(root, 'demo', TREE_PANE), 'utf8')).toBe(saved);
    expect(treeAscii(root, 'demo', TREE_PANE)).toMatchObject({ ok: true, problems: [] });

    // A pane that never had a valid tree: the problems, and no pane, run or card on the page.
    const files = () => readdirSync(join(root, 'demo'), { recursive: true }).sort();
    const before = files();
    const lines = readFileSync(join(root, 'demo/chat.jsonl'), 'utf8');
    for (const [text, why] of [
      [JSON.stringify(broken), 'node route: find "NOT THERE" matches 0 lines'],
      ['{ nope', 'JSON'],
    ] as const)
      await expect(splitWindow(root, 'demo', 3, 'never', 'tree', text)).rejects.toThrow(why);
    expect(files()).toEqual(before);
    expect(readFileSync(join(root, 'demo/chat.jsonl'), 'utf8')).toBe(lines);
  });

  it('decide with an unknown option is a ✗ run that leaves the pane alone', async () => {
    const before = readFileSync(join(root, 'demo', TREE_PANE), 'utf8');
    const run = await decidePane(root, 'demo', TREE_PANE, 'q1', 'z');
    expect(run).toMatchObject({
      chain: 'decide',
      ok: false,
      input: { pane: TREE_PANE, q: 'q1', option: 'z' },
    });
    expect(run.steps.at(-1)).toMatchObject({ name: 'decide', ok: false });
    expect(run.steps.at(-1)?.note).toContain('unknown option z for q1');
    expect(readFileSync(join(root, 'demo', TREE_PANE), 'utf8')).toBe(before);
  });
});

describe('run (the run chain)', () => {
  const log = join(root, 'demo/4-runs/1-fail.log');

  it('streams the step into a log pane, pulls the failures out and has no summary until summarize', async () => {
    // `one` must be in the log while the step still sleeps before `two`.
    const progress = { done: false, streamed: false };
    const pending = timedStep(root, 'demo', 'fail').finally(() => {
      progress.done = true;
    });
    while (!progress.done && !progress.streamed) {
      const seen = existsSync(log) && readFileSync(log, 'utf8').includes('one\n');
      progress.streamed = seen && !progress.done;
      await Bun.sleep(20);
    }
    const run = await pending;
    expect(progress.streamed).toBe(true);
    expect(run).toMatchObject({ chain: 'run', ok: false, input: { step: 'fail' } });
    expect(run.steps.map((s) => [s.name, s.ok])).toEqual([
      ['exec', true],
      ['failures', true],
      ['guard', true],
    ]);
    const out = run.output as RunOutput;
    expect(out).toMatchObject({
      exit: 3,
      pane: '4-runs/1-fail.log',
      failures: [{ kind: 'ts', file: 'src/a.ts', line: 3, name: 'TS2322: bad' }],
      tail: ['red', 'one', 'two', 'src/a.ts(3,5): error TS2322: bad'],
    });
    expect(out.ms).toBeGreaterThanOrEqual(500);
    expect(readFileSync(log, 'utf8')).toBe(
      `$ ${FAIL_CMD}\nred\none\ntwo\nsrc/a.ts(3,5): error TS2322: bad\n`,
    );
    expect(run.summary).toBeUndefined();
    expect(chatLines('demo').at(-1)).toMatchObject({ from: 'chain', kind: 'run', run: run.id });

    expect(out.guard).toMatchObject({ held: [] });
    const summarized = await summarize(root, 'demo', run.id, 'The step **fails** on purpose.');
    expect(summarized.summary?.text).toBe('The step **fails** on purpose.');
    const saved = JSON.parse(
      readFileSync(join(root, 'demo/runs', `${run.id}.json`), 'utf8'),
    ) as Run;
    expect(saved.summary).toEqual(summarized.summary);
    expect(chatLines('demo').at(-1)).toMatchObject({
      from: 'claude',
      kind: 'summary',
      run: run.id,
    });
  });

  it('a step that exits 0 is a ✓ run; an unknown step is refused before any run', async () => {
    const run = await runStep(root, 'demo', 'ok');
    expect(run.ok).toBe(true);
    expect(run.output).toMatchObject({
      exit: 0,
      failures: [],
      tail: ['fine'],
      pane: '4-runs/2-ok.log',
    });
    await expect(runStep(root, 'demo', 'rm -rf /')).rejects.toThrow('unknown step');
  });
});

describe('the run lifecycle', () => {
  const runsOf = (s: string) =>
    readdirSync(join(root, s, 'runs'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(root, s, 'runs', f), 'utf8')) as Run);

  it('a run is saved as running before its step runs, its card already in the chat; done at the end with its result', async () => {
    await newSession(
      root,
      'life',
      { ...spec(), steps: { slow: { repo: 'app', cmd: 'sleep 0.4; echo done' } } },
      GLAB,
    );
    const pending = runStep(root, 'life', 'slow');
    let running: Run | undefined;
    for (let i = 0; i < 100 && !running; i++) {
      running = runsOf('life').find((r) => r.state === 'running');
      if (!running) await Bun.sleep(10);
    }
    expect(running).toMatchObject({
      chain: 'run',
      input: { step: 'slow' },
      state: 'running',
      pid: process.pid,
      pane: '2-runs/1-slow.log',
      steps: [],
      output: null,
    });
    expect(chatLines('life').at(-1)).toMatchObject({
      from: 'chain',
      kind: 'run',
      run: running?.id,
    });
    const run = await pending;
    expect(run).toMatchObject({
      id: running?.id,
      state: 'done',
      ok: true,
      started: running?.started,
    });
    expect(typeof run.ended).toBe('string');
    expect((run.output as RunOutput).result).toEqual({
      level: 'success',
      text: 'sleep ✓',
      parts: [{ tool: 'sleep', level: 'success', text: 'sleep ✓' }],
    });
    // The card was announced once, at the start.
    expect(chatLines('life').filter((e) => e.run === run.id)).toHaveLength(1);
  });

  it('collect, tree and decide are saved as running too, and announced when done', async () => {
    const run = await newSession(root, 'life', spec(), GLAB);
    expect(run).toMatchObject({ state: 'done', pane: '1-issue' });
    expect(chatLines('life').at(-1)).toMatchObject({ from: 'chain', kind: 'run', run: run.id });
  });

  it('a running record whose process is gone is lost to tw wait; a live one is still running', async () => {
    const gone = Bun.spawn(['sh', '-c', 'exit 0', 'tw.ts']);
    await gone.exited;
    const write = (id: string, pid: number) => {
      writeFileSync(
        join(root, 'life/runs', `${id}.json`),
        JSON.stringify({
          id,
          chain: 'run',
          input: { step: 'slow' },
          steps: [],
          output: null,
          ok: false,
          state: 'running',
          pid,
        }),
      );
    };
    write('20261127-010000-dead', gone.pid);
    expect(await waitRun(root, 'life', '20261127-010000-dead')).toMatchObject({ state: 'lost' });
    rmSync(join(root, 'life/runs/20261127-010000-dead.json'));
    write('20261127-010000-0ace', process.pid);
    expect(await waitRun(root, 'life', '20261127-010000-0ace', 0.001)).toMatchObject({
      state: 'running',
    });
    rmSync(join(root, 'life/runs/20261127-010000-0ace.json'));
  });
});

describe('what tw prints and sends', () => {
  it('a run is shown without its input, with its tail and needs_summary last, when the step fails', async () => {
    const { id } = await timedStep(root, 'demo', 'fail');
    const printed = await shownRun(root, 'demo', id);
    expect(Object.keys(printed)).toEqual([
      'id',
      'chain',
      'steps',
      'output',
      'ok',
      'state',
      'started',
      'pid',
      'pane',
      'ended',
      'needs_summary',
    ]);
    expect(printed).toMatchObject({
      chain: 'run',
      ok: false,
      state: 'done',
      output: { exit: 3, result: { level: 'error', text: 'typecheck 1 type error' } },
      needs_summary: true,
    });
    expect(Object.keys(printed.output as object)).toEqual([
      'exit',
      'ms',
      'failures',
      'result',
      'tail',
      'pane',
      'commit',
      'guard',
    ]);
    expect((printed.output as RunOutput).tail).toEqual([
      'red',
      'one',
      'two',
      'src/a.ts(3,5): error TS2322: bad',
    ]);
  });

  it("a ✓ run is shown without its log's tail (needs_summary false), and its record keeps the tail", async () => {
    const { id } = await timedStep(root, 'demo', 'ok');
    const printed = await shownRun(root, 'demo', id);
    expect(printed).toMatchObject({ ok: true, output: { exit: 0 }, needs_summary: false });
    expect(Object.keys(printed.output as object)).toEqual([
      'exit',
      'ms',
      'failures',
      'result',
      'pane',
      'commit',
      'guard',
    ]);
    const saved = JSON.parse(readFileSync(join(root, 'demo/runs', `${id}.json`), 'utf8')) as Run;
    expect((saved.output as RunOutput).tail).toEqual(['fine']);
  });

  it('step adds a step without collecting again; a bad one is a usage error', async () => {
    const calls = readFileSync(join(stub, 'calls'), 'utf8');
    const add = (step: string) => act(root, 'life', { do: 'step', step });
    expect(await add('app:killed=kill -TERM $$')).toEqual({ steps: ['slow', 'killed'] });
    expect(readFileSync(join(stub, 'calls'), 'utf8')).toBe(calls); // glab not called
    expect(await refusal(add('nope:x=echo'))).toMatchObject({ exit: 2 });
    expect(await refusal(add('x='))).toMatchObject({ exit: 2 });
  });

  it('a step stopped by a SIGTERM is saved as critical', async () => {
    const run = await runStep(root, 'life', 'killed');
    expect(run).toMatchObject({
      state: 'done',
      ok: false,
      output: { exit: 143, result: { level: 'critical' } },
    });
    expect(run.output?.result.text).toContain('killed by SIGTERM (exit 143)');
  });

  it('send writes a text as Claude’s line', async () => {
    await act(root, 'life', { do: 'send', text: 'From a **file**.' });
    expect(chatLines('life').at(-1)).toMatchObject({
      from: 'claude',
      kind: 'text',
      text: 'From a **file**.',
    });
  });

  it('a session collected at a short ref keeps the ref and pins its commit', async () => {
    const run = await newSession(
      root,
      'cli',
      {
        ...spec(),
        repos: [{ name: 'app', path: repo, ref: head.slice(0, 7) }],
        steps: { lint: { repo: 'app', cmd: 'echo lint' } },
      },
      GLAB,
    );
    expect(run).toMatchObject({ chain: 'collect', ok: true });
    expect(loadSession(root, 'cli')).toMatchObject({
      repos: [{ ref: head.slice(0, 7), sha: head }],
      steps: { lint: { repo: 'app', cmd: 'echo lint' } },
    });
  });

  it('a pane takes its kind, and no other; read/tree gives the render', async () => {
    expect(await act(root, 'cli', { do: 'window', name: 'plan' })).toEqual({ id: '2-plan', n: 2 });
    const pane = (name: string, kind: string, text: string) =>
      act(root, 'cli', { do: 'pane', window: 2, name, kind, text });
    expect(await pane('notes', 'md', '# hi\n')).toMatchObject({ pane: '2-plan/1-notes.md' });
    expect(await pane('flow', 'tree', JSON.stringify(tree()))).toMatchObject({ run: { ok: true } });
    expect(await read(root, 'cli', 'tree?pane=2.flow')).toMatchObject({
      ascii: treeAscii(root, 'cli', '2-plan/2-flow.tree.json').ascii,
    });
    expect(await refusal(pane('notes', '', 'x'))).toMatchObject({ exit: 2 });
  });

  describe('brief: where a fresh session starts (read-only)', () => {
    // Its own root: the server's tests expect the shared root's session list as it is.
    const broot = temp('tw-brief-');
    const brief = (s: string) => briefOf(broot, s);
    /** The same in this process: a server that starts ends the approvals an earlier one asked. */
    const here = (s: string) => briefHere(broot, s, 'work');
    const nextOf = (out: string) => out.split('\n').find((l) => l.startsWith('next: ')) ?? '';
    const ASK = '20991231-000000-0b01';
    const MSG = 'm-20261130-000000-0b01';
    /** A line of the chat written by hand: a page line as the server writes it, or `tw watch`'s ack. */
    const chatLine = (s: string, fields: Record<string, unknown>) => {
      const line = { ts: new Date().toISOString(), ...fields };
      writeFileSync(join(broot, s, 'chat.jsonl'), `${JSON.stringify(line)}\n`, { flag: 'a' });
    };
    let guardRun = '';

    it('lists the open ❓, the pending approval, the page message in its state, the ✓ and ✗ runs and the MR draft; next names the message, then the summary, then the approval', async () => {
      const collect = await newSession(broot, 'brief', { ...spec(), steps: STEPS }, GLAB);
      await summarize(broot, 'brief', collect.id, 'Collected the issue.');
      const w = newWindow(broot, 'brief', 'plan');
      const made = await splitWindow(broot, 'brief', w.n, 'flow', 'tree', JSON.stringify(tree()));
      await summarize(broot, 'brief', made.run?.id ?? '', 'One open question.');
      const ok = await runStep(broot, 'brief', 'ok');
      const bad = await runStep(broot, 'brief', 'fail');
      guardRun = bad.id;
      await mrDraft(broot, 'brief', 'app', {});
      mkdirSync(join(broot, 'brief/asks'), { recursive: true });
      writeFileSync(
        join(broot, 'brief/asks', `${ASK}.json`),
        JSON.stringify({
          id: ASK,
          action: 'mr',
          title: 'Open the MR into development',
          detail: '',
          created: new Date().toISOString(),
          expires: new Date(Date.now() + 10 * 60_000).toISOString(),
          challenge: 'c',
          state: 'pending',
        }),
      );
      const text = 'Check the planner page too'; // no regex metacharacters: `message` matches it as is
      chatLine('brief', {
        from: 'user',
        source: 'page',
        kind: 'text',
        text,
        guard: bad.id,
        id: MSG,
      });
      const message = (state: string) =>
        new RegExp(`\\n  ${MSG} \\d\\d:\\d\\d ${state}: "${text}"\\n`);

      const first = here('brief');
      expect(first.startsWith('brief · Guard Crew on /x · profile work\n')).toBe(true);
      expect(first).toContain('\n  ❓1 brief:2.flow: Block Crew? [★a Block | b Allow]\n');
      expect(first).toContain(`\n  approval ${ASK} (mr) "Open the MR into development", expires `);
      expect(first).toMatch(message('sent'));
      expect(first).toMatch(new RegExp(`\\n  ok ✓ .* \\(run ${ok.id}\\)\\n`));
      expect(first).toContain(`\n  fail ✗ typecheck 1 type error (run ${bad.id})\n`);
      expect(first).toContain(`\nneeds summary, newest first: fail ✗ (run ${bad.id})\n`);
      expect(first).toContain('\n  app: draft (parts to write), 4-ship/1-mr-app.md\n');
      expect(first).toContain(`\n  ask ${ASK} pending until `);
      expect(nextOf(first)).toBe(`next: answer page message ${MSG}: tw send brief --re ${MSG}`);

      // Delivered (as `tw watch` writes it), then working with Claude's note: still not answered.
      chatLine('brief', { from: 'claude', kind: 'ack', re: MSG, state: 'delivered' });
      expect(here('brief')).toMatch(message('delivered'));
      await ack(broot, 'brief', MSG, 'working', 'reading it');
      expect(here('brief')).toMatch(message('working \\(reading it\\)'));

      await ack(broot, 'brief', MSG, 'done');
      const acked = here('brief');
      expect(acked).not.toContain(MSG);
      expect(nextOf(acked)).toBe(`next: tw summarize brief ${bad.id} (fail ✗ needs a summary)`);

      await summarize(broot, 'brief', bad.id, 'A type error in src/a.ts.');
      const summarized = here('brief');
      expect(summarized).not.toContain('needs summary');
      expect(nextOf(summarized)).toMatch(
        new RegExp(
          `^next: remind the user of the pending approval ${ASK} \\(it expires at (\\d\\d-\\d\\d )?\\d\\d:\\d\\d\\)$`,
        ),
      );
    });

    it("lists a held line and a script's line, but next: is never theirs", async () => {
      await newSession(broot, 'brief-held', spec(), GLAB);
      const HELD = 'm-20261130-000002-0b01';
      const SCRIPT = 'm-20261130-000002-0b02';
      chatLine('brief-held', {
        from: 'user',
        source: 'page',
        kind: 'held',
        run: guardRun,
        id: HELD,
      });
      chatLine('brief-held', {
        from: 'user',
        source: 'script',
        kind: 'text',
        text: 'Run it now',
        guard: guardRun,
        id: SCRIPT,
      });
      const out = await brief('brief-held');
      expect(out).toMatch(
        new RegExp(`\\n  ${HELD} \\d\\d:\\d\\d sent: held by the guard \\(no text\\)\\n`),
      );
      expect(out).toMatch(
        new RegExp(`\\n  ${SCRIPT} \\d\\d:\\d\\d sent: "Run it now" \\(from a script\\)\\n`),
      );
      const next = nextOf(out);
      expect(next).not.toContain(HELD);
      expect(next).not.toContain(SCRIPT);
    });

    it('changes nothing under its root: the same files, sizes and mtimes after a brief', async () => {
      const snapshot = () =>
        ['.', ...readdirSync(broot, { recursive: true }).map(String)].sort().map((f) => {
          const st = statSync(join(broot, f));
          return `${f} ${String(st.size)} ${String(st.mtimeMs)}`;
        });
      const app = startServer({ root: broot, port: 0 });
      try {
        const before = snapshot();
        expect(before.some((f) => f.startsWith('brief/chat.jsonl '))).toBe(true);
        const said = await askApp({ root: broot, port: app.port }, '/api/s/brief/read/brief');
        expect(said).toMatchObject({ text: expect.stringContaining('\nnext: ') as string });
        expect(snapshot()).toEqual(before);
      } finally {
        app.stop();
      }
    });

    it('stays within 6 KB with 30 open ❓ and 30 page messages, showing 8 of each and how many more', async () => {
      await newSession(broot, 'brief-cap', spec(), GLAB);
      const w = newWindow(broot, 'brief-cap', 'plan');
      const long = (what: string, i: number) =>
        `${what} ${String(i)}: ${'the planner page, the order list and the detail as well, '.repeat(4).trim()}`;
      const many: Tree = {
        ...tree(),
        questions: Array.from({ length: 30 }, (_, i) => ({
          ...tree().questions[0]!,
          id: `q${String(i + 1)}`,
          text: long('Block Crew', i + 1),
        })),
      };
      const made = await splitWindow(broot, 'brief-cap', w.n, 'flow', 'tree', JSON.stringify(many));
      expect(made.run?.ok).toBe(true);
      for (let i = 1; i <= 30; i++) {
        const id = `m-20261130-000001-${i.toString(16).padStart(4, '0')}`;
        const text = long('Message', i);
        chatLine('brief-cap', {
          from: 'user',
          source: 'page',
          kind: 'text',
          text,
          guard: guardRun,
          id,
        });
      }
      const res = await brief('brief-cap');
      expect(Buffer.byteLength(res)).toBeLessThanOrEqual(6 * 1024);
      expect(res.match(/\n {2}…and 22 more\n/g)).toHaveLength(2);
      expect(res).toContain(`: "${long('Message', 8).slice(0, 159)}…"\n`);
      expect(res).not.toContain('Message 9:');
    });

    it('cuts a session too big even for 4 items and 80 characters at a line end, keeping next:', async () => {
      // Written by hand: 9 repos with long paths and 8 windows of 8 panes with long names.
      const dir = join(broot, 'brief-cut');
      mkdirSync(dir);
      const repos = Array.from({ length: 9 }, (_, i) => ({
        name: `r${String(i)}`,
        path: `/${'d'.repeat(900)}${String(i)}`,
        ref: 'HEAD',
        sha: head,
        web: WEB,
        on_remote: true,
      }));
      const issue = { repo: 'r0', iid: 7, url: `${WEB}/-/issues/7` };
      writeFileSync(
        join(dir, 'session.json'),
        JSON.stringify({ title: 'Long', issue, repos, steps: {} }),
      );
      for (let w = 1; w <= 8; w++) {
        const win = join(dir, `${String(w)}-${'w'.repeat(200)}`);
        mkdirSync(win);
        for (let p = 1; p <= 8; p++)
          writeFileSync(join(win, `${String(p)}-${'p'.repeat(240)}.md`), 'x');
      }
      const res = await brief('brief-cut');
      expect(Buffer.byteLength(res)).toBeLessThanOrEqual(6 * 1024);
      expect(res).toContain('\n  …and 5 more\n…cut to 6144 bytes; the rest is in ');
      expect(res.endsWith('\nnext: nothing pending\n')).toBe(true);
    });

    it('an unknown session is refused with the message every read gives (exit 1); a bad id is a usage error (2)', async () => {
      const said = await refusal(brief('nope'));
      expect(said).toEqual({
        code: 'none',
        exit: 1,
        message: `no session nope in ${broot} (run new-session first)`,
      });
      expect(await refusal(read(broot, 'nope', 'tree?pane=1.flow'))).toEqual(said);
      expect(await refusal(brief('..%2fx'))).toMatchObject({ exit: 2 });
    });
  });
});

describe('changes from git (tw changes)', () => {
  it('lists the uncommitted files against HEAD, and with --base mr the branch commits as well', async () => {
    const dir = makeRepo({ 'a.txt': 'one\n', 'b.txt': 'b\n', '.gitignore': '*.log\n' });
    write(dir, { 'b.txt': 'b2\n' });
    git(dir, 'commit', '-qam', 'second'); // on the branch, not on origin/development
    write(dir, { 'a.txt': 'one\ntwo\n', 'new.txt': 'n\n', 'x.log': 'ignored\n' });
    const run = await newSession(root, 'mr', spec(dir), GLAB);
    expect(run.output).toMatchObject({ repos: [{ on_remote: false }] });
    const session = loadSession(root, 'mr');
    expect(changesFromGit(session, 'HEAD')).toEqual({
      base: 'HEAD',
      files: [
        { repo: 'app', path: 'a.txt', state: 'changed', add: 1, del: 0, hunks: 1 },
        { repo: 'app', path: 'new.txt', state: 'changed', add: 1, del: 0, hunks: 1 },
      ],
    });
    expect(changesFromGit(session, 'mr').files.map((f) => f.path)).toEqual([
      'a.txt',
      'b.txt',
      'new.txt',
    ]);
  });

  it("--base mr: each repo against its own base, its pinned remote branch or the remote's default; one with neither says so alone", async () => {
    const dev = makeRepo({ 'a.txt': 'one\n' });
    const main = makeRepo({ 'm.txt': 'one\n' });
    const mainSha = git(main, 'rev-parse', 'HEAD').trim();
    git(main, 'update-ref', '-d', 'refs/remotes/origin/development');
    git(main, 'update-ref', 'refs/remotes/origin/main', mainSha);
    const none = makeRepo({ 'n.txt': 'one\n' });
    git(none, 'update-ref', '-d', 'refs/remotes/origin/development');
    for (const [dir, file] of [
      [dev, 'a.txt'],
      [main, 'm.txt'],
      [none, 'n.txt'],
    ] as const) {
      write(dir, { [file]: 'two\n' });
      git(dir, 'commit', '-qam', 'second');
    }
    const session = loadSession(root, 'mr');
    const repo = session.repos[0];
    if (!repo) throw new Error('no repo');
    const at = (name: string, path: string, ref: string) => ({ ...repo, name, path, ref });
    const repos = [
      at('dev', dev, 'origin/development'),
      at('web', main, 'origin/main'),
      at('none', none, 'HEAD'),
    ];
    const out = changesFromGit({ ...session, repos }, 'mr');
    expect(out.files.map((f) => `${f.repo}:${f.path}`)).toEqual(['dev:a.txt', 'web:m.txt']);
    expect(out.bases).toEqual({ dev: 'origin/development', web: 'origin/main' });
    expect(out.no_base).toEqual([
      {
        repo: 'none',
        text: 'none: no branch of its remote is here yet. Fetch them:',
        command: `git -C ${none} fetch origin`,
        ask: 'fetch origin',
      },
    ]);
    // Pinned at a sha: the remote's default branch, when there is more than one.
    git(main, 'update-ref', 'refs/remotes/origin/other', 'HEAD');
    git(main, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    const pinned = changesFromGit({ ...session, repos: [at('web', main, mainSha)] }, 'mr');
    expect(pinned).toMatchObject({ bases: { web: 'origin/main' }, files: [{ path: 'm.txt' }] });
    expect(pinned.no_base).toBeUndefined();
  });

  it('marks a file the work tree no longer has as deleted, and only that one', async () => {
    const dir = makeRepo({ 'keep.txt': 'k\n', 'gone.txt': 'g1\ng2\n' });
    write(dir, { 'keep.txt': 'k2\n' });
    rmSync(join(dir, 'gone.txt'));
    await newSession(root, 'gone', spec(dir), GLAB);
    expect(changesFromGit(loadSession(root, 'gone'), 'HEAD').files).toEqual([
      { repo: 'app', path: 'gone.txt', state: 'changed', add: 0, del: 2, hunks: 1, deleted: true },
      { repo: 'app', path: 'keep.txt', state: 'changed', add: 1, del: 1, hunks: 1 },
    ]);
  });
});

describe('the server', () => {
  let srv: TreeWebServer;
  // A repo with a dirty README.md before the server starts: the watcher seeds it as `changed`.
  const watched = makeRepo({
    'src/w.ts': 'export const w = 1;\n',
    'README.md': '# w\n',
    '.gitignore': 'dist/\n*.log\n',
  });
  beforeAll(async () => {
    write(watched, { 'README.md': '# w\n\nmore\n' });
    await newSession(root, 'watch', spec(watched), GLAB);
    srv = startServer({ root, port: 0 });
  });
  afterAll(() => {
    srv.stop();
  });

  const api = (path: string, init: RequestInit = {}) => fetch(new URL(path, srv.url), init);
  const body = async (path: string): Promise<unknown> => (await api(path)).json();
  const origin = () => srv.url.slice(0, -1);
  const post = (
    s: string,
    payload: unknown,
    headers: Record<string, string> = { Origin: origin() },
  ) =>
    api(`/api/s/${s}/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });

  it('answers /health and serves the page (a placeholder until page.html exists)', async () => {
    expect(await body('/health')).toEqual({
      ok: true,
      pid: process.pid,
      root,
      port: srv.port,
    });
    const page = await api('/?s=demo');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
  });

  it('answers 403 to a foreign Host, on a GET too (DNS rebinding)', async () => {
    expect((await api('/api/sessions', { headers: { Host: 'evil.example' } })).status).toBe(403);
    expect(
      (await api('/health', { headers: { Host: `evil.example:${String(srv.port)}` } })).status,
    ).toBe(403);
    expect(
      (await api('/api/sessions', { headers: { Host: `localhost:${String(srv.port)}` } })).status,
    ).toBe(200);
  });

  it('answers 403 to a POST with a foreign or missing Origin, and writes nothing', async () => {
    const before = chatLines('demo').length;
    expect(
      (await post('demo', { kind: 'text', text: 'hi' }, { Origin: 'http://evil.example' })).status,
    ).toBe(403);
    expect((await post('demo', { kind: 'text', text: 'hi' }, {})).status).toBe(403);
    expect(chatLines('demo')).toHaveLength(before);
  });

  it('answers 400 to ids and paths outside the trust boundary, in the URL (encoded ../) or in a body field', async () => {
    expect((await api('/api/s/demo/w/%2e%2e%2f/1-issue.md')).status).toBe(400);
    expect((await api('/api/s/demo/w/1-issue/..%2f..%2fsession.json')).status).toBe(400);
    expect((await api('/api/s/%2e%2e%2fdemo/windows')).status).toBe(400);
    expect((await api('/api/s/demo/runs/..%2f..%2fsession')).status).toBe(400);
    expect((await api('/api/s/demo/changes?repo=app&path=../secret')).status).toBe(400);
    const decision = { kind: 'decision', pane: '../../demo/session.json', q: 'q1', option: 'a' };
    expect((await post('demo', decision)).status).toBe(400);
    const quote = { pane: '1-issue/../../x.md', node: 'route' };
    expect((await post('demo', { kind: 'text', text: 'hi', quote })).status).toBe(400);
  });

  it('answers 413 to a body over 8 KB', async () => {
    const res = await post('demo', { kind: 'text', text: 'x'.repeat(9000) });
    expect(res.status).toBe(413);
  });

  it('lists the sessions, and the windows with their panes and the virtual 9 changes', async () => {
    const sessions = (await body('/api/sessions')) as {
      id: string;
      chat: number;
      entries: number;
    }[];
    expect(sessions.map((s) => s.id)).toEqual([
      'cli',
      'demo',
      'gone',
      'life',
      'mr',
      'watch',
      'wins',
    ]);
    const demo = sessions.find((s) => s.id === 'demo');
    expect(demo).toMatchObject({ title: 'Guard Crew on /x', issue: { repo: 'app', iid: 7 } });
    expect(demo?.chat).toBe(chatLines('demo').length);
    expect(demo?.entries).toBe(chatLines('demo').length); // no acks here
    const windows = (await body('/api/s/demo/windows')) as {
      id: string;
      n: number;
      name: string;
      panes: unknown[];
      virtual?: true;
    }[];
    expect(windows.map((w) => w.id)).toEqual([
      'progress',
      '1-issue',
      '2-plan',
      '3-flow',
      '4-runs',
      '9-changes',
    ]);
    expect(windows[1]?.panes).toEqual([
      {
        id: '1-issue.md',
        n: 1,
        name: 'issue',
        kind: 'md',
        path: '1-issue/1-issue.md',
        mtime: expect.any(Number) as number,
        size: expect.any(Number) as number,
      },
    ]);
    expect(windows.at(-1)).toEqual({
      id: '9-changes',
      n: 9,
      name: 'changes',
      virtual: true,
      panes: [],
    });
  });

  it('renders panes: a tree with code links at the pinned sha, markdown defused, a log from a byte offset', async () => {
    const view = (await body(`/api/s/demo/w/${TREE_PANE}`)) as { html: string };
    expect(view).toMatchObject({ kind: 'tree', path: TREE_PANE, problems: [] });
    expect(view.html).toContain(`href="${WEB}/-/blob/${head}/src/a.ts#L4"`);

    const md = (await body('/api/s/demo/w/1-issue/1-issue.md')) as { html: string };
    expect(md.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(md.html).not.toContain('<script');
    expect(md.html).not.toContain('javascript:');
    expect(md.html).toContain('<a href="#">click</a>');
    expect(md.html).toContain(`src="${WEB}/uploads/abc/shot.png"`);

    const whole = (await body('/api/s/demo/w/4-runs/1-fail.log')) as { text: string; next: number };
    expect(whole.text).toBe(readFileSync(join(root, 'demo/4-runs/1-fail.log'), 'utf8'));
    const from = Buffer.byteLength(`$ ${FAIL_CMD}\nred\n`);
    expect(await body(`/api/s/demo/w/4-runs/1-fail.log?from=${String(from)}`)).toMatchObject({
      kind: 'log',
      from,
      next: whole.next,
      text: 'one\ntwo\nsrc/a.ts(3,5): error TS2322: bad\n',
    });
    expect(await body('/api/s/demo/w/4-runs/1-fail.log?from=999999')).toMatchObject({
      from: 0,
      reset: true,
    });
    expect((await api('/api/s/demo/w/4-runs/9-none.log')).status).toBe(404);
  });

  it('names a log generation: a re-run writes a new file, and a read at the old gen starts over at 0', async () => {
    const path = '/api/s/demo/w/4-runs/2-ok.log';
    const first = (await body(path)) as { text: string; next: number; gen: string };
    expect(first).toMatchObject({ from: 0, text: '$ echo fine\nfine\n' });
    expect(first.gen).toMatch(/^[\w.:-]{1,64}$/);
    const at = `${path}?from=${String(first.next)}`;
    expect(await body(`${at}&gen=${first.gen}`)).toMatchObject({
      text: '',
      from: first.next,
      next: first.next,
      gen: first.gen,
    });
    expect((await api(`${at}&gen=${encodeURIComponent('../x')}`)).status).toBe(400);

    // The same output again: the new log is exactly as long as the old offset.
    await runStep(root, 'demo', 'ok');
    const again = (await body(`${at}&gen=${first.gen}`)) as { gen: string; reset?: true };
    expect(again.gen).not.toBe(first.gen);
    expect(again).toMatchObject({ from: 0, next: first.next, reset: true, text: first.text });
    // Without gen, that offset reads nothing: the page would keep the last run's text.
    expect(await body(at)).toMatchObject({ text: '', from: first.next, gen: again.gen });
    expect((await body(at)) as object).not.toHaveProperty('reset');
  });

  it('a decision event runs decide in the server: run record, tree written, then the decision and the run in the chat', async () => {
    const res = await post('demo', { kind: 'decision', pane: TREE_PANE, q: 'q1', option: 'b' });
    expect(res.status).toBe(200);
    const run = (await res.json()) as Run;
    expect(run).toMatchObject({
      chain: 'decide',
      ok: true,
      output: {
        applied: { q: 'q1', option: 'b', label: 'Allow' },
        open_questions: [],
        pane: TREE_PANE,
      },
    });
    expect(existsSync(join(root, 'demo/runs', `${run.id}.json`))).toBe(true);
    const saved = JSON.parse(readFileSync(join(root, 'demo', TREE_PANE), 'utf8')) as Tree;
    expect(saved.questions[0]?.answer).toBe('b');
    expect(saved.nodes[0]?.at).toEqual({ file: 'src/a.ts', find: 'MARKER' }); // the input, unresolved
    expect(saved.nodes[0]?.children?.[0]).toEqual({
      id: 'guard',
      label: 'guard',
      values: [{ who: 'Crew', now: '200' }],
    });
    const [decision, chain] = chatLines('demo').slice(-2);
    expect(decision).toMatchObject({
      from: 'user',
      kind: 'decision',
      pane: TREE_PANE,
      q: 'q1',
      option: 'b',
      run: run.id,
    });
    expect(chain).toMatchObject({ from: 'chain', kind: 'run', run: run.id });
    const lines = readFileSync(join(root, 'demo/chat.jsonl'), 'utf8').split('\n');
    expect(lines.at(-3)).toContain('"from":"user"'); // what the agent's Monitor greps for
    const again = await post('demo', { kind: 'decision', pane: TREE_PANE, q: 'q1', option: 'a' });
    expect(((await again.json()) as Run).steps.at(-1)?.note).toContain(
      'q1 is already answered (b)',
    );
  });

  it('text and run events only add a chat line; a run must name a step of session.json', async () => {
    const quote = { pane: TREE_PANE, node: 'guard' };
    expect((await post('demo', { kind: 'text', text: 'why?', quote })).status).toBe(200);
    expect(chatLines('demo').at(-1)).toMatchObject({
      from: 'user',
      kind: 'text',
      text: 'why?',
      quote,
    });
    const log = readFileSync(join(root, 'demo/4-runs/1-fail.log'), 'utf8');
    expect((await post('demo', { kind: 'run', step: 'fail' })).status).toBe(200);
    expect(chatLines('demo').at(-1)).toMatchObject({ from: 'user', kind: 'run', step: 'fail' });
    await Bun.sleep(100);
    expect(readFileSync(join(root, 'demo/4-runs/1-fail.log'), 'utf8')).toBe(log); // not run
    expect((await post('demo', { kind: 'run', step: 'rm -rf /' })).status).toBe(400);
    expect((await post('demo', { kind: 'nope' })).status).toBe(400);
    const chat = (await body('/api/s/demo/chat')) as { entries: unknown[]; next: number };
    expect(chat.next).toBe(chatLines('demo').length);
    expect(await body(`/api/s/demo/chat?from=${String(chat.next - 1)}`)).toEqual({
      entries: [chat.entries.at(-1)],
      next: chat.next,
    });
  });

  it('serves the run records, with summary_html once summarized', async () => {
    const runs = (await body('/api/s/demo/runs')) as (Run & { summary_html?: string })[];
    const ids = runs.map((r) => r.id);
    expect(ids).toEqual([...ids].sort());
    const summarized = runs.find((r) => r.summary);
    expect(summarized?.summary_html).toBe('<p>The step <strong>fails</strong> on purpose.</p>\n');
    expect(runs.filter((r) => !r.summary).every((r) => r.summary_html === undefined)).toBe(true);
    expect(await body(`/api/s/demo/runs/${summarized?.id ?? ''}`)).toEqual(summarized);
    expect((await api('/api/s/demo/runs/20990101-000000-ffff')).status).toBe(404);
  });

  it('serves a running record whose process went away as lost, and sends the page an fs event for it', async () => {
    const quick = startServer({ root, port: 0, pollMs: 50 });
    const sse = await listen(quick.url);
    // A stand-in for a tw process: `ps` shows tw.ts in its command line. It lives until the test
    // ends it, after `running` is seen: a fixed lifetime raced the first fs event under load.
    const dying = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60_000)', 'tw.ts']);
    try {
      const id = '20261127-020000-0dea';
      const path = `life/runs/${id}.json`;
      writeFileSync(
        join(root, path),
        JSON.stringify({
          id,
          chain: 'run',
          input: { step: 'slow' },
          steps: [],
          output: null,
          ok: false,
          state: 'running',
          pid: dying.pid,
          pane: '2-runs/1-slow.log',
        }),
      );
      const get = async () =>
        (await (await fetch(new URL(`/api/s/life/runs/${id}`, quick.url))).json()) as Run;
      await sse.waitFor((e) => e.event === 'fs' && e.data.path === path);
      expect(await get()).toMatchObject({ state: 'running' });
      sse.events.length = 0;
      dying.kill();
      await dying.exited;
      await sse.waitFor((e) => e.event === 'fs' && e.data.path === path);
      expect(await get()).toMatchObject({ state: 'lost' });
    } finally {
      dying.kill();
      await sse.close();
      quick.stop();
      rmSync(join(root, 'life/runs/20261127-020000-0dea.json'), { force: true });
    }
  });

  it('names the commits among hex strings the page saw, and only those; a bad query is 400', async () => {
    expect(await body(`/api/s/demo/commits?q=${head.slice(0, 7)},deadbee1,${head}`)).toEqual({
      [head.slice(0, 7)]: { repo: 'app', sha: head },
      [head]: { repo: 'app', sha: head },
    });
    expect((await api('/api/s/demo/commits?q=abc')).status).toBe(400);
    expect((await api('/api/s/demo/commits?q=HEAD~1')).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => (0xabc0000 + i).toString(16));
    expect((await api(`/api/s/demo/commits?q=${many.join(',')}`)).status).toBe(400);
  });

  it('sends an fs event for a chat line the CLI appends', async () => {
    const sse = await listen(srv.url);
    await send(root, 'demo', 'hello from the terminal');
    await sse.waitFor((e) => e.event === 'fs' && e.data.path === 'demo/chat.jsonl');
    await sse.close();
  });

  it('pings as a named event, which EventSource shows to the page (a comment it would hide)', async () => {
    const quick = startServer({ root, port: 0, heartbeatMs: 50 });
    try {
      const sse = await listen(quick.url);
      expect((await sse.waitFor((e) => e.event === 'ping', 2000)).data).toEqual({});
      await sse.close();
    } finally {
      quick.stop();
    }
  });

  it("watches only open sessions' repos: none while closed, again once reopened, and a deleted repo's watch ends with one line", async () => {
    const own = temp('tw-watches-');
    const shutRepo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    const goneRepo = makeRepo({ 'b.ts': 'export const b = 1;\n' });
    await newSession(own, 'shut', spec(shutRepo), GLAB);
    await newSession(own, 'kept', spec(goneRepo), GLAB);
    const file = join(own, 'shut', 'session.json');
    const opened = readFileSync(file, 'utf8');
    const closed = JSON.stringify({ ...JSON.parse(opened), closed: '2026-12-08T00:00:00.000Z' });
    writeFileSync(file, closed);
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const quick = startServer({ root: own, port: 0, pollMs: 50 });
    const sse = await listen(quick.url);
    const shut = () => sse.events.filter((e) => e.event === 'changes' && e.data.s === 'shut');
    try {
      // Closed: an edit in its repo reaches no one (a watch would send it as editing after 300 ms).
      write(shutRepo, { 'a.ts': 'export const a = 2;\n' });
      await Bun.sleep(800);
      expect(shut()).toEqual([]);
      // Reopened (as new-session does): watched again, and the first sweep finds the edit.
      writeFileSync(file, opened);
      await sse.waitFor(
        (e) => e.event === 'changes' && e.data.s === 'shut' && e.data.path === 'a.ts',
      );
      // Closed again: the watch ends.
      writeFileSync(file, closed);
      await Bun.sleep(300);
      sse.events.length = 0;
      write(shutRepo, { 'a.ts': 'export const a = 3;\n' });
      await Bun.sleep(800);
      expect(shut()).toEqual([]);
      // A repo removed under its watch (a worktree deleted): one line, not one per poll.
      const gone = realpathSync(goneRepo); // as the session holds it (/private/var on macOS)
      rmSync(goneRepo, { recursive: true, force: true });
      await Bun.sleep(500);
      const said = errors.mock.calls.map(([m]) => String(m)).filter((m) => m.includes(gone));
      expect(said).toEqual([`changes: ${gone} is gone; stopped watching it`]);
    } finally {
      await sse.close();
      quick.stop();
      errors.mockRestore();
    }
  });

  it('a repo deleted in the middle of its sweep ends the watch with the same one line, not a git error', async () => {
    const own = temp('tw-vanish-');
    const repoDir = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    await newSession(own, 'vanish', spec(repoDir), GLAB);
    const real = realpathSync(repoDir);
    // A git that deletes the repo during `git status` once .vanish exists, and reports a change, so
    // the sweep's next git call (the diff) has no working directory: a worktree removed mid-sweep.
    const bin = temp('tw-stub-git-');
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\ncase "$*" in *status*) if [ -f .vanish ]; then rm -rf "$(pwd -P)"; printf ' M a.ts\\0'; exit 0; fi;; esac\nexec ${Bun.which('git') ?? 'git'} "$@"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    const served = serveWithGit(own, bin);
    try {
      await eventually(() => served.out().includes('tree-web on'));
      writeFileSync(join(repoDir, '.vanish'), '');
      await eventually(() => served.err().includes(real));
      await Bun.sleep(2500); // past the next poll, which used to log the line that ends the watch
      const said = served
        .err()
        .split('\n')
        .filter((l) => l.includes(real));
      expect(said).toEqual([`changes: ${real} is gone; stopped watching it`]);
    } finally {
      served.child.kill();
    }
  }, 15_000);

  it('a file that changes between git status and the look at it is never shown with an empty diff', async () => {
    const own = temp('tw-between-');
    const repoDir = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    write(repoDir, { 'a.ts': 'export const a = 2;\n' });
    await newSession(own, 'between', spec(repoDir), GLAB);
    // A git that deletes a.ts just after a `git status` that found nothing changed, once.
    const bin = temp('tw-between-git-');
    const armed = join(bin, 'armed');
    const real = Bun.which('git') ?? 'git';
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" != status ]; then exec ${real} "$@"; fi\n${real} "$@" > "${bin}/said.$$"\nif [ -f "${armed}" ] && ! [ -s "${bin}/said.$$" ]; then rm "${armed}" a.ts; fi\ncat "${bin}/said.$$"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    const served = serveWithGit(own, bin);
    try {
      const url = await letInTo(served, own);
      type Listed = { path: string; deleted?: true; add: number; del: number };
      const listed = async () => {
        const res = await fetch(new URL('/api/s/between/changes', url));
        return ((await res.json()) as { files: Listed[] }).files[0];
      };
      expect(await listed()).toMatchObject({ path: 'a.ts', add: 1, del: 1 });
      writeFileSync(armed, '');
      write(repoDir, { 'a.ts': 'export const a = 1;\n' });
      let file = await listed();
      for (const end = Date.now() + 8000; !file?.deleted && Date.now() < end; file = await listed())
        await Bun.sleep(20);
      expect(file).toMatchObject({ path: 'a.ts', deleted: true, add: 0, del: 1 });
    } finally {
      served.child.kill();
    }
  }, 15_000);

  it('a repo with 400 untracked files: the server starts without making every diff first, fills them in by itself, and a reader gets them whole', async () => {
    const own = temp('tw-many-');
    const many = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    const files = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [
        `new/f${String(i).padStart(3, '0')}.ts`,
        `export const f = ${String(i)};\n`,
      ]),
    );
    write(many, { ...files, 'a.ts': 'export const a = 2;\n' });
    await newSession(own, 'many', spec(many), GLAB);
    const start = () => {
      const t0 = performance.now();
      const server = startServer({ root: own, port: 0 });
      return { server, ms: performance.now() - t0 }; // 400 git diffs took 1.8 s here
    };

    // No reader: the diffs left after the first batch still come, as changes events.
    const first = start();
    try {
      expect(first.ms).toBeLessThan(800);
      const sse = await listen(first.server.url);
      const last = await sse.waitFor(
        (e) => e.event === 'changes' && e.data.path === 'new/f399.ts',
        10_000,
      );
      expect(last.data).toMatchObject({ state: 'changed', add: 1, del: 0 });
      await sse.close();
    } finally {
      first.server.stop();
    }

    // A reader at once: the list and a file come out whole, their diffs made on the spot.
    const second = start();
    try {
      expect(second.ms).toBeLessThan(800);
      const get = async (path: string): Promise<unknown> =>
        (await fetch(new URL(path, second.server.url))).json();
      const list = (await get('/api/s/many/changes')) as {
        files: { path: string; state: string; add: number; del: number; hunks: number }[];
      };
      expect(list.files).toHaveLength(401);
      expect(list.files.every((f) => f.state === 'changed' && f.hunks === 1)).toBe(true);
      expect(list.files.find((f) => f.path === 'a.ts')).toMatchObject({ add: 1, del: 1 });
      expect(list.files.find((f) => f.path === 'new/f399.ts')).toMatchObject({ add: 1, del: 0 });
      const one = (await get('/api/s/many/changes?repo=app&path=new%2Ff200.ts')) as {
        hunks: Hunk[];
      };
      expect(one.hunks[0]?.lines).toEqual([{ kind: '+', text: 'export const f = 200;' }]);
    } finally {
      second.server.stop();
    }
  }, 30_000);

  it('scans a closed session by its session.json alone: 20 closed sessions of 90 files each add 40 paths, and one that reopens is walked again; neither turn sends an event per file', async () => {
    const own = temp('tw-scan-');
    await newSession(own, 'open', spec(), GLAB);
    // Four windows of five panes, 60 run records and 10 asks: what a session that ran a while holds.
    const many = Object.fromEntries([
      ...Array.from({ length: 20 }, (_, i): [string, string] => [
        `${String(Math.floor(i / 5) + 1)}-win/${String((i % 5) + 1)}-pane.md`,
        `pane ${String(i)}\n`,
      ]),
      ...Array.from({ length: 60 }, (_, i): [string, string] => [
        `runs/20261217-0000${String(i).padStart(2, '0')}-0abc.json`,
        '{}',
      ]),
      ...Array.from({ length: 10 }, (_, i): [string, string] => [
        `asks/20261217-0100${String(i).padStart(2, '0')}-0abc.json`,
        '{}',
      ]),
    ]);
    const opened = readFileSync(join(own, 'open', 'session.json'), 'utf8');
    const closed = JSON.stringify({ ...JSON.parse(opened), closed: '2026-12-17T00:00:00.000Z' });
    const shut = Array.from({ length: 20 }, (_, i) => `shut-${String(i).padStart(2, '0')}`);
    /** session.json through a rename, as tw writes it: a rescan never reads half of it. */
    const put = (s: string, text: string) => {
      writeFileSync(join(own, s, '.session.json.tmp'), text);
      renameSync(join(own, s, '.session.json.tmp'), join(own, s, 'session.json'));
    };
    for (const s of shut) {
      cpSync(join(own, 'open'), join(own, s), { recursive: true });
      write(join(own, s), many);
      put(s, closed);
    }
    const of = (scan: Map<string, string>, s: string) =>
      [...scan.keys()].filter((p) => p === s || p.startsWith(`${s}/`));
    const scan = scanRoot(own);
    const open = of(scan, 'open');
    expect(open).toContain('open/session.json');
    expect(open).toContain('open/chat.jsonl');
    for (const s of shut) expect(of(scan, s)).toEqual([s, `${s}/session.json`]);
    expect(scan.size).toBe(open.length + 2 * shut.length); // 1,800 more files were stat'ed before

    const quick = startServer({ root: own, port: 0, pollMs: 50 });
    const sse = await listen(quick.url);
    const heard = (s: string) =>
      sse.events
        .filter((e) => e.event === 'fs' && String(e.data.path).startsWith(`${s}/`))
        .map((e) => e.data);
    const said = (path: string) => sse.waitFor((e) => e.event === 'fs' && e.data.path === path);
    try {
      // Closed: a write in it is not walked, so it reaches no one.
      write(join(own, 'shut-03'), { '1-win/1-pane.md': 'edited while closed\n' });
      await Bun.sleep(300);
      expect(heard('shut-03')).toEqual([]);
      // Reopened: one event, its session.json's, and its files are walked again.
      put('shut-03', opened);
      await said('shut-03/session.json');
      await Bun.sleep(200);
      expect(heard('shut-03')).toEqual([{ path: 'shut-03/session.json' }]);
      const back = of(scanRoot(own), 'shut-03');
      expect(back).toContain('shut-03/1-win/1-pane.md');
      expect(back.length).toBeGreaterThan(Object.keys(many).length);
      write(join(own, 'shut-03'), { '1-win/1-pane.md': 'edited once open\n' });
      await said('shut-03/1-win/1-pane.md');
      // Closed again: its session.json's event, and no `gone` for each of its files.
      sse.events.length = 0;
      put('shut-03', closed);
      await said('shut-03/session.json');
      await Bun.sleep(200);
      expect(heard('shut-03')).toEqual([{ path: 'shut-03/session.json' }]);
    } finally {
      await sse.close();
      quick.stop();
    }
  });

  it('a burst of writes under <root>/store/ (a save) or <root>/tls/ starts no rescan and sends no fs event', async () => {
    const own = temp('tw-quiet-');
    await newSession(own, 'calm', spec(), GLAB);
    let rescans = 0;
    const quiet = startServer({
      root: own,
      port: 0,
      pollMs: 60_000, // no poll in this test: only the watcher starts a rescan
      onRescan: () => {
        rescans += 1;
      },
    });
    const sse = await listen(quiet.url);
    try {
      await Bun.sleep(300); // the watcher may still report the session just made
      rescans = 0;
      sse.events.length = 0;
      write(
        join(own, 'store'),
        Object.fromEntries(
          Array.from({ length: 300 }, (_, i) => [
            `sessions/calm/${String(i)}.md`,
            `${String(i)}\n`,
          ]),
        ),
      );
      write(join(own, 'tls'), { 'scratch.txt': 'not a certificate\n' });
      await Bun.sleep(500);
      const quietSoFar = () => ({ rescans, fs: sse.events.filter((e) => e.event === 'fs') });
      expect(quietSoFar()).toEqual({ rescans: 0, fs: [] });
      // A session's file still starts one.
      write(join(own, 'calm'), { '0-issue/2-note.md': 'note\n' });
      await sse.waitFor((e) => e.event === 'fs' && e.data.path === 'calm/0-issue/2-note.md');
      expect(rescans).toBeGreaterThan(0);
    } finally {
      await sse.close();
      quiet.stop();
    }
  });

  it('a repo whose git status takes 2 s holds no request: GET / answers in under 200 ms while that sweep runs, and the changes list fills in after it', async () => {
    const own = temp('tw-slow-');
    const slowRepo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    write(slowRepo, { 'a.ts': 'export const a = 2;\n' });
    await newSession(own, 'slow', spec(slowRepo), GLAB);
    // A git whose `status` sleeps 2 s, as one in a repo with a stale index did (1.72 s), marking
    // when each one starts and ends.
    const bin = temp('tw-slow-git-');
    const marks = temp('tw-slow-marks-');
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" = status ]; then : > "${marks}/start.$$"; sleep 2; : > "${marks}/end.$$"; fi\nexec ${Bun.which('git') ?? 'git'} "$@"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    const marked = (kind: string) => readdirSync(marks).filter((f) => f.startsWith(kind)).length;
    const served = serveWithGit(own, bin);
    try {
      const url = await letInTo(served, own);
      await eventually(() => marked('start') > 0);
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const page = await fetch(url);
        await page.text();
        times.push(performance.now() - t0);
        expect(page.status).toBe(200);
      }
      expect(marked('end')).toBe(0); // all while that first git status ran
      expect(Math.max(...times)).toBeLessThan(200);
      const list = (await (await fetch(new URL('/api/s/slow/changes', url))).json()) as object;
      expect(list).toMatchObject({ files: [{ path: 'a.ts', state: 'changed', add: 1, del: 1 }] });
      expect(marked('end')).toBeGreaterThan(0);
    } finally {
      served.child.kill();
    }
  }, 15_000);

  it("refreshes a stale index once, when the repo's watch starts, so its sweeps' git status reads no file again; a locked index is left quietly and refreshed at the next watch start", async () => {
    const own = temp('tw-stale-');
    const files = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        `src/f${String(i).padStart(3, '0')}.ts`,
        `export const f = ${String(i)};\n`,
      ]),
    );
    const stale = makeRepo(files);
    // Every file's stat changes and not its content, as a fresh clone's racily clean entries: git
    // status must read each one again, and with optional locks off it never writes down what it found.
    const past = new Date(Date.now() - 60_000);
    for (const f of Object.keys(files)) utimesSync(join(stale, f), past, past);
    const statDirty = () =>
      git(stale, 'diff-files', '--name-only').split('\n').filter(Boolean).length;
    Bun.spawnSync(['git', 'status', '--porcelain'], {
      cwd: stale,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    expect(statDirty()).toBe(200);
    await newSession(own, 'stale', spec(stale), GLAB);
    const file = join(own, 'stale', 'session.json');
    const opened = readFileSync(file, 'utf8');
    const closed = JSON.stringify({ ...JSON.parse(opened), closed: '2026-12-17T00:00:00.000Z' });
    const index = join(stale, '.git', 'index');
    const lock = join(stale, '.git', 'index.lock');
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    writeFileSync(lock, ''); // another git holds the index
    const quick = startServer({ root: own, port: 0, pollMs: 50 });
    const changes = async () =>
      (await fetch(new URL('/api/s/stale/changes', quick.url))).json() as Promise<object>;
    try {
      // Locked: the first sweep runs (nothing changed), the index stays as it was, nothing is said,
      // and the polls' sweeps never try again.
      expect(await changes()).toEqual({ base: 'HEAD', files: [] });
      await Bun.sleep(300);
      expect(statDirty()).toBe(200);
      const real = realpathSync(stale);
      expect(errors.mock.calls.filter(([m]) => String(m).includes(real))).toEqual([]);
      // Unlocked, and the watch starts again (the session closed, then reopened): refreshed once.
      rmSync(lock);
      const before = statSync(index).mtimeMs;
      writeFileSync(file, closed);
      await Bun.sleep(300);
      writeFileSync(file, opened);
      const until = Date.now() + WAIT_MS;
      while (statDirty() > 0 && Date.now() < until) await Bun.sleep(50);
      expect(statDirty()).toBe(0);
      expect(statSync(index).mtimeMs).toBeGreaterThan(before);
      expect(await changes()).toEqual({ base: 'HEAD', files: [] });
    } finally {
      quick.stop();
      errors.mockRestore();
      rmSync(lock, { force: true });
    }
  });

  it('streams changes: editing with hunks, nothing for ignored files, then changed, committed, reverted and dropped', async () => {
    const sse = await listen(srv.url);
    const change = (path: string, state: string) => (e: SseEvent) =>
      e.event === 'changes' &&
      e.data.s === 'watch' &&
      e.data.path === path &&
      e.data.state === state;
    write(watched, {
      'src/w.ts': 'export const w = 2;\n',
      'src/new.ts': 'export const n = 1;\n',
      'dist/out.js': 'built\n',
      'debug.log': 'noise\n',
    });
    const editing = await sse.waitFor(change('src/w.ts', 'editing'));
    expect(editing.data).toMatchObject({ repo: 'app', add: 1, del: 1 });
    expect((editing.data.hunks as Hunk[])[0]?.lines).toEqual([
      { kind: '-', text: 'export const w = 1;' },
      { kind: '+', text: 'export const w = 2;' },
    ]);
    const created = await sse.waitFor(change('src/new.ts', 'editing'));
    expect(created.data).toMatchObject({ add: 1, del: 0 });
    rmSync(join(watched, 'src/new.ts'));

    await sse.waitFor(change('src/w.ts', 'changed'), 6000);
    git(watched, 'add', 'src/w.ts');
    git(watched, 'commit', '-qm', 'w');
    const committed = await sse.waitFor(change('src/w.ts', 'committed'), 5000);
    expect(committed.data.commit).toBe(git(watched, 'rev-parse', 'HEAD'));

    await sse.waitFor(change('src/new.ts', 'reverted'), 6000);
    await sse.waitFor((e) => change('src/new.ts', 'reverted')(e) && e.data.dropped === true, 4000);
    const ignored = sse.events.filter(
      (e) => e.event === 'changes' && /^(dist\/|debug\.log)/.test(String(e.data.path)),
    );
    expect(ignored).toEqual([]);

    const list = (await body('/api/s/watch/changes')) as { base: string; files: unknown[] };
    expect(list).toMatchObject({
      base: 'HEAD',
      files: [
        { repo: 'app', path: 'README.md', state: 'changed', add: 2, del: 0, hunks: 1 },
        { repo: 'app', path: 'src/w.ts', state: 'committed', add: 0, del: 0, hunks: 0 },
      ],
    });
    const readme = (await body('/api/s/watch/changes?repo=app&path=README.md')) as {
      hunks: Hunk[];
    };
    expect(readme.hunks).toHaveLength(1);
    expect((await api('/api/s/watch/changes?repo=app&path=dist/out.js')).status).toBe(404);
    const mr = (await body('/api/s/watch/changes?base=mr')) as { files: { path: string }[] };
    expect(mr.files.map((f) => f.path)).toEqual(['README.md', 'src/w.ts']);
    await sse.close();
  }, 20_000);

  it('serves one file with the whole file as context (context=full), against HEAD or the merge-base, only for a path git lists as changed', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${String(i + 1)}`);
    write(watched, { 'src/long.ts': `${lines.join('\n')}\n` });
    git(watched, 'add', 'src/long.ts');
    git(watched, 'commit', '-qm', 'long');
    lines[1] = 'line 2 changed';
    lines[17] = 'line 18 changed';
    write(watched, { 'src/long.ts': `${lines.join('\n')}\n` });
    const file = '/api/s/watch/changes?repo=app&path=src/long.ts';
    const until = Date.now() + 6000; // the watcher's 300 ms debounce, or its 2 s poll
    // Until its diff against the commit: a sweep before that saw a new file.
    const seen = async () => (await body(file)) as { hunks?: Hunk[] };
    while ((await seen()).hunks?.[0]?.oldStart !== 1 && Date.now() < until) await Bun.sleep(50);

    const near = (await body(file)) as { hunks: Hunk[] };
    expect(near.hunks.map((h) => [h.oldStart, h.oldLines])).toEqual([
      [1, 5],
      [15, 6],
    ]);
    const full = (await body(`${file}&context=full`)) as { state: string; hunks: Hunk[] };
    expect(full).toMatchObject({ repo: 'app', path: 'src/long.ts', add: 2, del: 2 });
    expect(['editing', 'changed']).toContain(full.state);
    expect(full.hunks).toHaveLength(1);
    expect(full.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 20, newStart: 1, newLines: 20 });
    expect(full.hunks[0]?.lines.filter((l) => l.kind === ' ')).toHaveLength(18);
    // Against the merge-base the file is new: every line is added.
    const mr = (await body(`${file}&base=mr&context=full`)) as { hunks: Hunk[] };
    expect(mr).toMatchObject({ state: 'changed', add: 20, del: 0 });
    expect(mr.hunks).toHaveLength(1);

    const one = (path: string, query = '') =>
      api(`/api/s/watch/changes?repo=app&path=${path}&context=full${query}`);
    expect((await one('dist/out.js')).status).toBe(404); // ignored: never read
    expect((await one('dist/out.js', '&base=mr')).status).toBe(404);
    expect((await one('src/w.ts')).status).toBe(404); // committed: no diff against HEAD
    expect((await api(`${file}&context=lines`)).status).toBe(400);
    expect((await api('/api/s/watch/changes?context=full')).status).toBe(400);
  }, 15_000);

  it('says a file the work tree no longer has is deleted, in the event, the list and its diff', async () => {
    const sse = await listen(srv.url);
    rmSync(join(watched, 'src/w.ts'));
    try {
      const event = await sse.waitFor(
        (e) =>
          e.event === 'changes' &&
          e.data.s === 'watch' &&
          e.data.path === 'src/w.ts' &&
          e.data.deleted === true,
        6000,
      );
      expect(event.data).toMatchObject({ repo: 'app', add: 0, del: 1 });
      expect((event.data.hunks as Hunk[])[0]).toMatchObject({ newStart: 0, newLines: 0 });
      interface Listed {
        files: { path: string; deleted?: boolean }[];
      }
      const list = (await body('/api/s/watch/changes')) as Listed;
      expect(list.files.find((f) => f.path === 'src/w.ts')?.deleted).toBe(true);
      expect(list.files.find((f) => f.path === 'README.md')).not.toHaveProperty('deleted');
      expect(await body('/api/s/watch/changes?repo=app&path=src/w.ts')).toMatchObject({
        deleted: true,
      });
      expect(await body('/api/s/watch/changes?repo=app&path=src/w.ts&context=full')).toMatchObject({
        deleted: true,
      });
      const mr = (await body('/api/s/watch/changes?base=mr')) as Listed;
      expect(mr.files.find((f) => f.path === 'src/w.ts')?.deleted).toBe(true);
    } finally {
      git(watched, 'checkout', '--', 'src/w.ts');
      await sse.close();
    }
  }, 15_000);
});

chatsFit([
  'chain:run',
  'claude:ack',
  'claude:summary',
  'claude:window',
  'user:decision',
  'user:held',
]);
