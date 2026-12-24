import { marketingPageHeroClass } from "@/components/marketing/marketingStyles";

export default function FreeProHero() {
  return (
    <div className="min-w-0">
      <div>
        <p className="font-heading text-xs font-bold uppercase tracking-[0.3em] text-primary sm:text-sm">
          Pricing
        </p>
        <h1 className={`mt-6 max-w-5xl ${marketingPageHeroClass}`}>
          One plan. Everything included.
        </h1>
        <p className="mt-7 max-w-3xl text-base leading-relaxed text-muted-foreground sm:text-xl">
          Try everything in Dad Health free for 7 days if eligible. Then £6.99 a month or £49.99 a year. Crisis support is always free.
        </p>
      </div>
    </div>
  );
}
