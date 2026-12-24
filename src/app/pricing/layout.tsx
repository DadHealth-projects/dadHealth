import { createMarketingMetadata } from "@/lib/marketingMetadata";

export const metadata = createMarketingMetadata({
  title: "Pricing",
  description: "One Dad Health membership. Seven-day free trial for eligible members, then £6.99 monthly or £49.99 annually. Crisis support is always free.",
  path: "/pricing",
});

export default function PricingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
