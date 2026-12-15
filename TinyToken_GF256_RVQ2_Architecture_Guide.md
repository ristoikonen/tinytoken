# TinyToken: 2-Byte / 4-Byte Coarse Indexing & GF(2⁸) Transport Architecture Guide

**Version:** 2.1 (Aligned with TinyToken `utils/coarseIndex.ts`, `utils/galois.ts`, `utils/zipEngine.ts`, and `au_insects.sqlite`)  
**Target Domain:** Australian Insect Recognition & Bandwidth-Resilient Field Search  
**Runtime & Stack:** Pure Bun, TypeScript, `bun:sqlite`, Meta DINOv3 ViT-S/16 (`Int8[384]`), 16×16 VQ Grid (`256 B`), Galois Field $\text{GF}(2^8)$

---

## Table of Contents

1. [Executive Summary & Separation of Concerns](#1-executive-summary--separation-of-concerns)
2. [Mathematical Foundations: Mean Centering, Normalization & Gain-Shape VQ](#2-mathematical-foundations-mean-centering-normalization--gain-shape-vq)
3. [Network Resilience, Reed-Solomon & Unequal Error Protection (UEP)](#3-network-resilience-reed-solomon--unequal-error-protection-uep)
4. [Coarse Index Formats: `abq32` (4 B), `abq16` (2 B), and `rvq2` (2 B)](#4-coarse-index-formats-abq32-4-b-abq16-2-b-and-rvq2-2-b)
5. [Space vs. Speed vs. Recall (Empirical 100k Bun Benchmarks)](#5-space-vs-speed-vs-recall-empirical-100k-bun-benchmarks)
6. [Training & Initializing the RVQ-2 Codebooks ($C_0$ and $C_1$)](#6-training--initializing-the-rvq-2-codebooks-c0-and-c1)
7. [Real TinyToken Codebase Architecture & Schemas](#7-real-tinytoken-codebase-architecture--schemas)
   - [7.1 Actual Entomology SQLite Schema (`scripts/au_insects.sqlite`)](#71-actual-entomology-sqlite-schema-scriptsau_insectssqlite)
   - [7.2 Two-Stage Coarse Prune + Exact Re-Rank (`utils/coarseIndex.ts` + `utils/zipEngine.ts`)](#72-two-stage-coarse-prune--exact-re-rank-utilscoarseindexts--utilszipenginets)
   - [7.3 Binary Sidecar Format (`.idx`) & Live `.env` Controls](#73-binary-sidecar-format-idx--live-env-controls)
   - [7.4 GF(2⁸) Reed-Solomon Transport & UEP Layer (`utils/galois.ts`)](#74-gf28-reed-solomon-transport--uep-layer-utilsgaloists)
8. [Entomology Pipeline Best Practices (Australian Insect Datasets)](#8-entomology-pipeline-best-practices-australian-insect-datasets)

---

## 1. Executive Summary & Separation of Concerns

**TinyToken** is a compact, self-attesting binary container (`< 25 KB` per asset) and high-speed visual search engine designed for edge capture and taxonomic retrieval across Australian insect datasets (*iNaturalist* and *Atlas of Living Australia*).

A critical architectural invariant in TinyToken is **strictly separating three layers** rather than conflating them:

1. **Immutable Self-Attesting Token Layer (`< 25 KB` `.token` / `512 B` NanoToken):** Stores the full **384-byte `Int8` DINOv3 ViT-S/16** `[CLS]` vector, **256-byte `16×16` VQ spatial color grid**, bounded WebP/AVIF preview (`≤ 16 KB`), QuickLZ metadata, 4-leaf SHA-256 Merkle root, Ed25519 signature, and 64-byte GF(2⁸) Reed-Solomon parity.
2. **Dense L2-Resident Coarse Index Layer (`utils/coarseIndex.ts`, `2 B` or `4 B` per image):** Compresses normalized 384-dim DINOv3 embeddings into an ultra-dense in-RAM (or `.idx` sidecar) slab for **2–4 ms** candidate pruning across 100,000+ insects, followed by **exact `Int8[384]` + `256 B` VQ re-ranking** on the top 300–500 shortlist.
3. **GF(2⁸) Reed-Solomon Transport & Storage Protection (`utils/galois.ts`):** Operates on raw bytes (`0..255`) as finite-field symbols for burst-erasure recovery and integrity healing. **Note:** $\text{GF}(2^8)$ algebra (`XOR` / `MUL_TABLE`) is used strictly for error-correcting parity and homomorphic masking — **never** for computing visual similarity between VQ/RVQ centroid IDs.

### Key Architectural Advantages

* **Extreme Index Density:** At 2 bytes/image (`abq16` or `rvq2`), **100,000 insect embeddings occupy only 200 KB in RAM** (L2-cache resident; a 25 KB slice holds 12,800 coarse codes).
* **Zero Boundary Cliff:** Unlike naive SQLite `WHERE byte0 = ?` single-bucket lookups, TinyToken evaluates **Asymmetric Distance Computation (ADC)** across the full coarse slab in RAM, so queries near cluster boundaries never miss true nearest neighbors.
* **Exact Top-K Precision:** Because the full 384-byte `Int8` DINOv3 vector and 256-byte VQ grid remain intact inside every token, Stage 2 re-ranking preserves full species-level discrimination (`99.0%–100.0%` Recall@10).
* **Native Byte Alignment for FEC:** Every 2-byte or 4-byte coarse code consists of standard 8-bit bytes (`Uint8Array`), passing directly into `RS(255, k)` encoders over $\text{GF}(2^8)$ without bit-packing.

---

## 2. Mathematical Foundations: Mean Centering, Normalization & Gain-Shape VQ

### 2.1 Mean Centering (Mandatory) & Hypersphere Normalization

Outdoor insect photography in Australia experiences extreme illumination variance (eucalyptus canopy glare vs. deep bark shade), and self-supervised Vision Transformer embeddings like **DINOv3 ViT-S/16 `[CLS]`** exhibit strong **anisotropy** — vectors cluster inside a narrow cone around a large non-zero dataset mean $\boldsymbol{\mu}$.

Given a raw DINOv3 embedding $\mathbf{x} \in \mathbb{R}^{384}$ (or dequantized `Int8[384]`):

1. **Unit Normalization (Gain Extraction):** Remove global magnitude $g = \|\mathbf{x}\|_2$:
   $$\mathbf{u} = \frac{\mathbf{x}}{\|\mathbf{x}\|_2 + \epsilon}, \quad \|\mathbf{u}\|_2 = 1$$
2. **Dataset Mean Centering (Required Before Quantization):** Subtract the corpus mean $\boldsymbol{\mu} = \frac{1}{N}\sum_{n=1}^{N} \mathbf{u}_n$ to spread vectors isotropically around the origin:
   $$\tilde{\mathbf{u}} = \mathbf{u} - \boldsymbol{\mu}$$

> **Why mean centering is mandatory, not optional:** Without subtracting $\boldsymbol{\mu}$, ABQ hyperplanes waste most of their bits separating empty space, and RVQ-2 centroids collapse into one narrow sector of the hypersphere. In [`utils/coarseIndex.ts`](utils/coarseIndex.ts), `mean` (`Float32Array(384)`) is always computed at index build time, persisted in the `.idx` header, and subtracted from every query vector at search time.

### 2.2 Galois Field $\text{GF}(2^8)$ Arithmetic (Coding Layer Only)

In [`utils/galois.ts`](utils/galois.ts), TinyToken implements $\text{GF}(2^8)$ over the Reed-Solomon primitive polynomial:

$$P(x) = x^8 + x^4 + x^3 + x^2 + 1 \quad (\texttt{0x11d})$$

* **Addition ($a \oplus b$):** Bitwise `XOR`. Every element is its own additive inverse ($a \oplus a = 0$).
* **Multiplication ($a \otimes b$):** Precomputed **64 KB 2D lookup table** (`MUL_TABLE[(a << 8) | b]`) — zero branching, single L1-cache lookup.
* **Inversion ($a^{-1}$):** Precomputed 256-byte `INV_TABLE[a]` for $O(1)$ division and error-locator polynomial normalization during Reed-Solomon decoding.

---

## 3. Network Resilience, Reed-Solomon & Unequal Error Protection (UEP)

### 3.1 Field Network Loss Patterns

In rural Australian wireless deployments (LoRa, satellite links, weak cellular, or UDP telemetry), data loss typically manifests as **bursts and packet erasures** rather than isolated bit flips:

* **All-or-Nothing Packet Drops:** A single corrupted bit fails link-layer CRC and drops an entire packet of consecutive bytes.
* **Fading Channels:** Signal fades corrupt contiguous multi-byte runs.

### 3.2 Symbol-Level Burst Absorption

* Each byte in a token or coarse code slab is a native $\text{GF}(2^8)$ symbol: up to 8 consecutive corrupted bits within one byte count as **1 symbol error**, not 8 bit errors.
* TinyToken's binary header already includes **64 bytes of 3-lane GF(2⁸) Reed-Solomon parity** (`RS_PARITY_OFFSET = 640`, lanes `[22 B, 21 B, 21 B]`) protecting Section I (`0..639`).
* For bulk coarse-code transport over lossy links, a systematic `RS(255, 223)` block protects 223 payload bytes (~111 two-byte codes) with 32 parity bytes, recovering up to **16 unknown symbol errors or 32 known erasures** per block.

### 3.3 Unequal Error Protection (UEP) for RVQ-2 Streams

In a 2-byte RVQ-2 layout (`[byte0, byte1]`):

* Losing `byte1` (fine residual) degrades retrieval back to the coarse `C0[byte0]` centroid (genus / morpho-group level).
* Losing `byte0` (coarse centroid) destroys the primary semantic anchor.

**Transport Design Rule:**
1. Split batches into a high-priority `coarsePlane` (`byte0` with heavier RS parity) and a standard-priority `residualPlane` (`byte1`).
2. **Explicit Degraded-Mode Flag (Critical):** If `residualPlane` is lost in a burst drop, **never** silently substitute `byte1 = 0` (which is indistinguishable from a valid `byte1 === 0` code). Instead, attach a `coarseOnly: boolean` flag (or per-token bitmask) so the receiver scores strictly against `C0[byte0]` (`A[b0]`) without corrupting distances with `C1[0]`.

---

## 4. Coarse Index Formats: `abq32` (4 B), `abq16` (2 B), and `rvq2` (2 B)

TinyToken's [`utils/coarseIndex.ts`](utils/coarseIndex.ts) supports **three** normalized coarse index modes over unit-normalized, mean-centered 384-dim DINOv3 vectors:

### 4.1 `abq32` (4 B/vec) & `abq16` (2 B/vec) — Zero-Training Centered Asymmetric Binary Quantization

* Projects each centered vector $\tilde{\mathbf{u}}$ onto a deterministic row-orthonormal projection matrix $R \in \mathbb{R}^{B \times 384}$ ($B = 32$ or $B = 16$, generated via Modified Gram-Schmidt) and packs signs into 4 bytes (`abq32`) or 2 bytes (`abq16`).
* **Asymmetric Query Scoring:** The query $\tilde{\mathbf{q}}$ is **never** binarized. Its continuous projections $p = R\tilde{\mathbf{q}}$ populate a tiny L1-resident byte lookup table (`4 KB` for `abq32`, `2 KB` for `abq16`), scoring each database vector in 2–4 table additions.
* **Best For:** Instant boot with **zero K-Means training** (active live today in [`utils/zipEngine.ts`](utils/zipEngine.ts)).

### 4.2 `rvq2` (2 B/vec) — Beam-4 Residual Vector Quantization + Cross-Term ADC

```
 15             8 7              0
+----------------+----------------+
|  byte0 (0..255)|  byte1 (0..255)|
| Coarse C0[b0]  | Residual C1[b1]|
+----------------+----------------+
```

1. **Joint Beam-4 Encoding (Replaces Greedy Encoding):** Rather than locking into the single nearest `C0[b0]` greedily, TinyToken keeps the **top-4 coarse candidates** in $C_0$, computes each residual $\mathbf{r}_k = \tilde{\mathbf{u}} - C_0[i_k]$, finds the best $C_1[j_k]$, and picks the `(b0, b1)` pair minimizing total reconstruction error $\|\tilde{\mathbf{u}} - (C_0[b_0] + C_1[b_1])\|_2^2$.
2. **Exact Babenko–Lempitsky Cross-Term ADC (Replaces Symmetric `c1DistMatrix` & Single-Bucket SQLite Lookup):**
   For any query $\tilde{\mathbf{q}}$, the exact squared Euclidean distance to every possible 16-bit code `(i, j)` decomposes as:
   $$\|\tilde{\mathbf{q}} - (C_0[i] + C_1[j])\|_2^2 = \|\tilde{\mathbf{q}}\|_2^2 + \underbrace{\big(\|C_0[i]\|_2^2 - 2\tilde{\mathbf{q}}\cdot C_0[i]\big)}_{A[i]} + \underbrace{\big(\|C_1[j]\|_2^2 - 2\tilde{\mathbf{q}}\cdot C_1[j]\big)}_{B[j]} + \underbrace{2\,C_0[i]\cdot C_1[j]}_{\text{CrossLUT}[i, j]}$$
   * `CrossLUT` is a precomputed `256 × 256` `Float32Array` (**256 KiB**, computed once on load).
   * At query time, TinyToken computes `A[0..255]` and `B[0..255]` (`512` dot products), fills the 65,536-entry distance table, and scores **every database vector in 1 array lookup (`distTable[(b0 << 8) | b1]`)** — eliminating Voronoi boundary cliffs completely.

---

## 5. Space vs. Speed vs. Recall (Empirical 100k Bun Benchmarks)

Measured directly on Bun (384-dim anisotropic insect corpus, **100,000 vectors**, exact `Int8[384]` re-ranking on the shortlist — see [`tests/coarseIndex.test.ts`](tests/coarseIndex.test.ts)):

| Mode | Bytes / Image | 100k Index RAM | Training Needed? | 100k Query Time | Top-10 Recall (vs Exact) |
| :--- | ---: | ---: | :--- | ---: | ---: |
| **Exact `Int8[384]` (baseline)** | 384 B | 38.4 MB | None | `~134 ms` | `100.0%` |
| **`abq32` (default live)** | **4 B** | **400 KB** | **None (ms on boot)** | **`~1.9–2.2 ms`** | **`99.5%`** |
| **`abq16` (2-byte live)** | **2 B** | **200 KB** | **None (ms on boot)** | **`~2.8–3.2 ms`** | **`99.0%`** |
| **`rvq2` (2-byte trained)** | **2 B** | **200 KB** + ~1 MB LUT/CB | K-Means (5k–100k+ corpus) | **`~4.2–4.5 ms`** | **`100.0%`** |

### Why 2 Bytes vs. 4 Bytes Is a RAM-vs-Speed Tradeoff (Not a Recall Cliff)

Older hash-index designs claimed 4 bytes breaks recall because minor noise prevents exact `uint32` bucket collisions. That flaw **only applies to exact-match SQLite `WHERE token_id = ?` lookups**. Under Asymmetric Distance Computation (ADC / ABQ):
* **`abq32` (4 B)** is actually **faster and higher-recall** than `abq16` (2 B) because a tighter 32-bit filter needs a smaller exact re-rank shortlist (`300` vs `500` candidates).
* **`abq16` (2 B)** cuts index RAM in half (`200 KB` per 100k images) with zero training — ideal for ultra-tight L2-cache budgets.
* **`rvq2` (2 B)** delivers the best 2-byte accuracy (`100.0%` R@10) once you have enough specimens (5,000–100,000+) to train domain-specific 256-centroid insect codebooks and save them to a sidecar `.idx` file.

---

## 6. Training & Initializing the RVQ-2 Codebooks ($C_0$ and $C_1$)

When training `rvq2` codebooks on a real Australian insect corpus (`5,000–200,000` specimens, e.g., `au_insects_10000` or ALA exports):

1. **Dataset Preparation:**
   * Extract DINOv3 ViT-S/16 embeddings ($D = 384$), unit-normalize each vector, compute corpus mean $\boldsymbol{\mu}$, and center $\tilde{\mathbf{u}}_n = \mathbf{u}_n - \boldsymbol{\mu}$.
2. **Train Coarse Codebook ($C_0$, $256 \times 384$):**
   * Initialize via **k-means++** on $\{\tilde{\mathbf{u}}_n\}$ and run K-Means for 20–50 iterations.
   * **Dead-Code Splitting (Recommended Enhancement):** Any centroid assigned fewer than $\max(1, N / (256 \times 10))$ vectors should be reinitialized by splitting the highest-variance cluster with small deterministic perturbation so all 256 buckets stay active on imbalanced insect orders.
3. **Compute Training Residuals:**
   * Assign each vector its nearest $C_0[b_0]$ and compute $\mathbf{r}_n = \tilde{\mathbf{u}}_n - C_0[b_0]$.
4. **Train Residual Codebook ($C_1$, $256 \times 384$):**
   * Run standard Euclidean K-Means on $\{\mathbf{r}_n\}$.
   * **Do not** unit-normalize residuals $\mathbf{r}_n$ before clustering — residual magnitude carries essential information about how far a specimen deviates from its coarse archetype.
5. **Precompute Cross-Term LUT & Persist `.idx`:**
   * Compute `c0NormSq` (1 KB), `c1NormSq` (1 KB), and `crossLut` (`2 * c0[i] · c1[j]`, 256 KiB) via `buildRvqCrossTables()`, and persist the full index with `saveCoarseIndex()` (`20 B` header + `mean` + `c0` + `c1` + dense `codes`).

---

## 7. Real TinyToken Codebase Architecture & Schemas

### 7.1 Actual Entomology SQLite Schema (`scripts/au_insects.sqlite`)

Your actual Australian insect harvest pipeline (`scripts/fetch_au_insects.ts`, `scripts/resolve_taxonomy.ts`, `scripts/download_images.ts`) stores species taxonomy and download tracking in `scripts/au_insects.sqlite`:

```sql
-- Populated by scripts/fetch_au_insects.ts & extended by resolve_taxonomy.ts / download_images.ts
CREATE TABLE IF NOT EXISTS species (
  taxon_id           INTEGER PRIMARY KEY,
  scientific_name    TEXT NOT NULL,
  common_name        TEXT,
  order_name         TEXT NOT NULL,
  ancestry           TEXT NOT NULL,
  observations_count INTEGER NOT NULL,
  photo_url          TEXT,
  photo_license      TEXT,
  wikipedia_url      TEXT,
  family             TEXT,              -- Backfilled by resolve_taxonomy.ts
  genus              TEXT,              -- Backfilled by resolve_taxonomy.ts
  local_path         TEXT,              -- Tracked by download_images.ts
  download_status    TEXT               -- 'ok' | 'http_404' | 'error'
);

-- Local ancestor lookup cache populated in 30-ID chunks from /v1/taxa/{ids}
CREATE TABLE IF NOT EXISTS taxa (
  taxon_id    INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  rank        TEXT NOT NULL,
  common_name TEXT
);
```

> **Design Note:** SQLite holds **taxonomic metadata, FTS5 full-text search, and VQ centroid inverted indices** (`utils/vqInvertedIndex.ts`). Dense 2-byte/4-byte DINOv3 coarse vector scans run in contiguous TypedArray RAM (`utils/coarseIndex.ts`), avoiding SQLite row-hydration overhead and single-bucket `byte0` boundary cliffs.

### 7.2 Two-Stage Coarse Prune + Exact Re-Rank (`utils/coarseIndex.ts` + `utils/zipEngine.ts`)

TinyToken's live search pipeline in [`utils/zipEngine.ts`](utils/zipEngine.ts) (`CompressedTokenSearchEngine.searchSimilarVQ()`) executes:

1. **Modality & Model Isolation:** Strictly separates DINOv3 ViT-S/16 image tokens (`EmbeddingModelId.DINOV3_VITS16_Q8`) from BGE document tokens.
2. **Stage 1 — Coarse Candidate Pruning (`scanCoarseCandidates`):**
   * Activates automatically when eligible DINOv3 image count $\ge$ `APP_COARSE_PRUNE_THRESHOLD` (default `1000`).
   * Prunes the full archive to `Math.max(limit * 4, minBudget)` candidates (`minBudget = 300` for `abq32`, `500` for `abq16`) in `~2–3 ms`.
   * Filtered text queries and small archives (`< threshold`) execute exact scans directly.
3. **Stage 2 — Exact Multimodal Re-Ranking:**
   * Computes exact `Int8[384]` DINOv3 cosine similarity fused with exact `256 B` 16×16 VQ ADC color overlap (`HYBRID_SIMILARITY_ALPHA = 0.85`):
     $$\text{Fused Score} = 0.85 \cdot \text{DINOv3\_Cosine} + 0.15 \cdot \text{VQ\_Overlap}$$

### 7.3 Binary Sidecar Format (`.idx`) & Live `.env` Controls

* **Sidecar `.idx` format (`saveCoarseIndex` / `loadCoarseIndex` in [`utils/coarseIndex.ts`](utils/coarseIndex.ts)):**
  * 20-byte little-endian header: `magic = "TTCI"`, `version = 1`, `mode` (`1=abq32`, `2=abq16`, `3=rvq2`), `dim = 384`, `count = N`.
  * Followed by `mean` (`384 × Float32`), optional `c0` + `c1` (`2 × 256 × 384 × Float32`, `rvq2` only), and dense `codes` (`N × 2` or `N × 4` bytes).
  * `*.idx` files are excluded from Git via `.gitignore` and generated alongside archives by [`scripts/profileInsects.ts`](scripts/profileInsects.ts).
* **Live `.env` switches:**
  ```env
  APP_COARSE_INDEX_MODE=abq32        # "abq32" (4 B default) or "abq16" (2 B live)
  APP_COARSE_PRUNE_THRESHOLD=1000    # Auto-activates coarse pruning at >= N DINOv3 images
  ```

### 7.4 GF(2⁸) Reed-Solomon Transport & UEP Layer (`utils/galois.ts`)

* **Existing Production Implementation:** Do **not** duplicate GF(2⁸) tables — reuse [`utils/galois.ts`](utils/galois.ts) (`EXP_TABLE`, `LOG_TABLE`, `MUL_TABLE`, `INV_TABLE`, `reedSolomonEncode`, `reedSolomonDecode`, `applyHomomorphicMaskGF28`).
* **Future UEP Packetizer Contract (if transmitting raw coarse slabs over LoRa/radio):**
  * Split `codes` into `coarsePlane` (`byte0`) and `residualPlane` (`byte1`).
  * Encode `coarsePlane` with higher RS redundancy (e.g. `RS(255, 191)`) and `residualPlane` with standard redundancy (`RS(255, 223)`).
  * On decode, return `{ coarsePlane, residualPlane, coarseOnly: residualPlane === null }` so downstream search uses coarse-only scoring whenever `coarseOnly === true`.

---

## 8. Entomology Pipeline Best Practices (Australian Insect Datasets)

To maximize retrieval precision on Australian insect imagery from *iNaturalist* and *Atlas of Living Australia (ALA)*:

1. **Foreground Detection & Tight Cropping First:**
   * Because TinyToken computes one global DINOv3 `[CLS]` vector + `16×16` VQ grid per token, cluttered backgrounds (eucalyptus bark, leaves, gravel, sticky-trap grids) dilute the visual embedding. Cropping tightly around the specimen before encoding dramatically improves genus/species separation.
2. **Orientation Normalization (Optional):**
   * Aligning dorsal shots along the insect's principal axis reduces rotational variance for beetles (Coleoptera), moths (Lepidoptera), and dragonflies (Odonata).
3. **Top-$K$ Species Consensus Voting:**
   * Rather than trusting only the `#1` match (`K = 1`), aggregate `taxon_id` / `species` votes across the top $K = 15$ re-ranked hits weighted by similarity score (e.g., $\sum \max(0, \text{score}_k)^2$) to output a calibrated species/genus confidence score.
4. **Profile Before Scaling to Oracle VM:**
   * Run `bun run profile:insects -- --zip ./data/archives/au_insects_10000.zip --out tinytoken-10k-perf-report.md` (using [`utils/benchmark.ts`](utils/benchmark.ts) `TinytokenMdProfiler`) to measure real tokenization throughput, `abq32` vs `abq16` vs `rvq2` Recall@10 on your downloaded insects, and 10M-scale RAM/disk projections against OCI Free ARM limits (`4 OCPUs / 24 GB RAM`).
