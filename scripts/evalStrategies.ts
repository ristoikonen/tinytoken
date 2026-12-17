#!/usr/bin/env bun
/**
 * Zero-Disk Candidate Indexing Strategy Evaluator (scripts/evalStrategies.ts)
 *
 * Uses TypeScript 7.1.1-rc Snapshots (`utils/strategySnapshot.ts`) to typecheck & emit
 * candidate indexing strategies in RAM, dynamically imports each via Blob URL in Bun,
 * and benchmarks Recall@10, p50/p99 latency, and index bytes against real DINOv3 insect
 * embeddings from `au_insects_10000.zip` (or any TinyToken archive).
 *
 * Usage:
 *   bun run eval:strategies
 *   bun run eval:strategies -- --zip ./data/archives/au_insects_10000.zip --queries 40
 */

import { Database } from "bun:sqlite";
import { EmbeddingModelId } from "../models/token";
import {
  buildAbqIndex,
  buildRvq2Index,
  loadCoarseIndex,
  rerankExactInt8,
  scanCoarseCandidates,
  toUnitFloat32,
  type CoarseIndex,
} from "../utils/coarseIndex";
import {
  isParetoOptimal,
  StrategySnapshotCompiler,
  type CandidateIndexHelpers,
  type StrategyEvalMetrics,
  type StrategyTokenView,
} from "../utils/strategySnapshot";
import { CompressedTokenSearchEngine } from "../utils/zipEngine";

function parseArgs(argv: string[]): { zip: string; queries: number } {
  let zip = "./data/archives/au_insects_10000.zip";
  let queries = 40;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--zip" && argv[i + 1]) zip = argv[++i]!.replace(/\\/g, "/");
    else if (argv[i] === "--queries" && argv[i + 1]) queries = Math.max(5, Number(argv[++i]));
  }
  return { zip, queries };
}

function makeRvqBudgetCandidate(budget: number): string {
  return `
import type { CandidateIndexStrategy, CoarseIndex } from "./contracts";

const strategy: CandidateIndexStrategy = {
  name: "rvq2_budget_${budget}",
  description: "2-byte RVQ-2 Cross-Term ADC with exact shortlist ${budget}",
  build(_tokens, helpers) {
    const idx = helpers.prebuiltRvq2 ?? helpers.buildRvq2();
    return { indexBytes: idx.codes.byteLength, data: idx };
  },
  candidates(query, state, helpers) {
    const idx = state.data as CoarseIndex;
    return helpers.scanCoarse(query.dinoUnit, idx, ${budget});
  },
};

export default strategy;
`;
}

const SQLITE_BYTE0_CANDIDATE = `
import type { CandidateIndexStrategy, CoarseIndex } from "./contracts";

interface SqlState {
  db: ReturnType<Parameters<CandidateIndexStrategy["build"]>[1]["openMemoryDb"]>;
  codes: Uint8Array;
}

const strategy: CandidateIndexStrategy = {
  name: "sqlite_rvq2_byte0_single_bucket",
  description: "Single-bucket SQLite WHERE byte0 = ? lookup (demonstrates Voronoi boundary cliff)",
  build(tokens, helpers) {
    const idx: CoarseIndex = helpers.prebuiltRvq2 ?? helpers.buildRvq2();
    const db = helpers.openMemoryDb();
    db.run("CREATE TABLE buckets (idx INTEGER PRIMARY KEY, byte0 INTEGER NOT NULL)");
    db.run("CREATE INDEX idx_b0 ON buckets(byte0)");
    const ins = db.prepare("INSERT INTO buckets (idx, byte0) VALUES (?, ?)");
    db.transaction(() => {
      for (let i = 0; i < tokens.length; i++) {
        ins.run(i, idx.codes[i * 2] ?? 0);
      }
    })();
    return { indexBytes: tokens.length * 16, data: { db, codes: idx.codes } satisfies SqlState };
  },
  candidates(query, state, _helpers, budget) {
    const { db, codes } = state.data as SqlState;
    const b0 = codes[query.idx * 2] ?? 0;
    const rows = db.prepare("SELECT idx FROM buckets WHERE byte0 = ? LIMIT ?").all(b0, budget) as Array<{ idx: number }>;
    const out = new Int32Array(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = rows[i]!.idx;
    return out;
  },
  dispose(state) {
    (state.data as SqlState).db.close();
  },
};

export default strategy;
`;

