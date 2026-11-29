import { PHASE_PRODUCTION_BUILD } from "next/constants.js";

// Single origin (Frontend rule 2): the browser only ever talks to this host.
// /v1/* is proxied to the API server-side, so Origin/Sec-Fetch-Site stay
// same-origin and the API's CSRF check passes unmodified. No CORS anywhere.
// API_ORIGIN is read when `next build`/`next dev` starts: rewrites are baked in at build time.
// `next dev` falls back to the local API port. `next build` refuses to guess (PRI-627): a
// production build without API_ORIGIN baked the dev default into the rewrites, and every /v1
// call on the sandbox stack then failed with ECONNREFUSED. Setting it at `next start` is too late.
export const DEV_API_ORIGIN = "http://127.0.0.1:3005";

/** @param {string} phase @param {{ API_ORIGIN?: string }} [env] */
export function resolveApiOrigin(phase, env = process.env) {
  if (env.API_ORIGIN) return env.API_ORIGIN;
  if (phase === PHASE_PRODUCTION_BUILD) {
    throw new Error(
      "API_ORIGIN must be set for `next build`: the /v1 and /export/v1 rewrites are baked in at build time. " +
        `Set it to the API this build will proxy to (local dev: ${DEV_API_ORIGIN}).`,
    );
  }
  return DEV_API_ORIGIN;
}

/** @type {(phase: string) => import("next").NextConfig} */
export default function nextConfig(phase) {
  const apiOrigin = resolveApiOrigin(phase);
  return {
    reactStrictMode: true,
    poweredByHeader: false,
    // @pane/excel-addin ships TypeScript source (the task pane's logic lives with the add-in).
    transpilePackages: ["@pane/excel-addin"],
    async rewrites() {
      return [
        { source: "/v1/:path*", destination: `${apiOrigin}/v1/:path*` },
        // Spreadsheet token routes (SECURITY.md §20). Settings pairs a token from the browser, same-origin,
        // and Power Query refreshes against this same address. Still no CORS: nothing here is cross-origin.
        { source: "/export/v1/:path*", destination: `${apiOrigin}/export/v1/:path*` },
      ];
    },
  };
}
