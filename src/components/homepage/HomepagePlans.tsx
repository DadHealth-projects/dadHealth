import Link from "next/link";

const plans = [
  {
    title: "Dad Health membership",
    price: ["£6.99/month", "£49.99/year"],
    outcome: "7-day free trial for eligible members. Cancel any time.",
    features: [
      "Dad Health Score and deeper insights",
      "Daily check-in",
      "Personalised workouts and Meal Planner",
      "Full Community access",
      "Unlimited Dad Days",
      "Detailed weekly reports",
      "Crisis support is always free",
    ],
    highlighted: true,
  },
];

export default function HomepagePlans() {
  return (
    <section id="pro" className="scroll-mt-14 border-y border-border bg-background text-foreground">
      <div className="mx-auto grid min-w-0 max-w-7xl [overflow-wrap:anywhere] [&>*]:min-w-0 gap-8 px-5 py-14 sm:px-6 sm:py-16 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.4fr)] lg:items-center lg:gap-10 lg:px-8 lg:py-16 min-[1440px]:gap-16 min-[1440px]:py-20">
        <div>
          <h2 className="font-heading text-5xl font-extrabold uppercase leading-[0.9] tracking-[-0.025em] sm:text-6xl lg:text-5xl min-[1440px]:text-6xl">One plan.<br />Everything included.</h2>
          <p className="mt-5 max-w-md text-[15px] leading-relaxed text-muted-foreground sm:text-base">Everything in Dad Health, from day one.</p>
          <Link href="/pricing" className="mt-5 inline-flex min-h-11 items-center rounded-md font-heading text-sm font-extrabold uppercase tracking-[0.1em] text-primary transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            See pricing <span aria-hidden="true" className="ml-2">→</span>
          </Link>
        </div>
        <div className="grid w-full max-w-md gap-4 justify-self-center">
          {plans.map((plan) => (
            <article key={plan.title} className={`rounded-2xl border p-6 shadow-[0_0_20px_hsl(var(--primary)/0.05)] sm:p-7 ${plan.highlighted ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card"}`}>
              <div>
  <h3 className="font-heading text-3xl font-extrabold uppercase">
    {plan.title}
  </h3>

  {plan.price && (
    <div className="mt-4 grid grid-cols-2 divide-x divide-current/20 font-heading text-base font-extrabold leading-snug">
      {plan.price.map((price, index) => (
        <p
          key={price}
          className={
            index === 0
              ? "whitespace-nowrap pr-3"
              : "whitespace-nowrap pl-3"
          }
        >
          {price}
        </p>
      ))}
    </div>
  )}
</div>
              {plan.outcome && <p className="mt-4 text-sm leading-relaxed">{plan.outcome}</p>}
              <ul className={`mt-5 space-y-2 text-sm ${plan.highlighted ? "" : "text-muted-foreground"}`}>
                {plan.features.map((feature) => <li key={feature}>{feature}</li>)}
              </ul>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