const ABQ64_ZERO_TRAIN_CANDIDATE = `
import type { CandidateIndexStrategy } from "./contracts";

interface Abq64State {
  mean: Float32Array;
  proj: Float32Array; // 64 x 384 orthonormalized-ish Gaussian rows
  codes: Uint8Array;  // N x 8 bytes
  n: number;
  dim: number;
}

const strategy: CandidateIndexStrategy = {
  name: "abq64_zero_train_8B",
  description: "Zero-training 64-bit (8 B/vec) centered Asymmetric Binary Quantization",
  build(tokens, helpers) {
    const n = tokens.length;
    const dim = helpers.dim;
    const mean = new Float32Array(dim);
    for (let i = 0; i < n; i++) {
      const off = i * dim;
      for (let d = 0; d < dim; d++) mean[d] = mean[d]! + helpers.unitSlab[off + d]!;
    }
    const invN = n > 0 ? 1 / n : 1;
    for (let d = 0; d < dim; d++) mean[d] = mean[d]! * invN;

    // Deterministic xorshift32 + unit-normalized 64 projection rows
    let s = 0x54546432;
    const rand = () => {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      return ((s >>> 0) / 4294967296) * 2 - 1;
    };
    const proj = new Float32Array(64 * dim);
    for (let b = 0; b < 64; b++) {
      const off = b * dim;
      let normSq = 0;
      for (let d = 0; d < dim; d++) {
        const v = rand();
        proj[off + d] = v;
        normSq += v * v;
      }
      const inv = 1 / Math.sqrt(normSq);
      for (let d = 0; d < dim; d++) proj[off + d] = proj[off + d]! * inv;
    }

    const codes = new Uint8Array(n * 8);
    for (let i = 0; i < n; i++) {
      const vOff = i * dim;
      const cOff = i * 8;
      for (let byteIdx = 0; byteIdx < 8; byteIdx++) {
        let mask = 0;
        for (let bit = 0; bit < 8; bit++) {
          const pOff = (byteIdx * 8 + bit) * dim;
          let dot = 0;
          for (let d = 0; d < dim; d++) dot += (helpers.unitSlab[vOff + d]! - mean[d]!) * proj[pOff + d]!;
          if (dot >= 0) mask |= 1 << bit;
        }
        codes[cOff + byteIdx] = mask;
      }
    }
    return { indexBytes: codes.byteLength, data: { mean, proj, codes, n, dim } satisfies Abq64State };
  },
  candidates(query, state, _helpers, budget) {
    const { mean, proj, codes, n, dim } = state.data as Abq64State;
    const luts = new Float32Array(8 * 256);
    for (let byteIdx = 0; byteIdx < 8; byteIdx++) {
      const w = new Float32Array(8);
      for (let bit = 0; bit < 8; bit++) {
        const pOff = (byteIdx * 8 + bit) * dim;
        let dot = 0;
        for (let d = 0; d < dim; d++) dot += (query.dinoUnit[d]! - mean[d]!) * proj[pOff + d]!;
        w[bit] = dot;
      }
      const lutBase = byteIdx * 256;
      for (let mask = 0; mask < 256; mask++) {
        let sum = 0;
        for (let bit = 0; bit < 8; bit++) sum += (mask & (1 << bit)) ? w[bit]! : -w[bit]!;
        luts[lutBase + mask] = sum;
      }
    }

    const k = Math.min(budget, n);
    const topIdx = new Int32Array(k);
    const topScore = new Float32Array(k);
    let filled = 0;
    for (let i = 0; i < n; i++) {
      const cOff = i * 8;
      const score =
        luts[codes[cOff]!]! +
        luts[256 | codes[cOff + 1]!]! +
        luts[512 | codes[cOff + 2]!]! +
        luts[768 | codes[cOff + 3]!]! +
        luts[1024 | codes[cOff + 4]!]! +
        luts[1280 | codes[cOff + 5]!]! +
        luts[1536 | codes[cOff + 6]!]! +
        luts[1792 | codes[cOff + 7]!]!;
      if (filled < k) {
        let pos = filled++;
        while (pos > 0 && topScore[pos - 1]! < score) {
          topScore[pos] = topScore[pos - 1]!;
          topIdx[pos] = topIdx[pos - 1]!;
          pos--;
        }
        topScore[pos] = score;
        topIdx[pos] = i;
      } else if (score > topScore[k - 1]!) {
        let pos = k - 1;
        while (pos > 0 && topScore[pos - 1]! < score) {
          topScore[pos] = topScore[pos - 1]!;
          topIdx[pos] = topIdx[pos - 1]!;
          pos--;
        }
        topScore[pos] = score;
        topIdx[pos] = i;
      }
    }
    return filled === k ? topIdx : topIdx.subarray(0, filled);
  },
};

export default strategy;
`;

