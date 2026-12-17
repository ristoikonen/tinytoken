/**
 * Standardized HTTP Response & Same-Origin / CORS Security Helpers (utils/response.ts)
 *
 * - Disables wildcard (`*`) CORS globally across JSON and preflight responses.
 * - Restricts preflight (`OPTIONS`) and CORS headers to same-origin or explicit
 *   `CORS_ALLOWED_ORIGINS` allowlist entries.
 * - Enforces Fetch Metadata (`Sec-Fetch-Site`), `Origin`, and `Content-Type: application/json`
 *   verification on state-mutating `POST` routes to block cross-origin CSRF / `no-cors` attacks.
 */

const ADMIN_COOKIE_HTTPS = "__Host-tt_admin";
const ADMIN_COOKIE_HTTP = "tt_admin";
const ADMIN_SESSION_TTL_SEC = 8 * 60 * 60; // 8 hours
const MIN_PROD_ADMIN_TOKEN_LEN = 24;

function getConfiguredAllowedOrigins(): Set<string> {
  const raw = Bun.env.CORS_ALLOWED_ORIGINS ?? "";
  const allowed = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed && trimmed !== "*") {
      allowed.add(trimmed);
    }
  }
  return allowed;
}

/**
 * Returns the canonical public origin (`APP_PUBLIC_ORIGIN` behind Caddy/reverse proxies,
 * falling back to `new URL(req.url).origin` for direct local requests).
 */
export function getExpectedOrigin(req: Request): string | null {
  const configured = Bun.env.APP_PUBLIC_ORIGIN?.trim();
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      return null;
    }
  }
  try {
    return new URL(req.url).origin;
  } catch {
    return null;
  }
}

export function isHttpsOrigin(req?: Request): boolean {
  const configured = Bun.env.APP_PUBLIC_ORIGIN?.trim();
  if (configured) return configured.toLowerCase().startsWith("https://");
  if (req) {
    if (req.url.toLowerCase().startsWith("https://")) return true;
    if (req.headers.get("x-forwarded-proto")?.trim().toLowerCase() === "https") return true;
  }
  return false;
}

