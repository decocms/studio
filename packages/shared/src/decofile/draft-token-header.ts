/**
 * The draft grant of an editor's content read. It travels as a header because
 * the body may come from the browser's cache, with the grant of an older read.
 */
export const DRAFT_TOKEN_HEADER = "x-deco-draft-token";
