/**
 * Studio's OAuth endpoints, newest first. Studio moved them from
 * `/api/auth/mcp/*` to `/api/auth/oauth2/*` with its Better Auth 1.7
 * upgrade; a self-hosted Studio released before that answers only the old
 * paths, and a 404 on the new one means exactly that.
 */
export const STUDIO_OAUTH_PATHS = {
  register: ["/api/auth/oauth2/register", "/api/auth/mcp/register"],
  token: ["/api/auth/oauth2/token", "/api/auth/mcp/token"],
} as const;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** POSTs to the first of `paths` this Studio serves. */
export async function postToStudioOAuth(
  fetchImpl: FetchLike,
  target: string,
  paths: readonly string[],
  init: RequestInit,
): Promise<Response> {
  let res: Response | undefined;
  for (const path of paths) {
    res = await fetchImpl(`${target}${path}`, init);
    if (res.status !== 404) return res;
  }
  if (!res) throw new Error("No OAuth endpoint to call");
  return res;
}
