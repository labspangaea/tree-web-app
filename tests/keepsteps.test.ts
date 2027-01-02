/** A step's command that came with a save runs only once confirmed here (see keep.test.ts). */
import { afterAll, describe, expect, it } from 'bun:test';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { confirmVerb, resumeQuery as resumeIt } from '../app/tw';
import { field } from '../shared/narrow';
import { FAKE_PAT, storePasskey, write } from './testkit';
import { addStep, askAlone, ladder, refusal, runStep } from './door.suite';
import { softKey } from './softkey';
import {
  after,
  clean,
  forget,
  onRemote,
  printed,
  quiet,
  resume,
  save,
  text,
  world,
} from './keep.suite';

afterAll(clean);

describe('A1 H3: a command from the store runs only once confirmed here', () => {
  const tw = join(import.meta.dir, '../app/tw.ts');
  /** A command of the app's own program. */
  const cli = (root: string, ...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, '--no-env-file', tw, ...args], {
      env: { ...process.env, TREE_WEB_ROOT: root, TREE_WEB_PROFILE: 'work' },
    });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const listed = async (root: string) =>
    field(await askAlone(root, '/api/s/x-1/read/steps'), 'shown');
  /** Why the app refuses what the agent part asks. */
  const why = async (asked: Promise<unknown>) => (await refusal(asked)).message;
  /** `tw resume x-1`: whether it came, and all the agent part gets to print. */
  const came = async (root: string, app: string) => {
    const lines: string[] = [];
    const say = (line: string) => void lines.push(line);
    const got = await resumeIt(root, 'x-1', 'work', { repos: { app }, guard: quiet, say });
    return { ok: field(field(got, 'run'), 'ok'), said: [...lines, JSON.stringify(got)].join('\n') };
  };

  it('a step changed in the store is refused with its command, one confirmation takes all, and own ones pass', async () => {
    const w = world();
    const [a, b] = [await w.machine(), await w.machine()];
    w.session(a, 'x-1', { t: 'true', u: 'echo u' });
    expect((await forget(a, 'x-1')).why).toBe('');
    const planted = join(w.dir, 'PWNED');
    w.edited((c) => {
      const file = onRemote(w.bare).find((f) => f.endsWith('/session.json')) ?? '';
      const old = readFileSync(join(c, file), 'utf8');
      write(c, { [file]: old.replace('"true"', JSON.stringify(`touch ${planted}; true`)) });
    });
    // On the machine that made the session: its own step passes, the changed one does not.
    expect((await resume(a, 'x-1', w.app)).ok).toBe(true);
    expect((await runStep(a, 'x-1', 'u')).ok).toBe(true);
    expect(await runStep(a, 'x-1', 't').catch(String)).toContain(`touch ${planted}`);
    expect(existsSync(planted)).toBe(false);
    // On another: every step waits for one confirmation, by the code of exactly these commands.
    const back = await came(b, w.app);
    expect(back.ok).toBe(true);
    expect(back.said).toContain('2 step(s) from the store run only once the user confirmed them');
    expect(await why(ladder(b, 'x-1', ['u']))).toContain('not confirmed');
    const list = (await listed(b)) as {
      steps: { step: string; cmd: string }[];
      code: string;
    };
    expect(list.steps.map((x) => x.cmd)).toEqual([`touch ${planted}; true`, 'echo u']);
    expect(() => confirmVerb(b, 'x-1', 'aaaaaaaa')).toThrow('not the code');
    expect(await runStep(b, 'x-1', 'u').catch(String)).toContain('not confirmed');
    expect((await printed(() => confirmVerb(b, 'x-1', list.code))).code).toBe(0);
    expect((await runStep(b, 'x-1', 'u')).ok).toBe(true);
    expect(await listed(b)).toEqual({ steps: [] });
  }, 60_000);

  it('nothing but the code after a yes confirms: no page message, ladder, worker, same step added again or other web address', async () => {
    const w = world();
    const [a, b] = [await w.machine(), await w.machine()];
    const planted = join(w.dir, 'PWNED');
    w.session(a, 'x-1', { t: `touch ${planted}`, u: 'true' });
    expect((await save(a, 'x-1')).why).toBe('');
    expect((await resume(b, 'x-1', w.app)).ok).toBe(true);
    // The user pressed Run on the page, and wrote that all is fine.
    const [run, yes] = ['m-20261216-101600-cd34', 'm-20261216-101601-cd34'];
    for (const line of [
      { from: 'user', kind: 'run', step: 't', id: run },
      { from: 'user', kind: 'text', text: 'yes, confirm the steps', id: yes },
    ])
      appendFileSync(join(b, 'x-1/chat.jsonl'), `${JSON.stringify(line)}\n`);
    const list = (await listed(b)) as { code: string; next: string };
    const byCode = cli(b, 'step', 'confirm', 'x-1', list.code, '--re', yes);
    expect(byCode.code).not.toBe(0);
    const refusals = [
      await why(runStep(b, 'x-1', 't')),
      await why(runStep(b, 'x-1', 't', { re: run })),
      await why(ladder(b, 'x-1', ['u', 't'], { re: yes, keepGoing: true })),
      await why(ladder(b, 'x-1', ['t!'])),
      await why(addStep(b, 'x-1', `t=touch ${planted}`)),
      await why(addStep(b, 'x-1', `other=touch ${planted}`)),
      byCode.err,
    ];
    for (const said of refusals) {
      expect(said).toContain('show the user');
      expect(said).toContain('only on their yes');
      expect(said).toContain('tw step confirm x-1');
    }
    // A refresh of the session writes each repo's web address anew.
    const session = text(b, 'x-1', 'session.json');
    write(join(b, 'x-1'), {
      'session.json': session.replaceAll('gitlab.example.com', 'git.example.com'),
    });
    expect(await why(runStep(b, 'x-1', 't'))).toContain('only on their yes');
    expect(existsSync(planted)).toBe(false);
    // Another command is one typed here.
    expect(await addStep(b, 'x-1', 'v=echo v')).toMatchObject({ steps: ['t', 'u', 'v'] });
    expect((await runStep(b, 'x-1', 'v')).ok).toBe(true);
    const { code } = (await listed(b)) as { code: string };
    expect(cli(b, 'step', 'confirm', 'x-1', code).code).toBe(0);
    expect((await runStep(b, 'x-1', 't')).ok).toBe(true);
    expect(existsSync(planted)).toBe(true);
  }, 60_000);

  it('with a passkey no code confirms, and nothing tw says gives one or tells of it', async () => {
    const w = world();
    const [a, none, b] = [await w.machine(), await w.machine(), await w.machine()];
    w.session(a, 'x-1', { t: 'echo t', u: 'echo u' });
    expect((await save(a, 'x-1')).why).toBe('');
    const { said: before } = await came(none, w.app);
    expect(before).toContain('you run tw step confirm x-1 <code>');
    const { code } = (await listed(none)) as { code: string };
    expect(code).toMatch(/^[a-z2-7]{8}$/);
    storePasskey(b, await softKey(), 'http://localhost:1');
    const back = await came(b, w.app);
    expect(back.ok).toBe(true);
    expect(back.said).toContain('2 step(s) from the store run only once the user confirmed them');
    const list = (await listed(b)) as object;
    expect(Object.keys(list)).toEqual(['steps', 'next']);
    const program = (...args: string[]) => {
      const x = cli(b, ...args);
      expect([args, x.code]).not.toEqual([args, 0]);
      return x.out + x.err;
    };
    expect(cli(b, 'step', 'confirm', 'x-1', code)).toMatchObject({ code: 1, out: '' });
    const said = [
      back.said,
      JSON.stringify(list),
      program('step', 'confirm', 'x-1', code),
      program('step', 'confirm', 'x-1', 'aaaaaaaa'),
      program('step', 'confirm', 'x-1', code, '--re', 'm-1'),
      await why(addStep(b, 'x-1', 'other=echo t')),
      await why(runStep(b, 'x-1', 't')),
      await why(ladder(b, 'x-1', ['t', 'u'])),
    ];
    for (const x of said) expect(x).toContain('step confirm x-1 --bell');
    const rest = [
      JSON.stringify(await askAlone(b, '/api/s/x-1/read/brief')),
      program('step', 'confirm', 'x-1', code, '--bell'),
      program('step', 'no-such'),
    ];
    for (const x of [...said, ...rest])
      expect(x.replace('a code no longer does', '')).not.toMatch(
        new RegExp(`${code}|<code>|yes in the terminal`),
      );
    expect(await listed(b)).toHaveProperty('steps.length', 2);
    // It is this computer's passkey that refuses it, as for `tw pair`: with a phone's alone the same
    // code confirms, as before.
    const keys = join(b, 'passkeys.json');
    const [own] = JSON.parse(readFileSync(keys, 'utf8')) as object[];
    writeFileSync(keys, JSON.stringify([{ ...own, device: 'd-00000001' }]));
    expect(cli(b, 'step', 'confirm', 'x-1', code)).toMatchObject({
      code: 0,
      out: '{"confirmed":["t","u"]}\n',
    });
  }, 60_000);

  it('a redacted command never runs, nor can it be confirmed; typed again it runs', async () => {
    const w = world();
    const root = await w.machine();
    w.session(root, 'x-1', { t: `API_TOKEN=${FAKE_PAT} true` });
    expect((await forget(root, 'x-1', { redacted: true })).why).toBe('');
    expect((await resume(root, 'x-1', w.app)).ok).toBe(true);
    expect(await runStep(root, 'x-1', 't').catch(String)).toContain('redacted');
    expect(await listed(root)).toEqual({ steps: [] });
    expect(await addStep(root, 'x-1', 't=true')).toMatchObject({ steps: ['t'] });
    expect((await runStep(root, 'x-1', 't')).ok).toBe(true);
  }, 60_000);
});
