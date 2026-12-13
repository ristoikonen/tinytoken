# TinyToken Indexing Capacity Report (10,000 Insects)
- **Timestamp:** 2026-12-13T04:32:41.766Z
- **Environment:** win32 x64 | 8 vCPUs (Bun 1.4.2)
- **Dataset:** `C:/Users/risto/Videos/au_insects_10000`
- **Archive:** `./data/archives/au_insects_10000.zip`

## Stage Breakdown & 10M Scale Projections
| Stage | Batch | Wall Time | CPU (User / Sys) | Throughput | RAM Delta | Output/Item | Est. 10M Time | Est. 10M RAM | Est. 10M Disk |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Tokenize & Pack ZIP | 10,000 | 674462.13 ms | 2863969 / 45406 ms (7% sys) | 15/s | 637.9 MB | 13,373 B | **11241.0 min** | **622.95 GB** | **124.55 GB** |
| ZIP → RAM Index Boot | 10,000 | 162.16 ms | 172 / 62 ms (38% sys) | 61,667/s | 0 MB | 640 B | **2.7 min** | **0.00 GB** | **5.96 GB** |
| SQLite VQ + FTS5 Sync | 10,000 | 776.14 ms | 750 / 32 ms (4% sys) | 12,884/s | 0 MB | 256 B | **12.9 min** | **0.00 GB** | **2.38 GB** |
| Coarse Index Build (abq32, 4B) | 10,000 | 549.95 ms | 562 / 0 ms (0% sys) | 18,183/s | 0 MB | 4 B | **9.2 min** | **0.00 GB** | **0.04 GB** |
| Coarse Index Build (abq16, 2B) | 10,000 | 254.58 ms | 250 / 0 ms (0% sys) | 39,280/s | 0 MB | 2 B | **4.2 min** | **0.00 GB** | **0.02 GB** |
| Coarse Index Train (rvq2, 2B) | 10,000 | 56928.56 ms | 56516 / 47 ms (0% sys) | 176/s | 0 MB | 2 B | **948.8 min** | **0.00 GB** | **0.02 GB** |
| Sidecar .idx Save (rvq2) | 10,000 | 15.95 ms | 47 / 62 ms (389% sys) | 626,959/s | 0 MB | 81 B | **0.3 min** | **0.00 GB** | **0.75 GB** |
| Sidecar .idx Load (rvq2) | 10,000 | 44.06 ms | 31 / 0 ms (0% sys) | 226,963/s | 0.04 MB | 2 B | **0.7 min** | **0.04 GB** | **0.02 GB** |

## 8-Stage Tokenization Pipeline Telemetry
- **Compression:** 2399.4 MB raw → 127.54 MB archive (**18.8×** smaller, 10,000 tokens @ 14.8 tok/s)
- **End-to-End Token Latency:** min `61.31 ms` · avg `216.74 ms` · p50 `228.93 ms` · p95 `305.11 ms` · p99 `382.5 ms` · max `955.3 ms`
- **Primary Bottleneck:** DINO inference (45.2% of stage time, 1211366.7ms)

| Internal Stage | Rate / Per-Item | Total Stage Time |
| :--- | ---: | ---: |
| File Read | 4.6 MB/s | 522017.8 ms |
| Sharp Decode + WebP | 54.49 ms/img | 544855.4 ms |
| DINOv3 ViT-S/16 | 121.14 ms/img | 1211366.7 ms |
| 16×16 VQ Codebook | 0.534 ms/img | 5343.3 ms |
| Binary Encode + RS + Ed25519 | 30.89 ms/tok | 308918.4 ms |
| Binary Decode | 8.69 ms/tok | 86906.2 ms |
| Signature Verify | 8.58 ms/tok | 85789.4 ms |
| ZIP Archive Write | 311.5 MB/s | 409.5 ms |

## Normalized Coarse Index Comparison (Real Dataset Embeddings)
| Mode | Bytes/Vec | Index RAM | Build Time | Avg Query | Real Recall@10 |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `exact-int8 (baseline)` | 384 B | 3750.0 KB | 0.00 ms | 16.992 ms | **100.0%** |
| `abq32` | 4 B | 39.1 KB | 557.39 ms | 1.242 ms | **62.8%** |
| `abq16` | 2 B | 19.5 KB | 263.10 ms | 1.621 ms | **58.4%** |
| `rvq2` | 2 B | 19.5 KB | 56937.53 ms | 1.961 ms | **94.8%** |

## Oracle VM Sizing Checkpoints (OCI Free ARM: 4 OCPUs / 24 GB RAM)
- **RAM Limit:** Keep **Est. 10M RAM** under **20 GB** (out of 24 GB max) to avoid OOM kills during index reloads & SQLite sync.
- **CPU Scaling:** Divide single-threaded **Est. 10M Time** by **4** when parallelizing across 4 OCPUs (already parallelized by `APP_WORKER_COUNT` during tokenization).
- **I/O Bottleneck Check:** ⚠️ High kernel/sys time (>30%) in: `ZIP → RAM Index Boot`, `Sidecar .idx Save (rvq2)` — batch disk writes or raise chunk sizes.
