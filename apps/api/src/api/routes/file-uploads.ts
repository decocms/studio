/**
 * File upload proxy
 *
 * `POST /api/:org/file-configs/:id/upload?filename=<encoded>` accepts the
 * file bytes as the raw request body (NOT multipart) and streams them
 * through `@aws-sdk/lib-storage` `Upload` to the configured bucket using
 * the server-side decrypted credentials.
 * `?replace=<key>` overwrites that existing object in place (see `assertReplaceable`).
 * `?project=<id>` names the CMS project uploading into its site's managed
 * bucket: an image or a video may then go to the project's VTEX store first
 * (`vtex-file-manager.ts`), and the answer's `vtex` says what happened.
 * `DELETE /api/:org/vtex-media/file?project=<id>&url=<encoded>` deletes one
 * file such an upload stored. Only an explicit action of the editor calls it:
 * clearing or replacing a field never does, since other pages may use the file.
 * The object is stored with the type its bytes prove, under a key whose
 * extension matches it (see `sniff-content-type.ts`).
 *
 * Why raw body and not multipart? Hono's `c.req.formData()` materializes
 * the entire multipart body before yielding the file, which defeats the
 * point of streaming for the 100 MB cap. Accepting the file directly as
 * the POST body keeps memory bounded.
 *
 * Why `Upload` (lib-storage) and not a single `PutObjectCommand`? Upload
 * automatically switches to multipart for large files, uploads parts in
 * parallel, and survives transient part failures — none of which a
 * single-shot PutObject offers when the SDK can't replay a stream.
 */

import { ForbiddenError } from "@/core/access-control";
import { Upload } from "@aws-sdk/lib-storage";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { StudioContext } from "@/core/studio-context";
import {
  buildPublicUrl,
  buildS3Client,
  type FileConfigContext,
  FileConfigForbiddenError,
  headObjectContentType,
  resolveFileConfig,
} from "@/file-storage/file-config-s3";
import {
  MAX_UPLOAD_BYTES,
  UploadRejected,
  assertAllowed,
  assertReplaceable,
  buildObjectKey,
} from "@/file-storage/upload-policy";
import {
  filenameWithExtension,
  peekStream,
  resolveContentType,
} from "@/file-storage/sniff-content-type";
import {
  decoMediaFileName,
  deleteFromVtexFileManager,
  pickProjectVtexStore,
  uploadToVtexFileManager,
  type VtexStore,
  type VtexUploadOutcome,
  vtexMaxBytes,
  vtexSkipReason,
} from "@/file-storage/vtex-file-manager";
import { orgFlagEnabled } from "@decocms/shared/organization/schema";

type Variables = { studioContext: StudioContext };

/** The project's one VTEX store, when the project is this org's (and, given one, this site's). */
async function projectVtexStore(
  ctx: StudioContext,
  orgId: string,
  projectId: string,
  siteSlug?: string,
): Promise<VtexStore | null> {
  const project = await ctx.storage.virtualMcps.findById(projectId, orgId);
  if (
    project?.organization_id !== orgId ||
    (siteSlug !== undefined &&
      project.metadata?.siteSlug?.toLowerCase() !== siteSlug)
  ) {
    return null;
  }
  const connections = await Promise.all(
    project.connections.map((c) =>
      ctx.storage.connections.findById(c.connection_id, orgId),
    ),
  );
  return pickProjectVtexStore(connections.filter((c) => c !== null));
}

/**
 * The VTEX store an upload into `fileCfg` may go to first: only into a site's
 * managed bucket (a client's own bucket always takes its uploads), only for
 * the project of that same site, and only with the org's flag on.
 */
async function vtexStoreFor(
  ctx: StudioContext,
  orgId: string,
  projectId: string,
  fileCfg: FileConfigContext,
): Promise<VtexStore | null> {
  const siteSlug = fileCfg.info.siteSlug?.toLowerCase();
  if (fileCfg.info.credentialType !== "managed" || !siteSlug) return null;
  const settings = await ctx.storage.organizationSettings.get(orgId);
  if (!orgFlagEnabled(settings?.flags, "cms_vtex_media_upload")) return null;
  return projectVtexStore(ctx, orgId, projectId, siteSlug);
}

