/* eslint-disable ban-memoization/ban-memoization */
import { marked, type Token } from "marked";
import React, {
  createContext,
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
} from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkFileReferences } from "./remark-file-references";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { Button } from "@decocms/ui/components/button.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useCopy } from "@decocms/ui/hooks/use-copy.ts";
import {
  markdownComponents as sharedMarkdownComponents,
  markdownLinkClassName,
} from "@decocms/ui/components/markdown.tsx";
import { Check, Copy01, File06 } from "@untitledui/icons";
import { ImageLightbox } from "./image-lightbox.tsx";
import { groupImageRuns } from "./markdown-image-runs.ts";
import { resolveOrgFileBrowsePath } from "./org-file-ref.ts";
import { OrgFileOpenContext } from "./org-file-open-context.tsx";
import { parsePermissionRequestHref } from "./permission-request-card/parse-href.ts";
import { PermissionRequestCard } from "./permission-request-card/permission-request-card.tsx";
import { fsUrl } from "@/hooks/use-org-fs.ts";
import { useT } from "@/i18n/use-t.ts";
import {
  MENTION_HREF_PREFIX,
  mentionIdFromHref,
} from "@decocms/shared/mentions";
import { mentionChipClassName } from "@/components/markdown-editor/mention-chip";
import { AttachmentChip } from "@/components/markdown-editor/attachment-chip";
import { isEditorFileUrl } from "@/components/markdown-editor/uploads";
// @ts-ignore - correct
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism/index.js";

interface LazyHighlighterProps {
  language: string;
  content: string;
  fillHeight?: boolean;
}

function LazyHighlighter({
  language,
  content,
  fillHeight = false,
}: LazyHighlighterProps) {
  return (
    <SyntaxHighlighter
      language={language || "text"}
      style={oneDark}
      customStyle={{
        margin: 0,
        padding: "1rem",
        fontSize: "0.8rem",
        borderRadius: "0.5rem",
        background: "#282c34",
        position: "relative",
        overflowX: "hidden",
        overflowY: "visible",
        width: "100%",
        maxWidth: "100%",
        display: "block",
        wordBreak: "break-word",
        overflowWrap: "break-word",
        height: fillHeight ? "100%" : undefined,
        minHeight: fillHeight ? "100%" : undefined,
      }}
      codeTagProps={{
        className: "font-mono",
        style: {
          wordBreak: "break-word",
          overflowWrap: "break-word",
          whiteSpace: "pre-wrap",
        },
      }}
      wrapLongLines
    >
      {content}
    </SyntaxHighlighter>
  );
}

