import { cn } from "@/utils/cn";
import { brandDisplayClass } from "./font";

export function AppIcon({ className, small = false }: { className?: string; small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block aspect-square shrink-0 rounded-[23.5%] bg-[url(/icon.svg)] bg-cover bg-center",
        small ? "shadow-sm" : "shadow-[0_8px_22px_-9px_rgb(35_52_110/0.7)]",
        className,
      )}
    />
  );
}

export function Logo({
  className,
  iconClassName = "size-7",
  textClassName = "text-[19px]",
}: {
  className?: string;
  iconClassName?: string;
  textClassName?: string;
}) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <AppIcon small className={iconClassName} />
      <span className={cn(brandDisplayClass, "leading-none tracking-[-0.045em]", textClassName)}>AgentSDR</span>
    </span>
  );
}
