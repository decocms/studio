/**
 * The one screen of a connect link a bot sent (a channel today, an app such
 * as Webflow next): the thing's logo, "Conectando X" or "X conectado", who
 * it is for, and one way on. Nothing else, so it reads at a glance on a
 * phone, wherever the link opened.
 */
import { MessageChatCircle } from "@untitledui/icons";
import type { ReactNode } from "react";
import { useT } from "@/i18n/use-t.ts";

export type ConnectStage = "connecting" | "connected";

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
  logo,
  name,
  who,
  org,
  children,
  footer,
}: {
  stage: ConnectStage;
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
  const forWhom = [who, org].filter(Boolean).join(" · ");
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-6">
      <div className="flex w-full max-w-sm flex-col items-center gap-6 text-center">
        <Logo src={logo} />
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
    </div>
  );
}
