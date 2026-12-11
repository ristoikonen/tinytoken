import { beforeAll, describe, expect, test } from "bun:test";
import {
  API_CSP_POLICY,
  HTML_CSP_POLICY,
  applyBaselineSecurityHeaders,
  fileResponse,
} from "../utils/response";

const HTML_ROUTES = [
  "/",
  "/index.html",
  "/help",
  "/help-cards",
  "/guide",
  "/structure",
  "/token-structure",
  "/fields",
  "/how-it-works",
  "/works",
  "/about",
  "/physical-stack",
  "/stack",
  "/layers",
];

const STATIC_ASSETS: Array<{ path: string; mime: string }> = [
  { path: "/app.js", mime: "application/javascript; charset=utf-8" },
  { path: "/app.css", mime: "text/css; charset=utf-8" },
  { path: "/shared.css", mime: "text/css; charset=utf-8" },
  { path: "/pages/shared.css", mime: "text/css; charset=utf-8" },
  { path: "/pages/docs.js", mime: "application/javascript; charset=utf-8" },
  { path: "/pages/physical-stack.js", mime: "application/javascript; charset=utf-8" },
  { path: "/pages/token-structure.js", mime: "application/javascript; charset=utf-8" },
];

describe("Quality Control: HTTP Security Headers & Strict CSP", () => {
  let fetchHandler: (req: Request) => Promise<Response>;

  beforeAll(async () => {
    const mod = await import("../server");
    fetchHandler = mod.fetchHandler;
  }, 15000);

  test("All served HTML routes emit strict CSP, baseline headers, and zero inline scripts/handlers", async () => {

    for (const route of HTML_ROUTES) {
      const res = await fetchHandler(new Request(`http://localhost:3000${route}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");

      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toBe(HTML_CSP_POLICY);
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("frame-src 'self'");
      expect(csp).not.toContain("tailwindcss");

      // Single-owner boundary: Caddy owns HSTS; COOP/COEP are intentionally deferred
      expect(res.headers.get("strict-transport-security")).toBeNull();
      expect(res.headers.get("cross-origin-opener-policy")).toBeNull();
      expect(res.headers.get("cross-origin-embedder-policy")).toBeNull();

      const body = await res.text();
      const inlineScripts = body.match(/<script(?![^>]*\bsrc=)[\s>]/gi) ?? [];
      expect(inlineScripts.length).toBe(0);

      const thirdPartyScripts = body.match(/<script[^>]*\bsrc=["']https?:\/\//gi) ?? [];
      expect(thirdPartyScripts.length).toBe(0);

      const inlineHandlers = body.match(/\son[a-z]+\s*=/gi) ?? [];
      expect(inlineHandlers.length).toBe(0);
    }
  });

  test("All explicit static JS/CSS assets serve with exact MIME types, nosniff, and valid JS", async () => {
    const transpiler = new Bun.Transpiler({ loader: "js" });

    for (const { path, mime } of STATIC_ASSETS) {
      const res = await fetchHandler(new Request(`http://localhost:3000${path}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(mime);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("x-frame-options")).toBe("DENY");

      const text = await res.text();
      expect(text.length).toBeGreaterThan(50);

      if (path.endsWith(".js")) {
        expect(() => transpiler.scan(text)).not.toThrow();
        const inlineHandlerStrings = text.match(/\son[a-z]+\s*=\s*["']/gi) ?? [];
        expect(inlineHandlerStrings.length).toBe(0);
      }
    }
  });

  test("CSP_REPORT_ONLY=true emits Content-Security-Policy-Report-Only instead of enforcing CSP", async () => {
    const prev = Bun.env.CSP_REPORT_ONLY;
    Bun.env.CSP_REPORT_ONLY = "true";
    try {
      const res = await fetchHandler(new Request("http://localhost:3000/"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBeNull();
      expect(res.headers.get("content-security-policy-report-only")).toBe(HTML_CSP_POLICY);
    } finally {
      if (prev === undefined) {
        delete Bun.env.CSP_REPORT_ONLY;
      } else {
        Bun.env.CSP_REPORT_ONLY = prev;
      }
    }
  });

  test("API, streaming, and SVG sandbox boundaries preserve specialized headers and bodies", async () => {
    const statsRes = await fetchHandler(new Request("http://localhost:3000/api/stats"));
    expect(statsRes.status).toBe(200);
    expect(statsRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(statsRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(statsRes.headers.get("x-frame-options")).toBe("DENY");
    expect(statsRes.headers.get("content-security-policy")).toBe(API_CSP_POLICY);

    // Existing handler-specific CSP (such as SVG sandbox) must never be overwritten
    const svgRes = new Response("<svg/>", {
      headers: {
        "Content-Type": "image/svg+xml",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
    applyBaselineSecurityHeaders(svgRes);
    expect(svgRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");

    // Document preview iframe framing stays allowed for same-origin PDFs
    const pdfRes = fileResponse(new Uint8Array([0x25, 0x50, 0x44, 0x46]), "application/pdf", {
      allowSameOriginFrame: true,
    });
    expect(pdfRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(pdfRes.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");

    // Streaming archive endpoint gets baseline headers in-place without consuming the stream
    const streamRes = await fetchHandler(
      new Request("http://localhost:3000/api/v1/archives/active/tokens?format=data&limit=1"),
    );
    expect([200, 404]).toContain(streamRes.status);
    expect(streamRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(streamRes.headers.get("referrer-policy")).toBe("no-referrer");
    if (streamRes.status === 200) {
      const bytes = new Uint8Array(await streamRes.arrayBuffer());
      expect(bytes.length).toBeGreaterThan(0);
    }
  });

  test("Dashboard app.js has zero innerHTML/CSS-interpolation sinks and CSP blocks CSS background-image exfiltration", async () => {
    const appJs = await Bun.file("./public/app.js").text();

    // Zero dangerous HTML/CSS sinks in dashboard script
    expect(appJs).not.toMatch(/\.innerHTML\s*=/);
    expect(appJs).not.toMatch(/\.outerHTML\s*=/);
    expect(appJs).not.toMatch(/insertAdjacentHTML\s*\(/);
    expect(appJs).not.toMatch(/document\.write\s*\(/);
    expect(appJs).not.toMatch(/\.cssText\s*=/);
    expect(appJs).not.toMatch(/setAttribute\(\s*["']style["']/i);
    expect(appJs).not.toMatch(/style\s*=\s*["'][^"']*\$\{/i);

    // CSP img-src must disallow arbitrary external origins so CSS url(https://evil/...) exfiltration fails
    const imgSrcMatch = HTML_CSP_POLICY.match(/img-src\s+([^;]+)/i);
    expect(imgSrcMatch).not.toBeNull();
    const imgSrcVal = imgSrcMatch![1]!;
    expect(imgSrcVal).toBe("'self' data: blob:");
    expect(imgSrcVal).not.toContain("https:");
    expect(imgSrcVal).not.toContain("*");
  });
});