export function isLocalDevHost(): boolean {
  if (Bun.env.NODE_ENV === "test") return true;
  const host = (Bun.env.APP_HOST ?? "localhost").trim().toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Resolves a validated, non-wildcard origin if `req`'s `Origin` matches the canonical server origin
 * or an explicit entry in `CORS_ALLOWED_ORIGINS`. Returns `null` for disallowed or missing origins.
 */
export function resolveAllowedOrigin(req?: Request): string | null {
  if (!req) return null;
  const origin = req.headers.get("origin")?.trim();
  if (!origin || origin === "null" || origin === "*") {
    return null;
  }

  const expectedOrigin = getExpectedOrigin(req);
  if (expectedOrigin && origin === expectedOrigin) {
    return origin;
  }

  const configured = getConfiguredAllowedOrigins();
  return configured.has(origin) ? origin : null;
}

/**
 * Length-safe constant-time string comparison using fixed 32-byte SHA-256 digests
 * via Bun native `Bun.CryptoHasher` (prevents secret length timing leaks).
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const digestA = new Bun.CryptoHasher("sha256").update(a).digest();
  const digestB = new Bun.CryptoHasher("sha256").update(b).digest();
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= (digestA[i] ?? 0) ^ (digestB[i] ?? 0);
  }
  return diff === 0;
}

function getConfiguredAdminToken(): string | null {
  const raw = Bun.env.TINYTOKEN_ADMIN_TOKEN?.trim();
  return raw ? raw : null;
}

function isAdminTokenWeakForProduction(token: string): boolean {
  return !isLocalDevHost() && token.length < MIN_PROD_ADMIN_TOKEN_LEN;
}

function signAdminSession(expSec: number, secret: string): string {
  const mac = new Bun.CryptoHasher("sha256", secret)
    .update(`tt-admin-session-v1:${expSec}`)
    .digest("hex");
  return `v1.${expSec}.${mac}`;
}

function parseCookieValue(cookieHeader: string, name: string): string | null {
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

/**
 * Mints a stateless HMAC-SHA256 `HttpOnly; SameSite=Strict` admin session `Set-Cookie` header.
 * Uses `__Host-` prefix + `Secure` when served over HTTPS (`APP_PUBLIC_ORIGIN=https://...`).
 */
export function createAdminSessionCookie(req?: Request, ttlSec = ADMIN_SESSION_TTL_SEC): string | null {
  const secret = getConfiguredAdminToken();
  if (!secret || isAdminTokenWeakForProduction(secret)) return null;
  const expSec = Math.floor(Date.now() / 1000) + ttlSec;
  const tokenVal = signAdminSession(expSec, secret);
  const https = isHttpsOrigin(req);
  const name = https ? ADMIN_COOKIE_HTTPS : ADMIN_COOKIE_HTTP;
  const secureAttr = https ? "; Secure" : "";
  return `${name}=${tokenVal}; HttpOnly${secureAttr}; SameSite=Strict; Path=/; Max-Age=${ttlSec}`;
}

export function clearAdminSessionCookie(req?: Request): string {
  const https = isHttpsOrigin(req);
  const name = https ? ADMIN_COOKIE_HTTPS : ADMIN_COOKIE_HTTP;
  const secureAttr = https ? "; Secure" : "";
  return `${name}=; HttpOnly${secureAttr}; SameSite=Strict; Path=/; Max-Age=0`;
}

export function hasValidAdminSessionCookie(req?: Request): boolean {
  const secret = getConfiguredAdminToken();
  if (!secret || !req || isAdminTokenWeakForProduction(secret)) return false;
  const cookieHeader = req.headers.get("cookie");
  if (!cookieHeader) return false;

  const https = isHttpsOrigin(req);
  const rawVal = https
    ? parseCookieValue(cookieHeader, ADMIN_COOKIE_HTTPS)
    : (parseCookieValue(cookieHeader, ADMIN_COOKIE_HTTP) ??
      parseCookieValue(cookieHeader, ADMIN_COOKIE_HTTPS));
  if (!rawVal) return false;

  const parts = rawVal.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const expSec = Number(parts[1]);
  if (!Number.isSafeInteger(expSec) || expSec <= Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = signAdminSession(expSec, secret);
  return constantTimeEquals(rawVal, expected);
}

export function isAdminAuthenticated(req?: Request): boolean {
  const secret = getConfiguredAdminToken();
  if (!secret || !req || isAdminTokenWeakForProduction(secret)) return false;

  if (hasValidAdminSessionCookie(req)) return true;

  const authHeader = req.headers.get("authorization") ?? "";
  const bearerMatch = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  const bearer = bearerMatch?.[1]?.trim() ?? "";
  const headerToken = req.headers.get("x-admin-token")?.trim() ?? "";
  const candidate = bearer || headerToken;
  return Boolean(candidate && constantTimeEquals(candidate, secret));
}

export type OriginalAssetAccessMode = "disabled" | "admin" | "public";

/**
 * Resolves deployment capability mode for serving original un-tokenized files
 * (`GET /api/image/:name` and `GET /api/document/:name`):
 * - `"disabled"`: Never serve raw originals (tokens + Section III previews only).
 * - `"admin"`: Require valid admin session cookie or `TINYTOKEN_ADMIN_TOKEN` Bearer/header.
 * - `"public"`: Serve originals openly (intended for local desktop / public galleries).
 *
 * Defaults to `"disabled"` when `TINYTOKEN_ADMIN_TOKEN` is configured or on non-localhost hosts,
 * and `"public"` for local desktop development.
 */
export function getOriginalAssetAccessMode(): OriginalAssetAccessMode {
  const raw = Bun.env.ORIGINAL_ASSET_ACCESS?.trim().toLowerCase();
  if (raw === "disabled" || raw === "admin" || raw === "public") {
    return raw;
  }
  return getConfiguredAdminToken() || !isLocalDevHost() ? "disabled" : "public";
}

/**
 * Verifies admin authentication via `HttpOnly` session cookie, `Authorization: Bearer <token>`
 * (case-insensitive), or `X-Admin-Token`. Returns `401`/`403`/`503` when unauthorized, or `null` when valid.
 */
export function verifyAdminToken(req?: Request): Response | null {
  const requiredToken = getConfiguredAdminToken();
  if (!requiredToken) {
    return errorResponse("Administrator token is not configured on this server", 403);
  }
  if (isAdminTokenWeakForProduction(requiredToken)) {
    return errorResponse(
      `Administrator token must be at least ${MIN_PROD_ADMIN_TOKEN_LEN} characters on non-localhost deployments`,
      503,
    );
  }
  if (!req) {
    return errorResponse("Missing request context for authenticated operation", 401);
  }
  if (!isAdminAuthenticated(req)) {
    return errorResponse("Unauthorized request", 401);
  }
  return null;
}

/**
 * Enforces `ORIGINAL_ASSET_ACCESS` capability policy on `/api/image/:name` and `/api/document/:name`.
 */
export function authorizeOriginalAssetAccess(req?: Request): Response | null {
  const mode = getOriginalAssetAccessMode();
  if (mode === "disabled") {
    return errorResponse("Original asset access is disabled in this deployment", 403);
  }
  if (mode === "admin") {
    return verifyAdminToken(req);
  }
  return null;
}

/**
 * Verifies same-origin browser CSRF protections (`Sec-Fetch-Site`, `Origin`/`Referer` vs
 * canonical `APP_PUBLIC_ORIGIN`, and non-simple `Content-Type`).
 */
export function verifySameOriginHeaders(req?: Request, allowedContentTypes?: string[]): Response | null {
  if (!req) {
    return errorResponse("Missing request context for mutating operation", 403);
  }

  // 1. W3C Fetch Metadata check (browser-enforced, unspoofable from web JS)
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return errorResponse("Cross-origin POST forbidden (Sec-Fetch-Site)", 403);
  }

  // 2. Strict Origin header verification against canonical APP_PUBLIC_ORIGIN (supports Caddy TLS proxy)
  const expectedOrigin = getExpectedOrigin(req);
  if (!expectedOrigin) {
    return errorResponse("Invalid server origin configuration", 400);
  }

  const origin = req.headers.get("origin")?.trim();
  if (origin && origin !== expectedOrigin) {
    return errorResponse("Cross-origin POST forbidden (Origin mismatch)", 403);
  }

  // Fallback Referer check if browser omitted Origin/Sec-Fetch-Site
  if (!origin && !secFetchSite) {
    const referer = req.headers.get("referer")?.trim();
    if (referer) {
      try {
        if (new URL(referer).origin !== expectedOrigin) {
          return errorResponse("Cross-origin POST forbidden (Referer mismatch)", 403);
        }
      } catch {
        return errorResponse("Malformed Referer header", 403);
      }
    }
  }

  // 3. Require non-simple Content-Type so HTML `<form>` and `fetch(..., { mode: "no-cors" })`
  //    simple cross-origin requests cannot bypass preflight checks.
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  const allowed = allowedContentTypes ?? ["application/json"];
  const matches = allowed.some((type) => contentType.includes(type));
  if (!matches) {
    return errorResponse(`Mutating endpoints require Content-Type: ${allowed.join(" or ")}`, 415);
  }

  return null;
}

/**
 * Guards state-mutating `POST` endpoints against unauthorized writes and cross-origin CSRF.
 * - Fails CLOSED on non-localhost deployments when `TINYTOKEN_ADMIN_TOKEN` is unset or weak.
 * - Accepts stateless `HttpOnly; SameSite=Strict` admin cookie or Bearer/`X-Admin-Token`.
 */
export function verifySameOriginMutation(req?: Request, allowedContentTypes?: string[]): Response | null {
  if (!req) {
    return errorResponse("Missing request context for mutating operation", 403);
  }

  const requiredToken = getConfiguredAdminToken();
  if (requiredToken) {
    const unauthorized = verifyAdminToken(req);
    if (unauthorized) return unauthorized;
  } else if (!isLocalDevHost() && Bun.env.TINYTOKEN_ALLOW_UNAUTHENTICATED_MUTATIONS !== "true") {
    return errorResponse(
      "Mutations disabled: TINYTOKEN_ADMIN_TOKEN must be configured on non-localhost deployments",
      503,
    );
  }

  return verifySameOriginHeaders(req, allowedContentTypes);
}

/**
 * Strict Content Security Policy for TinyToken HTML documents.
 * - `script-src 'self'` disallows inline scripts, inline event handlers, and third-party JS.
 * - `frame-ancestors 'none'` blocks clickjacking alongside `X-Frame-Options: DENY`.
 * - HSTS is intentionally omitted here because Caddy terminates TLS on `api.risukko.com`.
 * - COOP/COEP/CORP are intentionally deferred unless cross-origin isolation is required.
 */
export const HTML_CSP_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const API_CSP_POLICY = "default-src 'none'; frame-ancestors 'none'";

export function isCspReportOnly(): boolean {
  return Bun.env.CSP_REPORT_ONLY === "true";
}

/**
 * Applies baseline HTTP security headers in-place to an existing Response without
 * consuming or cloning streaming bodies, and without overwriting handler-specific
 * policies (such as SVG preview sandbox CSP).
 */
export function applyBaselineSecurityHeaders(
  res: Response,
  options: { isHtml?: boolean } = {},
): Response {
  const h = res.headers;
  if (!h.has("X-Content-Type-Options")) {
    h.set("X-Content-Type-Options", "nosniff");
  }
  if (!h.has("Referrer-Policy")) {
    h.set("Referrer-Policy", "no-referrer");
  }
  if (!h.has("X-Frame-Options")) {
    h.set("X-Frame-Options", "DENY");
  }

  const hasCsp =
    h.has("Content-Security-Policy") || h.has("Content-Security-Policy-Report-Only");
  if (!hasCsp) {
    if (options.isHtml) {
      const headerName = isCspReportOnly()
        ? "Content-Security-Policy-Report-Only"
        : "Content-Security-Policy";
      h.set(headerName, HTML_CSP_POLICY);
    } else {
      h.set("Content-Security-Policy", API_CSP_POLICY);
    }
  }

  return res;
}

export type ResponseBody = ConstructorParameters<typeof Response>[0];

/**
 * Creates a standardized HTML document response with strict CSP and baseline headers.
 */
export function htmlResponse(
  body: ResponseBody,
  status = 200,
): Response {
  const res = new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
    },
  });
  return applyBaselineSecurityHeaders(res, { isHtml: true });
}

