import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { configFile, jiraOf, readConfig, setConfig } from '../app/config';
import { jiraPattern, jiraUrl, type Profile } from '../shared/wire';
import { startServer } from '../app/tw';
import { askApp, refusal } from './door.suite';
import { tempDirs, write } from './testkit';

/** config.ts: the profile's settings file, and what the agent part shows and changes of it. */

const { temp, clean } = tempDirs();
afterAll(clean);

const DEV = 'https://dev.shop.example.com/version';
const BASE = 'https://jira.example.com/browse/';

describe('the settings file, <root>/config.json', () => {
  it('without a file nothing is set', () => {
    const root = temp('tw-config-');
    expect(readConfig(root)).toEqual({});
    expect(jiraOf({})).toBeNull();
  });

  it('reads what it holds; Jira links need the base and the keys', () => {
    const root = temp('tw-config-');
    const config = { deploy: { backend: DEV }, jira: { base: BASE, keys: ['SHOP', 'WEB2'] } };
    write(root, { 'config.json': JSON.stringify(config) });
    expect(readConfig(root)).toEqual(config);
    expect(jiraOf(config)).toEqual(config.jira);
    expect(jiraOf({ jira: { base: BASE } })).toBeNull();
    expect(jiraOf({ jira: { keys: ['SHOP'] } })).toBeNull();
  });

  it('a file that is not valid throws, naming the file and what is wrong', () => {
    const root = temp('tw-config-');
    const file = configFile(root);
    const said = (text: string): string => {
      write(root, { 'config.json': text });
      try {
        readConfig(root);
      } catch (err) {
        return String(err);
      }
      return 'no error';
    };
    expect(said('{"deploy": ')).toStartWith(`Error: ${file} is not JSON (`);
    expect(said('[]')).toBe(`Error: ${file}: the settings must be a JSON object`);
    // A typo in a key is an error too, not a setting without effect.
    expect(said('{"deploys": {}}')).toBe(`Error: ${file}: there is no setting deploys`);
    expect(said('{"jira": {"bases": "x"}}')).toBe(`Error: ${file}: there is no setting jira.bases`);
    expect(said('{"deploy": {"Back End": "https://x.example.com"}}')).toBe(
      `Error: ${file}: deploy.Back End does not end in a repo name (small letters, digits and dashes, as new-session --repo takes it)`,
    );
    expect(said('{"deploy": {"backend": "dev.example.com"}}')).toBe(
      `Error: ${file}: deploy.backend must be an http(s) URL, such as https://dev.example.com/version`,
    );
    expect(said('{"deploy": {"backend": "file:///etc/hosts"}}')).toContain(
      'deploy.backend must be an http(s) URL',
    );
    expect(said('{"jira": {"base": "https://me:pw@jira.example.com/"}}')).toBe(
      `Error: ${file}: jira.base must be a URL without a user or a password in it`,
    );
    expect(said('{"jira": {"keys": ["shop"]}}')).toBe(
      `Error: ${file}: jira.keys[0] must be a Jira project key in capitals, such as SHOP`,
    );
    expect(said('{"jira": {"keys": []}}')).toBe(
      `Error: ${file}: jira.keys must name at least one project, such as SHOP`,
    );
  });

  it('a key is set and removed on its own, a group whole; an empty group goes, and no temp file stays', () => {
    const root = join(temp('tw-config-'), 'not', 'made', 'yet');
    expect(setConfig(root, 'deploy.backend', DEV)).toEqual({ deploy: { backend: DEV } });
    expect(setConfig(root, 'jira.keys', 'SHOP, WEB2')).toEqual({
      deploy: { backend: DEV },
      jira: { keys: ['SHOP', 'WEB2'] },
    });
    expect(setConfig(root, 'jira.base', BASE)?.jira).toEqual({
      base: BASE,
      keys: ['SHOP', 'WEB2'],
    });
    expect(setConfig(root, 'deploy.backend', null)).toEqual({
      jira: { base: BASE, keys: ['SHOP', 'WEB2'] },
    });
    expect(readConfig(root)).toEqual({ jira: { base: BASE, keys: ['SHOP', 'WEB2'] } });
    expect(setConfig(root, 'jira', null)).toEqual({});
    expect(readdirSync(root)).toEqual(['config.json']);
  });

  it('a key there is none of is undefined, a bad value throws; both leave the file as it was', () => {
    const root = temp('tw-config-');
    setConfig(root, 'deploy.backend', DEV);
    const before = readFileSync(configFile(root), 'utf8');
    for (const key of ['deploy', 'jira', 'jira.', 'jira.token', 'other.x', ''])
      expect(setConfig(root, key, 'x')).toBeUndefined();
    expect(setConfig(root, 'deploy.', null)).toBeUndefined();
    expect(() => setConfig(root, 'jira.base', 'nope')).toThrow('jira.base must be an http(s) URL');
    expect(() => setConfig(root, 'deploy.Back End', DEV)).toThrow('does not end in a repo name');
    expect(readFileSync(configFile(root), 'utf8')).toBe(before);
  });
});

