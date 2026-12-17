/**
 * TypeScript 7.1.1-rc Zero-Disk Snapshot Compiler for Candidate Indexing Strategies
 * (utils/strategySnapshot.ts)
 *
 * Keeps a single native Go TS 7.1 `API` + parsed `baseSnapshot` (with `lib.d.ts` and
 * `/virtual/contracts.ts`) resident in RAM. Each candidate indexing strategy is branched
 * via `base.update(createFileSystemLayer(...))`, typechecked under `strict` +
 * `noUncheckedIndexedAccess`, emitted in RAM via `getJavaScriptEmit()`, and dynamically
 * imported in Bun via a short-lived `Blob` URL — zero temporary files on disk.
 */

import {
  API,
  formatDiagnostics,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
  type RawCompilerOptions,
} from "typescript/sync";
import { createFileSystemLayer, createFileSystemWithLib } from "typescript/fs";
import type { CoarseIndex, CoarseIndexMode } from "./coarseIndex";

export interface StrategyTokenView {
  readonly idx: number;
  readonly id: string;
  readonly dinoUnit: Float32Array;
  readonly dinoInt8: Int8Array;
  readonly vqGrid: Uint8Array;
  readonly genus?: string;
}

export interface CandidateIndexHelpers {
  readonly dim: number;
  readonly unitSlab: Float32Array;
  readonly int8Slab: Int8Array;
  readonly prebuiltRvq2?: CoarseIndex;
  buildAbq(mode: "abq32" | "abq16"): CoarseIndex;
  buildRvq2(iterations?: number, beamWidth?: number): CoarseIndex;
  scanCoarse(queryUnit: Float32Array, index: CoarseIndex, topM: number): Int32Array;
  openMemoryDb(): {
    run(sql: string): unknown;
    prepare(sql: string): { all(...params: unknown[]): unknown[]; run(...params: unknown[]): unknown };
    transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R;
    close(): void;
  };
}

export interface CandidateBuiltState {
  readonly indexBytes: number;
  readonly data: unknown;
}

export interface CandidateIndexStrategy {
  readonly name: string;
  readonly description?: string;
  build(tokens: readonly StrategyTokenView[], helpers: CandidateIndexHelpers): CandidateBuiltState;
  candidates(
    query: StrategyTokenView,
    state: CandidateBuiltState,
    helpers: CandidateIndexHelpers,
    budget: number,
  ): Int32Array;
  dispose?(state: CandidateBuiltState): void;
}

export interface StrategyEvalMetrics {
  readonly strategyName: string;
  readonly compileMs: number;
  readonly buildMs: number;
  readonly p50LatencyMs: number;
  readonly p99LatencyMs: number;
  readonly avgLatencyMs: number;
  readonly recallAt10Pct: number;
  readonly indexBytes: number;
  readonly paretoScore: number;
}

export type CandidateCompileResult =
  | { readonly ok: true; readonly js: string; readonly compileMs: number }
  | { readonly ok: false; readonly diagnostics: string[]; readonly compileMs: number };

/**
 * Virtual `/virtual/contracts.ts` mounted once inside `baseSnapshot` so every candidate
 * strategy is strictly typechecked against TinyToken's real data contract.
 */
