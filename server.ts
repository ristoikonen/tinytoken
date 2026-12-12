import { serve, type BunRequest } from "bun";
import { LearningHandlers } from "./handlers/learningHandlers";
import { streamingArchiveHandlers } from "./handlers/streamingArchiveHandlers";
import { TokenApiHandlers } from "./handlers/tokenHandlers";
import {
  AllowedFileTypes,
  getAppDocumentDir,
  getAppImageDir,
  getAppSqliteDbPath,
  redactImageDirForDisplay,
} from "./models/token";
import { ArchiveManager, syncArchiveRegistry } from "./utils/archiveManager";
import type { Win11TokenPipeline } from "./utils/indexer";
import {
  applyBaselineSecurityHeaders,
  assetResponse,
  clearAdminSessionCookie,
  constantTimeEquals,
  corsResponse,
  createAdminSessionCookie,
  errorResponse,
  htmlResponse,
  isAdminAuthenticated,
  jsonResponse,
  verifySameOriginHeaders,
  verifySameOriginMutation,
} from "./utils/response";
import {
  fetchAndIndexGooglePhotos,
  getGooglePhotosAuthUrl,
  GOOGLE_PHOTOS_READ_SCOPES,
} from "./utils/googlePhotos";
import { visualTraitRegistry } from "./utils/visualTraitRegistry";
import { VqInvertedIndexEngine } from "./utils/vqInvertedIndex";
import { CompressedTokenSearchEngine } from "./utils/zipEngine";

// Explicit Static Page & Asset File References (Bun Native Zero-Copy Streaming)
const STATIC_HTML_FILES: Record<string, ReturnType<typeof Bun.file>> = {
  "/help": Bun.file("./pages/help.html"),
  "/help-cards": Bun.file("./pages/help-cards.html"),
  "/guide": Bun.file("./pages/help-cards.html"),
  "/structure": Bun.file("./pages/token-structure.html"),
  "/token-structure": Bun.file("./pages/token-structure.html"),
  "/fields": Bun.file("./pages/token-structure.html"),
  "/how-it-works": Bun.file("./pages/how-it-works.html"),
  "/works": Bun.file("./pages/how-it-works.html"),
  "/about": Bun.file("./pages/how-it-works.html"),
  "/physical-stack": Bun.file("./pages/physical-stack.html"),
  "/stack": Bun.file("./pages/physical-stack.html"),
  "/layers": Bun.file("./pages/physical-stack.html"),
};

const STATIC_ASSETS: Record<string, { file: ReturnType<typeof Bun.file>; contentType: string }> = {
  "/app.js": { file: Bun.file("./public/app.js"), contentType: "application/javascript; charset=utf-8" },
  "/app.css": { file: Bun.file("./public/app.css"), contentType: "text/css; charset=utf-8" },
  "/shared.css": { file: Bun.file("./pages/shared.css"), contentType: "text/css; charset=utf-8" },
  "/pages/shared.css": { file: Bun.file("./pages/shared.css"), contentType: "text/css; charset=utf-8" },
  "/pages/docs.js": { file: Bun.file("./pages/docs.js"), contentType: "application/javascript; charset=utf-8" },
  "/pages/physical-stack.js": { file: Bun.file("./pages/physical-stack.js"), contentType: "application/javascript; charset=utf-8" },
  "/pages/token-structure.js": { file: Bun.file("./pages/token-structure.js"), contentType: "application/javascript; charset=utf-8" },
};

// Configuration
const isTest = Bun.env.NODE_ENV === "test";
const APP_DATA_DIR = Bun.env.APP_DATA_DIR ?? "./data";
const ZIP_ARCHIVE_PATH = Bun.env.ZIP_ARCHIVE_PATH ?? `${APP_DATA_DIR}/tokens.zip`;
const IMAGE_DIR = getAppImageDir(isTest ? undefined : Bun.argv[2]);
const DOCUMENT_DIR = getAppDocumentDir();
const SQLITE_DB_PATH = getAppSqliteDbPath();
const INDEXED_DIR_STAMP = `${APP_DATA_DIR}/.indexed_dir`;
const useZip = Bun.env.APP_ZIP_USE !== "false";
const port = isTest ? 0 : Number(Bun.env.APP_PORT ?? Bun.env.PORT ?? 3000);
const host = Bun.env.APP_HOST ?? "localhost";
const isDev = !isTest && Bun.env.NODE_ENV === "development";
const logRequests = Bun.env.LOG_REQUESTS === "true";
const logPerf = Bun.env.LOG_PERF !== "false";

