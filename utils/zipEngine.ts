/**
 * 100% Native Bun ZIP Container Writer & Sub-Millisecond In-Memory Search Engine (utils/zipEngine.ts)
 *
 * Strictly uses Bun native I/O (Bun.file, Bun.write, DataView, Bun.deflateSync, Bun.inflateSync)
 * with ZERO Node.js fs/stream/yauzl dependencies.
 *
 * Features:
 * - Writes standard PKZIP archives containing 25 KB .token files + a trailing `_index.json` fast manifest
 *   so startup loads all 21,000 token metadata records, OCR layers, and 256B VQ grids in < 50 ms.
 * - On-demand single-token extraction via `Bun.file(zipPath).slice(dataOffset, dataOffset + compressedSize)`
 *   in 0.2 - 2.0 ms without unpacking the rest of the archive.
 * - Supports both OCR/filename substring filtering and Asymmetric Distance Computation (ADC) VQ similarity search.
 */

import {
  type ContentId,
  EmbeddingModelId,
  getHybridSimilarityAlpha,
  PreviewFormat,
  type SearchHitDTO,
  TokenFlags,
  type ZipTokenIndexEntry,
} from "../models/token";
import {
  bgeEmbeddingToHex,
  computeBgeCosineSimilarity,
  computeBgeSimilarityPct,
  hexToBgeEmbedding,
} from "./bgeEmbedding";
import {
  buildAbqIndex,
  loadCoarseIndex,
  scanCoarseCandidates,
  toUnitFloat32,
  type CoarseIndex,
  type CoarseIndexMode,
} from "./coarseIndex";
import { dinoEmbeddingToHex, hexToDinoEmbedding } from "./dinoEmbedding";
import { crc32 } from "./galois";
import { previewFormatToLabel } from "./imagePreview";
import { decodeBinaryToken } from "./tokenCodec";
import {
  adcDistanceToSimilarityPct,
  computeHybridVisualSimilarity,
  computeVqAdcDistance,
  hexToVqGrid,
  vqGridToHex,
} from "./vqCodebook";

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const FAST_MANIFEST_ENTRY_NAME = "_index.json";

export interface RawZipEntryInput {
  entryName: string;
  data: Uint8Array;
  compress?: boolean; // false = STORE (0), true = DEFLATE (8)
}

export interface SerializedManifestEntry {
  id: string;
  entryName: string;
  filename: string;
  sourcePath: string;
  mimeType: string;
  page: number;
  totalPages: number;
  width: number;
  height: number;
  originalFileSize: number;
  sourceHash?: string;
  previewFormat: PreviewFormat;
  flags: number;
  ocrText: string;
  createdAt: string;
  localHeaderOffset: number;
  dataOffset: number;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  crc32: number;
  merkleRootHex: string;
  contentId?: string;
  snarkVerified: boolean;
  vqHex: string;
  dinoHex?: string;
  embeddingModelId?: EmbeddingModelId;
  bgeHex?: string;
  bgeModelId?: EmbeddingModelId;
}

type TokenZipMetaInput = Omit<
  ZipTokenIndexEntry,
  | "localHeaderOffset"
  | "dataOffset"
  | "compressedSize"
  | "uncompressedSize"
  | "compressionMethod"
  | "crc32"
>;

export interface TokenZipEntryInput {
  entryName: string;
  tokenBytes: Uint8Array;
  meta: TokenZipMetaInput;
}

interface ZipEntryOffsets {
  localHeaderOffset: number;
  dataOffset: number;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  crc32: number;
}

const zipTextEncoder = new TextEncoder();

function buildZipEntryHeaders(
  nameBytes: Uint8Array,
  compressionMethod: number,
  entryCrc: number,
  compressedSize: number,
  uncompressedSize: number,
  localHeaderOffset: number,
): { localHeader: Uint8Array; centralHeader: Uint8Array } {
  const localHeader = new Uint8Array(30 + nameBytes.length);
  const lView = new DataView(localHeader.buffer);
  lView.setUint32(0, ZIP_LOCAL_FILE_HEADER_SIG, true);
  lView.setUint16(4, 20, true);
  lView.setUint16(6, 0, true);
  lView.setUint16(8, compressionMethod, true);
  lView.setUint16(10, 0, true);
  lView.setUint16(12, 0, true);
  lView.setUint32(14, entryCrc, true);
  lView.setUint32(18, compressedSize, true);
  lView.setUint32(22, uncompressedSize, true);
  lView.setUint16(26, nameBytes.length, true);
  lView.setUint16(28, 0, true);
  localHeader.set(nameBytes, 30);

  const centralHeader = new Uint8Array(46 + nameBytes.length);
  const cView = new DataView(centralHeader.buffer);
  cView.setUint32(0, ZIP_CENTRAL_DIR_HEADER_SIG, true);
  cView.setUint16(4, 20, true);
  cView.setUint16(6, 20, true);
  cView.setUint16(8, 0, true);
  cView.setUint16(10, compressionMethod, true);
  cView.setUint16(12, 0, true);
  cView.setUint16(14, 0, true);
  cView.setUint32(16, entryCrc, true);
  cView.setUint32(20, compressedSize, true);
  cView.setUint32(24, uncompressedSize, true);
  cView.setUint16(28, nameBytes.length, true);
  cView.setUint16(30, 0, true);
  cView.setUint16(32, 0, true);
  cView.setUint16(34, 0, true);
  cView.setUint16(36, 0, true);
  cView.setUint32(38, 0, true);
  cView.setUint32(42, localHeaderOffset, true);
  centralHeader.set(nameBytes, 46);

  return { localHeader, centralHeader };
}

function buildZipEocd(totalEntriesCount: number, centralDirSize: number, centralDirOffset: number): Uint8Array {
  const eocd = new Uint8Array(22);
  const eView = new DataView(eocd.buffer);
  eView.setUint32(0, ZIP_EOCD_SIG, true);
  eView.setUint16(4, 0, true);
  eView.setUint16(6, 0, true);
  eView.setUint16(8, totalEntriesCount > 65535 ? 65535 : totalEntriesCount, true);
  eView.setUint16(10, totalEntriesCount > 65535 ? 65535 : totalEntriesCount, true);
  eView.setUint32(12, centralDirSize, true);
  eView.setUint32(16, centralDirOffset, true);
  eView.setUint16(20, 0, true);
  return eocd;
}

