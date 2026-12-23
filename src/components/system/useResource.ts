"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Loads JSON from a URL the way every page should (page/README.md, "States"):
 *
 * - first load: `loading` true and `data` undefined (render the skeleton)
 * - refetch (new URL or `reload()`): the old `data` stays and `refreshing`
 *   is true (dim the rows, set aria-busy) — the list never blanks out
 * - failure: `error` holds the server's `error` message when it sent one;
 *   `reload()` retries
 * - a newer request marks the older one outdated, so a slow answer never
 *   overwrites a fresh one. The controller is only that flag: its signal
 *   is not given to fetch, because aborting a fetch rejects it, and a
 *   fetch wrapper we do not own (a browser extension) can leave that
 *   rejection unhandled, which Next's dev overlay shows as
 *   "AbortError: signal is aborted without reason".
 *
 * Pass `null` as the URL to wait (e.g. until a selection exists).
 */
export function useResource<T>(url: string | null, init?: { initialData?: T }) {
  const [data, setData] = useState<T | undefined>(init?.initialData);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(url !== null && init?.initialData === undefined);
  const [nonce, setNonce] = useState(0);
  const skipFirst = useRef(init?.initialData !== undefined);

  useEffect(() => {
    if (url === null) return;
    // Server-rendered initial data is already the answer for the first URL.
    if (skipFirst.current) {
      skipFirst.current = false;
      return;
    }
    const controller = new AbortController();
    setPending(true);
    setError(null);
    fetch(url, { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!response.ok) throw new Error(body && typeof body.error === "string" ? body.error : `Request failed (${response.status})`);
        setData(body as T);
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setError(e instanceof Error ? e.message : "Request failed");
      })
      .finally(() => {
        if (!controller.signal.aborted) setPending(false);
      });
    return () => controller.abort();
  }, [url, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  return {
    data,
    error,
    /** No data yet and a request in flight: show the skeleton. */
    loading: pending && data === undefined,
    /** Data on screen and a newer request in flight: dim it. */
    refreshing: pending && data !== undefined,
    reload,
    /** Replace the data locally (optimistic updates). */
    mutate: setData,
  };
}
