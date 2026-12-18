/**
 * Tool Definition Pattern
 *
 * Provides declarative tool creation with automatic:
 * - Type safety via Zod schemas
 * - Input/output validation
 * - Authorization checking
 * - Audit logging
 * - Distributed tracing
 */

import { SpanStatusCode } from "@opentelemetry/api";
import { z } from "zod";
import type { StudioContext } from "./studio-context";
import {
  isOrgBlocked,
  isToolAllowedWhileBlocked,
  OrgBlockedError,
} from "./org-notice-gate";
import {
  FeatureNotInPlanError,
  assertAiBudget,
  orgHasFeature,
  type PlanFeature,
} from "./plan-feature-gate";
import { recordGenericToolExecutionMetrics } from "@/monitoring/record-generic-tool-metrics";
import { isProvisionalUserId } from "@/storage/channel-account-takeover";
import { ForbiddenError } from "./access-control";

/**
 * Tools a channel account's provisional user can't call. Whoever followed a
 * link sent to the account acts as that user, the org's owner; each of
 * these would let them leave someone in the org, a way in, or a model key
 * of their choosing (the org's chats would go through it) past the person
 * who takes it over (`takeOverProvisionalUser`).
 */
const PROVISIONAL_REFUSED_TOOLS = new Set([
  "ORGANIZATION_MEMBER_ADD",
  "ORGANIZATION_MEMBER_UPDATE_ROLE",
  "ORGANIZATION_INVITE_LINK_CREATE",
  "ORGANIZATION_JOIN_REQUEST_APPROVE",
  "ORGANIZATION_DOMAIN_ADD",
  "ORGANIZATION_DOMAIN_UPDATE",
  "AI_PROVIDER_KEY_CREATE",
  "AI_PROVIDER_KEY_UPDATE",
  "AI_PROVIDER_OAUTH_EXCHANGE",
]);

// ============================================================================
// Tool Definition Types
// ============================================================================

/**
 * MCP Tool Annotations (from MCP spec 2025-11-25)
 *
 * Additional properties describing a Tool to clients.
 * NOTE: all properties are **hints** — they are not guaranteed to provide
 * a faithful description of tool behavior.
 */
export interface ToolAnnotations {
  /** A human-readable title for the tool. */
  title?: string;
  /** If true, the tool does not modify its environment. Default: false */
  readOnlyHint?: boolean;
  /** If true, the tool may perform destructive updates. Default: true */
  destructiveHint?: boolean;
  /** If true, calling repeatedly with the same args has no additional effect. Default: false */
  idempotentHint?: boolean;
  /** If true, the tool may interact with an "open world" of external entities. Default: true */
  openWorldHint?: boolean;
}

export interface ToolBinder<
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
  TName extends string = string,
> {
  name: TName;
  description: string;
  inputSchema: TInput;
  outputSchema: TOutput;
  annotations?: ToolAnnotations;
  /**
   * Static `_meta` to inject into every tool response.
   * Merged with any `_meta` already present in the handler's return value.
   * Use this to associate a UI resource URI without polluting the outputSchema.
   *
   * @example
   * ```typescript
   * _meta: { ui: { resourceUri: "ui://studio/my-widget" } }
   * ```
   */
  _meta?: Record<string, unknown>;
  /**
   * Optional summary shown to the model in place of the full result JSON.
   * Use when the UI renders the rich result and the model only needs a terse
   * confirmation. The UI still receives the full structuredContent.
   */
  modelSummary?: (result: z.infer<TOutput>) => string;
}

/**
 * What an MCP request knows about one tool call that the input does not carry.
 * Absent when a tool is called in-process.
 */
export interface ToolCallContext {
  /** Aborts when the client cancels the call or drops the connection. */
  signal?: AbortSignal;
  /** Sends an MCP progress notification; absent when the client asked for none. */
  progress?: (message: string) => Promise<void>;
  /** The client's own id for this call, when it sends one. */
  callId?: string;
}
/**
 * Tool definition structure
 */
export interface ToolDefinition<
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
  TName extends string = string,
> extends ToolBinder<TInput, TOutput, TName> {
  handler: (
    input: z.infer<TInput>,
    ctx: StudioContext,
    call?: ToolCallContext,
  ) => Promise<z.infer<TOutput>>;
  /**
   * The plan feature this tool belongs to, if any. Declaring it is the whole
   * gate — the execute wrapper below refuses the call when the org's plan does
   * not include it, so no handler has to remember a check.
   *
   * The client gates the same keys (`use-entitlements.ts`), but that only stops
   * a button. This is what stops a request.
   */
  requiresFeature?: PlanFeature;
  /**
   * Declare on a tool whose execution spends the org's AI allowance. The
   * execute wrapper refuses it once the usage bar is exhausted — the margin
   * stop the bar is otherwise only reporting.
   *
   * Orthogonal to `requiresFeature` on purpose: `cms` is in the plan and does
   * not spend, so a full bar must not touch it ("CMS keeps working, chat
   * pauses"). Inert unless STUDIO_PLANS_ENABLED, like every other gate.
   */
  requiresAiBudget?: boolean;
}

/**
 * Tool with execute wrapper
 * The execute method adds automatic validation, tracing, and latency metrics.
 * `tool.execution.*` (record-tool-execution-metrics.ts) stays connection-scoped
 * so it lines up with monitoring logs; this wrapper separately emits
 * `studio_tool.execution.*` for every in-process Studio tool call.
 */
