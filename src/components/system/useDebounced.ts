"use client";

import { useEffect, useState } from "react";

/** The value, once it has stopped changing for `ms` milliseconds (search boxes, filters). */
export function useDebounced<T>(value: T, ms = 250) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => { const timer = setTimeout(() => setDebounced(value), ms); return () => clearTimeout(timer); }, [value, ms]);
  return debounced;
}
