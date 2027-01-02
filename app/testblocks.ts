/**
 * The tests in the text of a test file, without a parser: a test is the text from its `it(`, `test(` or
 * `func Test` line to its closing line at the same indentation. One in a comment is none.
 * ponytail: a test whose template literal has a line that looks like that end is cut short there, and its
 * rest counts as lines outside tests.
 */

/** A test of a file. Lines count from 1. */
export interface TestAt {
  path: string;
  name: string;
  line: number;
  end: number;
}
export interface Block extends TestAt {
  lines: string[];
  /** The test but for its indentation: what makes two the same. */
  same: string;
  /** It, or the group it is in, says that it may be skipped. */
  idle: boolean;
  /** The lines it is inside of, such as its group's or an `if`'s, the outermost first. */
  inside: { line: number; text: string }[];
}

export const SCRIPT = /\.[cm]?[jt]sx?$/;
/** A group of tests as it is without a condition or a table. */
export const PLAIN_GROUP =
  /^\s*describe\(\s*(?:(['"\x60])(?:\\.|(?!\1).)*\1|[\w$.]+)\s*,\s*(?:async\s*)?(?:\(\)\s*=>|function\s*\(\))\s*\{$/;
const isGo = (path: string) => path.endsWith('.go');
const START = {
  go: /^func (Test\w*)\(/,
  script: /^\s*(?:it|test|xit|fit|xtest)(?:\.[\w$]+)*\s*[(<`]/,
};
/** A line that ends a call; the last one of a test also starts with a closing bracket. */
const CALL_ENDS = /\)\s*;?\s*(?:\/\/.*)?$/;
const QUOTED = String.raw`\(\s*(['"\x60])((?:\\.|(?!\1)[^\\])*)\1`;
/** `it('name'`, or after a table or a condition: `])('name'`. */
const NAMES = [
  new RegExp(String.raw`^\s*[\w.$]+\s*${QUOTED}`),
  new RegExp(`[)\\x60]\\s*${QUOTED}`),
];

/** A comment that ends; what opens one inside a word or a quote, such as the glob of all files, does not. */
const COMMENT = /(?<=^|[\s;{}(),])(?:\/\/[^\n]*|\/\*[^]*?\*\/)/g;
const GROUP = /^\s*[xf]?describe\b/;
const MAY_SKIP =
  /^\s*(?:x(?:it|test|describe)\b|(?:it|test|describe)(?:\.\w+)*\.(?:skip|todo|skipIf|runIf|todoIf|if)\b)/;
const indentOf = (line: string) => /^\s*/.exec(line)?.[0].length ?? 0;

/** Whether the place `at` of a text is in a comment of it; asked from its start to its end. */
function commentsIn(text: string): (at: number) => boolean {
  const comments = [...text.matchAll(COMMENT)].map(
    (m) => [m.index, m.index + m[0].length] as const,
  );
  let i = 0;
  return (at) => {
    while ((comments[i]?.[1] ?? Infinity) <= at) i++;
    return (comments[i]?.[0] ?? Infinity) <= at;
  };
}

/** The lines of script or Go `text`, from 1, that begin in a comment. */
export function commentLines(text: string): Set<number> {
  const inComment = commentsIn(text);
  const found = new Set<number>();
  let at = 0;
  for (const [i, line] of text.split('\n').entries()) {
    if (line.trim() && inComment(at + indentOf(line))) found.add(i + 1);
    at += line.length + 1;
  }
  return found;
}

const OPENS = /(?:[{([]|=>)\s*(?:\/[/*].*)?$/;
const CLOSES = /^\s*[)}\]]/;
/**
 * Reads the lines of code between tests one by one, and gives those that line `i` is inside of: what it is
 * indented below, and what is open above it at the same indentation.
 * ponytail: by indentation alone, so a line counts neither when what it opens is less indented than it, nor
 * when it has no bracket and what follows is not indented.
 */
function nesting() {
  const open: { line: number; text: string; indent: number; opens: boolean }[] = [];
  const read = (line: string, i: number) => {
    const indent = indentOf(line);
    const closes = CLOSES.test(line);
    let text = line.trim();
    for (let last = open.at(-1); last && last.indent >= indent; last = open.at(-1)) {
      const isSame = last.indent === indent && last.opens;
      if (isSame && !closes) break;
      open.pop();
      if (!isSame) continue;
      // A call over some lines: its start says what it is.
      if (/[([]$/.test(last.text)) text = `${last.text} … ${text}`;
      break;
    }
    const inside = open.map((x) => ({ line: x.line, text: x.text }));
    open.push({ line: i + 1, text, indent, opens: OPENS.test(line) });
    return inside;
  };
  /** The line read last is a test: its own lines are not read, so nothing is inside of it. */
  return Object.assign(read, { leave: () => void open.pop() });
}

function endOf(lines: readonly string[], from: number, go: boolean): number {
  const first = lines[from] ?? '';
  if (go ? first.endsWith('}') : CALL_ENDS.test(first)) return from;
  const indent = /^\s*/.exec(first)?.[0] ?? '';
  const end = lines.findIndex((line, i) => {
    if (i <= from || !line.startsWith(indent)) return false;
    const rest = line.slice(indent.length);
    return go ? rest.trimEnd() === '}' : /^[)}\]]/.test(rest) && CALL_ENDS.test(rest);
  });
  return end < 0 ? lines.length - 1 : end;
}
export function blocksOf(path: string, text: string): Block[] {
  const go = isGo(path);
  if (!go && !SCRIPT.test(path)) return [];
  const all = text.split('\n');
  const inComment = commentsIn(text);
  const tagged = go && all.some((line) => BUILD_TAG.test(line));
  const blocks: Block[] = [];
  /** The groups around the line, and whether each may be skipped. */
  let groups: { indent: number; idle: boolean }[] = [];
  const insideOf = nesting();
  let at = 0;
  for (let i = 0; i < all.length; i++) {
    const first = all[i] ?? '';
    const indent = indentOf(first);
    const isCode = first.trim() !== '' && !inComment(at + indent);
    at += first.length + 1;
    if (!isCode) continue;
    groups = groups.filter((group) => group.indent < indent);
    if (GROUP.test(first)) groups.push({ indent, idle: MAY_SKIP.test(first) });
    const inside = insideOf(first, i);
    const start = (go ? START.go : START.script).exec(first);
    if (!start) continue;
    insideOf.leave();
    const end = endOf(all, i, go);
    const lines = all.slice(i, end + 1);
    const block = lines.join('\n');
    const name = go ? start[1] : NAMES.map((n) => n.exec(block)?.[2]).find((n) => n !== undefined);
    blocks.push({
      ...{ path, line: i + 1, end: end + 1, lines, inside },
      name: (name ?? first).replace(/\s+/g, ' ').trim(),
      same: lines.map((l) => l.trim()).join('\n'),
      idle: go
        ? tagged || isMarked(path, lines)
        : MAY_SKIP.test(first) || groups.some((group) => group.idle),
    });
    at += block.length - first.length;
    i = end;
  }
  return blocks;
}

/** Those of `blocks` that `others` does not have, each as often as it is there. */
export function missingIn(others: readonly Block[], blocks: readonly Block[]): Block[] {
  const left = new Map<string, number>();
  for (const { same } of others) left.set(same, (left.get(same) ?? 0) + 1);
  return blocks.filter(({ same }) => {
    const n = left.get(same) ?? 0;
    left.set(same, n - 1);
    return n <= 0;
  });
}

const BUILD_TAG = /^\/\/go:build/;
const MARKS = {
  go: /\.Skip(?:f|Now)?\(|^\/\/go:build/,
  script:
    /^\s*(?:(?:it|test|describe)(?:\.\w+)*\.(?:skip|only|todo)\b|(?:xit|fit|xtest|xdescribe|fdescribe)\s*\()/,
};
/** Whether one of `lines` keeps a test from running. */
export const isMarked = (path: string, lines: readonly string[]) =>
  lines.some((line) => (isGo(path) ? MARKS.go : MARKS.script).test(line));
export const NEVER_RUNS = /^\s*(?:x(?:it|test)\b|(?:it|test)(?:\.\w+)*\.(?:skip|todo)\b)/;
