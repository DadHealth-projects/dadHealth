import {
  marketingBodyClass,
  marketingSectionClass,
  marketingSectionHeadingClass,
} from "@/components/marketing/marketingStyles";

const questions = [
  {
    question: "Is Dad Health free?",
    answer:
      "Eligible members get 7 days free with everything included. Crisis support is always free.",
  },
  {
    question: "What does Dad Health cost?",
    answer:
      "£6.99/month or £49.99/year. Both billing options include everything in Dad Health. You can cancel any time.",
  },
  {
    question: "Can my employer provide Dad Health?",
    answer:
      "Dad Health for Business can provide Dad Health as a staff benefit. Employers never see an individual dad’s check-ins, mood, Journal, scores or activity logs.",
  },
];

export default function FreeProFaq() {
  return (
    <section className="bg-background text-foreground">
      <div className={marketingSectionClass}>
        <h2 className={marketingSectionHeadingClass}>
          Questions
        </h2>

        <div className="mt-10 grid gap-x-12 lg:grid-cols-2">
          {questions.map((item) => (
            <article key={item.question} className="border-t border-border py-6">
              <h3 className="font-heading text-2xl font-extrabold uppercase leading-none sm:text-3xl">
                {item.question}
              </h3>
              <p className={`mt-3 max-w-xl ${marketingBodyClass}`}>
                {item.answer}
              </p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
