"use client";

import { usePathname } from "next/navigation";
import AnalyticsConsent from "./AnalyticsConsent";

export default function RouteAnalyticsConsent() {
  const pathname = usePathname();

  if (
    !pathname ||
    pathname === "/auth" ||
    pathname === "/privacy-request/confirm" ||
    pathname.startsWith("/auth/")
  ) {
    return null;
  }

  return <AnalyticsConsent />;
}
