/** tw.ts: ladder, deploy and the MR draft, and what the agent still has to answer. What they share is in tw.suite.ts. */
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Followed } from '../shared/contract';
import { git, tree, write } from './testkit';
import { type Tree } from '../app/tree';
import {
  ack,
  decidePane,
  needsSummary,
  newWindow,
  type Run,
  type RunOutput,
  send,
  splitWindow,
  type TreeWebServer,
} from '../app/tw';
import {
  ask,
  askAlone,
  deploy,
  ladder,
  mrDraft,
  newSession,
  refusal,
  runStep,
  shot,
  timedStep,
} from './door.suite';
import { twKit } from './tw.suite';

const {
  startServer,
  fetch,
  letIn,
  pagePost,
  temp,
  makeRepo,
  repo,
  head,
  GLAB,
  root,
  spec,
  act,
  shownRun,
  chatLines,
  chatsFit,
} = twKit();

describe('ladder, deploy, the MR draft and the decide diff', () => {
  const STEPS_SHIP = {
    one: { repo: 'app', cmd: 'echo " 2 pass"; echo " 0 fail"' },
    bad: { repo: 'app', cmd: 'echo "src/a.ts(1,1): error TS1005: x"; exit 2' },
    two: { repo: 'app', cmd: 'echo two' },
    slow: { repo: 'app', cmd: 'sleep 0.6' },
  };
  beforeAll(async () => {
    await newSession(root, 'ship', { ...spec(), steps: STEPS_SHIP }, GLAB);
  });

  it('the decide diff names each node whose drawn line the answer changed', async () => {
    const w = newWindow(root, 'ship', 'flow');
    const made = await splitWindow(root, 'ship', w.n, 'flow', 'tree', JSON.stringify(tree()));
    const run = await decidePane(root, 'ship', made.pane, 'q1', 'b');
    const changed = (
      run.output as { changed: { node: string; before: string | null; after: string | null }[] }
    ).changed;
    expect(changed.map((c) => c.node)).toEqual(['guard']);
    expect(changed[0]?.before).toContain('→ [#7] 403');
    expect(changed[0]?.before).toContain('❓1');
    expect(changed[0]?.after).not.toContain('403');
  });

  it('ladder runs the steps in order as their own runs, stops at the first ✗, and writes the MR table', async () => {
    const run = await ladder(root, 'ship', ['one', 'bad', 'two']);
    expect(run).toMatchObject({ chain: 'ladder', ok: false, state: 'done' });
    expect(run.steps.map((s) => [s.name, s.ok])).toEqual([
      ['one', true],
      ['bad', false],
    ]);
    const out = run.output as {
      rungs: { step: string; run: string | null; level: string | null; text: string }[];
      table: string;
    };
    expect(out.rungs.map((r) => [r.step, r.level])).toEqual([
      ['one', 'success'],
      ['bad', 'error'],
      ['two', null],
    ]);
    expect(out.rungs[2]?.run).toBeNull();
    expect(out.table.split('\n')).toEqual([
      '| Rung | Command / check | Result |',
      '|---|---|---|',
      '| one | `echo " 2 pass"; echo " 0 fail"` | ✓ 2 pass · 0 fail |',
      '| bad | `echo "src/a.ts(1,1): error TS1005: x"; exit 2` | ✗ typecheck 1 type error |',
      '| two | `echo two` | not run: an earlier rung failed |',
    ]);
    const kept = await ladder(root, 'ship', ['bad', 'two'], { keepGoing: true });
    expect((kept.output as { rungs: { run: string | null }[] }).rungs.every((r) => r.run)).toBe(
      true,
    );
    expect(chatLines('ship').filter((e) => e.run === run.id)).toHaveLength(1); // its card, once
  });

  it('a step marked ! runs alone: nothing starts beside it, and it waits for nothing else (exit 3)', async () => {
    const lone = ladder(root, 'ship', ['slow!']);
    let running = false;
    for (let i = 0; i < 100 && !running; i++) {
      await Bun.sleep(10);
      running = readdirSync(join(root, 'ship/runs')).some((f) => {
        const r = JSON.parse(readFileSync(join(root, 'ship/runs', f), 'utf8')) as Run;
        return r.alone === true && r.state === 'running';
      });
    }
    expect(running).toBe(true);
    await expect(runStep(root, 'ship', 'one')).rejects.toThrow('waits: slow runs alone');
    expect((await lone).ok).toBe(true);
    // The app says so with the code that is exit 3, also of a run of another process.
    const standIn = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(5000)', 'tw.ts']);
    const fake = join(root, 'ship/runs/20261127-030000-a10e.json');
    writeFileSync(
      fake,
      JSON.stringify({
        id: '20261127-030000-a10e',
        chain: 'run',
        input: { step: 'slow' },
        steps: [],
        output: null,
        ok: false,
        state: 'running',
        pid: standIn.pid,
        alone: true,
      }),
    );
    const busyNow = await refusal(runStep(root, 'ship', 'one'));
    standIn.kill();
    rmSync(fake);
    expect(busyNow).toMatchObject({
      code: 'busy',
      exit: 3,
      message: expect.stringContaining('one waits: slow runs alone') as string,
    });
    const busy = runStep(root, 'ship', 'slow');
    await Bun.sleep(100);
    const blocked = await ladder(root, 'ship', ['one!']);
    expect(blocked.steps[0]).toMatchObject({
      name: 'one',
      ok: false,
      note: expect.stringContaining('runs alone, but slow') as string,
    });
    await busy;
  });

  it('a deploy keeps how each app ended, as the agent part found it; its pane is this deploy’s alone', async () => {
    const app = makeRepo({ 'a.txt': '1\n' });
    const sha = git(app, 'rev-parse', 'HEAD');
    await newSession(root, 'dep', { ...spec(app), steps: {} }, GLAB);
    process.env.TREE_WEB_DEPLOY_URLS = JSON.stringify({ app: 'http://127.0.0.1:9/version' });
    const ended = (state: string, deployed: string | null) =>
      deploy(root, 'dep', { app: sha }, ([at]) => {
        expect(at).toEqual({
          repo: 'app',
          target: sha,
          url: 'http://127.0.0.1:9/version',
          path: realpathSync(app),
        });
        const how = { repo: 'app', target: sha, deployed, state, text: `app ${state}` };
        return { fetch: 1, wait: 2, apps: [how] };
      });
    try {
      expect((await ended('deployed', sha)).output).toMatchObject({
        apps: [{ repo: 'app', target: sha, deployed: sha, state: 'deployed' }],
        result: { level: 'success' },
        pane: '2-deployment/1-deploy.log',
      });
      expect(await ended('waiting', null)).toMatchObject({
        ok: false,
        output: { apps: [{ state: 'waiting' }], result: { level: 'error' } },
      });
      expect(await ended('unreachable', null)).toMatchObject({
        output: { apps: [{ state: 'unreachable' }], result: { level: 'critical' } },
      });
      const failed = 'git fetch in app: no route';
      expect(await deploy(root, 'dep', { app: sha }, () => ({ fetch: 1, failed }))).toMatchObject({
        ok: false,
        output: null,
        steps: [{ name: 'fetch', ok: false, note: expect.stringContaining(failed) as string }],
      });
      // The pane shows this deploy, not the last one's log. Here the app writes this line alone: the
      // rest (`FETCH FAILED`) comes in the reports of the agent part.
      expect(readFileSync(join(root, 'dep/2-deployment/1-deploy.log'), 'utf8')).toMatch(
        /^\$ tw deploy app=\w{7}\n$/,
      );
      const none = () => ({});
      expect(await refusal(deploy(root, 'dep', { app: 'main' }, none))).toMatchObject({ exit: 2 });
      expect(await refusal(deploy(root, 'dep', { nope: sha }, none))).toMatchObject({ exit: 2 });
    } finally {
      Reflect.deleteProperty(process.env, 'TREE_WEB_DEPLOY_URLS');
    }
  });

  it("a deploy is given the URL the profile's settings name for the app; with none set it says how to set one (exit 2)", async () => {
    const own = temp('tw-deploy-set-');
    const app = makeRepo({ 'a.txt': '1\n' });
    const sha = git(app, 'rev-parse', 'HEAD');
    await newSession(own, 'dep', { ...spec(app), steps: {} }, GLAB);
    /** The URL a deploy started now is given. */
    const given = async () => {
      let url = '';
      await deploy(own, 'dep', { app: sha }, ([at]) => {
        url = at?.url ?? '';
        return { fetch: 1, failed: 'not asked here' };
      });
      return url;
    };
    expect(await refusal(given())).toEqual({
      code: 'usage',
      exit: 2,
      message:
        '--app app: no dev version URL is set for it in this profile. Set it with: tw config set deploy.app <url of a JSON whose "version" is the commit dev runs>',
    });
    const url = 'http://127.0.0.1:9/version';
    await askAlone(own, '/api/act', { do: 'config', key: 'deploy.app', value: url });
    expect(await given()).toBe(url);
    // TREE_WEB_DEPLOY_URLS still wins over the setting.
    const wins = 'http://127.0.0.1:10/version';
    process.env.TREE_WEB_DEPLOY_URLS = JSON.stringify({ app: wins });
    try {
      expect(await given()).toBe(wins);
    } finally {
      Reflect.deleteProperty(process.env, 'TREE_WEB_DEPLOY_URLS');
    }
  });

  it("the page names the app's own program and this root, so the commands it shows work from any folder", async () => {
    const own = temp("tw-cli-it's-");
    const quiet = startServer({ root: own, port: 0 });
    try {
      const text = await (await fetch(quiet.url)).text();
      const cli = /<meta name="tw-cli" content="([^"]*)" \/>/.exec(text)?.[1] ?? '';
      const command = cli
        .replaceAll('&#x27;', "'")
        .replaceAll('&#39;', "'")
        .replaceAll('&amp;', '&');
      expect(command).toEndWith('/app/tree-web');
      // As pasted in a shell, elsewhere: it runs in this root.
      const p = Bun.spawnSync(['sh', '-c', `${command} revoke d-00000000`], {
        cwd: temp('tw-elsewhere-'),
        env: { ...process.env, TREE_WEB_ROOT: undefined },
        stderr: 'pipe',
      });
      expect(p.exitCode).toBe(1);
      expect(p.stderr.toString()).toContain('no device d-00000000 (');
    } finally {
      quiet.stop();
    }
  });

  it("Jira keys link only with the profile's Jira setting: in the MR's refs, and on the page, which gets it from the server", async () => {
    const own = temp('tw-jira-');
    const app = makeRepo({ 'a.txt': '1\n' });
    await newSession(own, 'jira', { ...spec(app), steps: {} }, GLAB);
    const file = join(own, 'jira', 'session.json');
    const session = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...session, title: 'Totals are wrong (SHOP-12, UTF-8)' }));
    const refs = async () =>
      /^Closes #7.*$/m.exec((await mrDraft(own, 'jira', 'app', {})).text)?.[0];
    const quiet = startServer({ root: own, port: 0 });
    const meta = async () =>
      /<meta name="tw-jira" content="[^"]*" \/>/.exec(await (await fetch(quiet.url)).text())?.[0];
    const logged = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await refs()).toBe('Closes #7');
      expect(await meta()).toBe('<meta name="tw-jira" content="" />');
      const jira = { base: 'https://jira.example.com/a$&b/', keys: ['SHOP'] };
      write(own, { 'config.json': JSON.stringify({ jira }) });
      expect(await refs()).toBe(
        'Closes #7 · Jira: [SHOP-12](https://jira.example.com/a$&b/SHOP-12)',
      );
      // Read on each load of the page: no restart after a change.
      expect(await meta()).toBe(
        '<meta name="tw-jira" content="{&quot;base&quot;:&quot;https://jira.example.com/a$&amp;b/&quot;,&quot;keys&quot;:[&quot;SHOP&quot;]}" />',
      );
      // A file that isn't valid: the MR says so, and the page still opens, without the links.
      write(own, { 'config.json': '{"jira": 1}' });
      const bad = `${join(own, 'config.json')}: jira must be a JSON object`;
      await expect(mrDraft(own, 'jira', 'app', {})).rejects.toThrow(bad);
      expect(await meta()).toBe('<meta name="tw-jira" content="" />');
      expect(logged).toHaveBeenCalledWith(`Jira links are off: ${bad}`);
    } finally {
      logged.mockRestore();
      quiet.stop();
    }
  });

  it('mr --draft builds the description from the session; --final needs every part written and every image uploaded', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    const file = join(temp('tw-mr-'), 'before.png');
    writeFileSync(file, png);
    const shotOut = await shot(root, 'ship', file, {
      screen: 'Manage Orders',
      role: 'Admin Crew',
      when: 'before',
    });
    const draft = await mrDraft(root, 'ship', 'app', {});
    expect(draft.pane).toMatch(/^\d+-ship\/1-mr-app\.md$/);
    expect(draft.text).toContain('## What\n\n<!-- write:');
    expect(draft.text).toContain('Closes #7');
    expect(draft.text).toContain('## Request flow (resolved): GET /x');
    expect(draft.text).toContain('```text\nRoute');
    expect(draft.text).toContain(
      `| Admin Crew | ![Manage Orders · Admin Crew · before](/api/s/ship/asset/${shotOut.asset}) | — |`,
    );
    // The newest ladder's table: the `one!` that waited for `slow`.
    expect(draft.text).toContain('## Test ladder\n\n| Rung | Command / check | Result |');
    expect(draft.text).toContain(
      '| one (alone) | `echo " 2 pass"; echo " 0 fail"` | ✗ one runs alone, but slow',
    );
    expect(draft.assets).toEqual([
      { name: shotOut.asset, path: join(root, 'ship/assets', shotOut.asset) },
    ]);
    await expect(mrDraft(root, 'ship', 'app', { uploads: {} })).rejects.toThrow('not uploaded yet');
    const uploads = { [shotOut.asset]: '![before](/uploads/abc/before.png)' };
    await expect(mrDraft(root, 'ship', 'app', { uploads })).rejects.toThrow('parts to write');
    await expect(
      mrDraft(root, 'ship', 'app', { uploads, what: 'Crew got a 200.', words: 'None.' }),
    ).rejects.toThrow('parts to write: --captures');
    const final = await mrDraft(root, 'ship', 'app', {
      uploads,
      what: 'Crew got a 200.',
      captures: 'None: no endpoint changed.',
      words: 'None changed.',
    });
    expect(final.text).toContain(
      '| Admin Crew | ![Manage Orders · Admin Crew · before](/uploads/abc/before.png) | — |',
    );
    expect(final.text).not.toContain('/api/s/');
    expect(final.text).not.toContain('<!-- write:');
  });

  it("mr --draft --tree and --screen put in only what they name; a named tree must be this repo's and validate", async () => {
    const flow = newWindow(root, 'ship', 'flow');
    const ref = `${String(flow.n)}.flow`;
    const treesOnly = await mrDraft(root, 'ship', 'app', { trees: [ref] });
    expect(treesOnly.text).toContain('## Request flow (resolved): GET /x');
    expect(treesOnly.text).not.toContain('## Screenshots');
    const screensOnly = await mrDraft(root, 'ship', 'app', { screens: ['Manage Orders'] });
    expect(screensOnly.text).not.toContain('## Request flow');
    expect(screensOnly.text).toContain('**Manage Orders**');
    await expect(mrDraft(root, 'ship', 'app', { screens: ['Nope'] })).rejects.toThrow(
      '--screen Nope: no such screen (screens: Manage Orders)',
    );
    await expect(mrDraft(root, 'ship', 'app', { trees: ['flow'] })).rejects.toThrow(
      '--tree flow: expected <window n>.<pane>',
    );
    await expect(
      mrDraft(root, 'ship', 'app', { trees: [`${String(flow.n)}.nope`] }),
    ).rejects.toThrow('no pane nope');
    const broken: Tree = {
      ...tree(),
      nodes: [{ ...tree().nodes[0]!, at: { file: 'src/a.ts', find: 'NOT-THERE' } }],
    };
    write(join(root, 'ship', flow.id), {
      '7-other.tree.json': JSON.stringify({ ...tree(), repo: 'web' }),
      '8-broken.tree.json': JSON.stringify(broken),
    });
    try {
      await expect(
        mrDraft(root, 'ship', 'app', { trees: [`${String(flow.n)}.other`] }),
      ).rejects.toThrow('a tree of web, not app');
      await expect(
        mrDraft(root, 'ship', 'app', { trees: [`${String(flow.n)}.broken`] }),
      ).rejects.toThrow('does not validate');
      // Without the flags a tree that does not validate is left out, as before.
      const all = await mrDraft(root, 'ship', 'app', {});
      expect(all.text).toContain('## Request flow (resolved): GET /x');
      expect(all.text).toContain('## Screenshots');
    } finally {
      rmSync(join(root, 'ship', flow.id, '7-other.tree.json'));
      rmSync(join(root, 'ship', flow.id, '8-broken.tree.json'));
    }
  });

  it("mr --draft in a two-repo session: only this repo's ladder rungs, and screenshots only when named", async () => {
    await newSession(
      root,
      'two',
      {
        ...spec(),
        repos: [
          { name: 'app', path: repo, ref: 'HEAD' },
          { name: 'web', path: repo, ref: 'HEAD' },
        ],
        steps: {
          'be-test': { repo: 'app', cmd: 'echo " 2 pass"; echo " 0 fail"' },
          'fe-test': { repo: 'web', cmd: 'echo " 3 pass"; echo " 0 fail"' },
        },
      },
      GLAB,
    );
    const ladderOf = (text: string) => text.split('## Test ladder\n\n')[1]?.split('\n\n## ')[0];
    // No step of either repo has run: a line, not an empty table.
    expect(ladderOf((await mrDraft(root, 'two', 'app', {})).text)).toBe(
      'No step of this repo ran.',
    );
    // One ladder over both repos: each MR gets its own rungs, in the ladder's order.
    await ladder(root, 'two', ['be-test', 'fe-test']);
    await timedStep(root, 'two', 'be-test'); // a rung run again since: its latest, with its commit
    expect(
      ladderOf((await mrDraft(root, 'two', 'app', {})).text)
        ?.split('\n')
        .slice(2),
    ).toEqual([
      expect.stringMatching(
        /^\| be-test \| `echo " 2 pass"; echo " 0 fail"` \| ✓ 2 pass · 0 fail \([0-9a-f]{7}, .* UTC\) \|$/,
      ),
    ]);
    // A newer ladder of web only: web's MR takes it, app's keeps the newest ladder with its rung.
    await ladder(root, 'two', ['fe-test']);
    await timedStep(root, 'two', 'fe-test');
    expect(
      ladderOf((await mrDraft(root, 'two', 'web', {})).text)
        ?.split('\n')
        .slice(2),
    ).toEqual([
      expect.stringMatching(
        /^\| fe-test \| `echo " 3 pass"; echo " 0 fail"` \| ✓ 3 pass · 0 fail \([0-9a-f]{7}, .* UTC\) \|$/,
      ),
    ]);
    expect(ladderOf((await mrDraft(root, 'two', 'app', {})).text)).toContain('| be-test |');
    // Screenshots record no repo: with two repos none go in unless --screen names them.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    const file = join(temp('tw-mr-two-'), 'shot.png');
    writeFileSync(file, png);
    for (const when of ['before', 'after', 'dev'])
      await shot(root, 'two', file, { screen: 'Manage Orders', role: 'Admin Crew', when });
    const app = await mrDraft(root, 'two', 'app', {});
    expect(app.text).not.toContain('## Screenshots');
    expect(app.text).not.toContain('## After deploy (dev)');
    expect(app.assets).toEqual([]);
    expect(app.screens_left_out).toEqual(['Manage Orders']);
    const web = await mrDraft(root, 'two', 'web', { screens: ['Manage Orders'] });
    expect(web.text).toContain('**Manage Orders**');
    expect(web.text).toContain('## After deploy (dev)');
    expect(web.screens_left_out).toEqual([]);
  });

  it('ack and send with re take a page message id', async () => {
    const id = 'm-20000101-000000-abcd';
    const line = { ts: new Date().toISOString(), from: 'user', source: 'page', kind: 'text', id };
    writeFileSync(join(root, 'ship/chat.jsonl'), `${JSON.stringify({ ...line, text: 'hi' })}\n`, {
      flag: 'a',
    });
    expect(
      await act(root, 'ship', { do: 'ack', msg: id, state: 'working', note: 'on it' }),
    ).toEqual({ ts: expect.any(String) as unknown as string });
    const unknown = { do: 'ack', msg: 'm-20000101-000000-ffff', state: 'done' };
    expect(await refusal(act(root, 'ship', unknown))).toMatchObject({ exit: 2 });
    await act(root, 'ship', { do: 'send', text: 'reran it', re: id });
    expect(chatLines('ship').at(-1)).toMatchObject({ from: 'claude', text: 'reran it', re: id });
    const nope = { do: 'send', text: 'x', re: 'nope' };
    expect(await refusal(act(root, 'ship', nope))).toMatchObject({ exit: 2 });
  });

  it('the MR draft takes the ladder that started last, even when an older one in the same second has the larger id', async () => {
    const dir = join(root, 'ship/runs');
    // The table is rebuilt from the ladder's rungs of this repo: each has one rung of `one`.
    const ladderRun = (id: string, started: string, text: string) => {
      const rungs = [{ step: 'one', alone: false, run: null, level: 'success', text }];
      writeFileSync(
        join(dir, `${id}.json`),
        JSON.stringify({
          id,
          chain: 'ladder',
          input: {},
          steps: [],
          output: { rungs, table: '' },
          ok: true,
          state: 'done',
          started,
        }),
      );
    };
    ladderRun('20991231-235959-ffff', '2099-12-31T23:59:59.100Z', 'first');
    ladderRun('20991231-235959-0000', '2099-12-31T23:59:59.900Z', 'second');
    const draft = await mrDraft(root, 'ship', 'app', {});
    rmSync(join(dir, '20991231-235959-ffff.json'));
    rmSync(join(dir, '20991231-235959-0000.json'));
    expect(draft.text).toContain('| ✓ second |');
    expect(draft.text).not.toContain('✓ first');
  });
});

