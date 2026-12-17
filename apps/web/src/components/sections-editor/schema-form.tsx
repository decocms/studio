import { isV8Schema } from "@decocms/shared/blocks-major";
import { type ReactNode, useEffect } from "react";
import { useNewBlocksEditor } from "@/hooks/use-new-blocks-editor";
import { useStableCallback } from "@/hooks/use-stable-callback";
import { useT } from "@/i18n/use-t.ts";
import { applySchemaDefaults } from "./schema-defaults";
import type { LiveMeta, SchemaProperty } from "./resolve-schema";
import type { FieldProps } from "./fields/field-props";
import { StringField } from "./fields/string-field";
import { NumberField } from "./fields/number-field";
import { BooleanField } from "./fields/boolean-field";
import { EnumField } from "./fields/enum-field";
import { ArrayField } from "./fields/array-field";
import { ObjectField } from "./fields/object-field";
import { AnyOfField } from "./fields/any-of-field";
import {
  inlineDataBlockRefSchema,
  withInlineDataOption,
} from "./block-ref-field-utils";
import {
  fitsNamedRuleBlock,
  NamedRuleBlockFieldGate,
} from "./fields/named-rule-block-field";
import { DynamicOptionsField } from "./fields/dynamic-options-field";
import { FileField } from "./fields/file-field";
import { posterSiblingKey } from "./fields/poster-sibling";
import { ImageField } from "./fields/image-field";
import { InlineUnionField } from "./fields/inline-union-field";
import { LocationField } from "./fields/location-field";
import { MapField } from "./fields/map-field";
import { MultivariateFieldWrapper } from "./fields/multivariate-field-wrapper";
import {
  cachedResolveSchema,
  expandRecursiveSchema,
  fillDepthCappedBranches,
} from "./fields/resolved-schema-cache";
import { isSecretBlock } from "@decocms/shared/decofile";
import { isSecretField } from "./fields/secret-field";
import { SecretFieldForBackend } from "./fields/protocol-secret-field";
import { isLazyFieldSchema, unwrapLazy, wrapLazy } from "./lazy-value";
import { CopyFieldLinkButton } from "./content-link";
import {
  isEmptyFieldValue,
  RequiredFieldProvider,
} from "./fields/required-field-context";
import {
  isMultivariateArrayWrapper,
  isPageMultivariateSectionArrayField,
  isSectionMultivariateWrapperValue,
  pageMultivariateSectionListSchema,
  unwrapMultivariateArrayValue,
  wrapMultivariateArrayValue,
} from "./page-variants";
import {
  breadcrumbPathForActiveField,
  consumedBreadcrumbPrefix,
  type Crumb,
  fieldDisplayLabel,
  isArrayDrillDownField,
  prependCrumbIfAbsent,
  recordContainerOwner,
  siblingsNeedingAncestorCrumb,
  resolveActiveFieldKey,
  siblingFieldLabel,
} from "./schema-form-breadcrumb";
import {
  blockRefArrayItemSchemaFromRefs,
  inferBlockRefArrayItemSchema,
} from "./block-ref-array-inference";
import {
  ObjectFieldExpansionProvider,
  type ObjectFieldExpansionStore,
  useHasObjectFieldExpansion,
} from "./object-field-expansion";
import type { VariantMatcherOps } from "./variant-matcher-rename";

/**
 * A default of `[]` is a NEW array on every render, so anything derived from
 * it re-renders even when nothing changed. `never[]` is assignable to any
 * `T[]`, so one frozen constant serves every optional list prop in this file.
 */
const EMPTY_ARRAY: never[] = [];

/** Skip internal deco properties that shouldn't be user-editable. */
const HIDDEN_PROPS = new Set(["__resolveType", "@type"]);

/**
 * Detect whether a block-ref schema is a multivariate flag wrapper.
 *
 * Returns `true` when the schema is a single-option block-ref whose
 * wrapper has a `variants` property — i.e., it follows the
 * `MultivariateProps<T>` pattern regardless of the resolve type path.
 *
 * The check only requires `properties.variants` to exist on the wrapper
 * schema; it does NOT require the deep path `variants.items.properties.value`
 * because schema depth limits may prevent full resolution of nested types.
 */
