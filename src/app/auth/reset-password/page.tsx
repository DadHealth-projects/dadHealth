"use client";

import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import LimeButton from "@/components/LimeButton";

export default function ResetPasswordPage() {
  const tokenRef = useRef<string | null>(null);
  const initializedRef = useRef(false);
  const submittingRef = useRef(false);

  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    const params = new URLSearchParams(
      window.location.hash.slice(1)
    );

    const token = params.get("token_hash");

    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname
    );

    if (
      !token ||
      token.length < 16 ||
      token.length > 512 ||
      token !== token.trim()
    ) {
      setError(
        "This reset link is invalid or incomplete. Please request a new password reset email."
      );
      return;
    }

    tokenRef.current = token;
    setReady(true);
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (
      submittingRef.current ||
      !ready ||
      completed ||
      !tokenRef.current
    ) return;

    setError(null);

    if (Array.from(password).length < 15) {
      setError("Use at least 15 characters.");
      return;
    }

    if (password !== confirmation) {
      setError("Your passwords do not match.");
      return;
    }

    submittingRef.current = true;
    setLoading(true);
    setShowPassword(false);

    try {
      const response = await fetch("/api/auth/recovery", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        cache: "no-store",
        body: JSON.stringify({
          tokenHash: tokenRef.current,
          password,
        }),
      });

      const result = await response.json();

      if (response.ok && result.ok === true) {
        tokenRef.current = null;
        setPassword("");
        setConfirmation("");
        setReady(false);
        setCompleted(true);

        setMessage(
          result.sessionsRevoked === true
            ? "Password updated successfully. Return to Dad Health and sign in with your new password."
            : "Password updated, but we could not confirm that all previous sessions were signed out. Please contact Dad Health support."
        );

        return;
      }

      if (result.code === "rate_limited") {
        setError(
          "Too many attempts. Please wait and try again."
        );
        return;
      }

      if (result.code === "invalid_password") {
        setError(
          "Choose a password between 15 and 1024 characters."
        );
        return;
      }

      if (
        result.code === "invalid_recovery" ||
        result.requestNewLink === true
      ) {
        tokenRef.current = null;
        setReady(false);
        setPassword("");
        setConfirmation("");

        setError(
          result.code === "weak_password"
            ? "Choose a stronger, unique password and request a new reset email."
            : "This reset link could not be completed. Please request a new password reset email."
        );

        return;
      }

      setError(
        "Unable to complete your request. Please try again or request a new reset email."
      );
    } catch {
      setError(
        "Unable to confirm the password update. Check your connection and try signing in with your new password before requesting another reset."
      );
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <main className="min-h-screen flex items-center justify-center bg-background px-4 py-16 [overflow-wrap:anywhere]">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-8 shadow-sm">
        <h1 className="font-heading text-2xl font-extrabold uppercase tracking-wide">
          {completed ? "Password Updated" : "Set New Password"}
        </h1>

        {!completed && (
          <p className="mt-2 text-sm text-muted-foreground">
            Choose a strong, unique password for your Dad Health account.
          </p>
        )}

        {ready && !completed && (
          <form onSubmit={handleSubmit} className="mt-6 space-y-4">
            <div>
              <label
                htmlFor="new-password"
                className="mb-1.5 block text-xs font-heading font-bold uppercase tracking-wider text-muted-foreground"
              >
                New Password
              </label>

              <Input
                id="new-password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError(null);
                }}
                autoComplete="new-password"
                required
                minLength={15}
                maxLength={1024}
                disabled={loading}
                className="font-heading"
              />

              <p className="mt-2 text-xs text-muted-foreground">
                Use at least 15 characters. A long, unique passphrase works well.
              </p>
            </div>

            <div>
              <label
                htmlFor="confirm-password"
                className="mb-1.5 block text-xs font-heading font-bold uppercase tracking-wider text-muted-foreground"
              >
                Confirm Password
              </label>

              <Input
                id="confirm-password"
                type={showPassword ? "text" : "password"}
                value={confirmation}
                onChange={(e) => {
                  setConfirmation(e.target.value);
                  setError(null);
                }}
                autoComplete="new-password"
                required
                maxLength={1024}
                disabled={loading}
                className="font-heading"
              />
            </div>

            <button
              type="button"
              disabled={loading}
              aria-pressed={showPassword}
              onClick={() => setShowPassword((value) => !value)}
              className="text-xs font-heading font-bold uppercase text-muted-foreground hover:text-primary"
            >
              {showPassword ? "Hide passwords" : "Show passwords"}
            </button>

            <LimeButton type="submit" full disabled={loading}>
              {loading ? "UPDATING..." : "UPDATE PASSWORD"}
            </LimeButton>
          </form>
        )}

        {error && (
          <p role="alert" className="mt-4 text-sm text-destructive">
            {error}
          </p>
        )}

        {message && (
          <p role="status" className="mt-4 text-sm text-primary">
            {message}
          </p>
        )}

        {!ready && (
          <a
            href="/"
            className="mt-6 block text-center font-heading text-sm font-bold uppercase text-primary"
          >
            Return to Dad Health
          </a>
        )}
      </div>
    </main>
  );
}
