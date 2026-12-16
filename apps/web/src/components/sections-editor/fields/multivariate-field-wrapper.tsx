import { createContext, useContext, useState, type ReactNode } from "react";
import { Flag01, LayersThree01 } from "@untitledui/icons";
import { Button } from "@decocms/ui/components/button.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@decocms/ui/components/tooltip.tsx";
import { useT } from "@/i18n/use-t";
import { useNewBlocksEditor } from "@/hooks/use-new-blocks-editor";
import {
  SectionVariantList,
  type SectionVariantEntry,
} from "../section-variant-list";
import { AddVariantListButton } from "../page-variant-tabs";
import {
  extractMatcherGlobals,
  extractMatchers,
  type MatcherEntry,
} from "../matcher-picker";
import { matcherFormatter } from "../format-matcher";
import { crumbLabel } from "../schema-form-breadcrumb";
import {
  buildMatcherBlockData,
  buildMatcherBlockReference,
  getSavedMatcherBlockKey,
  isSavedMatcherBlockReference,
  readMatcherRuleFormState,
  resolveEffectiveMatcherRule,
  resolveVariantRuleLabel,
  seedMatcherRule,
} from "../matcher-rules";
import type { LiveMeta } from "../resolve-schema";
import { VariantRuleEditor } from "../variant-rule-editor";
import { VariantRenameDialog } from "../variant-rename-dialog";
import { VariantRuleSection, VariantSelect } from "../sections-editor-panels";
import { HeaderSlotPortal } from "../header-slot";
import { alwaysMatcherResolveType } from "../section-types";
import { cachedResolveSchema } from "./resolved-schema-cache";
import type { VariantMatcherOps } from "../variant-matcher-rename";
import type { NamedRulePickerProps } from "../matcher-picker";
import {
  inlineDateWindow,
  type NamedRulePick,
  namedRuleRowState,
} from "../named-rule-picker";
import { namedRuleOf } from "../named-rules";
import { useNamedRuleFieldSupport } from "../named-rule-step";
import { useBlocksSiteEditor } from "../blocks-site-editor";

// `meta` changes only on page load; `resolveType` changes only on rule picker
// selection — cache the matcher list per meta instance (WeakMap, so a stale
// meta's entries GC with it).
const matchersCache = new WeakMap<LiveMeta, MatcherEntry[]>();

function cachedExtractMatchers(meta: LiveMeta): MatcherEntry[] {
  let result = matchersCache.get(meta);
  if (!result) {
    result = extractMatchers(meta);
    matchersCache.set(meta, result);
  }
  return result;
}
import {
  appendVariant,
  deleteVariant,
  duplicateVariant,
  flattenMultivariate,
  isMultivariateWrapper,
  reorderVariant,
  selectedIndexAfterDelete,
  updateVariantRule,
  updateVariantValue,
  wrapAsMultivariate,
  type MultivariateWrapper,
} from "./media-variants";
import { duplicateVariantIndex, newVariantIndex } from "../section-variants";
import { EditorRowLink } from "../editor-list-row";
import type { FieldProps } from "./field-props";

export interface MultivariateFieldWrapperProps extends FieldProps {
  multivariateResolveType: string;
  /**
   * Set where this wrapper is one property among many: in compact layout the
   * field reads as a row you open. Classic layout keeps the inline editor.
   * The section-level call site leaves it off — there the wrapper already
   * owns the panel.
   */
  asDestination?: boolean;
  /** Render the inner field (used for both plain and variant values). */
  renderInnerField: (props: FieldProps) => ReactNode;
  /**
   * Block-store operations for naming a variant's matcher as a global block.
   * Only supplied on the top-level (global-block) surface, where the wrapper
   * value is the whole block; absent for nested fields, which hide Rename.
   */
  onVariantMatcherOp?: VariantMatcherOps;
}

/**
 * The variant a form's root variants block opens on: `index` (the one last
 * shown), or the first when `null`. `remember` hears each variant shown, so the form
 * opens on it again when it is rebuilt (a save from elsewhere).
 */
export interface RootVariantFocus {
  index: number | null;
  remember?: (index: number) => void;
}

const RootVariantFocusContext = createContext<RootVariantFocus | null>(null);

export const RootVariantFocusProvider = RootVariantFocusContext.Provider;