function toSerializedManifestEntry(
  entryName: string,
  meta: TokenZipMetaInput,
  offsets: ZipEntryOffsets,
): SerializedManifestEntry {
  return {
    id: meta.id,
    entryName,
    filename: meta.filename,
    sourcePath: meta.sourcePath,
    mimeType: meta.mimeType,
    page: meta.page,
    totalPages: meta.totalPages,
    width: meta.width,
    height: meta.height,
    originalFileSize: meta.originalFileSize,
    ...(meta.sourceHash ? { sourceHash: meta.sourceHash } : {}),
    previewFormat: meta.previewFormat,
    flags: meta.flags,
    ocrText: meta.ocrText,
    createdAt: meta.createdAt,
    localHeaderOffset: offsets.localHeaderOffset,
    dataOffset: offsets.dataOffset,
    compressedSize: offsets.compressedSize,
    uncompressedSize: offsets.uncompressedSize,
    compressionMethod: offsets.compressionMethod,
    crc32: offsets.crc32,
    merkleRootHex: meta.merkleRootHex,
    contentId: meta.contentId ?? meta.merkleRootHex,
    snarkVerified: meta.snarkVerified,
    vqHex: vqGridToHex(meta.vqIndices),
    ...(meta.dinoEmbedding ? { dinoHex: dinoEmbeddingToHex(meta.dinoEmbedding) } : {}),
    ...(meta.embeddingModelId !== undefined ? { embeddingModelId: meta.embeddingModelId } : {}),
    ...(meta.bgeEmbedding ? { bgeHex: bgeEmbeddingToHex(meta.bgeEmbedding) } : {}),
    ...(meta.bgeModelId !== undefined ? { bgeModelId: meta.bgeModelId } : {}),
  };
}

/**
 * Streaming PKZIP Writer backed by Bun's native `Bun.file(path).writer()` (FileSink).
 * Writes each 25 KB `.token` directly to disk as it is encoded, keeping memory O(workers).
 */
export class StreamingZipWriter {
  private readonly zipFilePath: string;
  private readonly sink: ReturnType<ReturnType<typeof Bun.file>["writer"]>;
  private readonly centralChunks: Uint8Array[] = [];
  private readonly manifestRecords: SerializedManifestEntry[] = [];
  private currentOffset = 0;
  private bufferedBytes = 0;
  private writeNsTotal = 0;
  private closed = false;

  private static readonly FLUSH_THRESHOLD_BYTES = 4 * 1024 * 1024; // 4 MB

  private constructor(zipFilePath: string, highWaterMark: number) {
    this.zipFilePath = zipFilePath;
    this.sink = Bun.file(zipFilePath).writer({ highWaterMark });
  }

  public static async create(
    zipFilePath: string,
    highWaterMark = 1024 * 1024,
  ): Promise<StreamingZipWriter> {
    await Bun.write(zipFilePath, new Uint8Array(0));
    return new StreamingZipWriter(zipFilePath, highWaterMark);
  }

  public get tokenCount(): number {
    return this.manifestRecords.length;
  }

  public appendRaw(name: string, rawPayload: Uint8Array, useDeflate = false): ZipEntryOffsets {
    if (this.closed) {
      throw new Error(`StreamingZipWriter already finalized or aborted (${this.zipFilePath})`);
    }
    const t0 = Bun.nanoseconds();
    const nameBytes = zipTextEncoder.encode(name);
    const uncompressedSize = rawPayload.length;
    const entryCrc = crc32(rawPayload);

    let payloadToWrite: Uint8Array = rawPayload;
    let compressionMethod = 0; // 0 = STORE
    if (useDeflate && rawPayload.length > 128) {
      const deflated = Bun.deflateSync(new Uint8Array(rawPayload));
      if (deflated.length < rawPayload.length) {
        payloadToWrite = deflated;
        compressionMethod = 8; // 8 = DEFLATE
      }
    }
    const compressedSize = payloadToWrite.length;
    const localHeaderOffset = this.currentOffset;
    const dataOffset = localHeaderOffset + 30 + nameBytes.length;

    const { localHeader, centralHeader } = buildZipEntryHeaders(
      nameBytes,
      compressionMethod,
      entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    );

    this.sink.write(localHeader);
    this.sink.write(payloadToWrite);
    const written = localHeader.length + compressedSize;
    this.currentOffset += written;
    this.bufferedBytes += written;
    this.centralChunks.push(centralHeader);
    this.writeNsTotal += Bun.nanoseconds() - t0;

    return {
      localHeaderOffset,
      dataOffset,
      compressedSize,
      uncompressedSize,
      compressionMethod,
      crc32: entryCrc,
    };
  }

  public appendToken(entryName: string, tokenBytes: Uint8Array, meta: TokenZipMetaInput): void {
    const offsets = this.appendRaw(entryName, tokenBytes, false);
    this.manifestRecords.push(toSerializedManifestEntry(entryName, meta, offsets));
  }

  public async flushIfNeeded(): Promise<void> {
    if (this.closed || this.bufferedBytes < StreamingZipWriter.FLUSH_THRESHOLD_BYTES) return;
    const t0 = Bun.nanoseconds();
    await this.sink.flush();
    this.bufferedBytes = 0;
    this.writeNsTotal += Bun.nanoseconds() - t0;
  }

  public async finalize(): Promise<{ totalBytes: number; tokenCount: number; writeElapsedNs: number }> {
    if (this.closed) {
      throw new Error(`StreamingZipWriter already finalized or aborted (${this.zipFilePath})`);
    }
    const t0 = Bun.nanoseconds();
    const manifestBytes = zipTextEncoder.encode(JSON.stringify(this.manifestRecords));
    this.appendRaw(FAST_MANIFEST_ENTRY_NAME, manifestBytes, true);

    const centralDirOffset = this.currentOffset;
    let centralDirSize = 0;
    for (const chunk of this.centralChunks) {
      this.sink.write(chunk);
      centralDirSize += chunk.length;
    }

    const totalEntriesCount = this.manifestRecords.length + 1;
    const eocd = buildZipEocd(totalEntriesCount, centralDirSize, centralDirOffset);
    this.sink.write(eocd);

    this.closed = true;
    await this.sink.end();
    this.writeNsTotal += Bun.nanoseconds() - t0;

    return {
      totalBytes: centralDirOffset + centralDirSize + 22,
      tokenCount: this.manifestRecords.length,
      writeElapsedNs: this.writeNsTotal,
    };
  }

  public async abort(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      try {
        await this.sink.end();
      } catch { }
    }
    try {
      await Bun.file(this.zipFilePath).delete();
    } catch { }
  }
}

/**
 * Builds a standard random-access ZIP archive buffer in memory containing 25 KB .token entries
 * and a trailing `_index.json` fast manifest.
 */
