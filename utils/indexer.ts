/**
 * Native Bun Directory Scanner & Custom 25 KB Tokenizer (utils/indexer.ts)
 *
 * Implements `Win11TokenPipeline` using:
 * - Bun native I/O (`Bun.Glob`, `Bun.file`, `Bun.write`, `Bun.inflateSync`)
 * - Real Meta DINOv3 ViT-S/16 ONNX (`q8`) 384-byte `[CLS]` embeddings (`EmbeddingModelId.DINOV3_VITS16_Q8 = 0x02`)
 * - Google Chrome PDFium WASM (`@hyzyla/pdfium`) for real multi-page PDF rasterization & clean Unicode text extraction
 * - `sharp` for 320px `smartSubsample` WebP previews and true 16x16 RGB VQ codebook grids
 */

import sharp from "sharp";
import {
  ALLOWED_DOCUMENT_EXTENSIONS,
  ALLOWED_EXTENSIONS,
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_TEXT_DOCUMENT_EXTENSIONS,
  AllowedFileTypes,
  DEFAULT_DOC_PAGE_HEIGHT,
  DEFAULT_DOC_PAGE_WIDTH,
  EmbeddingModelId,
  getAppDocumentDir,
  getMaxPagesPerDoc,
  getWorkerCount,
  PREVIEW_TARGET_HEIGHT,
  PREVIEW_TARGET_WIDTH,
  PreviewFormat,
  redactImageDirForDisplay,
  type TokenMetadataPayload,
  WEBP_WARNING_QUALITY,
  type ZipTokenIndexEntry,
} from "../models/token";
import {
  dinoEmbeddingToHex,
  extractColorHogFallbackFromRgb224,
} from "./dinoEmbedding";
import { bgeEmbeddingToHex, extractRealBgeEmbedding } from "./bgeEmbedding";
import {
  type DocumentProcessor,
  type ExtractedDocumentInfo,
  getDocumentProcessor,
  MAXIMUM_DECOMPRESSED_DOCX,
  maximum_decompressed_DOCX,
} from "./documentProcessor";
import {
  extensionToMimeType,
  rasterizeAssetToWebpAndTensors,
} from "./imagePreview";
import { PipelineBenchmark, type PipelineBenchmarkReport } from "./benchmark";
import { type PageBundle, renderPdfPagesWithPdfium } from "./pdfEngine";
import { decodeBinaryToken, encodeBinaryToken } from "./tokenCodec";
import { vqGridToHex } from "./vqCodebook";
import {
  type SerializedManifestEntry,
  CompressedTokenSearchEngine,
  StreamingZipWriter,
} from "./zipEngine";

export {
  ALLOWED_DOCUMENT_EXTENSIONS,
  ALLOWED_EXTENSIONS,
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_TEXT_DOCUMENT_EXTENSIONS,
  AllowedFileTypes,
  type DocumentProcessor,
  type ExtractedDocumentInfo,
  type PageBundle,
  getDocumentProcessor,
  MAXIMUM_DECOMPRESSED_DOCX,
  maximum_decompressed_DOCX,
  PipelineBenchmark,
  type PipelineBenchmarkReport,
};

export interface IndexerConfig {
  sourceDirectory: string;
  documentDirectory?: string;
  folders?: string[];
  outputZipPath: string;
  dataDirectory?: string;
  useZip?: boolean;
  allowedExtensions?: string[];
  maxTokenSizeKb: number;
  maxPagesPerDocument?: number;
}

export type ArchiveTokenItem = {
  entryName: string;
  tokenBytes: Uint8Array;
  meta: Omit<
    ZipTokenIndexEntry,
    | "localHeaderOffset"
    | "dataOffset"
    | "compressedSize"
    | "uncompressedSize"
    | "compressionMethod"
    | "crc32"
  >;
};

const IMAGE_EXTENSIONS = AllowedFileTypes.IMAGE_SET;
const DOCUMENT_EXTENSIONS = AllowedFileTypes.DOCUMENT_SET;

function getBasename(fullPath: string, fallback = "asset.bin"): string {
  return fullPath.replace(/\\/g, "/").split("/").pop() ?? fallback;
}

export class Win11TokenPipeline {
  constructor(private config: IndexerConfig) { }

  public isZipMode(): boolean {
    if (this.config.useZip !== undefined) {
      return this.config.useZip;
    }
    const normalized = this.config.outputZipPath.replace(/\\/g, "/");
    const isAppTokensZip = normalized === "tokens.zip" || normalized.endsWith("/tokens.zip");
    if (!isAppTokensZip) {
      return true;
    }
    return Bun.env.APP_ZIP_USE !== "false";
  }

  public setSourceDirectory(dir: string): void {
    this.config.sourceDirectory = dir;
  }

  public getSourceDirectory(): string {
    return this.config.sourceDirectory;
  }

  /**
   * Enforces the hard 25 KB token limit when APP_STOP_ON_25KB_LIMIT=true.
   */
  private enforceMaxTokenSize(tokenBytes: Uint8Array): void {
    if (Bun.env.APP_STOP_ON_25KB_LIMIT === "true") {
      const maxBytes = this.config.maxTokenSizeKb * 1024;
      if (tokenBytes.byteLength > maxBytes) {
        throw new Error(
          `Token exceeds maximum size: ${tokenBytes.byteLength} / ${maxBytes} bytes`,
        );
      }
    }
  }

  private async readAndHashSourceFile(
    fullPath: string,
    benchmark?: PipelineBenchmark,
  ): Promise<{ sourceHash: string; rawBytes?: Uint8Array }> {
    const file = Bun.file(fullPath);
    if (!(await file.exists())) {
      throw new Error(`Source file not found while hashing: ${fullPath}`);
    }

    const maxFileMb = Number(Bun.env.APP_MAX_FILE_SIZE) || 10;
    const maxFileSizeBytes = maxFileMb * 1024 * 1024;
    if (file.size <= maxFileSizeBytes) {
      const startNs = Bun.nanoseconds();
      const rawBytes = new Uint8Array(await file.arrayBuffer());
      benchmark?.recordFileRead(rawBytes.byteLength, Bun.nanoseconds() - startNs);
      const sourceHash = new Bun.CryptoHasher("sha256").update(rawBytes).digest("hex");
      return { sourceHash, rawBytes };
    }

    // Oversized file: stream-hash without loading into RAM
    return { sourceHash: await this.hashSourceFile(fullPath, benchmark) };
  }

