"use client";

import { RouteError } from "@/components/page/RouteError";

/** Any page that throws: keeps the sidebar, offers Try again and a way out. */
export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <RouteError error={error} reset={reset} />;
}
