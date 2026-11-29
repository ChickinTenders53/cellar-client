import { PageHeader } from "@/components/page-header";
import { PrivacyLimits } from "@/components/privacy-limits";

export const metadata = { title: "What Cellar protects, and what it doesn't - Cellar" };

// Public: no session redirect and no data fetches, so signed-in and signed-out visitors both land here.
// It carries the full caveat, which is what lets the app pages link to it (SECURITY.md §15).
export default function PrivacyPage() {
  return (
    <div className="space-y-8">
      <PageHeader title="What Cellar protects, and what it doesn't" />
      <PrivacyLimits />
    </div>
  );
}