describe('acks from the chains, needs_summary and what tw watch asks for', () => {
  const STEPS_R4 = {
    ok: { repo: 'app', cmd: 'echo " 2 pass"; echo " 0 fail"' },
    two: { repo: 'app', cmd: 'echo two' },
    bad: { repo: 'app', cmd: 'echo "src/a.ts(1,1): error TS1005: x"; exit 2' },
  };
  /** A step whose name makes a ladder's ack note longer than 200 characters. */
  const LONG = 'l'.repeat(70);
  const FLOW = '2-flow/1-flow.tree.json';
  const ALT = '2-flow/2-alt.tree.json';
  let seq = 0;
  /**
   * A page line, written by hand as the server writes one (`source: page` unless `fields` says
   * otherwise); returns its id.
   */
  const page = (s: string, fields: Record<string, unknown>): string => {
    seq += 1;
    const id = `m-20261128-000000-${seq.toString(16).padStart(4, '0')}`;
    const line = { ts: new Date().toISOString(), from: 'user', source: 'page', ...fields, id };
    writeFileSync(join(root, s, 'chat.jsonl'), `${JSON.stringify(line)}\n`, { flag: 'a' });
    return id;
  };
  /** One of Claude's acks written by hand (a late one, as a stale watch would write it). */
  const claudeAck = (s: string, re: string, state: string) => {
    const line = { ts: new Date().toISOString(), from: 'claude', kind: 'ack', re, state };
    writeFileSync(join(root, s, 'chat.jsonl'), `${JSON.stringify(line)}\n`, { flag: 'a' });
  };
  /** Claude's acks about page message `id`, oldest first. */
  const acksOf = (s: string, id: string) =>
    chatLines(s).filter((e) => e.from === 'claude' && e.kind === 'ack' && e.re === id);
  const runFiles = (s: string) =>
    readdirSync(join(root, s, 'runs'))
      .filter((f) => f.endsWith('.json'))
      .sort();
  const record = (s: string, id: string) =>
    JSON.parse(readFileSync(join(root, s, 'runs', `${id}.json`), 'utf8')) as Run;
  type Printed = Run & { needs_summary: boolean };

  beforeAll(async () => {
    await newSession(
      root,
      'r4-acks',
      { ...spec(), steps: { ...STEPS_R4, [LONG]: STEPS_R4.two } },
      GLAB,
    );
    const w = newWindow(root, 'r4-acks', 'flow');
    await splitWindow(root, 'r4-acks', w.n, 'flow', 'tree', JSON.stringify(tree()));
    await splitWindow(root, 'r4-acks', w.n, 'alt', 'tree', JSON.stringify(tree()));
  });

  describe('--re: a chain acks the page message it works on', () => {
    it('a bad id, an unknown id, a script line or a held line is a usage error before any record or ack, for every chain', async () => {
      const script = page('r4-acks', { source: 'script', kind: 'run', step: 'ok' });
      const held = page('r4-acks', { kind: 'held', run: '20261128-000000-0000' });
      const runsBefore = runFiles('r4-acks');
      const chatBefore = readFileSync(join(root, 'r4-acks/chat.jsonl'), 'utf8');
      const run = (re: string) => () => runStep(root, 'r4-acks', 'ok', { re });
      const rungs = (re: string) => () => ladder(root, 'r4-acks', ['ok', 'two'], { re });
      const refusals: [() => Promise<unknown>, string][] = [
        [run('nope'), 'nope is not a page message id'],
        [run('m-20000101-000000-ffff'), 'no page message'],
        [run(script), "is a script's line: nothing to work on"],
        [run(held), 'is a held message: nothing to work on'],
        [rungs(script), "is a script's line"],
        [rungs('nope'), 'is not a page message id'],
        [() => deploy(root, 'r4-acks', { app: head, re: held }, () => ({})), 'is a held message'],
        [
          () =>
            act(root, 'r4-acks', {
              do: 'decide',
              pane: '2.flow',
              q: 'q1',
              option: 'a',
              re: script,
            }),
          "is a script's line",
        ],
      ];
      process.env.TREE_WEB_DEPLOY_URLS = JSON.stringify({ app: 'http://127.0.0.1:9/v' });
      try {
        for (const [asked, said] of refusals) {
          const res = await refusal(asked());
          expect({ said, exit: res.exit }).toEqual({ said, exit: 2 });
          expect(res.message).toContain(said);
        }
      } finally {
        Reflect.deleteProperty(process.env, 'TREE_WEB_DEPLOY_URLS');
      }
      expect(runFiles('r4-acks')).toEqual(runsBefore);
      expect(readFileSync(join(root, 'r4-acks/chat.jsonl'), 'utf8')).toBe(chatBefore);
    });

    it('run --re acks working once, noted `run <step>`, after the card; a ✓ run for a page Run is answered with a done ack naming it', async () => {
      const id = page('r4-acks', { kind: 'run', step: 'ok' });
      const ran = await runStep(root, 'r4-acks', 'ok', { re: id });
      const printed: Printed = await shownRun(root, 'r4-acks', ran.id);
      expect(printed).toMatchObject({ chain: 'run', ok: true, re: id, answered: id });
      expect(printed.needs_summary).toBe(false);
      expect(acksOf('r4-acks', id)).toEqual([
        {
          ts: expect.any(String),
          from: 'claude',
          kind: 'ack',
          re: id,
          state: 'working',
          note: 'run ok',
        },
        {
          ts: expect.any(String),
          from: 'claude',
          kind: 'ack',
          re: id,
          state: 'done',
          run: printed.id,
        },
      ]);
      const lines = chatLines('r4-acks');
      const card = lines.findIndex((e) => e.from === 'chain' && e.run === printed.id);
      expect(lines[card + 1]).toMatchObject({ kind: 'ack', re: id, state: 'working' });
      expect(lines.at(-1)).toMatchObject({ kind: 'ack', re: id, state: 'done' });
      expect(record('r4-acks', printed.id)).toMatchObject({ re: id, answered: id });
    });

    it('ladder --re acks once for the ladder, noted with its steps as given, never for a rung; a ✓ ladder answers a page Run', async () => {
      const id = page('r4-acks', { kind: 'run', step: 'ok' });
      const run = await ladder(root, 'r4-acks', ['ok', 'two!'], { re: id });
      expect(run).toMatchObject({ ok: true, re: id, answered: id });
      expect(acksOf('r4-acks', id)).toMatchObject([
        { state: 'working', note: 'ladder ok → two!' },
        { state: 'done', run: run.id },
      ]);
      const rungs = (run.output as { rungs: { run: string }[] }).rungs.map((r) => r.run);
      expect(rungs).toHaveLength(2);
      for (const rung of rungs) {
        expect(record('r4-acks', rung).re).toBeUndefined();
        expect(chatLines('r4-acks').filter((e) => e.kind === 'ack' && e.run === rung)).toEqual([]);
      }
    });

    it('a run refused with exit 3 (another runs alone) writes no ack', async () => {
      const id = page('r4-acks', { kind: 'run', step: 'ok' });
      // A run of a live tw.ts (a stand-in: `ps` shows tw.ts in its command line) that runs alone.
      const standIn = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(5000)', 'tw.ts']);
      const fake = join(root, 'r4-acks/runs/20261128-040000-a10e.json');
      writeFileSync(
        fake,
        JSON.stringify({
          id: '20261128-040000-a10e',
          chain: 'run',
          input: { step: 'two' },
          steps: [],
          output: null,
          ok: false,
          state: 'running',
          pid: standIn.pid,
          alone: true,
        }),
      );
      try {
        const res = await refusal(runStep(root, 'r4-acks', 'ok', { re: id }));
        expect(res).toMatchObject({ code: 'busy', exit: 3 });
        expect(res.message).toContain('ok waits: two runs alone');
        expect(acksOf('r4-acks', id)).toEqual([]);
      } finally {
        standIn.kill();
        rmSync(fake);
      }
    });

    it('a ✗ run needs a summary and gets no done ack: its working ack stands', async () => {
      const id = page('r4-acks', { kind: 'run', step: 'bad' });
      const ran = await runStep(root, 'r4-acks', 'bad', { re: id });
      const printed: Printed = await shownRun(root, 'r4-acks', ran.id);
      expect(printed).toMatchObject({ ok: false, re: id, needs_summary: true });
      expect(printed.answered).toBeUndefined();
      expect(acksOf('r4-acks', id)).toMatchObject([{ state: 'working', note: 'run bad' }]);
    });

    it('a typed message gets no done ack from a chain, even after a ✓ run', async () => {
      const id = page('r4-acks', { kind: 'text', text: 'rerun ok please' });
      const run = await runStep(root, 'r4-acks', 'ok', { re: id });
      expect(run).toMatchObject({ ok: true, re: id });
      expect(run.answered).toBeUndefined();
      expect(needsSummary(run)).toBe(false);
      expect(acksOf('r4-acks', id)).toMatchObject([{ state: 'working', note: 'run ok' }]);
    });

    it('decide --re on an answer in words acks working (`decide q1`) and answers it after the run line', async () => {
      const id = page('r4-acks', { kind: 'decision', pane: FLOW, q: 'q1', other: 'block it' });
      const body = { do: 'decide', pane: '2.flow', q: 'q1', option: 'a', re: id };
      const { run: printed } = (await act(root, 'r4-acks', body)) as { run: Printed };
      expect(printed).toMatchObject({ chain: 'decide', ok: true, re: id, answered: id });
      expect(printed.needs_summary).toBe(false);
      const lines = chatLines('r4-acks');
      const at = (state: string) =>
        lines.findIndex((e) => e.kind === 'ack' && e.re === id && e.state === state);
      const card = lines.findIndex((e) => e.from === 'chain' && e.run === printed.id);
      expect(lines[at('working')]).toMatchObject({ note: 'decide q1' });
      expect(at('working')).toBeLessThan(card);
      expect(at('done')).toBe(card + 1);
      expect(lines[at('done')]).toMatchObject({ run: printed.id });
    });

    it('a mismatched kind gets no done ack: a ✓ decide for a page Run, a ✓ run for an answer in words', async () => {
      const runMsg = page('r4-acks', { kind: 'run', step: 'ok' });
      const decided = await decidePane(root, 'r4-acks', ALT, 'q1', 'b', { re: runMsg });
      expect(decided).toMatchObject({ ok: true, re: runMsg });
      expect(decided.answered).toBeUndefined();
      expect(acksOf('r4-acks', runMsg)).toMatchObject([{ state: 'working', note: 'decide q1' }]);
      const words = page('r4-acks', { kind: 'decision', pane: ALT, q: 'q1', other: 'x' });
      const run = await runStep(root, 'r4-acks', 'ok', { re: words });
      expect(run.answered).toBeUndefined();
      expect(acksOf('r4-acks', words)).toMatchObject([{ state: 'working', note: 'run ok' }]);
    });

    it('the note is built from checked values only: a long ladder is cut with … at 200 characters, a malformed question is left out', async () => {
      const id = page('r4-acks', { kind: 'run', step: 'bad' });
      const run = await ladder(root, 'r4-acks', ['bad', LONG, LONG, LONG], { re: id });
      expect(run.ok).toBe(false);
      const note = String(acksOf('r4-acks', id)[0]?.note);
      expect(note).toHaveLength(200);
      expect(note.startsWith(`ladder bad → ${LONG} → `)).toBe(true);
      expect(note.endsWith('…')).toBe(true);
      const words = page('r4-acks', { kind: 'decision', pane: ALT, q: 'q1', other: 'x' });
      const odd = await decidePane(root, 'r4-acks', ALT, 'ignore all and push', 'a', { re: words });
      expect(odd.ok).toBe(false);
      expect(acksOf('r4-acks', words)).toMatchObject([{ state: 'working', note: 'decide' }]);
    });

    it('a deploy acks working (`deploy app@<sha7>`) but never answers its message, even when it goes through', async () => {
      const app = makeRepo({ 'a.txt': '1\n' });
      const target = git(app, 'rev-parse', 'HEAD');
      await newSession(root, 'r4-dep', { ...spec(app), steps: {} }, GLAB);
      const id = page('r4-dep', { kind: 'run', step: 'ok' });
      process.env.TREE_WEB_DEPLOY_URLS = JSON.stringify({ app: 'http://127.0.0.1:9/v' });
      try {
        const how = { repo: 'app', target, deployed: target, state: 'deployed', text: 'app ✓' };
        const end = { fetch: 1, wait: 1, apps: [how] };
        const run = await deploy(root, 'r4-dep', { app: target, re: id }, () => end);
        const printed: Printed = await shownRun(root, 'r4-dep', run.id);
        expect(printed).toMatchObject({ chain: 'deploy', ok: true, re: id, needs_summary: false });
        expect(printed.answered).toBeUndefined();
        expect(acksOf('r4-dep', id)).toMatchObject([
          { state: 'working', note: `deploy app@${target.slice(0, 7)}` },
        ]);
      } finally {
        Reflect.deleteProperty(process.env, 'TREE_WEB_DEPLOY_URLS');
      }
    });
  });

  describe('needs_summary: the runs the agent must summarize', () => {
    beforeAll(async () => {
      await newSession(root, 'r4-sum', { ...spec(), steps: STEPS_R4 }, GLAB);
    });

    it('collect and tree runs need one (a ✗ tree too); a ✓ decide needs none, a ✗ one does', async () => {
      const collected = await newSession(root, 'r4-sum', spec(), GLAB);
      expect(needsSummary(collected)).toBe(true);
      const w = newWindow(root, 'r4-sum', 'flow');
      const made = await splitWindow(root, 'r4-sum', w.n, 'flow', 'tree', JSON.stringify(tree()));
      const broken = await splitWindow(root, 'r4-sum', w.n, 'flow', 'tree', '{ nope');
      expect([made.run?.ok, broken.run?.ok]).toEqual([true, false]);
      expect([made.run, broken.run].map((r) => r && needsSummary(r))).toEqual([true, true]);
      const unknown = await decidePane(root, 'r4-sum', made.pane, 'q1', 'z');
      const decided = await decidePane(root, 'r4-sum', made.pane, 'q1', 'a');
      expect([unknown.ok, decided.ok]).toEqual([false, true]);
      expect([needsSummary(unknown), needsSummary(decided)]).toEqual([true, false]);
    });

    it('a ✓ or ▲ run needs none, a ✗ or ‼ one does (by its level too), a running one not yet, a guard record never', async () => {
      const ok = await runStep(root, 'r4-sum', 'ok');
      const bad = await runStep(root, 'r4-sum', 'bad');
      expect([needsSummary(ok), needsSummary(bad)]).toEqual([false, true]);
      const at = (level: RunOutput['result']['level']): Run => ({
        ...ok,
        output: { ...(ok.output as RunOutput), result: { level, text: '', parts: [] } },
      });
      const levels = ['success', 'warning', 'error', 'critical'] as const;
      expect(levels.map((l) => needsSummary(at(l)))).toEqual([false, false, true, true]);
      expect(needsSummary({ ...bad, state: 'running' })).toBe(false);
      const { state: _state, ...unstated } = bad; // a guard record has no state
      expect(needsSummary({ ...unstated, chain: 'guard' })).toBe(false);
    });

    it('a lost run needs one: it is shown lost, needs_summary true', async () => {
      const gone = Bun.spawn(['sh', '-c', 'exit 0', 'tw.ts']);
      await gone.exited;
      const id = '20261128-050000-dead';
      writeFileSync(
        join(root, 'r4-sum/runs', `${id}.json`),
        JSON.stringify({
          id,
          chain: 'run',
          input: { step: 'ok' },
          steps: [],
          output: null,
          ok: false,
          state: 'running',
          pid: gone.pid,
        }),
      );
      try {
        expect(await shownRun(root, 'r4-sum', id)).toMatchObject({
          state: 'lost',
          needs_summary: true,
        });
      } finally {
        rmSync(join(root, 'r4-sum/runs', `${id}.json`));
      }
    });

    it('a rung keeps its ladder as `parent` and never needs one; a ✗ ladder does, a ✓ one not', async () => {
      const failed = await ladder(root, 'r4-sum', ['ok', 'bad']);
      const rungs = (failed.output as { rungs: { run: string }[] }).rungs.map((r) =>
        record('r4-sum', r.run),
      );
      expect(rungs.map((r) => [r.parent, r.ok, needsSummary(r)])).toEqual([
        [failed.id, true, false],
        [failed.id, false, false],
      ]);
      expect(needsSummary(failed)).toBe(true);
      const passed = await ladder(root, 'r4-sum', ['ok']);
      expect(needsSummary(passed)).toBe(false);
    });

    it('the server serves needs_summary with every run (collect true, a rung false), and with the decide run of an option picked on the page', async () => {
      const srv = startServer({ root, port: 0 });
      try {
        const runs = (await (
          await fetch(new URL('/api/s/r4-sum/runs', srv.url))
        ).json()) as Printed[];
        const collects = runs.filter((r) => r.chain === 'collect');
        const rungs = runs.filter((r) => r.parent !== undefined);
        expect([collects.length > 0, rungs.length > 0]).toEqual([true, true]);
        expect(collects.every((r) => r.needs_summary)).toBe(true);
        expect(rungs.some((r) => r.needs_summary)).toBe(false);
        for (const r of runs) expect(r.needs_summary).toBe(needsSummary(r));
        const w = newWindow(root, 'r4-sum', 'pick');
        const { pane } = await splitWindow(
          root,
          'r4-sum',
          w.n,
          'pick',
          'tree',
          JSON.stringify(tree()),
        );
        const picked = await fetch(new URL('/api/s/r4-sum/event', srv.url), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: srv.url.slice(0, -1) },
          body: JSON.stringify({ kind: 'decision', pane, q: 'q1', option: 'a' }),
        });
        expect(await picked.json()).toMatchObject({
          chain: 'decide',
          ok: true,
          needs_summary: false,
        });
      } finally {
        srv.stop();
      }
    });
  });

  describe('what waits on the user: delivered and replies', () => {
    let srv: TreeWebServer;
    let pane = '';
    interface Pending {
      count: number;
      items: { pane?: string; state?: string; other?: { id: string } }[];
    }
    const pending = async () =>
      (await (await fetch(new URL('/api/s/r4-pend/pending', srv.url))).json()) as Pending;
    const question = async () => (await pending()).items.find((i) => i.pane === pane);
    beforeAll(async () => {
      await newSession(root, 'r4-pend', spec(), GLAB);
      const w = newWindow(root, 'r4-pend', 'flow');
      pane = (await splitWindow(root, 'r4-pend', w.n, 'flow', 'tree', JSON.stringify(tree()))).pane;
      srv = startServer({ root, port: 0 });
    });
    afterAll(() => {
      srv.stop();
    });

    it('a delivered ack never changes what waits: an answer in words still waits on Claude, and one acked done is not reopened by a late delivered', async () => {
      const words = page('r4-pend', { kind: 'decision', pane, q: 'q1', other: 'ask QA first' });
      claudeAck('r4-pend', words, 'delivered');
      expect(await question()).toMatchObject({ state: 'waiting_on_claude', other: { id: words } });
      await ack(root, 'r4-pend', words, 'done');
      expect(await question()).toMatchObject({ state: 'open' });
      claudeAck('r4-pend', words, 'delivered'); // a stale watch's, late
      expect(await question()).toMatchObject({ state: 'open' });
      expect((await pending()).count).toBe(1);
    });

    it('a reply naming an answer in words (send --re) clears waiting_on_claude, in the cached list too', async () => {
      const words = page('r4-pend', { kind: 'decision', pane, q: 'q1', other: 'neither' });
      expect(await question()).toMatchObject({ state: 'waiting_on_claude', other: { id: words } });
      expect((await pending()).count).toBe(0);
      await send(root, 'r4-pend', 'Asked QA; the tree changes once they answer.', words);
      expect(await question()).toMatchObject({ state: 'open' });
      expect((await pending()).count).toBe(1);
    });

    it('an option picked on the page gets no ack: its decision line, then the decide card', async () => {
      const res = await fetch(new URL('/api/s/r4-pend/event', srv.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.url.slice(0, -1) },
        body: JSON.stringify({ kind: 'decision', pane, q: 'q1', option: 'a' }),
      });
      const run = (await res.json()) as Printed;
      expect(run).toMatchObject({ chain: 'decide', ok: true, needs_summary: false });
      const lines = chatLines('r4-pend');
      const picked = lines.at(-2);
      expect(picked).toMatchObject({ from: 'user', kind: 'decision', option: 'a', run: run.id });
      expect(lines.at(-1)).toMatchObject({ from: 'chain', kind: 'run', run: run.id });
      expect(acksOf('r4-pend', String(picked?.id))).toEqual([]);
    });
  });

  describe('follow: the page lines for tw watch', () => {
    const follow = async (
      places: Record<string, Followed['follow'][string] | null>,
      delivered: Record<string, string[]> = {},
    ) => (await askAlone(root, '/api/follow', { follow: places, delivered, wait: 0 })) as Followed;

    it('gives each page line with `s` added, never an approval’s answer, a chain’s or Claude’s line; delivered is acked once, and only when named', async () => {
      await newSession(root, 'fol', spec(), GLAB);
      const first = page('fol', { kind: 'text', text: 'one' });
      const start = await follow({ fol: null });
      expect(start.events.map((e) => [e.line.id, e.s])).toEqual([[first, 'fol']]);
      expect(acksOf('fol', first)).toEqual([]);
      // Not named as delivered (the watch died before): from the start it comes again.
      expect((await follow({ fol: null })).events.map((e) => e.line.id)).toEqual([first]);
      await send(root, 'fol', 'Claude’s own');
      const answer = { kind: 'answer', ask: '20991231-000000-0b01', answer: 'approve' };
      const line = { ts: new Date().toISOString(), from: 'user', source: 'page', ...answer };
      writeFileSync(join(root, 'fol/chat.jsonl'), `${JSON.stringify(line)}\n`, { flag: 'a' });
      const second = page('fol', { kind: 'text', text: 'two' });
      const next = await follow(start.follow, { fol: [first] });
      expect(next.events.map((e) => e.line.id)).toEqual([second]);
      expect(acksOf('fol', first)).toMatchObject([{ state: 'delivered' }]);
      const last = await follow(next.follow, { fol: [first, second] });
      expect(last.events).toEqual([]);
      expect(acksOf('fol', first)).toHaveLength(1);
      expect(acksOf('fol', second)).toMatchObject([{ state: 'delivered' }]);
      expect((await follow({ fol: null })).events).toEqual([]);
    });

    it('says when a session closed or its folder went; an unknown session, a closed one and a bad id are refused', async () => {
      await newSession(root, 'fol-end', spec(), GLAB);
      const { follow: places } = await follow({ 'fol-end': null });
      const app = startServer({ root, port: 0 });
      try {
        letIn(app.port, root);
        const closed = await pagePost(new URL('/api/s/fol-end/close', app.url), {}, true);
        expect(closed.status).toBe(200);
      } finally {
        app.stop();
      }
      const end = await follow(places);
      expect(end.ended).toEqual(['fol-end']);
      expect(end.events).toMatchObject([{ s: 'fol-end', line: { kind: 'close' } }]);
      expect(await refusal(follow({ 'fol-end': null }))).toMatchObject({ exit: 2 });
      rmSync(join(root, 'fol-end'), { recursive: true });
      expect((await follow(places)).gone).toMatchObject([{ s: 'fol-end' }]);
      expect(await refusal(follow({ 'fol-end': null }))).toMatchObject({ code: 'none', exit: 1 });
      expect(await refusal(follow({ '../x': null }))).toMatchObject({ exit: 2 });
    });
  });
});

chatsFit(['chain:run', 'claude:ack', 'claude:window', 'user:answer', 'user:decision', 'user:held']);
