import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  buildAbqIndex,
  buildRvq2Index,
  scanCoarseCandidates,
} from "../utils/coarseIndex";
import {
  StrategySnapshotCompiler,
  type CandidateIndexHelpers,
  type StrategyTokenView,
} from "../utils/strategySnapshot";

describe("TypeScript 7.1 Zero-Disk Snapshot Compiler (utils/strategySnapshot.ts)", () => {
  test("rejects type-invalid and unsafe candidates in RAM, and compiles + executes valid candidates via Blob URL with zero disk I/O", async () => {
    using compiler = new StrategySnapshotCompiler();

    // 1. Type-invalid candidate (bad property type & missing method) -> rejected with TS diagnostic
    const badType = compiler.compileCandidate(`
      import type { CandidateIndexStrategy } from "./contracts";
      const bad: CandidateIndexStrategy = {
        name: 42,
        build: () => ({ indexBytes: 0, data: null }),
        candidates: () => new Int32Array(0),
      };
      export default bad;
    `);
    expect(badType.ok).toBe(false);
    if (!badType.ok) {
      expect(badType.diagnostics.length).toBeGreaterThan(0);
      expect(badType.diagnostics.join("\n")).toContain("TS2322");
    }

    // 2. Unsafe runtime import -> blocked by safety policy before execution
    const unsafe = compiler.compileCandidate(`
      import fs from "node:fs";
      export default { name: "evil", build: () => ({ indexBytes: 0, data: fs }), candidates: () => new Int32Array(0) };
    `);
    expect(unsafe.ok).toBe(false);
    if (!unsafe.ok) {
      expect(unsafe.diagnostics[0]).toContain("SafetyPolicy");
    }

    // 3. Valid candidate -> compiles in RAM, runs via Blob URL, interacts cleanly with real vectors & :memory: SQLite
    const validSource = `
      import type { CandidateIndexStrategy } from "./contracts";

      interface BucketState {
        db: ReturnType<Parameters<CandidateIndexStrategy["build"]>[1]["openMemoryDb"]>;
      }

      const strategy: CandidateIndexStrategy = {
        name: "vq_dominant_sqlite",
        description: "Test in-memory SQLite bucket index on dominant VQ centroid",
        build(tokens, helpers) {
          const db = helpers.openMemoryDb();
          db.run("CREATE TABLE buckets (idx INTEGER PRIMARY KEY, c0 INTEGER NOT NULL)");
          db.run("CREATE INDEX idx_c0 ON buckets(c0)");
          const ins = db.prepare("INSERT INTO buckets (idx, c0) VALUES (?, ?)");
          db.transaction(() => {
            for (const t of tokens) {
              ins.run(t.idx, t.vqGrid[0] ?? 0);
            }
          })();
          return { indexBytes: tokens.length * 8, data: { db } satisfies BucketState };
        },
        candidates(query, state, _helpers, budget) {
          const { db } = state.data as BucketState;
          const rows = db.prepare("SELECT idx FROM buckets WHERE c0 = ? LIMIT ?").all(query.vqGrid[0] ?? 0, budget) as Array<{ idx: number }>;
          const out = new Int32Array(rows.length);
          for (let i = 0; i < rows.length; i++) out[i] = rows[i]!.idx;
          return out;
        },
        dispose(state) {
          const { db } = state.data as BucketState;
          db.close();
        },
      };

      export default strategy;
    `;

    const dim = 384;
    const n = 20;
    const unitSlab = new Float32Array(n * dim);
    const int8Slab = new Int8Array(n * dim);
    const tokens: StrategyTokenView[] = Array.from({ length: n }, (_, idx) => {
      const vqGrid = new Uint8Array(256).fill(idx % 4);
      const dinoUnit = unitSlab.subarray(idx * dim, (idx + 1) * dim);
      dinoUnit[idx % dim] = 1;
      const dinoInt8 = int8Slab.subarray(idx * dim, (idx + 1) * dim);
      dinoInt8[idx % dim] = 127;
      return { idx, id: `tok_${idx}`, dinoUnit, dinoInt8, vqGrid };
    });

    const helpers: CandidateIndexHelpers = {
      dim,
      unitSlab,
      int8Slab,
      buildAbq: (mode) => buildAbqIndex(unitSlab, n, dim, mode),
      buildRvq2: (iterations, beamWidth) => buildRvq2Index(unitSlab, n, dim, { iterations, beamWidth }),
      scanCoarse: (q, idx, topM) => scanCoarseCandidates(q, idx, topM),
      openMemoryDb: () => new Database(":memory:"),
    };

    const run = await compiler.withCompiledStrategy(validSource, (strategy) => {
      const state = strategy.build(tokens, helpers);
      try {
        const cand = strategy.candidates(tokens[2]!, state, helpers, 10);
        return { name: strategy.name, count: cand.length, first: cand[0] };
      } finally {
        strategy.dispose?.(state);
      }
    });

    expect(run.ok).toBe(true);
    if (run.ok) {
      expect(run.value.name).toBe("vq_dominant_sqlite");
      expect(run.value.count).toBe(5); // 20 / 4 tokens share vqGrid[0] === 2
      expect(run.value.first).toBe(2);
    }
  });
});