export const createFileUploadRoutes = () => {
  const app = new Hono<{ Variables: Variables }>();

  app.post("/file-configs/:id/upload", async (c) => {
    const ctx = c.get("studioContext");
    const userId = ctx.auth?.user?.id;
    if (!userId) {
      throw new HTTPException(401, { message: "Unauthorized" });
    }
    const orgId = ctx.organization?.id;
    if (!orgId) {
      throw new HTTPException(400, { message: "Organization required" });
    }
    try {
      // Preserve the historical upload grant without granting bucket administration.
      await ctx.access.check("FILE_OBJECT_UPLOAD", "FILE_CONFIG_UPDATE");
    } catch (error) {
      if (error instanceof ForbiddenError) {
        return c.json({ message: error.message }, 403);
      }
      throw error;
    }

    const configId = c.req.param("id");
    if (!configId) {
      throw new HTTPException(400, { message: "Missing config id" });
    }

    const filename = c.req.query("filename");
    const replaceKey = c.req.query("replace");
    if (!filename && !replaceKey) {
      throw new HTTPException(400, {
        message: "Missing `filename` or `replace` query parameter",
      });
    }

    const declaredType =
      c.req.header("content-type") || "application/octet-stream";
    const contentLengthHeader = c.req.header("content-length");
    const contentLength = contentLengthHeader
      ? Number(contentLengthHeader)
      : NaN;
    if (!Number.isFinite(contentLength) || contentLength <= 0) {
      throw new HTTPException(411, {
        message: "Content-Length required and must be a positive number",
      });
    }

    if (contentLength > MAX_UPLOAD_BYTES) {
      throw new HTTPException(413, {
        message: `File too large: ${contentLength} bytes (max ${MAX_UPLOAD_BYTES}).`,
      });
    }

    const body = c.req.raw.body;
    if (!body) {
      throw new HTTPException(400, { message: "Empty request body" });
    }

    // Counting transform: the Content-Length header check above is a
    // client claim. `Upload` from lib-storage doesn't validate the
    // stream against ContentLength, so a malicious client could lie in
    // the header and stream past the cap. Pipe through a transform that
    // tallies bytes and aborts mid-stream if we cross MAX_UPLOAD_BYTES,
    // which propagates up through `upload.done()` as a thrown error.
    let bytesRead = 0;
    let oversizeAborted = false;
    const guarded = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytesRead += chunk.byteLength;
          if (bytesRead > MAX_UPLOAD_BYTES) {
            oversizeAborted = true;
            controller.error(
              new UploadRejected(
                `File too large: stream exceeded ${MAX_UPLOAD_BYTES} bytes.`,
              ),
            );
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );

    // The stored type comes from the bytes, not the header: a browser sends
    // an empty or generic type for a file it does not recognise, and the asset
    // host serves whatever type the object was stored with.
    const peeked = await peekStream(guarded);
    const contentType = resolveContentType(declaredType, peeked.head);
    if (!contentType) {
      throw new HTTPException(400, {
        message: `File content does not match its type "${declaredType}".`,
      });
    }
    try {
      assertAllowed(contentType, contentLength);
    } catch (err) {
      if (err instanceof UploadRejected) {
        throw new HTTPException(400, { message: err.message });
      }
      throw err;
    }

    let fileCfg;
    try {
      fileCfg = await resolveFileConfig(
        ctx.storage.orgFileConfigs,
        ctx.storage.orgSites,
        configId,
        orgId,
      );
    } catch (err) {
      if (err instanceof FileConfigForbiddenError) {
        throw new HTTPException(403, { message: err.message });
      }
      throw err;
    }

    let key: string;
    if (replaceKey) {
      const existingContentType = await headObjectContentType({
        ctx: fileCfg,
        key: replaceKey,
      });
      if (existingContentType === undefined) {
        throw new HTTPException(404, { message: "File to replace not found" });
      }
      try {
        assertReplaceable({
          prefix: fileCfg.info.prefix,
          key: replaceKey,
          existingContentType,
          contentType,
        });
      } catch (err) {
        if (err instanceof UploadRejected) {
          throw new HTTPException(400, { message: err.message });
        }
        throw err;
      }
      key = replaceKey;
    } else {
      key = buildObjectKey({
        prefix: fileCfg.info.prefix,
        // The image optimizer infers the format from the key's extension.
        filename: filenameWithExtension(filename!, contentType),
      });
    }

    let s3Body: ReadableStream<Uint8Array> | Uint8Array = peeked.stream;
    let vtex: VtexUploadOutcome | undefined;
    const projectId = c.req.query("project");
    // Only media are VTEX candidates; a document goes to the bucket without a
    // `vtex` note.
    const store =
      projectId && !replaceKey && /^(image|video)\//i.test(contentType)
        ? await vtexStoreFor(ctx, orgId, projectId, fileCfg)
        : null;
    if (store) {
      vtex = vtexSkipReason(contentType, contentLength) ?? undefined;
      if (!vtex) {
        // Holds at most the cap + 1 byte (30 MB for a video): a body the
        // Content-Length understated stops there and goes on to the bucket
        // whole. The bytes stay in memory so a refusal can still save them.
        const max = vtexMaxBytes(contentType);
        const whole = await peekStream(peeked.stream, max + 1);
        s3Body = whole.stream;
        if (whole.head.byteLength > max) {
          vtex = "too_large";
        } else {
          const bytes = new Uint8Array(whole.head);
          s3Body = bytes;
          const result = await uploadToVtexFileManager(store, {
            bytes,
            filename: key.split("/").pop()!,
            contentType,
          });
          if ("url" in result) {
            return c.json({
              key: new URL(result.url).pathname.slice(1),
              publicUrl: result.url,
              contentType,
              size: bytes.byteLength,
              vtex: "uploaded" satisfies VtexUploadOutcome,
            });
          }
          vtex = result.failure;
        }
      }
    }

    const client = buildS3Client(fileCfg);

    try {
      const upload = new Upload({
        client,
        params: {
          Bucket: fileCfg.info.bucket,
          Key: key,
          Body: s3Body,
          ContentType: contentType,
          // Intentionally omit ContentLength: when the client lies in
          // the header, lib-storage doesn't enforce the stream against
          // it; relying on the counting transform above is the only
          // reliable check.
        },
        // 8 MB per part keeps part count reasonable for 100 MB uploads
        // (~13 parts) while staying well above the 5 MB S3 minimum.
        partSize: 8 * 1024 * 1024,
        queueSize: 4,
      });
      await upload.done();
    } catch (err) {
      if (oversizeAborted) {
        throw new HTTPException(413, {
          message: `File too large: stream exceeded ${MAX_UPLOAD_BYTES} bytes.`,
        });
      }
      throw new HTTPException(502, {
        message: `Upload to bucket failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }

    return c.json({
      key,
      publicUrl: buildPublicUrl(fileCfg.info, key),
      contentType,
      size: bytesRead,
      ...(vtex ? { vtex } : {}),
    });
  });

  app.delete("/vtex-media/file", async (c) => {
    const ctx = c.get("studioContext");
    if (!ctx.auth?.user?.id) {
      throw new HTTPException(401, { message: "Unauthorized" });
    }
    const orgId = ctx.organization?.id;
    if (!orgId) {
      throw new HTTPException(400, { message: "Organization required" });
    }
    try {
      await ctx.access.check("FILE_OBJECT_DELETE");
    } catch (error) {
      if (error instanceof ForbiddenError) {
        return c.json({ message: error.message }, 403);
      }
      throw error;
    }
    const projectId = c.req.query("project");
    const url = c.req.query("url");
    if (!projectId || !url) {
      throw new HTTPException(400, {
        message: "Missing `project` or `url` query parameter",
      });
    }
    // Not gated on the flag: files uploaded while it was on stay deletable.
    const store = await projectVtexStore(ctx, orgId, projectId);
    const name = store && decoMediaFileName(store, url);
    if (!store || !name) {
      throw new HTTPException(400, {
        message: "Not a file Studio uploaded to this project's VTEX store",
      });
    }
    const result = await deleteFromVtexFileManager(store, name);
    if (result === "missing_permission") {
      return c.json({ result, message: "The VTEX key was refused" }, 403);
    }
    if (result === "failed") {
      return c.json({ result, message: "VTEX did not delete the file" }, 502);
    }
    return c.json({ result });
  });

  return app;
};
