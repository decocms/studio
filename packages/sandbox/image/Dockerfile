# The sandbox image. One daemon, written in Go (`daemon-go/`), on top of
# studio-sandbox-base (`../image-base/Dockerfile`), which carries the OS,
# runtimes, browsers and CLIs. This file holds only what changes per release.
#
# Local build (pulls the published base for the current base inputs, or builds
# it when this checkout changed them):
#
#   packages/sandbox/image/build.sh -t studio-sandbox-go:local
#
# Published multi-arch (linux/amd64 + linux/arm64) by
# .github/workflows/release-studio-sandbox.yaml so sandboxes run natively on
# arm64 nodes (Apple Silicon, arm64 cloud) as well as amd64. That workflow
# passes BASE_TAG; it is the hash ../image-base/tag.sh prints.
ARG BASE_IMAGE=ghcr.io/decocms/studio/studio-sandbox-base
ARG BASE_TAG

# The daemon. Every dep is pure Go, so CGO_ENABLED=0 cross-compiles without
# emulation.
FROM --platform=$BUILDPLATFORM golang:1.25-bookworm AS daemon-go
ARG TARGETARCH
WORKDIR /src
COPY daemon-go/go.mod daemon-go/go.sum ./
RUN go mod download
COPY daemon-go/ ./
RUN CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" \
      go build -trimpath -ldflags="-s -w" -o /out/daemon-go .

FROM ${BASE_IMAGE}:${BASE_TAG}

# Install the typegen build produced from this exact source revision. Installing
# from npm here would race the post-merge package release and could bake the
# previous CLI, which does not discover the materialized endpoint file.
COPY --chown=sandbox:sandbox dist/typegen.tgz /opt/sandbox-daemon/typegen.tgz
RUN npm install -g /opt/sandbox-daemon/typegen.tgz

# The `decocms` CLI from this revision (scripts/build-studio-cli.ts), and its
# decocms-studio skill as a plugin dir. Not in /mnt/skills/public: runs that
# reach Studio through the CLI load the plugin, other runs never see it.
COPY --chown=sandbox:sandbox dist/decocms /opt/decocms
COPY --chown=sandbox:sandbox image/bin/decocms /usr/local/bin/decocms
RUN chmod +x /usr/local/bin/decocms && decocms --version
ENV DECOCMS_STUDIO_PLUGIN_DIR=/opt/decocms/plugin

COPY --chown=sandbox:sandbox image/skills /mnt/skills/public

# Expose skill helper scripts as bare commands. Wrappers in skills/_bin/
# are tiny shell shims; symlinking them into /usr/local/bin lets the model
# run e.g. `pptx-thumbnail deck.pptx` instead of typing the full python path.
RUN chmod +x /mnt/skills/public/_bin/* \
  && ln -s /mnt/skills/public/_bin/* /usr/local/bin/

# The QA reviewer's screenshot helper, driving the chromium the base installs.
COPY --chown=sandbox:sandbox image/bin/qa-screenshot /usr/local/bin/qa-screenshot
RUN chmod +x /usr/local/bin/qa-screenshot

# The claude-code harness: the Claude Agent SDK (a TS library) plus the `claude`
# CLI it drives. The daemon execs the runner once per run — see
# daemon-go/internal/dispatch/runner.go and packages/harness-runner/README.md.
#
# The two versions are ONE release train and must move together: the SDK pins
# `@anthropic-ai/claude-agent-sdk` in packages/harness-runner/package.json and
# ships a manifest naming the CLI build it expects (0.3.<N> ↔ 2.1.<N>). Bumping
# one without the other is how you get a runner that starts and then fails every
# turn on a version handshake.
#
# The CLI is a ~270MB native binary delivered through per-platform
# optionalDependencies, so npm resolves the right arch on each leg of the
# multi-arch build. It is deliberately NOT a dependency of the harness-runner
# workspace — that would put 270MB into every developer's `bun install`.
ARG CODEX_CLI_VERSION=0.172.0
ARG CLAUDE_CODE_CLI_VERSION=2.1.280
COPY --chown=sandbox:sandbox dist/harness-runner.tgz /opt/sandbox-daemon/harness-runner.tgz
RUN npm install -g /opt/sandbox-daemon/harness-runner.tgz \
  && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_CLI_VERSION}" \
  && npm install -g "@openai/codex@${CODEX_CLI_VERSION}" \
  && codex --version \
  && claude --version \
  && echo '{"harnessId":"none","input":{}}' | decocms-harness-runner | grep -q unknown_harness

# Claude Code discovers skills as `<config-dir>/skills/<name>/SKILL.md`, so the
# image's shared skills are symlinked in rather than copied. CLAUDE_CONFIG_DIR
# keeps the whole config dir relocatable: pointing it at a persisted mount is
# what lets a thread's session survive pod replacement, with no code change.
ENV CODEX_HOME=/home/sandbox/.codex \
    CODEX_PATH=/usr/local/bin/codex \
    CLAUDE_CONFIG_DIR=/home/sandbox/.claude \
    CLAUDE_CODE_PATH=/usr/local/bin/claude \
    HARNESS_RUNNER_CMD=decocms-harness-runner
RUN mkdir -p /home/sandbox/.claude /home/sandbox/.codex /home/sandbox/.agents \
  && ln -s /mnt/skills/public /home/sandbox/.claude/skills \
  && ln -s /home/sandbox/.claude/skills /home/sandbox/.agents/skills \
  && chown -R sandbox:sandbox /home/sandbox/.claude /home/sandbox/.codex /home/sandbox/.agents

# The version this image is released as (release-studio-sandbox.yaml passes
# it). The harness runner records it with every run; empty on any other build.
ARG STUDIO_SANDBOX_IMAGE_VERSION=""
ENV STUDIO_SANDBOX_IMAGE_VERSION=${STUDIO_SANDBOX_IMAGE_VERSION}

ENV IS_SANDBOX=1
USER sandbox
EXPOSE 9000

COPY --from=daemon-go --chown=sandbox:sandbox /out/daemon-go /opt/sandbox-daemon/daemon-go
# exec form, so the daemon is PID 1 and gets SIGTERM directly — that is what
# triggers the shutdown git publish.
CMD ["/opt/sandbox-daemon/daemon-go"]
