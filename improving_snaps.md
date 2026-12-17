# Improving Snaps: TypeScript 7.1 Snapshots &

# Self-Improving Indexing for tinytoken

## 1. Using TypeScript 7.1 Snapshots

To use snapshots in the TypeScript 7.1 Compiler API , initialize a client from
typescript/sync (or typescript/async), create an initial point-in-time state with
api.createSnapshot(), and derive incremental states via snapshot.update().

## Setup

 Install the TypeScript 7.1 Release Candidate:

```
bun add -d typescript@rc
```
## Basic Snapshot Workflow

TypeScript 7.1 relies on Explicit Resource Management (using) to manage native compiler
memory across snapshot states:

```
import { API } from "typescript/sync";
import { createFileSystemWithLib, createFileSystemLayer } from "typescript/fs";
// 1. Initialize the native compiler client
using api = new API();
// 2. Create the initial snapshot with an in-memory virtual filesystem
using before = api.createSnapshot({
fileSystem: createFileSystemWithLib([
["src/index.ts", "export const count: number = 'invalid';"]
]),
createPrograms: [
{
rootFiles: ["src/index.ts"],
compilerOptions: { strict: true, noEmit: true }
}
]
});
```

```
const initialProgram = before.operation.createdPrograms[ 0 ];
console.log("Before diagnostics:",
initialProgram.getSemanticDiagnostics().length); // 1
// 3. Derive a new snapshot by layering only the modified file(s)
using after = before.update({
fileSystem: createFileSystemLayer([
["src/index.ts", "export const count: number = 42;"]
])
});
const updatedProgram = after.operation.createdPrograms[ 0 ];
console.log("After diagnostics:", updatedProgram.getSemanticDiagnostics().length);
// 0
```
### Key Mechanics

 ● Entry Points. Import API from typescript/sync for synchronous execution or

 typescript/async for Promise-based workflows.

 ● Virtual Filesystems (typescript/fs). Use createFileSystemWithLib() to

 mount standard TypeScript library declarations in memory without touching disk, and

 createFileSystemLayer() to apply lightweight diffs during updates.

 ● Memory Disposal. Always bind api and every snapshot with using (or explicitly call

 [Symbol.dispose]()) so the underlying native compiler state is freed. Keep a

 reference to the active snapshot until you finish calling .update() on it, as disposing

 a snapshot prematurely invalidates its cached files.

## 2. Using Snapshots with tinytoken & Benefits for Optional

## Indexing

 Using TypeScript 7.1 Snapshots with tinytoken lets you rapidly evolve, type-check, and

 benchmark optional indexing strategies (such as secondary bit-masks, taxonomic clade

 routing, or multi-probe VQ fallbacks) in memory without disk I/O or full compiler restarts.

### Prototyping Optional Indexing Strategies

 In tinytoken, finding the right indexing balance between speed and recall for discrete VQ
 codebooks (25KB vectors from DINOv3 ViT-S) requires testing how optional index columns or
 inverted posting structures behave against your SQLite schema.

 Using snapshot.update(), you can fork a base compiler state to validate synthesized
 indexing modules against your core types in milliseconds:

```
import { API } from "typescript/sync";
import { createFileSystemWithLib, createFileSystemLayer } from "typescript/fs";
using api = new API();
// 1. Base snapshot: core tinytoken types & SQLite schema interfaces
using base = api.createSnapshot({
fileSystem: createFileSystemWithLib([
["src/types.ts", `
export interface TinyToken { id: number; vqCodes: Uint8Array; taxonId:
number; }
export interface IndexStrategy {
name: string;
buildClause(token: TinyToken): { sql: string; params: unknown[] };
}
`]
]),
createPrograms: [{
rootFiles: ["src/types.ts"],
compilerOptions: { strict: true, target: "ESNext", moduleResolution: "bundler"
}
}]
});
// 2. Fork A: Test optional hierarchical taxon + coarse VQ prefix index
using coarsePrefixBranch = base.update({
fileSystem: createFileSystemLayer([
["src/strategy_coarse.ts", `
import type { TinyToken, IndexStrategy } from "./types";
export const coarseIndex: IndexStrategy = {
name: "taxon_vq_prefix",
buildClause: (t) => ({
sql: "SELECT id FROM vq_index WHERE taxon_id =? AND vq_head = ?",
params: [t.taxonId, (t.vqCodes[0] << 8) | t.vqCodes[1]]
})
};
`]
]),
createPrograms: [{
rootFiles: ["src/types.ts", "src/strategy_coarse.ts"],
compilerOptions: { strict: true, noEmit: true }
}]
});
```

