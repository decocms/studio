/**
 * The one screen of a connect link a bot sent: the thing's logo, "Connect X"
 * or "X connected", who it is for, and one way on. Nothing else of Studio, so
 * it reads at a glance on a phone, wherever the link opened.
 */
import { cn } from "@decocms/ui/lib/utils.ts";
import { AlertTriangle, Check, LinkBroken01 } from "@untitledui/icons";
import type { ReactNode } from "react";
import { useT } from "@/i18n/use-t.ts";

/** Why the link can't go on; its icon stands where the logo would. */
export type ConnectProblem = "unavailable" | "failed";

function ProblemMark({ problem }: { problem: ConnectProblem }) {
  return (
    <div
      className={cn(
        "flex size-14 items-center justify-center rounded-2xl",
        problem === "failed"
          ? "bg-warning/10 text-warning"
          : "bg-muted text-muted-foreground",
      )}
    >
      {problem === "failed" ? (
        <AlertTriangle className="size-7" />
      ) : (
        <LinkBroken01 className="size-7" />
      )}
    </div>
  );
}

/** Once connected, a check lands on the logo's corner: the success signal. */
function ConnectedCheck() {
  return (
    <span
      aria-hidden
      className="absolute -right-1.5 -bottom-1.5 flex size-6 items-center justify-center rounded-full bg-success text-success-foreground ring-[3px] ring-background motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-50 motion-safe:duration-300 motion-safe:delay-150 motion-safe:fill-mode-both"
    >
      <Check className="size-4" strokeWidth={3} />
    </span>
  );
}

export function ConnectScreen({
  title,
  logo,
  connected = false,
  problem,
  who,
  children,
  footer,
}: {
  title: string;
  /** The thing's logo, at 56px. */
  logo: ReactNode;
  connected?: boolean;
  /** Shows the problem's icon in place of the logo. */
  problem?: ConnectProblem;
  /** Who and where it is for: "you@example.com · Acme". */
  who?: string | null;
  /** The way on: buttons, a picker. */
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const t = useT();
  return (
    <div className="relative flex min-h-dvh items-center justify-center bg-background px-4 pt-10 pb-20">
      <div className="flex w-full max-w-sm flex-col items-center gap-6 text-center">
        <div className="relative">
          {problem ? <ProblemMark problem={problem} /> : logo}
          {connected && !problem && <ConnectedCheck />}
        </div>
        <h1 className="font-display text-3xl text-balance break-words">
          {title}
        </h1>
        {who && (
          <p className="text-sm text-muted-foreground">
            {t("common.connectScreen.for", { who })}
          </p>
        )}
        {children && (
          <div className="flex w-full flex-col gap-2">{children}</div>
        )}
        {footer && (
          <div className="text-sm text-muted-foreground text-balance">
            {footer}
          </div>
        )}
      </div>
      <div className="absolute inset-x-0 bottom-8 flex justify-center opacity-50">
        <img
          src="/logos/deco logo.svg"
          alt="deco"
          className="size-6 dark:hidden"
        />
        <img
          src="/logos/deco logo negative.svg"
          alt="deco"
          className="hidden size-6 dark:block"
        />
      </div>
    </div>
  );
}