describe('Jira links', () => {
  it('match the keys of the set projects only, under the base with or without its last slash', () => {
    const jira = { base: 'https://jira.example.com/browse', keys: ['SHOP', 'WEB2'] };
    const text = 'SHOP-12 and WEB2-3, not UTF-8, XSHOP-1 or SHOP-';
    expect(text.match(new RegExp(jiraPattern(jira), 'g'))).toEqual(['SHOP-12', 'WEB2-3']);
    expect(jiraUrl(jira, 'SHOP-12')).toBe(`${BASE}SHOP-12`);
    expect(jiraUrl({ ...jira, base: BASE }, 'SHOP-12')).toBe(`${BASE}SHOP-12`);
  });
});

describe('the settings as the agent part asks for them', () => {
  /** The app of `profile` under `home`, for one request: the settings, or one of them changed. */
  const config = async (home: string, change?: object, profile: Profile = 'work') => {
    const root = join(home, '.cache', 'tree-web', profile);
    const srv = startServer({ root, profile, port: 0, lanPort: 0, setupPort: 0 });
    try {
      const at = { root, port: srv.port };
      return await (change
        ? askApp(at, '/api/act', { do: 'config', ...change })
        : askApp(at, '/api/read/config'));
    } finally {
      srv.stop();
    }
  };

  it("shows, sets and unsets the profile's own settings", async () => {
    const home = temp('tw-config-home-');
    const file = (profile: string) => join(home, '.cache', 'tree-web', profile, 'config.json');
    expect(await config(home)).toEqual({
      shown: { profile: 'work', file: file('work'), config: {} },
    });
    expect(existsSync(file('work'))).toBe(false);
    expect(await config(home, { key: 'deploy.backend', value: DEV })).toEqual({
      shown: { profile: 'work', file: file('work'), config: { deploy: { backend: DEV } } },
    });
    // Half of the Jira setting has no effect yet: it says so.
    const half = {
      shown: { profile: 'personal', file: file('personal'), config: { jira: { keys: ['SHOP'] } } },
      hint: 'Jira links are off until jira.base is set too',
    };
    expect(await config(home, { key: 'jira.keys', value: 'SHOP' }, 'personal')).toEqual(half);
    expect(await config(home, undefined, 'personal')).toEqual(half);
    const whole = await config(home, { key: 'jira.base', value: BASE }, 'personal');
    expect(whole).not.toHaveProperty('hint');
    expect(await config(home, { key: 'jira.keys', value: null }, 'personal')).toMatchObject({
      hint: 'Jira links are off until jira.keys is set too',
    });
    expect(await config(home, { key: 'deploy', value: null })).toMatchObject({
      shown: { config: {} },
    });
  });

  it('a wrong call is a usage error (exit 2), for no such key one that lists them; a bad value or file is exit 1', async () => {
    const home = temp('tw-config-home-');
    for (const change of [
      {},
      { key: 'jira.base' },
      { value: 'x' },
      { key: 'jira.base', value: BASE, more: 'x' },
    ])
      expect(await refusal(config(home, change))).toMatchObject({ code: 'usage', exit: 2 });
    for (const change of [
      { key: 'jira.token', value: 'x' },
      { key: 'nope', value: null },
    ]) {
      const said = await refusal(config(home, change));
      expect(said.exit).toBe(2);
      expect(said.message).toContain('deploy.<repo> <url>');
    }
    expect(await refusal(config(home, { key: 'jira.base', value: 'nope' }))).toMatchObject({
      exit: 1,
      message: 'jira.base must be an http(s) URL, such as https://dev.example.com/version',
    });
    const root = join(home, '.cache', 'tree-web', 'work');
    write(root, { 'config.json': '{"deploys": {}}' });
    for (const change of [undefined, { key: 'jira.base', value: BASE }])
      expect(await refusal(config(home, change))).toMatchObject({
        exit: 1,
        message: `${join(root, 'config.json')}: there is no setting deploys`,
      });
  });
});