```
// 3. Fork B: Test optional Hamming-bucket / bit-sliced inverted index
using bitSliceBranch = base.update({
fileSystem: createFileSystemLayer([
["src/strategy_bitslice.ts", `
import type { TinyToken, IndexStrategy } from "./types";
export const bitSliceIndex: IndexStrategy = {
name: "popcount_band",
buildClause: (t) => ({
sql: "SELECT id FROM vq_bands WHERE band_0 =? OR band_1 = ?",
params: [t.vqCodes[0] & 0b11110000, t.vqCodes[1] & 0b11110000]
})
};
`]
]),
createPrograms: [{
rootFiles: ["src/types.ts", "src/strategy_bitslice.ts"],
compilerOptions: { strict: true, noEmit: true }
}]
});
console.log("Coarse strategy valid:",
coarsePrefixBranch.operation.createdPrograms[ 0 ].getSemanticDiagnostics().length
=== 0 );
console.log("BitSlice strategy valid:",
bitSliceBranch.operation.createdPrograms[ 0 ].getSemanticDiagnostics().length ===
0 );
```
### Key Benefits for Finding Optional Indexing

 #### How It Applies to tinytoken Indexing

 Zero-Copy Speculative Branching You can branch a single parsed base snapshot
 into dozens of candidate indexing strategies  (e.g., testing 2-byte vs. 4-byte VQ prefix keys or  optional taxonomic filters) without re-parsing lib.d.ts, bun-types, or your core VQ
 codebook definitions.

 Compile-Time Guardrails for Generated
 SQL/Code

 When an automated search loop or LLM  proposes optional index tables (like sparse inverted lists for rare insect clades), Snapshots catch schema/type mismatches immediately before Bun executes queries against :memory: SQLite.


 #### Benefit How It Applies to tinytoken Indexing

 In-Memory Transpilation for Live

 Benchmarks

 By setting noEmit: false on a passing  snapshot fork, you can extract emitted JS  directly from memory and dynamically import/evaluate the candidate index against real DINOv3 insect vectors in Bun—eliminating disk writes.

 #### Deterministic Isolation 
 
 Because each using block automatically frees its native Go-backed compiler state upon exit,running a genetic or grid search over hundreds of optional index permutations won't leak  memory or pollute your bun-app workspace.

### Practical Pattern: Filter-Then-Benchmark Loop

 To find optimal optional indexes automatically in Bun:

 1. Keep base alive outside your search loop with all shared tinytoken types and bun:sqlite  wrappers.

 2. Generate candidate index layers inside the loop using using candidate = base.update(...).

 3. Gate on diagnostics: Discard candidates with non-empty getSemanticDiagnostics().

 4. Emit & benchmark in Bun: For valid candidates, emit JS in memory, run recall@k and 
 latency benchmarks on an in-memory bun:sqlite DB populated with your 25KB codebook, and persist only the winning strategy to disk.

## 3. Plan & Implementation for Self-Improving Indexing Strategies

 To build a self-improving indexing pipeline for tinytoken , pair TypeScript 7.1 Snapshots (for

 zero-disk type-checking and in-memory JS transpilation) with Bun’s bun:sqlite :memory:

 databases and Blob URL dynamic imports (for live execution against your DINOv3 insect  vectors).

### System Architecture & Folder Structure

 Keep your base schemas, vector datasets, and evolutionary search loop decoupled so each 
 candidate strategy runs in total isolation:


```ts

tinytoken-optimizer/
├── src/
│ ├── contracts.ts # Shared interfaces (IndexStrategy, EvalMetrics,
TinyToken)
│ ├── dataset.ts # Loads real DINOv3 ViT-S 25KB insect tokens +
ground-truth pairs
│ ├── harness.ts # In-memory bun:sqlite runner (measures Recall@K,
P99 latency, DB size)
│ ├── proposer.ts # Generates candidate TS strategy code (LLM or
AST/parameter mutator)
│ └── loop.ts # Main TS 7.1 Snapshot + Blob URL dynamic evaluation
orchestrator
└── winners/ # Persisted .ts strategies that beat the Pareto
frontier
```
### Core Contracts (src/contracts.ts)

