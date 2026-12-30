/**
 * What the page gives the user to paste into Claude Code: a sentence that names the session, with no
 * command and no program's path. The agent finds the command itself. A run's note, an error and `tw`
 * say `tw repoint …` for the agent (checkout.ts `goneText`): `splitCommand` makes the sentence of it.
 * Bundled into the page, so nothing here imports Bun or node.
 */
import { SESSION_ID } from '../shared/wire';

/** What stands for the path when no checkout is known: the person fills it in. */
export const ANY_CHECKOUT = '<path to a checkout>';

const HEX = 16;
/**
 * A path or a name in a sentence: as it is when plain, else quoted as JSON is, with every character
 * that ends a line, turns the text round or doesn't print written as its code. So none of it reads as
 * a line or a sentence of its own.
 */
const quoted = (word: string) =>
  word === ANY_CHECKOUT || /^[\w./:=@%+,-]+$/.test(word)
    ? word
    : JSON.stringify(word).replace(
        /[^\P{C}]|[^\P{Z} ]/gu,
        (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(HEX)}}`,
      );

/** For Claude Code: session `s` reads each repo of `moves` (name, path) in another checkout. */
export const repointSentence = (s: string, moves: readonly (readonly [string, string])[]) =>
  moves
    .map(([name, path], i) =>
      i
        ? `, and its repo ${quoted(name)} to ${quoted(path)}`
        : `Point repo ${quoted(name)} of tree-web session ${s} to ${quoted(path)}`,
    )
    .join('');

/** For Claude Code: what to do in session `s`'s repo `name`. */
export const repoSentence = (s: string, name: string, ask: string) =>
  `In repo ${quoted(name)} of tree-web session ${s}: ${ask}`;

/**
 * A message that ends with a command for the agent, on a line of its own (checkout.ts `goneText`): one
 * text in a run's note, an error and the terminal, which the page draws as text, then its sentence.
 */
export const withCommand = (said: string, command: string) => `${said}\n${command}`;
/** How such a message speaks of its command; the page says where its sentence goes instead. */
export const BY_COMMAND = 'with this command';
/** `tw repoint` on the last line, also with the path a record of an older version kept. */
const REPOINT = /\n(?:TREE_WEB_(?:PROFILE|ROOT)=[^\n]*?)?\btw(?:\.ts)?'? repoint ([\s\S]+)$/;
/** One word as `shellWord` writes it. */
const WORD = /'(?:[^']|'\\'')*'|[^\s']+/g;
const unquoted = (word: string) =>
  word.startsWith("'") ? word.slice(1, -1).replaceAll(`'\\''`, "'") : word;

/**
 * `withCommand`'s text for the page: what it says, and the sentence to paste. `paste` is null when it
 * ends in no `tw repoint`: any other command stays text, since a request may have written it.
 */
export function splitCommand(text: string): { said: string; paste: string | null } {
  const found = REPOINT.exec(text);
  const [s = '', ...words] = (found?.[1]?.match(WORD) ?? []).map(unquoted);
  if (!found || !SESSION_ID.test(s) || !words.length || words.length % 2)
    return { said: text, paste: null };
  const moves = words.flatMap((name, i) => (i % 2 ? [] : [[name, words[i + 1] ?? ''] as const]));
  return {
    said: text.slice(0, found.index).replace(BY_COMMAND, 'by pasting this into Claude Code'),
    paste: repointSentence(s, moves),
  };
}
