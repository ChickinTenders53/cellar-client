import { OfficeScript } from "@/components/addin/office-script";
import { Taskpane } from "@/components/addin/taskpane";

export const metadata = { title: "Cellar for Excel" };

// The only framed page (frame-ancestors: Office hosts, src/security-headers.ts). It renders no login form and makes
// no cookie-authenticated request: it holds a spreadsheet token and calls /export/v1/*.
export default function TaskpanePage() {
  return (
    <>
      <OfficeScript />
      <Taskpane />
    </>
  );
}
