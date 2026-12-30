/**
 * The other side of a conversation with Dex, for the Studio that `studio.sh up`
 * runs. It stands in for the host of the runs' sandboxes (`sandbox-api.ts` in
 * packages/sandbox), here one more daemon per conversation on this machine,
 * and for the WhatsApp worker, whose sends are printed instead of delivered.
 */

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { waitForDaemonReady } from "../../../packages/sandbox/server/daemon-client";
import { computeHandle } from "../../../packages/sandbox/server/provider/shared/handle";
import type { SandboxId } from "../../../packages/sandbox/server/provider/types";
import { CLAUDE_SONNET } from "../../../packages/shared/src/sdk/lib/claude-lineup";

const T = "/tmp/studio-test";
const REPO = resolve(import.meta.dir, "../../..");
const WEB = "http://localhost:4000";
/** An agent's command is cut after 2 minutes. */
const WAIT_MS = 100_000;
const { DATABASE_URL = "", PATH = "", QA_MODEL_KEY = "" } = process.env;
const db = new Bun.SQL(DATABASE_URL);

/**
 * Studio stores a placeholder, so the real key is in no database or file. The
 * run gets it here, in the variables its kind takes (`claude-code-env.ts`).
 */
const RUNNER = `
case $QA_MODEL_KEY in
  sk-ant-oat*) export CLAUDE_CODE_OAUTH_TOKEN=$QA_MODEL_KEY; unset ANTHROPIC_API_KEY ;;
  sk-or-*) export ANTHROPIC_API_KEY= ANTHROPIC_AUTH_TOKEN=$QA_MODEL_KEY
    export ANTHROPIC_BASE_URL=https://openrouter.ai/api CLAUDE_CODE_MODEL=${CLAUDE_SONNET.openrouter} ;;
  *) export ANTHROPIC_API_KEY=$QA_MODEL_KEY ;;
esac
unset QA_MODEL_KEY
exec bun ${REPO}/packages/harness-runner/main.ts`;

interface Box {
  workdir: string;
  daemon: { url: string; token: string };
}
const boxes = new Map<string, Promise<Box>>();

/** The image's daemon, with the skills, the runner and the CLI of this checkout. */
async function startBox(handle: string): Promise<Box> {
  const dir = `${T}/boxes/${handle}`;
  const workdir = `${dir}/app`;
  const claude = `${dir}/home/.claude`;
  const cli = `${REPO}/packages/sandbox/dist/decocms`;
  for (const path of [workdir, claude, `${dir}/bin`]) {
    mkdirSync(path, { recursive: true });
  }
  symlinkSync(`${REPO}/packages/sandbox/image/skills`, `${claude}/skills`);
  writeFileSync(
    `${dir}/bin/decocms`,
    `#!/bin/sh\nexec bun --no-env-file --config=/dev/null ${cli}/bin/decocms.js "$@"\n`,
    { mode: 0o755 },
  );
  const port = 9101 + boxes.size;
  const url = `http://127.0.0.1:${port}`;
  const token = crypto.randomUUID();
  const log = openSync(`${T}/logs/box.log`, "a");
  spawn("/opt/sandbox-daemon/daemon-go", {
    cwd: workdir,
    detached: true,
    stdio: ["ignore", log, log],
    env: {
      STUDIO_PROC: "box",
      QA_MODEL_KEY,
      PATH: `${dir}/bin:${PATH}`,
      HOME: `${dir}/home`,
      LANG: "en_US.UTF-8",
      IS_SANDBOX: "1",
      APP_ROOT: workdir,
      PROXY_PORT: `${port}`,
      DAEMON_TOKEN: token,
      DAEMON_BOOT_ID: handle,
      AUTOSAVE_DISABLED: "1",
      CLAUDE_CONFIG_DIR: claude,
      CLAUDE_CODE_PATH: "/usr/local/bin/claude",
      TMPDIR: dir,
      CLAUDE_CODE_TMPDIR: dir,
      HARNESS_RUNNER_CMD: JSON.stringify(["bash", "-c", RUNNER]),
      DECOCMS_STUDIO_PLUGIN_DIR: `${cli}/plugin`,
    },
  });
  await waitForDaemonReady(url);
  return { workdir, daemon: { url, token } };
}

type HostArgs = { id: SandboxId; handle: string };
const host: Record<string, (args: HostArgs) => object | Promise<object>> = {
  SANDBOX_ENSURE: async ({ id }) => {
    const handle = computeHandle(id);
    const box = boxes.get(handle) ?? startBox(handle);
    boxes.set(handle, box);
    return { handle, previewUrl: null, warmPoolAdopted: false, ...(await box) };
  },
  SANDBOX_STATUS: async ({ handle }) => ({
    alive: boxes.has(handle),
    daemon: (await boxes.get(handle))?.daemon ?? null,
    previewUrl: null,
    lastTermination: null,
  }),
  SANDBOX_DELETE: () => ({}),
  SANDBOX_LIFETIME: () => ({}),
  SANDBOX_CAPACITY: () => ({ schedulable: true }),
  SANDBOX_CREDENTIALS_PUSH: () => ({ stored: 0, kept: 0 }),
  SANDBOX_LIST: () => ({ sandboxes: [], pools: [] }),
};

