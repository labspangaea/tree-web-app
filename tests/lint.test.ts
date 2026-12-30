import { describe, expect, it } from 'bun:test';
import { field } from '../shared/narrow';
import { ROOT, bin, importCycles } from '../scripts/lint';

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
  const refused = (file: string, lines: string[]) => {
    const run = Bun.spawnSync([bin('eslint'), '-f', 'json', '--stdin', '--stdin-filename', file], {
      cwd: ROOT,
      stdin: Buffer.from(lines.join('\n')),
      // Else typescript-eslint reads the file from the disk.
      env: { ...process.env, TSESTREE_SINGLE_RUN: 'false' },
    });
    const [found] = JSON.parse(run.stdout.toString()) as unknown[];
    const messages = field(found, 'messages') as { message: string; line: number }[];
    return messages.filter((m) => m.message.includes('/ takes ')).map((m) => lines[m.line - 1]);
  };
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
