#!/usr/bin/env bun
/**
 * TinyToken Insect Dataset Indexing Profiler & Capacity Report Runner (scripts/profileInsects.ts)
 *
 * Profiles real tokenization, RAM boot, SQLite VQ/FTS5 sync, and 2-byte/4-byte normalized DINOv3
 * coarse indexing (abq32, abq16, rvq2 + .idx sidecar) on `C:/Users/risto/Videos/au_insects_10000`
 * and writes a Markdown capacity report with 10M-scale & Oracle VM sizing projections.
 *
 * Usage:
 *   bun run profile:insects
 *   bun run profile:insects -- --dir C:/Users/risto/Videos/au_insects_10000 --out tinytoken-perf-report.md
 *   bun run profile:insects -- --limit 200 --out insects-200-report.md
 *   bun run profile:insects -- --zip ./data/archives/au_insects_10000.zip --skip-rvq2
 */

import { AllowedFileTypes, EmbeddingModelId } from "../models/token";
import { getAppArchiveDir, syncArchiveRegistry } from "../utils/archiveManager";
import {
  TinytokenMdProfiler,
  type CoarseModeBenchRow,
} from "../utils/benchmark";
import {
  buildAbqIndex,
  buildRvq2Index,
  loadCoarseIndex,
  rerankExactInt8,
  saveCoarseIndex,
  scanCoarseCandidates,
  toUnitFloat32,
  type CoarseIndex,
} from "../utils/coarseIndex";
import { Win11TokenPipeline } from "../utils/indexer";
import { VqInvertedIndexEngine } from "../utils/vqInvertedIndex";
import { CompressedTokenSearchEngine } from "../utils/zipEngine";

interface CliOpts {
  dir: string;
  out: string;
  zip?: string;
  limit?: number;
  queries: number;
  skipRvq2: boolean;
  reuseZip: boolean;
}

function parseArgs(argv: string[]): CliOpts {
  const opts: CliOpts = {
    dir: "C:/Users/risto/Videos/au_insects_10000",
    out: "tinytoken-perf-report.md",
    queries: 25,
    skipRvq2: false,
    reuseZip: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dir" && argv[i + 1]) opts.dir = argv[++i]!.replace(/\\/g, "/");
    else if (a === "--out" && argv[i + 1]) opts.out = argv[++i]!;
    else if (a === "--zip" && argv[i + 1]) opts.zip = argv[++i]!.replace(/\\/g, "/");
    else if (a === "--limit" && argv[i + 1]) opts.limit = Math.max(1, Number(argv[++i]));
    else if (a === "--queries" && argv[i + 1]) opts.queries = Math.max(1, Number(argv[++i]));
    else if (a === "--skip-rvq2") opts.skipRvq2 = true;
    else if (a === "--reuse-zip") opts.reuseZip = true;
  }
  return opts;
}

