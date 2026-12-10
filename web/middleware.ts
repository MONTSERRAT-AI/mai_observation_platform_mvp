import { NextResponse, type NextRequest } from "next/server";
import { getSessionCookie } from "better-auth/cookies";
import { legacyRedirectTarget } from "./lib/publicOrigins";

/**
 * OPTIMISTIC auth UX only — NOT the security gate.
 *
 * Per CVE-2025-29927, middleware can be bypassed, so it must never be the sole
 * authorization check. The real gate is the data layer (requireTenant /
 * getCurrentTenantId, run in server components/actions). Here we only:
 *   1. Expose the requested path as `x-pathname` so the data layer can build a
 *      ?redirect back-link.
 *   2. Fast-redirect to /login when there's no session COOKIE (a presence check,
 *      not validation — no DB/crypto) on a protected path, so logged-out users
 *      don't briefly render a protected page before the data layer bounces them.
 * A forged cookie passes here but is still rejected by the data layer.
 */
// /invite is public: the accept page handles its own auth (prompting sign-in
// while preserving the token in the URL) and the real gate is the accept action
// at the data layer. (Middleware can't carry the token through its /login bounce.)
// /api/handoff is the MACHINE handoff API: cookieless Bearer-token requests must
// reach the route (which does its own auth) instead of being redirected to /login.
// /api/health is the public uptime probe: it must return 200/503 cookieless.
// /api/scheduling is the MACHINE scheduling API (Bearer token, like /api/handoff).
// /api/crm is the MACHINE CRM API (Bearer token, like /api/handoff) — C-5.
// /api/catalog is the MACHINE product-catalog API (Bearer token + catalog.read, like
// /api/crm). It shipped without this entry, so every cookieless call got a 307 to /login
// (production answered exactly that); the route tests import the handler and never saw it.
// /book is the PUBLIC booking page and /api/booking its public endpoints — both
// cookieless and self-protected (site-slug scoping + rate limiting).
// /resena is the PUBLIC review page and /api/resena its submit endpoint — cookieless,
// protected by the signed link token (web/lib/reviewLink.ts) and rate limiting.
// /forgot-password and /reset-password are the account-recovery pages: their
// whole audience is logged-out users, so they must never bounce to /login.
//
// /api/meetings/v1/jobs and /api/meetings/v1/maintenance are the WORKER API:
// cookieless Bearer-token requests from the GPU worker, same shape as
// /api/handoff and /api/crm. Without them here the worker got a 307 to /login
// instead of JSON on all six machine routes, and no test saw it — the route
// tests import and invoke the handler, so they never traverse middleware.
//
// Deliberately NOT the whole /api/meetings subtree: the five session routes
// under /api/meetings/v1/meetings/** must keep bouncing to /login without a
// cookie, exactly as they do today. Their real gate is resolveAppScope at the
// data layer; the middleware bounce is the UX half, and dropping it would be a
// silent widening nobody asked for.
//
// /api/account/session is the browser's view of its OWN session deadline (SessionGuard). It
// answers 401 JSON itself when the session is gone — a 307 to /login would hand the guard an
// HTML page instead of telling it the session ended.
const PUBLIC_PREFIXES = [
  "/api/account/session",
  "/login",
  "/signup",
  "/logout",
  "/forgot-password",
  "/reset-password",
  "/api/auth",
  "/invite",
  "/api/handoff",
  "/api/health",
  "/api/scheduling",
  "/api/crm",
  "/api/catalog",
  "/api/booking",
  "/book",
  "/api/resena",
  "/resena",
  // The public privacy policy — Meta requires it reachable to keep the app Live.
  "/privacidad",
  "/api/meetings/v1/jobs",
  "/api/meetings/v1/maintenance",
  // Per-job HMAC grant, checked by every handler before accessing a business.
  "/api/native-assistant/v1/jobs",
];

export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;

  // Custom domain: browser pages on an OLD host (PUBLIC_LEGACY_ORIGINS) move to the canonical
  // origin (BETTER_AUTH_URL); APIs, /book and /resena keep answering there (web/lib/publicOrigins.ts).
  const moved = legacyRedirectTarget({
    host: request.headers.get("x-forwarded-host") ?? request.headers.get("host"),
    pathname,
    search: request.nextUrl.search,
    method: request.method,
  });
  if (moved) return NextResponse.redirect(moved, 308);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-pathname", pathname);
  // The query string too, so the server can read URL-expressed scope (the inbox's
  // ?workflow=, W-2) the same way it reads a workflow path segment — seeding the scope
  // provider on hard-load with no flash.
  requestHeaders.set("x-search", request.nextUrl.search);

  // Only the signature/challenge-protected Meta receiver is cookieless. Account
  // management and OAuth callbacks still require the browser session.
  const isPublic = pathname === '/api/inbox-channels/meta' || PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  if (!isPublic && !getSessionCookie(request)) {
    const url = new URL("/login", request.url);
    // Path AND query, so e.g. Agenda reopens on the same week after signing in.
    url.searchParams.set("redirect", `${pathname}${request.nextUrl.search}`);
    return NextResponse.redirect(url);
  }

  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  // Run on everything except Next internals and static assets.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
