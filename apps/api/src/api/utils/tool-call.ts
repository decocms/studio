/**
 * Runs one of Studio's own tools by name and answers with an HTTP status and a
 * JSON body. The REST route (`/api/:org/tools/:toolName`) and the task board's
 * MCP app go through it, so a call is validated, checked and refused the same
 * way on both.
 */
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import { GatewayRefusalError } from "@/ai-providers/adapters/deco-ai-gateway";
import { ForbiddenError, UnauthorizedError } from "@/core/access-control";
import { ConflictError } from "@/core/conflict-error";
import { InvalidInputError } from "@/core/invalid-input-error";
import { OrgBlockedError } from "@/core/org-notice-gate";
import type { StudioContext } from "@/core/studio-context";
import { GitProviderError } from "@/git-providers/types";
import { managementContextStore, resolveToolByName } from "@/tools";
import type { RegistrableTool } from "@/tools/management-registration";
import {
  resolveThreadToolNames,
  taskRunContextStore,
} from "@/tools/task-board/task-run-context";

/** Wait reported when a rate-limited provider named none. */
const PROVIDER_RATE_LIMIT_DEFAULT_WAIT_MS = 60_000;

/**
 * The tools a thread-bound caller may list and call: the thread's surface,
 * from the key's own thread. Null for every other caller.
 */
export async function threadSurface(
  ctx: StudioContext,
): Promise<{ threadId: string; tools: RegistrableTool[] } | null> {
  const threadId = ctx.auth.boundThreadId;
  if (!threadId) return null;
  const thread = await ctx.storage.threads.get(threadId);
  const tools = resolveThreadToolNames(thread)
    .map((name) => resolveToolByName(name))
    .filter((tool) => tool !== undefined);
  return { threadId, tools };
}

export interface CallableTool {
  tool: RegistrableTool;
  /** The thread the caller's key is bound to, if any. */
  threadId?: string;
}

/** The tool by this name, or null when the caller has none. */
export async function findCallableTool(
  ctx: StudioContext,
  toolName: string,
): Promise<CallableTool | null> {
  const tool = resolveToolByName(toolName);
  const surface = await threadSurface(ctx);
  if (!tool || (surface && !surface.tools.includes(tool))) return null;
  return { tool, threadId: surface?.threadId };
}

export interface ToolAnswer {
  status: ContentfulStatusCode;
  body: Record<string, unknown>;
}

export async function callTool(
  ctx: StudioContext,
  { tool, threadId }: CallableTool,
  rawInput: unknown,
): Promise<ToolAnswer> {
  // No MCP layer to validate input — validate against the tool's schema here.
  const parsed = (tool.inputSchema as z.ZodType).safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: 400,
      body: { error: "Invalid input", issues: parsed.error.issues },
    };
  }

  try {
    // `execute` sets the tool name on ctx.access and runs the handler, whose
    // own `ctx.access.check()` enforces the permission for this tool name.
    // A thread-bound call runs in the stores the thread MCP's handlers read.
    const result = threadId
      ? await managementContextStore.run(ctx, () =>
          taskRunContextStore.run({ threadId }, () =>
            tool.execute(parsed.data, ctx),
          ),
        )
      : await tool.execute(parsed.data, ctx);
    return { status: 200, body: (result ?? {}) as Record<string, unknown> };
  } catch (error) {
    return refusal(error);
  }
}

function refusal(error: unknown): ToolAnswer {
  if (error instanceof UnauthorizedError) {
    return { status: 401, body: { error: error.message } };
  }
  if (error instanceof ConflictError) {
    return { status: 409, body: { error: error.message } };
  }
  if (error instanceof InvalidInputError) {
    return { status: 400, body: { error: error.message } };
  }
  if (error instanceof OrgBlockedError) {
    return { status: 403, body: { error: error.message, code: error.code } };
  }
  if (error instanceof ForbiddenError) {
    // Carry `code` when the refusal has one. `FeatureNotInPlanError` and
    // `AiBudgetExhaustedError` also extend ForbiddenError, so this branch
    // was stripping the very field the client reads to tell a PLAN refusal
    // from a permission error — which made the paywall, the "never retry a
    // plan refusal" rule and the whole notifyPlanRefusal path inert for
    // every gated tool. A plain ForbiddenError still has no code.
    const code = (error as { code?: unknown }).code;
    return {
      status: 403,
      body:
        typeof code === "string"
          ? { error: error.message, code }
          : { error: error.message },
    };
  }
  // A refusal the AI gateway named, not a mesh failure: keep its status
  // and its code so the client can say "plans are not enabled yet" instead
  // of showing an HTTP number inside a 500.
  if (error instanceof GatewayRefusalError) {
    return {
      status: error.status === 503 ? 503 : 403,
      body: {
        error: error.message,
        ...(error.code ? { code: error.code } : {}),
      },
    };
  }
  // The provider's budget is spent, not broken: name the wait so the
  // client neither retries into it nor polls through it.
  if (error instanceof GitProviderError && error.isRateLimited) {
    return {
      status: 429,
      body: {
        error: error.message,
        code: "provider_rate_limited",
        retryAfterMs: error.retryAfterMs ?? PROVIDER_RATE_LIMIT_DEFAULT_WAIT_MS,
      },
    };
  }
  const message = error instanceof Error ? error.message : "Tool failed";
  return { status: 500, body: { error: message } };
}