export function buildNativeTokenZipBuffer(tokenEntries: TokenZipEntryInput[]): Uint8Array {
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  const manifestRecords: SerializedManifestEntry[] = [];

  let currentOffset = 0;

  const appendEntry = (name: string, rawPayload: Uint8Array, useDeflate: boolean): ZipEntryOffsets => {
    const nameBytes = zipTextEncoder.encode(name);
    const uncompressedSize = rawPayload.length;
    const entryCrc = crc32(rawPayload);

    let payloadToWrite: Uint8Array = rawPayload;
    let compressionMethod = 0;
    if (useDeflate && rawPayload.length > 128) {
      const deflated = Bun.deflateSync(new Uint8Array(rawPayload));
      if (deflated.length < rawPayload.length) {
        payloadToWrite = deflated;
        compressionMethod = 8;
      }
    }
    const compressedSize = payloadToWrite.length;
    const localHeaderOffset = currentOffset;
    const dataOffset = localHeaderOffset + 30 + nameBytes.length;

    const { localHeader, centralHeader } = buildZipEntryHeaders(
      nameBytes,
      compressionMethod,
      entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    );

    localChunks.push(localHeader, payloadToWrite);
    currentOffset += localHeader.length + compressedSize;
    centralChunks.push(centralHeader);

    return {
      localHeaderOffset,
      dataOffset,
      compressedSize,
      uncompressedSize,
      compressionMethod,
      crc32: entryCrc,
    };
  };

  for (const item of tokenEntries) {
    const offsets = appendEntry(item.entryName, item.tokenBytes, false);
    manifestRecords.push(toSerializedManifestEntry(item.entryName, item.meta, offsets));
  }

  const manifestBytes = zipTextEncoder.encode(JSON.stringify(manifestRecords));
  appendEntry(FAST_MANIFEST_ENTRY_NAME, manifestBytes, true);

  const centralDirOffset = currentOffset;
  let centralDirSize = 0;
  for (const c of centralChunks) {
    centralDirSize += c.length;
  }

  const eocd = buildZipEocd(tokenEntries.length + 1, centralDirSize, centralDirOffset);

  const totalSize = centralDirOffset + centralDirSize + 22;
  const finalArchive = new Uint8Array(totalSize);
  let pos = 0;
  for (const chunk of localChunks) {
    finalArchive.set(chunk, pos);
    pos += chunk.length;
  }
  for (const chunk of centralChunks) {
    finalArchive.set(chunk, pos);
    pos += chunk.length;
  }
  finalArchive.set(eocd, pos);
  return finalArchive;
}

/**
 * Streams a standard random-access ZIP archive directly to disk using `StreamingZipWriter`.
 * Computes exact payload `dataOffset` values so each token can be sliced with zero header-parsing overhead.
 */
export async function writeNativeTokenZipArchive(
  zipFilePath: string,
  tokenEntries: TokenZipEntryInput[],
): Promise<{ totalBytes: number; tokenCount: number; writeElapsedNs: number }> {
  const writer = await StreamingZipWriter.create(zipFilePath);
  try {
    for (const item of tokenEntries) {
      writer.appendToken(item.entryName, item.tokenBytes, item.meta);
      await writer.flushIfNeeded();
    }
    return await writer.finalize();
  } catch (err) {
    await writer.abort();
    throw err;
  }
}

export interface SearchEngineOptions {
  useZip?: boolean;
  dataDirPath?: string;
  coarsePruneThreshold?: number;
  coarseIndexMode?: CoarseIndexMode;
  coarseSidecarPath?: string;
}

const DEFAULT_COARSE_PRUNE_THRESHOLD = 1000;

/**
 * In-Memory Compressed Token & VQ Search Engine
 */
export class CompressedTokenSearchEngine {
  private metadataIndex: Map<string, ZipTokenIndexEntry> = new Map();
  private metadataStore: ZipTokenIndexEntry[] = [];
  private dinoCoarseIndex: CoarseIndex | null = null;
  private dinoCoarseSource: "sidecar" | "memory" | "none" = "none";
  private coarseToStoreIdx: Int32Array | null = null;
  private zipFilePath: string;
  private dataDirPath: string;
  private options?: SearchEngineOptions;
  public lastBootIndexMs = 0;
  public archiveSizeBytes = 0;

  constructor(zipFilePath: string, options?: SearchEngineOptions) {
    this.zipFilePath = zipFilePath;
    this.options = options;
    if (options?.dataDirPath) {
      this.dataDirPath = options.dataDirPath;
    } else {
      const lastSlash = Math.max(zipFilePath.lastIndexOf("/"), zipFilePath.lastIndexOf("\\"));
      this.dataDirPath = lastSlash !== -1 ? zipFilePath.slice(0, lastSlash) : "./data";
    }
  }

  public isZipMode(): boolean {
    if (this.options?.useZip !== undefined) {
      return this.options.useZip;
    }
    const normalized = this.zipFilePath.replace(/\\/g, "/");
    const isAppTokensZip = normalized === "tokens.zip" || normalized.endsWith("/tokens.zip");
    if (!isAppTokensZip) {
      return true;
    }
    return Bun.env.APP_ZIP_USE !== "false";
  }

  public getDataDirPath(): string {
    return this.dataDirPath;
  }

  public getZipFilePath(): string {
    return this.isZipMode() ? this.zipFilePath : this.dataDirPath;
  }

  public getCount(): number {
    return this.metadataStore.length;
  }

  public getAllEntries(): ReadonlyArray<ZipTokenIndexEntry> {
    return this.metadataStore;
  }

  public getEntry(idOrEntryName: string): ZipTokenIndexEntry | undefined {
    return this.metadataIndex.get(idOrEntryName);
  }

  private getCoarsePruneThreshold(): number {
    if (this.options?.coarsePruneThreshold !== undefined) {
      return Math.max(1, this.options.coarsePruneThreshold);
    }
    const envVal = Number(Bun.env.APP_COARSE_PRUNE_THRESHOLD);
    return Number.isFinite(envVal) && envVal >= 1 ? envVal : DEFAULT_COARSE_PRUNE_THRESHOLD;
  }

  private getCoarseIndexMode(): "abq32" | "abq16" {
    if (this.options?.coarseIndexMode === "abq16") return "abq16";
    if (this.options?.coarseIndexMode === "abq32") return "abq32";
    return Bun.env.APP_COARSE_INDEX_MODE?.trim().toLowerCase() === "abq16" ? "abq16" : "abq32";
  }

  public getCoarseIndexStats(): {
    active: boolean;
    mode: CoarseIndexMode;
    source: "sidecar" | "memory" | "none";
    indexedCount: number;
    threshold: number;
    bytesInRam: number;
  } {
    const mode: CoarseIndexMode = this.dinoCoarseIndex ? this.dinoCoarseIndex.mode : this.getCoarseIndexMode();
    return {
      active: this.dinoCoarseIndex !== null,
      mode,
      source: this.dinoCoarseSource,
      indexedCount: this.dinoCoarseIndex?.count ?? 0,
      threshold: this.getCoarsePruneThreshold(),
      bytesInRam: this.dinoCoarseIndex?.codes.byteLength ?? 0,
    };
  }

