/**
 * The one screen of a connect link a bot sent (a channel today, an app such
 * as Webflow next): the thing's logo, "Conectando X" or "X conectado", who
 * it is for, and one way on. Nothing else, so it reads at a glance on a
 * phone, wherever the link opened. deco's mark sits small at the bottom.
 */
import { cn } from "@decocms/ui/lib/utils.ts";
import {
  AlertTriangle,
  Check,
  Hourglass03,
  LinkBroken01,
  MessageChatCircle,
  XCircle,
} from "@untitledui/icons";
import type { ReactNode } from "react";
import { useT } from "@/i18n/use-t.ts";

export type ConnectStage = "connecting" | "connected";

/** Why the link can't go on; its icon stands where the logo would. */
export type ConnectProblem =
  | "expired"
  | "used"
  | "notFound"
  | "declined"
  | "failed";

function ProblemMark({ problem }: { problem: ConnectProblem }) {
  let icon: ReactNode;
  let tone: string;
  switch (problem) {
    case "expired":
      icon = <Hourglass03 className="size-7" />;
      tone = "bg-muted text-muted-foreground";
      break;
    case "used":
    case "notFound":
      icon = <LinkBroken01 className="size-7" />;
      tone = "bg-muted text-muted-foreground";
      break;
    case "declined":
      icon = <XCircle className="size-7" />;
      tone = "bg-muted text-muted-foreground";
      break;
    case "failed":
      icon = <AlertTriangle className="size-7" />;
      tone = "bg-warning/10 text-warning";
      break;
    default: {
      const unknown: never = problem;
      throw new Error(`Unknown problem: ${String(unknown)}`);
    }
  }
  return (
    <div
      className={cn(
        "flex size-14 items-center justify-center rounded-2xl",
        tone,
      )}
    >
      {icon}
    </div>
  );
}

/**
 * Once connected, a green check lands on the logo's corner: the one success
 * signal, read before the title. It pops in after the page settles, and
 * simply is there when the person asked for less motion.
 */
function ConnectedCheck() {
  return (
    <span
      aria-hidden
      className="absolute -right-1.5 -bottom-1.5 flex size-6 items-center justify-center rounded-full bg-success text-success-foreground ring-[3px] ring-background motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-50 motion-safe:duration-300 motion-safe:delay-150 motion-safe:fill-mode-both motion-safe:ease-[cubic-bezier(0.23,1,0.32,1)]"
    >
      <Check className="size-4" strokeWidth={3} />
    </span>
  );
}

function Logo({ src }: { src: string | null }) {
  if (src) return <img src={src} alt="" className="size-14 rounded-2xl" />;
  return (
    <div className="flex size-14 items-center justify-center rounded-2xl bg-muted">
      <MessageChatCircle className="size-7 text-foreground" />
    </div>
  );
}

export function ConnectScreen({
  stage,
  title: titleOverride,
  problem,
  logo,
  name,
  who,
  org,
  children,
  footer,
}: {
  stage: ConnectStage;
  /** Replaces the stage's title, for a screen before or beside the stages. */
  title?: string;
  /** Shows the problem's icon in place of the logo. */
  problem?: ConnectProblem;
  /** The thing's logo (an image URL), or null for a neutral mark. */
  logo: string | null;
  /** What is being connected: "WhatsApp", "Webflow". */
  name: string;
  /** Who it is for: a masked number before sign-in, a name after. */
  who: string | null;
  /** Their organization, once signed in. */
  org: string | null;
  /** The one way on: a button. */
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const t = useT();
  let title: string;
  switch (stage) {
    case "connecting":
      title = t("common.connectScreen.connecting", { name });
      break;
    case "connected":
      title = t("common.connectScreen.connected", { name });
      break;
    default: {
      const unknown: never = stage;
      throw new Error(`Unknown stage: ${String(unknown)}`);
    }
  }
  if (titleOverride) title = titleOverride;
  const forWhom = [who, org].filter(Boolean).join(" · ");
  return (
    <div className="relative flex min-h-dvh items-center justify-center bg-background px-6 pb-16">
      <div className="flex w-full max-w-sm flex-col items-center gap-6 text-center">
        <div className="relative">
          {problem ? <ProblemMark problem={problem} /> : <Logo src={logo} />}
          {stage === "connected" && !problem && <ConnectedCheck />}
        </div>
        <h1 className="font-display text-3xl">{title}</h1>
        {forWhom && (
          <p className="text-sm text-muted-foreground tnum">
            {t("common.connectScreen.for", { who: forWhom })}
          </p>
        )}
        {children && (
          <div className="flex w-full flex-col gap-2">{children}</div>
        )}
        {footer && <div className="text-meta">{footer}</div>}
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
