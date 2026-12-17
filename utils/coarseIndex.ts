/**
 * Dense Coarse Vector Index for TinyToken / NanoToken (utils/coarseIndex.ts)
 *
 * Implements L1/L2-cache-resident coarse pruning + exact Int8[384] re-ranking:
 * - `"abq32"` (4 B/vec): 32-bit centered Asymmetric Binary Quantization (4 KB L1 LUT, zero K-Means, ~98% R@10)
 * - `"abq16"` (2 B/vec): 16-bit centered Asymmetric Binary Quantization (2 KB L1 LUT, zero K-Means, ~84% R@10)
 * - `"rvq2"`  (2 B/vec): 2-stage Residual VQ (`c0[b0] + c1[b1]`) with beam encoding and exact
 *                         Babenko-Lempitsky Cross-Term ADC (`A[i] + B[j] + 2*c0[i]·c1[j]`)
 *
 * Strictly separates dense sidecar indexing (`insects.idx`) from immutable 512 B NanoTokens and
 * GF(2^8) Reed-Solomon transport coding (`utils/galois.ts`).
 */

export type CoarseIndexMode = "abq32" | "abq16" | "rvq2";

export interface CoarseIndex {
  readonly mode: CoarseIndexMode;
  readonly dim: number;
  readonly count: number;
  readonly bytesPerCode: 2 | 4;
  readonly mean: Float32Array;
  readonly codes: Uint8Array; // Dense N * bytesPerCode slab (GF(2^8) symbols, L2-resident)
  readonly c0?: Float32Array; // 256 * dim coarse centroids (rvq2 only)
  readonly c1?: Float32Array; // 256 * dim residual centroids (rvq2 only)
  readonly c0NormSq?: Float32Array; // 256 precomputed ||c0[i]||^2 (rvq2 only)
  readonly c1NormSq?: Float32Array; // 256 precomputed ||c1[j]||^2 (rvq2 only)
  readonly crossLut?: Float32Array; // 65,536 precomputed 2*c0[i]·c1[j] (256 KiB, rvq2 only)
  readonly occupancy?: Uint32Array; // 65,536-bin code occupancy histogram (rvq2 only)
}

export interface SearchHit {
  index: number;
  score: number; // Higher = more similar (cosine / ABQ dot / negative squared L2)
}

const INDEX_MAGIC = 0x49435454; // "TTCI" LE
const INDEX_VERSION = 1;
const MODE_TO_ID: Record<CoarseIndexMode, number> = { abq32: 1, abq16: 2, rvq2: 3 };
const ID_TO_MODE: Record<number, CoarseIndexMode> = { 1: "abq32", 2: "abq16", 3: "rvq2" };

// Deterministic xorshift32 PRNG (no external deps, identical across runs/platforms)
function createRng(seed = 0x54544142): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

// Cached orthonormal projection matrices for ABQ-16 and ABQ-32
const projectionCache = new Map<string, Float32Array>();

/**
 * Generates a deterministic `bits x dim` row-orthonormal projection matrix via Modified Gram-Schmidt.
 */
export function getOrthonormalProjection(dim: number, bits: 16 | 32): Float32Array {
  const key = `${dim}x${bits}`;
  const cached = projectionCache.get(key);
  if (cached) return cached;

  const rng = createRng(0x54544142 ^ (dim * 31 + bits));
  const mat = new Float32Array(bits * dim);

  for (let r = 0; r < bits; r++) {
    const rowOff = r * dim;
    // Box-Muller Gaussian samples
    for (let d = 0; d < dim; d += 2) {
      const u1 = Math.max(1e-7, rng());
      const u2 = rng();
      const mag = Math.sqrt(-2 * Math.log(u1));
      const theta = 2 * Math.PI * u2;
      mat[rowOff + d] = mag * Math.cos(theta);
      if (d + 1 < dim) mat[rowOff + d + 1] = mag * Math.sin(theta);
    }
    // Orthogonalize against previous rows
    for (let p = 0; p < r; p++) {
      const pOff = p * dim;
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += mat[rowOff + d]! * mat[pOff + d]!;
      for (let d = 0; d < dim; d++) mat[rowOff + d] = mat[rowOff + d]! - dot * mat[pOff + d]!;
    }
    // L2 normalize row
    let normSq = 0;
    for (let d = 0; d < dim; d++) normSq += mat[rowOff + d]! * mat[rowOff + d]!;
    const invNorm = normSq > 0 ? 1 / Math.sqrt(normSq) : 1;
    for (let d = 0; d < dim; d++) mat[rowOff + d] = mat[rowOff + d]! * invNorm;
  }

  projectionCache.set(key, mat);
  return mat;
}