  private async hashSourceFile(
    fullPath: string,
    benchmark?: PipelineBenchmark,
  ): Promise<string> {
    const file = Bun.file(fullPath);
    if (!(await file.exists())) {
      throw new Error(`Source file not found while hashing: ${fullPath}`);
    }

    const hasher = new Bun.CryptoHasher("sha256");
    const startNs = Bun.nanoseconds();
    let bytesRead = 0;
    for await (const chunk of file.stream()) {
      hasher.update(chunk);
      bytesRead += chunk.byteLength;
    }
    benchmark?.recordFileRead(bytesRead, Bun.nanoseconds() - startNs);
    return hasher.digest("hex");
  }

  /**
   * Scans a directory using native `Bun.Glob` (zero node:fs imports) and filters by allowedExtensions.
   * Explicitly distinguishes an empty directory from a failed scan when logging.
   */
  public async scanDirectory(
    dir: string = this.config.sourceDirectory,
    filterSet?: ReadonlySet<string>,
  ): Promise<string[]> {
    const matchedFiles: string[] = [];
    const extSet =
      filterSet ?? new Set(this.config.allowedExtensions!.map((e) => e.toLowerCase()));

    let totalSeen = 0;
    const displayDir = redactImageDirForDisplay(dir);
    try {
      const glob = new Bun.Glob("**/*");
      for await (const relPath of glob.scan({ cwd: dir, onlyFiles: true })) {
        totalSeen++;
        const normalizedRel = relPath.replace(/\\/g, "/");
        const dotIdx = normalizedRel.lastIndexOf(".");
        if (dotIdx !== -1) {
          const ext = normalizedRel.slice(dotIdx).toLowerCase();
          if (extSet.has(ext)) {
            matchedFiles.push(`${dir.replace(/\\/g, "/").replace(/\/$/, "")}/${normalizedRel}`);
          }
        }
      }

      if (totalSeen === 0) {
        console.info(`[SCAN_EMPTY] Directory "${displayDir}" is empty (0 files found).`);
      } else if (matchedFiles.length === 0) {
        console.info(
          `[SCAN_NO_MATCH] Directory "${displayDir}" contains ${totalSeen} file(s), but none matched the allowed extensions filter.`,
        );
      } else {
        console.info(
          `[SCAN_SUCCESS] Scanned directory "${displayDir}": found ${matchedFiles.length} matching file(s) (out of ${totalSeen} total).`,
        );
      }
    } catch (err) {
      console.error(
        `[SCAN_FAILED] Failed to scan directory "${displayDir}": ${redactImageDirForDisplay(err instanceof Error ? err.message : String(err))}`,
      );
    }

    matchedFiles.sort();
    return matchedFiles;
  }

  /**
   * Scans `documentDirectory` (`./documents`) for existing PDF/DOCX documents.
   */
  public async scanDocumentDirectory(): Promise<string[]> {
    const docDir = this.config.documentDirectory ?? getAppDocumentDir();
    const hasExplicitExtensions =
      Array.isArray(this.config.allowedExtensions) &&
      this.config.allowedExtensions.length > 0;
    if (hasExplicitExtensions) {
      const allowedSet = new Set(
        this.config.allowedExtensions!
          .map((e) => e.toLowerCase())
          .filter((e) => DOCUMENT_EXTENSIONS.has(e)),
      );
      if (allowedSet.size === 0) return [];
      return this.scanDirectory(docDir, allowedSet);
    }
    return this.scanDirectory(docDir, DOCUMENT_EXTENSIONS);
  }

  /**
   * Creates a valid 25 KB binary token for an oversized source file (> APP_MAX_FILE_SIZE).
   * Ensures the build is not blocked and allows searching for:
   *   searchOCR("File size over max size")
   */
  private async createOversizedFileToken(
    filename: string,
    fullPath: string,
    ext: string,
    fileSize: number,
    maxFileMb: number,
    tokenCounter: number,
    createdAt: string,
  ): Promise<ArchiveTokenItem> {
    const id = `tok_${String(tokenCounter).padStart(5, "0")}_${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    const entryName = `${id}.token`;
    const fileSizeMb = (fileSize / (1024 * 1024)).toFixed(2);

    const safeTitle = filename.replace(/[<>&"']/g, "").slice(0, 26);
    const svgWarning = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320" width="320" height="320">
      <rect width="320" height="320" fill="#7f1d1d"/>
      <rect x="24" y="24" width="272" height="272" rx="8" fill="#1e293b" stroke="#ef4444" stroke-width="2"/>
      <polygon points="160,70 230,195 90,195" fill="#dc2626"/>
      <text x="160" y="175" fill="#ffffff" font-family="sans-serif" font-size="28" font-weight="bold" text-anchor="middle">!</text>
      <text x="160" y="228" fill="#ef4444" font-family="sans-serif" font-size="12" font-weight="bold" text-anchor="middle">FILE SIZE OVER MAX SIZE</text>
      <text x="160" y="250" fill="#e2e8f0" font-family="monospace" font-size="11" text-anchor="middle">${fileSizeMb} MB &gt; ${maxFileMb} MB</text>
      <text x="160" y="272" fill="#94a3b8" font-family="sans-serif" font-size="10" text-anchor="middle">${safeTitle}</text>
    </svg>`;

    const previewWebp = await sharp(new TextEncoder().encode(svgWarning))
      .resize(PREVIEW_TARGET_WIDTH, PREVIEW_TARGET_HEIGHT)
      .webp({ quality: WEBP_WARNING_QUALITY })
      .toBuffer();

    const ocrText = `File size over max size: ${filename} (${fileSizeMb} MB > ${maxFileMb} MB limit) | Source path: ${redactImageDirForDisplay(fullPath)}`;
    const fallbackDino = extractColorHogFallbackFromRgb224(new Uint8Array(224 * 224 * 3).fill(128));

    const metadata: TokenMetadataPayload = {
      id,
      filename,
      sourcePath: `/api/oversized/${encodeURIComponent(filename)}`,
      mimeType: extensionToMimeType(ext),
      page: 1,
      totalPages: 1,
      width: DEFAULT_DOC_PAGE_WIDTH,
      height: DEFAULT_DOC_PAGE_HEIGHT,
      colorDepth: 24,
      createdAt,
      ocrText,
      dinoEmbeddingHex: dinoEmbeddingToHex(fallbackDino),
      tags: ["file-size-over-max", "oversized-file", ext.replace(".", ""), "warning"],
    };

    const tokenBytes = await encodeBinaryToken({
      originalFileSize: fileSize,
      width: DEFAULT_DOC_PAGE_WIDTH,
      height: DEFAULT_DOC_PAGE_HEIGHT,
      page: 1,
      previewFormat: PreviewFormat.WEBP,
      shardBlockId: Math.floor((tokenCounter - 1) / 64),
      shardIndex: (tokenCounter - 1) % 64,
      embeddingModelId: EmbeddingModelId.COLOR_HOG_FALLBACK,
      vqIndices: new Uint8Array(256).fill(253), // Charcoal anchor
      metadata,
      previewBytes: new Uint8Array(previewWebp),
    });

    this.enforceMaxTokenSize(tokenBytes);
    const decoded = await decodeBinaryToken(tokenBytes);

    return {
      entryName,
      tokenBytes,
      meta: {
        id,
        entryName,
        filename,
        sourcePath: metadata.sourcePath,
        mimeType: metadata.mimeType,
        page: 1,
        totalPages: 1,
        width: DEFAULT_DOC_PAGE_WIDTH,
        height: DEFAULT_DOC_PAGE_HEIGHT,
        originalFileSize: fileSize,
        previewFormat: PreviewFormat.WEBP,
        flags: decoded.flags,
        ocrText,
        createdAt,
        merkleRootHex: decoded.merkleRootHex,
        snarkVerified: decoded.snarkAttestation.valid,
        vqIndices: decoded.vqIndices,
        dinoEmbedding: fallbackDino,
        embeddingModelId: EmbeddingModelId.COLOR_HOG_FALLBACK,
      },
    };
  }

