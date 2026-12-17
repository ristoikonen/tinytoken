import { afterAll, describe, expect, test } from "bun:test";
import {
  buildAbqIndex,
  buildRvq2Index,
  buildRvqCrossTables,
  loadCoarseIndex,
  rerankExactInt8,
  saveCoarseIndex,
  scanCoarseCandidates,
  scoreAllRvq2Codes,
  toUnitFloat32,
  type CoarseIndex,
} from "../utils/coarseIndex";
import { quantizeFloat32ToInt8 } from "../utils/dinoEmbedding";
import { EmbeddingModelId, TokenFlags } from "../models/token";
import { CompressedTokenSearchEngine } from "../utils/zipEngine";

function seededRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/**
 * Generates an anisotropic 384-dim DINOv3-like insect corpus (non-zero cone mean,
 * distinct species prototypes + intra-species variation) for realistic recall evaluation.
 */
function generateInsectCorpus(
  count: number,
  dim: number,
  speciesCount: number,
  seed = 42,
): { unitSlab: Float32Array; int8Slab: Int8Array; labels: Uint16Array } {
  const rng = seededRng(seed);
  const randn = () => {
    const u1 = Math.max(1e-7, rng());
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rng());
  };

  // Global anisotropic cone bias (models real DINOv3 insect embeddings)
  const coneBias = new Float32Array(dim);
  for (let d = 0; d < dim; d++) coneBias[d] = randn();
  toUnitFloat32(coneBias, coneBias);

  // Species prototypes clustered around the cone
  const prototypes = new Float32Array(speciesCount * dim);
  for (let sp = 0; sp < speciesCount; sp++) {
    const off = sp * dim;
    for (let d = 0; d < dim; d++) {
      prototypes[off + d] = coneBias[d]! * 0.55 + randn() * 0.08;
    }
    const view = prototypes.subarray(off, off + dim);
    toUnitFloat32(view, view);
  }

  const unitSlab = new Float32Array(count * dim);
  const int8Slab = new Int8Array(count * dim);
  const labels = new Uint16Array(count);

  for (let i = 0; i < count; i++) {
    const sp = i % speciesCount;
    labels[i] = sp;
    const pOff = sp * dim;
    const vOff = i * dim;
    for (let d = 0; d < dim; d++) {
      unitSlab[vOff + d] = prototypes[pOff + d]! + randn() * 0.025;
    }
    const view = unitSlab.subarray(vOff, vOff + dim);
    toUnitFloat32(view, view);
    int8Slab.set(quantizeFloat32ToInt8(view), vOff);
  }

  return { unitSlab, int8Slab, labels };
}

