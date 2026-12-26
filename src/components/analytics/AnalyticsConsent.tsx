"use client";

import { usePathname, useSearchParams } from "next/navigation";
import Link from "next/link";
import { Suspense, useEffect, useRef, useState } from "react";
import {
  ANALYTICS_CONSENT_KEY,
  ANALYTICS_SETTINGS_EVENT,
  analyticsPageAllowed,
  initAnalytics,
  readAnalyticsConsent,
  saveAnalyticsConsent,
  syncGoogleConsent,
  type AnalyticsConsentValue,
  withdrawAnalyticsConsent,
} from "@/lib/analytics";

type ConsentState = AnalyticsConsentValue | "loading" | "unset";

function ConsentedTagManager() {
  const pathname = usePathname();
  const search = useSearchParams();

  useEffect(() => {
    function start() {
      if (!syncGoogleConsent() || document.getElementById("gtm-script")) return;

      const script = document.createElement("script");
      script.id = "gtm-script";
      script.async = true;
      script.referrerPolicy = "no-referrer";
      script.src = "https://www.googletagmanager.com/gtm.js?id=GTM-K6SX8SKZ";
      window.dataLayer ??= [];
      window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
      document.head.appendChild(script);
    }

    start();
    window.addEventListener("hashchange", start);
    return () => {
      window.removeEventListener("hashchange", start);
      if (!analyticsPageAllowed()) syncGoogleConsent();
    };
  }, [pathname, search]);

  return null;
}

export default function AnalyticsConsent() {
  const choicesRef = useRef<HTMLElement>(null);
  const [consent, setConsent] = useState<ConsentState>("loading");
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    initAnalytics(); // Resume revocation receipts even when consent remains denied.
    setConsent(readAnalyticsConsent() ?? "unset");
  }, []);

  useEffect(() => {
    function openSettings() {
      setSettingsOpen(true);
    }

    function syncChoice(event: StorageEvent) {
      if (event.key !== ANALYTICS_CONSENT_KEY && event.key !== null) return;
      setConsent(readAnalyticsConsent() ?? "unset");
      setSettingsOpen(false);
    }
    window.addEventListener("storage", syncChoice);
    window.addEventListener(ANALYTICS_SETTINGS_EVENT, openSettings);
    return () => {
      window.removeEventListener("storage", syncChoice);
      window.removeEventListener(ANALYTICS_SETTINGS_EVENT, openSettings);
    };
  }, []);

  useEffect(() => {
    if (settingsOpen) choicesRef.current?.focus();
  }, [settingsOpen]);

  function chooseConsent(value: AnalyticsConsentValue) {
    try {
      saveAnalyticsConsent(value);
    } catch {
      if (value === "denied") {
        try {
          window.localStorage.removeItem(ANALYTICS_CONSENT_KEY);
        } catch {
          // Storage unavailable.
        }
        withdrawAnalyticsConsent(false);
        window.alert("Analytics disabled for this page. Your choice could not be saved. Please retry or clear site data before reloading.");
      }
      setConsent("denied");
      return;
    }

    const withdrawing = consent === "granted" && value === "denied";

    setConsent(value);
    setSettingsOpen(false);

    if (value === "granted") {
      if (consent !== "granted") initAnalytics(true);
      return;
    }

    if (!withdrawing) return;
    withdrawAnalyticsConsent(false);
    window.location.reload();
  }

  return (
    <>
      {consent === "granted" && (
        <Suspense fallback={null}>
          <ConsentedTagManager />
        </Suspense>
      )}

      {(consent === "unset" || settingsOpen) && (
        <section
          ref={choicesRef}
          tabIndex={-1}
          aria-label="Analytics cookie choices"
          className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[100] w-[calc(100%-2rem)] max-w-3xl -translate-x-1/2 rounded-2xl border border-border bg-card p-5 text-foreground shadow-[0_0_24px_hsl(var(--primary)/0.08)] max-h-[calc(100dvh-2rem)] overflow-y-auto sm:flex sm:items-center sm:gap-6"
        >
          <p className="flex-1 text-sm leading-relaxed text-muted-foreground">
            We use optional analytics to understand how Dad Health is used. Read our{" "}
            <Link href="/cookies" className="text-foreground underline decoration-primary underline-offset-4">
              Cookie Policy
            </Link>
            .
            {settingsOpen && consent !== "unset" ? ` Current choice: ${consent === "granted" ? "allowed" : "rejected"}.` : ""}
          </p>
          <div className="mt-4 flex flex-wrap gap-3 sm:mt-0">
            <button
              type="button"
              onClick={() => chooseConsent("denied")}
              className="inline-flex min-h-11 min-w-0 flex-1 [overflow-wrap:anywhere] items-center justify-center bg-primary px-2 py-2 font-heading text-sm font-extrabold uppercase text-primary-foreground sm:flex-none sm:px-4"
            >
              Reject
            </button>
            <button
              type="button"
              onClick={() => chooseConsent("granted")}
              className="inline-flex min-h-11 min-w-0 flex-1 [overflow-wrap:anywhere] items-center justify-center bg-primary px-2 py-2 font-heading text-sm font-extrabold uppercase text-primary-foreground sm:flex-none sm:px-4"
            >
              Allow analytics
            </button>
          </div>
        </section>
      )}
    </>
  );
}
