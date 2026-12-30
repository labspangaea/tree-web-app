#!/bin/bash
# The app end to end, as a user starts it: `tree-web up` from any folder, on a temporary HOME and root
# and a free port; the link lets a browser in, once; the page and its script load; a request signed with
# the agent's key works and any other is refused; `tree-web down` stops it.
# Prints a line per check; exit 1 when one fails. Needs bun, git and curl, and downloads nothing: a
# stand-in for uv takes the place of the guard's judge, which `up` installs, and nothing is guarded here.
set -u
top=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
bun() { command bun --no-env-file "$@"; }
port=${TREE_WEB_PORT:-$(bun -e 'const s = Bun.serve({ port: 0, fetch: () => new Response() }); console.log(s.port); s.stop()')}
export HOME="$tmp/home" TREE_WEB_ROOT="$tmp/root" TREE_WEB_PROFILE=work TREE_WEB_PORT="$port"
unset TREE_WEB_JUDGE TREE_WEB_GITLEAKS TREE_WEB_GLAB TREE_WEB_GH CLAUDE_CONFIG_DIR
page="http://localhost:$port"
up=
failed=0
# Only the server this run started: an `up` that failed may have met another one on the port.
trap '[ -n "$up" ] && app down >/dev/null 2>&1; rm -rf "$tmp"' EXIT
mkdir -p "$HOME" "$TREE_WEB_ROOT" "$tmp/bin"
# `uv venv … <folder>` leaves a python there that says yes to the judge's own test.
cat >"$tmp/bin/uv" <<'EOF'
#!/bin/sh
[ "$1" = venv ] || exit 0
mkdir -p "$4/bin"
printf '#!/bin/sh\necho "{\\"ok\\":true,\\"results\\":[]}"\n' >"$4/bin/python"
chmod +x "$4/bin/python"
EOF
printf '#!/bin/sh\ncat >/dev/null\necho "[]"\n' >"$tmp/bin/gitleaks"
chmod +x "$tmp"/bin/*
export PATH="$tmp/bin:$PATH"

app() { "$top/app/tree-web" "$@"; }
# check <what> <pattern> <command…>: the command ends with exit 0 and what it prints matches
check() {
  local what=$1 pattern=$2 out code
  shift 2
  out=$("$@" 2>&1)
  code=$?
  if [ $code = 0 ] && grep -qE -- "$pattern" <<<"$out"; then
    echo "✓ $what"
  else
    failed=1
    printf '✗ %s (exit %s)\n%s\n' "$what" "$code" "$(head -c 1500 <<<"$out")"
  fi
}
# What the link's page does: its code buys the token, once.
enter() {
  curl -sS -w '\n%{http_code}' -H "Origin: $page" -H 'Content-Type: application/json' \
    -d "{\"code\":\"${link#*#}\"}" "$page/enter"
}
# read_page <path>: as the page's own requests, with its token
read_page() { curl -sSf -H "X-Tree-Web-Token: $token" "$page$1"; }
status() { curl -sS -o /dev/null -w '%{http_code}' "$page$1"; }
# signed <key>: the status and the answer of GET /api/read/sessions, signed with <key> as shared/contract.ts says
signed() { KEY=$1 bun "$tmp/signed.ts"; }
cat >"$tmp/signed.ts" <<EOF
import { AGENT_HEADER, CONTRACT, signRequest } from '$top/shared/contract';
const [path, port] = ['/api/read/sessions', $port];
const { header } = signRequest(process.env.KEY ?? '', { method: 'GET', path, port, contract: CONTRACT });
const headers = { [AGENT_HEADER.REQUEST]: header, [AGENT_HEADER.CONTRACT]: CONTRACT };
const res = await fetch('http://127.0.0.1:$port' + path, { headers });
console.log(res.status, await res.text());
EOF

cd / || exit 1 # any folder will do
app up >"$tmp/up.out" 2>"$tmp/up.err"
if ! link=$(grep -oE "$page/enter#[A-Za-z0-9_-]+" "$tmp/up.out"); then
  echo '✗ up gave no link'
  cat "$tmp/up.out" "$tmp/up.err"
  exit 1
fi
up=1
echo '✓ up prints a link'

check 'without access there is no API' '^401$' status /api/sessions
token=$(enter | sed -nE 's/.*"token" *: *"([^"]+)".*/\1/p')
[ -n "$token" ] || { echo '✗ the link gave no access'; exit 1; }
echo '✓ the link lets a browser in'
check 'the link works once' '^40[0-9]$' enter
check 'the page loads' '<meta name="tw-profile" content="work"' read_page /
check 'its script is built' 'user:waiting' read_page /page.js
check 'the API answers the page' '^\[\]$' read_page /api/sessions

key=$(cat "$TREE_WEB_ROOT/.agent-key")
check "a request with the agent's key works" '^200 ' signed "$key"
check 'one with another key is refused' '^401 ' signed "$(printf '%s' "$key" | rev)"
check 'one without a key is refused' '^401$' status /api/read/sessions

check 'down stops it' '' app down
if curl -s -o /dev/null --max-time 5 "$page/health"; then
  echo '✗ it still answers after down'
  failed=1
else
  up=
  echo '✓ it answers no more'
fi
exit $failed
