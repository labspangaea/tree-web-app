import { describe, expect, it, setDefaultTimeout } from 'bun:test';
import { field } from '../shared/narrow';
import { ROOT, bin, importCycles } from '../scripts/lint';

setDefaultTimeout(30_000);
/** What ESLint says of `lines` as the text of `file`. */
const lint = (file: string, lines: string[]) => {
  const run = Bun.spawnSync([bin('eslint'), '-f', 'json', '--stdin', '--stdin-filename', file], {
    cwd: ROOT,
    stdin: Buffer.from(lines.join('\n')),
    // Else typescript-eslint reads the file from the disk.
    env: { ...process.env, TSESTREE_SINGLE_RUN: 'false' },
  });
  const [found] = JSON.parse(run.stdout.toString()) as unknown[];
  return field(found, 'messages') as {
    ruleId: string;
    severity: number;
    message: string;
    line: number;
  }[];
};
const TEST_FILE = 'tests/lint.test.ts';

describe('lint: import cycles', () => {
  it('finds none in a star around one module, and names each cycle by its path', () => {
    const star = new Map([
      ['tw.ts', ['tree.ts', 'guard.ts']],
      ['tree.ts', []],
      ['guard.ts', ['tree.ts']],
    ]);
    expect(importCycles(star)).toEqual([]);
    star.set('tree.ts', ['tw.ts']);
    expect(importCycles(star)).toEqual(['tw.ts → tree.ts → tw.ts']);
  });
});

describe('the border of app/ and shared/ (eslint.config.mjs)', () => {
  /** The lines of `lines`, as the text of `file`, that the rule refuses. */
  const refused = (file: string, lines: string[]) =>
    lint(file, lines)
      .filter((m) => m.message.includes('/ takes '))
      .map((m) => lines[m.line - 1]);
  const crossing = (to: string) => [
    `import { a } from '../${to}';`,
    `import type { B } from '../${to}';`,
    `export type C = import('../${to}').C;`,
    `await import('../${to}');`,
    `require('../${to}');`,
    `import.meta.resolve('../${to}.ts');`,
    `new URL('../${to}.ts', import.meta.url);`,
    `join(import.meta.dir, '../${to}.ts');`,
    `join(import.meta.dir, '../../references/x.md');`,
  ];
  const fine = [`import { d } from '../shared/wire';`, `join(import.meta.dir, 'x.html');`];

  it.each([
    ['shared/git.ts', 'app/lock'],
    ['shared/git.ts', 'tests/testkit'],
    ['app/lock.ts', 'tests/testkit'],
    ['app/lock.ts', 'scripts/lint'],
  ])('%s takes nothing of %s', (file, to) => {
    expect(refused(file, [...crossing(to), ...fine])).toEqual(crossing(to));
  });
});

