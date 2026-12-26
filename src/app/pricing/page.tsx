"use client";

import { useEffect, useState } from "react";
import SitePageShell from "@/components/SitePageShell";
import HomepageHeader from "@/components/homepage/HomepageHeader";
import HomepageFooter from "@/components/homepage/HomepageFooter";
import FreeProHero from "@/components/freepro/FreeProHero";
import FreeProDownload from "@/components/freepro/FreeProDownload";
import FreeProPlanCards from "@/components/freepro/FreeProPlanCards";
import FreeProFaq from "@/components/freepro/FreeProFaq";
import HomepageCrisis from "@/components/homepage/HomepageCrisis";
import LimeButton from "@/components/LimeButton";
import LoginPromptModal from "@/components/LoginPromptModal";
import { manageSubscription, useProStatus } from "@/components/ProProvider";
import { useAuth } from "@/contexts/AuthContext";

type CheckoutState = { owner: string; state: "checking" | "success" | "unconfirmed" } | "canceled" | null;

export default function PricingPage() {
  const [receipt, setCheckoutState] = useState<CheckoutState>(null);
  const [showLoginPrompt, setShowLoginPrompt] = useState(false);
  const { user, openAuthModal, loading } = useAuth();
  const { isPro, startCheckout, refreshSubscription } = useProStatus();
  const owner = user?.id;
  const checkoutState = receipt === "canceled" ? receipt : receipt?.owner === owner ? receipt?.state : null;
  const isActivePro = Boolean(user && isPro);
  const showBilling = !loading && isPro !== null && checkoutState !== "checking" &&
    (checkoutState !== "unconfirmed" || isActivePro);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const checkout = params.get("checkout");

    if (checkout === "canceled") {
      setCheckoutState("canceled");
      return;
    }
    if (checkout !== "success" || !owner) return;

    const sessionId = params.get("session_id");
    if (!sessionId?.startsWith("cs_")) {
      window.history.replaceState({}, "", "/pricing");
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    setCheckoutState({ owner, state: "checking" });

    void (async () => {
      try {
        const response = await fetch("/api/stripe/sync-checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId }),
          signal,
        });
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (signal.aborted) return;
        if (result.ok !== true) throw new Error();

        let { isPro: unlocked } = await refreshSubscription();
        for (let attempt = 0; attempt < 10 && unlocked === false && !signal.aborted; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 600));
          if (signal.aborted) return;
          ({ isPro: unlocked } = await refreshSubscription());
        }
        if (signal.aborted) return;
        if (!unlocked) throw new Error();
        setCheckoutState({ owner, state: "success" });
        window.history.replaceState({}, "", "/pricing");
      } catch {
        if (!signal.aborted) setCheckoutState({ owner, state: "unconfirmed" });
      }
    })();
    return () => controller.abort();
  }, [owner, refreshSubscription]);

  function startAnnualCheckout() {
    if (!user) {
      openAuthModal();
      return;
    }
    void startCheckout("annual");
  }

  function startMonthlyCheckout() {
    if (!user) {
      setShowLoginPrompt(true);
      return;
    }
    void startCheckout("monthly");
  }

  if (!user) {
    return (
      <div className="min-h-screen overflow-x-hidden bg-background text-foreground">
        <HomepageHeader />
        <main>
          <section className="border-b border-border bg-background text-foreground">
            <div className="mx-auto grid min-w-0 max-w-7xl [overflow-wrap:anywhere] [&>*]:min-w-0 gap-8 px-5 py-14 sm:px-6 sm:py-16 lg:grid-cols-2 lg:items-start lg:gap-10 lg:px-8 lg:py-16 min-[1440px]:gap-16 min-[1440px]:py-20">
              <FreeProHero />
              <FreeProPlanCards />
            </div>
          </section>
          <FreeProFaq />
          <FreeProDownload />
          <HomepageCrisis />
        </main>
        <HomepageFooter />
      </div>
    );
  }

  return (
    <SitePageShell>
      <div className="bg-background text-foreground">
        <section className="mx-auto max-w-3xl px-5 py-16 sm:px-6 sm:py-20 lg:px-8 lg:py-24">
          <span className="section-label block">Account billing</span>
          <h1 className="mt-4 font-heading text-4xl font-extrabold uppercase leading-none sm:text-5xl">
            Dad Health membership
          </h1>
          <p className="mt-5 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base">
            Manage your Dad Health subscription or continue to secure Stripe checkout.
          </p>

          {checkoutState === "success" && (
            <div role="status" aria-live="polite" className="mt-8 border border-primary bg-primary/5 p-5">
              <p className="font-heading text-base font-extrabold uppercase">Subscription confirmed</p>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                Your Dad Health subscription is active. Your membership includes full app access—thank you for your support.
              </p>
            </div>
          )}

          {checkoutState === "unconfirmed" && (
            <p role="alert" className="mt-8 text-sm text-muted-foreground">
              We could not confirm your subscription. Refresh this page to check again before making another payment.
            </p>
          )}

          {checkoutState === "canceled" && (
            <div role="status" className="mt-8 border border-border bg-card p-5">
              <p className="font-heading text-base font-extrabold uppercase">Checkout canceled</p>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                No subscription changes were made.
              </p>
            </div>
          )}

          {showBilling && <div className="mt-10 border border-border bg-card p-6 sm:p-8">
            {isActivePro ? (
              <>
                <p className="font-heading text-xl font-extrabold uppercase text-primary">Membership is active</p>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  Your account currently has Dad Health membership access.
                </p>
                <button
                  type="button"
                  onClick={() => void manageSubscription()}
                  className="mt-6 inline-flex min-h-11 items-center justify-center border border-foreground px-5 font-heading text-sm font-extrabold uppercase transition-colors hover:border-primary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  Manage subscription
                </button>
              </>
            ) : (
              <>
                <p className="font-heading text-xl font-extrabold uppercase">Choose billing period</p>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  Eligible new subscribers get 7 days free. Otherwise, payment is due today. Your plan renews automatically until you cancel.
                  {" "}<a className="underline" href="/terms">Terms</a> · <a className="underline" href="/privacy">Privacy</a>
                </p>
                <div className="mt-6 grid gap-3 sm:grid-cols-2">
                  <LimeButton type="button" full onClick={startAnnualCheckout}>
                    £49.99/year &rarr;
                  </LimeButton>
                  <button
                    type="button"
                    onClick={startMonthlyCheckout}
                    className="inline-flex min-h-11 w-full items-center justify-center border border-foreground px-5 font-heading text-sm font-extrabold uppercase transition-colors hover:border-primary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    £6.99/month &rarr;
                  </button>
                </div>
              </>
            )}
          </div>}
        </section>
      </div>

      {showLoginPrompt && (
        <LoginPromptModal
          onClose={() => setShowLoginPrompt(false)}
          onLogin={openAuthModal}
        />
      )}
    </SitePageShell>
  );
}