const RVQ2_PLUS_VQ_CANDIDATE = `
import type { CandidateIndexStrategy, CoarseIndex } from "./contracts";

const strategy: CandidateIndexStrategy = {
  name: "rvq2_400_plus_abq32_union",
  description: "Hybrid union of 2-byte RVQ-2 (top 300) + 4-byte ABQ-32 (top 200)",
  build(_tokens, helpers) {
    const rvq = helpers.prebuiltRvq2 ?? helpers.buildRvq2();
    const abq = helpers.buildAbq("abq32");
    return { indexBytes: rvq.codes.byteLength + abq.codes.byteLength, data: { rvq, abq } };
  },
  candidates(query, state, helpers) {
    const { rvq, abq } = state.data as { rvq: CoarseIndex; abq: CoarseIndex };
    const a = helpers.scanCoarse(query.dinoUnit, rvq, 300);
    const b = helpers.scanCoarse(query.dinoUnit, abq, 200);
    const seen = new Set<number>();
    const out: number[] = [];
    for (let i = 0; i < a.length; i++) { const v = a[i]!; if (!seen.has(v)) { seen.add(v); out.push(v); } }
    for (let i = 0; i < b.length; i++) { const v = b[i]!; if (!seen.has(v)) { seen.add(v); out.push(v); } }
    return new Int32Array(out);
  },
};

export default strategy;
`;

