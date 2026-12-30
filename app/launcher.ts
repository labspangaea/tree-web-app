/**
 * How the app names commands. Its own program's it shows with the path of its launcher, `tree-web`
 * beside this file. The agent part's it only calls `tw`: it doesn't know where that is, and takes no
 * path from a request, so no agent decides what the user pastes into a terminal.
 */
import { join } from 'node:path';
import {
  commandOn,
  helpText,
  hints,
  profileAt,
  runnableAs,
  sayAs,
  shellWord,
} from '../shared/verbs';

const LAUNCHER = join(import.meta.dir, 'tree-web');

/** The app's own program on `root`, as a command to paste in any folder. */
export const appCommand = (root: string): string => commandOn(root, LAUNCHER);

/** What starts the app, for whoever has no access yet: a root that TREE_WEB_ROOT names is not told. */
export const upCommand = (root: string): string =>
  `${profileAt(root) ? appCommand(root) : shellWord(LAUNCHER)} up`;

/** `tw` on `root` for the agent, whose part puts its path in (agent/launcher.ts `runnable`). */
export function agentCommand(root: string): string {
  const profile = profileAt(root);
  return profile ? `TREE_WEB_PROFILE=${profile} tw` : 'tw';
}

/** What the app's own program does, of what `tw` does. */
const VERBS = ['up', 'down', 'pair', 'devices', 'revoke', 'passkey'];
const OWN = hints([...VERBS, 'serve', 'store set', 'guard --selftest', 'guard --install']);

/** `tree-web --help`: what the app's own program does. */
export const ownHelp = (): string =>
  [
    ...VERBS.map(helpText),
    'tw store set <url>\n  the git repo saves go to',
    'tw step confirm <s> <code>\n  confirms the commands a resume brought (only where there is no passkey)',
    'tw guard --selftest | --install\n  each part of the guard, tried / its judge, installed again',
  ]
    .join('\n')
    .replace(/^tw /gm, 'tree-web ');

/** Makes every message for the terminal, from now on, name the app's own commands as they run. */
export const sayRunnable = (): void => {
  sayAs((text) => runnableAs(text, LAUNCHER, OWN));
};
