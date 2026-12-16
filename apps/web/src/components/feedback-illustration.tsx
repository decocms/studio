import type { ComponentType } from "react";
import {
  AlertCircle,
  BarChart10,
  Beaker02,
  CursorClick02,
  Dataflow03,
  File06,
  Rocket02,
  Speedometer03,
  ClockRewind,
  Eye,
  Globe01,
  Globe02,
  Key01,
  Users01,
  Lock01,
  RefreshCw01,
  Route,
  Tool02,
} from "@untitledui/icons";
import { cn } from "@decocms/ui/lib/utils.ts";

/** Each status screen's capybara scene, and the plain icon that stands in for it. */
const FEEDBACK_ILLUSTRATIONS = {
  newVersion: { image: "/feedback/nova-versao.jpg", icon: RefreshCw01 },
  storesUnread: { image: "/feedback/lojas.jpg", icon: AlertCircle },
  logsOutsideDeco: { image: "/feedback/logs-fora-da-deco.jpg", icon: Globe02 },
  logsEarlierVersion: {
    image: "/feedback/logs-versao-anterior.jpg",
    icon: ClockRewind,
  },
  monitoringNotInPlan: { image: "/feedback/plano.jpg", icon: Lock01 },
  monitoringNotConfigured: {
    image: "/feedback/nao-configurado.jpg",
    icon: Tool02,
  },
  noSite: { image: "/feedback/sem-site.jpg", icon: Globe01 },
  noSiteToken: { image: "/feedback/sem-token.jpg", icon: Key01 },
  noVisits: { image: "/feedback/sem-analytics.jpg", icon: Users01 },
  offCdn: { image: "/feedback/fora-da-cdn.jpg", icon: Route },
  alertsUnread: {
    image: "/feedback/alertas-sem-leitura.jpg",
    icon: AlertCircle,
  },
  nothingMonitored: { image: "/feedback/nada-monitorado.jpg", icon: Eye },
  experimentsOutsideDeco: { image: "/feedback/testes-ab.jpg", icon: Beaker02 },
  connectSources: { image: "/feedback/conectar-fontes.jpg", icon: Dataflow03 },
  performance: { image: "/feedback/desempenho.jpg", icon: Speedometer03 },
  logs: { image: "/feedback/logs.jpg", icon: File06 },
  deploys: { image: "/feedback/deploys.jpg", icon: Rocket02 },
  experiments: { image: "/feedback/experimentos.jpg", icon: Beaker02 },
  analytics: { image: "/feedback/analytics.jpg", icon: BarChart10 },
  heatmap: { image: "/feedback/heatmap.jpg", icon: CursorClick02 },
} as const satisfies Record<
  string,
  { image: string; icon: ComponentType<{ className?: string }> }
>;

export type FeedbackIllustrationKind = keyof typeof FEEDBACK_ILLUSTRATIONS;

type FeedbackStyle = "image" | "icon";

const STYLE_KEY = "studio:feedback-style";

/**
 * Images or icons, while the team votes between them: `?feedback=icon` (or
 * `image`) picks one and is remembered on this browser. Remove with the vote.
 */
function feedbackStyle(): FeedbackStyle {
  if (typeof window === "undefined") return "image";
  try {
    const asked = new URLSearchParams(window.location.search).get("feedback");
    if (asked === "icon" || asked === "image") {
      window.localStorage.setItem(STYLE_KEY, asked);
      return asked;
    }
    return window.localStorage.getItem(STYLE_KEY) === "icon" ? "icon" : "image";
  } catch {
    return "image";
  }
}

/** The capybara scene, or its icon, above a status screen; decorative, since the title beside it says what happened. */
export function FeedbackIllustration({
  kind,
  className,
}: {
  kind: FeedbackIllustrationKind;
  className?: string;
}) {
  const { image, icon: Icon } = FEEDBACK_ILLUSTRATIONS[kind];
  if (feedbackStyle() === "icon") {
    return (
      <div
        aria-hidden
        className={cn(
          "flex size-10 items-center justify-center rounded-xl bg-muted text-muted-foreground shadow-edge [&_svg]:size-5 [&_svg]:stroke-[1.33]",
          className,
        )}
      >
        <Icon />
      </div>
    );
  }
  return (
    <img
      src={image}
      alt=""
      aria-hidden
      width={960}
      height={640}
      decoding="async"
      className={cn(
        "aspect-[3/2] w-full max-w-80 rounded-xl object-cover",
        className,
      )}
    />
  );
}
