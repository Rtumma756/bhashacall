"use client";

import { useEffect } from "react";

/** Register the service worker (PWA installability) — production only.
 * Round 6: update() prompts the update check right away, so a
 * deploy's new SW is found now instead of on the browser's own
 * schedule. (The page reloads on takeover only from the home
 * screen — see the controllerchange listener in app/page.tsx — so
 * a live call is never yanked.) */
export default function PwaRegister() {
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production") return;
    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        void reg.update().catch(() => undefined);
      })
      .catch(() => {
        /* offline support is a nice-to-have, not a blocker */
      });
  }, []);
  return null;
}