function isMultivariateBlockRef(schema: SchemaProperty): boolean {
  if (schema.type !== "block-ref" || !schema.anyOfRefs?.length) return false;
  if (schema.anyOfRefs.length !== 1) return false;
  const wrapperSchema = schema.anyOfRefs[0]!.schema;
  // When the wrapper schema is fully resolved, check for `variants` property.
  if (wrapperSchema?.properties?.variants) return true;
  // When depth limits prevent resolution (schema undefined), fall back to
  // checking plainSchema: its presence means exactly one non-loader branch
  // existed alongside the single loader — the multivariate widget pattern.
  if (!wrapperSchema && schema.plainSchema) return true;
  return false;
}

/** Infer section array items from a page-multivariate block-ref stub (site `global`). */
function inferArrayItemsFromBlockRefSchema(
  schema: SchemaProperty,
): SchemaProperty | undefined {
  return pageMultivariateSectionListSchema(schema)?.items;
}

function arraySchemaForValue(schema: SchemaProperty): SchemaProperty | null {
  if (schema.type === "array" && schema.items) return schema;
  const inferredItems =
    schema.items ?? inferArrayItemsFromBlockRefSchema(schema);
  if (!inferredItems) return null;
  return { ...schema, type: "array", items: inferredItems };
}

// Ignores `@default`: the root form saves missing defaults first (see `RootSchemaForm`).
function emptyValueForType(type: string | undefined): unknown {
  switch (type) {
    case "string":
      return "";
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return {};
    default:
      return null;
  }
}

/**
 * A resolved block-ref value (`{ __resolveType }`) whose schema no longer
 * carries a picker branch — e.g. deco loader-backed props (`buyTogether:
 * ProductBuyTogether[]`) whose union collapsed to a bare array/object, so the
 * `anyOfRefs` block-ref path never fired. Render the referenced block's own
 * config form (via `resolveSchema` on the value's `__resolveType`) so the field
 * stays editable instead of vanishing into `ObjectField`'s null path. Returns
 * `null` when the value isn't a resolvable block ref, so callers fall through.
 */
function renderResolvedBlockRefValue(props: FieldProps): ReactNode | null {
  const { value, meta } = props;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const resolveType = (value as Record<string, unknown>).__resolveType;
  if (typeof resolveType !== "string" || !meta) return null;
  const referencedSchema = cachedResolveSchema(resolveType, meta);
  if (!referencedSchema) return null;
  return (
    <SchemaForm
      key={props.path}
      schema={referencedSchema}
      value={value}
      onChange={props.onChange}
      basePath={props.path}
      breadcrumbPath={props.breadcrumbPath}
      onBreadcrumbChange={props.onBreadcrumbChange}
      meta={meta}
      decofile={props.decofile}
      onSaveReferencedBlock={props.onSaveReferencedBlock}
      previewBaseUrl={props.previewBaseUrl}
      onAddSectionItem={props.onAddSectionItem}
      onRequestAddSection={props.onRequestAddSection}
      sandbox={props.sandbox}
    />
  );
}

export function renderField(fieldProps: FieldProps): ReactNode {
  // A prop that can read the site's tests or campaigns as a whole: the
  // editor's named-rule support decides (NamedRuleBlockFieldGate).
  if (fitsNamedRuleBlock(fieldProps.schema)) {
    return (
      <NamedRuleBlockFieldGate
        key={fieldProps.path}
        {...fieldProps}
        fallback={renderFieldBody}
      />
    );
  }
  return renderFieldBody(fieldProps);
}

