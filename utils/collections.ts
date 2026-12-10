/**
 * Logical Storage Collection Catalog (utils/collections.ts)
 *
 * Decouples remote HTTP APIs (`/api/archive/create`, `/api/index/rebuild`) from raw
 * server filesystem paths. Clients select configured logical `collectionIds`
 * (discovered via `GET /api/collections`) rather than probing arbitrary host directories.
 */

import { getAppDocumentDir, getAppImageDir } from "../models/token";

export type CollectionKind = "images" | "documents" | "mixed";

export interface StorageCollection {
  id: string;
  label: string;
  kind: CollectionKind;
  rootPath: string;
}

export interface PublicStorageCollection {
  id: string;
  label: string;
  kind: CollectionKind;
}

const VALID_COLLECTION_ID = /^[a-zA-Z0-9_-]{1,64}$/;

function normalizeDirPath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/, "") || ".";
}

/**
 * Determines whether raw physical folder paths (`folders` / `sourceDirectory`) are permitted.
 * Disabled by default on non-localhost deployments or whenever `ALLOW_ARBITRARY_PATHS=false`.
 */
export function isArbitraryPathSelectionAllowed(): boolean {
  const explicit = Bun.env.ALLOW_ARBITRARY_PATHS?.trim().toLowerCase();
  if (explicit === "false" || explicit === "0") return false;
  if (explicit === "true" || explicit === "1") return true;

  if (Bun.env.NODE_ENV === "test") return true;
  const host = (Bun.env.APP_HOST ?? "localhost").trim().toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function parseEnvCollections(): StorageCollection[] {
  const raw = Bun.env.TINYTOKEN_COLLECTIONS?.trim();
  if (!raw) return [];

  const result: StorageCollection[] = [];
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Partial<StorageCollection>;
          if (typeof rec.id === "string" && VALID_COLLECTION_ID.test(rec.id) && typeof rec.rootPath === "string" && rec.rootPath.trim()) {
            result.push({
              id: rec.id,
              label: rec.label?.trim() || rec.id,
              kind: rec.kind === "images" || rec.kind === "documents" || rec.kind === "mixed" ? rec.kind : "mixed",
              rootPath: normalizeDirPath(rec.rootPath),
            });
          }
        }
      } else if (parsed && typeof parsed === "object") {
        for (const [id, val] of Object.entries(parsed as Record<string, unknown>)) {
          if (!VALID_COLLECTION_ID.test(id)) continue;
          if (typeof val === "string" && val.trim()) {
            result.push({ id, label: id, kind: "mixed", rootPath: normalizeDirPath(val) });
          } else if (val && typeof val === "object") {
            const rec = val as Partial<StorageCollection>;
            if (typeof rec.rootPath === "string" && rec.rootPath.trim()) {
              result.push({
                id,
                label: rec.label?.trim() || id,
                kind: rec.kind === "images" || rec.kind === "documents" || rec.kind === "mixed" ? rec.kind : "mixed",
                rootPath: normalizeDirPath(rec.rootPath),
              });
            }
          }
        }
      }
      return result;
    } catch {
      return [];
    }
  }

  // Semicolon-separated `id=path;id2=path2` shorthand
  for (const pair of raw.split(";")) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) continue;
    const id = pair.slice(0, eqIdx).trim();
    const rootPath = pair.slice(eqIdx + 1).trim();
    if (VALID_COLLECTION_ID.test(id) && rootPath) {
      result.push({ id, label: id, kind: "mixed", rootPath: normalizeDirPath(rootPath) });
    }
  }
  return result;
}

/**
 * Loads all configured server-side storage collections (built-in defaults + `collections.json` + `TINYTOKEN_COLLECTIONS`).
 */
export async function loadStorageCollections(dataDir = Bun.env.APP_DATA_DIR ?? "./data"): Promise<StorageCollection[]> {
  const byId = new Map<string, StorageCollection>();

  byId.set("default-images", {
    id: "default-images",
    label: "Default Images",
    kind: "images",
    rootPath: normalizeDirPath(getAppImageDir()),
  });
  byId.set("default-documents", {
    id: "default-documents",
    label: "Default Documents",
    kind: "documents",
    rootPath: normalizeDirPath(getAppDocumentDir()),
  });

  const normalizedDataDir = normalizeDirPath(dataDir);
  const configFile = Bun.file(`${normalizedDataDir}/collections.json`);
  if (await configFile.exists()) {
    try {
      const parsed = (await configFile.json()) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { collections?: unknown }).collections)
          ? (parsed as { collections: unknown[] }).collections
          : [];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Partial<StorageCollection>;
        if (typeof rec.id === "string" && VALID_COLLECTION_ID.test(rec.id) && typeof rec.rootPath === "string" && rec.rootPath.trim()) {
          byId.set(rec.id, {
            id: rec.id,
            label: rec.label?.trim() || rec.id,
            kind: rec.kind === "images" || rec.kind === "documents" || rec.kind === "mixed" ? rec.kind : "mixed",
            rootPath: normalizeDirPath(rec.rootPath),
          });
        }
      }
    } catch { }
  }

  for (const envCol of parseEnvCollections()) {
    byId.set(envCol.id, envCol);
  }

  return Array.from(byId.values());
}

/**
 * Returns public collection descriptors without exposing physical server filesystem paths.
 */
export async function listPublicCollections(dataDir?: string): Promise<PublicStorageCollection[]> {
  const cols = await loadStorageCollections(dataDir);
  return cols.map(({ id, label, kind }) => ({ id, label, kind }));
}

/**
 * Validates an optional relative subpath inside a collection root (blocks traversal & absolute escapes).
 */
export function sanitizeRelativeSubPath(subPath?: string): string | null {
  if (!subPath || !subPath.trim()) return "";
  const raw = subPath.trim().replace(/\\/g, "/");
  if (
    raw.includes("\0") ||
    raw.startsWith("/") ||
    /^[a-zA-Z]:/.test(raw) ||
    raw.includes("//")
  ) {
    return null;
  }
  const segments = raw.split("/").filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === ".." || /[\x00-\x1f<>:"|?*]/.test(seg)) {
      return null;
    }
  }
  return segments.join("/");
}

/**
 * Resolves a logical `collectionId` (+ optional safe relative `subPath`) to its physical storage root.
 */
export async function resolveCollectionPath(
  collectionId: string,
  subPath?: string,
  dataDir?: string,
): Promise<{ ok: true; path: string; collection: StorageCollection } | { ok: false; error: string; status: number }> {
  const id = collectionId.trim();
  if (!VALID_COLLECTION_ID.test(id)) {
    return { ok: false, error: `Invalid collection identifier '${collectionId}'`, status: 400 };
  }

  const cols = await loadStorageCollections(dataDir);
  const matched = cols.find((c) => c.id === id);
  if (!matched) {
    return { ok: false, error: `Unknown collection '${id}'. Query GET /api/collections for valid IDs.`, status: 404 };
  }

  const safeSub = sanitizeRelativeSubPath(subPath);
  if (safeSub === null) {
    return { ok: false, error: "Invalid collection subPath (traversal or absolute path rejected)", status: 400 };
  }

  const resolved = safeSub ? `${matched.rootPath}/${safeSub}` : matched.rootPath;
  return { ok: true, path: resolved, collection: matched };
}