/**
 * Creates a standardized static asset response with explicit MIME type and baseline headers.
 */
export function assetResponse(
  body: ResponseBody,
  contentType: string,
  cacheControl = "no-cache",
): Response {
  const res = new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
    },
  });
  return applyBaselineSecurityHeaders(res);
}

/**
 * Creates a standardized JSON response.
 * CORS is disabled by default (`enableCors = false`) and wildcard origins (`*`) are never emitted.
 */
export function jsonResponse<T>(
  data: T,
  status = 200,
  enableCors = false,
  allowOrigin = "",
): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": API_CSP_POLICY,
  };

  if (enableCors && allowOrigin && allowOrigin !== "*") {
    headers["Access-Control-Allow-Origin"] = allowOrigin;
    headers["Access-Control-Allow-Methods"] = "GET, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, X-Session-ID, X-Correlation-ID";
    headers["Vary"] = "Origin";
  }

  return new Response(JSON.stringify(data), {
    status,
    headers,
  });
}

/**
 * Handles `OPTIONS` preflight requests strictly for same-origin or explicitly allowlisted origins.
 * Cross-origin preflights from untrusted websites receive `403 Forbidden` with zero CORS headers.
 */
export function corsResponse(
  req?: Request,
  status = 204,
): Response {
  const allowedOrigin = resolveAllowedOrigin(req);
  if (!allowedOrigin) {
    return errorResponse("Cross-origin preflight forbidden", 403);
  }

  const expectedOrigin = req ? getExpectedOrigin(req) : null;
  const isSameOrigin = Boolean(expectedOrigin && allowedOrigin === expectedOrigin);

  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": isSameOrigin ? "GET, POST, OPTIONS" : "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token, X-Session-ID, X-Correlation-ID",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  };

  return new Response(null, {
    status,
    headers,
  });
}

export function fileResponse(
  body: any,
  fileType = "",
  options: { allowSameOriginFrame?: boolean; cacheControl?: string } = {},
): Response {
  const allowFrame = Boolean(options.allowSameOriginFrame);
  const cacheControl =
    options.cacheControl ??
    (getOriginalAssetAccessMode() === "admin" ? "private, no-store" : "public, max-age=3600");
  const headers: Record<string, string> = {
    "Content-Type": fileType || body?.type || "application/octet-stream",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": allowFrame ? "SAMEORIGIN" : "DENY",
    "Content-Security-Policy": allowFrame
      ? "frame-ancestors 'self'"
      : API_CSP_POLICY,
  };

  return new Response(body, {
    status: 200,
    headers,
  });
}

/**
 * Creates a standardized error JSON Response (CORS disabled by default, wildcard never emitted).
 */
export function errorResponse(
  message: string,
  status = 400,
  enableCors = false,
  allowOrigin = "",
): Response {
  return jsonResponse(
    {
      success: false,
      error: message,
      timestamp: new Date().toISOString(), // AS ISO 8601 UTC
    },
    status,
    enableCors,
    allowOrigin,
  );
}
