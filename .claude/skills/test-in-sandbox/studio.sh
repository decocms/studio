#!/bin/bash
# Runs this checkout's Studio in a sandbox, without Docker. What it creates is in /tmp/studio-test.
S=$(realpath "$0"); R=${S%/.claude/*}; T=/tmp/studio-test; WEB=http://localhost:4000
# The sandbox's tokens and keys must not reach the local Studio: only PATH stays, and QA_MODEL_KEY as this script's own.
export -n QA_MODEL_KEY; for v in $(compgen -e); do [[ $v =~ ^(PATH|STUDIO_PROC)$ ]] || unset $v; done
set -euo pipefail; ulimit -c 0 # a crashed build would leave gigabytes of core dump in the checkout
PG=postgresql://postgres:postgres@127.0.0.1:55432 # ports of our own: this script drops databases
export HOME=$T/home TMPDIR=$T/tmp DATABASE_URL=$PG/studio NATS_URL=nats://127.0.0.1:54222
mkdir -p $T/logs $T/tmp $T/home; cd $T

get() { # get <dir> <url> <sha256>
  [ -d $1 ] && return
  curl -fsSL -o $1.tgz $2; echo "$3  $1.tgz" | sha256sum -c --quiet
  rm -rf $1.part; mkdir $1.part; tar xzf $1.tgz -C $1.part --strip-components=1; rm $1.tgz; mv $1.part $1
}
answers() { (exec 3<>/dev/tcp/localhost/$1) 2>/dev/null; }
stop() { # kills what this script started, an unfinished e2e run included
  local p; for p in $(grep -lsz '^STUDIO_PROC=' /proc/[0-9]*/environ | cut -d/ -f3); do [ $p = $$ ] || kill -KILL $p 2>/dev/null || true; done
}
sql() { bun -e 'const db = new Bun.SQL(process.argv[1]); console.log(JSON.stringify(await db.unsafe(process.argv[2]))); await db.close()' "$1" "$2"; }
nats() {
  answers 54222 && return
  STUDIO_PROC=nats setsid nats/nats-server -js -sd $T/natsdata -a 127.0.0.1 -p 54222 > logs/nats.log 2>&1 < /dev/null &
  for i in {1..100}; do answers 54222 && return; sleep 0.1; done
  tail logs/nats.log; exit 1
}
empty_db() { # empty_db <name>: every run starts empty, because another branch has other migrations
  sql $PG/postgres "DROP DATABASE IF EXISTS $1 WITH (FORCE)" > /dev/null; sql $PG/postgres "CREATE DATABASE $1" > /dev/null
  export DATABASE_URL=$PG/$1
}
prepare() { # dependencies, Postgres and NATS in the versions of CI (test.yml): does only what is missing
  (cd $R; bun install --frozen-lockfile) > logs/install.log 2>&1 || { tail logs/install.log; exit 1; }
  get pg https://registry.npmjs.org/@embedded-postgres/linux-x64/-/linux-x64-16.16.0-beta.19.tgz \
    33382bdef1076290dd1213b7b66711c9dddb7ccaba5ed78eead0a967e9dd43d1
  get nats https://github.com/nats-io/nats-server/releases/download/v2.14.2/nats-server-v2.14.2-linux-amd64.tar.gz \
    b3e7b14eb10c895fd90c2dacdb6b65bd3208adcc9524dd7689ba2c1024e6b97a
  if [ ! -d pgdata ]; then
    node pg/scripts/hydrate-symlinks.js
    pg/native/bin/initdb -D pgdata -U postgres -A trust -E UTF8 --locale=C.UTF-8 > logs/initdb.log
  fi
  if ! answers 55432; then
    rm -f pgdata/postmaster.pid # a killed Postgres stays in the process list here and its lock looks alive
    env -u STUDIO_PROC pg/native/bin/pg_ctl -D pgdata -l logs/postgres.log -w start > /dev/null \
      -o "-p 55432 -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off -c max_connections=300"
  fi
}
fresh() { # nothing left of the last run: an old server would answer for the new code
  stop; rm -rf natsdata boxes org cookies
  for p in 3000 4000 54222; do
    for i in {1..50}; do answers $p || continue 2; sleep 0.1; done
    echo "port $p is taken by something this script did not start"; exit 1
  done
  nats; empty_db studio
  export PORT=3000 VITE_PORT=4000 BASE_URL=$WEB DATA_DIR=$T/data DISABLE_RATE_LIMIT=true
  export BETTER_AUTH_SECRET=local-test-only ENCRYPTION_KEY=local-test-only
}

