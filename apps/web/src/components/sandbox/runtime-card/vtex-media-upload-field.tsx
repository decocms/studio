import {
  Controller,
  type Control,
  type FieldPath,
  type FieldValues,
} from "react-hook-form";
import { Label } from "@decocms/ui/components/label.tsx";
import { Switch } from "@decocms/ui/components/switch.tsx";
import { useT } from "@/i18n/use-t.ts";

// Generic over the parent form schema, same pattern as FieldDescriptionTooltipsField.
export interface VtexMediaUploadFieldProps<T extends FieldValues> {
  control: Control<T>;
}

export function VtexMediaUploadField<T extends FieldValues>({
  control,
}: VtexMediaUploadFieldProps<T>) {
  const t = useT();
  return (
    <Controller
      control={control}
      name={"metadata.vtexMediaUpload" as FieldPath<T>}
      render={({ field }) => (
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-0.5 min-w-0">
            <Label
              htmlFor="vtex-media-upload"
              className="font-normal text-foreground"
            >
              {t("sandbox.vtexMediaUploadField.label")}
            </Label>
            <p className="text-xs text-muted-foreground">
              {t("sandbox.vtexMediaUploadField.description")}
            </p>
          </div>
          <Switch
            id="vtex-media-upload"
            className="shrink-0"
            checked={(field.value as boolean | null | undefined) ?? false}
            onCheckedChange={(next) => field.onChange(next)}
          />
        </div>
      )}
    />
  );
}
