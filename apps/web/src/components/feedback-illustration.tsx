import { cn } from "@decocms/ui/lib/utils.ts";

const FEEDBACK_ILLUSTRATIONS = {
  newVersion: "/feedback/nova-versao.jpg",
  storesUnread: "/feedback/lojas.jpg",
} as const;

type FeedbackIllustrationKind = keyof typeof FEEDBACK_ILLUSTRATIONS;

/** The capybara scene above a status screen; decorative, since the title beside it says what happened. */
export function FeedbackIllustration({
  kind,
  className,
}: {
  kind: FeedbackIllustrationKind;
  className?: string;
}) {
  return (
    <img
      src={FEEDBACK_ILLUSTRATIONS[kind]}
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