describe("Dense Coarse Vector Index (utils/coarseIndex.ts)", () => {
  const TEST_IDX_ABQ = "./data/test_insects_abq32.idx";
  const TEST_IDX_RVQ = "./data/test_insects_rvq2.idx";

  afterAll(async () => {
    for (const p of [TEST_IDX_ABQ, TEST_IDX_RVQ]) {
      try {
        const f = Bun.file(p);
        if (await f.exists()) await f.delete();
      } catch {}
    }
  });

  test("Cross-Term RVQ-2 ADC matches direct squared Euclidean reconstruction across all sampled pairs", () => {
    const dim = 32;
    const rng = seededRng(1337);
    const c0 = new Float32Array(256 * dim);
    const c1 = new Float32Array(256 * dim);
    for (let i = 0; i < c0.length; i++) {
      c0[i] = rng() * 2 - 1;
      c1[i] = (rng() * 2 - 1) * 0.35;
    }
    const { c0NormSq, c1NormSq, crossLut } = buildRvqCrossTables(c0, c1, dim);

    const mockIndex: CoarseIndex = {
      mode: "rvq2",
      dim,
      count: 0,
      bytesPerCode: 2,
      mean: new Float32Array(dim),
      codes: new Uint8Array(0),
      c0,
      c1,
      c0NormSq,
      c1NormSq,
      crossLut,
    };

    const q = new Float32Array(dim);
    let qNormSq = 0;
    for (let d = 0; d < dim; d++) {
      q[d] = rng() * 2 - 1;
      qNormSq += q[d]! * q[d]!;
    }

    const adcScores = scoreAllRvq2Codes(q, mockIndex);
    let maxAbsErr = 0;
    for (let i = 0; i < 256; i += 7) {
      for (let j = 0; j < 256; j += 11) {
        let directDistSq = 0;
        for (let d = 0; d < dim; d++) {
          const diff = q[d]! - (c0[i * dim + d]! + c1[j * dim + d]!);
          directDistSq += diff * diff;
        }
        const adcDistSq = adcScores[(i << 8) | j]! + qNormSq;
        const err = Math.abs(directDistSq - adcDistSq);
        if (err > maxAbsErr) maxAbsErr = err;
      }
    }
    expect(maxAbsErr).toBeLessThan(1e-3);
  });

  test("Binary sidecar save/load roundtrip preserves ABQ-32 and RVQ-2 codes & NanoToken-strided re-ranking", async () => {
    const dim = 384;
    const { unitSlab, int8Slab } = generateInsectCorpus(400, dim, 40, 77);

    // 1. ABQ-32 roundtrip
    const abq = buildAbqIndex(unitSlab, 400, dim, "abq32");
    await saveCoarseIndex(TEST_IDX_ABQ, abq);
    const loadedAbq = await loadCoarseIndex(TEST_IDX_ABQ);
    expect(loadedAbq.mode).toBe("abq32");
    expect(loadedAbq.count).toBe(400);
    expect(loadedAbq.codes).toEqual(abq.codes);

    // 2. RVQ-2 roundtrip
    const rvq = buildRvq2Index(unitSlab, 400, dim, { iterations: 4, beamWidth: 4 });
    await saveCoarseIndex(TEST_IDX_RVQ, rvq);
    const loadedRvq = await loadCoarseIndex(TEST_IDX_RVQ);
    expect(loadedRvq.mode).toBe("rvq2");
    expect(loadedRvq.codes).toEqual(rvq.codes);
    expect(loadedRvq.crossLut?.length).toBe(65536);

    // 3. Re-ranking directly over a 512-byte-strided NanoToken slab (NAED offset 32)
    const nanoSlab = new Int8Array(400 * 512);
    for (let i = 0; i < 400; i++) {
      nanoSlab.set(int8Slab.subarray(i * dim, (i + 1) * dim), i * 512 + 32);
    }
    const query = unitSlab.subarray(0, dim);
    const cands = scanCoarseCandidates(query, loadedAbq, 60);
    const hits = rerankExactInt8(query, cands, nanoSlab, dim, 5, { stride: 512, vectorOffset: 32 });
    expect(hits.length).toBe(5);
    expect(hits[0]!.index).toBe(0);
    expect(hits[0]!.score).toBeGreaterThan(0.99);
  });

  test("Empirical Recall@10 & 100k Bun Latency Benchmark: Exact Int8 vs ABQ-16 (2B) vs ABQ-32 (4B) vs RVQ-2 (2B)", () => {
    const dim = 384;
    // Recall evaluation on 2,000 anisotropic 384D insect vectors across 100 species
    const N = 2000;
    const { unitSlab, int8Slab } = generateInsectCorpus(N, dim, 100, 2026);
    const abq16 = buildAbqIndex(unitSlab, N, dim, "abq16");
    const abq32 = buildAbqIndex(unitSlab, N, dim, "abq32");
    const rvq2 = buildRvq2Index(unitSlab, N, dim, { iterations: 5, beamWidth: 4 });

    const allIds = new Int32Array(N);
    for (let i = 0; i < N; i++) allIds[i] = i;

    const evalRecall = (index: CoarseIndex, budget: number) => {
      let overlap = 0;
      const numQueries = 20;
      for (let qIdx = 0; qIdx < numQueries; qIdx++) {
        const q = unitSlab.subarray(qIdx * dim, (qIdx + 1) * dim);
        const exactTop10 = new Set(rerankExactInt8(q, allIds, int8Slab, dim, 10).map((h) => h.index));
        const cands = scanCoarseCandidates(q, index, budget);
        const reranked = rerankExactInt8(q, cands, int8Slab, dim, 10);
        for (const h of reranked) {
          if (exactTop10.has(h.index)) overlap++;
        }
      }
      return (overlap / (numQueries * 10)) * 100;
    };

    const r10Abq16 = evalRecall(abq16, 200);
    const r10Abq32 = evalRecall(abq32, 100);
    const r10Rvq2 = evalRecall(rvq2, 200);

    // 100,000-vector Bun latency benchmark (coarse scan + exact re-rank vs full Int8 scan)
    const BIG_N = 100_000;
    const tileCodes = (src: CoarseIndex): CoarseIndex => {
      const codes = new Uint8Array(BIG_N * src.bytesPerCode);
      for (let off = 0; off < codes.length; off += src.codes.length) {
        const len = Math.min(src.codes.length, codes.length - off);
        codes.set(src.codes.subarray(0, len), off);
      }
      return { ...src, count: BIG_N, codes };
    };

    const bigAbq16 = tileCodes(abq16);
    const bigAbq32 = tileCodes(abq32);
    const bigRvq2 = tileCodes(rvq2);
    const bigInt8 = new Int8Array(BIG_N * dim);
    for (let i = 0; i < BIG_N; i += N) {
      bigInt8.set(int8Slab, i * dim);
    }
    const bigAllIds = new Int32Array(BIG_N);
    for (let i = 0; i < BIG_N; i++) bigAllIds[i] = i;

    const q = unitSlab.subarray(0, dim);

    const timeMs = (fn: () => void) => {
      const t0 = Bun.nanoseconds();
      fn();
      return (Bun.nanoseconds() - t0) / 1e6;
    };

    const exactMs = timeMs(() => rerankExactInt8(q, bigAllIds, bigInt8, dim, 10));
    const abq16Ms = timeMs(() => {
      const c = scanCoarseCandidates(q, bigAbq16, 500);
      rerankExactInt8(q, c, bigInt8, dim, 10);
    });
    const abq32Ms = timeMs(() => {
      const c = scanCoarseCandidates(q, bigAbq32, 300);
      rerankExactInt8(q, c, bigInt8, dim, 10);
    });
    const rvq2Ms = timeMs(() => {
      const c = scanCoarseCandidates(q, bigRvq2, 500);
      rerankExactInt8(q, c, bigInt8, dim, 10);
    });

    console.log("\n==============================================================");
    console.log("[COARSE INDEX BENCHMARK: 384-DIM INSECT CORPUS (BUN NATIVE)]");
    console.log("==============================================================");
    console.log(`Exact Int8[384] Full 100k Scan : ${exactMs.toFixed(2)} ms (38.4 MB)`);
    console.log(`ABQ-16 (2 B, 200 KB)           : ${abq16Ms.toFixed(2)} ms | R@10=${r10Abq16.toFixed(1)}%`);
    console.log(`ABQ-32 (4 B, 400 KB)           : ${abq32Ms.toFixed(2)} ms | R@10=${r10Abq32.toFixed(1)}%`);
    console.log(`RVQ-2  (2 B, 200 KB, Cross ADC): ${rvq2Ms.toFixed(2)} ms | R@10=${r10Rvq2.toFixed(1)}%`);
    console.log("==============================================================\n");

    expect(r10Abq32).toBeGreaterThanOrEqual(85);
    expect(r10Abq16).toBeGreaterThanOrEqual(65);
    expect(r10Rvq2).toBeGreaterThanOrEqual(70);
    expect(abq32Ms).toBeLessThan(exactMs * 0.2);
  }, 30000);

  test("CompressedTokenSearchEngine wires ABQ coarse pruning transparently with exact Top-10 parity on real tokens.zip", async () => {
    const exactEngine = new CompressedTokenSearchEngine("./data/tokens.zip", {
      useZip: true,
      dataDirPath: "./data",
      coarsePruneThreshold: 999_999,
    });
    const coarseEngine = new CompressedTokenSearchEngine("./data/tokens.zip", {
      useZip: true,
      dataDirPath: "./data",
      coarsePruneThreshold: 5,
      coarseIndexMode: "abq32",
    });

    await exactEngine.buildIndex();
    await coarseEngine.buildIndex();

    expect(exactEngine.getCoarseIndexStats().active).toBe(false);

    const dinoEntries = exactEngine
      .getAllEntries()
      .filter(
        (e) =>
          e.embeddingModelId === EmbeddingModelId.DINOV3_VITS16_Q8 &&
          e.dinoEmbedding?.length === 384 &&
          !e.sourcePath.startsWith("/api/document/") &&
          (e.flags & TokenFlags.MULTI_PAGE_DOC) === 0 &&
          (e.flags & TokenFlags.HAS_BGE_EMBEDDING) === 0 &&
          !(e.bgeEmbedding && e.bgeEmbedding.length > 0),
      );

    if (dinoEntries.length >= 5) {
      const stats = coarseEngine.getCoarseIndexStats();
      expect(stats.active).toBe(true);
      expect(stats.mode).toBe("abq32");
      expect(stats.indexedCount).toBe(dinoEntries.length);
      expect(stats.bytesInRam).toBe(dinoEntries.length * 4);

      const queryId = dinoEntries[0]!.id;
      const exactHits = exactEngine.searchSimilarVQ(queryId, "", 10);
      const coarseHits = coarseEngine.searchSimilarVQ(queryId, "", 10);

      expect(coarseHits.length).toBe(exactHits.length);
      expect(coarseHits[0]!.id).toBe(queryId);
      expect(coarseHits[0]!.similarityScore).toBe(100);
      expect(coarseHits.map((h) => h.id)).toEqual(exactHits.map((h) => h.id));

      // Filtered query cleanly bypasses coarse pruning and preserves exact parity
      const stem = dinoEntries[0]!.filename.slice(0, 4);
      const exactFiltered = exactEngine.searchSimilarVQ(queryId, stem, 10);
      const coarseFiltered = coarseEngine.searchSimilarVQ(queryId, stem, 10);
      expect(coarseFiltered.map((h) => h.id)).toEqual(exactFiltered.map((h) => h.id));

      // Verify APP_COARSE_INDEX_MODE & APP_COARSE_PRUNE_THRESHOLD env vars are respected
      const prevMode = Bun.env.APP_COARSE_INDEX_MODE;
      const prevThresh = Bun.env.APP_COARSE_PRUNE_THRESHOLD;
      try {
        Bun.env.APP_COARSE_INDEX_MODE = "abq16";
        Bun.env.APP_COARSE_PRUNE_THRESHOLD = "5";
        const envEngine = new CompressedTokenSearchEngine("./data/tokens.zip", {
          useZip: true,
          dataDirPath: "./data",
        });
        await envEngine.buildIndex();
        const envStats = envEngine.getCoarseIndexStats();
        expect(envStats.active).toBe(true);
        expect(envStats.mode).toBe("abq16");
        expect(envStats.source).toBe("memory");
        expect(envStats.threshold).toBe(5);
        expect(envStats.bytesInRam).toBe(dinoEntries.length * 2);

        // Verify explicit `.rvq2.idx` sidecar auto-loading on CompressedTokenSearchEngine
        const sidecarPath = "./data/.test_tokens_sidecar.rvq2.idx";
        const unitSlab = new Float32Array(dinoEntries.length * 384);
        for (let i = 0; i < dinoEntries.length; i++) {
          toUnitFloat32(dinoEntries[i]!.dinoEmbedding!, unitSlab.subarray(i * 384, (i + 1) * 384));
        }
        const sidecarIdx = buildAbqIndex(unitSlab, dinoEntries.length, 384, "abq16");
        await saveCoarseIndex(sidecarPath, sidecarIdx);
        try {
          const sidecarEngine = new CompressedTokenSearchEngine("./data/tokens.zip", {
            useZip: true,
            dataDirPath: "./data",
            coarsePruneThreshold: 5,
            coarseSidecarPath: sidecarPath,
          });
          await sidecarEngine.buildIndex();
          const scStats = sidecarEngine.getCoarseIndexStats();
          expect(scStats.active).toBe(true);
          expect(scStats.source).toBe("sidecar");
          expect(scStats.indexedCount).toBe(dinoEntries.length);
        } finally {
          await Bun.file(sidecarPath).delete().catch(() => {});
        }
      } finally {
        if (prevMode === undefined) delete Bun.env.APP_COARSE_INDEX_MODE;
        else Bun.env.APP_COARSE_INDEX_MODE = prevMode;
        if (prevThresh === undefined) delete Bun.env.APP_COARSE_PRUNE_THRESHOLD;
        else Bun.env.APP_COARSE_PRUNE_THRESHOLD = prevThresh;
      }
    }
  });

  test("TinytokenMdProfiler measures sync/async stages and saves 10M-scale Markdown report", async () => {
    const { TinytokenMdProfiler } = await import("../utils/benchmark");
    const profiler = new TinytokenMdProfiler();

    const arr = profiler.measure("VQ Pack", 1000, (u) => u.byteLength, () => new Uint8Array(1000 * 2));
    expect(arr.byteLength).toBe(2000);

    await profiler.measureAsync("Async Index", 1000, 4000, async () => {
      await Bun.sleep(1);
      return true;
    });

    const outPath = "./data/.test_perf_report.md";
    const md = await profiler.saveMarkdownReport(outPath, {
      title: "Unit Test Capacity Report",
      sourceDir: "C:/Users/risto/Videos/au_insects_10000",
    });

    try {
      expect(md).toContain("# Unit Test Capacity Report");
      expect(md).toContain("Est. 10M Time");
      expect(md).toContain("Oracle VM Sizing Checkpoints");
      expect(md).toContain("| VQ Pack | 1,000 |");
      expect(md).toContain("| Async Index | 1,000 |");
      expect(md).not.toContain("NaN");
      expect(md).not.toContain("Infinity");
      expect(await Bun.file(outPath).exists()).toBe(true);
    } finally {
      await Bun.file(outPath).delete().catch(() => {});
    }
  });
});