Every generated indexing strategy must implement this contract so the TypeScript 7.1 snapshot can verify it before Bun executes any SQL:

```ts
export interface TinyToken {
id: number;
taxonId: number;
vqCodes: Uint8Array; // 25KB discrete VQ codes from DINOv3 ViT-S
}
export interface IndexStrategy {
name: string;
/** DDL statements to create optional auxiliary tables or indexes */
setupDDL: string[];
/** Extracts optional index keys from a 25KB token during ingestion */
extractKeys(token: TinyToken): Record<string, string | number | Uint8Array>;
/** Parameterized SQL returning candidate token IDs for re-ranking */
querySQL: string;
buildQueryParams(query: TinyToken): Record<string, string | number |
Uint8Array>;
}
export interface EvalMetrics {
strategyName: string;
recallAt10: number;
p99LatencyMs: number;
indexBytes: number;
score: number;
}
```



### Snapshot -> In-Memory Emit -> Dynamic Import (src/loop.ts)

 TypeScript 7.1 allows you to emit JavaScript directly in memory via program.emit(). In Bun, 
 converting that emitted JS string into a Blob URL (URL.createObjectURL) lets you await import(url) natively without touching the filesystem or leaving modules cached in memory once revoked:

```ts
import { API } from "typescript/sync";
import { createFileSystemWithLib, createFileSystemLayer } from "typescript/fs";
import type { IndexStrategy, TinyToken, EvalMetrics } from "./contracts";
import { evaluateStrategy } from "./harness";
import { proposeNextCandidate } from "./proposer";
const contractsSource = await Bun.file("src/contracts.ts").text();
export async function runEvolutionLoop(
dataset: TinyToken[],
groundTruth: Map<number, Set<number>>,
iterations = 50
) {
using api = new API();
// 1. Parse base contracts & lib.d.ts ONCE
using baseSnapshot = api.createSnapshot({
fileSystem: createFileSystemWithLib([["src/contracts.ts", contractsSource]]),
createPrograms: [{
rootFiles: ["src/contracts.ts"],
compilerOptions: { strict: true, target: "ESNext", module: "ESNext" }
}]
});
let history: EvalMetrics[] = [];
for (let i = 0 ; i < iterations; i++) {
// 2. Generate candidate TypeScript code (e.g., testing 2-byte vs 4-byte VQ
prefix + taxon partitions)
const candidateCode = await proposeNextCandidate(history);
// 3. Branch snapshot in memory & compile with noEmit: false
using branch = baseSnapshot.update({
fileSystem: createFileSystemLayer([["src/candidate.ts", candidateCode]]),
createPrograms: [{
rootFiles: ["src/contracts.ts", "src/candidate.ts"],
compilerOptions: { strict: true, target: "ESNext", module: "ESNext",
noEmit: false }
}] });
```

```ts

const program = branch.operation.createdPrograms[ 0 ];
const diagnostics = program.getSemanticDiagnostics();
if (diagnostics.length > 0 ) {
// Feed compiler errors back to the proposer on the next iteration
continue;
}
// 4. Capture emitted JS in memory without writing to disk
let emittedJs = "";
program.emit(undefined, (fileName, text) => {
if (fileName.endsWith("candidate.js")) emittedJs = text;
});
// 5. Dynamically import in Bun via Blob URL and clean up immediately
const blobUrl = URL.createObjectURL(new Blob([emittedJs], { type:
"application/javascript" }));
try {
const mod = await import(blobUrl);
const strategy: IndexStrategy = mod.default;
// 6. Benchmark against real DINOv3 insect vectors in :memory: SQLite
const metrics = evaluateStrategy(strategy, dataset, groundTruth);
history.push(metrics);
if (isNewParetoBest(metrics, history)) {
await Bun.write(`winners/${strategy.name}.ts`, candidateCode);
}
} finally {
URL.revokeObjectURL(blobUrl);
}
}
}
function isNewParetoBest(current: EvalMetrics, all: EvalMetrics[]): boolean {
return !all.some(
(other) =>
other !== current &&
other.recallAt10 >= current.recallAt10 &&
other.p99LatencyMs <= current.p99LatencyMs &&
other.indexBytes <= current.indexBytes
);
}

```


### In-Memory Evaluation Harness (src/harness.ts)

 The harness creates a fresh bun:sqlite :memory: database for every candidate, builds the 
 candidate's optional indexes over your real DINOv3 vectors, and scores candidate retrieval  before exact Hamming/L2 re-ranking:

