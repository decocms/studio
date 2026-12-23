"use client";

import { Check, ChevronSelectorVertical } from "@untitledui/icons";
import { ComponentProps, ReactNode, useState } from "react";

import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "./command.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./popover.tsx";

export interface ComboboxOption {
  value: string;
  label: string;
  [key: string]: unknown; // Allow additional properties for custom rendering
}

export interface ComboboxProps {
  options: ComboboxOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  triggerClassName?: string;
  contentClassName?: string;
  width?: string;
  renderTrigger?: (selectedOption?: ComboboxOption) => ReactNode;
  renderItem?: (option: ComboboxOption, isSelected: boolean) => ReactNode;
  emptyMessage?: string;
  searchPlaceholder?: string;
  /** Override how the search matches. Omitted keeps cmdk's fuzzy default, which
   *  scores subsequences — fine for short lists, noisy once there are dozens of
   *  similarly-worded options. */
  filter?: ComponentProps<typeof Command>["filter"];
  /** Trailing control on the search row. Receives a close, since whatever it
   *  opens replaces this popover rather than sitting under it. */
  renderSearchAction?: (close: () => void) => ReactNode;
  /** The search text as typed, for options fetched by query. Reset to "" on
   *  close, since the input starts empty when the popover reopens. */
  onSearchChange?: (search: string) => void;
  /** The trigger's accessible name, for a combobox without a visible label. */
  ariaLabel?: string;
  /** Shown under the list, e.g. a note that the options are incomplete. */
  footer?: ReactNode;
}

export function Combobox({
  options,
  value,
  onChange,
  placeholder = "Select...",
  triggerClassName,
  contentClassName,
  width = "w-[200px]",
  renderTrigger,
  renderItem,
  emptyMessage = "No results found.",
  searchPlaceholder = "Search...",
  filter,
  renderSearchAction,
  onSearchChange,
  ariaLabel,
  footer,
}: ComboboxProps) {
  const selectedOption = options.find((option) => option.value === value);
  const [open, setOpenState] = useState(false);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    if (!next) onSearchChange?.("");
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {renderTrigger ? (
          <div className={cn("cursor-pointer", triggerClassName)}>
            {renderTrigger(selectedOption)}
          </div>
        ) : (
          <Button
            variant="outline"
            role="combobox"
            aria-label={ariaLabel}
            className={cn(
              "justify-between rounded-[var(--studio-control-radius,var(--radius-lg))]",
              width,
              triggerClassName,
            )}
          >
            <span className="truncate">
              {selectedOption ? selectedOption.label : placeholder}
            </span>
            <ChevronSelectorVertical className="shrink-0 opacity-50" />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent
        className={cn("p-0", contentClassName)}
        style={{ width: "var(--radix-popover-trigger-width)" }}
      >
        <Command filter={filter}>
          <CommandInput
            placeholder={searchPlaceholder}
            className="h-9"
            onValueChange={onSearchChange}
            action={renderSearchAction?.(() => setOpen(false))}
          />
          <CommandList>
            <CommandEmpty>{emptyMessage}</CommandEmpty>
            <CommandGroup>
              {options.map((option) => {
                const isSelected = value === option.value;
                return (
                  <CommandItem
                    key={option.value}
                    value={option.label}
                    // Closes over this option's own value — no reverse lookup by label.
                    onSelect={() => {
                      onChange(option.value === value ? "" : option.value);
                      setOpen(false);
                    }}
                  >
                    {renderItem ? (
                      renderItem(option, isSelected)
                    ) : (
                      <>
                        {option.label}
                        <Check
                          className={cn(
                            "ml-auto",
                            isSelected ? "opacity-100" : "opacity-0",
                          )}
                        />
                      </>
                    )}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </CommandList>
          {footer}
        </Command>
      </PopoverContent>
    </Popover>
  );
}
