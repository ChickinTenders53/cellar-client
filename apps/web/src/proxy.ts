import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, newNonce, staticHeadersFor, surfaceFor } from "./security-headers";

// Next 16's name for middleware. Runs on every request (see matcher) so that
// every web response, including 404s and static assets, carries the headers.
export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const csp = buildCsp(nonce, process.env.NODE_ENV === "development", surfaceFor(request.nextUrl.pathname));

  // Next reads the nonce from the *request* CSP header and stamps it on its own scripts.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("x-pathname", request.nextUrl.pathname);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  for (const [name, value] of Object.entries(staticHeadersFor(request.nextUrl.pathname, request.nextUrl.searchParams))) response.headers.set(name, value);
  return response;
}

export const config = { matcher: "/:path*" };
