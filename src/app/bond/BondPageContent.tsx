"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import HomepageFooter from "@/components/homepage/HomepageFooter";
import HomepageHeader from "@/components/homepage/HomepageHeader";

export default function BondPageContent() {
  const searchParams = useSearchParams();
  const section = searchParams.get("section");
  const isCoParenting = section === "coparenting";

  let content: ReactNode;

  if (isCoParenting) {
    content = (
      <section className="mx-auto w-full max-w-3xl px-5 py-16 sm:px-6 lg:py-20">
        <h1 className="font-heading text-4xl font-extrabold uppercase leading-none sm:text-5xl">
          Shared calendar unavailable
        </h1>
        <p className="mt-5 text-muted-foreground">
          The shared calendar is no longer available in Dad Health.
        </p>
        <Link
          href="/bond"
          className="mt-8 inline-flex min-h-11 items-center bg-primary px-5 font-heading text-sm font-extrabold uppercase tracking-wider text-primary-foreground"
        >
          Back to Bond
        </Link>
      </section>
    );
  } else {
    content = (
      <section className="mx-auto flex w-full max-w-7xl flex-1 items-center px-5 py-20 sm:px-6 lg:px-8">
        <div className="max-w-2xl">
          <p className="font-heading text-sm font-extrabold uppercase tracking-[0.18em] text-primary">
            Bond
          </p>
          <h1 className="mt-4 font-heading text-5xl font-extrabold uppercase leading-[0.92] sm:text-6xl">
            Bond lives in the Dad Health app.
          </h1>
          <p className="mt-6 max-w-xl text-base leading-relaxed text-muted-foreground">
            Use the app for Dad Days, milestones, Present Dad Mode and Cook Together.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link
              href="/#download"
              className="inline-flex min-h-11 items-center bg-primary px-5 font-heading text-sm font-extrabold uppercase tracking-wider text-primary-foreground"
            >
              Get the app
            </Link>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col overflow-x-hidden bg-background text-foreground [overflow-wrap:anywhere]">
      <HomepageHeader />
      <main className="flex flex-1 flex-col">{content}</main>
      <HomepageFooter />
    </div>
  );
}
