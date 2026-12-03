"use client";

import * as AlignSelect from "@/components/alignui/select";
import { cn } from "@/utils/cn";

export type SelectOption = {
  value: string;
  label: string;
  description?: string;
};

type Props = {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  className?: string;
  size?: "sm" | "md";
  /** "primary" marks the choice that drives the form (the qualification input mode). */
  variant?: "default" | "primary";
  "aria-label"?: string;
};

/**
 * The options-array Select of the Prospecting screens, kept for its API and
 * drawn with AlignUI's Radix Select (keyboard, typeahead, Escape, screen
 * readers) so it matches every other dropdown in the app.
 */
export default function Select({ value, onChange, options, placeholder = "Select…", className, size = "md", variant = "default", "aria-label": ariaLabel }: Props) {
  return (
    <div className={className}>
      <AlignSelect.Root size={size === "sm" ? "xsmall" : "small"} value={value} onValueChange={onChange}>
        <AlignSelect.Trigger
          aria-label={ariaLabel}
          className={cn(variant === "primary" && "bg-primary-lighter text-label-sm text-primary-darker ring-primary-light hover:bg-primary-lighter")}
        >
          <AlignSelect.Value placeholder={placeholder} />
        </AlignSelect.Trigger>
        <AlignSelect.Content>
          {options.map((option) => (
            <AlignSelect.Item key={option.value} value={option.value} title={option.description}>
              {option.label}
            </AlignSelect.Item>
          ))}
        </AlignSelect.Content>
      </AlignSelect.Root>
    </div>
  );
}