  /**
   * Format-aware document info extraction delegating to DocumentProcessor registry.
   */
  public async extractDocumentInfo(
    rawBytes: Uint8Array,
    filename: string,
    ext: string,
  ): Promise<ExtractedDocumentInfo> {
    const processor = getDocumentProcessor(ext);
    return processor.extract(rawBytes, filename);
  }

  /**
   * Tokenizes an in-memory image buffer (e.g. from Google Photos or dynamic ingestion):
   * - Lean 320x320 WebP raster preview (Section III)
   * - True decoded 16x16 RGB VQ codebook grid (Section I, 256B)
   * - Real 384B Int8 Meta DINOv3 ViT-S/16 CLS semantic embedding (Section II, modelId=0x02)
   * - Ed25519 signature + GF(2^8) Reed-Solomon parity in a 25 KB envelope
   */
  public async tokenizeBuffer(
    rawBytes: Uint8Array,
    filename: string,
    tokenCounter: number,
    options?: {
      createdAt?: string;
      sourcePath?: string;
      mimeType?: string;
      tags?: string[];
      ocrNote?: string;
      benchmark?: PipelineBenchmark;
    },
  ): Promise<ArchiveTokenItem> {
    const tTokenStart = Bun.nanoseconds();
    const dotIdx = filename.lastIndexOf(".");
    const ext = dotIdx !== -1 ? filename.slice(dotIdx).toLowerCase() : ".jpg";

    const id = `tok_${String(tokenCounter).padStart(5, "0")}_${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    const entryName = `${id}.token`;

    const bundle = await rasterizeAssetToWebpAndTensors(rawBytes, ext, filename, 1, 1);
    if (options?.benchmark && bundle.timing) {
      options.benchmark.recordSharp(bundle.timing.sharpNs);
      options.benchmark.recordVq(bundle.timing.vqNs);
      options.benchmark.recordDino(bundle.timing.dinoNs);
    }
    const dinoEmbeddingHex = dinoEmbeddingToHex(bundle.dinoEmbedding);

    const createdAt = options?.createdAt || new Date().toISOString();
    const sourcePath = options?.sourcePath || `/api/image/${encodeURIComponent(filename)}`;
    const mimeType = options?.mimeType || extensionToMimeType(ext);
    const svgTextNote = bundle.svgExtractedText ? ` | SVG Text: ${bundle.svgExtractedText}` : "";
    const extraOcr = options?.ocrNote ? ` | ${options.ocrNote}` : "";
    const ocrText =
      `Image Asset: ${filename} | Dimensions: ${bundle.width}x${bundle.height} (${bundle.colorDepth}-bit ${ext.replace(".", "").toUpperCase()} -> 320x320 WebP ${bundle.previewBytes.length}B)` +
      `${svgTextNote}${extraOcr} | DINOv3-ViT-S16-384B + 16x16 VQ + 256B SHARK/SNARK. Source path: ${sourcePath}`;

    const metadata: TokenMetadataPayload = {
      id,
      filename,
      sourcePath,
      mimeType,
      page: 1,
      totalPages: 1,
      width: bundle.width,
      height: bundle.height,
      colorDepth: bundle.colorDepth,
      createdAt,
      ocrText,
      dinoEmbeddingHex,
      tags: options?.tags || ["google-photos", ext.replace(".", ""), "dinov3-vit-s16", "webp-preview", "verified"],
    };

    const tEnc0 = Bun.nanoseconds();
    const tokenBytes = await encodeBinaryToken({
      originalFileSize: rawBytes.length,
      width: bundle.width,
      height: bundle.height,
      page: 1,
      previewFormat: bundle.previewFormat,
      shardBlockId: Math.floor((tokenCounter - 1) / 64),
      shardIndex: (tokenCounter - 1) % 64,
      embeddingModelId: bundle.embeddingModelId,
      vqIndices: bundle.vqIndices,
      metadata,
      previewBytes: bundle.previewBytes,
    });
    const encNs = Bun.nanoseconds() - tEnc0;
    if (options?.benchmark) {
      options.benchmark.recordEncode(encNs);
    }

    this.enforceMaxTokenSize(tokenBytes);

    const tDec0 = Bun.nanoseconds();
    const decoded = await decodeBinaryToken(tokenBytes);
    const decNs = Bun.nanoseconds() - tDec0;
    if (options?.benchmark) {
      options.benchmark.recordDecode(decNs);
      const sigVerifyNs = (decoded.snarkAttestation.verifiedInUs || 0) * 1000;
      options.benchmark.recordSigVerify(sigVerifyNs);
      options.benchmark.recordTokenLatency(Bun.nanoseconds() - tTokenStart);
    }

    return {
      entryName,
      tokenBytes,
      meta: {
        id,
        entryName,
        filename,
        sourcePath: metadata.sourcePath,
        mimeType: metadata.mimeType,
        page: 1,
        totalPages: 1,
        width: bundle.width,
        height: bundle.height,
        originalFileSize: rawBytes.length,
        previewFormat: bundle.previewFormat,
        flags: decoded.flags,
        ocrText,
        createdAt,
        merkleRootHex: decoded.merkleRootHex,
        snarkVerified: decoded.snarkAttestation.valid,
        vqIndices: bundle.vqIndices,
        dinoEmbedding: bundle.dinoEmbedding,
        embeddingModelId: bundle.embeddingModelId,
      },
    };
  }

  /**
   * Tokenizes a single image or SVG file from `sourceDirectory` (`./images`), generating:
   * - Lean 320x320 WebP raster preview (Section III)
   * - True decoded 16x16 RGB VQ codebook grid (Section I, 256B)
   * - Real 384B Int8 Meta DINOv3 ViT-S/16 CLS semantic embedding (Section II, modelId=0x02)
   */
  public async tokenizeImageFile(
    fullPath: string,
    tokenCounter: number,
    benchmark?: PipelineBenchmark,
    preloadedBytes?: Uint8Array,
  ): Promise<ArchiveTokenItem | null> {
    const tRead0 = Bun.nanoseconds();
    const bunFile = Bun.file(fullPath);
    if (!preloadedBytes && !(await bunFile.exists())) return null;

    const filename = getBasename(fullPath, "asset.bin");
    const dotIdx = filename.lastIndexOf(".");
    const ext = dotIdx !== -1 ? filename.slice(dotIdx).toLowerCase() : "";
    const createdAt = new Date(bunFile.lastModified || Date.now()).toISOString();

    const maxFileMb = Number(Bun.env.APP_MAX_FILE_SIZE) || 10;
    const maxFileSizeBytes = maxFileMb * 1024 * 1024;
    const fileSize = preloadedBytes ? preloadedBytes.byteLength : bunFile.size;

    if (fileSize > maxFileSizeBytes) {
      return this.createOversizedFileToken(
        filename,
        fullPath,
        ext,
        fileSize,
        maxFileMb,
        tokenCounter,
        createdAt,
      );
    }

    let rawBytes: Uint8Array;
    if (preloadedBytes) {
      rawBytes = preloadedBytes;
    } else {
      rawBytes = new Uint8Array(await bunFile.arrayBuffer());
      const readNs = Bun.nanoseconds() - tRead0;
      if (benchmark) {
        benchmark.recordFileRead(rawBytes.length, readNs);
      }
    }

    return this.tokenizeBuffer(rawBytes, filename, tokenCounter, {
      createdAt,
      sourcePath: `/api/image/${encodeURIComponent(filename)}`,
      mimeType: bunFile.type || extensionToMimeType(ext),
      tags: ["local-image", ext.replace(".", ""), "dinov3-vit-s16", "webp-preview", "verified"],
      ocrNote: `Source path: ${redactImageDirForDisplay(fullPath)}`,
      benchmark,
    });
  }

  /**
   * Tokenizes a document file from `documentDirectory` (`./documents`):
   * Format-aware routing via `DocumentProcessor` (PDFium, DOCX with 20MB guard, Text/Markdown, Fallback).
   */
  public async tokenizeDocumentFile(
    fullPath: string,
    startTokenCounter: number,
    benchmark?: PipelineBenchmark,
    preloadedBytes?: Uint8Array,
  ): Promise<ArchiveTokenItem[]> {
    const tRead0 = Bun.nanoseconds();
    const bunFile = Bun.file(fullPath);
    if (!preloadedBytes && !(await bunFile.exists())) return [];

    const filename = getBasename(fullPath, "document.pdf");
    const dotIdx = filename.lastIndexOf(".");
    const ext = dotIdx !== -1 ? filename.slice(dotIdx).toLowerCase() : ".pdf";
    const createdAt = new Date(bunFile.lastModified || Date.now()).toISOString();
    const maxPagesPerDoc = this.config.maxPagesPerDocument ?? getMaxPagesPerDoc();

    // Requirement 4 & 5: Validate file size against APP_MAX_FILE_SIZE
    const maxFileMb = Number(Bun.env.APP_MAX_FILE_SIZE) || 10;
    const maxFileSizeBytes = maxFileMb * 1024 * 1024;
    const fileSize = preloadedBytes ? preloadedBytes.byteLength : bunFile.size;

    if (fileSize > maxFileSizeBytes) {
      return [
        await this.createOversizedFileToken(
          filename,
          fullPath,
          ext,
          fileSize,
          maxFileMb,
          startTokenCounter,
          createdAt,
        ),
      ];
    }

    let rawBytes: Uint8Array;
    if (preloadedBytes) {
      rawBytes = preloadedBytes;
    } else {
      rawBytes = new Uint8Array(await bunFile.arrayBuffer());
      const readNs = Bun.nanoseconds() - tRead0;
      if (benchmark) {
        benchmark.recordFileRead(rawBytes.length, readNs);
      }
    }
    const processor = getDocumentProcessor(ext);

    let pdfiumFailureReason: string | null = null;
    let pageBundles: PageBundle[] = [];

    if (ext === ".pdf") {
      try {
        pageBundles = await renderPdfPagesWithPdfium(rawBytes, maxPagesPerDoc);
      } catch (err) {
        pdfiumFailureReason = err instanceof Error ? err.message : String(err);
        console.warn(`PDFium fallback for ${filename}:`, err);
      }
    } else {
      try {
        pageBundles = await processor.renderPages(rawBytes, maxPagesPerDoc, filename);
      } catch (err) {
        console.warn(`Document processor fallback for ${filename}:`, err);
      }
    }

    if (pageBundles.length > 0) {
      const items: ArchiveTokenItem[] = [];
      let counter = startTokenCounter;

      for (const pg of pageBundles) {
        const tTokenStart = Bun.nanoseconds();
        if (benchmark && pg.timing) {
          benchmark.recordSharp(pg.timing.sharpNs);
          benchmark.recordVq(pg.timing.vqNs);
          benchmark.recordDino(pg.timing.dinoNs);
        }
        const seq = counter++;
        const safeFile = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
        const id = `tok_${String(seq).padStart(5, "0")}_p${pg.page}_${safeFile}`;
        const entryName = `${id}.token`;
        const dinoEmbeddingHex = dinoEmbeddingToHex(pg.dinoEmbedding);
        const bgeEmbeddingHex = pg.bgeEmbedding ? bgeEmbeddingToHex(pg.bgeEmbedding) : undefined;
        const bgeModelId = pg.bgeEmbedding
          ? (pg.bgeModelId ?? EmbeddingModelId.BGE_SMALL_EN_V15_Q8)
          : undefined;

        const snippetPart = pg.extractedText ? ` | Page Text: ${pg.extractedText}` : "";
        const ocrText =
          `${ext === ".pdf" ? "PDF" : "Document"} Page ${pg.page}/${pg.totalPages}: ${filename} (${(rawBytes.length / 1024).toFixed(1)} KB, ${pg.width}x${pg.height}px)` +
          `${snippetPart} | Source path: ${redactImageDirForDisplay(fullPath)}`;

        const metadata: TokenMetadataPayload = {
          id,
          filename,
          sourcePath: `/api/document/${encodeURIComponent(filename)}#page=${pg.page}`,
          mimeType: bunFile.type || extensionToMimeType(ext),
          page: pg.page,
          totalPages: pg.totalPages,
          width: pg.width,
          height: pg.height,
          colorDepth: 24,
          createdAt,
          ocrText,
          dinoEmbeddingHex,
          bgeEmbeddingHex,
          bgeModelId,
          tags: [
            "local-document",
            ext.replace(".", ""),
            `page-${pg.page}-of-${pg.totalPages}`,
            ext === ".pdf" ? "pdfium-rendered" : "processor-rendered",
            "dinov3-vit-s16",
            ...(bgeEmbeddingHex ? ["bge-small-en-v15"] : []),
            "verified",
            ...(pg.extractedText.includes("DOCX uncompressed size over max size")
              ? ["docx-oversized", "uncompressed-size-over-max"]
              : []),
          ],
        };