async function prepareSubsetDirIfNeeded(srcDir: string, limit?: number): Promise<{ dir: string; cleanup?: () => Promise<void> }> {
  if (!limit) return { dir: srcDir };
  const tmpDir = `./data/.profile_subset_${Date.now()}`;
  const glob = new Bun.Glob("**/*");
  const files: string[] = [];
  for await (const rel of glob.scan({ cwd: srcDir, onlyFiles: true })) {
    const lower = rel.toLowerCase();
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".png") || lower.endsWith(".webp")) {
      files.push(rel.replace(/\\/g, "/"));
    }
  }
  files.sort();
  const picked = files.slice(0, limit);
  for (const rel of picked) {
    const base = rel.split("/").pop()!;
    await Bun.write(`${tmpDir}/${base}`, Bun.file(`${srcDir}/${rel}`));
  }
  return {
    dir: tmpDir,
    cleanup: async () => {
      for (const rel of picked) {
        const base = rel.split("/").pop()!;
        await Bun.file(`${tmpDir}/${base}`).delete().catch(() => {});
      }
      // Best-effort cleanup of empty subset folder via Bun.spawnSync
      Bun.spawnSync(process.platform === "win32" ? ["cmd", "/c", "rmdir", tmpDir.replace(/\//g, "\\")] : ["rmdir", tmpDir]);
    },
  };
}

function exactTopK(
  queryUnit: Float32Array,
  slab: Int8Array,
  n: number,
  dim: number,
  k: number,
): Set<number> {
  const all = new Int32Array(n);
  for (let i = 0; i < n; i++) all[i] = i;
  const hits = rerankExactInt8(queryUnit, all, slab, dim, k);
  return new Set(hits.map((h) => h.index));
}

function evalCoarseMode(
  index: CoarseIndex,
  unitSlab: Float32Array,
  int8Slab: Int8Array,
  queryIndices: number[],
  groundTruth: Set<number>[],
  shortlist: number,
): { queryAvgMs: number; recallAt10Pct: number } {
  const dim = index.dim;
  const k = Math.min(10, index.count);
  let totalHits = 0;
  let totalExpected = 0;
  const t0 = Bun.nanoseconds();
  for (let q = 0; q < queryIndices.length; q++) {
    const qi = queryIndices[q]!;
    const qVec = unitSlab.subarray(qi * dim, (qi + 1) * dim);
    const cand = scanCoarseCandidates(qVec, index, Math.min(shortlist, index.count));
    const top = rerankExactInt8(qVec, cand, int8Slab, dim, k);
    const gt = groundTruth[q]!;
    for (const h of top) {
      if (gt.has(h.index)) totalHits++;
    }
    totalExpected += gt.size;
  }
  const queryAvgMs = (Bun.nanoseconds() - t0) / 1e6 / Math.max(1, queryIndices.length);
  const recallAt10Pct = totalExpected > 0 ? (totalHits / totalExpected) * 100 : 100;
  return { queryAvgMs, recallAt10Pct };
}

async function main() {
  const opts = parseArgs(Bun.argv.slice(2));
  const profiler = new TinytokenMdProfiler();
  const archiveDir = getAppArchiveDir();
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  const subset = await prepareSubsetDirIfNeeded(opts.dir, opts.limit);
  const tmpZip = opts.zip ?? `${archiveDir}/.au_insects_10k_profile_${stamp}.tmp.zip`;
  let finalZipPath = opts.zip ?? "";
  let pipelineReport = undefined;

  try {
    if (!opts.reuseZip || !(await Bun.file(tmpZip).exists())) {
      const pipeline = new Win11TokenPipeline({
        sourceDirectory: subset.dir,
        documentDirectory: "./__no_docs__",
        outputZipPath: tmpZip,
        dataDirectory: "./data",
        useZip: true,
        allowedExtensions: AllowedFileTypes.list(),
        maxTokenSizeKb: 25,
      });

      const buildRes = await profiler.measureAsync(
        "Tokenize & Pack ZIP",
        (r) => r.totalTokens,
        (r) => r.archiveBytes,
        () => pipeline.buildTokenArchive({ folders: [subset.dir] }),
      );
      pipelineReport = buildRes.benchmarkReport;

      if (!opts.zip) {
        const tag = opts.limit ? `au_insects_sample_${opts.limit}` : "au_insects_10000";
        finalZipPath = `${archiveDir}/${tag}_${stamp}_${buildRes.totalTokens}tok.zip`;
        await Bun.write(finalZipPath, Bun.file(tmpZip));
        await Bun.file(tmpZip).delete().catch(() => {});
        await syncArchiveRegistry();
      } else {
        finalZipPath = opts.zip;
      }
    } else {
      finalZipPath = tmpZip;
    }

    // 2. Measure RAM Index Boot
    const engine = new CompressedTokenSearchEngine(finalZipPath, {
      useZip: true,
      dataDirPath: "./data",
      coarsePruneThreshold: 999_999_999,
    });
    await profiler.measureAsync(
      "ZIP → RAM Index Boot",
      () => engine.getCount(),
      () => engine.getCount() * (256 + 384),
      () => engine.buildIndex(),
    );

    const entries = engine.getAllEntries();

    // 3. Measure SQLite VQ + FTS5 Inverted Index Sync
    const inverted = new VqInvertedIndexEngine(":memory:");
    await profiler.measureAsync(
      "SQLite VQ + FTS5 Sync",
      entries.length,
      entries.length * 256,
      () => inverted.syncTokens(entries),
    );

    // 4. Prepare normalized DINOv3 slabs for coarse index benchmarks
    const dinoEntries = entries.filter(
      (e) => e.embeddingModelId === EmbeddingModelId.DINOV3_VITS16_Q8 && e.dinoEmbedding?.length === 384,
    );
    const n = dinoEntries.length;
    const dim = 384;
    const unitSlab = new Float32Array(n * dim);
    const int8Slab = new Int8Array(n * dim);
    for (let i = 0; i < n; i++) {
      const emb = dinoEntries[i]!.dinoEmbedding!;
      int8Slab.set(emb, i * dim);
      toUnitFloat32(emb, unitSlab.subarray(i * dim, (i + 1) * dim));
    }

    const coarseRows: CoarseModeBenchRow[] = [];
    if (n >= 10) {
      const qCount = Math.min(opts.queries, n);
      const stride = Math.max(1, Math.floor(n / qCount));
      const queryIndices = Array.from({ length: qCount }, (_, i) => (i * stride) % n);

      const tExact0 = Bun.nanoseconds();
      const groundTruth = queryIndices.map((qi) =>
        exactTopK(unitSlab.subarray(qi * dim, (qi + 1) * dim), int8Slab, n, dim, 10),
      );
      const exactAvgMs = (Bun.nanoseconds() - tExact0) / 1e6 / qCount;
      coarseRows.push({
        mode: "exact-int8 (baseline)",
        bytesPerVec: 384,
        indexBytes: int8Slab.byteLength,
        buildMs: 0,
        queryAvgMs: exactAvgMs,
        recallAt10Pct: 100,
      });

      // ABQ-32 (4 B)
      const tAbq32 = Bun.nanoseconds();
      const abq32 = profiler.measure("Coarse Index Build (abq32, 4B)", n, n * 4, () =>
        buildAbqIndex(unitSlab, n, dim, "abq32"),
      );
      const abq32BuildMs = (Bun.nanoseconds() - tAbq32) / 1e6;
      const abq32Eval = evalCoarseMode(abq32, unitSlab, int8Slab, queryIndices, groundTruth, 300);
      coarseRows.push({
        mode: "abq32",
        bytesPerVec: 4,
        indexBytes: abq32.codes.byteLength,
        buildMs: abq32BuildMs,
        ...abq32Eval,
      });

      // ABQ-16 (2 B)
      const tAbq16 = Bun.nanoseconds();
      const abq16 = profiler.measure("Coarse Index Build (abq16, 2B)", n, n * 2, () =>
        buildAbqIndex(unitSlab, n, dim, "abq16"),
      );
      const abq16BuildMs = (Bun.nanoseconds() - tAbq16) / 1e6;
      const abq16Eval = evalCoarseMode(abq16, unitSlab, int8Slab, queryIndices, groundTruth, 500);
      coarseRows.push({
        mode: "abq16",
        bytesPerVec: 2,
        indexBytes: abq16.codes.byteLength,
        buildMs: abq16BuildMs,
        ...abq16Eval,
      });

      // RVQ-2 (2 B trained) + .idx sidecar save/load
      if (!opts.skipRvq2 && n >= 256) {
        const tRvq = Bun.nanoseconds();
        const rvq2 = profiler.measure("Coarse Index Train (rvq2, 2B)", n, n * 2, () =>
          buildRvq2Index(unitSlab, n, dim),
        );
        const rvqBuildMs = (Bun.nanoseconds() - tRvq) / 1e6;
        const rvqEval = evalCoarseMode(rvq2, unitSlab, int8Slab, queryIndices, groundTruth, 400);
        coarseRows.push({
          mode: "rvq2",
          bytesPerVec: 2,
          indexBytes: rvq2.codes.byteLength,
          buildMs: rvqBuildMs,
          ...rvqEval,
        });

        const idxPath = `${finalZipPath.replace(/\.zip$/i, "")}.rvq2.idx`;
        await profiler.measureAsync(
          "Sidecar .idx Save (rvq2)",
          n,
          () => Bun.file(idxPath).size,
          () => saveCoarseIndex(idxPath, rvq2),
        );
        await profiler.measureAsync(
          "Sidecar .idx Load (rvq2)",
          n,
          (loaded) => loaded.codes.byteLength,
          () => loadCoarseIndex(idxPath),
        );
      }
    }

    await profiler.saveMarkdownReport(opts.out, {
      title: `TinyToken Indexing Capacity Report (${opts.limit ? `${opts.limit}-Image Sample` : `${entries.length.toLocaleString()} Insects`})`,
      sourceDir: opts.dir,
      archivePath: finalZipPath,
      pipelineReport,
      coarseRows,
    });

    console.log(`\n✓ Saved Markdown performance report to ${opts.out}`);
    console.log(`✓ Archive: ${finalZipPath} (${entries.length.toLocaleString()} tokens)`);
  } finally {
    if (subset.cleanup) await subset.cleanup();
  }
}

await main();