function renderFieldBody(fieldProps: FieldProps): ReactNode {
  const props = {
    ...fieldProps,
    schema: expandRecursiveSchema(fieldProps.schema, fieldProps.meta),
  };
  const { schema, value } = props;

  // `Lazy<T>`: edit the `T`; the stored value is the `lazy` block around it.
  if (isLazyFieldSchema(schema)) {
    const inner = schema.properties.value;
    return renderField({
      ...props,
      schema: {
        ...inner,
        title: schema.title ?? inner.title,
        description: schema.description ?? inner.description,
      },
      value: unwrapLazy(value),
      onChange: (next) => props.onChange(wrapLazy(next)),
    });
  }

  // On v7 a short `multivariate` is a saved block's key, not variants.
  const v8 = isV8Schema(props.meta);
  if (isMultivariateArrayWrapper(value, v8)) {
    const multivariateArray = unwrapMultivariateArrayValue(value, v8);
    const arraySchema = arraySchemaForValue(schema);
    if (multivariateArray !== null && arraySchema) {
      return (
        <ArrayField
          key={props.path}
          {...props}
          schema={arraySchema}
          value={multivariateArray}
          onChange={(next) =>
            props.onChange(
              wrapMultivariateArrayValue(
                value,
                next as unknown[],
                props.meta,
                v8,
              ),
            )
          }
        />
      );
    }
  }

  if (
    Array.isArray(value) &&
    schema.type === "block-ref" &&
    isPageMultivariateSectionArrayField(schema)
  ) {
    const arraySchema = arraySchemaForValue(schema);
    if (arraySchema) {
      return (
        <ArrayField
          key={props.path}
          {...props}
          schema={arraySchema}
          value={value}
          onChange={props.onChange}
        />
      );
    }
  }

  // Block-ref schema but the actual value is already a resolved plain array
  // (not a multivariate wrapper).  The loader has been evaluated and the page
  // data holds the concrete items — render as ArrayField so users can edit
  // them directly (e.g. menuItems [{target,href,label}]).
  if (
    Array.isArray(value) &&
    !isMultivariateArrayWrapper(value, v8) &&
    schema.type === "block-ref"
  ) {
    // Prefer the real item schema from the block-ref's loader/section branches
    // (carries `titleBy`/`format`/`@image`); fall back to inferring from data.
    const items =
      blockRefArrayItemSchemaFromRefs(schema, value) ??
      inferBlockRefArrayItemSchema(value);
    if (items) {
      const arraySchema: SchemaProperty = { ...schema, type: "array", items };
      return (
        <ArrayField
          key={props.path}
          {...props}
          schema={arraySchema}
          value={value}
          onChange={props.onChange}
        />
      );
    }
  }

  // Array field whose stored value is a loader or saved-block reference.
  if (
    schema.loaderRef &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).__resolveType === "string"
  ) {
    return renderField({ ...props, schema: schema.loaderRef });
  }

  // Block-ref field (loader/section selector with anyOfRefs)
  if (
    schema.type === "block-ref" ||
    (value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof (value as Record<string, unknown>).__resolveType === "string" &&
      schema.anyOfRefs)
  ) {
    // Deco wraps widget types (ImageWidget, Message, custom types) in a
    // multivariate flag loader. When the only option is a multivariate
    // wrapper, detect the variant value type from the schema and render
    // the appropriate inner field with variant management UI.
    if (isMultivariateBlockRef(schema)) {
      const ref = schema.anyOfRefs![0]!;
      // Try to extract the variant value schema from the deep path.
      // This may be undefined when schema depth limits prevent full
      // resolution of nested types (variants.items not resolved).
      const variantValueSchema =
        ref.schema?.properties?.variants?.items?.properties?.value;
      // Determine the schema for the inner (plain) field. Priority:
      // 1. variant value schema (when fully resolved and non-circular), with
      //    the union branches its depth cap emptied taken from plainSchema
      // 2. plainSchema on the outer block-ref (non-loader branch preserved
      //    during resolution, e.g. { type: "string", format: "image-uri" })
      // 3. plainSchema on the variant value schema (circular block-ref)
      const innerSchema =
        variantValueSchema && variantValueSchema.type !== "block-ref"
          ? fillDepthCappedBranches(variantValueSchema, schema.plainSchema)
          : (schema.plainSchema ??
            variantValueSchema?.plainSchema ?? { type: "string" });
      // The prop's own @description lives on the outer union, not the widget branch.
      const innerFieldSchema: SchemaProperty = {
        ...innerSchema,
        description: innerSchema.description ?? schema.description,
      };
      const innerRenderer = (fieldProps: FieldProps) =>
        renderField({ ...fieldProps, schema: innerFieldSchema });
      return (
        <MultivariateFieldWrapper
          key={props.path}
          {...props}
          asDestination
          multivariateResolveType={ref.resolveType}
          renderInnerField={innerRenderer}
        />
      );
    }
    const inlineData = inlineDataBlockRefSchema(schema, value);
    if (inlineData) {
      return (
        <InlineUnionField key={props.path} {...props} schema={inlineData} />
      );
    }
    // For now render as object if we have properties, otherwise skip
    if (schema.anyOfRefs) {
      return (
        <AnyOfField
          key={props.path}
          {...props}
          schema={withInlineDataOption(schema)}
        />
      );
    }
    return null;
  }

  // inline-union → branch selector for plain "A or B" data unions (Location | Map)
  if (schema.type === "inline-union") {
    return <InlineUnionField key={props.path} {...props} />;
  }

  // image-uri → ImageField (preview + image-only picker)
  if (schema.format === "image-uri") {
    return <ImageField key={props.path} {...props} />;
  }
  // file-uri / video-uri → FileField (filename chip + picker, video preview)
  if (schema.format === "file-uri" || schema.format === "video-uri") {
    return <FileField key={props.path} {...props} />;
  }

  // map → MapField (Google Maps area selector encoded as "lat,lng,radius")
  if (schema.format === "map") {
    return <MapField key={props.path} {...props} />;
  }

  // dynamic-options / icon-select → DynamicOptionsField.
  // dynamic-options needs an `@options` loader; icon-select draws its list from
  // the schema enum and its previews from the site's `/sprites.svg`, so it
  // routes here even when the (now-deleted) `availableIcons` loader is absent.
  if (
    schema.format === "icon-select" ||
    (schema.format === "dynamic-options" && schema.options)
  ) {
    return <DynamicOptionsField key={props.path} {...props} />;
  }

  // location → LocationField (country → region → city cascade; Brazil gets a map)
  if (schema.format === "location") {
    return <LocationField key={props.path} {...props} />;
  }

  // Enum (including extracted const enums)
  if (schema.enum && schema.enum.length > 0) {
    return <EnumField key={props.path} {...props} />;
  }

  // anyOf without anyOfRefs (legacy path)
  if (schema.type === "anyOf") {
    return <AnyOfField key={props.path} {...props} />;
  }

  // Deco secrets (loader blocks and their `@format secret` value) must never hit a plain text input.
  if (isSecretField(schema, value)) {
    return <SecretFieldForBackend key={props.path} {...props} />;
  }

  // Resolved block-ref value whose schema lost its picker branch — see renderResolvedBlockRefValue. Skip when a format/enum widget owns the field.
  if (!schema.format && !schema.enum) {
    const blockRefForm = renderResolvedBlockRefValue(props);
    if (blockRefForm) return blockRefForm;
  }

  // Typed empty value for a missing or mis-seeded (non-object) value.
  const effectiveValue =
    value === null ||
    value === undefined ||
    (schema.type === "object" &&
      (typeof value !== "object" || Array.isArray(value)))
      ? emptyValueForType(schema.type)
      : value;

  if (effectiveValue === null || effectiveValue === undefined) return null;

  if (isSecretBlock(effectiveValue)) {
    return (
      <SecretFieldForBackend
        key={props.path}
        {...props}
        value={effectiveValue}
      />
    );
  }

  const effectiveProps = { ...props, value: effectiveValue };

  // Determine render type. A boolean/number schema wins over a mis-seeded stored value's typeof.
  const renderType: string =
    schema.type === "boolean" ||
    schema.type === "number" ||
    schema.type === "integer"
      ? schema.type
      : value === null || value === undefined
        ? (schema.type ?? typeof effectiveValue)
        : Array.isArray(effectiveValue)
          ? "array"
          : typeof effectiveValue;

  if (renderType === "array" || Array.isArray(effectiveValue)) {
    return <ArrayField key={props.path} {...effectiveProps} />;
  }

  switch (renderType) {
    case "boolean":
      return <BooleanField key={props.path} {...effectiveProps} />;
    case "number":
    case "integer":
      return <NumberField key={props.path} {...effectiveProps} />;
    case "string":
      return <StringField key={props.path} {...effectiveProps} />;
    case "object":
      if (
        effectiveValue !== null &&
        typeof effectiveValue === "object" &&
        !Array.isArray(effectiveValue)
      ) {
        return <ObjectField key={props.path} {...effectiveProps} />;
      }
      return null;
    default:
      return <StringField key={props.path} {...effectiveProps} />;
  }
}

