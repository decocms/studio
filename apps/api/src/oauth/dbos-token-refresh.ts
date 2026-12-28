/**
 * Runs each OAuth token refresh as a DBOS workflow, so one grant is refreshed
 * once however many pods ask.
 *
 * The deduplication id is the grant and the version of it the caller read: a
 * second caller waits for the refresh already running, and a caller holding a
 * newer grant starts its own.
 *
 * DBOS stores inputs, outputs and errors in plain text, so no token goes
 * through it. The step reads the grant and returns one word; each caller reads
 * the grant again.
 */

import { DBOS, DBOSClient } from "@dbos-inc/dbos-sdk";
import { sleep } from "@decocms/shared/std";
import type { Pool } from "pg";
import { getDb } from "@/database";
import { OAUTH_REFRESH_QUEUE } from "@/dispatch-queue/queue-names";
import { CredentialVault } from "@/encryption/credential-vault";
import { getSettings } from "@/settings";
import { CredentialStorage } from "@/storage/credentials";
import { DownstreamTokenStorage } from "@/storage/downstream-token";
import { GitProviderAccountCredentialStorage } from "@/storage/git-provider-account-credentials";
import {
  type GrantRefresh,
  type GrantRefreshStarter,
  refreshGrant,
} from "./token-refresh";

const STORES = {
  downstream_tokens: DownstreamTokenStorage,
  git_provider_account_credentials: GitProviderAccountCredentialStorage,
  credentials: CredentialStorage,
};

/** Longer than a refresh takes: 10 s for the token request, then the write. */
const WAIT_MS = 15_000;
const POLL_MS = 200;

/** A refresh this old lost its pod. DBOS may never run it again (it recovers
 *  only its own version), and it would block its grant for good. */
const STUCK_AFTER_MS = 60_000;

async function tokenRefreshWorkflowFn(refresh: GrantRefresh) {
  return await DBOS.runStep(
    () => {
      const vault = new CredentialVault(getSettings().encryptionKey);
      const store = new STORES[refresh.table](getDb().db, vault);
      return refreshGrant(store, refresh);
    },
    { name: "refreshGrant" },
  );
}

const WORKFLOW_NAME = "tokenRefreshWorkflow";
let registered = false;

/**
 * Must run before DBOS.launch(). Guarded so HMR repeats don't re-register.
 *
 * ⚠️ Durable DBOS workflow. Changing its STEP SEQUENCE (add/remove/reorder a
 * step, or change a step's recorded I/O) requires bumping
 * DBOS_WORKFLOW_VERSION — see apps/api/src/dbos/workflow-version.ts.
 */
export function registerTokenRefreshWorkflow(): void {
  if (registered) return;
  registered = true;
  DBOS.registerWorkflow(tokenRefreshWorkflowFn, { name: WORKFLOW_NAME });
}

/**
 * The starter for `setGrantRefreshStarter`. It enqueues through a client
 * because many callers are inside a DBOS step, where `DBOS.startWorkflow` is
 * refused. The client borrows the app's pool, which the app closes.
 */
export async function createGrantRefreshStarter(
  pool: Pool,
  waitMs = WAIT_MS,
): Promise<GrantRefreshStarter> {
  const client = await DBOSClient.create({
    systemDatabaseUrl: "", // unused: the pool is already connected
    systemDatabasePool: pool,
    systemDatabaseSchemaName: "dbos",
  });

  // No `appVersion`: any pod may run it, so a deploy doesn't strand it.
  const enqueue = (refresh: GrantRefresh) =>
    client.enqueue<typeof tokenRefreshWorkflowFn>(
      {
        workflowName: WORKFLOW_NAME,
        queueName: OAUTH_REFRESH_QUEUE,
        deduplicationID: `${refresh.table}:${refresh.grantId}:${refresh.versionHash}`,
        duplicationPolicy: "return-existing",
      },
      refresh,
    );

  // Not `getResult()`: it polls forever, so a stuck refresh would leave one
  // loop behind per request.
  const run = async (refresh: GrantRefresh, deadline: number) => {
    let handle = await enqueue(refresh);
    while (Date.now() < deadline) {
      const status = await handle.getStatus();
      switch (status?.status) {
        case "ENQUEUED":
        case "PENDING":
          if (
            Date.now() - (status.dequeuedAt ?? status.createdAt) >
            STUCK_AFTER_MS
          ) {
            await client.cancelWorkflow(handle.workflowID);
          }
          break;
        case "CANCELLED":
          handle = await enqueue(refresh);
          break;
        default:
          return;
      }
      await sleep(POLL_MS);
    }
  };

  return async (refresh) => {
    const timeout = sleep(waitMs).then(() => {
      throw new Error(`no result after ${waitMs} ms`);
    });
    // The SDK retries a call for as long as it has no connection, so the loop's
    // own deadline is not enough.
    await Promise.race([run(refresh, Date.now() + waitMs), timeout]);
  };
}