async function main() {
  const { zip, queries } = parseArgs(Bun.argv.slice(2));
  if (!(await Bun.file(zip).exists())) {
    console.error(`Archive not found: ${zip}`);
    process.exit(1);
  }

  const engine = new CompressedTokenSearchEngine(zip, {
    useZip: true,
    coarsePruneThreshold: 999_999_999,
  });
  await engine.buildIndex();

  const dinoEntries = engine
    .getAllEntries()
    .filter((e) => e.embeddingModelId === EmbeddingModelId.DINOV3_VITS16_Q8 && e.dinoEmbedding?.length === 384);

  const n = dinoEntries.length;
  const dim = 384;
  const unitSlab = new Float32Array(n * dim);
  const int8Slab = new Int8Array(n * dim);
  const tokens: StrategyTokenView[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const e = dinoEntries[i]!;
    const emb = e.dinoEmbedding!;
    int8Slab.set(emb, i * dim);
    const u = toUnitFloat32(emb, unitSlab.subarray(i * dim, (i + 1) * dim));
    tokens[i] = {
      idx: i,
      id: e.id,
      dinoUnit: u,
      dinoInt8: int8Slab.subarray(i * dim, (i + 1) * dim),
      vqGrid: e.vqIndices,
    };
  }

  // Load prebuilt `.rvq2.idx` sidecar if present to avoid re-training during strategy sweep
  let prebuiltRvq2: CoarseIndex | undefined;
  const rvqSidecar = `${zip.replace(/\.zip$/i, "")}.rvq2.idx`;
  if (await Bun.file(rvqSidecar).exists()) {
    const loaded = await loadCoarseIndex(rvqSidecar);
    if (loaded.count === n && loaded.dim === dim) {
      prebuiltRvq2 = loaded;
    }
  }

  // Compute exact Int8[384] Top-10 ground truth once
  const qCount = Math.min(queries, n);
  const stride = Math.max(1, Math.floor(n / qCount));
  const queryIndices = Array.from({ length: qCount }, (_, i) => (i * stride) % n);
  const allIndices = new Int32Array(n);
  for (let i = 0; i < n; i++) allIndices[i] = i;

  const groundTruth = new Map<number, Set<number>>();
  const tExact0 = Bun.nanoseconds();
  for (const qi of queryIndices) {
    const top = rerankExactInt8(tokens[qi]!.dinoUnit, allIndices, int8Slab, dim, 10);
    groundTruth.set(qi, new Set(top.map((h) => h.index)));
  }
  const exactAvgMs = (Bun.nanoseconds() - tExact0) / 1e6 / qCount;
  console.log(`Loaded ${n.toLocaleString()} real DINOv3 tokens from ${zip} | Exact Top-10 avg: ${exactAvgMs.toFixed(2)} ms (${qCount} queries)\n`);

  const helpers: CandidateIndexHelpers = {
    dim,
    unitSlab,
    int8Slab,
    prebuiltRvq2,
    buildAbq: (mode) => buildAbqIndex(unitSlab, n, dim, mode),
    buildRvq2: (iterations, beamWidth) => buildRvq2Index(unitSlab, n, dim, { iterations, beamWidth }),
    scanCoarse: (q, idx, topM) => scanCoarseCandidates(q, idx, topM),
    openMemoryDb: () => new Database(":memory:"),
  };

  const candidateSources = [
    makeRvqBudgetCandidate(250),
    makeRvqBudgetCandidate(400),
    makeRvqBudgetCandidate(600),
    makeRvqBudgetCandidate(800),
    SQLITE_BYTE0_CANDIDATE,
    ABQ64_ZERO_TRAIN_CANDIDATE,
    RVQ2_PLUS_VQ_CANDIDATE,
  ];

  const results: StrategyEvalMetrics[] = [];
  using compiler = new StrategySnapshotCompiler();

  for (const src of candidateSources) {
    const outcome = await compiler.withCompiledStrategy(src, (strategy, compileMs) => {
      const tBuild0 = Bun.nanoseconds();
      const built = strategy.build(tokens, helpers);
      const buildMs = (Bun.nanoseconds() - tBuild0) / 1e6;

      try {
        const latencies: number[] = [];
        let hitsTotal = 0;
        let expectedTotal = 0;

        for (const [qi, expected] of groundTruth) {
          const qTok = tokens[qi]!;
          const t0 = Bun.nanoseconds();
          const cands = strategy.candidates(qTok, built, helpers, 400);
          const top10 = rerankExactInt8(qTok.dinoUnit, cands, int8Slab, dim, 10);
          latencies.push((Bun.nanoseconds() - t0) / 1e6);

          for (const h of top10) {
            if (expected.has(h.index)) hitsTotal++;
          }
          expectedTotal += expected.size;
        }

        latencies.sort((a, b) => a - b);
        const avgLatencyMs = latencies.reduce((a, b) => a + b, 0) / latencies.length;
        const p50LatencyMs = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
        const p99LatencyMs = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.99))] ?? 0;
        const recallAt10Pct = (hitsTotal / Math.max(1, expectedTotal)) * 100;
        const paretoScore = recallAt10Pct - p99LatencyMs * 2 - built.indexBytes / 1_048_576;

        return {
          strategyName: strategy.name,
          compileMs,
          buildMs: Number(buildMs.toFixed(2)),
          p50LatencyMs: Number(p50LatencyMs.toFixed(3)),
          p99LatencyMs: Number(p99LatencyMs.toFixed(3)),
          avgLatencyMs: Number(avgLatencyMs.toFixed(3)),
          recallAt10Pct: Number(recallAt10Pct.toFixed(1)),
          indexBytes: built.indexBytes,
          paretoScore: Number(paretoScore.toFixed(2)),
        } satisfies StrategyEvalMetrics;
      } finally {
        strategy.dispose?.(built);
      }
    });

    if (!outcome.ok) {
      console.error(`Candidate rejected (${outcome.compileMs} ms):\n  ${outcome.diagnostics.join("\n  ")}`);
    } else {
      results.push(outcome.value);
    }
  }

  console.log("| Strategy | TS 7.1 Snap | Build | Avg Query | p99 Query | Index RAM | Recall@10 | Pareto |");
  console.log("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |");
  for (const r of results) {
    const pareto = isParetoOptimal(r, results) ? "★" : "";
    console.log(
      `| \`${r.strategyName}\` | ${r.compileMs.toFixed(1)} ms | ${r.buildMs.toFixed(1)} ms | ${r.avgLatencyMs.toFixed(2)} ms | ${r.p99LatencyMs.toFixed(2)} ms | ${(r.indexBytes / 1024).toFixed(1)} KB | **${r.recallAt10Pct.toFixed(1)}%** | ${pareto} |`,
    );
  }
}

await main();