  /**
   * Loads a matching `.rvq2.idx` sidecar if present next to the archive (highest Recall@10 on real insects),
   * or builds an L2-resident ABQ coarse index over eligible DINOv3 ViT-S/16 image entries.
   */
  private async rebuildDinoCoarseIndex(): Promise<void> {
    this.dinoCoarseIndex = null;
    this.dinoCoarseSource = "none";
    this.coarseToStoreIdx = null;

    const threshold = this.getCoarsePruneThreshold();
    const eligibleIndices: number[] = [];
    for (let i = 0; i < this.metadataStore.length; i++) {
      const item = this.metadataStore[i]!;
      if (
        !this.isDocumentEntry(item) &&
        item.embeddingModelId === EmbeddingModelId.DINOV3_VITS16_Q8 &&
        item.dinoEmbedding &&
        item.dinoEmbedding.length === 384
      ) {
        eligibleIndices.push(i);
      }
    }

    if (eligibleIndices.length < threshold) {
      return;
    }

    const count = eligibleIndices.length;
    const mapToStore = new Int32Array(count);
    for (let c = 0; c < count; c++) {
      mapToStore[c] = eligibleIndices[c]!;
    }

    // 1. Prefer pre-trained `.rvq2.idx` sidecar next to the ZIP archive when mode isn't pinned to abq16/abq32
    const pinnedAbq =
      this.options?.coarseIndexMode === "abq16" || this.options?.coarseIndexMode === "abq32";
    const sidecarCandidates: string[] = [];
    if (this.options?.coarseSidecarPath) {
      sidecarCandidates.push(this.options.coarseSidecarPath);
    } else if (!pinnedAbq && this.isZipMode() && this.zipFilePath.toLowerCase().endsWith(".zip")) {
      const base = this.zipFilePath.slice(0, -4);
      sidecarCandidates.push(`${base}.rvq2.idx`, `${base}.idx`);
    }

    for (const candidatePath of sidecarCandidates) {
      try {
        if (await Bun.file(candidatePath).exists()) {
          const loaded = await loadCoarseIndex(candidatePath);
          if (loaded.count === count && loaded.dim === 384) {
            this.dinoCoarseIndex = loaded;
            this.dinoCoarseSource = "sidecar";
            this.coarseToStoreIdx = mapToStore;
            return;
          }
        }
      } catch {
        // Ignore corrupt/mismatched sidecar and fall back cleanly to in-RAM ABQ build
      }
    }

    // 2. Fallback: zero-training in-RAM ABQ-32 / ABQ-16 build
    const unitSlab = new Float32Array(count * 384);
    for (let c = 0; c < count; c++) {
      const dino = this.metadataStore[mapToStore[c]!]!.dinoEmbedding!;
      toUnitFloat32(dino, unitSlab.subarray(c * 384, (c + 1) * 384));
    }

    this.dinoCoarseIndex = buildAbqIndex(unitSlab, count, 384, this.getCoarseIndexMode());
    this.dinoCoarseSource = "memory";
    this.coarseToStoreIdx = mapToStore;
  }