/**
 * Render the value of a single multivariate variant (its `value` field).
 *
 * Section variants hold a full section; render it through the normal
 * block-ref/section editor (breadcrumbs + drill-down keep working). When the
 * flag's `value` type couldn't be resolved (schema depth limits), fall back to
 * resolving the concrete value's own `__resolveType`.
 */
function renderMultivariateInnerField(
  props: FieldProps,
  variantValueSchema: SchemaProperty | undefined,
): ReactNode {
  if (
    variantValueSchema &&
    (variantValueSchema.type === "block-ref" ||
      variantValueSchema.anyOfRefs ||
      variantValueSchema.properties)
  ) {
    return renderField({ ...props, schema: variantValueSchema });
  }

  const blockRefForm = renderResolvedBlockRefValue(props);
  if (blockRefForm) return blockRefForm;

  return renderField(
    variantValueSchema ? { ...props, schema: variantValueSchema } : props,
  );
}

interface SchemaFormProps {
  schema: SchemaProperty;
  value: unknown;
  onChange: (value: unknown) => void;
  /**
   * Outermost form only: whether missing `@default`s are written back through
   * `onChange` as soon as the form opens (the default). With `false` they are
   * shown, and saved with the first real change, so opening a block that
   * isn't saved yet never creates it.
   */
  persistDefaults?: boolean;
  basePath: string;
  breadcrumbPath?: Crumb[];
  onBreadcrumbChange?: (path: Crumb[]) => void;
  meta?: LiveMeta;
  decofile?: Record<string, unknown>;
  onSaveReferencedBlock?: (
    blockKey: string,
    data: Record<string, unknown>,
  ) => void;
  previewBaseUrl?: string | null;
  onAddSectionItem?: FieldProps["onAddSectionItem"];
  onRequestAddSection?: FieldProps["onRequestAddSection"];
  sandbox?: FieldProps["sandbox"];
  /**
   * Naming a variant's matcher as a global block. Supplied only on the
   * top-level (global-block) surface, where a section-multivariate flag is
   * opened directly and the form value is the whole block.
   */
  onVariantMatcherOp?: VariantMatcherOps;
  /**
   * Outermost form only: which groups are open, kept by the caller so a
   * remount of the form (a re-read of the same block) keeps them open.
   */
  expansion?: ObjectFieldExpansionStore;
  /** Outermost form only, without `expansion`: object groups open on mount (a content link's path). */
  initialExpandedPaths?: readonly string[];
}

