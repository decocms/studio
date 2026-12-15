import { describe, expect, it } from "bun:test";
import { composeSandboxRef, computeHandle } from "@decocms/sandbox/provider";
import { runAccessFor, type RunAccess } from "./run-access";
import { sandboxRunScope } from "./run-sandbox-scope";

const THREAD = "thrd_1";
const host = { id: "org_example", slug: "example", fs: "write" as const };
const scoped = (conversations?: string[]): RunAccess => ({
  host,
  orgs: [host],
  conversations: { conversations, canSend: true },
});

/** The sandbox a run lands on, as `provisionSandbox` keys it. */
const handle = (access: RunAccess, threadId = THREAD) => {
  const scope = sandboxRunScope(access, threadId);
  return computeHandle({
    userId: "user_1",
    projectRef: composeSandboxRef({
      orgId: host.id,
      virtualMcpId: "vir_1",
      branch: "ephemeral",
      ...(scope ? { scope: scope.key } : {}),
    }),
  });
};

describe("sandboxRunScope", () => {
  it("is undefined for a run with no conversation scope, so its sandbox key is today's", () => {
    const access = runAccessFor({
      organization: { id: host.id },
      runClass: undefined,
      threadId: THREAD,
      includeSameLabel: false,
    });
    expect(sandboxRunScope(access, THREAD)).toBeUndefined();
    expect(handle(access)).toBe(
      computeHandle({
        userId: "user_1",
        projectRef: `agent:${host.id}:vir_1:ephemeral`,
      }),
    );
  });

  it("gives each conversation, and each thread, its own sandbox apart from the unscoped one", () => {
    const unscoped = handle({ host, orgs: [host] });
    const one = handle(scoped(["conn_a:conv_1"]));
    const other = handle(scoped(["conn_a:conv_2"]));
    const otherThread = handle(scoped(["conn_a:conv_1"]), "thrd_2");
    expect(new Set([unscoped, one, other, otherThread]).size).toBe(4);
  });

  it("keys the same scope the same way, whatever the order or repeats", () => {
    expect(handle(scoped(["conn_a:conv_1", "conn_b:conv_9"]))).toBe(
      handle(scoped(["conn_b:conv_9", "conn_a:conv_1", "conn_a:conv_1"])),
    );
  });

  it("parses the conversations, keeping a ':' inside the conversation id", () => {
    expect(
      sandboxRunScope(scoped(["conn_a:spaces:AAA", "bad", ":x"]), THREAD),
    ).toEqual({
      key: expect.stringMatching(/^run-[0-9a-f]{16}$/),
      conversations: [{ connectionId: "conn_a", conversationId: "spaces:AAA" }],
      threadId: THREAD,
    });
  });

  it("still scopes a run whose scope names no conversation: it reaches none", () => {
    const scope = sandboxRunScope(scoped(undefined), THREAD);
    expect(scope?.conversations).toEqual([]);
    expect(handle(scoped(undefined))).not.toBe(handle({ host, orgs: [host] }));
  });
});