```ts
import { Database } from "bun:sqlite";
import type { IndexStrategy, TinyToken, EvalMetrics } from "./contracts";
export function evaluateStrategy(
strategy: IndexStrategy,
tokens: TinyToken[],
groundTruth: Map<number, Set<number>>
): EvalMetrics {
const db = new Database(":memory:");
try {
// Base table holding the 25KB VQ blobs
db.run("CREATE TABLE tokens (id INTEGER PRIMARY KEY, taxon_id INTEGER, vq
BLOB)");
// Apply candidate's optional DDL (e.g., partial indexes, prefix columns,
inverted posting tables)
for (const ddl of strategy.setupDDL) {
db.run(ddl);
}
// Ingest dataset using candidate's key extractor
const insertToken = db.prepare("INSERT INTO tokens (id, taxon_id, vq) VALUES
(?, ?, ?)");
const sampleKeys = strategy.extractKeys(tokens[ 0 ]);
const keyCols = Object.keys(sampleKeys);
const insertIdx = keyCols.length
? db.prepare(`INSERT INTO opt_index (token_id, ${keyCols.join(",")}) VALUES
($id, ${keyCols.map((k) => `$${k}`).join(",")})`)
: null;
db.transaction(() => {
for (const t of tokens) {
insertToken.run(t.id, t.taxonId, t.vqCodes);
if (insertIdx) {
const keys = strategy.extractKeys(t);
const prefixed: Record<string, any> = { $id: t.id };
for (const k of keyCols) prefixed[`$${k}`] = keys[k];
insertIdx.run(prefixed);
}
}
})();
```

```ts
// Measure query latency & Recall@10 across validation queries
const queryStmt = db.prepare(strategy.querySQL);
const latencies: number[] = [];
let totalRecall = 0 ;
for (const [queryId, expectedNeighbors] of groundTruth) {
const qToken = tokens[queryId];
const params = strategy.buildQueryParams(qToken);
const t0 = Bun.nanoseconds();
const candidates = queryStmt.all(params) as { id: number }[];
// Exact re-ranking over candidate shortlist goes here
const elapsedMs = (Bun.nanoseconds() - t0) / 1_000_000;
latencies.push(elapsedMs);
const hits = candidates.slice( 0 , 10 ).filter((c) =>
expectedNeighbors.has(c.id)).length;
totalRecall += hits / expectedNeighbors.size;
}
latencies.sort((a, b) => a - b);
const p99LatencyMs = latencies[Math.floor(latencies.length * 0. 99 )] ?? 0 ;
const recallAt10 = totalRecall / groundTruth.size;
const indexBytes = (db.query("SELECT page_count * page_size as size FROM
pragma_page_count(), pragma_page_size()").get() as { size: number }).size;
return {
strategyName: strategy.name,
recallAt10,
p99LatencyMs,
indexBytes,
score: recallAt10 * 100 - p99LatencyMs * 2 - indexBytes / 1_048_576,
};
} finally {
db.close();
}
}
```
## Zero-Disk Execution Pipeline (Per Candidate)

1. Boot ONCE (outside loop):
   - Load archive embeddings + compute exact Top-10 ground truth (25–100 queries)
   - `using api = new API()`
   - `using base = api.createSnapshot({ fileSystem: createFileSystemWithLib([["/virtual/contracts.ts", contractsSrc]]), ... })`

2. For each candidate strategy string (in RAM, 0 disk writes):
   - `using branch = base.update({ fileSystem: createFileSystemLayer([["/virtual/candidate.ts", code]]), ... })`
   - Gate on `program.getSyntacticDiagnostics()` + `program.getSemanticDiagnostics()`
     → If diagnostics > 0: reject immediately & return structured error strings (no execution)
   - Extract JS in memory via `program.getJavaScriptEmit(["/virtual/candidate.ts"])`
   - Load via `const url = URL.createObjectURL(new Blob([js], { type: "application/javascript" }))`
   - `try { const mod = await import(url); evaluate(mod.default); } finally { URL.revokeObjectURL(url); }`
   - Exiting the `using branch` block frees the native Go compiler snapshot automatically.

3. Persist ONLY explicit winners (optional `--save-winners` flag):
   - Write Pareto-optimal strategies (Recall@10 vs p99 ms vs index bytes) only when requested.

