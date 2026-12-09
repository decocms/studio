import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@decocms/ui/components/button.tsx";
import { cn } from "@decocms/ui/lib/utils.ts";
import { useProjectContext } from "@/sdk";
import { useStudioTools } from "@/lib/studio-tools";
import { KEYS } from "@/lib/query-keys";
import { track } from "@/lib/posthog-client";
import { useT } from "@/i18n/use-t.ts";

/** Matches the tool's accepted amounts (US$ 20, 50, 100, 250). */
const PRESETS_CENTS = [2000, 5000, 10000, 25000] as const;
type Preset = (typeof PRESETS_CENTS)[number];

const usd = (cents: number) => (cents / 100).toFixed(2);

/**
 * AI credits "on my invoice", for contract orgs deco enabled for invoice
 * billing: the credit lands now and the price (credit + fee) goes on the org's
 * next deco invoice. Renders nothing for every other org. Purchases stack until
 * finance bills them, so it shows what is waiting and offers only the amounts
 * that still fit under the cap.
 */
export function InvoiceTopUp({ onDone }: { onDone?: () => void }) {
  const t = useT();
  const { org } = useProjectContext();
  const studio = useStudioTools();
  const queryClient = useQueryClient();
  const [chosen, setChosen] = useState<Preset | null>(null);

  const { data } = useQuery({
    queryKey: KEYS.aiCreditsInvoice(org.id),
    staleTime: 60_000,
    queryFn: async () => {
      try {
        return await studio.call("AI_CREDITS_INVOICE_STATUS", {});
      } catch {
        return null;
      }
    },
  });

  const { mutate: buy, isPending } = useMutation({
    mutationFn: (creditCents: Preset) =>
      studio.call("AI_CREDITS_INVOICE_TOPUP", { creditCents }),
    onSuccess: (r) => {
      track("credits_invoice_topup_clicked", { amount_cents: r.creditCents });
      toast.success(
        t("credits.invoice.added", {
          credit: usd(r.creditCents),
          total: usd(r.priceCents),
        }),
      );
      setChosen(null);
      void queryClient.invalidateQueries({
        queryKey: KEYS.aiCreditsInvoice(org.id),
      });
      void queryClient.invalidateQueries({
        queryKey: KEYS.aiProviderCredits(org.id, "deco"),
      });
      onDone?.();
    },
    onError: (err) => {
      toast.error(t("credits.invoice.failed", { message: err.message }));
    },
  });

  if (!data?.available) return null;
  const fee = data.feePercent;
  const total = (credit: number) => Math.round(credit * (1 + fee / 100));
  const fitting = PRESETS_CENTS.filter((cents) => cents <= data.roomCents);

  return (
    <div className="mt-5 border-t border-border pt-4">
      <div className="mb-1 text-sm font-medium text-foreground">
        {t("credits.invoice.title")}
      </div>

      {data.pending && (
        <p className="mb-2 text-sm text-muted-foreground">
          {t("credits.invoice.pending", {
            total: usd(data.pending.priceCents),
          })}
        </p>
      )}
      {fitting.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("credits.invoice.full")}
        </p>
      ) : (
        <>
          <p className="mb-3 text-xs text-muted-foreground">
            {t("credits.invoice.hint")}
          </p>
          <div className="grid grid-cols-4 gap-2">
            {fitting.map((cents) => (
              <button
                key={cents}
                type="button"
                disabled={isPending}
                aria-pressed={chosen === cents}
                onClick={() => setChosen(cents)}
                className={cn(
                  "py-3 text-sm font-semibold tabular-nums surface surface-interactive cursor-pointer",
                  chosen === cents && "ring-2 ring-primary",
                  "disabled:opacity-50 disabled:cursor-wait",
                )}
              >
                US$ {cents / 100}
              </button>
            ))}
          </div>

          {chosen !== null && (
            <div className="mt-3 space-y-2">
              <p className="text-xs text-muted-foreground tabular-nums">
                {t("credits.invoice.fee", {
                  credit: usd(chosen),
                  fee: String(fee),
                  total: usd(total(chosen)),
                })}
              </p>
              <p className="text-sm text-foreground">
                {t("credits.invoice.confirmBody", {
                  credit: usd(chosen),
                  total: usd(total(chosen)),
                })}
              </p>
              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isPending}
                  onClick={() => setChosen(null)}
                >
                  {t("credits.invoice.cancel")}
                </Button>
                <Button
                  size="sm"
                  disabled={isPending}
                  onClick={() => buy(chosen)}
                >
                  {t("credits.invoice.confirm")}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