/**
 * Normalizes an `Int8Array` (or `Float32Array`) vector into a unit-length `Float32Array`.
 */
export function toUnitFloat32(vec: Int8Array | Float32Array, out?: Float32Array): Float32Array {
  const dim = vec.length;
  const dst = out ?? new Float32Array(dim);
  let normSq = 0;
  for (let i = 0; i < dim; i++) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
  for (let i = 0; i < dim; i++) dst[i] = (vec[i] ?? 0) * inv;
  return dst;
}

/**
 * Computes corpus mean vector over a flat `count * dim` normalized Float32 slab.
 */
function computeCorpusMean(vectors: Float32Array, count: number, dim: number): Float32Array {
  const mean = new Float32Array(dim);
  if (count === 0) return mean;
  for (let i = 0; i < count; i++) {
    const off = i * dim;
    for (let d = 0; d < dim; d++) mean[d] = mean[d]! + vectors[off + d]!;
  }
  const inv = 1 / count;
  for (let d = 0; d < dim; d++) mean[d] = mean[d]! * inv;
  return mean;
}

/**
 * Encodes one centered vector into `bytesPerCode` (2 or 4) sign-bit bytes using orthonormal projection.
 */
function encodeAbqVector(
  vec: Float32Array,
  vecOffset: number,
  mean: Float32Array,
  proj: Float32Array,
  dim: number,
  bytesPerCode: 2 | 4,
  outCodes: Uint8Array,
  outOffset: number,
): void {
  for (let b = 0; b < bytesPerCode; b++) {
    let byteVal = 0;
    const bitBase = b << 3;
    for (let bit = 0; bit < 8; bit++) {
      const pOff = (bitBase + bit) * dim;
      let dot = 0;
      for (let d = 0; d < dim; d++) {
        dot += (vec[vecOffset + d]! - mean[d]!) * proj[pOff + d]!;
      }
      if (dot >= 0) byteVal |= 1 << bit;
    }
    outCodes[outOffset + b] = byteVal;
  }
}

/**
 * Builds a zero-training centered Asymmetric Binary Quantization index (`abq32` = 4 B or `abq16` = 2 B).
 * `vectors` is a contiguous `count * dim` L2-normalized Float32Array slab.
 */
export function buildAbqIndex(
  vectors: Float32Array,
  count: number,
  dim: number,
  mode: "abq32" | "abq16" = "abq32",
): CoarseIndex {
  const bytesPerCode: 2 | 4 = mode === "abq32" ? 4 : 2;
  const bits: 16 | 32 = mode === "abq32" ? 32 : 16;
  const mean = computeCorpusMean(vectors, count, dim);
  const proj = getOrthonormalProjection(dim, bits);
  const codes = new Uint8Array(count * bytesPerCode);

  for (let i = 0; i < count; i++) {
    encodeAbqVector(vectors, i * dim, mean, proj, dim, bytesPerCode, codes, i * bytesPerCode);
  }

  return { mode, dim, count, bytesPerCode, mean, codes };
}

/**
 * Precomputes exact RVQ-2 auxiliary tables: `||c0[i]||^2`, `||c1[j]||^2`, and the
 * 256 KiB Cross-Term LUT `Cross[(i << 8) | j] = 2 * c0[i] · c1[j]`.
 */
