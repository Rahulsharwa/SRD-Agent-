"use client";

import { cn } from "@/utils/cn";
import { useBranding } from "./BrandingProvider";
import { brandDisplayClass } from "./font";

/**
 * The brand mark. In an organization that set a logo, the logo; one that set
 * only colours gets a tile in its colours with its initial; otherwise the
 * built-in neutral icon. `neutral` always shows the built-in icon (sign-in
 * and the other auth pages, which carry no organization's branding).
 */
export function AppIcon({ className, small = false, neutral = false }: { className?: string; small?: boolean; neutral?: boolean }) {
  const branding = useBranding();
  const shape = cn("inline-block aspect-square shrink-0 rounded-[23.5%]", small ? "shadow-sm" : "shadow-[0_8px_22px_-9px_rgb(35_52_110/0.7)]", className);

  if (!neutral && branding.logoUrl) {
    // A plain <img>: the logo is on the organization's own host, which next/image would have to allowlist.
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={branding.logoUrl} alt="" aria-hidden="true" referrerPolicy="no-referrer" className={cn(shape, "bg-white object-contain")} />;
  }
  if (!neutral && branding.primaryColor) {
    // An SVG so the initial scales with whatever size the tile is given: the primary colour as the tile,
    // the secondary as a band along its foot.
    return (
      <svg viewBox="0 0 64 64" aria-hidden="true" className={cn(shape, "overflow-hidden bg-primary-fill")}>
        <rect x="0" y="54" width="64" height="10" fill="var(--color-brand-secondary)" />
        <text x="32" y="33" dominantBaseline="central" textAnchor="middle" fontSize="32" fontWeight="600" fill="#fff" fontFamily="inherit">
          {branding.name.trim().charAt(0).toUpperCase()}
        </text>
      </svg>
    );
  }
  return <span aria-hidden="true" className={cn(shape, "bg-[url(/icon.svg)] bg-cover bg-center")} />;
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
  const branding = useBranding();
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-2.5", className)}>
      <AppIcon small className={iconClassName} />
      <span className={cn(brandDisplayClass, "truncate leading-none tracking-[-0.045em]", textClassName)}>{branding.name}</span>
    </span>
  );
}

/** "<brand> home", the accessible name of the logo link. */
export function useHomeLabel(): string {
  return `${useBranding().name} home`;
}
