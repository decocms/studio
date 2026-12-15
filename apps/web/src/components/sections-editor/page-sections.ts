import type { RawSection } from "./section-types";
import type { PageVariant } from "./page-variants";
import { translate } from "@/i18n/use-t";
import { isSavedBlockResolveType } from "./block-type-utils";
import type { LiveMeta } from "./resolve-schema";
import { withVariantValue } from "./variant-shape";

export type { PageVariant };

export function buildPageDataWithSections(
  decofile: Record<string, unknown>,
  pageKey: string,
  updatedSections: RawSection[],
  variantIndex: number,
  pageVariants: PageVariant[],
): Record<string, unknown> {
  const fullPageData = {
    ...(decofile[pageKey] as Record<string, unknown>),
  };

  if (pageVariants.length > 1) {
    const currentSections = fullPageData.sections as Record<string, unknown>;
    const variants = [
      ...((currentSections?.variants as Array<Record<string, unknown>>) ?? []),
    ];
    if (variants[variantIndex]) {
      variants[variantIndex] = withVariantValue(
        currentSections?.__resolveType,
        variants[variantIndex]!,
        updatedSections,
      );
    }
    fullPageData.sections = { ...currentSections, variants };
  } else {
    fullPageData.sections = updatedSections;
  }

  return fullPageData;
}

export function cloneSection(section: RawSection): RawSection {
  return structuredClone(section);
}

export function canMakeSectionReusable(section: {
  isSavedBlock?: boolean;
  isMultivariate?: boolean;
  isHidden?: boolean;
}): boolean {
  return !section.isSavedBlock && !section.isMultivariate && !section.isHidden;
}

export function suggestBlockId(label: string): string {
  // Block keys may contain spaces (see deco-block-key.ts), so keep them for a
  // readable default name — only strip characters that aren't allowed (an
  // accented letter keeps its base letter).
  const cleaned = label
    .normalize("NFD")
    .replace(/[^A-Za-z0-9_ -]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (/^[A-Za-z]/.test(cleaned)) return cleaned;
  if (cleaned) return `Block ${cleaned}`;
  return "";
}

export function validateBlockId(
  blockId: string,
  decofile: Record<string, unknown>,
  /** A saved block can't share a name with a block type (the lookup rule). */
  meta?: LiveMeta | null,
): string | null {
  const trimmed = blockId.trim();
  if (!trimmed) {
    return translate("sectionsEditor.pageSections.blockNameRequired");
  }
  if (trimmed.includes("/")) {
    return translate("sectionsEditor.pageSections.blockNameNoSlashes");
  }
  if (Object.hasOwn(decofile, trimmed)) {
    return translate("sectionsEditor.pageSections.blockNameAlreadyExists");
  }
  if (!/^[A-Za-z][A-Za-z0-9_ -]*$/.test(trimmed)) {
    return translate("sectionsEditor.pageSections.blockNameInvalidChars");
  }
  if (meta && !isSavedBlockResolveType(trimmed, meta)) {
    return translate("sectionsEditor.pageSections.blockNameIsBlockType");
  }
  return null;
}