/** What was said in every conversation, in order. */
const said: { at: Date; chat?: string; who: string; what: string }[] = [];

/** A tool of the WhatsApp worker: what it would send is kept, to be printed. */
function send(
  tool: string,
  args: { group_jid?: string; chat?: string; text?: string; image?: string },
) {
  const { group_jid, chat = group_jid, image, text } = args;
  const who = tool === "send_message" ? "Dex" : `Dex (${tool})`;
  const what = image ? `[image] ${text ?? ""}` : (text ?? JSON.stringify(args));
  if (tool !== "typing") said.push({ at: new Date(), chat, who, what });
  return { id: 1, status: "sent", message_id: crypto.randomUUID() };
}

/** Studio's API, as the test account (`cookie`) or a service (`authorization`). */
async function call(
  path: string,
  body: unknown,
  headers: Record<string, string>,
  method = "POST",
) {
  const res = await fetch(`${WEB}/api/${path}`, {
    method,
    headers: { origin: WEB, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

const made = new Map<string, unknown>();
async function once<V>(key: string, make: () => Promise<V>): Promise<V> {
  if (!made.has(key)) made.set(key, await make());
  return made.get(key) as V;
}

/** Studio starts no run without a stored key and a model (see `RUNNER`). */
async function giveModel(org: string, cookie: string) {
  const key = await call(
    `${org}/tools/AI_PROVIDER_KEY_CREATE`,
    { providerId: "anthropic", label: "Test", apiKey: crypto.randomUUID() },
    { cookie },
  );
  const smart = { keyId: key.id, modelId: CLAUDE_SONNET.anthropic };
  const models = JSON.stringify({ tiers: { smart } });
  await db`insert into organization_settings
      ("organizationId", simple_mode, "createdAt", "updatedAt")
    select id, ${models}::text::jsonb, now(), now()
    from organization where slug = ${org}
    on conflict ("organizationId") do update set simple_mode = excluded.simple_mode`;
}

/** A WhatsApp number of `org`, linked as a deployment admin links one. */
async function connect(org: string, cookie: string, kind: "bot" | "cloud") {
  const { connection, token } = await call(
    `${org}/tools/CHANNELS_CONNECTION_CREATE`,
    { source: "whatsapp", external_id: crypto.randomUUID(), kind },
    { cookie },
  );
  // The founders' is the one `CHANNELS_PROVISION_DM_CONNECTION_ID` names.
  const id: string = kind === "cloud" ? "chan_founders" : connection.id;
  await db`update channels.connections
    set id = ${id}, source_kind = ${kind}, source_linked_at = now()
    where id = ${connection.id}`;
  return { id, cookie, token: token as string };
}

/** The number of the test account's organization, where Dex is in the groups. */
const groupNumber = (org: string, cookie: string) =>
  once(org, async () => {
    await giveModel(org, cookie);
    const number = await connect(org, cookie, "bot");
    const connections = [{ connection_id: number.id, on: true }];
    const set = `${org}/tools/AUTOMATION_DEX_CHANNELS_SET`;
    await call(set, { connections }, { cookie });
    return number;
  });

/**
 * As in production, the founders' number and Dex's instructions for them are
 * of `decocms`, and Studio makes an organization for each founder's phone. The
 * test account joins it, to give it a model. Without files in `dex-startups`,
 * Dex reads production's public instructions.
 */
async function founderNumber(phone: string, cookie: string) {
  const number = await once("founders", async () => {
    const org = { name: "deco", slug: "decocms" };
    await call("auth/organization/create", org, { cookie });
    return connect(org.slug, cookie, "cloud");
  });
  const owner = { cookie: number.cookie };
  const texts = `${T}/dex-startups`;
  for (const file of existsSync(texts) ? readdirSync(texts) : []) {
    const at = `path=${encodeURIComponent(`dex-startups/${file}`)}`;
    const text = readFileSync(`${texts}/${file}`, "utf8");
    await call(`decocms/fs/home/file?${at}`, text, owner, "PUT");
    await call(`decocms/fs/home/public?${at}`, { mode: "public" }, owner);
  }
  await once(phone, async () => {
    const org = await call(
      "internal/channel-accounts/provision",
      { channel: "whatsapp", account_id: phone, account_name: "Test person" },
      // As `packages/e2e/playwright.config.ts` sets it.
      { authorization: "Bearer e2e-channels-service-token" },
    );
    await db`insert into member
        (id, "organizationId", "userId", role, "createdAt")
      select ${crypto.randomUUID()}, ${org.org_id}, m."userId", 'owner', now()
      from member m join organization o on o.id = m."organizationId"
      where o.slug = 'decocms' and m.role = 'owner'`;
    await giveModel(org.org_slug, number.cookie);
  });
  return number;
}

interface Chat {
  id: string;
  direct: boolean;
  token: string;
  /** The newest message written here, and its place in `said`. */
  message: string;
  since: number;
}

async function open(name: string, org: string, cookie: string): Promise<Chat> {
  const [, who, n = ""] = /^(group|founder)(\d{0,4})$/.exec(name) ?? [];
  if (!who) throw new Error(`Not a conversation: ${name}`);
  const direct = who === "founder";
  const phone = `5500${n.padStart(8, "0")}`;
  const id = phone + (direct ? "@s.whatsapp.net" : "@g.us");
  const { token } = direct
    ? await founderNumber(phone, cookie)
    : await groupNumber(org, cookie);
  return once(token + id, async () => {
    return { id, direct, token, message: "", since: 0 };
  });
}

/** The test person writes `text`, as the WhatsApp worker reports a message. */
async function write(chat: Chat, text: string) {
  const { id, direct, token } = chat;
  const at = new Date();
  const who = "Test person";
  const kind = direct ? "direct" : "group";
  const message = {
    id: crypto.randomUUID(),
    conversation_id: id,
    author_id: direct ? id : "5500911110000@s.whatsapp.net",
    author_name: who,
    ts: at.toISOString(),
    text,
    addressed: true,
    ...(direct && { handed_over: true }),
  };
  const events = [
    { type: "conversation.upsert", conversation: { id, kind, title: who } },
    { type: "message.upsert", message },
  ];
  const authorization = `Bearer ${token}`;
  await call("channels/ingest/events", { events }, { authorization });
  chat.message = message.id;
  chat.since = said.length;
  said.push({ at, chat: id, who, what: text });
}

/** The run that answered `message`, once it has ended. */
async function endedRun(message: string) {
  const [run] = await db`select t.id, t.status,
      (select payload->>'text' from thread_message_parts
        where thread_id = t.id and kind = 'error'
        order by persisted_at desc limit 1) as error
    from channel_segments s join threads t on t.id = s.thread_id
    where s.delivered_through_id = ${message} and s.taken_at is null
      and t.status <> 'in_progress'
      and (select role from thread_message_parts where thread_id = t.id
        order by persisted_at desc, seq desc limit 1) = 'assistant'`;
  return run;
}

/** What was said since the newest message, once Dex's run for it ends. */
async function listen(chat: Chat): Promise<string> {
  let run = await endedRun(chat.message);
  for (const end = Date.now() + WAIT_MS; !run && Date.now() < end; ) {
    await Bun.sleep(1000);
    run = await endedRun(chat.message);
  }
  const lines = said
    .slice(chat.since)
    .filter((s) => s.chat === chat.id)
    .map((s) => `${s.at.toISOString().slice(11, 19)} ${s.who}: ${s.what}\n`);
  const why = run?.status === "failed" ? `: ${run.error}` : "";
  const end = run
    ? `run ${run.status}${why} (thread ${run.id})\n`
    : `not finished: repeat it without the message to go on (log: ${T}/logs/servers.log)\n`;
  return lines.join("") + end;
}

Bun.serve({
  hostname: "127.0.0.1",
  port: 4200,
  idleTimeout: 0,
  tls: {
    cert: Bun.file(`${T}/tls/cert.pem`),
    key: Bun.file(`${T}/tls/key.pem`),
  },
  async fetch(req) {
    const [, path, org = "", name = ""] = new URL(req.url).pathname.split("/");
    if (path === "dex") {
      const chat = await open(name, org, req.headers.get("cookie") ?? "");
      const text = await req.text();
      if (text) await write(chat, text);
      if (!chat.message) throw new Error(`Nothing was written in ${name} yet`);
      return new Response(await listen(chat));
    }
    if (name === "watch") {
      return new Response('data: {"kind":"ready"}\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = await req.json();
    if (id === undefined) return new Response(null, { status: 202 });
    const answer = (result: object) =>
      Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      return answer({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "studio-test", version: "1" },
      });
    }
    const { name: tool, arguments: args } = params;
    const out = await (host[tool]?.(args) ?? send(tool, args));
    const content = [{ type: "text", text: JSON.stringify(out) }];
    return answer({ content, structuredContent: out });
  },
  error: (err) => new Response(`${err.message}\n`, { status: 500 }),
});
