# tree-web app

A web page on your own computer that shows the work a coding agent does for you, laid out like tmux:
sessions, windows and panes. You read plans and test runs there, answer questions, and approve what
may be pushed, with a passkey if you like. You can also pair a phone.

The app keeps the session files, checks texts for secrets and prompt injection (the guard), and holds
the approvals. It listens on `localhost`; other devices reach it only after you pair a phone.

Its usual client is the **tree-web plugin for Claude Code**. The plugin has the command `tw`, runs the
steps and talks to this app over HTTP. Without a client the page works, but it has nothing to show.

## How the parts fit together

```
 +---------------------------+            +----------------------------------+
 | YOU                       |            | YOUR AGENT  (Claude Code, ...)   |
 | browser, or paired phone  |            | prepares input, explains output  |
 +-------------+-------------+            +----------------+-----------------+
               |                                           | tree.json, step
               |                                           | names, issue refs
               |                                           v
               |                          +----------------------------------+
               |                          | PLUGIN  tree-web                 |
               |                          |   skills  what the agent does    |
               |                          |   hooks   questions go to page   |
               | read, choose,            |   tw      the command:           |
               | approve with             |     collect  run  ladder  deploy |
               | a passkey                |     shot  mr  do  watch          |
               |                          +------+--------------------+------+
               |                                 |                    |
               | http, localhost                 | http, 127.0.0.1    | sh, git,
               | https for a phone               | signed, versioned  | gh, glab
               v                                 v                    v
 +---------------------------------------------------------+  +--------------+
 | APP  tree-web-app                                       |  | YOUR REPOS   |
 |   page       sessions, windows, panes, chat, bell       |<-| GITHUB       |
 |   trees      check, draw, apply your decision           |  | GITLAB       |
 |   approvals  what may be pushed or posted               |  | DEV SERVER   |
 |   store      save, resume, forget                       |  +--------------+
 |   guard      every text: secrets, rules, then a judge   |
 +---------+-----------------------+----------------+------+
           |                       |                |
           v                       v                v
 +-------------------+  +-------------------+  +-------------------+
 | SESSION FILES     |  | STORE             |  | gitleaks          |
 | ~/.cache/tree-web |  | a private git     |  | claude -p, the    |
 |  /work, /personal |  | repo of yours     |  | only model asked  |
 +-------------------+  +-------------------+  +-------------------+
```

This repo is the big box, the app. The plugin starts it when it is off, and asks it over HTTP with
signed requests.

## Start it

You need [bun](https://bun.sh) 1.3 or newer and git. There is no `bun install` to do: what the app
needs is in the repo.

```sh
app/tree-web up       # starts the app and prints a link that lets your browser in
app/tree-web down     # stops it
app/tree-web --help   # the other commands: phones, passkey, store, guard
```

The page is on port 4317 and its files are in `~/.cache/tree-web/work/`. There is a second, separate
profile for private work: with `TREE_WEB_PROFILE=personal` it is port 4327 and `~/.cache/tree-web/personal/`.
Set `TREE_WEB_PORT` and `TREE_WEB_ROOT` to use another port or folder.

The guard needs three more programs:

- [gitleaks](https://github.com/gitleaks/gitleaks), which finds secrets;
- [uv](https://docs.astral.sh/uv/): the first `up` installs the guard's judge with it, once (about
  200 MB; `app/tree-web guard --install` does it again);
- [Claude Code](https://claude.com/claude-code), signed in: the judge asks Claude through `claude -p`.

Without them the page starts, but a text that the guard can't check is held back.

## Folders

| Folder | What is in it |
|---|---|
| `app/` | the server, the page, the phone's page, the guard, the store |
| `shared/` | what the plugin has a copy of: the contract, constants, git and host helpers, joi |
| `tests/` | the tests; `door.suite.ts` stands in for the plugin |
| `evals/` | checks of the page in a browser, and of the guard with the real judge |
| `e2e.sh` | starts the app, uses it once and stops it |
| `scripts/`, `eslint-rules/` | lint |
| `privacy-check/` | the maintainer's commit hooks |

`app/` may import `shared/`. `shared/` imports nothing of `app/`.

## Develop and test

```sh
bun install --frozen-lockfile

bun --no-env-file run test               # the tests, side by side: temporary folders, free ports, stand-ins for gh and glab
bun --no-env-file run test tests/tw*.test.ts  # only these files
./e2e.sh                                 # the app from `up` to `down`, on a temporary folder and a free port
bun --no-env-file scripts/lint.ts        # all lint gates; needs uv for ruff
bun --no-env-file run coverage           # the tests, with the coverage of each file
```

Never try things on your real session files: set `TREE_WEB_ROOT` to a temporary folder and
`TREE_WEB_PORT` to a free port.

`run test` gives each test file a process of its own. It looks at the processor and the free memory to choose how
many run at once, and says so; two runs at the same time share that number, also one of the plugin's repo. Files
share nothing and pass in any order; inside a file the tests run in order, and a later one may build on an
earlier one. A file that can't run beside another gets a line `// alone: <reason>`.

GitHub runs the lint, the tests and `e2e.sh` for each pull request. Two checks run only by hand:

- **The page in a browser.** `evals/page_fixture.ts <empty folder>` builds a made-up session, and
  `evals/page_checks.js` goes through the page with Playwright MCP. The top of that file says how.
- **The guard with the real judge.** `evals/run_guard_eval.ts <folder>` sends each case of
  `evals/guard-cases.json` through the guard. This uses your Claude subscription.

The commit hooks are for the maintainer; you don't need them for a pull request. Switch them on with
`git config core.hooksPath "$(git rev-parse --show-toplevel)/privacy-check/hooks"`. They need `gitleaks` and a list of private words, one regex per line, in
`~/.config/privacy-check/denylist.txt`. That list never goes into the repo. Without it the hooks
refuse every commit. They also refuse an image or another binary file until you have looked at it and
added its id to `ok-binaries.txt` in the same folder; the message gives the id.

## Versions

The app has a release version (`package.json`). The contract between the app and the plugin has its
own, `major.minor`, in `shared/contract.ts`:

- something added (a route, an optional field): the minor goes up;
- something removed, renamed or changed in meaning: the major goes up.

The plugin asks the app which contract versions it speaks. If they don't fit, it stops and says which
of the two to update.

## Licence

MIT, see `LICENSE`. A few parts come from others and keep their own licence: `third-party.md` lists them.
