"use client";

import { RouteError } from "@/components/page/RouteError";

/** A Settings page that throws keeps the Settings list beside it. */
export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <RouteError error={error} reset={reset} bare home={{ href: "/settings/organization", label: "Back to Settings" }} />;
}
