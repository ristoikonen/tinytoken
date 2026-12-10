import { afterAll, describe, expect, test } from "bun:test";
import { StreamingArchiveHandlers } from "../handlers/streamingArchiveHandlers";
import { TokenApiHandlers } from "../handlers/tokenHandlers";
import { ArchiveManager } from "../utils/archiveManager";
import { resolveCollectionPath } from "../utils/collections";
import { consumeTinyTokenStream } from "../utils/streamConsumer";
import { generateMockTinyTokenBuffer, inspectBinaryTokenHeader } from "../utils/tokenCodec";
import { CompressedTokenSearchEngine, writeNativeTokenZipArchive } from "../utils/zipEngine";

function makeArchiveItem(id: string, tokenBytes: Uint8Array, centroid = 99) {
  return {
    entryName: `${id}.token`,
    tokenBytes,
    meta: {
      id,
      entryName: `${id}.token`,
      filename: `${id}.jpg`,
      sourcePath: `/api/image/${id}.jpg`,
      mimeType: "image/jpeg",
      page: 1,
      totalPages: 1,
      width: 320,
      height: 320,
      originalFileSize: tokenBytes.length,
      previewFormat: 2,
      flags: 0,
      ocrText: `${id} test token`,
      createdAt: new Date().toISOString(),
      merkleRootHex: "11".repeat(32),
      snarkVerified: true,
      vqIndices: new Uint8Array(256).fill(centroid),
    },
  };
}

