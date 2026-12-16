import HomepageHeader from "@/components/homepage/HomepageHeader";
import HomepageHero from "@/components/homepage/HomepageHero";
import HomepageHowItWorks from "@/components/homepage/HomepageHowItWorks";
import HappeningStrip from "@/components/homepage/HappeningStrip";
import HomepagePlans from "@/components/homepage/HomepagePlans";
import HomepageCircles from "@/components/homepage/HomepageCircles";
import HomepageFounder from "@/components/homepage/HomepageFounder";
import HomepageWaitlist from "@/components/homepage/HomepageWaitlist";
import HomepageCrisis from "@/components/homepage/HomepageCrisis";
import HomepagePrivacy from "@/components/homepage/HomepagePrivacy";
import HomepageFooter from "@/components/homepage/HomepageFooter";
import WebsiteStructuredData from "@/components/marketing/WebsiteStructuredData";
import { getLiveHappenings } from "@/lib/happenings";
import { createMarketingMetadata } from "@/lib/marketingMetadata";

export const metadata = createMarketingMetadata({
  title: "Dad Health - Fitness, Mental Wellbeing & Parenting for Dads",
  description:
    "Build healthier habits with Dad Health, the wellbeing, fitness and parenting app for dads. Track your Mind, Body and Bond and take one step each day.",
  path: "/",
  absoluteTitle: true,
});

export const dynamic = "force-dynamic";

export default async function Homepage() {
  const happenings = await getLiveHappenings();

  return (
    <div className="min-h-screen overflow-x-hidden bg-background text-foreground">
      <WebsiteStructuredData />
      <HomepageHeader />
      <main>
        <HomepageHero />
        <HomepageFounder />
        <HomepageCircles />
        <HomepageHowItWorks />
        <HappeningStrip items={happenings} />
        <HomepagePlans />
        <HomepagePrivacy />
        <HomepageWaitlist />
        <HomepageCrisis />
      </main>
      <HomepageFooter />
    </div>
  );
}