// Live HTML template reader (always serves latest public/index.html)
async function getIndexHtml(): Promise<string> {
  const f1 = Bun.file("./public/index.html");
  if (await f1.exists()) {
    return await f1.text();
  }
  return "<!DOCTYPE html><html><body>TinyToken</body></html>";
}

// Lazy indexer pipeline loader
let pipelineInstance: Win11TokenPipeline | null = null;
async function getPipeline(): Promise<Win11TokenPipeline> {
  if (!pipelineInstance) {
    const { Win11TokenPipeline } = await import("./utils/indexer");
    pipelineInstance = new Win11TokenPipeline({
      sourceDirectory: IMAGE_DIR,
      documentDirectory: DOCUMENT_DIR,
      outputZipPath: ZIP_ARCHIVE_PATH,
      dataDirectory: APP_DATA_DIR,
      useZip,
      allowedExtensions: AllowedFileTypes.list(),
      maxTokenSizeKb: 25,
    });
  }
  return pipelineInstance;
}

const pipeline: Win11TokenPipeline = {
  buildTokenArchive: async (
    overrideOrOptions?:
      | string
      | { folders?: string[]; sourceDirectory?: string; documentDirectory?: string },
  ) => {
    const p = await getPipeline();
    return p.buildTokenArchive(overrideOrOptions);
  },
} as unknown as Win11TokenPipeline;

// Core Engines
const searchEngine = new CompressedTokenSearchEngine(ZIP_ARCHIVE_PATH, {
  useZip,
  dataDirPath: APP_DATA_DIR,
});
const invertedIndex = new VqInvertedIndexEngine(SQLITE_DB_PATH);
const archiveManager = new ArchiveManager(searchEngine, ZIP_ARCHIVE_PATH, invertedIndex);
streamingArchiveHandlers.setSearchEngine(searchEngine);
streamingArchiveHandlers.setArchiveManager(archiveManager);
const learningHandlers = new LearningHandlers(archiveManager, visualTraitRegistry);
const apiHandlers = new TokenApiHandlers(
  searchEngine,
  pipeline,
  IMAGE_DIR,
  invertedIndex,
  DOCUMENT_DIR,
  archiveManager,
);

function logPerfTiming(label: string, startNs: number): void {
  if (!logPerf) return;
  const elapsedMs = ((Bun.nanoseconds() - startNs) / 1e6).toFixed(1);
  const count = searchEngine.getCount();
  const sizeKb = (searchEngine.archiveSizeBytes / 1024).toFixed(1);
  const msg = `[PERF] ${label}: ${elapsedMs}ms | Assets: ${count} tokens | Archive: ${sizeKb} KB`;
  console.log(msg);
  console.debug(msg);
}

// Initialization lifecycle (resets on failure so transient startup errors can retry)
let initPromise: Promise<void> | null = null;
export function ensureInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = initIndex().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

// Both logs and calls request handler
async function requestLogging(req: Request, server?: Bun.Server<any>, toConsole: boolean = logRequests): Promise<Response> {
  const startNs = Bun.nanoseconds();
  const url = new URL(req.url);
  let status = 500;

  try {
    const response = await fetchHandler(req);
    status = response.status;

    return response;
  } catch (error) {
    console.error("Request error:", error);
    throw error;
  } finally {
    if (toConsole) {
      const durationMs = Math.round(((Bun.nanoseconds() - startNs) / 1e6) * 1000) / 1000;
      const info = {
        time: new Date().toISOString(),
        method: req.method,
        path: url.pathname,
        status: status,
        durationMs,
        hostname: server?.hostname,
        port: server?.port,
        isdevelopment: server?.development,
        ip: server?.requestIP?.(req)?.address ?? "unknown",
        userAgent: req.headers.get("user-agent"),
        referer: req.headers.get("referer"),
        language: req.headers.get("accept-language"),
        requesthost: req.headers.get("host"),
        contentType: req.headers.get("content-type"),
      };
      console.log(JSON.stringify(info));
    }
  }
}


