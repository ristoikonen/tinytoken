import { beforeAll, describe, expect, test } from "bun:test";
import { StreamingArchiveHandlers } from "../handlers/streamingArchiveHandlers";
import {
  authorizeOriginalAssetAccess,
  constantTimeEquals,
  createAdminSessionCookie,
  verifySameOriginMutation,
} from "../utils/response";

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  return (async () => {
    const prev: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(overrides)) {
      prev[k] = Bun.env[k];
      if (v === undefined) delete Bun.env[k];
      else Bun.env[k] = v;
    }
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete Bun.env[k];
        else Bun.env[k] = v;
      }
    }
  })();
}

describe("Admin Auth Hardening: Fail-Closed, Proxy Origin, HttpOnly Cookie & Streaming CORS", () => {
  let fetchHandler: (req: Request) => Promise<Response>;

  beforeAll(async () => {
    const mod = await import("../server");
    fetchHandler = mod.fetchHandler;
  }, 15000);

  test("Fails CLOSED on non-localhost when TINYTOKEN_ADMIN_TOKEN is unset or too short", async () => {
    await withEnv(
      {
        NODE_ENV: "production",
        APP_HOST: "0.0.0.0",
        TINYTOKEN_ADMIN_TOKEN: undefined,
        TINYTOKEN_ALLOW_UNAUTHENTICATED_MUTATIONS: undefined,
      },
      () => {
        // Headerless curl-like POST must NOT bypass auth
        const curlReq = new Request("http://127.0.0.1:3000/api/index/rebuild", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        const res = verifySameOriginMutation(curlReq);
        expect(res).not.toBeNull();
        expect(res!.status).toBe(503);
      },
    );

    // Trivially weak token (< 24 chars) rejected on non-localhost
    await withEnv(
      {
        NODE_ENV: "production",
        APP_HOST: "0.0.0.0",
        TINYTOKEN_ADMIN_TOKEN: "short123",
      },
      () => {
        const req = new Request("http://127.0.0.1:3000/api/index/rebuild", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer short123",
          },
          body: "{}",
        });
        const res = verifySameOriginMutation(req);
        expect(res).not.toBeNull();
        expect(res!.status).toBe(503);
      },
    );
  });

  test("APP_PUBLIC_ORIGIN resolves Caddy TLS proxy Origin mismatch cleanly", async () => {
    const strongToken = "prod-admin-secret-token-0123456789abcdef";
    await withEnv(
      {
        NODE_ENV: "production",
        APP_HOST: "0.0.0.0",
        APP_PUBLIC_ORIGIN: "https://api.risukko.com",
        TINYTOKEN_ADMIN_TOKEN: strongToken,
      },
      () => {
        // Browser sends HTTPS Origin, Caddy proxies over HTTP to 127.0.0.1:3000
        const proxiedOk = new Request("http://127.0.0.1:3000/api/token/tok_1/teach", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://api.risukko.com",
            "Sec-Fetch-Site": "same-origin",
            Authorization: `bearer ${strongToken}`, // case-insensitive bearer
          },
          body: "{}",
        });
        expect(verifySameOriginMutation(proxiedOk)).toBeNull();

        // Untrusted origin still blocked even with valid token
        const evilOrigin = new Request("http://127.0.0.1:3000/api/token/tok_1/teach", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example",
            Authorization: `Bearer ${strongToken}`,
          },
          body: "{}",
        });
        const blocked = verifySameOriginMutation(evilOrigin);
        expect(blocked).not.toBeNull();
        expect(blocked!.status).toBe(403);
      },
    );
  });

  test("Stateless HMAC __Host- HttpOnly cookie powers /api/admin/login, mutations, and ORIGINAL_ASSET_ACCESS=admin", async () => {
    const strongToken = "prod-admin-secret-token-fedcba9876543210";
    await withEnv(
      {
        APP_PUBLIC_ORIGIN: "https://api.risukko.com",
        TINYTOKEN_ADMIN_TOKEN: strongToken,
        ORIGINAL_ASSET_ACCESS: "admin",
      },
      async () => {
        // 1. Wrong password fails with 401
        const badLogin = await fetchHandler(
          new Request("http://127.0.0.1:3000/api/admin/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://api.risukko.com",
              "Sec-Fetch-Site": "same-origin",
            },
            body: JSON.stringify({ token: "wrong-token" }),
          }),
        );
        expect(badLogin.status).toBe(401);
        expect(badLogin.headers.get("set-cookie")).toBeNull();

        // 2. Valid login mints __Host-tt_admin HttpOnly Secure SameSite=Strict cookie
        const goodLogin = await fetchHandler(
          new Request("http://127.0.0.1:3000/api/admin/login", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://api.risukko.com",
              "Sec-Fetch-Site": "same-origin",
            },
            body: JSON.stringify({ token: strongToken }),
          }),
        );
        expect(goodLogin.status).toBe(200);
        const setCookie = goodLogin.headers.get("set-cookie") ?? "";
        expect(setCookie).toContain("__Host-tt_admin=v1.");
        expect(setCookie).toContain("HttpOnly");
        expect(setCookie).toContain("Secure");
        expect(setCookie).toContain("SameSite=Strict");
        expect(setCookie).toContain("Path=/");

        const cookiePair = setCookie.split(";")[0]!;

        // 3. /api/admin/status confirms authenticated via cookie
        const statusRes = await fetchHandler(
          new Request("http://127.0.0.1:3000/api/admin/status", {
            headers: { Cookie: cookiePair },
          }),
        );
        const statusJson = (await statusRes.json()) as any;
        expect(statusJson.adminRequired).toBe(true);
        expect(statusJson.authenticated).toBe(true);

        // 4. Cookie authenticates BOTH mutating APIs and ORIGINAL_ASSET_ACCESS=admin
        const authedPost = new Request("http://127.0.0.1:3000/api/token/tok_1/teach", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://api.risukko.com",
            "Sec-Fetch-Site": "same-origin",
            Cookie: cookiePair,
          },
          body: "{}",
        });
        expect(verifySameOriginMutation(authedPost)).toBeNull();

        const authedImg = new Request("http://127.0.0.1:3000/api/image/a.jpg", {
          headers: { Cookie: cookiePair },
        });
        expect(authorizeOriginalAssetAccess(authedImg)).toBeNull();

        // 5. Tampered cookie fails with 401
        const tamperedImg = new Request("http://127.0.0.1:3000/api/image/a.jpg", {
          headers: { Cookie: `${cookiePair}0` },
        });
        expect(authorizeOriginalAssetAccess(tamperedImg)?.status).toBe(401);

        // 6. Rotating TINYTOKEN_ADMIN_TOKEN immediately invalidates existing sessions
        Bun.env.TINYTOKEN_ADMIN_TOKEN = "rotated-new-secret-token-9999999999999999";
        expect(authorizeOriginalAssetAccess(authedImg)?.status).toBe(401);

        // 7. Logout clears cookie with Max-Age=0
        const logoutRes = await fetchHandler(
          new Request("http://127.0.0.1:3000/api/admin/logout", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://api.risukko.com",
              "Sec-Fetch-Site": "same-origin",
            },
            body: "{}",
          }),
        );
        expect(logoutRes.status).toBe(200);
        expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
      },
    );
  });

  test("constantTimeEquals handles differing lengths and streaming routes omit wildcard CORS by default", () => {
    expect(constantTimeEquals("abc", "abc")).toBe(true);
    expect(constantTimeEquals("abc", "abcd")).toBe(false);
    expect(constantTimeEquals("", "x")).toBe(false);

    const streamHandlers = new StreamingArchiveHandlers();
    const listRes = streamHandlers.handleListArchives(
      new Request("http://localhost:3000/api/v1/archives", {
        headers: { Origin: "https://evil.example" },
      }),
    );
    expect(listRes.headers.get("access-control-allow-origin")).toBeNull();
    expect(createAdminSessionCookie()).toBeNull();
  });
});
