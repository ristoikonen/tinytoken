/**
 * Standardized HTTP Response & Same-Origin / CORS Security Helpers (utils/response.ts)
 *
 * - Disables wildcard (`*`) CORS globally across JSON and preflight responses.
 * - Restricts preflight (`OPTIONS`) and CORS headers to same-origin or explicit
 *   `CORS_ALLOWED_ORIGINS` allowlist entries.
 * - Enforces Fetch Metadata (`Sec-Fetch-Site`), `Origin`, and `Content-Type: application/json`
 *   verification on state-mutating `POST` routes to block cross-origin CSRF / `no-cors` attacks.
 */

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
 * Resolves a validated, non-wildcard origin if `req`'s `Origin` matches the server's own origin
 * or an explicit entry in `CORS_ALLOWED_ORIGINS`. Returns `null` for disallowed or missing origins.
 */
export function resolveAllowedOrigin(req?: Request): string | null {
  if (!req) return null;
  const origin = req.headers.get("origin")?.trim();
  if (!origin || origin === "null" || origin === "*") {
    return null;
  }

  try {
    const serverOrigin = new URL(req.url).origin;
    if (origin === serverOrigin) {
      return origin;
    }
  } catch {
    return null;
  }

  const configured = getConfiguredAllowedOrigins();
  return configured.has(origin) ? origin : null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const bufA = enc.encode(a);
  const bufB = enc.encode(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
  }
  return diff === 0;
}

export type OriginalAssetAccessMode = "disabled" | "admin" | "public";

/**
 * Resolves deployment capability mode for serving original un-tokenized files
 * (`GET /api/image/:name` and `GET /api/document/:name`):
 * - `"disabled"`: Never serve raw originals (tokens + Section III previews only).
 * - `"admin"`: Require valid `TINYTOKEN_ADMIN_TOKEN` (Bearer or `X-Admin-Token`).
 * - `"public"`: Serve originals openly (intended for local desktop / public galleries).
 *
 * Defaults to `"disabled"` when `TINYTOKEN_ADMIN_TOKEN` is configured (protected deployment),
 * and `"public"` otherwise (local desktop development).
 */
export function getOriginalAssetAccessMode(): OriginalAssetAccessMode {
  const raw = Bun.env.ORIGINAL_ASSET_ACCESS?.trim().toLowerCase();
  if (raw === "disabled" || raw === "admin" || raw === "public") {
    return raw;
  }
  return Bun.env.TINYTOKEN_ADMIN_TOKEN?.trim() ? "disabled" : "public";
}

/**
 * Verifies `TINYTOKEN_ADMIN_TOKEN` via `Authorization: Bearer <token>` or `X-Admin-Token`.
 * Returns a `401`/`403` error Response when unauthorized, or `null` when valid.
 */
export function verifyAdminToken(req?: Request): Response | null {
  const requiredToken = Bun.env.TINYTOKEN_ADMIN_TOKEN?.trim();
  if (!requiredToken) {
    return errorResponse("Administrator token is not configured on this server", 403);
  }
  if (!req) {
    return errorResponse("Missing request context for authenticated operation", 401);
  }
  const authHeader = req.headers.get("authorization") ?? "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const headerToken = req.headers.get("x-admin-token")?.trim() ?? "";
  const candidate = bearer || headerToken;
  if (!candidate || !constantTimeEquals(candidate, requiredToken)) {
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
 * Guards destructive or CPU-intensive `POST` endpoints (`/api/index/rebuild`, `/api/token/:id/mutate`)
 * against cross-origin browser requests (`fetch`, `XMLHttpRequest`, `<form>`, and `mode: "no-cors"`).
 * Returns a `403`/`401`/`415` error `Response` when blocked, or `null` when safe to proceed.
 */
export function verifySameOriginMutation(req?: Request, allowedContentTypes?: string[]): Response | null {
  if (!req) {
    return errorResponse("Missing request context for mutating operation", 403);
  }

  // 1. Optional Admin Bearer / Header token enforcement when TINYTOKEN_ADMIN_TOKEN is configured
  const requiredToken = Bun.env.TINYTOKEN_ADMIN_TOKEN?.trim();
  if (requiredToken) {
    const unauthorized = verifyAdminToken(req);
    if (unauthorized) return unauthorized;
  }

  // 2. W3C Fetch Metadata check (browser-enforced, unspoofable from web JS)
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return errorResponse("Cross-origin POST forbidden (Sec-Fetch-Site)", 403);
  }

  // 3. Strict Origin header verification (sent by browsers on all CORS and same/cross-origin POSTs)
  let serverOrigin: string;
  try {
    serverOrigin = new URL(req.url).origin;
  } catch {
    return errorResponse("Invalid request URL", 400);
  }

  const origin = req.headers.get("origin")?.trim();
  if (origin && origin !== serverOrigin) {
    return errorResponse("Cross-origin POST forbidden (Origin mismatch)", 403);
  }

  // Fallback Referer check if browser omitted Origin/Sec-Fetch-Site
  if (!origin && !secFetchSite) {
    const referer = req.headers.get("referer")?.trim();
    if (referer) {
      try {
        if (new URL(referer).origin !== serverOrigin) {
          return errorResponse("Cross-origin POST forbidden (Referer mismatch)", 403);
        }
      } catch {
        return errorResponse("Malformed Referer header", 403);
      }
    }
  }

  // 4. Require non-simple Content-Type so HTML `<form>` and `fetch(..., { mode: "no-cors" })`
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
  cacheControl = "public, max-age=3600",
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

  const isSameOrigin = (() => {
    try {
      return req ? allowedOrigin === new URL(req.url).origin : false;
    } catch {
      return false;
    }
  })();

  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": isSameOrigin ? "GET, POST, OPTIONS" : "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Session-ID, X-Correlation-ID",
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
  options: { allowSameOriginFrame?: boolean } = {},
): Response {
  const allowFrame = Boolean(options.allowSameOriginFrame);
  const headers: Record<string, string> = {
    "Content-Type": fileType || body?.type || "application/octet-stream",
    "Cache-Control": "public, max-age=3600",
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
