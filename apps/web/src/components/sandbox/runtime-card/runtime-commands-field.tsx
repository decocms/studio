import { useState } from "react";
import {
  Controller,
  useWatch,
  type Control,
  type FieldPath,
  type FieldValues,
} from "react-hook-form";
import { ChevronRight } from "@untitledui/icons";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@decocms/ui/components/collapsible.tsx";
import { Input } from "@decocms/ui/components/input.tsx";
import { Label } from "@decocms/ui/components/label.tsx";
import { useT } from "@/i18n/use-t.ts";
import {
  PACKAGE_MANAGER_CONFIG,
  RUNTIME_COMMAND_MAX,
  type PackageManager,
} from "@decocms/shared/runtime-defaults";

/**
 * `metadata.runtime.installCommand` / `devCommand`: per-project overrides of
 * what the sandbox runs to install dependencies and start the dev server.
 * Collapsed under "Advanced" because almost every project wants the package
 * manager's defaults; it opens on its own when an override is already set so
 * nobody wonders why the sandbox ignores the package manager. Same
 * `FieldPath<T>` cast contract as `RuntimeFields`.
 */
export function RuntimeCommandsField<T extends FieldValues>({
  control,
}: {
  control: Control<T>;
}) {
  const t = useT();
  const [selected, installCommand, devCommand] = useWatch({
    control,
    name: [
      "metadata.runtime.selected",
      "metadata.runtime.installCommand",
      "metadata.runtime.devCommand",
    ] as FieldPath<T>[],
  }) as unknown as [string | null, string | null, string | null];
  const [open, setOpen] = useState(() => !!(installCommand || devCommand));

  const pm =
    selected && selected in PACKAGE_MANAGER_CONFIG
      ? PACKAGE_MANAGER_CONFIG[selected as PackageManager]
      : null;
  const fallback = t("sandbox.runtimeCommands.packageManagerDefault");

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="group flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ChevronRight
          size={14}
          className="transition-transform group-data-[state=open]:rotate-90"
        />
        {t("sandbox.runtimeCommands.advanced")}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-5 pt-4">
        <CommandInput
          control={control}
          id="runtime-install-command"
          name={"metadata.runtime.installCommand" as FieldPath<T>}
          label={t("sandbox.runtimeCommands.installCommand")}
          placeholder={pm?.install || fallback}
          description={t("sandbox.runtimeCommands.installCommandDescription")}
        />
        <CommandInput
          control={control}
          id="runtime-dev-command"
          name={"metadata.runtime.devCommand" as FieldPath<T>}
          label={t("sandbox.runtimeCommands.devCommand")}
          placeholder={pm?.run("dev") ?? fallback}
          description={t("sandbox.runtimeCommands.devCommandDescription")}
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

function CommandInput<T extends FieldValues>({
  control,
  id,
  name,
  label,
  placeholder,
  description,
}: {
  control: Control<T>;
  id: string;
  name: FieldPath<T>;
  label: string;
  placeholder: string;
  description: string;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Controller
        control={control}
        name={name}
        render={({ field }) => (
          <Input
            id={id}
            className="font-mono text-sm"
            placeholder={placeholder}
            maxLength={RUNTIME_COMMAND_MAX}
            spellCheck={false}
            autoComplete="off"
            // Uncontrolled like the path field: write on blur, blank → null so
            // the sandbox falls back to the package manager's command.
            defaultValue={field.value ?? ""}
            onBlur={(e) => {
              const v = e.target.value.trim();
              field.onChange(v === "" ? null : v);
            }}
          />
        )}
      />
      <p className="text-xs text-muted-foreground">{description}</p>
    </div>
  );
}