        const tEnc0 = Bun.nanoseconds();
        const tokenBytes = await encodeBinaryToken({
          originalFileSize: rawBytes.length,
          width: pg.width,
          height: pg.height,
          page: pg.page,
          previewFormat: pg.previewFormat,
          shardBlockId: Math.floor((seq - 1) / 64),
          shardIndex: (seq - 1) % 64,
          embeddingModelId: pg.embeddingModelId,
          vqIndices: pg.vqIndices,
          metadata,
          previewBytes: pg.previewBytes,
        });
        const encNs = Bun.nanoseconds() - tEnc0;
        if (benchmark) {
          benchmark.recordEncode(encNs);
        }

        this.enforceMaxTokenSize(tokenBytes);

        const tDec0 = Bun.nanoseconds();
        const decoded = await decodeBinaryToken(tokenBytes);
        const decNs = Bun.nanoseconds() - tDec0;
        if (benchmark) {
          benchmark.recordDecode(decNs);
          const sigVerifyNs = (decoded.snarkAttestation.verifiedInUs || 0) * 1000;
          benchmark.recordSigVerify(sigVerifyNs);
          benchmark.recordTokenLatency(Bun.nanoseconds() - tTokenStart);
        }

        items.push({
          entryName,
          tokenBytes,
          meta: {
            id,
            entryName,
            filename,
            sourcePath: metadata.sourcePath,
            mimeType: metadata.mimeType,
            page: pg.page,
            totalPages: pg.totalPages,
            width: pg.width,
            height: pg.height,
            originalFileSize: rawBytes.length,
            previewFormat: pg.previewFormat,
            flags: decoded.flags,
            ocrText,
            createdAt,
            merkleRootHex: decoded.merkleRootHex,
            snarkVerified: decoded.snarkAttestation.valid,
            vqIndices: pg.vqIndices,
            dinoEmbedding: pg.dinoEmbedding,
            bgeEmbedding: pg.bgeEmbedding,
            embeddingModelId: pg.embeddingModelId,
            bgeModelId,
          },
        });
      }
      return items;
    }

    const docInfo = await processor.extract(rawBytes, filename);
    const safeFile = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const id = `tok_${String(startTokenCounter).padStart(5, "0")}_p1_${safeFile}`;
    const entryName = `${id}.token`;

    let fallbackBgeEmbedding: Int8Array | undefined;
    let fallbackBgeModelId: EmbeddingModelId | undefined;
    if (docInfo.extractedText && docInfo.extractedText.trim().length > 0) {
      try {
        const bgeRes = await extractRealBgeEmbedding(docInfo.extractedText);
        fallbackBgeEmbedding = bgeRes.embedding;
        fallbackBgeModelId = bgeRes.modelId;
      } catch (err) {
        console.warn(`BGE embedding failed in fallback for ${filename}:`, err);
      }
    }
    const bgeEmbeddingHex = fallbackBgeEmbedding ? bgeEmbeddingToHex(fallbackBgeEmbedding) : undefined;

    const tTokenStart = Bun.nanoseconds();
    const bundle = await rasterizeAssetToWebpAndTensors(
      rawBytes,
      ext,
      filename,
      1,
      docInfo.totalPages,
      {
        width: docInfo.width,
        height: docInfo.height,
        excerpt: docInfo.extractedText,
      },
    );
    if (benchmark && bundle.timing) {
      benchmark.recordSharp(bundle.timing.sharpNs);
      benchmark.recordVq(bundle.timing.vqNs);
      benchmark.recordDino(bundle.timing.dinoNs);
    }
    const dinoEmbeddingHex = dinoEmbeddingToHex(bundle.dinoEmbedding);

    const snippetPart = docInfo.extractedText ? ` | Excerpt: ${docInfo.extractedText}` : "";
    const failurePrefix = pdfiumFailureReason
      ? `Read failed (PDFium error: ${pdfiumFailureReason}) | `
      : "";
    const ocrText =
      `${failurePrefix}Document: ${filename} (${docInfo.totalPages} pages, ${(rawBytes.length / 1024).toFixed(1)} KB, ${docInfo.width}x${docInfo.height}px @ 150 DPI)` +
      `${snippetPart} | Source path: ${redactImageDirForDisplay(fullPath)}`;

    const tags = [
      "local-document",
      ext.replace(".", ""),
      `${docInfo.totalPages}-pages`,
      "dinov3-vit-s16",
      ...(bgeEmbeddingHex ? ["bge-small-en-v15"] : []),
      "verified",
    ];
    if (pdfiumFailureReason) {
      tags.push("read-failed", "pdfium-failed");
    }
    if (docInfo.isOversized) {
      tags.push("docx-oversized", "uncompressed-size-over-max");
    }

    const metadata: TokenMetadataPayload = {
      id,
      filename,
      sourcePath: `/api/document/${encodeURIComponent(filename)}`,
      mimeType: bunFile.type || extensionToMimeType(ext),
      page: 1,
      totalPages: docInfo.totalPages,
      width: docInfo.width,
      height: docInfo.height,
      colorDepth: 24,
      createdAt,
      ocrText,
      dinoEmbeddingHex,
      bgeEmbeddingHex,
      bgeModelId: fallbackBgeModelId,
      tags,
    };

    const tEnc0 = Bun.nanoseconds();
    const tokenBytes = await encodeBinaryToken({
      originalFileSize: rawBytes.length,
      width: docInfo.width,
      height: docInfo.height,
      page: 1,
      previewFormat: bundle.previewFormat,
      shardBlockId: Math.floor((startTokenCounter - 1) / 64),
      shardIndex: (startTokenCounter - 1) % 64,
      embeddingModelId: bundle.embeddingModelId,
      vqIndices: bundle.vqIndices,
      metadata,
      previewBytes: bundle.previewBytes,
    });
    const encNs = Bun.nanoseconds() - tEnc0;
    if (benchmark) {
      benchmark.recordEncode(encNs);
    }

    this.enforceMaxTokenSize(tokenBytes);

    const tDec0 = Bun.nanoseconds();
    const decoded = await decodeBinaryToken(tokenBytes);
    const decNs = Bun.nanoseconds() - tDec0;
    if (benchmark) {
      benchmark.recordDecode(decNs);
      const sigVerifyNs = (decoded.snarkAttestation.verifiedInUs || 0) * 1000;
      benchmark.recordSigVerify(sigVerifyNs);
      benchmark.recordTokenLatency(Bun.nanoseconds() - tTokenStart);
    }
    return [
      {
        entryName,
        tokenBytes,
        meta: {
          id,
          entryName,
          filename,
          sourcePath: metadata.sourcePath,
          mimeType: metadata.mimeType,
          page: 1,
          totalPages: docInfo.totalPages,
          width: docInfo.width,
          height: docInfo.height,
          originalFileSize: rawBytes.length,
          previewFormat: bundle.previewFormat,
          flags: decoded.flags,
          ocrText,
          createdAt,
          merkleRootHex: decoded.merkleRootHex,
          snarkVerified: decoded.snarkAttestation.valid,
          vqIndices: bundle.vqIndices,
          dinoEmbedding: bundle.dinoEmbedding,
          bgeEmbedding: fallbackBgeEmbedding,
          embeddingModelId: bundle.embeddingModelId,
          bgeModelId: fallbackBgeModelId,
        },
      },
    ];
  }






  /**
   * Tokenizes all real files in `sourceDirectory` (`./images`) and `documentDirectory` (`./documents`)
   * (or across an arbitrary list of `folders`, routing both images and documents automatically)
   * and writes the packed ZIP container to `outputZipPath`.
   */
  public async buildTokenArchive(
    overrideOrOptions?:
      | string
      | { folders?: string[]; sourceDirectory?: string; documentDirectory?: string },
  ): Promise<{
    totalTokens: number;
    imageTokens: number;
    documentTokens: number;
    reusedTokens: number;
    archiveBytes: number;
    elapsedMs: number;
    benchmarkReport?: PipelineBenchmarkReport;
  }> {
    if (typeof overrideOrOptions === "string" && overrideOrOptions.trim()) {
      this.config.sourceDirectory = overrideOrOptions.trim();
      this.config.folders = undefined;
    } else if (overrideOrOptions && typeof overrideOrOptions === "object") {
      if (Array.isArray(overrideOrOptions.folders)) {
        const cleaned = overrideOrOptions.folders
          .map((f) => String(f || "").trim().replace(/\\/g, "/"))
          .filter(Boolean);
        if (cleaned.length > 0) {
          this.config.folders = cleaned;
          this.config.sourceDirectory = cleaned[0]!;
        } else {
          this.config.folders = undefined;
        }
      } else {
        this.config.folders = undefined;
        if (overrideOrOptions.sourceDirectory) {
          this.config.sourceDirectory = overrideOrOptions.sourceDirectory.trim().replace(/\\/g, "/");
        }
        if (overrideOrOptions.documentDirectory) {
          this.config.documentDirectory = overrideOrOptions.documentDirectory
            .trim()
            .replace(/\\/g, "/");
        }
      }
    } else {
      // Explicit default rebuild: never retain stale folders from an earlier Create Archive call
      this.config.folders = undefined;
    }

    const benchmark = new PipelineBenchmark();
    const t0 = performance.now();
    const sourceDir = this.config.sourceDirectory;
    const hasExplicitExtensions =
      Array.isArray(this.config.allowedExtensions) &&
      this.config.allowedExtensions.length > 0;

    const imageFilter = hasExplicitExtensions
      ? new Set(
        this.config.allowedExtensions!
          .map((e) => e.toLowerCase())
          .filter((e) => IMAGE_EXTENSIONS.has(e)),
      )
      : IMAGE_EXTENSIONS;

    const docFilter = hasExplicitExtensions
      ? new Set(
        this.config.allowedExtensions!
          .map((e) => e.toLowerCase())
          .filter((e) => DOCUMENT_EXTENSIONS.has(e)),
      )
      : DOCUMENT_EXTENSIONS;

    let imagePaths: string[] = [];
    let documentPaths: string[] = [];

    if (this.config.folders && this.config.folders.length > 0) {
      const seenImages = new Set<string>();
      const seenDocs = new Set<string>();
      for (const dir of this.config.folders) {
        if (!hasExplicitExtensions || imageFilter.size > 0) {
          const imgs = await this.scanDirectory(dir, imageFilter);
          for (const p of imgs) {
            if (!seenImages.has(p)) {
              seenImages.add(p);
              imagePaths.push(p);
            }
          }
        }
        if (!hasExplicitExtensions || docFilter.size > 0) {
          const docs = await this.scanDirectory(dir, docFilter);
          for (const p of docs) {
            if (!seenDocs.has(p)) {
              seenDocs.add(p);
              documentPaths.push(p);
            }
          }
        }
      }
    } else {
      imagePaths =
        hasExplicitExtensions && imageFilter.size === 0
          ? []
          : await this.scanDirectory(sourceDir, imageFilter);

      documentPaths = await this.scanDocumentDirectory();
    }

    const existingTokens = new Map<string, ZipTokenIndexEntry[]>();
    let existingEngine: CompressedTokenSearchEngine | null = null;
    let nextTokenCounter = 1;
    try {
      if (!this.isZipMode() || (await Bun.file(this.config.outputZipPath).exists())) {
        existingEngine = new CompressedTokenSearchEngine(this.config.outputZipPath, {
          useZip: this.isZipMode(),
          dataDirPath: this.config.dataDirectory,
        });
        await existingEngine.buildIndex();
        for (const entry of existingEngine.getAllEntries()) {
          const key = JSON.stringify([
            entry.filename,
            entry.originalFileSize,
            entry.sourcePath.startsWith("/api/document/"),
          ]);
          const matches = existingTokens.get(key) ?? [];
          matches.push(entry);
          existingTokens.set(key, matches);

          const sequence = /^tok_(\d+)_/.exec(entry.id);
          if (sequence) {
            nextTokenCounter = Math.max(nextTokenCounter, Number(sequence[1]) + 1);
          }
        }
      }
    } catch (err) {
      console.warn("Could not read existing token archive for reuse; rebuilding all tokens:", err);
      existingTokens.clear();
      existingEngine = null;
    }

    const scannedSourceCounts = new Map<string, number>();
    for (const [paths, isDocument] of [[imagePaths, false], [documentPaths, true]] as const) {
      for (const fullPath of paths) {
        const file = Bun.file(fullPath);
        if (!(await file.exists())) continue;
        const filename = getBasename(fullPath, "asset.bin");
        const key = JSON.stringify([filename, file.size, isDocument]);
        scannedSourceCounts.set(key, (scannedSourceCounts.get(key) ?? 0) + 1);
      }
    }

    let reusedTokens = 0;
    const tryReuse = async (
      fullPath: string,
      isDocument: boolean,
      sourceHash: string,
    ): Promise<ArchiveTokenItem[] | null> => {
      const file = Bun.file(fullPath);
      if (!(await file.exists())) return null;
      const filename = getBasename(fullPath, "asset.bin");
      const key = JSON.stringify([filename, file.size, isDocument]);
      const matches = existingTokens
        .get(key)
        ?.filter(
          (entry) =>
            entry.sourceHash === sourceHash &&
            entry.embeddingModelId === EmbeddingModelId.DINOV3_VITS16_Q8,
        );
      if (!existingEngine || scannedSourceCounts.get(key) !== 1 || !matches?.length) return null;
      const orderedMatches = [...matches].sort((a, b) => a.page - b.page);

      if (!isDocument && orderedMatches.length !== 1) return null;
      if (isDocument) {
        const ext = filename.slice(filename.lastIndexOf(".")).toLowerCase();
        const isPdf = ext === ".pdf";
        const expectedPages = isPdf
          ? Math.min(
            orderedMatches[0]!.totalPages,
            this.config.maxPagesPerDocument ?? getMaxPagesPerDoc(),
          )
          : 1;
        if (
          orderedMatches.length !== expectedPages ||
          orderedMatches.some((entry, index) => entry.page !== index + 1)
        ) {
          return null;
        }
      }

      const items: ArchiveTokenItem[] = [];
      for (const entry of orderedMatches) {
        // get token
        const tokenBytes = await existingEngine.extractToken(entry.id);
        if (!tokenBytes || tokenBytes.length < 704) return null;
        const {
          localHeaderOffset: _localHeaderOffset,
          dataOffset: _dataOffset,
          compressedSize: _compressedSize,
          uncompressedSize: _uncompressedSize,
          compressionMethod: _compressionMethod,
          crc32: _crc32,
          ...meta
        } = entry;
        items.push({ entryName: entry.entryName, tokenBytes, meta });
      }
      reusedTokens += items.length;
      existingTokens.delete(key);
      return items;
    };

    // Cap libvips/sharp native cache so processing 10k+ images stays bounded in RAM
    sharp.cache({ memory: 64, items: 64 });

    const useZipArchive = this.isZipMode();
    const dataDir = this.config.dataDirectory || "./data";
    const stagingZipPath = `${this.config.outputZipPath}.staging`;
    const zipWriter = useZipArchive ? await StreamingZipWriter.create(stagingZipPath) : null;
    const dirManifestRecords: SerializedManifestEntry[] = [];
    let dirTotalBytes = 0;
    let dirWriteNs = 0;
    let imageTokens = 0;
    let documentTokens = 0;

    const persistTokenItem = async (item: ArchiveTokenItem): Promise<void> => {
      if (zipWriter) {
        zipWriter.appendToken(item.entryName, item.tokenBytes, item.meta);
        await zipWriter.flushIfNeeded();
        return;
      }

      const tWrite = Bun.nanoseconds();
      await Bun.write(`${dataDir}/${item.entryName}`, item.tokenBytes);
      dirWriteNs += Bun.nanoseconds() - tWrite;
      dirTotalBytes += item.tokenBytes.length;

      dirManifestRecords.push({
        id: item.meta.id,
        entryName: item.entryName,
        filename: item.meta.filename,
        sourcePath: item.meta.sourcePath,
        mimeType: item.meta.mimeType,
        page: item.meta.page,
        totalPages: item.meta.totalPages,
        width: item.meta.width,
        height: item.meta.height,
        originalFileSize: item.meta.originalFileSize,
        ...(item.meta.sourceHash ? { sourceHash: item.meta.sourceHash } : {}),
        previewFormat: item.meta.previewFormat,
        flags: item.meta.flags,
        ocrText: item.meta.ocrText,
        createdAt: item.meta.createdAt,
        localHeaderOffset: 0,
        dataOffset: 0,
        compressedSize: item.tokenBytes.length,
        uncompressedSize: item.tokenBytes.length,
        compressionMethod: 0,
        crc32: 0,
        merkleRootHex: item.meta.merkleRootHex,
        snarkVerified: item.meta.snarkVerified,
        vqHex: vqGridToHex(item.meta.vqIndices),
        ...(item.meta.dinoEmbedding
          ? { dinoHex: dinoEmbeddingToHex(item.meta.dinoEmbedding) }
          : {}),
        ...(item.meta.embeddingModelId !== undefined
          ? { embeddingModelId: item.meta.embeddingModelId }
          : {}),
        ...(item.meta.bgeEmbedding
          ? { bgeHex: bgeEmbeddingToHex(item.meta.bgeEmbedding) }
          : {}),
        ...(item.meta.bgeModelId !== undefined
          ? { bgeModelId: item.meta.bgeModelId }
          : {}),
      });
    };

    try {
      // Concurrent worker pool (C = APP_WORKER_COUNT) streaming each encoded token straight to disk
      const imageConcurrency = Math.min(getWorkerCount(), imagePaths.length || 1);
      let pathIndex = 0;

      const workers = Array.from({ length: imageConcurrency }, async () => {
        while (pathIndex < imagePaths.length) {
          const idx = pathIndex++;
          const fullPath = imagePaths[idx]!;
          try {
            const { sourceHash, rawBytes } = await this.readAndHashSourceFile(fullPath, benchmark);
            const cachedItems = await tryReuse(fullPath, false, sourceHash);
            let item: ArchiveTokenItem | null;
            if (cachedItems) {
              item = cachedItems[0] ?? null;
            } else {
              // generate token - image (reuses single-read buffer, zero second disk read)
              item = await this.tokenizeImageFile(
                fullPath,
                nextTokenCounter++,
                benchmark,
                rawBytes,
              );
              if (item) item.meta.sourceHash = sourceHash;
            }
            if (item) {
              await persistTokenItem(item);
              imageTokens++;
            }
          } catch (err) {
            console.error(`Skipping image file "${fullPath}" due to processing error:`, err);
          }
        }
      });
      await Promise.all(workers);

      for (const fullPath of documentPaths) {
        try {
          const { sourceHash, rawBytes } = await this.readAndHashSourceFile(fullPath, benchmark);
          const cachedItems = await tryReuse(fullPath, true, sourceHash);
          // generate token - document (reuses single-read buffer, zero second disk read)
          const items =
            cachedItems ?? (await this.tokenizeDocumentFile(fullPath, nextTokenCounter, benchmark, rawBytes));
          for (const item of items) {
            if (!cachedItems) item.meta.sourceHash = sourceHash;
            await persistTokenItem(item);
            documentTokens++;
          }
          if (!cachedItems) nextTokenCounter += items.length;
        } catch (err) {
          console.error(`Skipping document file "${fullPath}" due to processing error:`, err);
        }
      }

      // Release reuse cache before finalizing archive
      existingTokens.clear();
      existingEngine = null;

      if (!zipWriter) {
        const tManifest = Bun.nanoseconds();
        await Bun.write(`${dataDir}/_index.json`, JSON.stringify(dirManifestRecords, null, 2));
        dirWriteNs += Bun.nanoseconds() - tManifest;
        benchmark.recordArchiveWrite(dirTotalBytes, dirWriteNs);

        benchmark.printMetrics();

        return {
          totalTokens: dirManifestRecords.length,
          imageTokens,
          documentTokens,
          reusedTokens,
          archiveBytes: dirTotalBytes,
          elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
          benchmarkReport: benchmark.getReport(),
        };
      }

      const { totalBytes, tokenCount, writeElapsedNs } = await zipWriter.finalize();
      const tCommit = Bun.nanoseconds();
      // Zero-copy OS file commit from staging ZIP -> final archive path
      await Bun.write(this.config.outputZipPath, Bun.file(stagingZipPath));
      try {
        await Bun.file(stagingZipPath).delete();
      } catch { }
      const totalWriteNs = writeElapsedNs + (Bun.nanoseconds() - tCommit);
      benchmark.recordArchiveWrite(totalBytes, totalWriteNs);

      benchmark.printMetrics();

      return {
        totalTokens: tokenCount,
        imageTokens,
        documentTokens,
        reusedTokens,
        archiveBytes: totalBytes,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
        benchmarkReport: benchmark.getReport(),
      };
    } catch (err) {
      if (zipWriter) {
        await zipWriter.abort();
      }
      throw err;
    }
  }






  /**
   * Runs an isolated benchmark pass over source and document directories and returns the detailed report.
   */
  public async benchmark(overrideSourceDir?: string): Promise<PipelineBenchmarkReport> {
    const res = await this.buildTokenArchive(overrideSourceDir);
    return res.benchmarkReport!;
  }
}