export const STRATEGY_CONTRACTS_SOURCE = `
export type CoarseIndexMode = "abq32" | "abq16" | "rvq2";

export interface CoarseIndex {
  readonly mode: CoarseIndexMode;
  readonly dim: number;
  readonly count: number;
  readonly bytesPerCode: 2 | 4;
  readonly mean: Float32Array;
  readonly codes: Uint8Array;
}

export interface StrategyTokenView {
  readonly idx: number;
  readonly id: string;
  readonly dinoUnit: Float32Array;
  readonly dinoInt8: Int8Array;
  readonly vqGrid: Uint8Array;
  readonly genus?: string;
}

export interface MemorySqlStatement {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

export interface MemorySqlDatabase {
  run(sql: string): unknown;
  prepare(sql: string): MemorySqlStatement;
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R;
  close(): void;
}

export interface CandidateIndexHelpers {
  readonly dim: number;
  readonly unitSlab: Float32Array;
  readonly int8Slab: Int8Array;
  readonly prebuiltRvq2?: CoarseIndex;
  buildAbq(mode: "abq32" | "abq16"): CoarseIndex;
  buildRvq2(iterations?: number, beamWidth?: number): CoarseIndex;
  scanCoarse(queryUnit: Float32Array, index: CoarseIndex, topM: number): Int32Array;
  openMemoryDb(): MemorySqlDatabase;
}

export interface CandidateBuiltState {
  readonly indexBytes: number;
  readonly data: unknown;
}

export interface CandidateIndexStrategy {
  readonly name: string;
  readonly description?: string;
  build(tokens: readonly StrategyTokenView[], helpers: CandidateIndexHelpers): CandidateBuiltState;
  candidates(
    query: StrategyTokenView,
    state: CandidateBuiltState,
    helpers: CandidateIndexHelpers,
    budget: number,
  ): Int32Array;
  dispose?(state: CandidateBuiltState): void;
}
`;

const VIRTUAL_CONTRACTS_PATH = "/virtual/contracts.ts";
const VIRTUAL_CANDIDATE_PATH = "/virtual/candidate.ts";
const VIRTUAL_CANDIDATE_JS_PATH = "/virtual/candidate.js";

const SNAPSHOT_COMPILER_OPTIONS: RawCompilerOptions = {
  strict: true,
  noUncheckedIndexedAccess: true,
  target: ScriptTarget.ESNext,
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
  noEmit: true,
};

// Reject any non-type runtime imports or dynamic eval in candidate strategy code before execution
const DISALLOWED_RUNTIME_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /^\s*import\s+(?!type\b)/m,
    reason: "Only `import type { ... } from \"./contracts\"` is permitted in candidate strategies; use `helpers` for runtime APIs",
  },
  {
    pattern: /\b(require|eval|Function)\s*\(/,
    reason: "Dynamic require/eval/Function calls are forbidden in candidate strategies",
  },
  {
    pattern: /\b(Bun\.write|Bun\.spawn|Bun\.file|process\.exit)\b/,
    reason: "Direct filesystem/process access is forbidden inside candidate strategies",
  },
];

function checkCandidateSafety(sourceCode: string): string[] {
  const violations: string[] = [];
  for (const rule of DISALLOWED_RUNTIME_PATTERNS) {
    if (rule.pattern.test(sourceCode)) {
      violations.push(`SafetyPolicy: ${rule.reason}`);
    }
  }
  return violations;
}

/**
 * Reusable TypeScript 7.1 Snapshot compiler session.
 * Bind with `using compiler = new StrategySnapshotCompiler()` to release the native Go process cleanly.
 */
export class StrategySnapshotCompiler implements Disposable {
  private readonly api: API;
  private readonly base: ReturnType<API["createSnapshot"]>;
  private disposed = false;

  constructor(contractsSource = STRATEGY_CONTRACTS_SOURCE) {
    this.api = new API();
    this.base = this.api.createSnapshot({
      fileSystem: createFileSystemWithLib([[VIRTUAL_CONTRACTS_PATH, contractsSource]]),
      createPrograms: [
        {
          rootFiles: [VIRTUAL_CONTRACTS_PATH],
          compilerOptions: SNAPSHOT_COMPILER_OPTIONS,
        },
      ],
    });
  }

