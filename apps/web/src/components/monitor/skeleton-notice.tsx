/** A message over the page's outline: the screen's shape stays readable while it has nothing to show. */

import type { ReactNode } from "react";
import { Skeleton } from "@decocms/ui/components/skeleton.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";

export type SkeletonShape = "logs" | "performance" | "page";

/** Still blocks, not a pulse: nothing is on its way. */
function Block({ className }: { className: string }) {
  return <Skeleton className={cn("animate-none", className)} />;
}

function Outline({ shape }: { shape: SkeletonShape }) {
  switch (shape) {
    case "logs":
      return (
        <>
          <div className="grid grid-cols-3 gap-4">
            {[0, 1, 2].map((i) => (
              <Block key={i} className="h-28" />
            ))}
          </div>
          <Block className="h-56" />
          <div className="flex flex-col gap-2">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Block key={i} className="h-8" />
            ))}
          </div>
        </>
      );
    case "performance":
      return (
        <>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Block key={i} className="h-28" />
            ))}
          </div>
          <Block className="h-64" />
          <div className="grid gap-4 md:grid-cols-2">
            <Block className="h-56" />
            <Block className="h-56" />
          </div>
        </>
      );
    case "page":
      return (
        <>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Block key={i} className="h-28" />
            ))}
          </div>
          <Block className="h-72" />
          <Block className="h-48" />
        </>
      );
    default: {
      const unhandled: never = shape;
      return unhandled;
    }
  }
}

export function SkeletonNotice({
  shape,
  illustration,
  title,
  description,
  action,
  wide = false,
}: {
  /** The screen this stands in for. */
  shape: SkeletonShape;
  illustration: ReactNode;
  title: string;
  description?: string;
  /** A way out, under the text. */
  action?: ReactNode;
  /** A wider card, for a notice with steps to follow. */
  wide?: boolean;
}) {
  return (
    <div
      className={cn(
        "relative h-[calc(100dvh-11rem)] overflow-hidden",
        wide ? "min-h-[720px]" : "min-h-[520px]",
      )}
    >
      <div
        aria-hidden
        className="pointer-events-none flex flex-col gap-4 opacity-30 select-none [mask-image:linear-gradient(to_bottom,black_40%,transparent)]"
      >
        <Outline shape={shape} />
      </div>
      <div className="absolute inset-0 flex items-center justify-center p-4">
        <div
          className={cn(
            "glass flex max-h-full w-full flex-col items-center gap-4 overflow-y-auto rounded-2xl p-6 text-center",
            wide ? "max-w-md" : "max-w-sm",
          )}
        >
          {illustration}
          <div className="flex flex-col gap-1">
            <h3 className="text-base font-medium text-foreground">{title}</h3>
            {description && (
              <p className="text-sm text-muted-foreground">{description}</p>
            )}
          </div>
          {action}
        </div>
      </div>
    </div>
  );
}

/** Numbered steps under a notice's text: how to make the screen fill in. */
export function NoticeSteps({ steps }: { steps: readonly string[] }) {
  return (
    <ol className="flex flex-col gap-2 text-left text-sm text-muted-foreground">
      {steps.map((step, i) => (
        <li key={step} className="flex gap-2.5">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-foreground">
            {i + 1}
          </span>
          <span>{step}</span>
        </li>
      ))}
    </ol>
  );
}