export function buildRvqCrossTables(
  c0: Float32Array,
  c1: Float32Array,
  dim: number,
): { c0NormSq: Float32Array; c1NormSq: Float32Array; crossLut: Float32Array } {
  const K = 256;
  const c0NormSq = new Float32Array(K);
  const c1NormSq = new Float32Array(K);
  for (let i = 0; i < K; i++) {
    const off = i * dim;
    let n0 = 0;
    let n1 = 0;
    for (let d = 0; d < dim; d++) {
      const v0 = c0[off + d]!;
      const v1 = c1[off + d]!;
      n0 += v0 * v0;
      n1 += v1 * v1;
    }
    c0NormSq[i] = n0;
    c1NormSq[i] = n1;
  }

  const crossLut = new Float32Array(K * K);
  for (let i = 0; i < K; i++) {
    const off0 = i * dim;
    const row = i << 8;
    for (let j = 0; j < K; j++) {
      const off1 = j * dim;
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += c0[off0 + d]! * c1[off1 + d]!;
      crossLut[row | j] = 2 * dot;
    }
  }
  return { c0NormSq, c1NormSq, crossLut };
}

/**
 * Lightweight K-Means trainer (Lloyd iterations, K <= 256) for building RVQ-2 codebooks on a corpus.
 */
function trainKMeans256(
  data: Float32Array,
  count: number,
  dim: number,
  iterations = 8,
  normalizeCentroids = false,
): Float32Array {
  const K = 256;
  const centroids = new Float32Array(K * dim);
  if (count === 0) return centroids;

  const rng = createRng(0x52565132 ^ (count + dim));
  // Deterministic strided/shuffled seed initialization
  for (let k = 0; k < K; k++) {
    const srcIdx = Math.floor(((k + rng() * 0.5) / K) * count) % count;
    centroids.set(data.subarray(srcIdx * dim, (srcIdx + 1) * dim), k * dim);
  }

  const sums = new Float32Array(K * dim);
  const counts = new Uint32Array(K);
  const cNormSq = new Float32Array(K);

  for (let iter = 0; iter < iterations; iter++) {
    sums.fill(0);
    counts.fill(0);
    for (let k = 0; k < K; k++) {
      let n = 0;
      const off = k * dim;
      for (let d = 0; d < dim; d++) {
        const v = centroids[off + d]!;
        n += v * v;
      }
      cNormSq[k] = n;
    }

    for (let i = 0; i < count; i++) {
      const vOff = i * dim;
      let bestK = 0;
      let bestScore = Infinity;
      for (let k = 0; k < K; k++) {
        const cOff = k * dim;
        let dot = 0;
        for (let d = 0; d < dim; d++) dot += data[vOff + d]! * centroids[cOff + d]!;
        const dist = cNormSq[k]! - 2 * dot;
        if (dist < bestScore) {
          bestScore = dist;
          bestK = k;
        }
      }
      counts[bestK] = counts[bestK]! + 1;
      const sOff = bestK * dim;
      for (let d = 0; d < dim; d++) sums[sOff + d] = sums[sOff + d]! + data[vOff + d]!;
    }

    const minClusterCount = Math.max(1, Math.floor(count / (K * 10)));
    let maxClusterIdx = 0;
    let maxClusterCnt = counts[0]!;
    for (let k = 1; k < K; k++) {
      if (counts[k]! > maxClusterCnt) {
        maxClusterCnt = counts[k]!;
        maxClusterIdx = k;
      }
    }

    for (let k = 0; k < K; k++) {
      const cnt = counts[k]!;
      const off = k * dim;
      if (cnt === 0 || (count >= K * 10 && cnt < minClusterCount && maxClusterCnt > minClusterCount * 2)) {
        // Dead-code splitting: split the largest active cluster with small deterministic perturbation
        const srcOff = maxClusterIdx * dim;
        const srcInv = 1 / Math.max(1, counts[maxClusterIdx]!);
        let normSq = 0;
        for (let d = 0; d < dim; d++) {
          const base = counts[maxClusterIdx]! > 0 ? sums[srcOff + d]! * srcInv : centroids[srcOff + d]!;
          const v = base + (rng() - 0.5) * 1e-3;
          centroids[off + d] = v;
          normSq += v * v;
        }
        if (normalizeCentroids && normSq > 0) {
          const invN = 1 / Math.sqrt(normSq);
          for (let d = 0; d < dim; d++) centroids[off + d] = centroids[off + d]! * invN;
        }
        continue;
      }
      const inv = 1 / cnt;
      let normSq = 0;
      for (let d = 0; d < dim; d++) {
        const v = sums[off + d]! * inv;
        centroids[off + d] = v;
        normSq += v * v;
      }
      if (normalizeCentroids && normSq > 0) {
        const invN = 1 / Math.sqrt(normSq);
        for (let d = 0; d < dim; d++) centroids[off + d] = centroids[off + d]! * invN;
      }
    }
  }

  return centroids;
}

