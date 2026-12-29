<h1 align="center">deco Studio</h1>

<p align="center">
<em>Open-source · Deploy anywhere</em><br/><br/>
<b>Open-source context layer for AI agents and organizations.</b>
</p>

<p align="center">
<a href="https://docs.decocms.com/">Docs</a> ·
<a href="https://decocms.com/discord">Discord</a> ·
<a href="https://decocms.com/studio">decocms.com/studio</a>
</p>

<p align="center">
<a href="https://github.com/decocms/studio/actions/workflows/test.yml"><img alt="Checks &amp; unit tests" src="https://img.shields.io/github/actions/workflow/status/decocms/studio/test.yml?event=merge_group&label=checks&style=flat-square"></a>
<a href="https://www.npmjs.com/package/decostudio"><img alt="npm version" src="https://img.shields.io/npm/v/decostudio?style=flat-square&label=decostudio"></a>
<a href="./LICENSE.md"><img alt="MIT license" src="https://img.shields.io/github/license/decocms/studio?style=flat-square"></a>
<a href="https://github.com/decocms/studio/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/decocms/studio?style=flat-square"></a>
<a href="https://github.com/decocms/studio/graphs/contributors"><img alt="Contributors" src="https://img.shields.io/github/contributors/decocms/studio?style=flat-square"></a>
<a href="https://decocms.com/discord"><img alt="Discord" src="https://img.shields.io/badge/discord-join-5865F2?style=flat-square&logo=discord&logoColor=white"></a>
<br/>
<img alt="Model Context Protocol" src="https://img.shields.io/badge/MCP-control%20plane-black?style=flat-square">
<img alt="Bun" src="https://img.shields.io/badge/Bun-000000?style=flat-square&logo=bun&logoColor=white">
<img alt="React 19" src="https://img.shields.io/badge/React%2019-61DAFB?style=flat-square&logo=react&logoColor=black">
<img alt="Hono" src="https://img.shields.io/badge/Hono-E36002?style=flat-square&logo=hono&logoColor=white">
<img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&logo=postgresql&logoColor=white">
<img alt="OpenTelemetry" src="https://img.shields.io/badge/OpenTelemetry-425CC7?style=flat-square&logo=opentelemetry&logoColor=white">
</p>

> TL;DR: Studio is the open-source context layer for AI agents. Create connections and MCPs once, then give your agents access wherever they run. Share capabilities, not credentials, with SSO, RBAC, audit logs, and cost controls. Self-host or use the cloud.

---

## What is deco Studio?

Studio is the open-source context layer for AI agents. It provides model routing, MCP authentication, SSO, RBAC, audit logs, and usage accounting. Studio does not create agents or provide a conversational interface; deco Chat is a separate product.

Studio connects tools and data through MCPs, giving agents governed access to systems such as GitHub, Slack, Postgres, and Sentry without sharing credentials. Create and manage connections and MCPs in Studio, then give your agent access wherever it runs. Models remain interchangeable through OpenRouter or direct providers.

Start with one team. Standardize approved models, tools, and context. Expand across the organization without copying secrets or rebuilding the platform. Install locally and it stays private; sync to the cloud for remote access, team roles, and shared billing.

```
┌─────────────────────────────────────────────────────────────────┐
│                             Clients                             │
│            Cursor · Claude · VS Code · Custom Agents            │
└───────────────────────────┬─────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────────┐
│                           DECO STUDIO                           │
│      MCPs   · Connections · Models · Vault · Observability      │
└───────────────────────────┬─────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────────┐
│                       Tools & MCP Servers                       │
│       GitHub · Slack · Postgres · OpenRouter · Your APIs        │
└─────────────────────────────────────────────────────────────────┘
```

---

## Quick Start

Install Docker with Compose, then run from source:

```bash
git clone https://github.com/decocms/studio.git
cd studio
docker compose up --build --watch
```