  /**
   * Reads the ZIP Central Directory and `_index.json` manifest into RAM in < 50 ms using Bun.file().slice().
   * If `APP_ZIP_USE=false` (or unzipped directory mode), indexes `*.token` files directly from data directory.
   */
  public async buildIndex(): Promise<void> {
    const startNs = Bun.nanoseconds();
    this.metadataIndex.clear();
    this.metadataStore = [];
    this.dinoCoarseIndex = null;
    this.coarseToStoreIdx = null;

    if (!this.isZipMode()) {
      await this.buildIndexFromDirectory();
      if (this.metadataStore.length > 0 || !(await Bun.file(this.zipFilePath).exists())) {
        await this.rebuildDinoCoarseIndex();
        this.lastBootIndexMs = Math.round(((Bun.nanoseconds() - startNs) / 1e6) * 100) / 100;
        return;
      }
    }

    const file = Bun.file(this.zipFilePath);
    if (!(await file.exists()) || file.size < 22) {
      if (this.metadataStore.length === 0) {
        await this.buildIndexFromDirectory();
      }
      await this.rebuildDinoCoarseIndex();
      this.lastBootIndexMs = Math.round(((Bun.nanoseconds() - startNs) / 1e6) * 100) / 100;
      return;
    }

    this.archiveSizeBytes = file.size;

    // 1. Slice the last 64 KB of the ZIP to find the End of Central Directory (EOCD) record
    const tailLen = Math.min(this.archiveSizeBytes, 65557);
    const tailOffset = this.archiveSizeBytes - tailLen;
    const tailBuf = new Uint8Array(await file.slice(tailOffset, this.archiveSizeBytes).arrayBuffer());
    const tailView = new DataView(tailBuf.buffer, tailBuf.byteOffset, tailBuf.byteLength);

    let eocdPos = -1;
    for (let i = tailBuf.length - 22; i >= 0; i--) {
      if (tailView.getUint32(i, true) === ZIP_EOCD_SIG) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) {
      throw new Error("Invalid ZIP container: End of Central Directory signature not found.");
    }

    const centralDirSize = tailView.getUint32(eocdPos + 12, true);
    const centralDirOffset = tailView.getUint32(eocdPos + 16, true);

    // 2. Slice the Central Directory to locate `_index.json` (or individual `.token` entries)
    const cdBuf = new Uint8Array(
      await file.slice(centralDirOffset, centralDirOffset + centralDirSize).arrayBuffer(),
    );
    const cdView = new DataView(cdBuf.buffer, cdBuf.byteOffset, cdBuf.byteLength);

    let ptr = 0;
    let manifestLocalOffset = -1;
    let manifestCompressedSize = 0;
    let manifestMethod = 0;

    const fallbackEntries: Array<{
      entryName: string;
      localHeaderOffset: number;
      compressedSize: number;
      uncompressedSize: number;
      compressionMethod: number;
      crc32: number;
    }> = [];

    while (ptr + 46 <= cdBuf.length) {
      const sig = cdView.getUint32(ptr, true);
      if (sig !== ZIP_CENTRAL_DIR_HEADER_SIG) break;

      const compressionMethod = cdView.getUint16(ptr + 10, true);
      const entryCrc = cdView.getUint32(ptr + 16, true);
      const compressedSize = cdView.getUint32(ptr + 20, true);
      const uncompressedSize = cdView.getUint32(ptr + 24, true);
      const nameLen = cdView.getUint16(ptr + 28, true);
      const extraLen = cdView.getUint16(ptr + 30, true);
      const commentLen = cdView.getUint16(ptr + 32, true);
      const localHeaderOffset = cdView.getUint32(ptr + 42, true);

      const entryName = new TextDecoder().decode(cdBuf.subarray(ptr + 46, ptr + 46 + nameLen));
      if (entryName === FAST_MANIFEST_ENTRY_NAME) {
        manifestLocalOffset = localHeaderOffset;
        manifestCompressedSize = compressedSize;
        manifestMethod = compressionMethod;
      } else if (entryName.endsWith(".token")) {
        fallbackEntries.push({
          entryName,
          localHeaderOffset,
          compressedSize,
          uncompressedSize,
          compressionMethod,
          crc32: entryCrc,
        });
      }

      ptr += 46 + nameLen + extraLen + commentLen;
    }

    // 3. Fast Path: Load `_index.json` manifest in a single slice
    if (manifestLocalOffset >= 0) {
      const dataStart = manifestLocalOffset + 30 + FAST_MANIFEST_ENTRY_NAME.length;
      const rawManifestSlice = new Uint8Array(
        await file.slice(dataStart, dataStart + manifestCompressedSize).arrayBuffer(),
      );
      const jsonBytes =
        manifestMethod === 8 ? Bun.inflateSync(rawManifestSlice) : rawManifestSlice;
      const parsed = JSON.parse(new TextDecoder().decode(jsonBytes)) as SerializedManifestEntry[];

      for (const item of parsed) {
        const entry: ZipTokenIndexEntry = {
          id: item.id,
          entryName: item.entryName,
          filename: item.filename,
          sourcePath: item.sourcePath,
          mimeType: item.mimeType,
          page: item.page,
          totalPages: item.totalPages,
          width: item.width,
          height: item.height,
          originalFileSize: item.originalFileSize,
          ...(item.sourceHash ? { sourceHash: item.sourceHash } : {}),
          previewFormat: item.previewFormat,
          flags: item.flags,
          ocrText: item.ocrText,
          createdAt: item.createdAt,
          localHeaderOffset: item.localHeaderOffset,
          dataOffset: item.dataOffset,
          compressedSize: item.compressedSize,
          uncompressedSize: item.uncompressedSize,
          compressionMethod: item.compressionMethod,
          crc32: item.crc32,
          merkleRootHex: item.merkleRootHex,
          contentId: item.contentId ?? item.merkleRootHex,
          snarkVerified: item.snarkVerified,
          vqIndices: hexToVqGrid(item.vqHex),
          ...(item.dinoHex ? { dinoEmbedding: hexToDinoEmbedding(item.dinoHex) } : {}),
          ...(item.embeddingModelId !== undefined
            ? { embeddingModelId: item.embeddingModelId }
            : {}),
          ...(item.bgeHex ? { bgeEmbedding: hexToBgeEmbedding(item.bgeHex) } : {}),
          ...(item.bgeModelId !== undefined ? { bgeModelId: item.bgeModelId } : {}),
        };
        this.metadataIndex.set(entry.id, entry);
        this.metadataIndex.set(entry.entryName, entry);
        this.metadataIndex.set(entry.merkleRootHex.toLowerCase(), entry);
        this.metadataStore.push(entry);
      }
    } else {
      // Fallback: Read each .token header from the ZIP
      for (const fb of fallbackEntries) {
        const nameLen = new TextEncoder().encode(fb.entryName).length;
        const dataOffset = fb.localHeaderOffset + 30 + nameLen;
        const rawSlice = new Uint8Array(
          await file.slice(dataOffset, dataOffset + fb.compressedSize).arrayBuffer(),
        );
        const tokenBytes = fb.compressionMethod === 8 ? Bun.inflateSync(rawSlice) : rawSlice;
        const decoded = await decodeBinaryToken(tokenBytes);
        const entry: ZipTokenIndexEntry = {
          id: decoded.id,
          entryName: fb.entryName,
          filename: decoded.metadata.filename,
          sourcePath: decoded.metadata.sourcePath,
          mimeType: decoded.metadata.mimeType,
          page: decoded.page,
          totalPages: decoded.metadata.totalPages,
          width: decoded.width,
          height: decoded.height,
          originalFileSize: decoded.originalFileSize,
          previewFormat: decoded.previewFormat,
          flags: decoded.flags,
          ocrText: decoded.metadata.ocrText,
          createdAt: decoded.metadata.createdAt,
          localHeaderOffset: fb.localHeaderOffset,
          dataOffset,
          compressedSize: fb.compressedSize,
          uncompressedSize: fb.uncompressedSize,
          compressionMethod: fb.compressionMethod,
          crc32: fb.crc32,
          merkleRootHex: decoded.merkleRootHex,
          contentId: decoded.contentId ?? decoded.merkleRootHex,
          snarkVerified: decoded.snarkAttestation.valid,
          vqIndices: decoded.vqIndices,
          ...(decoded.metadata.dinoEmbeddingHex
            ? { dinoEmbedding: hexToDinoEmbedding(decoded.metadata.dinoEmbeddingHex) }
            : {}),
          embeddingModelId: decoded.embeddingModelId,
          ...(decoded.metadata.bgeEmbeddingHex
            ? { bgeEmbedding: hexToBgeEmbedding(decoded.metadata.bgeEmbeddingHex) }
            : {}),
          ...(decoded.metadata.bgeModelId !== undefined
            ? { bgeModelId: decoded.metadata.bgeModelId }
            : {}),
        };
        this.metadataIndex.set(entry.id, entry);
        this.metadataIndex.set(entry.entryName, entry);
        this.metadataIndex.set(entry.merkleRootHex.toLowerCase(), entry);
        this.metadataStore.push(entry);
      }
    }

    await this.rebuildDinoCoarseIndex();
    this.lastBootIndexMs = Math.round(((Bun.nanoseconds() - startNs) / 1e6) * 100) / 100;
  }