async function directoryExists(dir: string): Promise<boolean> {
  try {
    const stats = await Bun.file(dir).stat();
    return stats.isDirectory();
  } catch {
    return false;
  }
}

async function ensureDataDirectory(targetDir: string, zipPath: string): Promise<void> {
  if (targetDir === "./data") return;
  const filesToSeed = [
    { src: "./data/tokens.zip", dst: zipPath },
    { src: "./data/manual_token_registry.json", dst: `${targetDir}/manual_token_registry.json` },
    { src: "./data/object_registry.json", dst: `${targetDir}/object_registry.json` },
    { src: "./data/learning_evidence.json", dst: `${targetDir}/learning_evidence.json` },
    { src: "./data/trusted_public_keys.json", dst: `${targetDir}/trusted_public_keys.json` },
  ];

  for (const { src, dst } of filesToSeed) {
    try {
      const dstFile = Bun.file(dst);
      if (!(await dstFile.exists()) || dstFile.size === 0) {
        const srcFile = Bun.file(src);
        if (await srcFile.exists()) {
          const content = await srcFile.arrayBuffer();
          await Bun.write(dst, content);
        }
      }
    } catch (err) {
      console.warn(`Could not seed ${dst} from ${src}:`, err);
    }
  }
}

async function initIndex(): Promise<void> {
  await ensureDataDirectory(APP_DATA_DIR, ZIP_ARCHIVE_PATH);
  await syncArchiveRegistry();
  const t0 = Bun.nanoseconds();
  const isZip = searchEngine.isZipMode();
  const zipFile = Bun.file(ZIP_ARCHIVE_PATH);
  const stampFile = Bun.file(INDEXED_DIR_STAMP);
  const lastIndexedDir = (await stampFile.exists()) ? (await stampFile.text()).trim() : null;
  const dirChanged = lastIndexedDir !== null && lastIndexedDir !== IMAGE_DIR;
  const imageDirValid = await directoryExists(IMAGE_DIR);

  let tokensExist = isZip ? await zipFile.exists() : false;
  if (!isZip) {
    try {
      const glob = new Bun.Glob("*.token");
      for await (const _ of glob.scan({ cwd: APP_DATA_DIR })) {
        tokensExist = true;
        break;
      }
    } catch {
      tokensExist = false;
    }
  }

  const shouldRebuild = (!tokensExist && imageDirValid) || (!isTest && dirChanged && imageDirValid);

  if (shouldRebuild) {
    console.log(`Building tokens from ${redactImageDirForDisplay(IMAGE_DIR)} and ${DOCUMENT_DIR} (ZIP=${isZip})...`);
    await (await getPipeline()).buildTokenArchive(IMAGE_DIR);
    try {
      await Bun.write(INDEXED_DIR_STAMP, IMAGE_DIR);
    } catch { }
  } else if (imageDirValid && !(await stampFile.exists())) {
    try {
      await Bun.write(INDEXED_DIR_STAMP, IMAGE_DIR);
    } catch { }
  }

  try {
    await searchEngine.buildIndex();
    await invertedIndex.syncTokens(searchEngine.getAllEntries());
    const totalMs = ((Bun.nanoseconds() - t0) / 1e6).toFixed(2);
    const storageLabel = isZip ? "archive" : `*.token files in ${APP_DATA_DIR}`;
    console.log(
      `Indexed ${searchEngine.getCount()} tokens into RAM in ${totalMs} ms (${(searchEngine.archiveSizeBytes / 1024).toFixed(1)} KB, ${storageLabel})`,
    );
    logPerfTiming("Init Index", t0);
  } catch (err) {
    console.error("Warning: Could not build index/sync tokens:", err);
  }
}