/**
 * Render a schema-driven form. The outermost instance provides the
 * `ObjectField` expansion store so manually-expanded groups survive breadcrumb
 * drill-in/out (which unmounts sibling fields); nested instances reuse it. See
 * `object-field-expansion.tsx`. It also writes missing `@default`s back through
 * `onChange`, so the form only shows values that are saved.
 */
export function SchemaForm(props: SchemaFormProps) {
  const hasExpansionProvider = useHasObjectFieldExpansion();
  if (hasExpansionProvider) return <SchemaFormBody {...props} />;
  return <RootSchemaForm {...props} />;
}

/**
 * The value the outermost form shows: `value` with its missing `@default`s
 * filled in. With `persist` (the default) they are also written back through
 * `onChange` when the form opens, as the old admin's form did; without it they
 * reach `onChange` only with the first real change.
 */
export function useSeededFormValue(
  schema: SchemaProperty,
  value: unknown,
  onChange: (value: unknown) => void,
  meta: LiveMeta | undefined,
  persist = true,
): unknown {
  const seeded = applySchemaDefaults(schema, value, meta);
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- persists missing @defaults to the stored block when the form opens, as the old admin's form did
  useEffect(() => {
    if (persist && seeded !== value) onChange(seeded);
  }, [persist, seeded, value, onChange]);
  return seeded;
}

function RootSchemaForm(props: SchemaFormProps) {
  const { schema, value, onChange, meta, persistDefaults } = props;
  const seeded = useSeededFormValue(
    schema,
    value,
    onChange,
    meta,
    persistDefaults,
  );
  return (
    <ObjectFieldExpansionProvider
      store={props.expansion}
      initialExpanded={props.initialExpandedPaths}
    >
      <SchemaFormBody {...props} value={seeded} />
    </ObjectFieldExpansionProvider>
  );
}

