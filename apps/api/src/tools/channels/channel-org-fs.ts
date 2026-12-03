/**
 * An org's filesystem for the channel jobs that run outside a request (the
 * hub forwarder and its avatar pass), where no context builds one.
 */

import type { Kysely } from "kysely";
import { getBaseUrl } from "@/core/server-constants";
import { OrgFs } from "@/file-storage/org-fs";
import { createBoundObjectStorage } from "@/object-storage/bound-object-storage";
import { DevObjectStorage } from "@/object-storage/dev-object-storage";
import { getObjectStorageS3Service } from "@/object-storage/factory";
import { OrgFsEntryStorage } from "@/storage/org-fs";
import type { Database } from "@/storage/types";

export function channelOrgFs(
  db: Kysely<Database>,
  organizationId: string,
): OrgFs {
  const s3 = getObjectStorageS3Service();
  return new OrgFs(
    s3
      ? createBoundObjectStorage(s3, organizationId)
      : new DevObjectStorage(organizationId, getBaseUrl()),
    new OrgFsEntryStorage(db),
    organizationId,
  );
}
