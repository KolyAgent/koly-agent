"use client";

import { useSyncExternalStore } from "react";

// Browser-only facts, read without an effect. The server snapshot is what the page renders before hydration, so the
// first client render matches the HTML and React then switches to the browser value.

const never = () => () => {};

/** False during server rendering and hydration, true once the page runs in the browser. */
export function useMounted(): boolean {
  return useSyncExternalStore(
    never,
    () => true,
    () => false,
  );
}

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function onMotionChange(notify: () => void): () => void {
  const query = window.matchMedia(REDUCED_MOTION);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

/** True when the visitor asks for less motion. The server assumes so, so nothing moves before hydration. */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    onMotionChange,
    () => window.matchMedia(REDUCED_MOTION).matches,
    () => true,
  );
}
