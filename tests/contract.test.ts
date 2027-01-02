/** The contract between the app and the agent part (contract.ts): its versions, its errors, its limits. */
import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CODE, CONTRACT, codeOf, contractMisfit, exitOf, pickContract } from '../shared/contract';

const ROOT = join(import.meta.dir, '..');

/** What the browser gets: the app makes one file of each, and imports none. */
const PAGES = ['app/client', 'app/page', 'app/phone'];
/** What the app takes only types from. */
const TYPES = ['shared/question'];
/** The modules of a folder. */
const modulesIn = (...parts: string[]) =>
  parts.flatMap((part) =>
    readdirSync(join(ROOT, part))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `${part}/${name.slice(0, -'.ts'.length)}`),
  );

describe('what the app is made of', () => {
  const pathOf = (name: string) => join(ROOT, name + (name.includes('/vendor/') ? '.js' : '.ts'));
  /** The modules `name` imports; one of node, or a type, is none. */
  const imports = (name: string) =>
    new Bun.Transpiler({ loader: 'ts' })
      .scanImports(readFileSync(pathOf(name), 'utf8').replace(/^#!.*/, ''))
      .filter((i) => !i.path.startsWith('node:') && !i.path.startsWith('bun:'))
      .map((i) => join(dirname(name), i.path));
  /** All that is loaded with `entry`, itself too. */
  const loaded = (entry: string, all = new Set<string>()): Set<string> => {
    if (!all.has(entry)) {
      all.add(entry);
      if (!entry.includes('/vendor/')) for (const name of imports(entry)) loaded(name, all);
    }
    return all;
  };

  it('it loads all of its own folder and of shared/, and nothing else', () => {
    const shared = [...modulesIn('shared'), 'shared/vendor/joi'];
    expect([...loaded('app/tw'), ...PAGES, ...TYPES].sort()).toEqual(
      [...modulesIn('app'), ...shared].sort(),
    );
  });

  it('the contract stands on the constants and checks alone', () => {
    expect(imports('shared/contract').sort()).toEqual(['shared/narrow', 'shared/wire']);
    for (const name of ['narrow', 'wire', 'links', 'git', 'images'])
      expect(imports(`shared/${name}`)).toEqual([]);
  });
});

describe('the versions', () => {
  it('picks the highest major both have, with at least the minor that is needed', () => {
    for (const [serves, needs, picked] of [
      [['1.0'], ['1.0'], '1.0'],
      [['1.4'], ['1.2'], '1.2'],
      [['1.4', '2.0'], ['1.2', '2.0'], '2.0'],
      [['2.0', '1.4'], ['2.1', '1.2'], '1.2'],
      [['1.10'], ['1.9'], '1.9'],
      [['10.0', '9.0'], ['9.0', '10.0'], '10.0'],
      [['1.1'], ['1.2'], null],
      [['2.0'], ['1.0'], null],
      [['1.0'], ['2.0'], null],
      [['1.0'], [''], null],
      [['1.0'], ['1'], null],
      [['1.0'], ['1.0.0'], null],
      [[], ['1.0'], null],
    ] as const)
      expect([serves, needs, pickContract(serves, needs)]).toEqual([serves, needs, picked]);
  });

  it('a plugin that knows `red` and one from before it can both ask this app', () => {
    expect(pickContract([CONTRACT], ['1.1'])).toBe('1.1');
    expect(pickContract([CONTRACT], ['1.0'])).toBe('1.0');
    expect(pickContract(['1.0'], ['1.1', '1.0'])).toBe('1.0');
  });

  it('says which of the two to update', () => {
    expect(contractMisfit(['1.1'], ['1.2'])).toBe(
      "tree-web's app speaks 1.1, this plugin needs 1.2: run tw down, then tw up, which starts the right one",
    );
    expect(contractMisfit(['1.0'], ['2.0'])).toContain('run tw down, then tw up');
    expect(contractMisfit(['1.1', '2.0'], ['1.2'])).toContain('run tw down, then tw up');
    expect(contractMisfit(['2.0'], ['1.0'])).toBe(
      "tree-web's app speaks 2.0, this plugin speaks 1.0: update the plugin: /plugin update tree-web",
    );
  });
});

describe('the errors', () => {
  it('each code gives its exit code', () => {
    const exits = Object.values(CODE).map((code) => [code, exitOf(500, code)]);
    expect(Object.fromEntries(exits)).toEqual({
      usage: 2,
      none: 1,
      busy: 3,
      failed: 1,
      folder: 1,
      held: 1,
      'may-not': 1,
      key: 1,
      contract: 1,
      broken: 1,
    });
  });

  it('each status gives its code, and a code this copy does not know counts as its status', () => {
    const codes = [400, 405, 413, 401, 403, 404, 409, 410, 422, 426, 500, 502, 503].map(codeOf);
    expect(codes).toEqual([
      ...['usage', 'usage', 'usage', 'key', 'may-not', 'none', 'failed', 'folder', 'held'],
      ...['contract', 'broken', 'broken', 'broken'],
    ] as typeof codes);
    expect(exitOf(400, 'a-newer-one')).toBe(2);
    expect(exitOf(409, 'toString')).toBe(1);
    expect(exitOf(400)).toBe(2);
  });
});