function SchemaFormBody({
  schema,
  value,
  onChange,
  basePath,
  breadcrumbPath = EMPTY_ARRAY,
  onBreadcrumbChange,
  meta,
  decofile,
  onSaveReferencedBlock,
  previewBaseUrl,
  onAddSectionItem,
  onRequestAddSection,
  sandbox,
  onVariantMatcherOp,
}: SchemaFormProps) {
  const t = useT();
  // Which blocks editor renders this form, for browser tests to tell apart.
  const editor = useNewBlocksEditor() ? "new" : "classic";
  const properties = schema.properties;
  // The resolved root can itself be a single union field — a discriminated
  // block config whose props are a plain `A | B | C` union (e.g. the VTEX
  // userSegment matcher). It has no wrapping `properties`, so render it as that
  // field (a branch selector) instead of an empty form.
  if (!properties) {
    if (schema.type === "inline-union") {
      return renderField({
        schema,
        value,
        onChange,
        path: basePath,
        label: schema.title ?? "",
        breadcrumbPath,
        onBreadcrumbChange,
        meta,
        decofile,
        onSaveReferencedBlock,
        previewBaseUrl,
        onAddSectionItem,
        onRequestAddSection,
        sandbox,
      });
    }
    return null;
  }

  // A section-level multivariate flag (`website/flags/multivariate/section.ts`,
  // or v8's `multivariate` around one value, each in a `lazy` block that
  // renderField unwraps) opened directly — e.g. a saved/global block that
  // wraps a section in variants. Its schema is `{ variants: Variant<Section>[] }`, so the generic
  // object form would render `variants` as a plain "Item 1 / Item 2" array.
  // Render the variant editor (rule matcher + per-variant section form) instead.
  if (
    isSectionMultivariateWrapperValue(value, isV8Schema(meta)) &&
    properties.variants
  ) {
    const variantValueSchema = properties.variants.items?.properties?.value;
    return (
      <MultivariateFieldWrapper
        key={basePath}
        schema={schema}
        value={value}
        onChange={onChange}
        path={basePath}
        label={schema.title ?? ""}
        breadcrumbPath={breadcrumbPath}
        onBreadcrumbChange={onBreadcrumbChange}
        meta={meta}
        decofile={decofile}
        onSaveReferencedBlock={onSaveReferencedBlock}
        previewBaseUrl={previewBaseUrl}
        onAddSectionItem={onAddSectionItem}
        onRequestAddSection={onRequestAddSection}
        sandbox={sandbox}
        onVariantMatcherOp={onVariantMatcherOp}
        multivariateResolveType={value.__resolveType}
        renderInnerField={(fieldProps) =>
          renderMultivariateInnerField(fieldProps, variantValueSchema)
        }
      />
    );
  }

  const objValue =
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};

  const keys = Object.keys(properties).filter(
    (k) => !HIDDEN_PROPS.has(k) && properties[k]?.hidden !== true,
  );

  if (keys.length === 0) {
    return (
      <div className="px-3 py-6 text-center text-xs text-muted-foreground">
        {t("sectionsEditor.sectionsEditor.noEditableFields")}
      </div>
    );
  }

  return (
    <SchemaFormFields
      schema={schema}
      properties={properties}
      keys={keys}
      objValue={objValue}
      onChange={onChange}
      basePath={basePath}
      breadcrumbPath={breadcrumbPath}
      onBreadcrumbChange={onBreadcrumbChange}
      meta={meta}
      decofile={decofile}
      onSaveReferencedBlock={onSaveReferencedBlock}
      previewBaseUrl={previewBaseUrl}
      onAddSectionItem={onAddSectionItem}
      onRequestAddSection={onRequestAddSection}
      sandbox={sandbox}
      editor={editor}
    />
  );
}

/** `obj` without `key`. */
function withoutKey(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const rest = { ...obj };
  delete rest[key];
  return rest;
}

/**
 * An object's fields, one {@link SchemaFormField} each. Every field gets the
 * same change and breadcrumb handlers (stable, reading the latest value), so
 * typing into one field re-renders the fields on its path and leaves the rest
 * of a long form, its array rows included, as they were.
 */
