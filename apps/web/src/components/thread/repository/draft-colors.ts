/** Tailwind classes for the color tokens the server gives a draft. Green is
 *  not one of them: it marks production in the version switcher. */

const DOT_CLASS: Record<string, string> = {
  orange: "bg-orange-500",
  violet: "bg-violet-500",
  blue: "bg-blue-500",
  pink: "bg-pink-500",
  amber: "bg-amber-500",
  teal: "bg-teal-500",
};

const ICON_CLASS: Record<string, string> = {
  orange: "text-orange-500",
  violet: "text-violet-500",
  blue: "text-blue-500",
  pink: "text-pink-500",
  amber: "text-amber-500",
  teal: "text-teal-500",
};

/** Text color for a coding draft's icon, which replaces its dot. */
export function draftIconClass(color: string | undefined): string {
  return (color && ICON_CLASS[color]) || "text-muted-foreground";
}

/** The dot of a draft; a neutral one for an unknown color. */
export function draftDotClass(color: string | undefined): string {
  return (color && DOT_CLASS[color]) || "bg-muted-foreground";
}
