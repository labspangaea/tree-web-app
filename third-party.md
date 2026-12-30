# Parts from others

Everything else in this repo was written for it and is under the MIT licence in `LICENSE`.

| Part | Where | Licence | Its text |
|---|---|---|---|
| joi 18.2.5, with @hapi/address 5.1.1, @hapi/formula 3.0.2, @hapi/hoek 11.0.8, @hapi/pinpoint 2.0.1, @hapi/tlds 1.1.7 and @hapi/topo 6.0.2 | `shared/vendor/joi.js`, bundled with `bun build` | BSD-3-Clause | `shared/vendor/license.txt` |
| @standard-schema/spec 1.1.0 | in the same bundle | MIT | `shared/vendor/license.txt` |
| DeepTeam 1.0.10, by Confident AI: the prompts of its prompt injection and privacy guards | `app/judge.py`: `INJECTION_HEAD`, `PRIVACY_HEAD` and `TAIL` started from them and were rewritten | Apache-2.0 | `app/deepteam.license.txt` |

Not in the repo, so not in the table:

- The guard's judge (DeepTeam, DeepEval and what they need) is installed by `uv` on your computer.
- gitleaks, git, bun, uv, `gh`, `glab` and Claude Code are programs you install yourself.
- The lint and test tools in `package.json` are only for development.

There are no bundled fonts: the page uses the fonts of your system. No icon set is bundled:
the few icons are paths in the page's own code. The QR code encoder (`app/qr.ts`) is this repo's own; `tests/qr.fixtures.json` holds QR codes that segno 1.6.6 made,
to compare with; no code of segno is here.
