import { headers } from "next/headers";
import { OFFICE_JS_ORIGIN } from "@/security-headers";

// Office.js assigns null to history.pushState and replaceState when it loads (PRI-627), and the Next.js router
// calls both on hydration. Before it runs, pin each to the browser's own function: reads return it, and an
// assignment of anything but a function is ignored. Inline and nonced, like the bootstrap; no 'unsafe-inline'.
const KEEP_HISTORY = `(function(){var h=window.history;["pushState","replaceState"].forEach(function(k){var f=h[k];if(typeof f!=="function")return;Object.defineProperty(h,k,{configurable:true,get:function(){return f},set:function(v){if(typeof v==="function")f=v}})})})();`;

// Office.js, from Microsoft's CDN (SECURITY.md §20.5): the one third-party script, on the two add-in pages only.
// Carries the request's CSP nonce; strict-dynamic lets it load the host-specific files it needs.
export async function OfficeScript() {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <>
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: KEEP_HISTORY }} />
      <script src={`${OFFICE_JS_ORIGIN}/lib/1/hosted/office.js`} nonce={nonce} async={false} />
    </>
  );
}
