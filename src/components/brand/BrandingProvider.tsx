"use client";

import { createContext, useContext } from "react";
import type { Branding } from "@/lib/branding/branding";

/**
 * The branding the server resolved for this page (the active organization's,
 * or the neutral default), for client components: the logo, the Help menu.
 * Switching organization reloads the page, so it never outlives its
 * organization.
 */

const BrandingContext = createContext<Branding | null>(null);
const ProductNameContext = createContext<string | null>(null);

export function BrandingProvider({ branding, productName, children }: { branding: Branding; productName: string; children: React.ReactNode }) {
  return (
    <ProductNameContext.Provider value={productName}>
      <BrandingContext.Provider value={branding}>{children}</BrandingContext.Provider>
    </ProductNameContext.Provider>
  );
}

/**
 * The platform's neutral name (PRODUCT_NAME), for pages that carry no
 * organization's branding: sign-in, sign-up, setup, password reset.
 */
export function useProductName(): string {
  return useContext(ProductNameContext) ?? "Workspace";
}

/** The page's branding. Outside a provider (never in the app) a neutral stand-in. */
export function useBranding(): Branding {
  return (
    useContext(BrandingContext) ?? {
      name: "Workspace",
      logoUrl: null,
      faviconUrl: "/icon.svg",
      primaryColor: null,
      secondaryColor: null,
      websiteUrl: null,
      supportEmail: null,
      custom: false,
    }
  );
}
