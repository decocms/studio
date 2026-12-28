import { isV8Schema } from "@decocms/shared/blocks-major";
import { getArrayItemLabel } from "./array-item-display";
import { arrayItemDisplayValue } from "./array-item-hidden";
import { expandRecursiveSchema } from "./fields/resolved-schema-cache";
import { isLazyFieldSchema, unwrapLazy } from "./lazy-value";
import {
  isMultivariateArrayWrapper,
  unwrapMultivariateArrayValue,
} from "./page-variants";
import type { LiveMeta, SchemaProperty } from "./resolve-schema";
import type { Crumb } from "./schema-form-breadcrumb";

/** What the form must do to show the field a deep link names. */
interface FieldDeepLinkTarget {
  /** The drill-down trail: one item crumb per array index on the path. */
  crumbs: Crumb[];
  /** Object groups on the path, opened instead of left collapsed. */
  expandedPaths: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Turns a field path as the form writes it (`items.0.title`, relative to the
 * section's props) into the trail and open groups that put that field on
 * screen. The crumbs are the ones `ArrayField.openItem` builds, carrying the
 * array's key so they resolve by key and index, not by label. Walks as far as
 * the schema and value allow: past a union or a block reference it stops, and
 * the reveal falls back to the deepest field it reached.
 */
export function fieldDeepLinkTarget(
  path: string,
  schema: SchemaProperty,
  value: unknown,
  meta?: LiveMeta,
): FieldDeepLinkTarget {
  const v8 = isV8Schema(meta);
  const segments = path.split(".").filter(Boolean);
  const crumbs: Crumb[] = [];
  const expandedPaths: string[] = [];
  let scope = expandRecursiveSchema(schema, meta);
  let scopeValue = value;
  let prefix = "";
  let i = 0;
  while (i < segments.length) {
    const key = segments[i]!;
    let field = scope.properties?.[key];
    if (!field) break;
    field = expandRecursiveSchema(field, meta);
    let fieldValue = asRecord(scopeValue)[key];
    if (isLazyFieldSchema(field)) {
      field = expandRecursiveSchema(field.properties.value, meta);
      fieldValue = unwrapLazy(fieldValue);
    }
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    i += 1;

    const items = isMultivariateArrayWrapper(fieldValue, v8)
      ? unwrapMultivariateArrayValue(fieldValue, v8)
      : fieldValue;
    if (Array.isArray(items) && field.items) {
      const index = Number(segments[i]);
      if (!Number.isInteger(index) || index < 0 || index >= items.length) {
        break;
      }
      const itemSchema = expandRecursiveSchema(field.items, meta);
      const item = arrayItemDisplayValue(items[index], v8);
      crumbs.push({
        label: getArrayItemLabel(item, index, itemSchema),
        itemIndex: index,
        fieldKey: key,
      });
      prefix = `${fieldPath}.${index}`;
      i += 1;
      if (itemSchema?.type !== "object" || !itemSchema.properties) break;
      scope = itemSchema;
      scopeValue = item;
      continue;
    }

    if (field.type !== "object" || !field.properties) break;
    if (i < segments.length) expandedPaths.push(fieldPath);
    scope = field;
    scopeValue = fieldValue;
    prefix = fieldPath;
  }
  return { crumbs, expandedPaths };
}

/** The attribute every form field's wrapper carries, set to its path (see `SchemaFormBody`). */
const FIELD_PATH_ATTRIBUTE = "data-field-path";

const HIGHLIGHT_CLASSES = [
  "ring-4",
  "ring-warning/40",
  "bg-warning/10",
  "rounded-md",
];
const HIGHLIGHT_MS = 2400;
const POLL_MS = 100;
const POLL_ATTEMPTS = 40;

/** The field at `path`, or the deepest of its ancestors the form shows. */
function findFieldElement(
  container: HTMLElement,
  path: string,
): HTMLElement | null {
  const segments = path.split(".");
  for (let end = segments.length; end > 0; end--) {
    const candidate = segments.slice(0, end).join(".");
    const el = container.querySelector<HTMLElement>(
      `[${FIELD_PATH_ATTRIBUTE}="${CSS.escape(candidate)}"]`,
    );
    if (el) return el;
  }
  return null;
}

/**
 * Scrolls the field a deep link names into view and outlines it for a moment.
 * Polls because the field mounts only after the drill-down renders (and lazy
 * widgets may suspend first); the first poll also lands after the form's own
 * scroll-to-top on drill depth change.
 */
export function revealField(
  getContainer: () => HTMLElement | null,
  path: string,
): void {
  let attempts = 0;
  const tick = () => {
    attempts += 1;
    const container = getContainer();
    const exact = container?.querySelector<HTMLElement>(
      `[${FIELD_PATH_ATTRIBUTE}="${CSS.escape(path)}"]`,
    );
    const el =
      exact ??
      (container && attempts >= POLL_ATTEMPTS
        ? findFieldElement(container, path)
        : null);
    if (!el) {
      if (attempts < POLL_ATTEMPTS) setTimeout(tick, POLL_MS);
      return;
    }
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add(...HIGHLIGHT_CLASSES);
    setTimeout(() => el.classList.remove(...HIGHLIGHT_CLASSES), HIGHLIGHT_MS);
  };
  setTimeout(tick, POLL_MS);
}
