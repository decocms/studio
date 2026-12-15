/**
 * Where Studio publishes its OAuth client ID metadata document
 * (draft-ietf-oauth-client-id-metadata-document). Authorization servers that
 * advertise `client_id_metadata_document_supported` accept this URL as the
 * `client_id` and fetch it to learn the client's redirect URIs, so Studio can
 * connect to MCP servers that have no dynamic client registration.
 */
export const OAUTH_CLIENT_METADATA_PATH = "/api/_oauth/client-metadata.json";

/** The page that receives MCP OAuth redirects in the browser. */
export const MCP_OAUTH_CALLBACK_PATH = "/oauth/callback";

export const MCP_OAUTH_CLIENT_NAME = "@decocms/studio MCP client";
