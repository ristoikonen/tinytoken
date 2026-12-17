/**
 * HTTP API Handlers for Learning & Transactional Archive Operations (handlers/learningHandlers.ts)
 *
 * Implements:
 * - Second archive-ingestion path accepting pre-built ZIP archives
 * - Generation-based transactional archive hot-swap with strict validation and rollback
 * - Zero-downtime archive swapping while keeping persistent knowledge layer intact
 * - Query endpoints for versioned object recipes and append-only evidence ledger
 */

import type { LearningSource } from "../models/learning";
import { listTokenArchives, type ArchiveManager } from "../utils/archiveManager";
import { errorResponse, jsonResponse, verifySameOriginMutation } from "../utils/response";
import type { VisualTraitCategory, VisualTraitRegistry } from "../utils/visualTraitRegistry";

const DEFAULT_MAX_ARCHIVE_UPLOAD_MB = 500;

function getMaxArchiveUploadBytes(): number {
  const raw = Bun.env.APP_MAX_ARCHIVE_UPLOAD_MB ?? Bun.env.MAX_ARCHIVE_UPLOAD_MB;
  const parsed = raw ? Number(raw) : NaN;
  const mb = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_ARCHIVE_UPLOAD_MB;
  return Math.floor(mb * 1024 * 1024);
}

