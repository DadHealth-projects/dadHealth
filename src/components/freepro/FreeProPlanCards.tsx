const membershipFeatures = [
  "Dad Health Score, pillar trends and deeper insights",
  "Daily check-in",
  "Breathing and Journal",
  "Basic and personalised AI workouts",
  "Meal Planner",
  "Manual Mind, Body and Bond logging",
  "Full Community access",
  "Unlimited Dad Days",
  "Detailed weekly reports",
  "One streak freeze per week",
];

function FeatureList({ features, muted = false }: { features: string[]; muted?: boolean }) {
  return (
    <ul className={`mt-7 space-y-4 text-[15px] sm:text-base ${muted ? "text-muted-foreground" : "text-primary-foreground"}`}>
      {features.map((feature) => (
        <li key={feature} className="flex gap-3 leading-relaxed">
          <span aria-hidden="true" className={`mt-2 size-2 shrink-0 ${muted ? "bg-primary" : "bg-primary-foreground"}`} />
          <span>{feature}</span>
        </li>
      ))}
    </ul>
  );
}

export default function FreeProPlanCards() {
  return (
    <div className="min-w-0">
      <div className="grid">
        <article className="w-full max-w-xl justify-self-center rounded-2xl border border-primary bg-primary p-5 text-primary-foreground shadow-[0_0_24px_hsl(var(--primary)/0.12)] sm:p-7">
          <h2 className="font-heading text-4xl font-extrabold uppercase leading-none sm:text-5xl">Dad Health membership</h2>
          <p className="mt-4 font-heading text-xl font-extrabold">£6.99/month or £49.99/year</p>
          <p className="mt-4 text-sm leading-relaxed">
            7-day free trial for eligible members. Cancel any time.
          </p>
          <FeatureList features={membershipFeatures} />
          <p className="mt-7 font-medium">Crisis support is always free.</p>
        </article>
      </div>
    </div>
  );
}
