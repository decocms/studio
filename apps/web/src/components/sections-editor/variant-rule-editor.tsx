import { CmsBlockBoundary } from "@/cms/block-boundary";
import { isIndexStub } from "@/cms/block-body";
import { useContentBackend } from "@/cms/use-content-backend";
import {
  MatcherPicker,
  type MatcherEntry,
  type MatcherGlobalEntry,
  type NamedRulePickerProps,
} from "./matcher-picker";
import { useEffect, useState } from "react";
import {
  missingNamedRuleWithin,
  type NamedRulePick,
  type NamedRuleRowState,
  newNameProblem,
} from "./named-rule-picker";
import { useT } from "@/i18n/use-t.ts";
import { CampaignDatesForm } from "./campaign-dates-form";
import { NamedRuleCreateForm, NamedRuleRow } from "./named-rule-step";
import { readNamedRuleBlock } from "./named-rules";
import { VariantRuleForm } from "./sections-editor-panels";
import { type LiveMeta, type SchemaProperty } from "./resolve-schema";
import type { SandboxConfig } from "./fields/field-props";

/**
 * Matcher picker + variant rule form, shared by the page-variant and
 * section-variant rule editors. Caller owns the resolveType/formValue state
 * and any surrounding chrome (label, collapse toggle, disabled overlay).
 */
