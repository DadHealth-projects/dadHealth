import HomepageHeader from "@/components/homepage/HomepageHeader";
import HowItWorksHero from "@/components/howitworks/HowItWorksHero";
import HowItWorksScore from "@/components/howitworks/HowItWorksScore";
import HowItWorksPillars from "@/components/howitworks/HowItWorksPillars";
import HowItWorksLogging from "@/components/howitworks/HowItWorksLogging";
import HowItWorksSteps from "@/components/howitworks/HowItWorksSteps";
import HowItWorksDownload from "@/components/howitworks/HowItWorksDownload";
import HomepageCrisis from "@/components/homepage/HomepageCrisis";
import HomepageFooter from "@/components/homepage/HomepageFooter";
import { createMarketingMetadata } from "@/lib/marketingMetadata";

export const metadata = createMarketingMetadata({
  title: "How the Dad Health Score Works",
  description:
    "Discover how the Dad Health Score brings mental wellbeing, fitness and family bonding together to help dads build healthier daily habits.",
  path: "/howitworks",
});

export default function HowItWorksPage() {
  return (
    <div className="min-h-screen overflow-x-hidden bg-background text-foreground">
      <HomepageHeader />
      <main>
        <HowItWorksHero />
        <HowItWorksScore />
        <HowItWorksPillars />
        <HowItWorksLogging />
        <HowItWorksSteps />
        <HowItWorksDownload />
        <HomepageCrisis />
      </main>
      <HomepageFooter />
    </div>
  );
}
