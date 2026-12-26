import { useState, useRef, createContext, useContext, ReactNode, useEffect, useCallback } from "react";
import { Lock } from "lucide-react";
import { toast } from "sonner";
import Logo from "@/components/Logo";
import LimeButton from "@/components/LimeButton";
import { useAuth } from "@/contexts/AuthContext";
import LoginPromptModal from "@/components/LoginPromptModal";

interface ProContextType {
  isPro: boolean | null;
  isSubscribed: boolean | null;
  showPaywall: (featureName: string) => void;
  refreshSubscription: () => Promise<{ isPro: boolean | null }>;
  startCheckout: (plan: "monthly" | "annual") => Promise<void>;
}

const ProContext = createContext<ProContextType>({
  isPro: false,
  isSubscribed: false,
  showPaywall: () => {},
  refreshSubscription: async () => ({ isPro: false }),
  startCheckout: async () => {},
});

export const useProStatus = () => useContext(ProContext);

export async function manageSubscription(signal?: AbortSignal) {
  try {
    const response = await fetch("/api/stripe/portal", { method: "POST", signal });
    const data = await response.json();
    if (signal?.aborted) return;
    if (!response.ok || !data.url) throw new Error();
    window.location.href = data.url;
  } catch {
    if (!signal?.aborted) toast.error("Could not open billing portal");
  }
}

export const ProProvider = ({ children }: { children: ReactNode }) => {
  const { user, openAuthModal } = useAuth();
  const owner = user?.id;
  const [verified, setVerified] = useState<{ owner: string; isPro: boolean; isSubscribed: boolean } | null>(null);
  const isPro = !owner ? false : verified?.owner === owner ? verified.isPro : null;
  const isSubscribed = !owner ? false : verified?.owner === owner ? verified.isSubscribed : null;
  const [paywallFeature, setPaywallFeature] = useState<string | null>(null);
  const request = useRef(0);
  const checkout = useRef<AbortController | null>(null);

  const refreshSubscription = useCallback(async () => {
    if (!owner) return { isPro: false };
    const current = ++request.current;
    try {
      const res = await fetch("/api/stripe/subscription");
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (typeof data?.isPro !== "boolean" || typeof data.isSubscribed !== "boolean") throw new Error();
      if (current !== request.current) return { isPro: null };
      setVerified({ owner, isPro: data.isPro, isSubscribed: data.isSubscribed });
      return { isPro: data.isPro as boolean };
    } catch {
      if (current === request.current) toast.error("Subscription status unavailable");
      return { isPro: null };
    }
  }, [owner]);

  useEffect(() => {
    setVerified(null);
    setPaywallFeature(null);
    void refreshSubscription();
    return () => {
      request.current++;
      checkout.current?.abort();
      checkout.current = null;
    };
  }, [refreshSubscription]);

  useEffect(() => {
    if (!user) return;
    const sync = () => {
      void refreshSubscription();
    };
    const onVis = () => {
      if (document.visibilityState === "visible") sync();
    };
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [user, refreshSubscription]);

  useEffect(() => {
    if (isPro) {
      setPaywallFeature(null);
    }
  }, [isPro]);

  const startCheckout = useCallback(
    async (plan: "monthly" | "annual") => {
      if (!user) {
        openAuthModal();
        return;
      }
      if (isPro !== false || checkout.current) return;
      if (new URLSearchParams(window.location.search).get("checkout") === "success") return;
      const controller = new AbortController();
      checkout.current = controller;
      try {
        const res = await fetch("/api/stripe/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ plan }),
          signal: controller.signal,
        });
        const data = await res.json();
        if (controller.signal.aborted) return;
        if (res.status === 401) {
          openAuthModal();
          return;
        }
        if (res.status === 409) {
          setPaywallFeature(null);
          if (data.pending) toast.error("Checkout is already in progress.");
          else if (data.manage) await manageSubscription(controller.signal);
          else await refreshSubscription();
          return;
        }
        if (!res.ok || !data.url) {
          toast.error("Checkout unavailable");
          return;
        }
        window.location.href = data.url;
      } catch {
        if (!controller.signal.aborted) toast.error("Checkout unavailable");
      } finally {
        if (checkout.current === controller) checkout.current = null;
      }
    },
    [user, openAuthModal, isPro, refreshSubscription]
  );

  const showPaywall = (featureName: string) => {
    if (isPro === false) {
      setPaywallFeature(featureName);
    }
  };

  return (
    <ProContext.Provider
      value={{
        isPro,
        isSubscribed,
        showPaywall,
        refreshSubscription,
        startCheckout,
      }}
    >
      {children}
      {paywallFeature && (
        <PaywallModal
          featureName={paywallFeature}
          onClose={() => setPaywallFeature(null)}
          onStartCheckout={startCheckout}
        />
      )}
    </ProContext.Provider>
  );
};