describe('tests first: what lint says of a test (eslint-rules/tests-first.mjs)', () => {
  /** What lint says of `lines` as a test file: `rule line`, a warning with a `?`. */
  const said = (lines: string[]) =>
    lint(TEST_FILE, lines)
      .filter((m) => /^(tree-web\/|no-restricted-syntax)/.test(m.ruleId))
      .map((m) => `${m.ruleId}${m.severity === 1 ? '?' : ''} ${String(m.line)}`);
  const MOCKS = 'tree-web/few-mocks';
  const inTest = (...lines: string[]) => [`it('keeps the order', () => {`, ...lines, '});'];

  it('given a module of tw’s own that is replaced, it fails, and says to use the real one', () => {
    const lines = [
      `import * as store from '../app/store';`,
      `import { door } from './door';`,
      `mock.module('../app/store', () => ({}));`,
      `spyOn(store, 'save');`,
      `spyOn(door, 'open');`,
    ];
    expect(said(lines)).toEqual([`${MOCKS} 3`, `${MOCKS} 4`, `${MOCKS} 5`]);
    expect(lint(TEST_FILE, lines).find((m) => m.ruleId === MOCKS)?.message).toContain(
      'use the real one',
    );
  });

  it.each([
    ['the network', `globalThis.fetch = answer;`],
    ['the network, spied on', `spyOn(globalThis, 'fetch');`],
    ['the clock', `setSystemTime(new Date());`],
    ['the time', `spyOn(Date, 'now');`],
    ['random numbers', `spyOn(Math, 'random');`],
    ['random ids', `spyOn(crypto, 'randomUUID');`],
    ['a network module', `mock.module('node:http', () => ({}));`],
  ])('given %s, it passes', (_what, line) => {
    expect(said(inTest(line))).toEqual([]);
  });

  it('given 3 replaced things in one test, it fails; 2, or the same one twice, pass', () => {
    const [net, clock, random] = [
      `globalThis.fetch = answer;`,
      `setSystemTime(new Date());`,
      `spyOn(Math, 'random');`,
    ];
    expect(said(inTest(net, clock))).toEqual([]);
    expect(said(inTest(net, clock, `setSystemTime();`, `globalThis.fetch = real;`))).toEqual([]);
    expect(said(inTest(net, clock, random))).toEqual([`${MOCKS} 1`]);
  });

  it('given what is replaced before each test, it counts for each test', () => {
    const before = [
      `beforeEach(() => {`,
      `globalThis.fetch = answer;`,
      `setSystemTime(now);`,
      '});',
    ];
    const test = inTest(`spyOn(Math, 'random');`);
    expect(said([...before, ...inTest()])).toEqual([]);
    expect(said([...before, ...test])).toEqual([`${MOCKS} 5`]);
    expect(said([`describe('a', () => {`, ...before, ...test, '});'])).toEqual([`${MOCKS} 6`]);
    // Another group's are not its own.
    expect(said([`describe('a', () => {`, ...before, '});', ...test])).toEqual([]);
  });

  it('given the terminal’s output that is caught, it passes, and does not count', () => {
    expect(
      said(
        inTest(
          `spyOn(console, 'log');`,
          `spyOn(console, 'error');`,
          `spyOn(process.stderr, 'write');`,
          `spyOn(Bun.stdin, 'text');`,
          `globalThis.fetch = answer;`,
          `setSystemTime(new Date());`,
        ),
      ),
    ).toEqual([]);
  });

  it('given anything else that is replaced, it fails, unless a reason is beside it', () => {
    const line = `spyOn(fs, 'writeSync');`;
    const off = `// eslint-disable-next-line ${MOCKS}`;
    expect(said([line])).toEqual([`${MOCKS} 1`]);
    expect(said([`mock.module('node:fs', () => ({}));`])).toEqual([`${MOCKS} 1`]);
    expect(said([`${off} -- a full disk can't be made here`, line])).toEqual([]);
    for (const none of [off, `${off} --`, `/* eslint-disable ${MOCKS} */`])
      expect(said([none, line])).toContain('tree-web/exception-has-reason 1');
  });

  it('given .skip, .only or .todo, it fails; skipIf passes', () => {
    const skipped = [
      `it.skip('a b', () => {});`,
      `test.only('a b', () => {});`,
      `it.todo('a b');`,
      `describe.skip('a b', () => {});`,
      `it.skip.each([1])('a b', () => {});`,
      `xit('a b', () => {});`,
    ];
    expect(said([...skipped, `it.skipIf(!here)('a b', () => {});`])).toEqual(
      skipped.map((_, i) => `no-restricted-syntax ${String(i + 1)}`),
    );
  });

  it('given a title that only names a function, it warns', () => {
    const titles = [
      'calls saveOrder()',
      'saveOrder',
      'saveOrder()',
      'store.save()',
      'returns getX()',
    ];
    const fine = [
      'a cancelled order is not in the export',
      'saveOrder() refuses a cancelled order',
      'works',
    ];
    const lines = [...titles, ...fine].map((t) => `it('${t}', () => {});`);
    expect(said(lines)).toEqual(
      titles.map((_, i) => `tree-web/title-says-behaviour? ${String(i + 1)}`),
    );
  });
});