### Self-Improvement Loop Mechanics

 1. Seed with Ground Truth: Pre-compute exact top-10 nearest neighbors across a 5,000–10,000 insect token sample once at startup using brute-force distance over the 25KB Uint8Arrays.

 2. Structured Mutation + LLM Synthesis:


 ● Early generations: Mutate discrete parameters (e.g., VQ prefix byte length 1..4, popcount bucket granularity, or WHERE taxon_id =? partition thresholds).

 ● Later generations: Pass the top 3 Pareto-optimal strategies and their

 EvalMetrics into a coding model prompt, asking it to synthesize a new IndexStrategy module (such as multi-probe inverted lists or clade-specific partial indexes) to overcome bottlenecks.

 3. Strict Resource Cleanup: Always revoke Blob URLs and close :memory: SQLite 
 instances in finally blocks so hundreds of iterations run cleanly in a single Bun process.

---

## 4. Implemented Plan, Real TS 7.1.1-rc API Lessons & Live 10k Findings

### 4.1 Sparse 3-File Architecture (Zero Disk Writes)
Implemented on **Bun 1.4.2 + TypeScript `7.1.1-rc`** with zero Node `fs` usage and zero temporary files:

1. **`utils/strategySnapshot.ts`** (`StrategySnapshotCompiler implements Disposable`):
   - Boots one native `API` + base `Snapshot` containing `/virtual/contracts.ts` (`StrategyTokenView`, `CandidateIndexHelpers`, `CandidateBuiltState`, `CandidateIndexStrategy`, `StrategyEvalMetrics`).
   - Each candidate forks the base snapshot via `base.update({ fileSystem: createFileSystemLayer([["/virtual/candidate.ts", code]]) })` (`using branch`), enforcing `strict: true` and `noUncheckedIndexedAccess: true`.
   - Enforces a lightweight **Safety Policy** before execution (blocks runtime `import`/`require`, `eval`, `Function`, `Bun.write`, `Bun.spawn`, `fetch`, `process.exit`).
   - Emits JS strictly in RAM via `program.getJavaScriptEmit(["/virtual/candidate.ts"])`, executes via `URL.createObjectURL(new Blob([js], { type: "application/javascript" }))` + dynamic `import(blobUrl)`, and always revokes the Blob URL in `finally`.
2. **`scripts/evalStrategies.ts`** (`bun run eval:strategies`):
   - Loads real 384-byte `Int8Array` DINOv3 embeddings from `./data/archives/au_insects_10000.zip` (plus prebuilt `.rvq2.idx` sidecar if present).
   - Computes exact Top-10 brute-force ground truth once (`40` evenly spaced queries) and benchmarks candidate strategies in RAM, reporting TS 7.1 snapshot compile time, build time, avg/p99 query latency, index RAM, Recall@10, and Pareto frontier (`isParetoOptimal()`).
   - Supports optional `--save-winners <path>` to persist only Pareto-optimal winners on demand.
3. **`tests/strategySnapshot.test.ts`**:
   - Verifies type-error rejection (`TS2322`), safety-policy blocking (`node:fs` import), and zero-disk compile + `:memory:` SQLite execution + `using` disposal.

### 4.2 Real `typescript@7.1.1-rc` API Lessons (Learned the Hard Way)
The early draft snippets above differed from the actual `typescript@7.1.1-rc` Go/N-API surface in `node_modules/typescript/dist/api/sync/`:

| Draft Assumption | Real `typescript@7.1.1-rc` Behavior | Fix Applied |
| :--- | :--- | :--- |
| `compilerOptions: { target: "ESNext", module: "ESNext" }` | **Panics Go runtime**: `interface conversion: interface {} is string, not float64` in `floatOrInt32ToFlag`. | Import & pass numeric enums from `"typescript/sync"`: `ScriptTarget.ESNext`, `ModuleKind.ESNext`, `ModuleResolutionKind.Bundler`. |
| `program.emit(undefined, writeFileCallback)` | Does not exist (`program.emit()` writes to host/layer FS). | Call `program.getJavaScriptEmit(["/virtual/candidate.ts"])` — works even when `noEmit: true` and returns JS strings in memory. |
| `emitOut.outputFiles.get("/virtual/candidate.js")` | Strict TS error `TS2345`: `outputFiles` is `Map<RootedFilePath, EmitOutputFile>` (branded key type). | Iterate `for (const [name, file] of emitOut.outputFiles)` and match `name.endsWith("candidate.js")`. |
| `diag.messageText` | Diagnostics expose `.text`, `.code`, `.startPosition` instead. | Use `formatDiagnostics([d], program)` for rich messages, falling back to `TS${d.code}: ${d.text}`. |
| `bun add -d typescript@7.1.1-rc` | Updated `peerDependencies` if a peer entry existed, leaving TS 5.x active. | Pin `"typescript": "7.1.1-rc"` in `devDependencies`, run `bun install`, and set `"typescript.tsdk": "node_modules/typescript/lib"` in `.vscode/settings.json`. |