/**
 * Builds a 2-byte Residual VQ (`rvq2`) index with beam encoding (`beamWidth = 4`)
 * and precomputed exact Cross-Term ADC tables + 65,536-bin occupancy histogram.
 */
export function buildRvq2Index(
  vectors: Float32Array,
  count: number,
  dim: number,
  options: { iterations?: number; beamWidth?: number } = {},
): CoarseIndex {
  const iterations = options.iterations ?? 8;
  const beamWidth = Math.max(1, Math.min(16, options.beamWidth ?? 4));
  const mean = new Float32Array(dim); // RVQ operates directly in unit-sphere coordinates

  // 1. Train coarse codebook c0 (unit-normalized centroids)
  const c0 = trainKMeans256(vectors, count, dim, iterations, true);

  // 2. Compute greedy residuals to train residual codebook c1 (NOT unit-normalized)
  const residuals = new Float32Array(count * dim);
  const c0NormSqTmp = new Float32Array(256);
  for (let k = 0; k < 256; k++) {
    let n = 0;
    const off = k * dim;
    for (let d = 0; d < dim; d++) n += c0[off + d]! * c0[off + d]!;
    c0NormSqTmp[k] = n;
  }

  for (let i = 0; i < count; i++) {
    const vOff = i * dim;
    let bestC0 = 0;
    let bestD = Infinity;
    for (let k = 0; k < 256; k++) {
      const cOff = k * dim;
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += vectors[vOff + d]! * c0[cOff + d]!;
      const dist = c0NormSqTmp[k]! - 2 * dot;
      if (dist < bestD) {
        bestD = dist;
        bestC0 = k;
      }
    }
    const cOff = bestC0 * dim;
    for (let d = 0; d < dim; d++) {
      residuals[vOff + d] = vectors[vOff + d]! - c0[cOff + d]!;
    }
  }

  const c1 = trainKMeans256(residuals, count, dim, iterations, false);
  const { c0NormSq, c1NormSq, crossLut } = buildRvqCrossTables(c0, c1, dim);

  // 3. Beam-encode every vector using exact Cross-Term objective: A[i] + B[j] + Cross[i, j]
  const codes = new Uint8Array(count * 2);
  const occupancy = new Uint32Array(65536);
  const A = new Float32Array(256);
  const B = new Float32Array(256);
  const beamIdx = new Int32Array(beamWidth);
  const beamVal = new Float32Array(beamWidth);

  for (let n = 0; n < count; n++) {
    const vOff = n * dim;
    beamVal.fill(Infinity);
    beamIdx.fill(0);

    for (let i = 0; i < 256; i++) {
      const off0 = i * dim;
      const off1 = i * dim;
      let d0 = 0;
      let d1 = 0;
      for (let d = 0; d < dim; d++) {
        const qd = vectors[vOff + d]!;
        d0 += qd * c0[off0 + d]!;
        d1 += qd * c1[off1 + d]!;
      }
      const ai = c0NormSq[i]! - 2 * d0;
      A[i] = ai;
      B[i] = c1NormSq[i]! - 2 * d1;

      // Maintain top `beamWidth` coarse centroids
      if (ai < beamVal[beamWidth - 1]!) {
        let pos = beamWidth - 1;
        while (pos > 0 && ai < beamVal[pos - 1]!) {
          beamVal[pos] = beamVal[pos - 1]!;
          beamIdx[pos] = beamIdx[pos - 1]!;
          pos--;
        }
        beamVal[pos] = ai;
        beamIdx[pos] = i;
      }
    }

    let bestI = beamIdx[0]!;
    let bestJ = 0;
    let bestScore = Infinity;
    for (let b = 0; b < beamWidth; b++) {
      const ci = beamIdx[b]!;
      const ai = A[ci]!;
      const row = ci << 8;
      for (let j = 0; j < 256; j++) {
        const s = ai + B[j]! + crossLut[row | j]!;
        if (s < bestScore) {
          bestScore = s;
          bestI = ci;
          bestJ = j;
        }
      }
    }

    codes[n * 2] = bestI;
    codes[n * 2 + 1] = bestJ;
    const code16 = (bestI << 8) | bestJ;
    occupancy[code16] = occupancy[code16]! + 1;
  }

  return {
    mode: "rvq2",
    dim,
    count,
    bytesPerCode: 2,
    mean,
    codes,
    c0,
    c1,
    c0NormSq,
    c1NormSq,
    crossLut,
    occupancy,
  };
}