interface PaywallModalProps {
  featureName: string;
  onClose: () => void;
  onStartCheckout: (plan: "monthly" | "annual") => void | Promise<void>;
}

const PaywallModal = ({ featureName, onClose, onStartCheckout }: PaywallModalProps) => {
  const [plan, setPlan] = useState<"monthly" | "annual">("annual");

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-background/60 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="bg-card border border-border p-6 max-w-sm w-full mx-4 relative shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 text-muted-foreground hover:text-foreground text-lg cursor-pointer bg-transparent border-none"
        >
          &times;
        </button>

        <div className="flex items-center gap-2 mb-4">
          <Logo />
          <span className="tag-pill">PRO</span>
        </div>

        <p className="text-xs text-muted-foreground mb-6">
          &quot;
          <span className="text-primary font-semibold">{featureName}</span>
          &quot; is a Pro feature.
        </p>

        <p className="text-sm text-muted-foreground mb-6">
          Monthly and annual membership include the same features.
        </p>

        <div className="flex bg-white/5 border border-border p-1 gap-1 mb-6">
          <button
            type="button"
            onClick={() => setPlan("monthly")}
            className={`flex-1 py-2 text-center font-heading text-xs font-bold tracking-wide uppercase cursor-pointer transition-all ${
              plan === "monthly"
                ? "bg-primary text-primary-foreground"
                : "bg-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            MONTHLY
          </button>
          <button
            type="button"
            onClick={() => setPlan("annual")}
            className={`flex-1 py-2 text-center font-heading text-xs font-bold tracking-wide uppercase cursor-pointer transition-all ${
              plan === "annual"
                ? "bg-primary text-primary-foreground"
                : "bg-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            ANNUAL
          </button>
        </div>

        <div className="text-center mb-6">
          <div className="font-heading text-[48px] font-extrabold text-primary leading-none">
            {plan === "annual" ? "£49.99" : "£6.99"}
          </div>
          <div className="font-heading text-xs font-bold tracking-wider uppercase text-muted-foreground mt-1">
            {plan === "annual" ? "PER YEAR" : "PER MONTH"}
          </div>
        </div>

        <LimeButton type="button" full onClick={() => void onStartCheckout(plan)}>
          START {plan === "annual" ? "ANNUAL" : "MONTHLY"} PLAN &rarr;
        </LimeButton>
        <p className="text-[11px] text-muted-foreground text-center mt-2">
          Eligible new subscribers get 7 days free. Otherwise, payment is due today. Your plan renews automatically until you cancel.
          {" "}<a className="underline" href="/terms">Terms</a> · <a className="underline" href="/privacy">Privacy</a>
        </p>

        <button
          type="button"
          onClick={onClose}
          className="w-full mt-3 text-center font-heading text-[11px] font-bold tracking-wider uppercase text-muted-foreground cursor-pointer bg-transparent border-none hover:text-primary transition-colors"
        >
          See what&apos;s included
        </button>
      </div>
    </div>
  );
};

interface ProGateProps {
  children: ReactNode;
  featureName: string;
  lockMessage?: string;
  className?: string;
}

export const ProGate = ({ children, featureName, lockMessage }: ProGateProps) => {
  const { isPro, showPaywall } = useProStatus();
  const { user, openAuthModal } = useAuth();
  const [showLoginPrompt, setShowLoginPrompt] = useState(false);

  if (isPro && user) return <>{children}</>;

  const handleUnlock = () => {
    if (!user) {
      setShowLoginPrompt(true);
    } else {
      showPaywall(featureName);
    }
  };

  return (
    <>
      <div className="relative group cursor-pointer w-full min-w-0" onClick={handleUnlock}>
        <div className="opacity-40 pointer-events-none blur-[1px]">{children}</div>
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-background/60 backdrop-blur-[2px]">
          <Lock className="h-8 w-8 text-primary mb-1" strokeWidth={2.5} aria-hidden="true" />
          <div className="font-heading text-[11px] font-bold tracking-wider uppercase text-primary">
            {user ? "PRO FEATURE" : "LOGIN REQUIRED"}
          </div>
          {lockMessage && (
            <p className="text-[10px] text-muted-foreground text-center mt-1 px-2 max-w-[260px]">
              {lockMessage}
            </p>
          )}
          <button
            type="button"
            onClick={handleUnlock}
            className="mt-2 bg-primary text-primary-foreground font-heading font-bold text-[9px] tracking-wider uppercase px-3 py-1.5 border-none cursor-pointer hover:brightness-110 transition-all"
          >
            {user ? "Unlock \u2192" : "Sign in \u2192"}
          </button>
        </div>
      </div>
      {showLoginPrompt && (
        <LoginPromptModal
          onClose={() => setShowLoginPrompt(false)}
          onLogin={openAuthModal}
          message="Sign in or create an account to view membership options."
        />
      )}
    </>
  );
};

export default ProProvider;
