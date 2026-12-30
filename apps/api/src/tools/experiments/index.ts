/**
 * Experiment Tools — the experiment record and its results. Studio assigns no
 * visitor: the site does. On a Blocks v8 site that is the saved `experiments`
 * block (type `split-traffic`) of @decocms/blocks, read by its `experiment`
 * rule; on any other site, the site's own split. Results come from analytics.
 *
 * The two `*_LOCAL` tools are deprecated: they drive the frozen deco-ab-testing
 * SDK in one developer's local setup, and stay only while the v2 review screen
 * still calls them.
 */

export { EXPERIMENT_LIST } from "./list";
export { EXPERIMENT_GET } from "./get";
export { EXPERIMENT_CREATE } from "./create";
export { EXPERIMENT_SUGGEST } from "./suggest";
export { EXPERIMENT_IMPLEMENT } from "./implement";
export { EXPERIMENT_PREVIEW_SYNC_LOCAL } from "./preview-local";
export { EXPERIMENT_IMPLEMENT_LOCAL } from "./implement-local";
export { EXPERIMENT_UPDATE } from "./update";
export { EXPERIMENT_DELETE } from "./delete";
export { EXPERIMENT_RESULTS } from "./results";