### 4.3 Live 10,000-Insect Pareto Benchmark (`au_insects_10000.zip`)
Command: `bun run eval:strategies` (10,000 real Australian insect DINOv3 tokens, 40 exact Top-10 queries, exact brute-force baseline = **14.16 ms avg**):

| Strategy | TS 7.1 Snap | Build | Avg Query | p99 Query | Index RAM | Recall@10 | Pareto |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| `rvq2_budget_250` | 7.3 ms | 0.0 ms | 1.24 ms | 5.62 ms | 19.5 KB | **90.3%** | |
| `rvq2_budget_400` | 4.3 ms | 0.0 ms | 1.56 ms | 3.37 ms | 19.5 KB | **94.3%** | |
| `rvq2_budget_600` | 4.2 ms | 0.0 ms | 2.31 ms | 3.19 ms | 19.5 KB | **96.8%** | ★ |
| `rvq2_budget_800` | 8.7 ms | 0.0 ms | 3.38 ms | 6.25 ms | 19.5 KB | **97.8%** | ★ |
| `sqlite_rvq2_byte0_single_bucket` | 6.1 ms | 11.9 ms | 0.17 ms | 1.03 ms | 156.3 KB | **52.5%** | ★ |
| `abq64_zero_train_8B` | 7.7 ms | 978.4 ms | 1.50 ms | 5.75 ms | 78.1 KB | **88.0%** | |
| `rvq2_400_plus_abq32_union` | 5.5 ms | 382.0 ms | 2.21 ms | 7.59 ms | 58.6 KB | **95.0%** | |

### 4.4 Key Empirical Takeaways
1. **TS 7.1.1-rc Snapshots are ~4–9 ms per candidate in RAM**: Forking `base.update()` + full strict typecheck + `getJavaScriptEmit()` takes **4.2–8.7 ms** per strategy with **0 disk writes** — fast enough to evaluate hundreds of generated strategies per minute.
2. **Pure 2-byte `rvq2` with budget 600 beats hybrid `rvq2 + abq32` everywhere**: `rvq2_budget_600` achieves **96.8% Recall@10** in **19.5 KB RAM** (`2.31 ms avg / 3.19 ms p99`, 6.1× faster than exact), strictly dominating `rvq2_400_plus_abq32_union` (`95.0%` R@10, `58.6 KB` RAM, `7.59 ms p99`). Widening the shortlist budget beats carrying a second 4-byte bitpack index.
3. **Single-bucket SQLite B-tree proves the Voronoi boundary cliff**: `sqlite_rvq2_byte0_single_bucket` runs in `0.17 ms avg`, but drops to **52.5% Recall@10** because true nearest neighbors straddle Voronoi boundaries. Multi-probe or full-LUT ADC scoring across all 256 centroids is mandatory for high recall.
4. **Zero-training `abq64` (8 B/token) is a strong fallback**: When an archive has no `.rvq2.idx` sidecar yet, 8-byte centered ABQ hits **88.0% Recall@10** at `1.50 ms avg` in `78.1 KB` RAM (vs 62.8% for 4-byte `abq32`), while trained 2-byte `rvq2` remains the clear winner at **4× smaller RAM** and **+9% higher recall**.
5. **Next Experiment Ideas**:
   - Test **multi-probe SQLite inverted posting lists** (top-`M` nearest `byte0` buckets where `M ∈ {4, 8, 12}`) to measure whether SQLite can match `rvq2` LUT speed at 100k–1M scale without scanning all `N` codes.
   - Evaluate whether bumping default `rvq2` shortlist budget from `400 → 600` in `utils/zipEngine.ts` should be made configurable via `APP_COARSE_SHORTLIST_BUDGET`.