export interface Tool<
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
  TName extends string = string,
> extends ToolDefinition<TInput, TOutput, TName> {
  execute: (
    input: z.infer<TInput>,
    ctx: StudioContext,
    call?: ToolCallContext,
  ) => Promise<z.infer<TOutput>>;
}

// ============================================================================
// defineTool Function
// ============================================================================

/**
 * Define a tool with automatic validation, authorization, and logging
 *
 * @example
 * ```typescript
 * export const MY_TOOL = defineTool({
 *   name: 'MY_TOOL',
 *   description: 'Does something useful',
 *   inputSchema: z.object({
 *     param: z.string(),
 *   }),
 *   outputSchema: z.object({
 *     result: z.string(),
 *   }),
 *   handler: async (input, ctx) => {
 *     await ctx.access.check();
 *     return { result: 'done' };
 *   },
 * });
 * ```
 */
export function defineTool<
  TInput extends z.ZodType,
  TOutput extends z.ZodType,
  TName extends string = string,
>(
  definition: ToolDefinition<TInput, TOutput, TName>,
): Tool<TInput, TOutput, TName> {
  return {
    ...definition,

    /**
     * Execute the tool with automatic:
     * - Context setup (tool name)
     * - Validation (via MCP protocol - already handled)
     * - Tracing (OpenTelemetry)
     * - Audit logging
     * - Error handling
     */
    execute: async (
      input: z.infer<TInput>,
      ctx: StudioContext,
      call?: ToolCallContext,
    ): Promise<z.infer<TOutput>> => {
      const startedAt = performance.now();
      let isError = false;
      return await ctx.timings.measure(
        `tool.${definition.name}`,
        // Start OpenTelemetry span
        async () =>
          ctx.tracer.startActiveSpan(
            `tool.${definition.name}`,
            {
              attributes: {
                "tool.name": definition.name,
                "organization.id": ctx.organization?.id ?? "system",
                "user.id":
                  ctx.auth.user?.id ?? ctx.auth.apiKey?.userId ?? "anonymous",
              },
            },
            async (span) => {
              try {
                // Set tool name for audit logging and access control
                ctx.toolName = definition.name;
                ctx.access.setToolName?.(definition.name);

                // A blocked org (see org-notice-gate) keeps only the tools its
                // members need to read the notice and settle it. Allowlisted
                // tools skip the lookup entirely.
                const organizationId = ctx.organization?.id;
                if (
                  organizationId &&
                  !isToolAllowedWhileBlocked(definition.name) &&
                  (await isOrgBlocked(ctx.db, organizationId))
                ) {
                  throw new OrgBlockedError(
                    `This organization is blocked: ${definition.name} is unavailable until the block is resolved`,
                  );
                }

                const actorId = ctx.auth.user?.id ?? ctx.auth.apiKey?.userId;
                if (
                  PROVISIONAL_REFUSED_TOOLS.has(definition.name) &&
                  actorId &&
                  (await isProvisionalUserId(ctx.db, actorId))
                ) {
                  throw new ForbiddenError(
                    `${definition.name} needs a Studio account of your own`,
                  );
                }

                // A gated tool with no resolvable org runs UNGATED below, and
                // silently. Harmless today — all five declared tools call
                // `requireOrganization` in their own handler and throw there —
                // but that is a coincidence, not a guarantee: the first gated
                // tool that tolerates a missing org is silently ungated. Say
                // so, once per call, rather than leaving it invisible.
                if (
                  (definition.requiresFeature || definition.requiresAiBudget) &&
                  !organizationId
                ) {
                  console.warn(
                    `[Plans] ${definition.name} declares a plan gate but no organization is in scope — running UNGATED`,
                  );
                }

                // The org's plan has to include this tool's feature. Fails
                // OPEN when the gateway has no answer at all — see
                // plan-feature-gate.
                if (
                  definition.requiresFeature &&
                  organizationId &&
                  !(await orgHasFeature(
                    ctx,
                    organizationId,
                    definition.requiresFeature,
                  ))
                ) {
                  throw new FeatureNotInPlanError(
                    `${definition.name} needs the ${definition.requiresFeature} feature, which this organization's plan does not include`,
                    definition.requiresFeature,
                  );
                }

                // …and it has to have AI allowance left, when it spends it.
                if (definition.requiresAiBudget && organizationId) {
                  await assertAiBudget(ctx, organizationId, definition.name);
                }

                // MCP protocol already validated input against JSON Schema
                // We trust the validation and execute the handler directly
                const output = await definition.handler(input, ctx, call);

                // Mark span as successful
                span.setStatus({ code: SpanStatusCode.OK });

                return output;
              } catch (error) {
                isError = true;

                // Mark span as error
                span.setStatus({
                  code: SpanStatusCode.ERROR,
                  message: (error as Error).message,
                });
                span.recordException(error as Error);

                throw error;
              } finally {
                recordGenericToolExecutionMetrics({
                  ctx,
                  toolName: definition.name,
                  organizationId: ctx.organization?.id ?? "system",
                  durationMs: performance.now() - startedAt,
                  isError,
                });
                span.end();
              }
            },
          ),
      );
    },
  };
}