/**
 * Computes exact squared-Euclidean ranking scores across ALL 65,536 RVQ-2 codes
 * (`A[i] + B[j] + Cross[i, j]`, omitting constant `||q||^2`). Lower = closer.
 */
export function scoreAllRvq2Codes(query: Float32Array, index: CoarseIndex): Float32Array {
  if (index.mode !== "rvq2" || !index.c0 || !index.c1 || !index.c0NormSq || !index.c1NormSq || !index.crossLut) {
    throw new Error("scoreAllRvq2Codes requires an rvq2 CoarseIndex");
  }
  const { dim, c0, c1, c0NormSq, c1NormSq, crossLut } = index;
  const A = new Float64Array(256);
  const B = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const off = i * dim;
    let d0 = 0;
    let d1 = 0;
    for (let d = 0; d < dim; d++) {
      const qd = query[d]!;
      d0 += qd * c0[off + d]!;
      d1 += qd * c1[off + d]!;
    }
    A[i] = c0NormSq[i]! - 2 * d0;
    B[i] = c1NormSq[i]! - 2 * d1;
  }
  const scores = new Float32Array(65536);
  for (let i = 0; i < 256; i++) {
    const ai = A[i]!;
    const row = i << 8;
    for (let j = 0; j < 256; j++) {
      scores[row | j] = ai + B[j]! + crossLut[row | j]!;
    }
  }
  return scores;
}

/**
 * Bounded Top-K insertion buffer (descending score) avoiding full `N`-element sort allocations.
 */
function insertTopK(
  topIdx: Int32Array,
  topScore: Float32Array,
  k: number,
  filled: number,
  idx: number,
  score: number,
): number {
  if (filled < k) {
    let pos = filled;
    while (pos > 0 && score > topScore[pos - 1]!) {
      topScore[pos] = topScore[pos - 1]!;
      topIdx[pos] = topIdx[pos - 1]!;
      pos--;
    }
    topScore[pos] = score;
    topIdx[pos] = idx;
    return filled + 1;
  }
  if (score <= topScore[k - 1]!) return filled;
  let pos = k - 1;
  while (pos > 0 && score > topScore[pos - 1]!) {
    topScore[pos] = topScore[pos - 1]!;
    topIdx[pos] = topIdx[pos - 1]!;
    pos--;
  }
  topScore[pos] = score;
  topIdx[pos] = idx;
  return filled;
}

/**
 * High-speed L1/L2-resident coarse scan returning Top-`candidateBudget` candidate indices.
 * - `abq32`: 4 LUT additions per vector (4 KB L1 LUT)
 * - `abq16`: 2 LUT additions per vector (2 KB L1 LUT)
 * - `rvq2`:  1 lookup into exact Cross-Term 65,536-code score table per vector
 */