// Unified API Route Dispatcher
async function handleApiRoute(path: string, req: BunRequest, url: URL): Promise<Response> {
  // Admin session endpoints (stateless HttpOnly; SameSite=Strict HMAC cookie)
  if (path === "/api/admin/status" && req.method === "GET") {
    const adminRequired = Boolean(Bun.env.TINYTOKEN_ADMIN_TOKEN?.trim());
    const res = jsonResponse({
      success: true,
      adminRequired,
      authenticated: adminRequired ? isAdminAuthenticated(req) : true,
    });
    res.headers.set("Cache-Control", "no-store");
    return res;
  }

  if (path === "/api/admin/login" && req.method === "POST") {
    const sameOriginErr = verifySameOriginHeaders(req, ["application/json"]);
    if (sameOriginErr) return sameOriginErr;

    const requiredToken = Bun.env.TINYTOKEN_ADMIN_TOKEN?.trim();
    if (!requiredToken) {
      return errorResponse("Administrator token is not configured on this server", 503);
    }

    let candidate = "";
    try {
      const body = (await req.json()) as { token?: string };
      candidate = typeof body?.token === "string" ? body.token.trim() : "";
    } catch {
      return errorResponse("Invalid JSON payload", 400);
    }

    if (!candidate || !constantTimeEquals(candidate, requiredToken)) {
      return errorResponse("Invalid administrator token", 401);
    }

    const cookie = createAdminSessionCookie(req);
    if (!cookie) {
      return errorResponse("Administrator token does not meet minimum strength requirements", 503);
    }

    const res = jsonResponse({ success: true, authenticated: true });
    res.headers.set("Set-Cookie", cookie);
    res.headers.set("Cache-Control", "no-store");
    return res;
  }

  if (path === "/api/admin/logout" && req.method === "POST") {
    const sameOriginErr = verifySameOriginHeaders(req, ["application/json"]);
    if (sameOriginErr) return sameOriginErr;
    const res = jsonResponse({ success: true, authenticated: false });
    res.headers.set("Set-Cookie", clearAdminSessionCookie(req));
    res.headers.set("Cache-Control", "no-store");
    return res;
  }

  // Default-deny security guard for ALL state-mutating API methods (defense-in-depth)
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    const allowedContentTypes =
      path === "/api/archive/swap"
        ? ["application/zip", "application/octet-stream", "multipart/form-data"]
        : ["application/json"];
    const forbidden = verifySameOriginMutation(req, allowedContentTypes);
    if (forbidden) return forbidden;
  }

  if (path.startsWith("/api/v1/archives")) {
    const res = await streamingArchiveHandlers.handleRoute(path, req, url);
    if (res) return res;
  }
  if (path === "/api/stats") return apiHandlers.handleStats();
  if (path === "/api/collections" && req.method === "GET") return apiHandlers.handleListCollections();
  if (path === "/api/codebook") return apiHandlers.handleCodebook();
  if (path === "/api/registry") return apiHandlers.handleGetRegistry();
  if (path === "/api/objects") return apiHandlers.handleGetObjectAnnotations();
  if (path === "/api/search") return apiHandlers.handleSearch(url);
  if (path === "/api/search/pattern") return apiHandlers.handlePatternSearch(url);
  if (path === "/api/index/rebuild" && req.method === "POST") {
    const t0 = Bun.nanoseconds();
    const res = await apiHandlers.handleRebuildIndex(req);
    logPerfTiming("Rebuild Index", t0);
    return res;
  }
  if (path === "/api/archive/create" && req.method === "POST") {
    const t0 = Bun.nanoseconds();
    const res = await apiHandlers.handleCreateArchive(req);
    logPerfTiming("Create Archive", t0);
    return res;
  }
  if (path === "/api/archive/export" && req.method === "GET") return apiHandlers.handleExportArchive(url);
  if (path === "/api/archive/swap" && req.method === "POST") return learningHandlers.handleArchiveSwap(req);
  if (path === "/api/archive/status") return learningHandlers.handleArchiveStatus();
  if (path === "/api/archive/freeze" && req.method === "POST") return learningHandlers.handleArchiveFreeze(req);
  if ((path === "/api/archive/list" || path === "/api/archives") && req.method === "GET") return learningHandlers.handleArchiveList();
  if (path === "/api/learning/recipes") return learningHandlers.handleGetRecipes();
  if (path === "/api/learning/evidence") {
    if (req.method === "POST") return learningHandlers.handleRecordEvidence(req);
    return learningHandlers.handleGetEvidence();
  }
  if (path === "/api/photos/auth-url" && req.method === "GET") {
    return jsonResponse({
      success: true,
      authUrl: getGooglePhotosAuthUrl(),
      scope: GOOGLE_PHOTOS_READ_SCOPES[0],
    });
  }
  if (path === "/api/photos/index-batch" && req.method === "POST") {
    const forbidden = verifySameOriginMutation(req);
    if (forbidden) return forbidden;
    let token: string | undefined;
    let code: string | undefined;
    try {
      const body = (await req.json()) as { token?: string; code?: string };
      token = body?.token;
      code = body?.code;
    } catch { }
    const res = await fetchAndIndexGooglePhotos(token, code, {
      pipeline,
      searchEngine,
      invertedIndex,
      archiveManager,
      zipArchivePath: ZIP_ARCHIVE_PATH,
    });
    return jsonResponse(res);
  }

  // Dynamic parameterized routes
  if (path.startsWith("/api/token/")) {
    const rest = path.slice("/api/token/".length);
    if (rest.endsWith("/teach") && req.method === "POST") {
      return apiHandlers.handleTeachObject(decodeURIComponent(rest.slice(0, -"/teach".length)), req);
    }
    if (rest.endsWith("/preview") && req.method === "GET") {
      return apiHandlers.handleGetTokenPreview(decodeURIComponent(rest.slice(0, -"/preview".length)));
    }
    if (rest.endsWith("/mutate") && req.method === "POST") {
      return apiHandlers.handleHomomorphicMutate(decodeURIComponent(rest.slice(0, -"/mutate".length)), req);
    }
    if (req.method === "GET" && rest.length > 0) {
      return apiHandlers.handleGetToken(decodeURIComponent(rest));
    }
  }

  if (path.startsWith("/api/image/") && req.method === "GET") {
    return apiHandlers.handleGetSourceImage(decodeURIComponent(path.slice("/api/image/".length)), req);
  }

  if (path.startsWith("/api/document/") && req.method === "GET") {
    return apiHandlers.handleGetSourceDocument(decodeURIComponent(path.slice("/api/document/".length)), req);
  }

  return errorResponse("Not Found", 404, false);
}