  /**
   * Branches `baseSnapshot` in RAM, validates syntax/types/safety, and returns emitted ESM JS
   * without writing a single byte to disk.
   */
  public compileCandidate(sourceCode: string): CandidateCompileResult {
    if (this.disposed) {
      throw new Error("StrategySnapshotCompiler has been disposed");
    }
    const t0 = Bun.nanoseconds();
    const safetyErrors = checkCandidateSafety(sourceCode);
    if (safetyErrors.length > 0) {
      return {
        ok: false,
        diagnostics: safetyErrors,
        compileMs: Number(((Bun.nanoseconds() - t0) / 1e6).toFixed(2)),
      };
    }

    using branch = this.base.update({
      fileSystem: createFileSystemLayer([[VIRTUAL_CANDIDATE_PATH, sourceCode]]),
      createPrograms: [
        {
          rootFiles: [VIRTUAL_CONTRACTS_PATH, VIRTUAL_CANDIDATE_PATH],
          compilerOptions: SNAPSHOT_COMPILER_OPTIONS,
        },
      ],
    });

    const program = branch.operation.createdPrograms[0];
    if (!program) {
      return {
        ok: false,
        diagnostics: ["Snapshot branch failed to create a TypeScript program"],
        compileMs: Number(((Bun.nanoseconds() - t0) / 1e6).toFixed(2)),
      };
    }

    const syntactic = program.getSyntacticDiagnostics(VIRTUAL_CANDIDATE_PATH);
    const semantic = program.getSemanticDiagnostics(VIRTUAL_CANDIDATE_PATH);
    const allDiags = [...syntactic, ...semantic];
    if (allDiags.length > 0) {
      const formatted = allDiags.map((d) => formatDiagnostics([d], program).trim());
      return {
        ok: false,
        diagnostics: formatted,
        compileMs: Number(((Bun.nanoseconds() - t0) / 1e6).toFixed(2)),
      };
    }

    const emitOut = program.getJavaScriptEmit([VIRTUAL_CANDIDATE_PATH]);
    let jsText = "";
    for (const [name, file] of emitOut.outputFiles) {
      if (name.endsWith("candidate.js")) {
        jsText = file.text;
        break;
      }
    }
    if (!jsText) {
      return {
        ok: false,
        diagnostics: ["TypeScript 7.1 getJavaScriptEmit produced no output for /virtual/candidate.ts"],
        compileMs: Number(((Bun.nanoseconds() - t0) / 1e6).toFixed(2)),
      };
    }

    return {
      ok: true,
      js: jsText,
      compileMs: Number(((Bun.nanoseconds() - t0) / 1e6).toFixed(2)),
    };
  }

  /**
   * Compiles a candidate strategy in RAM, dynamically imports it via a Blob URL in Bun,
   * executes `runner(strategy, compileMs)`, and revokes the Blob URL immediately in `finally`.
   */
  public async withCompiledStrategy<T>(
    sourceCode: string,
    runner: (strategy: CandidateIndexStrategy, compileMs: number) => Promise<T> | T,
  ): Promise<{ ok: true; value: T; compileMs: number } | { ok: false; diagnostics: string[]; compileMs: number }> {
    const compiled = this.compileCandidate(sourceCode);
    if (!compiled.ok) return compiled;

    const blobUrl = URL.createObjectURL(
      new Blob([compiled.js], { type: "application/javascript" }),
    );
    try {
      const mod = (await import(blobUrl)) as { default?: CandidateIndexStrategy };
      const strategy = mod.default;
      if (!strategy || typeof strategy.build !== "function" || typeof strategy.candidates !== "function") {
        return {
          ok: false,
          diagnostics: ["Candidate module must default-export a valid CandidateIndexStrategy object"],
          compileMs: compiled.compileMs,
        };
      }
      const value = await runner(strategy, compiled.compileMs);
      return { ok: true, value, compileMs: compiled.compileMs };
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  }

  public [Symbol.dispose](): void {
    if (this.disposed) return;
    this.disposed = true;
    this.base[Symbol.dispose]();
    this.api[Symbol.dispose]();
  }
}

export function isParetoOptimal(current: StrategyEvalMetrics, all: readonly StrategyEvalMetrics[]): boolean {
  return !all.some(
    (other) =>
      other !== current &&
      other.recallAt10Pct >= current.recallAt10Pct &&
      other.p99LatencyMs <= current.p99LatencyMs &&
      other.indexBytes <= current.indexBytes &&
      (other.recallAt10Pct > current.recallAt10Pct ||
        other.p99LatencyMs < current.p99LatencyMs ||
        other.indexBytes < current.indexBytes),
  );
}

export type { CoarseIndexMode };