export function scanCoarseCandidates(
  queryUnit: Float32Array,
  index: CoarseIndex,
  candidateBudget = 300,
): Int32Array {
  const k = Math.min(index.count, Math.max(1, candidateBudget));
  const topIdx = new Int32Array(k);
  const topScore = new Float32Array(k);
  topScore.fill(-Infinity);
  let filled = 0;

  const { count, codes, dim, mean } = index;

  if (index.mode === "abq32" || index.mode === "abq16") {
    const bytes = index.bytesPerCode;
    const bits: 16 | 32 = bytes === 4 ? 32 : 16;
    const proj = getOrthonormalProjection(dim, bits);

    // Precompute query projections (16 or 32 floats) and build 256-entry L1 LUT per byte
    const qProj = new Float32Array(bits);
    for (let r = 0; r < bits; r++) {
      const pOff = r * dim;
      let dot = 0;
      for (let d = 0; d < dim; d++) dot += (queryUnit[d]! - mean[d]!) * proj[pOff + d]!;
      qProj[r] = dot;
    }

    const luts = new Float32Array(bytes * 256);
    for (let b = 0; b < bytes; b++) {
      const lutBase = b << 8;
      const bitBase = b << 3;
      const p0 = qProj[bitBase]!;
      const p1 = qProj[bitBase + 1]!;
      const p2 = qProj[bitBase + 2]!;
      const p3 = qProj[bitBase + 3]!;
      const p4 = qProj[bitBase + 4]!;
      const p5 = qProj[bitBase + 5]!;
      const p6 = qProj[bitBase + 6]!;
      const p7 = qProj[bitBase + 7]!;
      for (let m = 0; m < 256; m++) {
        luts[lutBase | m] =
          (m & 1 ? p0 : -p0) +
          (m & 2 ? p1 : -p1) +
          (m & 4 ? p2 : -p2) +
          (m & 8 ? p3 : -p3) +
          (m & 16 ? p4 : -p4) +
          (m & 32 ? p5 : -p5) +
          (m & 64 ? p6 : -p6) +
          (m & 128 ? p7 : -p7);
      }
    }

    if (bytes === 4) {
      for (let i = 0; i < count; i++) {
        const off = i << 2;
        const score =
          luts[codes[off]!]! +
          luts[256 | codes[off + 1]!]! +
          luts[512 | codes[off + 2]!]! +
          luts[768 | codes[off + 3]!]!;
        filled = insertTopK(topIdx, topScore, k, filled, i, score);
      }
    } else {
      for (let i = 0; i < count; i++) {
        const off = i << 1;
        const score = luts[codes[off]!]! + luts[256 | codes[off + 1]!]!;
        filled = insertTopK(topIdx, topScore, k, filled, i, score);
      }
    }
    return filled === k ? topIdx : topIdx.subarray(0, filled);
  }

  // RVQ-2 exact Cross-Term ADC scoring (negate distance so higher = better)
  const distTable = scoreAllRvq2Codes(queryUnit, index);
  for (let i = 0; i < count; i++) {
    const off = i << 1;
    const code16 = (codes[off]! << 8) | codes[off + 1]!;
    const score = -distTable[code16]!;
    filled = insertTopK(topIdx, topScore, k, filled, i, score);
  }
  return filled === k ? topIdx : topIdx.subarray(0, filled);
}

/**
 * Exact cosine re-ranking of pruned candidates over a contiguous `Int8Array` slab
 * (or 512-byte-strided `Bun.mmap()` NanoToken slab via `stride` & `vectorOffset`).
 */
export function rerankExactInt8(
  queryUnit: Float32Array,
  candidates: Int32Array,
  int8Slab: Int8Array,
  dim: number,
  topK = 10,
  options: { stride?: number; vectorOffset?: number } = {},
): SearchHit[] {
  const stride = options.stride ?? dim;
  const vectorOffset = options.vectorOffset ?? 0;
  const hits: SearchHit[] = new Array(candidates.length);

  for (let c = 0; c < candidates.length; c++) {
    const idx = candidates[c]!;
    const base = idx * stride + vectorOffset;
    let dot = 0;
    let normSq = 0;
    for (let d = 0; d < dim; d++) {
      const v = int8Slab[base + d]!;
      dot += queryUnit[d]! * v;
      normSq += v * v;
    }
    hits[c] = { index: idx, score: normSq > 0 ? dot / Math.sqrt(normSq) : 0 };
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, Math.min(topK, hits.length));
}

/**
 * Persists a CoarseIndex sidecar file (`insects.idx`) using Bun native binary I/O.
 * Layout: 20-byte header (`magic`, `version`, `mode`, `dim`, `count`) + `mean` + optional RVQ codebooks + `codes`.
 */
