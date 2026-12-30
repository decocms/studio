# sandbox daemon (Go)

The daemon that runs inside every Studio sandbox. One static binary, PID 1 of the
sandbox pod, listening on `PROXY_PORT` (9000 in the image). It is the only daemon
implementation — the TypeScript daemon it replaced was deleted.

| Attribute | Value |
| --- | --- |
| Module | `github.com/decocms/studio/sandbox-daemon` |
| Runtime | Go (CGO disabled, cross-compiled for linux/amd64 + linux/arm64) |
| Ships in | `ghcr.io/decocms/studio/studio-sandbox-go` (see `../image/Dockerfile`) |
| Contract tests | `../daemon-e2e/` (black-box HTTP/SSE) |

## Responsibilities

Clone and set up the repo, install dependencies, run the dev script and other
project tasks under a PTY, serve filesystem and Git operations, dispatch agent
harness runs and stream their output as SSE, proxy preview HTTP/WebSocket traffic
to the dev server, publish work back to git on shutdown and periodically
mid-run, and report health so
Studio can tell a live sandbox from a dead one.

### Dispatch is single-writer per run

One run id, one active runner process. Callers send the run id, the input, and
the `harnessId` the runner should run; an envelope without one runs
`claude-code`, so an older Studio keeps working. A dispatch
for a run that is already in flight is a TAKEOVER: the daemon cancels the run it
displaces, waits for that process group to die, and only then execs the
replacement. Studio sends exactly that when the pod driving a run was replaced
and another picked the work up, and the invariant it buys is that two `claude`
processes never share one checkout.

A run dispatched with `input.liveMessages` also takes messages while it works:
`POST /_sandbox/runs/{runId}/messages` (bearer-authenticated, `{id, text}`)
writes the message to that run's runner and answers only after the runner
acks it. `200` means the running turn took it, and a repeated id is answered
from the run's memory without being written again; `409` (no such run, no
runner reading yet, or a turn already finishing) tells Studio to queue it as
the next turn instead.

A client that is going away calls `POST /_sandbox/runs/{runId}/detach`
(bearer-authenticated). Its dispatch body ends with a `done` frame whose error
code is `detached`, the run keeps going, and the next dispatch of the same run id
reattaches and gets every frame after that one. A detached run nobody comes back
for is cancelled after ten minutes, or when its thread dispatches another run.
`409` means no client was attached.

Two properties the consumer depends on, both asserted in `daemon-e2e/`:

- **Every run ends with a `done` frame** — clean finish, crash, or cancel. A body
  that ends without one means the connection died, not the run, and only that
  case may be continued elsewhere.
- **A streaming or keepalive-ticking run counts as activity** (`/idle`). Without
  it a run that has been producing output for an hour reports as untouched since
  its dispatch request arrived, and the idle reaper deletes the pod mid-turn.

## Layout

| Path | What it owns |
| --- | --- |
| `main.go` | Env contract, wiring, HTTP server, shutdown |
| `internal/routes/` | HTTP surface: `/health`, `/_sandbox/*`, fs, git, bash, exec, tasks, tools, events |
| `internal/setup/` | Clone, install, golden cache, dep metrics, orchestration |
| `internal/dispatch/` | Agent run dispatch and harness runner |
| `internal/gitx/` | Git: checkout, rebase, publish, autosave checkpoints, branch status, protected-branch guard |
| `internal/proc/` | PTY spawn, task manager, log tee, ring buffer, port sniffer |
| `internal/config/` | Tenant config store: classify, merge, validate, persist |
| `internal/events/` | SSE broadcast and replay |
| `internal/orgfs/` | Links half of org-fs (the privileged mounter is the sidecar in `../orgfs/`) |
| `internal/proxy/` | Preview HTTP + WebSocket proxy |
| `internal/probe/`, `internal/lifecycle/` | Health probe and lifecycle state |
| `internal/auth/` | Bearer-token authentication |
| `internal/telemetry/` | OTLP metrics export |
| `internal/worktree/` | Worktree lock |

## Startup contract

Set by the sandbox template, not by the daemon:

| Env | Meaning |
| --- | --- |
| `DAEMON_TOKEN` | Bearer token required by mutating and control-plane routes |
| `DAEMON_BOOT_ID` | Boot identity echoed by `/health`; how Studio detects a restart |
| `APP_ROOT` (or `WORKDIR`) | Workspace root — `repo/` checkout, daemon state, log tees |
| `PROXY_PORT` (or `DAEMON_PORT`) | Listen port |
| `ORGFS_SIDECAR_CONFIG_PATH` / `ORGFS_SIDECAR_STATUS_PATH` | Org-fs relay to the mounter sidecar; org-fs is inert without them |
| `ORGFS_PRUNE_EMPTY_THREAD_DIRS` | `1` removes the previous thread's empty `.uploads`/`.outputs` dir when a run moves to another thread; off by default |
| `DISPATCH_WAIT_FOR_CHECKOUT` | `1` holds a dispatched run until a queued or running clone step ends, giving up after two minutes without clone progress; off by default |

`/health` is unauthenticated on purpose: Studio polls it and marks the sandbox
**dead on a single miss**, so never block that path behind slow I/O or a held
lock.

## Development

```bash
go build -o bin/daemon .          # the binary daemon-e2e defaults to
go vet ./... && go test -race ./...
```

Then the conformance suite, from the repo root:

```bash
bun test packages/sandbox/daemon-e2e/daemon*.e2e.test.ts
```

Those assertions are HTTP-only and implementation-agnostic — point
`DAEMON_E2E_CMD` at another binary to hold it to the same contract. CI
(`.github/workflows/sandbox-daemon.yml`) runs vet, unit tests, the suite, and a
Docker boot smoke test on every PR touching this package.

## Boundaries

- Nothing in TypeScript may import from this directory. The contract between
  Studio and the daemon is HTTP, and `daemon-e2e/` is where it is asserted.
- Route behavior changes belong here **and** in `daemon-e2e/` in the same PR.
- Treat every route parameter, filesystem path, proxy target, and dispatch frame
  as untrusted input; keep path containment at the filesystem boundary.
