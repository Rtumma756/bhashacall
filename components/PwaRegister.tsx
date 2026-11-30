"use client";

import { useEffect } from "react";

/** Register the service worker (PWA installability) — production only. */
export default function PwaRegister() {
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production") return;
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* offline support is a nice-to-have, not a blocker */
    });
  }, []);
  return null;
}