describe("Quality Control Rollout: Guards, Original-Asset Capability, Collections & Immutable Generations", () => {
  const TEST_DIR = "./data/test_qc_rollout";
  const ACTIVE_ZIP = `${TEST_DIR}/tokens.zip`;

  afterAll(async () => {
    Bun.spawnSync([
      "pwsh",
      "-NoProfile",
      "-Command",
      `Remove-Item -Recurse -Force "${TEST_DIR}" -ErrorAction SilentlyContinue`,
    ]);
  });

  test("handleTeachObject blocks cross-origin CSRF and enforces TINYTOKEN_ADMIN_TOKEN", async () => {
    const mockEngine = {
      getCount: () => 0,
      getAllEntries: () => [],
      getZipFilePath: () => ACTIVE_ZIP,
      getDataDirPath: () => TEST_DIR,
      extractToken: async () => null,
      archiveSizeBytes: 0,
      lastBootIndexMs: 0,
    } as any;
    const handlers = new TokenApiHandlers(mockEngine, {} as any);

    // 1. Cross-origin POST blocked with 403
    const crossSiteReq = new Request("http://localhost:3000/api/token/tok_1/teach", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ label: "Injected" }),
    });
    const crossRes = await handlers.handleTeachObject("tok_1", crossSiteReq);
    expect(crossRes.status).toBe(403);

    // 2. When TINYTOKEN_ADMIN_TOKEN is set, missing token returns 401
    const prevAdmin = Bun.env.TINYTOKEN_ADMIN_TOKEN;
    Bun.env.TINYTOKEN_ADMIN_TOKEN = "super-secret-admin-key";
    try {
      const noTokenReq = new Request("http://localhost:3000/api/token/tok_1/teach", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
          Origin: "http://localhost:3000",
        },
        body: JSON.stringify({ label: "Unauthorized Label" }),
      });
      const unauthRes = await handlers.handleTeachObject("tok_1", noTokenReq);
      expect(unauthRes.status).toBe(401);
    } finally {
      if (prevAdmin === undefined) delete Bun.env.TINYTOKEN_ADMIN_TOKEN;
      else Bun.env.TINYTOKEN_ADMIN_TOKEN = prevAdmin;
    }
  });

  test("ORIGINAL_ASSET_ACCESS modes (disabled | admin | public) govern /api/image/:name and /api/document/:name", async () => {
    const imgPath = `${TEST_DIR}/sample.jpg`;
    await Bun.write(imgPath, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));

    const mockEngine = {
      getCount: () => 0,
      getAllEntries: () => [],
      getZipFilePath: () => ACTIVE_ZIP,
      getDataDirPath: () => TEST_DIR,
      archiveSizeBytes: 0,
      lastBootIndexMs: 0,
    } as any;
    const handlers = new TokenApiHandlers(mockEngine, {} as any, TEST_DIR, undefined, TEST_DIR);

    const prevMode = Bun.env.ORIGINAL_ASSET_ACCESS;
    const prevAdmin = Bun.env.TINYTOKEN_ADMIN_TOKEN;
    try {
      // disabled -> 403
      Bun.env.ORIGINAL_ASSET_ACCESS = "disabled";
      const disRes = await handlers.handleGetSourceImage(
        "sample.jpg",
        new Request("http://localhost:3000/api/image/sample.jpg"),
      );
      expect(disRes.status).toBe(403);

      const statsDisabled = (await handlers.handleStats().json()) as any;
      expect(statsDisabled.originalAssetAccess).toBe("disabled");
      expect(statsDisabled.capabilities.originalAssets).toBe(false);

      // admin -> 401 without token, 200 with valid Bearer token
      Bun.env.ORIGINAL_ASSET_ACCESS = "admin";
      Bun.env.TINYTOKEN_ADMIN_TOKEN = "adm_tok_123";
      const admDenied = await handlers.handleGetSourceImage(
        "sample.jpg",
        new Request("http://localhost:3000/api/image/sample.jpg"),
      );
      expect(admDenied.status).toBe(401);

      const admAllowed = await handlers.handleGetSourceImage(
        "sample.jpg",
        new Request("http://localhost:3000/api/image/sample.jpg", {
          headers: { Authorization: "Bearer adm_tok_123" },
        }),
      );
      expect(admAllowed.status).toBe(200);

      // public -> 200 without auth
      Bun.env.ORIGINAL_ASSET_ACCESS = "public";
      const pubAllowed = await handlers.handleGetSourceImage(
        "sample.jpg",
        new Request("http://localhost:3000/api/image/sample.jpg"),
      );
      expect(pubAllowed.status).toBe(200);
    } finally {
      if (prevMode === undefined) delete Bun.env.ORIGINAL_ASSET_ACCESS;
      else Bun.env.ORIGINAL_ASSET_ACCESS = prevMode;
      if (prevAdmin === undefined) delete Bun.env.TINYTOKEN_ADMIN_TOKEN;
      else Bun.env.TINYTOKEN_ADMIN_TOKEN = prevAdmin;
    }
  });

  test("Logical collectionIds catalog hides physical paths, blocks traversal, and gates raw paths when ALLOW_ARBITRARY_PATHS=false", async () => {
    const prevAllow = Bun.env.ALLOW_ARBITRARY_PATHS;
    const prevCols = Bun.env.TINYTOKEN_COLLECTIONS;
    Bun.env.ALLOW_ARBITRARY_PATHS = "false";
    Bun.env.TINYTOKEN_COLLECTIONS = `au-insects=${TEST_DIR}/insects`;

    try {
      const mockEngine = {
        getCount: () => 0,
        getAllEntries: () => [],
        getZipFilePath: () => ACTIVE_ZIP,
        getDataDirPath: () => TEST_DIR,
        buildIndex: async () => {},
        archiveSizeBytes: 0,
        lastBootIndexMs: 0,
      } as any;
      let builtFolders: string[] = [];
      const mockPipeline = {
        buildTokenArchive: async (opts: any) => {
          builtFolders = opts?.folders ?? [];
          return {
            totalTokens: 0,
            imageTokens: 0,
            documentTokens: 0,
            reusedTokens: 0,
            archiveBytes: 0,
            elapsedMs: 1,
          };
        },
      } as any;
      const handlers = new TokenApiHandlers(mockEngine, mockPipeline);

      // 1. GET /api/collections exposes logical IDs only (no rootPath leaked)
      const listRes = await handlers.handleListCollections();
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as any;
      expect(listBody.allowArbitraryPaths).toBe(false);
      const insectCol = listBody.collections.find((c: any) => c.id === "au-insects");
      expect(insectCol).toBeDefined();
      expect(insectCol.rootPath).toBeUndefined();

      // 2. Traversal subPath rejected cleanly
      const badSub = await resolveCollectionPath("au-insects", "../secrets", TEST_DIR);
      expect(badSub.ok).toBe(false);

      // 3. Raw physical `folders` rejected with 403 when ALLOW_ARBITRARY_PATHS=false
      const rawReq = new Request("http://localhost:3000/api/archive/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folders: ["/etc/passwd"] }),
      });
      const rawRes = await handlers.handleCreateArchive(rawReq);
      expect(rawRes.status).toBe(403);

      // 4. Logical `collectionIds` resolves and executes cleanly
      const colReq = new Request("http://localhost:3000/api/archive/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ collectionIds: ["au-insects"], subPath: "beetles" }),
      });
      const colRes = await handlers.handleCreateArchive(colReq);
      expect(colRes.status).toBe(200);
      const colBody = (await colRes.json()) as any;
      expect(colBody.mode).toBe("collections");
      expect(colBody.collectionIds).toEqual(["au-insects"]);
      expect(builtFolders).toEqual([`${TEST_DIR}/insects/beetles`]);
    } finally {
      if (prevAllow === undefined) delete Bun.env.ALLOW_ARBITRARY_PATHS;
      else Bun.env.ALLOW_ARBITRARY_PATHS = prevAllow;
      if (prevCols === undefined) delete Bun.env.TINYTOKEN_COLLECTIONS;
      else Bun.env.TINYTOKEN_COLLECTIONS = prevCols;
    }
  });

  test("Immutable ArchiveGeneration blue/green swap + SQLite WAL pointer + pinned pull-based streaming", async () => {
    // Build Gen 1 archive (2 tokens)
    const t1 = await generateMockTinyTokenBuffer("tok_gen1_a", "Gen 1 A");
    const t2 = await generateMockTinyTokenBuffer("tok_gen1_b", "Gen 1 B");
    await writeNativeTokenZipArchive(ACTIVE_ZIP, [
      makeArchiveItem("tok_gen1_a", t1, 40),
      makeArchiveItem("tok_gen1_b", t2, 50),
    ]);

    const engine = new CompressedTokenSearchEngine(ACTIVE_ZIP, {
      useZip: true,
      dataDirPath: TEST_DIR,
    });
    await engine.buildIndex();

    const archiveManager = new ArchiveManager(engine, ACTIVE_ZIP);
    const streamHandlers = new StreamingArchiveHandlers(engine, archiveManager);

    try {
      // Start a Gen 1 pull-based stream and hold it open BEFORE swapping to Gen 2
      const gen1Url = new URL(
        "http://localhost:3000/api/v1/archives/active/tokens?format=data&generation=1",
      );
      const gen1Req = new Request(gen1Url.toString(), {
        headers: { Accept: "application/vnd.tinytoken.stream" },
      });
      const gen1Res = await streamHandlers.handleStreamArchiveTokens("active", gen1Req, gen1Url);
      expect(gen1Res.status).toBe(200);
      expect(gen1Res.headers.get("x-tinytoken-generation")).toBe("1");

      const gen1Snap = archiveManager.getActiveGenerationSnapshot();
      expect(gen1Snap.activeReaders).toBe(1);

      // Build Gen 2 archive (3 different tokens) and swap WHILE Gen 1 stream is open
      const g2ZipPath = `${TEST_DIR}/candidate_gen2.zip`;
      const g2a = await generateMockTinyTokenBuffer("tok_gen2_x", "Gen 2 X");
      const g2b = await generateMockTinyTokenBuffer("tok_gen2_y", "Gen 2 Y");
      const g2c = await generateMockTinyTokenBuffer("tok_gen2_z", "Gen 2 Z");
      await writeNativeTokenZipArchive(g2ZipPath, [
        makeArchiveItem("tok_gen2_x", g2a, 10),
        makeArchiveItem("tok_gen2_y", g2b, 20),
        makeArchiveItem("tok_gen2_z", g2c, 30),
      ]);
      const g2Bytes = new Uint8Array(await Bun.file(g2ZipPath).arrayBuffer());

      const swapRes = await archiveManager.swapArchive(g2Bytes);
      expect(swapRes.success).toBe(true);
      expect(swapRes.generation).toBe(2);
      expect(swapRes.totalTokens).toBe(3);

      // SQLite WAL pointer reflects Gen 2 atomically
      const persisted = archiveManager.getPersistedGenerationPointer();
      expect(persisted?.generation).toBe(2);
      expect(persisted?.zipPath).toContain("tokens.gen-2-");

      // Gen 1 snapshot is retired but still pinned by the open stream
      expect(gen1Snap.retired).toBe(true);
      expect(gen1Snap.activeReaders).toBe(1);

      // Resuming with stale ?generation=1 now returns 409 Conflict with X-TinyToken-Generation: 2
      const staleRes = await streamHandlers.handleStreamArchiveTokens("active", gen1Req, gen1Url);
      expect(staleRes.status).toBe(409);
      expect(staleRes.headers.get("x-tinytoken-generation")).toBe("2");

      // Drain the already-opened Gen 1 stream — it reads Gen 1 tokens cleanly & releases refcount
      const gen1Tokens: Uint8Array[] = [];
      for await (const tok of consumeTinyTokenStream(gen1Res.body!)) {
        gen1Tokens.push(tok);
        expect(inspectBinaryTokenHeader(tok).magic).toBe("GF28");
      }
      expect(gen1Tokens.length).toBe(2);
      expect(gen1Snap.activeReaders).toBe(0);

      // Test mid-stream cancellation releases lease immediately
      const gen2Url = new URL(
        "http://localhost:3000/api/v1/archives/active/tokens?format=data&generation=2",
      );
      const gen2Res = await streamHandlers.handleStreamArchiveTokens(
        "active",
        new Request(gen2Url.toString(), { headers: { Accept: "application/vnd.tinytoken.stream" } }),
        gen2Url,
      );
      expect(gen2Res.status).toBe(200);
      const gen2Snap = archiveManager.getActiveGenerationSnapshot();
      expect(gen2Snap.activeReaders).toBe(1);
      await gen2Res.body!.cancel();
      expect(gen2Snap.activeReaders).toBe(0);
    } finally {
      archiveManager.closeStateDb();
    }
  });
});