function LoadedVariantRuleEditor({
  currentRt,
  currentLabel,
  currentGlobalKey,
  matchers,
  globals,
  onSelect,
  onSelectGlobal,
  schema,
  formValue,
  onChange,
  formKey,
  formWrapperClassName,
  meta,
  decofile,
  onSaveReferencedBlock,
  sandbox,
  named,
  namedRow,
  rule,
}: {
  currentRt: string;
  currentLabel: string;
  currentGlobalKey?: string;
  matchers: MatcherEntry[];
  globals: MatcherGlobalEntry[];
  onSelect: (resolveType: string) => void;
  onSelectGlobal: (blockKey: string) => void;
  schema: SchemaProperty | null;
  formValue: Record<string, unknown> | null;
  onChange: (v: unknown) => void;
  formKey: string;
  formWrapperClassName: string;
  meta?: LiveMeta;
  decofile?: Record<string, unknown>;
  onSaveReferencedBlock?: (
    blockKey: string,
    data: Record<string, unknown>,
  ) => void;
  sandbox?: SandboxConfig | null;
  /** v8: tests and campaigns by name in the picker. */
  named?: NamedRulePickerProps;
  /**
   * The rule, or the saved rule it refers to, names a test or campaign (or is an inline date): a locked row
   * replaces the free-text form, so the name only changes through the picker.
   */
  namedRow?: NamedRuleRowState | null;
  /**
   * The variant's rule as stored, so a test or campaign it names inside (a
   * `multi`, a saved rule) that isn't there is pointed out.
   */
  rule?: unknown;
}) {
  const t = useT();
  // The create form belongs to the variant and name it was opened for:
  // switching variants (this editor isn't remounted) closes it, so a pick
  // never lands on a variant the form wasn't opened from.
  const createFor = namedRow
    ? `${formKey}\u0000${namedRow.kind}\u0000${namedRow.name}`
    : null;
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [createPending, setCreatePending] = useState(false);
  if (creatingFor !== null && creatingFor !== createFor) setCreatingFor(null);
  const creating = creatingFor !== null && creatingFor === createFor;
  // On a hosted draft the tests and campaigns blocks are only the index's
  // stubs until they are loaded (a rule naming a test doesn't point at the
  // block, so opening the page doesn't load it): every name looks missing.
  // A name is said to be missing, and offered to create, only once they are
  // loaded, and the editor asks for them as soon as it would say so.
  const namesLoaded = !named?.load || named.load.ready;
  const seemsMissingWithin = named
    ? missingNamedRuleWithin(rule, named.kinds, decofile)
    : null;
  const dates = namedRow?.kind === "campaigns" ? named?.dates : undefined;
  // The dates are edited here, so the campaigns are loaded with the row.
  const needsNames =
    !!namedRow?.missing || seemsMissingWithin !== null || !!dates;
  const requestNames = named?.load?.request;
  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- loads the blocks the row reads once it would call a name missing, as a view loads what it opens (hosted-content.ts)
  useEffect(() => {
    if (needsNames && !namesLoaded) requestNames?.();
  }, [needsNames, namesLoaded, requestNames]);
  const rowMissing = !!namedRow?.missing && namesLoaded;
  // A saved rule's row already says its name is missing: said once.
  const missingWithin = namesLoaded && !rowMissing ? seemsMissingWithin : null;
  // A name the rule uses but the site doesn't have can be created right
  // here, as the picker would, when its kind takes new names.
  const rowKind =
    named && namedRow
      ? named.kinds.find((k) => k.kind === namedRow.kind)
      : undefined;
  const existingNames = rowKind ? rowKind.entries.map((e) => e.name) : [];
  const canCreate =
    !!named &&
    !!namedRow &&
    rowMissing &&
    !namedRow.inlineDate &&
    !!rowKind &&
    rowKind.state !== "conflict" &&
    newNameProblem(namedRow.name, existingNames) === null;
  const campaigns =
    dates && decofile && namesLoaded
      ? readNamedRuleBlock(decofile, "campaigns")
      : null;
  const campaignWindow =
    namedRow && campaigns?.kind === "saved"
      ? campaigns.values[namedRow.name]
      : undefined;
  const create = async (pick: NamedRulePick) => {
    if (!named) return;
    setCreatePending(true);
    try {
      await named.onPick(pick);
    } finally {
      setCreatePending(false);
    }
    setCreatingFor(null);
  };
  return (
    <>
      <MatcherPicker
        currentRt={currentRt}
        currentLabel={currentLabel}
        currentGlobalKey={currentGlobalKey}
        matchers={matchers}
        globals={globals}
        onSelect={onSelect}
        onSelectGlobal={onSelectGlobal}
        named={named}
      />
      {named && namedRow ? (
        <div className={formWrapperClassName}>
          {canCreate && creating ? (
            <div className="rounded-[var(--studio-control-radius,var(--radius-md))] border border-border/80">
              <NamedRuleCreateForm
                key={createFor ?? ""}
                kind={namedRow.kind}
                initialName={namedRow.name}
                existingNames={existingNames}
                pending={createPending}
                submitLabel={t("sectionsEditor.namedRules.create")}
                dismiss="cancel"
                onBack={() => setCreatingFor(null)}
                onSubmit={(pick) => void create(pick)}
              />
            </div>
          ) : (
            <NamedRuleRow
              kind={namedRow.kind}
              name={namedRow.name}
              summary={namedRow.summary}
              missing={rowMissing}
              conflict={namedRow.conflict}
              inlineDate={namedRow.inlineDate}
              {...(canCreate
                ? { onCreate: () => setCreatingFor(createFor) }
                : {})}
            >
              {dates && decofile && campaignWindow && (
                <CampaignDatesForm
                  key={`${createFor}\u0000${dates.copyEpoch}`}
                  idPrefix="variant-campaign"
                  name={namedRow.name}
                  window={campaignWindow}
                  decofile={decofile}
                  pending={dates.pending}
                  holdsCopy={dates.holdsCopy}
                  onSave={dates.onSave}
                />
              )}
            </NamedRuleRow>
          )}
        </div>
      ) : (
        schema &&
        formValue && (
          <div className={formWrapperClassName}>
            <VariantRuleForm
              key={formKey}
              schema={schema}
              value={formValue}
              onChange={onChange}
              meta={meta}
              decofile={decofile}
              onSaveReferencedBlock={onSaveReferencedBlock}
              sandbox={sandbox}
            />
          </div>
        )
      )}
      {missingWithin && (
        <p
          className="text-xs text-foreground"
          data-testid="named-rule-missing-within"
        >
          {missingWithin === "experiments"
            ? t("sectionsEditor.namedRulePicker.missingTestWithin")
            : t("sectionsEditor.namedRulePicker.missingCampaignWithin")}
        </p>
      )}
    </>
  );
}

function ConnectedVariantRuleEditor(
  props: Parameters<typeof LoadedVariantRuleEditor>[0] & {
    sandbox: SandboxConfig;
  },
) {
  const backend = useContentBackend(
    props.sandbox.virtualMcpId,
    props.sandbox.branch,
  );
  const key = props.currentGlobalKey;
  if (backend.kind !== "legacy" && key && isIndexStub(props.decofile?.[key])) {
    return (
      <CmsBlockBoundary
        listing={props.decofile ?? {}}
        scope={props.sandbox}
        names={[key]}
      >
        <LoadedVariantRuleEditor {...props} />
      </CmsBlockBoundary>
    );
  }
  return <LoadedVariantRuleEditor {...props} />;
}

export function VariantRuleEditor(
  props: Parameters<typeof LoadedVariantRuleEditor>[0],
) {
  return props.sandbox ? (
    <ConnectedVariantRuleEditor {...props} sandbox={props.sandbox} />
  ) : (
    <LoadedVariantRuleEditor {...props} />
  );
}