  /**
   * Fast directory indexing of *.token files in dataDirPath when APP_ZIP_USE=false.
   */
  private async buildIndexFromDirectory(): Promise<void> {
    const dataDir = this.dataDirPath;
    let totalBytes = 0;

    // 1. Fast Path: Read _index.json manifest if present
    const manifestFile = Bun.file(`${dataDir}/_index.json`);
    if (await manifestFile.exists()) {
      try {
        const parsed = (await manifestFile.json()) as SerializedManifestEntry[];
        for (const item of parsed) {
          const tokenFile = Bun.file(`${dataDir}/${item.entryName}`);
          if (!(await tokenFile.exists())) continue;

          const size = tokenFile.size || item.uncompressedSize || 25600;
          totalBytes += size;
          const entry: ZipTokenIndexEntry = {
            id: item.id,
            entryName: item.entryName,
            filename: item.filename,
            sourcePath: item.sourcePath,
            mimeType: item.mimeType,
            page: item.page,
            totalPages: item.totalPages,
            width: item.width,
            height: item.height,
            originalFileSize: item.originalFileSize,
            ...(item.sourceHash ? { sourceHash: item.sourceHash } : {}),
            previewFormat: item.previewFormat,
            flags: item.flags,
            ocrText: item.ocrText,
            createdAt: item.createdAt,
            localHeaderOffset: 0,
            dataOffset: 0,
            compressedSize: size,
            uncompressedSize: size,
            compressionMethod: 0,
            crc32: item.crc32 || 0,
            merkleRootHex: item.merkleRootHex,
            contentId: item.contentId ?? item.merkleRootHex,
            snarkVerified: item.snarkVerified,
            vqIndices: hexToVqGrid(item.vqHex),
            ...(item.dinoHex ? { dinoEmbedding: hexToDinoEmbedding(item.dinoHex) } : {}),
            ...(item.embeddingModelId !== undefined
              ? { embeddingModelId: item.embeddingModelId }
              : {}),
            ...(item.bgeHex ? { bgeEmbedding: hexToBgeEmbedding(item.bgeHex) } : {}),
            ...(item.bgeModelId !== undefined ? { bgeModelId: item.bgeModelId } : {}),
          };
          this.metadataIndex.set(entry.id, entry);
          this.metadataIndex.set(entry.entryName, entry);
          this.metadataIndex.set(entry.merkleRootHex.toLowerCase(), entry);
          this.metadataStore.push(entry);
        }
        this.archiveSizeBytes = totalBytes;
        return;
      } catch (e) {
        console.warn("Failed to load _index.json from data dir, scanning *.token files:", e);
      }
    }

    // 2. Scan all *.token files in dataDir
    try {
      const glob = new Bun.Glob("*.token");
      const manifestRecords: SerializedManifestEntry[] = [];

      for await (const name of glob.scan({ cwd: dataDir })) {
        const file = Bun.file(`${dataDir}/${name}`);
        const tokenBytes = new Uint8Array(await file.arrayBuffer());
        totalBytes += tokenBytes.length;
        try {
          const decoded = await decodeBinaryToken(tokenBytes);
          const entry: ZipTokenIndexEntry = {
            id: decoded.id,
            entryName: name,
            filename: decoded.metadata.filename,
            sourcePath: decoded.metadata.sourcePath,
            mimeType: decoded.metadata.mimeType,
            page: decoded.page,
            totalPages: decoded.metadata.totalPages,
            width: decoded.width,
            height: decoded.height,
            originalFileSize: decoded.originalFileSize,
            previewFormat: decoded.previewFormat,
            flags: decoded.flags,
            ocrText: decoded.metadata.ocrText,
            createdAt: decoded.metadata.createdAt,
            localHeaderOffset: 0,
            dataOffset: 0,
            compressedSize: tokenBytes.length,
            uncompressedSize: tokenBytes.length,
            compressionMethod: 0,
            crc32: 0,
            merkleRootHex: decoded.merkleRootHex,
            contentId: decoded.contentId ?? decoded.merkleRootHex,
            snarkVerified: decoded.snarkAttestation.valid,
            vqIndices: decoded.vqIndices,
            ...(decoded.metadata.dinoEmbeddingHex
              ? { dinoEmbedding: hexToDinoEmbedding(decoded.metadata.dinoEmbeddingHex) }
              : {}),
            embeddingModelId: decoded.embeddingModelId,
            ...(decoded.metadata.bgeEmbeddingHex
              ? { bgeEmbedding: hexToBgeEmbedding(decoded.metadata.bgeEmbeddingHex) }
              : {}),
            ...(decoded.metadata.bgeModelId !== undefined
              ? { bgeModelId: decoded.metadata.bgeModelId }
              : {}),
          };
          this.metadataIndex.set(entry.id, entry);
          this.metadataIndex.set(entry.entryName, entry);
          this.metadataIndex.set(entry.merkleRootHex.toLowerCase(), entry);
          this.metadataStore.push(entry);

          manifestRecords.push({
            id: decoded.id,
            entryName: name,
            filename: decoded.metadata.filename,
            sourcePath: decoded.metadata.sourcePath,
            mimeType: decoded.metadata.mimeType,
            page: decoded.page,
            totalPages: decoded.metadata.totalPages,
            width: decoded.width,
            height: decoded.height,
            originalFileSize: decoded.originalFileSize,
            previewFormat: decoded.previewFormat,
            flags: decoded.flags,
            ocrText: decoded.metadata.ocrText,
            createdAt: decoded.metadata.createdAt,
            localHeaderOffset: 0,
            dataOffset: 0,
            compressedSize: tokenBytes.length,
            uncompressedSize: tokenBytes.length,
            compressionMethod: 0,
            crc32: 0,
            merkleRootHex: decoded.merkleRootHex,
            contentId: decoded.contentId ?? decoded.merkleRootHex,
            snarkVerified: decoded.snarkAttestation.valid,
            vqHex: vqGridToHex(decoded.vqIndices),
            ...(decoded.metadata.dinoEmbeddingHex
              ? { dinoHex: decoded.metadata.dinoEmbeddingHex }
              : {}),
            ...(decoded.embeddingModelId !== undefined
              ? { embeddingModelId: decoded.embeddingModelId }
              : {}),
            ...(decoded.metadata.bgeEmbeddingHex
              ? { bgeHex: decoded.metadata.bgeEmbeddingHex }
              : {}),
            ...(decoded.metadata.bgeModelId !== undefined
              ? { bgeModelId: decoded.metadata.bgeModelId }
              : {}),
          });
        } catch (err) {
          console.warn(`Failed to decode token ${name}:`, err);
        }
      }

      this.archiveSizeBytes = totalBytes;
      if (manifestRecords.length > 0) {
        try {
          await Bun.write(`${dataDir}/_index.json`, JSON.stringify(manifestRecords, null, 2));
        } catch { }
      }
    } catch {
      // data directory not accessible or empty
    }
  }