cmd=${1:-}; shift || true
case $cmd in
up) # up: starts or restarts the API, the web and the stand-ins for GitHub, Jira... that the e2e config defines
  prepare; fresh
  # For `dex`: dex.ts is the sandboxes' host and the WhatsApp worker, whose address must be https.
  [ -f tls/cert.pem ] || { mkdir -p tls; openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=localhost \
    -addext subjectAltName=DNS:localhost -keyout tls/key.pem -out tls/cert.pem 2> logs/tls.log; }
  export NODE_EXTRA_CA_CERTS=$T/tls/cert.pem STUDIO_AGENT_SANDBOX_ENABLED=true CHANNELS_PROVISION_DM_CONNECTION_ID=chan_founders
  export STUDIO_SANDBOX_CONTROL_PLANE_URL=https://localhost:4200 STUDIO_SANDBOX_CONTROL_PLANE_TOKEN=local
  export CHANNELS_WORKER_WHATSAPP_URL=https://localhost:4200 CHANNELS_WORKER_WHATSAPP_TOKEN=local
  cd $R/packages/e2e
  STUDIO_PROC=server bun -e '
    import { spawn } from "node:child_process";
    const { default: config } = await import(process.cwd() + "/playwright.config.ts");
    const ok = (url) => fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
    for (const s of config.webServer) {
      const p = spawn("sh", ["-c", `exec >> ${process.argv[1]} 2>&1; ${s.command}`], { cwd: s.cwd, detached: true, stdio: "ignore" });
      for (const end = Date.now() + 60_000; !(await ok(s.url)); await Bun.sleep(200))
        if (p.exitCode !== null || Date.now() > end) { console.error("did not start: " + s.url); process.exit(1); }
    }
    process.exit(0);' $T/logs/servers.log || { tail -30 $T/logs/servers.log; exit 1; }
  # As in production, every organization created from here on has Dex as a member.
  sql $DATABASE_URL "insert into \"user\" (id, name, email, \"emailVerified\", \"createdAt\", \"updatedAt\")
    values ('dex', 'Dex', 'dex@deco.bot', true, now(), now())" > /dev/null
  echo "up: $WEB (log: $T/logs/servers.log)" ;;
login) # login: signs up an invented account and prints its organization's slug
  id=t$(date +%s%3N)
  curl -sS --fail-with-body -o /dev/null -c cookies -H "Origin: $WEB" -H 'content-type: application/json' $WEB/api/auth/sign-up/email \
    -d "{\"name\":\"$id Test\",\"email\":\"$id@example.test\",\"password\":\"LocalTest123!\"}"
  curl -sS --fail-with-body -b cookies $WEB/api/auth/organization/list | jq -r '.[0].slug' | tee org ;;
tool) # tool <NAME> [json]: calls one of Studio's tools as that account
  [ $# -gt 1 ] || set -- "$1" '{}'
  curl -sS --fail-with-body -b cookies -H "Origin: $WEB" -H 'content-type: application/json' $WEB/api/$(cat org)/tools/$1 -d "$2" ;;
sql) # sql <query>: queries the local Studio's database
  sql $DATABASE_URL "$1" ;;
