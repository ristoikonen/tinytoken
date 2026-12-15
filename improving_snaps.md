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
### Self-Improvement Loop Mechanics

 1. Seed with Ground Truth: Pre-compute exact top-10 nearest neighbors across a 5,000–10,000 insect token sample once at startup using brute-force distance over the 25KB Uint8Arrays.

 2. Structured Mutation + LLM Synthesis:


 ● Early generations: Mutate discrete parameters (e.g., VQ prefix byte length 1..4, popcount bucket granularity, or WHERE taxon_id =? partition thresholds).

 ● Later generations: Pass the top 3 Pareto-optimal strategies and their

 EvalMetrics into a coding model prompt, asking it to synthesize a new IndexStrategy module (such as multi-probe inverted lists or clade-specific partial indexes) to overcome bottlenecks.

 3. Strict Resource Cleanup: Always revoke Blob URLs and close :memory: SQLite 
 instances in finally blocks so hundreds of iterations run cleanly in a single Bun process.