Open [http://localhost:4000](http://localhost:4000). Compose starts PostgreSQL,
NATS, object storage, migrations, and the hot-reloading API and web app.
See [CONTRIBUTING.md](CONTRIBUTING.md) for contributor setup and worktrees.

---

## What you get

### Connections

Connect private systems once, securely. Register MCP servers at the organization level through a web UI with one-click OAuth — no JSON configs. Tokens live in the encrypted vault, and you grant tool-level access by organization or role. Share MCP capabilities with agents wherever they run — not credentials.

As tool surfaces grow, Studio exposes **Virtual MCPs** — one endpoint, different strategies for which tools to surface:

- **Full-context:** expose everything (simple, deterministic, good for small toolsets)
- **Smart selection:** narrow the toolset before execution
- **Code execution:** load tools on demand in a sandbox

### Models

Keep the AI layer interchangeable. Use OpenRouter or connect Anthropic, OpenAI, Google, or any compatible provider directly — bringing models together, behind one router. For coding work, engineers can link their own Claude Code or Codex session and use the subscription already authenticated on their machine.

### Projects

Projects organize connections and context around a goal. The project's UI adapts to what's inside, showing the tools relevant to operating that project.

### Observability

Account for model and tool calls. Trace users, models, tools, latency, errors, tokens, and cost. Break usage down by connection, organization, or teammate — one dashboard.

### From your desktop to your org

| | |
|---|---|
| **Local** | Docker Compose on your laptop, including PostgreSQL, NATS, and object storage. |
| **Cloud** | Log in to studio.decocms.com. Control local projects from any browser. |
| **Team** | Invite people. SSO and role-based access. Shared connections. Cost attribution. |
| **Enterprise** | Self-hosted. Organization isolation, tool-scoped API keys, audit logs. Your infra, your rules. |

---

## Core Capabilities

| Capability | What it does |
|---|---|
| **Connections** | Route MCP traffic through one governed endpoint with auth, proxy, and encrypted token vault |
| **Models** | Interchangeable AI layer — OpenRouter or direct providers |
| **Projects** | Organize connections and context around goals with an adaptive UI |
| **Virtual MCPs** | Compose and expose governed toolsets as new MCP endpoints |
| **Observability** | Traces, costs, errors, and latency per user and connection — one dashboard |
| **Access Control** | SSO + RBAC via Better Auth — OAuth 2.1 and tool-scoped API keys per workspace/project |
| **Multi-tenancy** | Organization/project isolation for config, credentials, policies, and audit logs |
| **Bindings** | Capability contracts so tools target interfaces, not specific implementations |
| **Store** | Discover and install tools and templates |

---

## Define Tools

Type-safe, audited, observable, callable via MCP.

```ts
import { z } from "zod";
import { defineTool } from "~/core/define-tool";

export const CONNECTION_CREATE = defineTool({
  name: "CONNECTION_CREATE",
  description: "Create a new MCP connection",
  inputSchema: z.object({
    name: z.string(),
    connection: z.object({
      type: z.enum(["HTTP", "SSE", "WebSocket"]),
      url: z.string().url(),
      token: z.string().optional(),
    }),
  }),
  outputSchema: z.object({
    id: z.string(),
    scope: z.enum(["workspace", "project"]),
  }),
  handler: async (input, ctx) => {
    await ctx.access.check();
    const conn = await ctx.storage.connections.create({
      projectId: ctx.project?.id ?? null,
      ...input,
      createdById: ctx.auth.user!.id,
    });
    return { id: conn.id, scope: conn.projectId ? "project" : "workspace" };
  },
});
```

Every tool call gets input/output validation, access control, audit logging, and OpenTelemetry traces automatically.

---

## Documentation

[Studio documentation](https://docs.decocms.com/studio) lives in
[docs-tanstack](https://github.com/deco-sites/docs-tanstack), alongside the
Storefront documentation. Update public product guides and architecture there.
Workspace READMEs and engineering plans stay here with the implementation.

## Project Structure

### Applications

| Workspace | Purpose |
| --- | --- |
| [`apps/api`](./apps/api/README.md) | Hono API, authentication, tools, storage, migrations, and the `deco` CLI |
| [`apps/web`](./apps/web/README.md) | Vite and React 19 administration interface |

### Packages

| Workspace | Purpose |
| --- | --- |
| [`packages/bindings`](./packages/bindings/README.md) | Runtime-validated MCP capability contracts |
| [`packages/create-deco`](./packages/create-deco/README.md) | `npm create deco` project scaffolding CLI |
| [`packages/e2e`](./packages/e2e/README.md) | Black-box Playwright suite for Studio |
| [`packages/harness-runner`](./packages/harness-runner/README.md) | In-sandbox coding-agent harness process |
| [`packages/mcp-utils`](./packages/mcp-utils/README.md) | MCP proxy, gateway, aggregation, and sandbox primitives |
| [`packages/runtime`](./packages/runtime/README.md) | Runtime helpers for MCP servers, OAuth, tools, and triggers |
| [`packages/sandbox`](./packages/sandbox/README.md) | Agent sandbox lifecycle, daemon, dispatch, and proxy implementation |
| [`packages/sandbox-controller`](./packages/sandbox-controller/README.md) | Sandbox provider bundled for a remote host such as the control plane |
| [`packages/shared`](./packages/shared/README.md) | Private isomorphic contracts, SDK utilities, and async primitives |
| [`packages/typegen`](./packages/typegen/README.md) | Typed client generator for Studio Virtual MCPs |
| [`packages/ui`](./packages/ui/README.md) | Internal React design system |

---

## Development

```bash
bun install          # Install dependencies
bun run dev          # Docker Compose Watch: dependencies, migrations, API + web
bun test             # Run tests
bun run check        # Type check
bun run lint         # Lint
bun run fmt          # Format
```

### App-specific commands

```bash
bun run --cwd=apps/web dev          # Vite dev server (port 4000)
bun run --cwd=apps/api dev:server   # Hono server with hot reload
bun run --cwd=apps/api migrate      # Run database migrations
```

For parallel worktrees, Compose lifecycle commands, and frontend-only work,
see [CONTRIBUTING.md](CONTRIBUTING.md#getting-started).

---

## Deploy Anywhere

```bash
# Docker Compose: released Studio + PostgreSQL + NATS + object storage
docker compose -f selfhost/examples/docker-compose/compose.yaml up -d

# Kubernetes (Helm)
helm install deco-studio oci://ghcr.io/decocms/chart-deco-studio --version <version> -n deco-studio --create-namespace
```

Run Studio with Docker Compose or Kubernetes on your own infrastructure.

### What you need to run it

| Tier | Footprint |
|---|---|
| **Laptop** | Docker with Compose; the development stack includes its dependencies. |
| **Docker** | Published Studio image with configured PostgreSQL, NATS, and object storage. |
| **Production (Helm)** | PostgreSQL you bring, plus NATS for streaming and cross-pod coordination, ClickHouse + OTel Collector (traces and analytics), and the sandbox operator (isolated agent environments on Kubernetes). Your identity provider, your model keys, your storage. |

### Production topology

```mermaid
graph TB
    clients["MCP clients — Cursor · Claude · VS Code · your code"]

    clients -->|"one MCP endpoint · SSO · RBAC · audit"| api

    subgraph k8s ["Kubernetes (Helm)"]
        api["Studio API + Admin UI"]
        api --> sandbox["Agent sandboxes<br/>(sandbox-operator)"]
        api <-->|"streams and broadcasts"| nats["NATS"]
        api -->|"traces · costs"| otel["OTel Collector"]
        nats <-->|"streams and broadcasts"| worker["Workers<br/>DBOS runs"]
        otel --> ch[("ClickHouse")]
    end

    pg[("PostgreSQL")]
    api --> pg
    worker <-->|"DBOS queues and journal"| pg

    subgraph upstream ["Models & tools"]
        models["Anthropic · OpenAI<br/>OpenRouter · Ollama"]
        mcps["GitHub · Slack · Postgres<br/>your MCP servers"]
    end

    api -->|"model routing · vaulted credentials"| upstream
```

Every box is optional except Studio and PostgreSQL — start small, turn on the rest as the rollout grows.

---

## Tech Stack

| Layer | Tech |
|---|---|
| Runtime | Bun / Node |
| Language | TypeScript + Zod |
| Framework | Hono (API) + Vite + React 19 |
| Database | Kysely → PostgreSQL |
| Auth | Better Auth (OAuth 2.1 + API keys) |
| Observability | OpenTelemetry |
| UI | React 19 + Tailwind v4 + shadcn |
| Protocol | Model Context Protocol (MCP) |

---

## Roadmap

- [ ] Declarative planning engine
- [ ] Cost analytics and spend caps
- [ ] Remote access from any browser
- [ ] Live tracing debugger
- [ ] Workflow orchestration with guardrails

---

## License

**MIT** — see [LICENSE.md](./LICENSE.md).

Questions? [builders@decocms.com](mailto:builders@decocms.com)

---

## Contributing

```bash
bun run fmt      # Format
bun run lint     # Lint
bun test         # Test
```

See `AGENTS.md` for coding guidelines, [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the contribution workflow, and [`TESTING.md`](./TESTING.md) for the testing rules.

Good first steps: open an [issue](https://github.com/decocms/studio/issues), pick one labeled `good first issue`, or ask in [Discord](https://decocms.com/discord).

---

## Contributors

Studio is built in the open. Thanks to everyone who has shipped a commit.

<a href="https://github.com/decocms/studio/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=decocms/studio" alt="Contributors to decocms/studio" />
</a>

Maintainers — see [`MAINTAINERS.txt`](./MAINTAINERS.txt):

[@guitavano](https://github.com/guitavano) ·
[@viktormarinho](https://github.com/viktormarinho) ·
[@mcandeia](https://github.com/mcandeia) ·
[@pedrofrxncx](https://github.com/pedrofrxncx) ·
[@JonasJesus42](https://github.com/JonasJesus42) ·
[@aka-sacci-ccr](https://github.com/aka-sacci-ccr) ·
[@vibegui](https://github.com/vibegui) ·
[@tlgimenes](https://github.com/tlgimenes) ·
[@vibe-dex](https://github.com/vibe-dex) ·
[@nicacioliveira](https://github.com/nicacioliveira)

---

<div align="center">
  <sub>Made with care by the <a href="https://decocms.com">deco</a> community</sub>
</div>

## FAQ

### What is this project?

Open-source control plane for your AI agents. Connect tools, hire agents, track every token and dollar

### Key Features

| Feature | Description |
|---------|-------------|
| AI-powered | Built for AI agents with long context and tool calling |
| Open-source | Free and open source, MIT or Apache 2.0 license |
| Easy to install | Quick start with one-line installation command |
| Extensible | Support MCP servers, skills, and plugins |
| Cost-efficient | Optimized for AI token usage and cost control |

### How to install?

Visit the official documentation or GitHub repository for installation instructions.

### Is it free?

Yes, this project is free and open source. Check the LICENSE file for details.

### Where to get help?

- GitHub Issues: Report bugs and request features
- Documentation: Official docs site
- Discord/Community: Join the community chat

### License

MIT License or Apache 2.0 License - see LICENSE file for details.