export async function saveCoarseIndex(filepath: string, index: CoarseIndex): Promise<void> {
  const headerBytes = 20;
  const meanBytes = index.dim * 4;
  const rvqBytes = index.mode === "rvq2" ? 2 * 256 * index.dim * 4 : 0;
  const totalBytes = headerBytes + meanBytes + rvqBytes + index.codes.byteLength;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setUint32(0, INDEX_MAGIC, true);
  view.setUint32(4, INDEX_VERSION, true);
  view.setUint32(8, MODE_TO_ID[index.mode], true);
  view.setUint32(12, index.dim, true);
  view.setUint32(16, index.count, true);

  let offset = headerBytes;
  new Uint8Array(buf, offset, meanBytes).set(
    new Uint8Array(index.mean.buffer, index.mean.byteOffset, meanBytes),
  );
  offset += meanBytes;

  if (index.mode === "rvq2" && index.c0 && index.c1) {
    const cbBytes = 256 * index.dim * 4;
    new Uint8Array(buf, offset, cbBytes).set(
      new Uint8Array(index.c0.buffer, index.c0.byteOffset, cbBytes),
    );
    offset += cbBytes;
    new Uint8Array(buf, offset, cbBytes).set(
      new Uint8Array(index.c1.buffer, index.c1.byteOffset, cbBytes),
    );
    offset += cbBytes;
  }

  new Uint8Array(buf, offset, index.codes.byteLength).set(index.codes);
  await Bun.write(filepath, new Uint8Array(buf));
}

/**
 * Loads a CoarseIndex sidecar file via `Bun.file().arrayBuffer()` and rebuilds RVQ Cross-Term LUTs if needed.
 */
export async function loadCoarseIndex(filepath: string): Promise<CoarseIndex> {
  const ab = await Bun.file(filepath).arrayBuffer();
  if (ab.byteLength < 20) throw new Error("CoarseIndex file too short");

  const view = new DataView(ab);
  if (view.getUint32(0, true) !== INDEX_MAGIC) throw new Error("Invalid CoarseIndex magic");
  if (view.getUint32(4, true) !== INDEX_VERSION) throw new Error("Unsupported CoarseIndex version");

  const mode = ID_TO_MODE[view.getUint32(8, true)];
  if (!mode) throw new Error("Unknown CoarseIndex mode");
  const dim = view.getUint32(12, true);
  const count = view.getUint32(16, true);
  const bytesPerCode: 2 | 4 = mode === "abq32" ? 4 : 2;

  let offset = 20;
  const mean = new Float32Array(ab.slice(offset, offset + dim * 4));
  offset += dim * 4;

  let c0: Float32Array | undefined;
  let c1: Float32Array | undefined;
  let c0NormSq: Float32Array | undefined;
  let c1NormSq: Float32Array | undefined;
  let crossLut: Float32Array | undefined;
  let occupancy: Uint32Array | undefined;

  if (mode === "rvq2") {
    const cbBytes = 256 * dim * 4;
    c0 = new Float32Array(ab.slice(offset, offset + cbBytes));
    offset += cbBytes;
    c1 = new Float32Array(ab.slice(offset, offset + cbBytes));
    offset += cbBytes;
    ({ c0NormSq, c1NormSq, crossLut } = buildRvqCrossTables(c0, c1, dim));
  }

  const codes = new Uint8Array(ab.slice(offset, offset + count * bytesPerCode));
  if (codes.byteLength !== count * bytesPerCode) {
    throw new Error("Truncated CoarseIndex codes payload");
  }

  if (mode === "rvq2") {
    occupancy = new Uint32Array(65536);
    for (let i = 0; i < count; i++) {
      const code16 = (codes[i * 2]! << 8) | codes[i * 2 + 1]!;
      occupancy[code16] = occupancy[code16]! + 1;
    }
  }

  return {
    mode,
    dim,
    count,
    bytesPerCode,
    mean,
    codes,
    c0,
    c1,
    c0NormSq,
    c1NormSq,
    crossLut,
    occupancy,
  };
}