export function MultivariateFieldWrapper({
  multivariateResolveType,
  renderInnerField,
  asDestination,
  onVariantMatcherOp,
  ...props
}: MultivariateFieldWrapperProps) {
  const t = useT();
  const compact = useNewBlocksEditor();
  const VariantIcon = compact ? LayersThree01 : Flag01;
  const { value, onChange, meta, path, label, focused, decofile } = props;
  const v8 = useBlocksSiteEditor();
  // Rule labels: a Blocks v8 site's short built-in names; v7's as before.
  const formatMatcher = matcherFormatter(v8);
  const focusContext = useContext(RootVariantFocusContext);
  const rootFocus = path === "" ? focusContext : null;
  const [selectedIndex, setSelectedIndex] = useState(
    () => rootFocus?.index ?? 0,
  );
  // Every variant shown is told to the editor (see RootVariantFocus).
  const showVariant = (index: number) => {
    setSelectedIndex(index);
    rootFocus?.remember?.(index);
  };
  const [renameIndex, setRenameIndex] = useState<number | null>(null);
  const [renamePending, setRenamePending] = useState(false);
  const namedSupport = useNamedRuleFieldSupport();

  if (!isMultivariateWrapper(value)) {
    return (
      <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
        {renderInnerField(props)}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t(
                "sectionsEditor.multivariateFieldWrapper.addVariant",
              )}
              onClick={() => {
                onChange(
                  wrapAsMultivariate(value, multivariateResolveType, meta),
                );
                showVariant(0);
              }}
            >
              <VariantIcon size={14} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {t("sectionsEditor.multivariateFieldWrapper.addVariant")}
          </TooltipContent>
        </Tooltip>
      </div>
    );
  }

  // Closed: one row that opens the variants, so a property with variants reads
  // the same as a section with variants. The crumb is the field's own label —
  // that is what the breadcrumb resolver matches to narrow back to this field.
  if (compact && asDestination && !focused) {
    return (
      <EditorRowLink
        icon={
          <LayersThree01 className="size-4 shrink-0 text-muted-foreground" />
        }
        label={t("sectionsEditor.multivariateFieldWrapper.variantsOf", {
          label,
        })}
        onOpen={() =>
          props.onBreadcrumbChange?.([...(props.breadcrumbPath ?? []), label])
        }
      />
    );
  }

  const wrapper = value as MultivariateWrapper;
  const variants = wrapper.variants;
  const safeIndex = Math.min(selectedIndex, variants.length - 1);

  const variantEntries: SectionVariantEntry[] = variants.map((v, i) => ({
    index: i,
    label:
      resolveVariantRuleLabel(
        v.rule as Record<string, unknown> | undefined,
        decofile ?? {},
        formatMatcher,
        meta,
      ) ||
      t("sectionsEditor.multivariateFieldWrapper.variantN", {
        n: String(i + 1),
      }),
  }));

  const currentVariant = variants[safeIndex];
  const currentRule = (currentVariant?.rule ?? {}) as Record<string, unknown>;
  // Set when the rule references a saved global block; edits then route to it.
  const currentGlobalKey =
    getSavedMatcherBlockKey(currentRule, decofile ?? {}, meta) ?? undefined;
  const { resolveType: currentRt, formValue: ruleFormValue } =
    readMatcherRuleFormState(currentRule, decofile ?? {}, meta);
  const currentValue = currentVariant?.value;

  const matchers = meta ? cachedExtractMatchers(meta) : [];
  const globals = meta && decofile ? extractMatcherGlobals(meta, decofile) : [];

  const ruleSchema =
    currentRt && meta ? cachedResolveSchema(currentRt, meta) : null;

  const handleFlatten = () => {
    onChange(flattenMultivariate(wrapper));
    showVariant(0);
  };

  const handleAdd = () => {
    onChange(appendVariant(wrapper, meta, v8));
    showVariant(newVariantIndex(wrapper.variants, v8));
  };

  const handleDelete = (index: number) => {
    const next = deleteVariant(wrapper, index);
    if (!next) return;
    onChange(next);
    showVariant(
      selectedIndexAfterDelete(safeIndex, index, next.variants.length),
    );
  };

  const handleDuplicate = async (index: number) => {
    const campaign = namedSupport?.campaignForCopy(
      variants[index]?.rule as Record<string, unknown> | undefined,
    );
    if (campaign === "loading") return;
    const next = duplicateVariant(wrapper, index, v8);
    const copyIndex = duplicateVariantIndex(variants, index, v8);
    if (!campaign) onChange(next);
    else if (!(await pickNamedRule(next, copyIndex, campaign))) return;
    showVariant(copyIndex);
  };

  const handleReorder = (from: number, to: number) => {
    const next = reorderVariant(wrapper, from, to);
    onChange(next);
    if (safeIndex === from) {
      showVariant(to);
    }
  };

  const handleRuleChange = (resolveType: string) => {
    // Seed union-matcher discriminants so accepting the default branch still
    // persists a valid rule (see seedMatcherRule).
    const rule = resolveType
      ? seedMatcherRule(resolveType, meta)
      : { __resolveType: alwaysMatcherResolveType(meta) };
    onChange(updateVariantRule(wrapper, safeIndex, rule));
  };

  const handleRuleFormChange = (val: unknown) => {
    const next = val as Record<string, unknown>;
    if (currentGlobalKey) {
      const block = (decofile?.[currentGlobalKey] ?? {}) as Record<
        string,
        unknown
      >;
      const displayName =
        typeof block.name === "string" ? block.name : currentGlobalKey;
      props.onSaveReferencedBlock?.(
        currentGlobalKey,
        buildMatcherBlockData(currentRt, next, displayName),
      );
      return;
    }
    const newRule: Record<string, unknown> = currentRt
      ? { ...next, __resolveType: currentRt }
      : { ...next };
    onChange(updateVariantRule(wrapper, safeIndex, newRule));
  };

  // Raw `props.value` (unlike the narrowed `value`) casts to a plain record.
  const wrapperRecord = props.value as Record<string, unknown>;

  const handleSelectGlobal = (blockKey: string) => {
    if (onVariantMatcherOp) {
      void onVariantMatcherOp.selectGlobal(wrapperRecord, safeIndex, blockKey);
      return;
    }
    // Referencing an existing block creates nothing, so no whole-block save.
    onChange(
      updateVariantRule(
        wrapper,
        safeIndex,
        buildMatcherBlockReference(blockKey),
      ),
    );
  };

  // v8: tests and campaigns by name. Directly-opened flags save the whole
  // block with a new name's block at once (onVariantMatcherOp); a variant
  // inside a section's field saves the new name first, then the field.
  const pickNamedRule = async (
    target: MultivariateWrapper,
    index: number,
    pick: NamedRulePick,
  ): Promise<boolean> => {
    if (onVariantMatcherOp?.selectNamedRule) {
      return onVariantMatcherOp.selectNamedRule({ ...target }, index, pick);
    }
    const rule = await namedSupport?.prepare(pick);
    if (!rule) return false;
    onChange(updateVariantRule(target, index, rule));
    return true;
  };
  const handlePickNamedRule = async (pick: NamedRulePick) => {
    await pickNamedRule(wrapper, safeIndex, pick);
  };
  const named: NamedRulePickerProps | undefined =
    namedSupport && namedSupport.kinds.length > 0
      ? {
          kinds: namedSupport.kinds,
          selected: namedRuleOf(currentRule),
          campaignPrefill: inlineDateWindow(currentRule),
          onPick: handlePickNamedRule,
          ...(namedSupport.load ? { load: namedSupport.load } : {}),
          ...(namedSupport.dates ? { dates: namedSupport.dates } : {}),
        }
      : undefined;
  const namedRow = namedSupport
    ? namedRuleRowState(
        resolveEffectiveMatcherRule(
          currentRule as Record<string, unknown> | undefined,
          decofile ?? {},
          meta,
        ),
        namedSupport.kinds,
      )
    : null;

  const handleRename = async (index: number, nextName: string) => {
    if (!onVariantMatcherOp) return;
    setRenamePending(true);
    try {
      await onVariantMatcherOp.rename(wrapperRecord, index, nextName);
    } finally {
      setRenamePending(false);
      setRenameIndex(null);
    }
  };

  const handleValueChange = (nextValue: unknown) => {
    onChange(updateVariantValue(wrapper, safeIndex, nextValue));
  };

  const listKey = `${path}-${wrapper.__resolveType}`;

  /* The manage screen is a crumb, not local state, so back returns to the
     variant rather than leaving the field — the same trail a section's own
     "Variants" screen gets. The head is relative: the parent consumed the
     field's own crumb before handing the path down. */
  const variantsLabel = t("sectionsEditor.pageVariantTabs.variantsLabel");
  const relativePath = props.breadcrumbPath ?? [];
  const managing =
    relativePath.length > 0 && crumbLabel(relativePath[0]!) === variantsLabel;
  const openManage = () =>
    props.onBreadcrumbChange?.([variantsLabel, ...relativePath.slice(1)]);
  const closeManage = () => props.onBreadcrumbChange?.([]);

  // Same shape as every other level: select in the header, list behind it.
  if (compact && asDestination && focused) {
    return (
      <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-0">
        {!managing && (
          <HeaderSlotPortal>
            <VariantSelect
              variants={variantEntries}
              activeIndex={safeIndex}
              onSelect={(index) => {
                showVariant(index);
                closeManage();
              }}
              onManage={openManage}
              onRemoveAll={handleFlatten}
            />
          </HeaderSlotPortal>
        )}
        {managing ? (
          <>
            <SectionVariantList
              listKey={listKey}
              variants={variantEntries}
              selectedIndex={safeIndex}
              onSelect={(index) => {
                showVariant(index);
                closeManage();
              }}
              onDuplicate={handleDuplicate}
              onDelete={handleDelete}
              onRemoveAll={handleFlatten}
              onReorder={handleReorder}
              onAdd={handleAdd}
            />
            <VariantRuleSection>
              <VariantRuleEditor
                currentRt={currentRt}
                currentLabel={resolveVariantRuleLabel(
                  currentRule,
                  decofile ?? {},
                  formatMatcher,
                  meta,
                )}
                currentGlobalKey={currentGlobalKey}
                matchers={matchers}
                globals={globals}
                onSelect={handleRuleChange}
                onSelectGlobal={handleSelectGlobal}
                named={named}
                namedRow={namedRow}
                rule={currentRule}
                schema={ruleSchema}
                formValue={ruleFormValue}
                onChange={handleRuleFormChange}
                formKey={`${safeIndex}:${currentGlobalKey ?? currentRt}`}
                formWrapperClassName="pt-1"
                meta={meta}
                decofile={decofile}
                onSaveReferencedBlock={props.onSaveReferencedBlock}
                sandbox={props.sandbox}
              />
            </VariantRuleSection>
            <div className="px-2 pt-3">
              <AddVariantListButton onAdd={handleAdd} />
            </div>
          </>
        ) : (
          renderInnerField({
            ...props,
            value: currentValue,
            onChange: handleValueChange,
          })
        )}
      </div>
    );
  }

  return (
    <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-0">
      <SectionVariantList
        listKey={listKey}
        variants={variantEntries}
        selectedIndex={safeIndex}
        onSelect={showVariant}
        onRename={onVariantMatcherOp ? setRenameIndex : undefined}
        onDuplicate={handleDuplicate}
        onDelete={handleDelete}
        onRemoveAll={handleFlatten}
        onReorder={handleReorder}
        onAdd={handleAdd}
      />

      <div className="space-y-4 px-2 pt-3">
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">
            {t("sectionsEditor.multivariateFieldWrapper.ruleLabel")}
          </Label>
          <VariantRuleEditor
            currentRt={currentRt}
            currentLabel={resolveVariantRuleLabel(
              currentRule,
              decofile ?? {},
              formatMatcher,
              meta,
            )}
            currentGlobalKey={currentGlobalKey}
            matchers={matchers}
            globals={globals}
            onSelect={handleRuleChange}
            onSelectGlobal={handleSelectGlobal}
            named={named}
            namedRow={namedRow}
            rule={currentRule}
            schema={ruleSchema}
            formValue={ruleFormValue}
            onChange={handleRuleFormChange}
            formKey={`${safeIndex}:${currentGlobalKey ?? currentRt}`}
            formWrapperClassName="pt-1"
            meta={meta}
            decofile={decofile}
            onSaveReferencedBlock={props.onSaveReferencedBlock}
            sandbox={props.sandbox}
          />
        </div>

        {renderInnerField({
          ...props,
          value: currentValue,
          onChange: handleValueChange,
        })}
      </div>

      {renameIndex !== null && (
        <VariantRenameDialog
          open
          initialName={
            isSavedMatcherBlockReference(
              variants[renameIndex]?.rule as
                | Record<string, unknown>
                | undefined,
              decofile ?? {},
              meta,
            )
              ? resolveVariantRuleLabel(
                  variants[renameIndex]?.rule as
                    | Record<string, unknown>
                    | undefined,
                  decofile ?? {},
                  formatMatcher,
                  meta,
                )
              : ""
          }
          autoLabel={formatMatcher(
            resolveEffectiveMatcherRule(
              variants[renameIndex]?.rule as
                | Record<string, unknown>
                | undefined,
              decofile ?? {},
              meta,
            ),
          )}
          isPending={renamePending}
          onSubmit={(name) => handleRename(renameIndex, name)}
          onOpenChange={(open) => {
            if (!open && !renamePending) setRenameIndex(null);
          }}
        />
      )}
    </div>
  );
}