  /**
   * Sub-millisecond in-memory OCR & filename search.
   */
  public searchOCR(query: string, limit = 50): SearchHitDTO[] {
    const lowerQuery = query.trim().toLowerCase();
    const results: SearchHitDTO[] = [];

    for (const item of this.metadataStore) {
      if (
        !lowerQuery ||
        item.filename.toLowerCase().includes(lowerQuery) ||
        item.ocrText.toLowerCase().includes(lowerQuery) ||
        item.id.toLowerCase().includes(lowerQuery)
      ) {
        results.push(this.toSearchHitDTO(item));
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  /**
   * O(1)-per-ID DTO hydration preserving input order (used by SQLite FTS5 search without truncating large archives).
   */
  public getHitsByIds(ids: ReadonlyArray<string>): SearchHitDTO[] {
    const results: SearchHitDTO[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const entry = this.metadataIndex.get(id);
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      results.push(this.toSearchHitDTO(entry));
    }
    return results;
  }

  private isDocumentEntry(entry: ZipTokenIndexEntry): boolean {
    return (
      entry.sourcePath.startsWith("/api/document/") ||
      (entry.flags & TokenFlags.MULTI_PAGE_DOC) !== 0 ||
      (entry.flags & TokenFlags.HAS_BGE_EMBEDDING) !== 0 ||
      Boolean(entry.bgeEmbedding && entry.bgeEmbedding.length > 0)
    );
  }

  /**
   * Sub-millisecond Hybrid DINOv3 (384B ViT-S/16 Int8) + VQ (256B 16x16 ADC) visual similarity search.
   * Enforces strict modality separation (images match images; documents match documents with BGE+VQ fusion).
   */
  public searchSimilarVQ(
    targetIdOrVqGrid: string | Uint8Array,
    textFilter = "",
    limit = 100,
  ): SearchHitDTO[] {
    let queryGrid: Uint8Array;
    let queryDino: Int8Array | undefined;
    let queryBge: Int8Array | undefined;
    let queryModelId: EmbeddingModelId | undefined;
    let queryIsDocument: boolean | undefined;
    let targetId = "";

    if (typeof targetIdOrVqGrid === "string") {
      const targetEntry = this.metadataIndex.get(targetIdOrVqGrid);
      if (!targetEntry) return [];
      targetId = targetEntry.id;
      queryGrid = targetEntry.vqIndices;
      queryDino = targetEntry.dinoEmbedding;
      queryBge = targetEntry.bgeEmbedding;
      queryModelId = targetEntry.embeddingModelId;
      queryIsDocument = this.isDocumentEntry(targetEntry);
    } else {
      queryGrid = targetIdOrVqGrid;
    }

    if (!queryGrid || queryGrid.length !== 256) {
      return [];
    }

    const lowerFilter = textFilter.trim().toLowerCase();
    const alpha = getHybridSimilarityAlpha();
    const scored: Array<{
      entry: ZipTokenIndexEntry;
      sameModality: boolean;
      similarityScore: number;
      adcDistance: number;
      dinoSimilarity: number | null;
      bgeSimilarity: number | null;
    }> = [];

    // Coarse ABQ pruning when archive exceeds threshold on unfiltered DINOv3 image queries
    let itemsToScore: ReadonlyArray<ZipTokenIndexEntry> = this.metadataStore;
    if (
      this.dinoCoarseIndex &&
      this.coarseToStoreIdx &&
      !queryIsDocument &&
      lowerFilter === "" &&
      queryDino &&
      queryDino.length === 384 &&
      queryModelId === EmbeddingModelId.DINOV3_VITS16_Q8
    ) {
      const queryUnit = toUnitFloat32(queryDino);
      const minBudget =
        this.dinoCoarseIndex.mode === "rvq2"
          ? 400
          : this.dinoCoarseIndex.bytesPerCode === 2
            ? 500
            : 300;
      const budget = Math.max(limit * 4, minBudget);
      const candOrdinals = scanCoarseCandidates(queryUnit, this.dinoCoarseIndex, budget);
      const pruned: ZipTokenIndexEntry[] = [];
      let sawTarget = false;
      for (let c = 0; c < candOrdinals.length; c++) {
        const entry = this.metadataStore[this.coarseToStoreIdx[candOrdinals[c]!]!]!;
        if (targetId && entry.id === targetId) sawTarget = true;
        pruned.push(entry);
      }
      if (targetId && !sawTarget) {
        const selfEntry = this.metadataIndex.get(targetId);
        if (selfEntry) pruned.push(selfEntry);
      }
      itemsToScore = pruned;
    }

    for (const item of itemsToScore) {
      if (
        lowerFilter &&
        !item.filename.toLowerCase().includes(lowerFilter) &&
        !item.ocrText.toLowerCase().includes(lowerFilter)
      ) {
        continue;
      }

      if (targetId && item.id === targetId) {
        scored.push({
          entry: item,
          sameModality: true,
          similarityScore: 100,
          adcDistance: 0,
          dinoSimilarity: item.dinoEmbedding && item.dinoEmbedding.length > 0 ? 100 : null,
          bgeSimilarity: item.bgeEmbedding && item.bgeEmbedding.length > 0 ? 100 : null,
        });
        continue;
      }

      const sameModality =
        queryIsDocument === undefined || this.isDocumentEntry(item) === queryIsDocument;

      if (!sameModality) {
        // Cross-modality (Image vs Document): no semantic overlap (dino/bge = null, similarityScore = 0),
        // listed at the bottom ordered by raw VQ ADC distance.
        const adcDistance = computeVqAdcDistance(queryGrid, item.vqIndices);
        scored.push({
          entry: item,
          sameModality: false,
          similarityScore: 0,
          adcDistance,
          dinoSimilarity: null,
          bgeSimilarity: null,
        });
        continue;
      }

      const sim = computeHybridVisualSimilarity(
        queryGrid,
        item.vqIndices,
        queryDino,
        item.dinoEmbedding,
        queryModelId,
        item.embeddingModelId,
      );

      let bgeSimilarity: number | null = null;
      if (queryBge && queryBge.length === 384 && item.bgeEmbedding && item.bgeEmbedding.length === 384) {
        bgeSimilarity = computeBgeSimilarityPct(queryBge, item.bgeEmbedding);
      }

      const finalSimilarityScore =
        queryIsDocument && bgeSimilarity !== null
          ? Math.round((bgeSimilarity * alpha + sim.similarityScore * (1 - alpha)) * 100) / 100
          : sim.similarityScore;

      scored.push({
        entry: item,
        sameModality: true,
        similarityScore: finalSimilarityScore,
        adcDistance: sim.adcDistance,
        dinoSimilarity: sim.dinoSimilarityPct,
        bgeSimilarity,
      });
    }

    scored.sort(
      (a, b) =>
        Number(b.sameModality) - Number(a.sameModality) ||
        b.similarityScore - a.similarityScore ||
        a.adcDistance - b.adcDistance,
    );
    return scored.slice(0, limit).map(({ entry, similarityScore, adcDistance, dinoSimilarity, bgeSimilarity }) =>
      this.toSearchHitDTO(entry, adcDistance, similarityScore, dinoSimilarity, bgeSimilarity),
    );
  }

  /**
   * Sub-millisecond BGE semantic text embedding similarity search.
   * Compares 384-byte Int8 embeddings across all indexed tokens.
   */
  public searchSimilarBGE(
    targetIdOrEmbedding: string | Int8Array,
    textFilter = "",
    limit = 50,
  ): SearchHitDTO[] {
    let queryEmbedding: Int8Array | undefined;
    let targetId = "";

    if (typeof targetIdOrEmbedding === "string") {
      const targetEntry = this.metadataIndex.get(targetIdOrEmbedding);
      if (!targetEntry || !targetEntry.bgeEmbedding) return [];
      targetId = targetEntry.id;
      queryEmbedding = targetEntry.bgeEmbedding;
    } else {
      queryEmbedding = targetIdOrEmbedding;
    }

    if (!queryEmbedding || queryEmbedding.length !== 384) {
      return [];
    }

    const lowerFilter = textFilter.trim().toLowerCase();
    const scored: Array<{
      entry: ZipTokenIndexEntry;
      bgeSimilarity: number;
    }> = [];

    for (const item of this.metadataStore) {
      if (!item.bgeEmbedding || item.bgeEmbedding.length !== 384) {
        continue;
      }

      if (
        lowerFilter &&
        !item.filename.toLowerCase().includes(lowerFilter) &&
        !item.ocrText.toLowerCase().includes(lowerFilter)
      ) {
        continue;
      }

      if (targetId && item.id === targetId) {
        scored.push({
          entry: item,
          bgeSimilarity: 100,
        });
        continue;
      }

      const similarityPct = computeBgeSimilarityPct(queryEmbedding, item.bgeEmbedding);
      scored.push({
        entry: item,
        bgeSimilarity: similarityPct,
      });
    }

    scored.sort((a, b) => b.bgeSimilarity - a.bgeSimilarity);
    return scored
      .slice(0, limit)
      .map(({ entry, bgeSimilarity }) =>
        this.toSearchHitDTO(entry, undefined, bgeSimilarity, null, bgeSimilarity),
      );
  }

  private toSearchHitDTO(
    entry: ZipTokenIndexEntry,
    adcDist?: number,
    similarityScore?: number,
    dinoSimilarity?: number | null,
    bgeSimilarity?: number | null,
  ): SearchHitDTO {
    return {
      id: entry.id,
      filename: entry.filename,
      sourcePath: entry.sourcePath,
      mimeType: entry.mimeType,
      page: entry.page,
      totalPages: entry.totalPages,
      width: entry.width,
      height: entry.height,
      originalFileSize: entry.originalFileSize,
      tokenSize: entry.uncompressedSize,
      previewFormat: previewFormatToLabel(entry.previewFormat),
      flags: entry.flags,
      ocrSnippet: entry.ocrText.slice(0, 220),
      createdAt: entry.createdAt,
      merkleRootHex: entry.merkleRootHex,
      contentId: entry.contentId ?? entry.merkleRootHex,
      snarkVerified: entry.snarkVerified,
      vqHex: vqGridToHex(entry.vqIndices),
      ...(adcDist !== undefined
        ? {
          adcDistance: adcDist,
          similarityScore: similarityScore ?? adcDistanceToSimilarityPct(adcDist),
          dinoSimilarity: dinoSimilarity ?? null,
          bgeSimilarity: bgeSimilarity ?? null,
        }
        : (bgeSimilarity !== undefined ? { bgeSimilarity } : {})),
    };
  }

  /**
   * Retrieves a token index entry by its immutable 32-byte SHA-256 ContentId (Merkle root hex).
   */
  public getByContentId(cid: ContentId): ZipTokenIndexEntry | undefined {
    return this.metadataIndex.get(cid) || this.metadataIndex.get(cid.toLowerCase());
  }

  /**
   * On-demand zero-decompress extraction of a single 25 KB token.
   * If APP_ZIP_USE=false, reads the individual *.token file from dataDirPath directly.
   */
  public async extractToken(idOrEntryName: string): Promise<Uint8Array | null> {
    const meta = this.metadataIndex.get(idOrEntryName) || this.metadataIndex.get(idOrEntryName.toLowerCase());
    if (!meta) {
      // Fallback: check directly for loose token file in data directory
      const candidates = [
        `${this.dataDirPath}/${idOrEntryName}`,
        `${this.dataDirPath}/${idOrEntryName}.token`,
        `./data/${idOrEntryName}`,
        `./data/${idOrEntryName}.token`,
      ];
      for (const cand of candidates) {
        const direct = Bun.file(cand);
        if ((await direct.exists()) && direct.size >= 704) {
          return new Uint8Array(await direct.arrayBuffer());
        }
      }
      return null;
    }

    if (!this.isZipMode()) {
      const individualFile = Bun.file(`${this.dataDirPath}/${meta.entryName}`);
      if ((await individualFile.exists()) && individualFile.size >= 704) {
        return new Uint8Array(await individualFile.arrayBuffer());
      }
    }

    // Slice from ZIP archive
    const file = Bun.file(this.zipFilePath);
    if (await file.exists()) {
      try {
        if (meta.compressedSize > 0 && meta.dataOffset + meta.compressedSize <= file.size) {
          const slice = file.slice(meta.dataOffset, meta.dataOffset + meta.compressedSize);
          const rawBytes = new Uint8Array(await slice.arrayBuffer());
          const out = meta.compressionMethod === 8 ? Bun.inflateSync(rawBytes) : rawBytes;
          if (out.length >= 704) {
            return out;
          }
        }
      } catch {
        // Fall through to loose file check
      }
    }

    // Fallback: try reading *.token file from data directory
    const individualFile = Bun.file(`${this.dataDirPath}/${meta.entryName}`);
    if ((await individualFile.exists()) && individualFile.size >= 704) {
      return new Uint8Array(await individualFile.arrayBuffer());
    }
    return null;
  }

  /**
   * Updates an in-memory and on-disk token slice in-place (for Homomorphic GF(2^8) state transitions).
   * When APP_ZIP_USE=false, updates the individual *.token file on disk.
   * When in ZIP mode, updates Local File Header CRC-32 and Central Directory CRC-32 in-place.
   */
  public async writeMutatedTokenInPlace(
    idOrEntryName: string,
    mutatedTokenBytes: Uint8Array,
  ): Promise<boolean> {
    const meta = this.metadataIndex.get(idOrEntryName);
    if (!meta) return false;

    if (!this.isZipMode()) {
      const filePath = `${this.dataDirPath}/${meta.entryName}`;
      await Bun.write(filePath, mutatedTokenBytes);
      meta.compressedSize = mutatedTokenBytes.length;
      meta.uncompressedSize = mutatedTokenBytes.length;
      return true;
    }

    if (meta.compressionMethod !== 0 || mutatedTokenBytes.length !== meta.compressedSize) {
      return false;
    }

    const file = Bun.file(this.zipFilePath);
    const fullArchive = new Uint8Array(await file.arrayBuffer());
    const archiveView = new DataView(
      fullArchive.buffer,
      fullArchive.byteOffset,
      fullArchive.byteLength,
    );

    // 1. Update the raw token slice at dataOffset
    fullArchive.set(mutatedTokenBytes, meta.dataOffset);

    // 2. Recompute and update PKZIP CRC-32 in Local File Header (offset 14..17)
    const newCrc = Bun.hash.crc32(mutatedTokenBytes) >>> 0;
    if (meta.localHeaderOffset + 18 <= fullArchive.length) {
      archiveView.setUint32(meta.localHeaderOffset + 14, newCrc, true);
    }

    // 3. Scan and update PKZIP CRC-32 in Central Directory Header
    const tailLen = Math.min(fullArchive.length, 65557);
    const tailOffset = fullArchive.length - tailLen;
    for (let i = fullArchive.length - 22; i >= tailOffset; i--) {
      if (archiveView.getUint32(i, true) === ZIP_EOCD_SIG) {
        const cdOffset = archiveView.getUint32(i + 16, true);
        const cdSize = archiveView.getUint32(i + 12, true);
        let ptr = cdOffset;
        while (ptr + 46 <= cdOffset + cdSize && ptr + 46 <= fullArchive.length) {
          if (archiveView.getUint32(ptr, true) !== ZIP_CENTRAL_DIR_HEADER_SIG) break;
          const entryLocalOffset = archiveView.getUint32(ptr + 42, true);
          const nameLen = archiveView.getUint16(ptr + 28, true);
          const extraLen = archiveView.getUint16(ptr + 30, true);
          const commentLen = archiveView.getUint16(ptr + 32, true);
          if (entryLocalOffset === meta.localHeaderOffset) {
            archiveView.setUint32(ptr + 16, newCrc, true);
            break;
          }
          ptr += 46 + nameLen + extraLen + commentLen;
        }
        break;
      }
    }

    await Bun.write(this.zipFilePath, fullArchive);

    const decoded = await decodeBinaryToken(mutatedTokenBytes);
    meta.flags = decoded.flags;
    meta.crc32 = newCrc;
    meta.snarkVerified = decoded.snarkAttestation.valid;
    return true;
  }
}