function Table(props: React.HTMLAttributes<HTMLTableElement>) {
  const t = useT();
  const tableRef = useRef<HTMLTableElement>(null);
  const { handleCopy, copied } = useCopy();

  const tableToCsv = useCallback((table: HTMLTableElement | null): string => {
    if (!table) return "";
    const rows = Array.from(table.querySelectorAll("tr"));
    return rows
      .map((row) =>
        Array.from(row.querySelectorAll("th,td"))
          .map((cell) => {
            let text = cell.textContent || "";
            text = text.replace(/"/g, '""');
            if (text.search(/([",\n])/g) >= 0) {
              text = `"${text}"`;
            }
            return text;
          })
          .join(","),
      )
      .join("\n");
  }, []);

  const handleCopyCsv = useCallback(async () => {
    const csv = tableToCsv(tableRef.current);
    await handleCopy(csv);
  }, [tableToCsv, handleCopy]);

  return (
    <>
      <div className="flex justify-end items-center">
        <Button
          variant="ghost"
          onClick={handleCopyCsv}
          aria-label={t("chat.markdown.copyAsCSV")}
          className="text-muted-foreground hover:text-foreground h-6 text-2xs"
          type="button"
        >
          {t("chat.markdown.copyAsCSV")}
          {copied ? <Check size={12} /> : <Copy01 size={12} />}
        </Button>
      </div>
      <div className="overflow-x-auto mb-4 rounded-lg border border-border">
        <table
          ref={tableRef}
          {...props}
          className="min-w-full border-collapse text-sm"
        >
          {props.children}
        </table>
      </div>
    </>
  );
}

function MarkdownImage(props: React.ImgHTMLAttributes<HTMLImageElement>) {
  const t = useT();
  const ctx = useContext(OrgFileOpenContext);
  const { alt, ...rest } = props;
  // An agent's image in its sandbox (`/app/org/output/x.png`) is read from
  // the org filesystem; the browser can't load the sandbox path.
  const browsePath =
    ctx?.orgSlug && typeof props.src === "string"
      ? resolveOrgFileBrowsePath(props.src, ctx.orgSlug, ctx.threadId)
      : null;
  const [volume, ...path] = browsePath?.split("/") ?? [];
  const src =
    ctx?.orgSlug && volume
      ? fsUrl(ctx.orgSlug, volume, "read", { path: path.join("/") })
      : props.src;
  if (!src) return <img {...props} />;
  const resolvedAlt = alt || t("chat.markdown.image");
  return (
    <ImageLightbox src={src} alt={resolvedAlt}>
      <img
        {...rest}
        src={src}
        alt={resolvedAlt}
        className="max-w-full rounded-lg border border-border hover:border-foreground/20 transition-colors"
      />
    </ImageLightbox>
  );
}

// No rehype-raw: it would render embedded raw HTML unsanitized (XSS).
const remarkPluginsMemo = [remarkGfm];

// Extend shared markdown components with chat-specific overrides (table with CSV
// copy, image lightbox, clickable org-file references).
const markdownComponents = {
  ...sharedMarkdownComponents,
  code: (props: MdProps) => <MarkdownCode {...props} />,
  a: (props: MdProps) => <MarkdownAnchor {...props} />,
  table: (props: React.HTMLAttributes<HTMLTableElement>) => (
    <Table {...props} />
  ),
  img: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    <MarkdownImage {...props} />
  ),
} as typeof sharedMarkdownComponents;

// ── Streaming word fade-in ───────────────────────────────────────────────────
// Splits a text run into per-word spans that fade in once on mount. Keys are
// the word INDEX: streaming only ever appends, so settled words keep their key
// (React updates them in place → the CSS fade never re-runs) and only new
// trailing words mount and animate. `memo` keeps unchanged runs from
// re-rendering. This index-keyed leaf is the whole trick — it's what an earlier
// rehype-plugin attempt lacked, which made entire blocks re-fade.
const WORD_SPLIT = /(\s+)/;
const AnimatedText = memo(function AnimatedText({ text }: { text: string }) {
  const tokens = useMemo(
    () => text.split(WORD_SPLIT).filter((t) => t.length > 0),
    [text],
  );
  return (
    <>
      {tokens.map((tok, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: stable for append-only streaming
        <span key={i} className="stream-word">
          {tok}
        </span>
      ))}
    </>
  );
});
AnimatedText.displayName = "AnimatedText";

// Wrap string children in the per-word animator; pass elements through so they
// animate via their own (animated) component override.
const animateText = (children: React.ReactNode): React.ReactNode =>
  React.Children.map(children, (child) =>
    typeof child === "string" ? <AnimatedText text={child} /> : child,
  );

type MdProps = {
  node?: unknown;
  children?: React.ReactNode;
} & Record<string, unknown>;

// Inline-code styling, mirrored from the shared design-system `code` override.
const INLINE_CODE_CLASS =
  "px-1 py-0.5 bg-background border border-border rounded text-sm font-mono break-all";

// Inline code that names an org file becomes a clickable chip; everything else
// keeps the plain code styling. Block code (rendered via `pre > code`, and the
// fenced blocks MemoizedMarkdown pre-splits) is never linkified. The chip is
// clickable ONLY under an OrgFileOpenProvider (the chat shell) — elsewhere the
// nav can't resolve, so it stays plain rather than a dead click.
function MarkdownCode({ node: _n, className, children, ...p }: MdProps) {
  const t = useT();
  const ctx = useContext(OrgFileOpenContext);
  const isBlock =
    typeof className === "string" && className.includes("language-");
  const text = typeof children === "string" ? children : null;
  const browsePath =
    ctx && !isBlock && text
      ? resolveOrgFileBrowsePath(text, ctx.orgSlug, ctx.threadId)
      : null;
  if (!ctx || !browsePath) {
    return (
      <code className={INLINE_CODE_CLASS} {...p}>
        {children}
      </code>
    );
  }
  return (
    <button
      type="button"
      onClick={() => ctx.open(browsePath)}
      className={cn(
        INLINE_CODE_CLASS,
        "text-primary-dark hover:underline cursor-pointer",
      )}
      title={t("chat.markdown.openFile")}
    >
      {children}
    </button>
  );
}

/** Whether permission request links render as their inline card. */
const PermissionRequestCardsContext = createContext(false);

// Markdown links whose href is an org file path open the in-chat preview;
// all other links keep their external-tab behavior. `animate` routes the label
// through the streaming word-fade animator. Like MarkdownCode, the in-chat
// preview is wired only under an OrgFileOpenProvider.
function MarkdownAnchor({
  node: _n,
  children,
  animate,
  ...p
}: MdProps & { animate?: boolean }) {
  const ctx = useContext(OrgFileOpenContext);
  const permissionRequestCards = useContext(PermissionRequestCardsContext);
  const href = typeof p.href === "string" ? p.href : undefined;
  const browsePath =
    ctx && href
      ? resolveOrgFileBrowsePath(href, ctx.orgSlug, ctx.threadId)
      : null;
  const label = animate ? animateText(children) : children;
  // A mention is a link only so the body stays plain markdown — it doesn't
  // navigate anywhere, so it must not render as something you can click.
  const mentionId = href ? mentionIdFromHref(href) : null;
  if (mentionId) {
    return <span className={cn(mentionChipClassName(mentionId))}>{label}</span>;
  }
  // An editor upload reads as the chip it was when attached, not a bare link.
  if (href && isEditorFileUrl(href)) {
    return (
      <AttachmentChip
        href={href}
        name={typeof children === "string" ? children : ""}
      />
    );
  }
  if (ctx && browsePath) {
    return (
      <button
        type="button"
        onClick={() => ctx.open(browsePath)}
        className={cn(
          INLINE_CODE_CLASS,
          "inline-flex items-center gap-1 text-primary-dark hover:underline cursor-pointer align-baseline",
        )}
      >
        <File06 size={14} aria-hidden="true" className="shrink-0" />
        {label}
      </button>
    );
  }
  const link = (
    <a
      {...p}
      target="_blank"
      rel="noopener noreferrer"
      className={markdownLinkClassName}
    >
      {label}
    </a>
  );
  // Not while streaming: a half-written link would fetch a truncated id.
  const permissionRequest =
    permissionRequestCards && !animate && href
      ? parsePermissionRequestHref(href)
      : null;
  if (href && permissionRequest) {
    return (
      <PermissionRequestCard
        org={permissionRequest.org}
        id={permissionRequest.id}
        href={href}
        fallback={link}
      />
    );
  }
  return link;
}

// Same design-system styling as `markdownComponents`, but text-bearing elements
// route their text through `animateText`. Used only while a message streams.
const animatedComponents = {
  ...markdownComponents,
  h1: ({ node: _n, children, ...p }: MdProps) => (
    <h1 {...p} className="text-2xl font-semibold mt-6 mb-3 first:mt-0">
      {animateText(children)}
    </h1>
  ),
  h2: ({ node: _n, children, ...p }: MdProps) => (
    <h2 {...p} className="text-xl font-semibold mt-5 mb-2 first:mt-0">
      {animateText(children)}
    </h2>
  ),
  h3: ({ node: _n, children, ...p }: MdProps) => (
    <h3 {...p} className="text-lg font-semibold mt-4 mb-2 first:mt-0">
      {animateText(children)}
    </h3>
  ),
  h4: ({ node: _n, children, ...p }: MdProps) => (
    <h4 {...p} className="text-base font-semibold mt-3 mb-1 first:mt-0">
      {animateText(children)}
    </h4>
  ),
  p: ({ node: _n, children, ...p }: MdProps) => (
    <p {...p} className="leading-relaxed text-sm mb-2 last:mb-0">
      {animateText(children)}
    </p>
  ),
  strong: ({ node: _n, children, ...p }: MdProps) => (
    <strong {...p} className="font-semibold">
      {animateText(children)}
    </strong>
  ),
  em: ({ node: _n, children, ...p }: MdProps) => (
    <em {...p} className="italic">
      {animateText(children)}
    </em>
  ),
  li: ({ node: _n, children, ...p }: MdProps) => (
    <li {...p} className="leading-relaxed text-sm">
      {animateText(children)}
    </li>
  ),
  a: (props: MdProps) => <MarkdownAnchor {...props} animate />,
} as typeof markdownComponents;

/** The default drops unknown schemes, which blanked every `mention:` href. */
function urlTransform(url: string): string {
  return url.startsWith(MENTION_HREF_PREFIX) ? url : defaultUrlTransform(url);
}

const MemoizedMarkdownBlock = memo(
  ({ content, animate }: { content: string; animate?: boolean }) => {
    const fileContext = useContext(OrgFileOpenContext);
    return (
      <ReactMarkdown
        remarkPlugins={
          fileContext?.outputFiles
            ? [
                ...remarkPluginsMemo,
                [remarkFileReferences, fileContext.outputFiles],
              ]
            : remarkPluginsMemo
        }
        urlTransform={urlTransform}
        components={animate ? animatedComponents : markdownComponents}
      >
        {content}
      </ReactMarkdown>
    );
  },
  (prevProps, nextProps) =>
    prevProps.content === nextProps.content &&
    prevProps.animate === nextProps.animate,
);

function CodeBlock({
  language,
  content,
}: {
  language: string;
  content: string;
}) {
  const t = useT();
  const { handleCopy, copied } = useCopy();

  return (
    <div className="my-4 rounded-lg bg-muted overflow-hidden border border-border grid min-w-0">
      <div className="flex items-center justify-between p-1 pl-4 bg-muted border-b border-border">
        <span className="text-xs font-mono text-muted-foreground select-none">
          {language ? language : "text"}
        </span>
        <Button
          size="icon"
          variant="ghost"
          onClick={() => handleCopy(content)}
          aria-label={t("chat.markdown.copyCode")}
          className="text-muted-foreground hover:text-foreground h-8 w-8"
        >
          {copied ? <Check size={14} /> : <Copy01 size={14} />}
        </Button>
      </div>

      <LazyHighlighter language={language} content={content} />
    </div>
  );
}

MemoizedMarkdownBlock.displayName = "MemoizedMarkdownBlock";

interface MemoizedMarkdownProps {
  id: string;
  text: string;
  /** Fade newly streamed words in — set only for the in-progress message. */
  animate?: boolean;
  /** Lay images that follow one another side by side, wrapping, instead of stacked. */
  imageGallery?: boolean;
  /** Show permission request links as their inline card (assistant messages). */
  permissionRequestCards?: boolean;
}

export const MemoizedMarkdown = ({
  permissionRequestCards = false,
  ...props
}: MemoizedMarkdownProps) => (
  <PermissionRequestCardsContext.Provider value={permissionRequestCards}>
    <MarkdownBlocks {...props} />
  </PermissionRequestCardsContext.Provider>
);

MemoizedMarkdown.displayName = "MemoizedMarkdown";

const MarkdownBlocks = ({
  id,
  text,
  animate,
  imageGallery,
}: Omit<MemoizedMarkdownProps, "permissionRequestCards">) => {
  const blocks = useMemo(() => marked.lexer(text), [text]);

  const renderBlock = (block: Token, index: number) => {
    if (block.type === "code") {
      return (
        <CodeBlock
          language={block.lang}
          content={block.text}
          key={`${id}-block_${index}`}
        />
      );
    }

    return (
      <MemoizedMarkdownBlock
        content={block.raw}
        animate={animate}
        key={`${id}-block_${index}`}
      />
    );
  };

  if (!imageGallery) return blocks.map(renderBlock);

  return groupImageRuns(blocks).map((run) =>
    run.kind === "block" ? (
      renderBlock(run.block, run.index)
    ) : (
      // `contents` lifts each image out of its paragraph, so all of them wrap as one row.
      <div
        key={`${id}-gallery_${run.index}`}
        className="mb-2 flex flex-wrap items-start gap-2 last:mb-0 [&>p]:contents"
      >
        {run.images.map(renderBlock)}
      </div>
    ),
  );
};