dex) # dex <group|founder>[number] [message]: writes to Dex on WhatsApp as a test person and prints what Dex sends
  [ -s org ] || bash $S login > /dev/null
  if ! answers 4200; then
    [ "${QA_MODEL_KEY:-}" ] || { echo "dex needs a model: the variable QA_MODEL_KEY, with an Anthropic or OpenRouter key, is not set"; exit 1; }
    STUDIO_PROC=dex QA_MODEL_KEY=$QA_MODEL_KEY setsid bun ${S%/*}/dex.ts > logs/dex.log 2>&1 < /dev/null &
    for i in {1..100}; do ! answers 4200 || break; sleep 0.1; done
    answers 4200 || { tail logs/dex.log; exit 1; }
  fi
  curl -sS --fail-with-body --cacert tls/cert.pem -b cookies "https://localhost:4200/dex/$(cat org)/$1" --data-raw "${2:-}" ;;
shot) # shot <path> <file.png> <text to wait for> [js using page]: signed-in screenshot; {org} in the path is the slug
  node --input-type=module -e '
    import { createRequire } from "node:module"; import { readFileSync } from "node:fs";
    const { chromium } = createRequire("/usr/local/lib/node_modules/")("playwright-core");
    const [base, path, file, text, js = ""] = process.argv.slice(1);
    const cookies = readFileSync("cookies", "utf8").split("\n").map((l) => l.replace("#HttpOnly_", "").split("\t"))
      .filter((c) => c.length === 7).map(([domain, , path, , , name, value]) => ({ domain, path, name, value }));
    const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addCookies(cookies);
    const page = await context.newPage();
    page.on("pageerror", (e) => console.log("page error:", e.message));
    page.on("console", (m) => m.type() === "error" && console.log("console error:", m.text().split("\n")[0].slice(0, 200), m.location().url));
    await page.goto(base + path.replace("{org}", readFileSync("org", "utf8").trim()), { waitUntil: "commit" });
    try {
      await page.getByText(text).filter({ visible: true }).first().waitFor({ timeout: 90_000 });
      await new (async () => {}).constructor("page", js)(page);
      await page.waitForFunction(() => !document.querySelector(".animate-spin"), null, { timeout: 30_000 });
      await page.waitForTimeout(500);
    } finally { await page.screenshot({ path: file }); await browser.close(); }' $WEB "$@" ;;
integration) # integration <file>...: runs integration tests, on a database of their own (they empty every table)
  prepare; nats; empty_db studio_integration; cd $R
  bun run --cwd=apps/api migrate
  failed=0; for f in "$@"; do bun test "$f" || failed=1; done; exit $failed ;;
e2e) # e2e <spec>...: runs browser tests as CI does: built web app, servers started and stopped by Playwright
  if [ "${STUDIO_PROC:-}" != e2e ]; then # a session of its own: when your command is cut, the run goes on in e2e.log
    : > e2e.log; STUDIO_PROC=e2e setsid bash $S e2e "$@" >> e2e.log 2>&1 < /dev/null & run=$!
    tail -n +1 -f --pid=$run e2e.log | grep --line-buffered -v '^\[WebServer\]' || true
    wait $run; exit
  fi
  prepare; fresh
  # Under Node 26 Playwright's installer hangs after the download, so bun runs it.
  bun --bun $R/packages/e2e/node_modules/.bin/playwright install chromium --only-shell > logs/browser.log 2>&1 \
    || { tail logs/browser.log; exit 1; }
  cd $R/apps/web
  if [ ! -f dist/.studio-test ] || [ "$(find . ../../packages ../../bun.lock \( -name node_modules -o -name dist -o -path ../../packages/e2e \) -prune \
    -o -type f -newer dist/.studio-test -print -quit)" ]; then
    # The package's own build script fills an 8 GB sandbox: it runs under bun, and bundles the board's MCP app in the same process.
    E2E_TEST_HOOKS=1 NODE_OPTIONS=--max-old-space-size=3072 node --input-type=module -e '
      import { build, loadConfigFromFile } from "vite";
      const { config } = await loadConfigFromFile({ command: "build", mode: "production" });
      config.plugins = config.plugins.flat().filter((p) => p.name !== "board-app");
      await build({ ...config, configFile: false });' > $T/logs/build.log 2>&1 || { tail $T/logs/build.log; exit 1; }
    touch dist/.studio-test
  fi
  cd $R/packages/e2e
  CI=1 E2E_SKIP_WEB_BUILD=1 bun run test:e2e "$@" --retries=0 --workers=2 ;;
down) # down [--clean]: stops everything; --clean also deletes /tmp/studio-test
  stop; pg/native/bin/pg_ctl -D pgdata -m immediate stop > /dev/null 2>&1 || true
  [ "${1:-}" != --clean ] || { cd /; rm -rf $T; } ;;
*) sed -n 's/^[a-z0-9]*) # //p' $S ;;
esac
