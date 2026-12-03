import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect } from "react";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@decocms/ui/components/form.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { PasswordInput } from "@decocms/ui/components/password-input.tsx";
import { Button } from "@decocms/ui/components/button.tsx";
import { DialogFooter } from "@decocms/ui/components/dialog.tsx";
import { useT } from "@/i18n/use-t.ts";
import type { CompanionCardModel } from "../companions-core.ts";
import {
  makeShopifyConfigSchema,
  shopifyConfigSave,
  type ShopifyConfigValues,
  type StoredShopifyCredentials,
} from "./shopify-config-schema.ts";
import { useSaveCompanionConfig } from "./use-save-companion-config.ts";
import type { CompanionFormProps } from "./types.ts";

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The credentials the connection already holds, read for presence only. */
const storedCredentials = (
  card: CompanionCardModel,
): StoredShopifyCredentials => ({
  token: card.hasConnectionToken,
  clientSecret: text(card.configurationState?.clientSecret) !== "",
});

/** The form as it opens: both secrets are write-only, so never prefilled. */
const formValues = (
  state: CompanionCardModel["configurationState"],
): ShopifyConfigValues => ({
  storeDomain: text(state?.storeDomain),
  accessToken: "",
  clientId: text(state?.clientId),
  clientSecret: "",
  apiVersion: text(state?.apiVersion),
});

/**
 * The form reads nothing through the connection's own MCP, so it also opens
 * for a connection that doesn't exist yet: `createConnection` then makes it on
 * the first save. The reports flow passes a linked connection and neither.
 */
type ShopifyConfigFormProps = Pick<
  CompanionFormProps,
  "card" | "selfClient" | "org" | "onDone" | "onIsPendingChange"
> & {
  /** The connection to save to when the card names none, made at that moment. */
  createConnection?: () => Promise<string>;
  /** After a save landed, before `onDone`. */
  onSaved?: () => void | Promise<void>;
};

export function ShopifyConfigForm({
  card,
  selfClient,
  org,
  onDone,
  onIsPendingChange,
  createConnection,
  onSaved,
}: ShopifyConfigFormProps) {
  const t = useT();
  const stored = storedCredentials(card);
  const form = useForm<ShopifyConfigValues>({
    resolver: zodResolver(makeShopifyConfigSchema(stored, t)),
    defaultValues: formValues(card.configurationState),
  });

  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- sync form when config changes from server
  useEffect(() => {
    form.reset(formValues(card.configurationState));
  }, [card.configurationState, form]);

  const { save, isPending, error } = useSaveCompanionConfig({
    card,
    selfClient,
    org,
    onDone,
    createConnection,
    onSaved,
  });

  // oxlint-disable-next-line ban-use-effect/ban-use-effect -- notify parent of save pending state
  useEffect(() => {
    onIsPendingChange?.(isPending);
  }, [isPending, onIsPendingChange]);

  const handleSubmit = form.handleSubmit(async (data) => {
    const { values, remove, connectionToken } = shopifyConfigSave(data, stored);
    save(values, { connectionToken, remove });
  });

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <Form {...form}>
        <FormField
          control={form.control}
          name="storeDomain"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                {t("reportsOnboarding.shopifyConfigForm.storeDomainLabel")}
              </FormLabel>
              <FormControl>
                <Input
                  placeholder={t(
                    "reportsOnboarding.shopifyConfigForm.storeDomainPlaceholder",
                  )}
                  {...field}
                  disabled={isPending}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="accessToken"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                {t("reportsOnboarding.shopifyConfigForm.accessTokenLabel")}
              </FormLabel>
              <FormControl>
                <PasswordInput
                  showLabel={t("common.show")}
                  hideLabel={t("common.hide")}
                  copyLabel={t("common.copy")}
                  copiedLabel={t("common.copied")}
                  placeholder={t(
                    "reportsOnboarding.shopifyConfigForm.accessTokenPlaceholder",
                  )}
                  {...field}
                  disabled={isPending}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <p className="text-sm text-muted-foreground">
          {t("reportsOnboarding.shopifyConfigForm.clientCredentialsHint")}
        </p>

        <FormField
          control={form.control}
          name="clientId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                {t("reportsOnboarding.shopifyConfigForm.clientIdLabel")}
              </FormLabel>
              <FormControl>
                <Input autoComplete="off" {...field} disabled={isPending} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="clientSecret"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                {t("reportsOnboarding.shopifyConfigForm.clientSecretLabel")}
              </FormLabel>
              <FormControl>
                <PasswordInput
                  showLabel={t("common.show")}
                  hideLabel={t("common.hide")}
                  copyLabel={t("common.copy")}
                  copiedLabel={t("common.copied")}
                  autoComplete="new-password"
                  placeholder={
                    stored.clientSecret
                      ? t(
                          "reportsOnboarding.shopifyConfigForm.clientSecretStoredPlaceholder",
                        )
                      : undefined
                  }
                  {...field}
                  disabled={isPending}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="apiVersion"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                {t("reportsOnboarding.shopifyConfigForm.apiVersionLabel")}
              </FormLabel>
              <FormControl>
                <Input
                  placeholder={t(
                    "reportsOnboarding.shopifyConfigForm.apiVersionPlaceholder",
                  )}
                  {...field}
                  disabled={isPending}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </Form>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error instanceof Error
            ? error.message
            : t("reportsOnboarding.shopifyConfigForm.savingError")}
        </p>
      )}

      <DialogFooter className="pt-4">
        <Button
          type="button"
          variant="outline"
          onClick={onDone}
          disabled={isPending}
        >
          {t("reportsOnboarding.shopifyConfigForm.cancelButton")}
        </Button>
        <Button type="submit" disabled={isPending}>
          {isPending
            ? t("reportsOnboarding.shopifyConfigForm.savingButton")
            : t("reportsOnboarding.shopifyConfigForm.saveButton")}
        </Button>
      </DialogFooter>
    </form>
  );
}
