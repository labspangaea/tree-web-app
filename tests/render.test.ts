/** What `act` render and a merge request's final text rest on, without a session. */
import { afterAll, expect, it } from 'bun:test';
import { firstChange } from '../app/mrtext';
import { renderTree } from '../app/render';
import { git, tempDirs, tree, write } from './testkit';

const { temp, clean } = tempDirs();
afterAll(clean);

it('draws a tree at a commit, open and answered, and says why it can not', () => {
  const path = temp('render-');
  write(path, { 'src/a.ts': 'one\nMARKER\n' });
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'add', '.');
  git(path, 'commit', '-qm', 'first');
  const draw = (text: string, ref = 'main', answers: [string, string][] = []) =>
    renderTree('x/flow.tree.json', text, [{ name: 'app', path, ref }], answers);
  const text = JSON.stringify(tree());

  const open = draw(text);
  expect(open.at).toEqual([`app @ ${git(path, 'rev-parse', 'HEAD').slice(0, 7)}`]);
  expect(open.ascii).toContain('src/a.ts:2');
  expect(open.ascii).toContain('Block Crew?');
  expect(draw(text, 'main', [['q1', 'b']]).ascii).not.toBe(open.ascii);

  expect(() => draw(text, 'nowhere')).toThrow(`app: no commit nowhere in ${path}`);
  expect(() => draw('{')).toThrow('flow.tree.json is not JSON');
  expect(() => draw(text.replace('MARKER', 'GONE'))).toThrow('GONE');
});

it('names the first line that changed', () => {
  expect(firstChange('a\nb', 'a\nb')).toBeNull();
  expect(firstChange('a\nb', 'a\nc\nd')).toEqual({ line: 2, now: 'c' });
  expect(firstChange('a\nb', 'a')).toEqual({ line: 2, now: '' });
});