function SchemaFormFields({
  schema,
  properties,
  keys,
  objValue,
  onChange,
  basePath,
  breadcrumbPath,
  onBreadcrumbChange,
  meta,
  decofile,
  onSaveReferencedBlock,
  previewBaseUrl,
  onAddSectionItem,
  onRequestAddSection,
  sandbox,
  editor,
}: Omit<SchemaFormProps, "value" | "breadcrumbPath"> & {
  properties: Record<string, SchemaProperty>;
  keys: string[];
  objValue: Record<string, unknown>;
  breadcrumbPath: Crumb[];
  editor: "new" | "classic";
}) {
  const requiredKeys = new Set(schema.required ?? []);

  const containerResolveType =
    typeof objValue.__resolveType === "string"
      ? objValue.__resolveType
      : undefined;

  // When more than one array/drill-down field lives in this scope, an item's
  // bare `[itemLabel]` breadcrumb is ambiguous (two label-less arrays both fall
  // back to "Item N"), so array fields keep their own label as a disambiguator.
  const hasSiblingDrillDownFields =
    keys.filter((key) => {
      const s = properties[key];
      return s != null && isArrayDrillDownField(s, objValue[key]);
    }).length > 1;

  // Object siblings whose drill trails would collide (each holds a nested
  // drill-down array). Computed once per scope, not per rendered field, so the
  // schema walk doesn't run O(keys) times on every keystroke.
  const ancestorCrumbSiblings = siblingsNeedingAncestorCrumb(
    keys,
    properties,
    objValue,
  );

  const activeKey =
    breadcrumbPath.length > 0
      ? resolveActiveFieldKey(
          keys,
          properties,
          objValue,
          breadcrumbPath,
          decofile,
          meta,
        )
      : null;
  const activeSchema = activeKey ? properties[activeKey] : null;
  const visibleKeys = activeKey && activeSchema ? [activeKey] : keys;
  const fieldBreadcrumbPath =
    activeKey && activeSchema
      ? breadcrumbPathForActiveField(
          activeKey,
          activeSchema,
          breadcrumbPath,
          siblingFieldLabel(activeKey, keys, properties),
        )
      : breadcrumbPath;
  // `breadcrumbPathForActiveField` hands the active field a breadcrumb RELATIVE
  // to itself (the crumbs it consumed are dropped from the front). The child
  // reports changes through `onBreadcrumbChange`, which writes the GLOBAL trail,
  // so we must re-prepend the crumbs we consumed — otherwise a child that
  // rebuilds the trail (e.g. ArrayField.updateItem syncing an item's label as
  // you type) drops the ancestor crumbs. That silent prefix loss is usually
  // masked by label re-matching, but breaks when a consumed crumb equals the
  // child's own crumb (e.g. an array labelled "Banner" whose only item is also
  // labelled "Banner" because its label comes from `alt`): editing the label
  // then collapses the trail and kicks you back to the list.
  const consumedPrefix = consumedBreadcrumbPrefix(
    breadcrumbPath,
    fieldBreadcrumbPath,
  );

  const updateField = useStableCallback((key: string, fieldValue: unknown) => {
    onChange(
      fieldValue === undefined
        ? withoutKey(objValue, key)
        : { ...objValue, [key]: fieldValue },
    );
  });
  const reportBreadcrumb = useStableCallback(
    onBreadcrumbChange &&
      ((next: Crumb[]) =>
        onBreadcrumbChange(
          consumedPrefix.length > 0 ? [...consumedPrefix, ...next] : next,
        )),
  );
  return (
    <div className="min-w-0 space-y-6" data-blocks-editor={editor}>
      {visibleKeys.map((key) => {
        const propSchema = properties[key];
        if (!propSchema) return null;
        const fieldPath = basePath ? `${basePath}.${key}` : key;
        const label = siblingFieldLabel(key, keys, properties);

        // When two siblings share a title (e.g. `shelfProps`/`shelfPropsOffer`,
        // both `ProductShelfProps`), a descendant drill reports a bare
        // `[itemLabel]` trail with no ancestor crumb — the resolver then can't
        // tell which sibling a shared crumb ("Free shipping") came from. In the
        // non-focused view (both rendered together, `consumedPrefix` empty)
        // prepend this field's disambiguated label so the trail identifies the
        // sibling. In the focused view `consumedPrefix` already carries it.
        const plainLabel = fieldDisplayLabel(key, propSchema);
        const collidesWithSibling =
          consumedPrefix.length === 0 &&
          keys.some((k) => {
            const other = properties[k];
            return (
              k !== key &&
              other != null &&
              fieldDisplayLabel(k, other) === plainLabel
            );
          });
        // Distinct-titled object siblings that each hold a nested drill-down
        // array (e.g. `shelfProps` / `shelfPropsOffer`, both with
        // `cardLayout.productTags`) don't collide by label, but a bare item trail
        // still resolves ambiguously across them. Stamp this field's label so the
        // trail names the right sibling. See `siblingsNeedingAncestorCrumb`.
        const needsAncestorCrumb =
          collidesWithSibling ||
          (consumedPrefix.length === 0 && ancestorCrumbSiblings.has(key));
        const isRequired = requiredKeys.has(key);
        const posterKey =
          propSchema.format === "video-uri"
            ? posterSiblingKey(key, properties)
            : null;
        return (
          <SchemaFormField
            key={fieldPath}
            fieldKey={key}
            schema={propSchema}
            value={objValue[key]}
            updateField={updateField}
            path={fieldPath}
            label={label}
            required={isRequired}
            invalid={isRequired && isEmptyFieldValue(objValue[key])}
            breadcrumbPath={fieldBreadcrumbPath}
            onBreadcrumbChange={reportBreadcrumb}
            ancestorCrumb={needsAncestorCrumb}
            hasSiblingDrillDownFields={hasSiblingDrillDownFields}
            focused={activeKey === key}
            meta={meta}
            decofile={decofile}
            onSaveReferencedBlock={onSaveReferencedBlock}
            containerResolveType={containerResolveType}
            previewBaseUrl={previewBaseUrl}
            onAddSectionItem={onAddSectionItem}
            onRequestAddSection={onRequestAddSection}
            sandbox={sandbox}
            onPosterChange={
              posterKey && isEmptyFieldValue(objValue[posterKey])
                ? (url) => updateField(posterKey, url)
                : undefined
            }
          />
        );
      })}
    </div>
  );
}