// Request Handler
export async function fetchHandler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return corsResponse(req);
  const url = new URL(req.url);

  try {
    if (req.method === "GET" || req.method === "HEAD") {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return htmlResponse(await getIndexHtml());
      }
      const htmlFile = STATIC_HTML_FILES[url.pathname];
      if (htmlFile) {
        return htmlResponse(htmlFile);
      }
      const asset = STATIC_ASSETS[url.pathname];
      if (asset) {
        return assetResponse(asset.file, asset.contentType);
      }
    }

    await ensureInitialized();
    const apiRes = await handleApiRoute(url.pathname, req as BunRequest, url);
    return applyBaselineSecurityHeaders(apiRes);
  } catch (err) {
    if (err instanceof URIError) {
      return errorResponse("Invalid URI encoding", 400);
    }
    throw err;
  }
}

// HTTP Server
const server = serve({
  hostname: host,
  development: isDev,
  ...(port !== undefined ? { port } : {}),
  // MAIN ROUTE HANDLER - SEE PIPELINE COMMENT BELOW
  fetch: requestLogging,
});


/*
PIPELINE

HTTP Request
    ↓
requestLogging(req, server)
    ↓
fetchHandler(req)
    ↓
HTTP Response
    ↓
Log request to journald
    ↓
Return response to client
*/

console.log(`TinyToken Server running at http://${server.hostname}:${server.port}`);

// Graceful single-flight shutdown on SIGTERM / SIGINT (skipped in test imports)
if (!isTest) {
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, stopping TinyToken server gracefully...`);
    try {
      await server.stop();
    } catch (err) {
      console.error("Error during server shutdown:", err);
    } finally {
      archiveManager.closeStateDb();
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

// Trigger initial index build immediately
ensureInitialized().catch((err) => {
  console.error("Failed to initialize token index:", err);
});

export default server;
