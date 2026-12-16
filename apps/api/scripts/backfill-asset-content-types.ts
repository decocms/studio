/**
 * Fix the stored `Content-Type` of assets uploaded under a key with no
 * extension. Before uploads were typed from their bytes, such an object could
 * be stored as `application/octet-stream`: an SVG then downloads instead of
 * rendering and the image optimizer refuses it.
 *
 * For every object in the managed assets bucket whose key has no extension, it
 * reads the first bytes, sniffs the type (`sniff-content-type.ts`, the same
 * check uploads now go through) and, when that differs from the stored type,
 * rewrites the object's metadata in place with a self-copy. Keys never change:
 * pages reference the current URLs. Objects whose bytes prove no type are
 * reported and left alone.
 *
 * Dry run by default — prints `<key>\t<stored type> -> <new type>` per object
 * it would fix and touches nothing.
 *
 * Run (from apps/api), with AWS credentials allowed s3:ListBucket, s3:GetObject
 * and s3:PutObject on the bucket (any source the AWS SDK's default chain reads:
 * AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY[/AWS_SESSION_TOKEN] or AWS_PROFILE):
 *   bun run scripts/backfill-asset-content-types.ts [--prefix=<site>/] [--apply]
 *
 * --prefix=<p>       only keys under this prefix (a site's `<slug>/`).
 * --apply            write the fixes; without it nothing is changed.
 * --concurrency=<n>  objects processed in parallel (default 8).
 *
 * Bucket: S3_TENANT_BUCKET / S3_TENANT_REGION / S3_TENANT_ENDPOINT, with the
 * same defaults as the API's settings.
 */

import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { mapBounded } from "@decocms/shared/std";
import {
  extensionOf,
  SNIFF_BYTES,
  sniffContentType,
} from "../src/file-storage/sniff-content-type";

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

const apply = process.argv.includes("--apply");
const prefix = arg("prefix") ?? "";
const concurrency = Number(arg("concurrency") ?? 8);
const bucket = process.env.S3_TENANT_BUCKET || "new-deco-sites-assets";
const region = process.env.S3_TENANT_REGION || "us-west-2";
const endpoint = process.env.S3_TENANT_ENDPOINT || undefined;

const s3 = new S3Client({
  region,
  endpoint,
  forcePathStyle: !!endpoint,
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

async function* extensionlessKeys(): AsyncGenerator<string[]> {
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix || undefined,
        ContinuationToken: token,
      }),
    );
    yield (page.Contents ?? [])
      .map((o) => o.Key!)
      .filter((key) => !key.endsWith("/") && extensionOf(key) === "");
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

type Outcome = "fixed" | "ok" | "unknown" | "failed";

async function processKey(key: string): Promise<Outcome> {
  try {
    const head = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );
    const stored = head.ContentType ?? "(none)";
    const body = await s3.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: `bytes=0-${SNIFF_BYTES - 1}`,
      }),
    );
    const bytes = await body.Body!.transformToByteArray();
    const sniffed = sniffContentType(bytes);
    if (!sniffed) {
      console.log(`${key}\t${stored} -> (unknown, left alone)`);
      return "unknown";
    }
    if (stored.split(";")[0]!.trim().toLowerCase() === sniffed) return "ok";

    console.log(`${key}\t${stored} -> ${sniffed}`);
    if (!apply) return "fixed";
    // A self-copy with REPLACE is the only way to change S3 metadata; every
    // other header the object had is carried over.
    await s3.send(
      new CopyObjectCommand({
        Bucket: bucket,
        Key: key,
        CopySource: `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`,
        CopySourceIfMatch: head.ETag,
        MetadataDirective: "REPLACE",
        ContentType: sniffed,
        CacheControl: head.CacheControl,
        ContentDisposition: head.ContentDisposition,
        ContentEncoding: head.ContentEncoding,
        ContentLanguage: head.ContentLanguage,
        Expires: head.Expires,
        Metadata: head.Metadata,
      }),
    );
    return "fixed";
  } catch (err) {
    console.error(
      `${key}\tfailed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return "failed";
  }
}

const counts: Record<Outcome, number> = {
  fixed: 0,
  ok: 0,
  unknown: 0,
  failed: 0,
};
console.error(
  `${apply ? "Applying" : "Dry run"}: s3://${bucket}/${prefix} (extensionless keys only)`,
);
for await (const keys of extensionlessKeys()) {
  for (const outcome of await mapBounded(keys, concurrency, processKey)) {
    counts[outcome]++;
  }
}
console.error(
  `${apply ? "Fixed" : "Would fix"} ${counts.fixed}; already correct ${counts.ok}; ` +
    `unknown type ${counts.unknown}; failed ${counts.failed}.` +
    (apply ? "" : " Re-run with --apply to write."),
);
if (counts.failed > 0) process.exitCode = 1;