function SchemaFormField({
  fieldKey,
  updateField,
  invalid,
  ancestorCrumb,
  schema,
  value,
  path,
  label,
  required = false,
  breadcrumbPath,
  onBreadcrumbChange,
  hasSiblingDrillDownFields,
  focused,
  meta,
  decofile,
  onSaveReferencedBlock,
  containerResolveType,
  previewBaseUrl,
  onAddSectionItem,
  onRequestAddSection,
  sandbox,
  onPosterChange,
}: Omit<FieldProps, "onChange"> & {
  fieldKey: string;
  updateField: (key: string, value: unknown) => void;
  invalid: boolean;
  /** Stamp this field on its descendants' trail (see SchemaFormFields). */
  ancestorCrumb: boolean;
}) {
  // A block-ref container records ownership structurally on the item crumb (invisible, no back-through stop); object siblings keep the visible label crumb.
  const fieldOnBreadcrumbChange =
    ancestorCrumb && onBreadcrumbChange
      ? schema.type === "block-ref"
        ? (next: Crumb[]) =>
            onBreadcrumbChange(recordContainerOwner(fieldKey, next))
        : (next: Crumb[]) =>
            onBreadcrumbChange(prependCrumbIfAbsent(label, next))
      : onBreadcrumbChange;
  const field = renderField({
    schema,
    value,
    onChange: (val) => updateField(fieldKey, val),
    path,
    label,
    required,
    breadcrumbPath,
    onBreadcrumbChange: fieldOnBreadcrumbChange,
    hasSiblingDrillDownFields,
    focused,
    meta,
    decofile,
    onSaveReferencedBlock,
    containerResolveType,
    previewBaseUrl,
    onAddSectionItem,
    onRequestAddSection,
    sandbox,
    onPosterChange,
  });
  if (field === null) return null;
  // Only real object properties get the marker (see RequiredFieldProvider).
  return (
    <RequiredFieldProvider required={required} invalid={invalid}>
      {/* Addressable by path: content links reveal it, and its gutter button copies one. */}
      <div
        data-field-path={path}
        className="relative min-w-0 scroll-my-6 [&:hover:not(:has([data-field-path]:hover))>[data-field-link]]:opacity-100 [&:not(:has(>:not([data-field-link])))]:hidden"
      >
        <CopyFieldLinkButton path={path} />
        {field}
      </div>
    </RequiredFieldProvider>
  );
}