async function readBoundedRequestBytes(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: number; error: string }> {
  if (!req.body) {
    const arr = new Uint8Array(await req.arrayBuffer());
    if (arr.byteLength > maxBytes) {
      return { ok: false, status: 413, error: `Archive upload exceeds limit (${maxBytes} bytes)` };
    }
    return { ok: true, bytes: arr };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: `Archive upload exceeds limit (${maxBytes} bytes)` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

export class LearningHandlers {
  constructor(
    private archiveManager: ArchiveManager,
    private visualRegistry: VisualTraitRegistry,
  ) {}

  /**
   * POST /api/archive/swap
   * Second archive-ingestion path: Accepts a pre-built tokens.zip archive directly,
   * enforces upload size limits before buffering, validates structurally, and swaps atomically.
   */
  public async handleArchiveSwap(req: Request): Promise<Response> {
    const forbidden = verifySameOriginMutation(req, [
      "application/zip",
      "application/octet-stream",
      "multipart/form-data",
    ]);
    if (forbidden) return forbidden;

    const maxUploadBytes = getMaxArchiveUploadBytes();
    const contentLengthHeader = req.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxUploadBytes) {
        return errorResponse(
          `Archive upload exceeds maximum allowed size (${Math.round(maxUploadBytes / (1024 * 1024))} MB)`,
          413,
        );
      }
    }

    if (!this.archiveManager.tryAcquireWriteLock()) {
      return errorResponse("Another archive write or swap is currently in progress", 409);
    }

    try {
      const contentType = req.headers.get("content-type") || "";
      let archiveBytes: Uint8Array | null = null;

      if (contentType.includes("multipart/form-data")) {
        try {
          const formData = await req.formData();
          const file = formData.get("archive") || formData.get("file");
          if (file && typeof (file as any).arrayBuffer === "function") {
            const blob = file as Blob;
            if (blob.size > maxUploadBytes) {
              return errorResponse(
                `Archive upload exceeds maximum allowed size (${Math.round(maxUploadBytes / (1024 * 1024))} MB)`,
                413,
              );
            }
            archiveBytes = new Uint8Array(await blob.arrayBuffer());
          }
        } catch (err: any) {
          return errorResponse(`Could not parse multipart form: ${err?.message || String(err)}`, 400);
        }
      } else {
        try {
          const readRes = await readBoundedRequestBytes(req, maxUploadBytes);
          if (!readRes.ok) {
            return errorResponse(readRes.error, readRes.status);
          }
          archiveBytes = readRes.bytes;
        } catch (err: any) {
          return errorResponse(`Could not read request body: ${err?.message || String(err)}`, 400);
        }
      }

      if (!archiveBytes || archiveBytes.length < 22) {
        return errorResponse("Empty or invalid archive payload. Provide a valid ZIP container.", 400);
      }
      if (archiveBytes.length > maxUploadBytes) {
        return errorResponse(
          `Archive upload exceeds maximum allowed size (${Math.round(maxUploadBytes / (1024 * 1024))} MB)`,
          413,
        );
      }

      const swapResult = await this.archiveManager.swapArchive(archiveBytes);
      if (!swapResult.success) {
        return jsonResponse(
          {
            success: false,
            error: swapResult.error || "Archive validation failed. Active archive remains untouched.",
            activeGeneration: swapResult.generation,
            activeTokens: swapResult.totalTokens,
            archiveSizeBytes: swapResult.archiveSizeBytes,
          },
          400,
        );
      }

      const recipes = await this.visualRegistry.getRecipes();
      const evidence = await this.visualRegistry.getEvidence();

      return jsonResponse({
        success: true,
        message: `Swapped to Archive Generation ${swapResult.generation} (${swapResult.totalTokens} tokens). Learnings preserved.`,
        generation: swapResult.generation,
        totalTokens: swapResult.totalTokens,
        archiveSizeBytes: swapResult.archiveSizeBytes,
        archiveCrc32Hex: swapResult.crc32Hex,
        learningsPreserved: true,
        activeRecipesCount: recipes.length,
        activeEvidenceCount: evidence.length,
      });
    } catch (err: any) {
      return errorResponse(`Archive swap failed: ${err?.message || String(err)}`, 500);
    } finally {
      this.archiveManager.releaseWriteLock();
    }
  }

  /**
   * GET /api/archive/status
   * Reports active archive generation and knowledge layer statistics.
   */
  public async handleArchiveStatus(): Promise<Response> {
    const gen = this.archiveManager.getGenerationState();
    const recipes = await this.visualRegistry.getRecipes();
    const evidence = await this.visualRegistry.getEvidence();
    const traits = this.visualRegistry.getAll();

    return jsonResponse({
      success: true,
      archive: gen,
      knowledge: {
        totalCentroidTraits: Object.keys(traits).length,
        totalObjectRecipes: recipes.length,
        totalEvidenceObservations: evidence.length,
      },
    });
  }

  /**
   * POST /api/archive/freeze
   * Freezes active tokens.zip into APP_ARCHIVE_DIR, registered with stable ID,
   * timestamp + token count filename, SHA-256, and optional label.
   */
  public async handleArchiveFreeze(req: Request): Promise<Response> {
    const forbidden = verifySameOriginMutation(req);
    if (forbidden) return forbidden;

    let label: string | undefined;
    let archiveName: string | undefined;
    if (req.headers.get("content-type")?.includes("application/json")) {
      try {
        const body = (await req.json()) as { label?: string; archiveName?: string };
        if (body && typeof body.label === "string" && body.label.trim()) {
          label = body.label.trim();
        }
        if (body && typeof body.archiveName === "string" && body.archiveName.trim()) {
          archiveName = body.archiveName.trim();
        }
      } catch {
        return errorResponse("Invalid JSON payload", 400);
      }
    }

    const result = await this.archiveManager.freezeActiveArchive({ label, archiveName });
    if (!result.success) {
      return jsonResponse({ success: false, error: result.error }, 400);
    }

    return jsonResponse({
      success: true,
      message: `Frozen archive '${result.archive?.filename}' saved to archive repository`,
      archive: result.archive,
    });
  }

  /**
   * GET /api/archive/list
   * Returns list of approved archived token collections from APP_ARCHIVE_DIR & archive_registry.json.
   */
  public async handleArchiveList(): Promise<Response> {
    const archives = await listTokenArchives();
    return jsonResponse({
      success: true,
      count: archives.length,
      archives,
    });
  }

  /**
   * GET /api/learning/recipes
   * Returns all versioned, token-independent object recipes.
   */
  public async handleGetRecipes(): Promise<Response> {
    const recipes = await this.visualRegistry.getRecipes();
    return jsonResponse({
      success: true,
      count: recipes.length,
      recipes,
    });
  }

  /**
   * GET /api/learning/evidence
   * Returns observation records from the append-oriented evidence ledger.
   */
  public async handleGetEvidence(): Promise<Response> {
    const evidence = await this.visualRegistry.getEvidence();
    return jsonResponse({
      success: true,
      count: evidence.length,
      evidence,
    });
  }

  /**
   * POST /api/learning/evidence
   * Appends an observation record directly to the evidence ledger.
   */
  public async handleRecordEvidence(req: Request): Promise<Response> {
    const forbidden = verifySameOriginMutation(req);
    if (forbidden) return forbidden;

    try {
      const body = (await req.json()) as {
        tokenId?: string;
        label?: string;
        category?: VisualTraitCategory;
        boundingBox?: [number, number, number, number];
        centroidIds?: number[];
        latitude?: number;
        longitude?: number;
        source?: LearningSource;
        confidence?: number;
      };

      if (!body.tokenId || !body.label) {
        return errorResponse("Both 'tokenId' and 'label' are required", 400);
      }

      const res = await this.visualRegistry.teachObject(
        body.tokenId,
        body.label,
        body.category || "Silhouette",
        body.boundingBox || [0, 0, 1, 1],
        body.centroidIds || [],
        {
          latitude: body.latitude,
          longitude: body.longitude,
          source: body.source,
          confidence: body.confidence,
        },
      );

      return jsonResponse({
        success: true,
        evidence: res.evidence,
        recipe: res.recipe,
      });
    } catch (err: any) {
      return errorResponse(`Failed to record evidence: ${err?.message || String(err)}`, 500);
    }
  }
}
