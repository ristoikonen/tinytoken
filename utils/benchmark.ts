/**
 * Benchmark Instrumenter & Telemetry Reporter for TinyToken Pipeline (utils/benchmark.ts)
 *
 * Instruments each stage independently using Bun high-resolution nanosecond timers (Bun.nanoseconds()):
 * 1. File reading: MB/s
 * 2. Sharp processing: ms/image
 * 3. DINO inference: ms/image
 * 4. VQ generation: ms/image
 * 5. Binary encoding: ms/token
 * 6. Binary decoding: ms/token
 * 7. Signature verification: ms/token
 * 8. Archive writing: MB/s
 *
 * Plus end-to-end latency percentiles (min, avg, p50, p95, p99, max) and automated bottleneck detection.
 * Emits compact [METRIC] lines to the debug console.
 */

export interface LatencyStats {
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface PipelineBenchmarkReport {
  fileReadingMbSec: number;
  fileReadingTotalMs: number;
  totalFileBytes: number;
  fileCount: number;

  sharpMsPerImage: number;
  sharpTotalMs: number;
  sharpCount: number;

  dinoMsPerImage: number;
  dinoTotalMs: number;
  dinoCount: number;

  vqMsPerImage: number;
  vqTotalMs: number;
  vqCount: number;

  binaryEncodingMsPerToken: number;
  binaryEncodingTotalMs: number;
  encodeCount: number;

  binaryDecodingMsPerToken: number;
  binaryDecodingTotalMs: number;
  decodeCount: number;

  sigVerifyMsPerToken: number;
  sigVerifyTotalMs: number;
  sigVerifyCount: number;

  archiveWritingMbSec: number;
  archiveWritingTotalMs: number;
  archiveSizeBytes: number;

  latency: LatencyStats;

  summary: {
    totalTokens: number;
    totalPipelineMs: number;
    tokensPerSecond: number;
    primaryBottleneck: string;
    stageBreakdownPct: Record<string, number>;
  };
}

function calculatePercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const idx = (sorted.length - 1) * p;
  const lower = Math.floor(idx);
  const upper = Math.ceil(idx);
  const weight = idx - lower;
  const val = (sorted[lower]! * (1 - weight)) + (sorted[upper]! * weight);
  return Math.round(val * 100) / 100;
}

export class PipelineBenchmark {
  private fileReadBytes = 0;
  private fileReadNs = 0;
  private fileReadCount = 0;

  private sharpNs = 0;
  private sharpCount = 0;

  private dinoNs = 0;
  private dinoCount = 0;

  private vqNs = 0;
  private vqCount = 0;

  private encodeNs = 0;
  private encodeCount = 0;

  private decodeNs = 0;
  private decodeCount = 0;

  private sigVerifyNs = 0;
  private sigVerifyCount = 0;

  private archiveBytes = 0;
  private archiveWriteNs = 0;

  private tokenLatenciesMs: number[] = [];
  private tStartNs: number;

  constructor() {
    this.tStartNs = Bun.nanoseconds();
  }

  public recordFileRead(bytes: number, durationNs: number): void {
    this.fileReadBytes += bytes;
    this.fileReadNs += Math.max(0, durationNs);
    this.fileReadCount++;
  }

  public recordSharp(durationNs: number, count = 1): void {
    this.sharpNs += Math.max(0, durationNs);
    this.sharpCount += count;
  }

  public recordDino(durationNs: number, count = 1): void {
    this.dinoNs += Math.max(0, durationNs);
    this.dinoCount += count;
  }

  public recordVq(durationNs: number, count = 1): void {
    this.vqNs += Math.max(0, durationNs);
    this.vqCount += count;
  }

  public recordEncode(durationNs: number, count = 1): void {
    this.encodeNs += Math.max(0, durationNs);
    this.encodeCount += count;
  }

  public recordDecode(durationNs: number, count = 1): void {
    this.decodeNs += Math.max(0, durationNs);
    this.decodeCount += count;
  }

  public recordSigVerify(durationNs: number, count = 1): void {
    this.sigVerifyNs += Math.max(0, durationNs);
    this.sigVerifyCount += count;
  }

  public recordArchiveWrite(bytes: number, durationNs: number): void {
    this.archiveBytes += bytes;
    this.archiveWriteNs += Math.max(0, durationNs);
  }

  public recordTokenLatency(durationNs: number): void {
    this.tokenLatenciesMs.push(Math.round((durationNs / 1_000_000) * 100) / 100);
  }

  public getReport(): PipelineBenchmarkReport {
    const totalPipelineNs = Bun.nanoseconds() - this.tStartNs;
    const totalPipelineMs = Math.round((totalPipelineNs / 1_000_000) * 100) / 100;

    const readSec = this.fileReadNs / 1e9;
    const readMb = this.fileReadBytes / (1024 * 1024);
    const fileReadingMbSec = readSec > 0 ? Math.round((readMb / readSec) * 10) / 10 : 0;
    const fileReadingTotalMs = Math.round((this.fileReadNs / 1e6) * 100) / 100;

    const sharpTotalMs = Math.round((this.sharpNs / 1e6) * 100) / 100;
    const sharpMsPerImage =
      this.sharpCount > 0 ? Math.round((sharpTotalMs / this.sharpCount) * 100) / 100 : 0;

    const dinoTotalMs = Math.round((this.dinoNs / 1e6) * 100) / 100;
    const dinoMsPerImage =
      this.dinoCount > 0 ? Math.round((dinoTotalMs / this.dinoCount) * 100) / 100 : 0;

    const vqTotalMs = Math.round((this.vqNs / 1e6) * 100) / 100;
    const vqMsPerImage =
      this.vqCount > 0 ? Math.round((vqTotalMs / this.vqCount) * 1000) / 1000 : 0;

    const binaryEncodingTotalMs = Math.round((this.encodeNs / 1e6) * 100) / 100;
    const binaryEncodingMsPerToken =
      this.encodeCount > 0 ? Math.round((binaryEncodingTotalMs / this.encodeCount) * 100) / 100 : 0;

    const binaryDecodingTotalMs = Math.round((this.decodeNs / 1e6) * 100) / 100;
    const binaryDecodingMsPerToken =
      this.decodeCount > 0 ? Math.round((binaryDecodingTotalMs / this.decodeCount) * 100) / 100 : 0;

    const sigVerifyTotalMs = Math.round((this.sigVerifyNs / 1e6) * 100) / 100;
    const sigVerifyMsPerToken =
      this.sigVerifyCount > 0 ? Math.round((sigVerifyTotalMs / this.sigVerifyCount) * 100) / 100 : 0;

    const writeSec = this.archiveWriteNs / 1e9;
    const writeMb = this.archiveBytes / (1024 * 1024);
    const archiveWritingMbSec = writeSec > 0 ? Math.round((writeMb / writeSec) * 10) / 10 : 0;
    const archiveWritingTotalMs = Math.round((this.archiveWriteNs / 1e6) * 100) / 100;

    // Latency percentiles
    const sorted = [...this.tokenLatenciesMs].sort((a, b) => a - b);
    const count = sorted.length;
    const minMs = count > 0 ? sorted[0]! : 0;
    const maxMs = count > 0 ? sorted[count - 1]! : 0;
    const sumMs = sorted.reduce((acc, v) => acc + v, 0);
    const avgMs = count > 0 ? Math.round((sumMs / count) * 100) / 100 : 0;
    const p50Ms = calculatePercentile(sorted, 0.5);
    const p95Ms = calculatePercentile(sorted, 0.95);
    const p99Ms = calculatePercentile(sorted, 0.99);

    const latency: LatencyStats = {
      minMs,
      avgMs,
      p50Ms,
      p95Ms,
      p99Ms,
      maxMs,
    };

    // Calculate Stage Breakdown & Identify Primary Bottleneck
    const stages: Array<{ key: string; name: string; ms: number }> = [
      { key: "fileRead", name: "File reading", ms: fileReadingTotalMs },
      { key: "sharp", name: "Sharp processing", ms: sharpTotalMs },
      { key: "dino", name: "DINO inference", ms: dinoTotalMs },
      { key: "vq", name: "VQ generation", ms: vqTotalMs },
      { key: "encode", name: "Binary encoding", ms: binaryEncodingTotalMs },
      { key: "decode", name: "Binary decoding", ms: binaryDecodingTotalMs },
      { key: "archiveWrite", name: "Archive writing", ms: archiveWritingTotalMs },
    ];

    const totalStageMs = stages.reduce((acc, s) => acc + s.ms, 0) || 1;
    const stageBreakdownPct: Record<string, number> = {};
    for (const st of stages) {
      stageBreakdownPct[st.key] = Math.round((st.ms / totalStageMs) * 1000) / 10;
    }

    stages.sort((a, b) => b.ms - a.ms);
    const top = stages[0] ?? { name: "None", ms: 0 };
    const topPct = ((top.ms / totalStageMs) * 100).toFixed(1);
    const primaryBottleneck = `${top.name} (${topPct}% of stage time, ${top.ms.toFixed(1)}ms)`;

    const totalTokens = this.encodeCount;
    const pipelineSec = totalPipelineNs / 1e9;
    const tokensPerSecond =
      pipelineSec > 0 ? Math.round((totalTokens / pipelineSec) * 10) / 10 : 0;

    return {
      fileReadingMbSec,
      fileReadingTotalMs,
      totalFileBytes: this.fileReadBytes,
      fileCount: this.fileReadCount,

      sharpMsPerImage,
      sharpTotalMs,
      sharpCount: this.sharpCount,

      dinoMsPerImage,
      dinoTotalMs,
      dinoCount: this.dinoCount,

      vqMsPerImage,
      vqTotalMs,
      vqCount: this.vqCount,

      binaryEncodingMsPerToken,
      binaryEncodingTotalMs,
      encodeCount: this.encodeCount,

      binaryDecodingMsPerToken,
      binaryDecodingTotalMs,
      decodeCount: this.decodeCount,

      sigVerifyMsPerToken,
      sigVerifyTotalMs,
      sigVerifyCount: this.sigVerifyCount,

      archiveWritingMbSec,
      archiveWritingTotalMs,
      archiveSizeBytes: this.archiveBytes,

      latency,

      summary: {
        totalTokens,
        totalPipelineMs,
        tokensPerSecond,
        primaryBottleneck,
        stageBreakdownPct,
      },
    };
  }

  public formatMetricLines(): string[] {
    const r = this.getReport();
    const readMb = (r.totalFileBytes / (1024 * 1024)).toFixed(1);
    const archKb = (r.archiveSizeBytes / 1024).toFixed(1);

    const line1 = `[METRIC] Read: ${r.fileReadingMbSec} MB/s (${r.fileReadingTotalMs.toFixed(1)}ms, ${readMb}MB) | Sharp: ${r.sharpMsPerImage}ms/img | DINO: ${r.dinoMsPerImage}ms/img | VQ: ${r.vqMsPerImage}ms/img`;
    const line2 = `[METRIC] Enc: ${r.binaryEncodingMsPerToken}ms/tok | Dec: ${r.binaryDecodingMsPerToken}ms/tok | SigVerify: ${r.sigVerifyMsPerToken}ms/tok | ArchiveWrite: ${r.archiveWritingMbSec} MB/s (${r.archiveWritingTotalMs.toFixed(1)}ms, ${archKb}KB)`;
    const line3 = `[METRIC] Latency (e2e): min ${r.latency.minMs}ms | avg ${r.latency.avgMs}ms | p50 ${r.latency.p50Ms}ms | p95 ${r.latency.p95Ms}ms | p99 ${r.latency.p99Ms}ms | max ${r.latency.maxMs}ms`;
    const line4 = `[METRIC] Pipeline: ${r.summary.totalTokens} tokens in ${r.summary.totalPipelineMs.toFixed(1)}ms (${r.summary.tokensPerSecond} tok/s) | Bottleneck: ${r.summary.primaryBottleneck}`;

    return [line1, line2, line3, line4];
  }

  public printMetrics(): void {
    const lines = this.formatMetricLines();
    for (const line of lines) {
      console.log(line);
    }
  }
}

export interface StageMetric {
  stage: string;
  items: number;
  wallMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  rssDeltaMB: number;
  outputBytes: number;
}

export interface CoarseModeBenchRow {
  mode: string;
  bytesPerVec: number;
  indexBytes: number;
  buildMs: number;
  queryAvgMs: number;
  recallAt10Pct: number;
}

export interface MarkdownReportOptions {
  title?: string;
  sourceDir?: string;
  archivePath?: string;
  pipelineReport?: PipelineBenchmarkReport;
  coarseRows?: CoarseModeBenchRow[];
  projectionTarget?: number;
}

/**
 * Bun-native stage profiler & Markdown capacity report generator.
 * Uses `Bun.gc(true)`, `Bun.nanoseconds()`, `process.cpuUsage()`, `process.memoryUsage().rss`,
 * and `Bun.write()` to measure wall/CPU/RAM/disk per stage and project to 10M scale & Oracle VM limits.
 */
export class TinytokenMdProfiler {
  private metrics: StageMetric[] = [];
  private readonly runDate = new Date().toISOString();

  public getMetrics(): readonly StageMetric[] {
    return this.metrics;
  }

  public measure<T>(
    stage: string,
    items: number,
    outputBytes: number | ((result: T) => number),
    fn: () => T,
  ): T {
    Bun.gc(true);
    const memBefore = process.memoryUsage().rss;
    const cpuBefore = process.cpuUsage();
    const startNs = Bun.nanoseconds();

    const result = fn();

    const wallMs = Math.max(0.001, (Bun.nanoseconds() - startNs) / 1_000_000);
    const cpuDelta = process.cpuUsage(cpuBefore);
    const memAfter = process.memoryUsage().rss;
    const resolvedBytes = typeof outputBytes === "function" ? outputBytes(result) : outputBytes;

    this.metrics.push({
      stage,
      items,
      wallMs: Number(wallMs.toFixed(2)),
      cpuUserMs: Number((cpuDelta.user / 1000).toFixed(2)),
      cpuSystemMs: Number((cpuDelta.system / 1000).toFixed(2)),
      rssDeltaMB: Number((Math.max(0, memAfter - memBefore) / 1024 / 1024).toFixed(2)),
      outputBytes: Math.max(0, resolvedBytes),
    });

    return result;
  }

  public async measureAsync<T>(
    stage: string,
    items: number | ((result: T) => number),
    outputBytes: number | ((result: T) => number),
    fn: () => Promise<T>,
  ): Promise<T> {
    Bun.gc(true);
    const memBefore = process.memoryUsage().rss;
    const cpuBefore = process.cpuUsage();
    const startNs = Bun.nanoseconds();

    const result = await fn();

    const wallMs = Math.max(0.001, (Bun.nanoseconds() - startNs) / 1_000_000);
    const cpuDelta = process.cpuUsage(cpuBefore);
    const memAfter = process.memoryUsage().rss;
    const resolvedItems = typeof items === "function" ? items(result) : items;
    const resolvedBytes = typeof outputBytes === "function" ? outputBytes(result) : outputBytes;

    this.metrics.push({
      stage,
      items: Math.max(0, resolvedItems),
      wallMs: Number(wallMs.toFixed(2)),
      cpuUserMs: Number((cpuDelta.user / 1000).toFixed(2)),
      cpuSystemMs: Number((cpuDelta.system / 1000).toFixed(2)),
      rssDeltaMB: Number((Math.max(0, memAfter - memBefore) / 1024 / 1024).toFixed(2)),
      outputBytes: Math.max(0, resolvedBytes),
    });

    return result;
  }

  public formatMarkdown(options: MarkdownReportOptions = {}): string {
    const target = options.projectionTarget ?? 10_000_000;
    const targetLabel = target === 10_000_000 ? "10M" : target.toLocaleString();
    const cpuCount = Math.max(1, navigator.hardwareConcurrency || 1);
    const hostInfo = `${process.platform} ${process.arch} | ${cpuCount} vCPUs`;

    const rows = this.metrics.map((m) => {
      const safeItems = Math.max(1, m.items);
      const itemsPerSec = m.wallMs > 0 ? Math.round((m.items / m.wallMs) * 1000) : 0;
      const bytesPerItem = m.items > 0 ? Math.round(m.outputBytes / m.items) : 0;
      const ramPerItemBytes = (m.rssDeltaMB * 1024 * 1024) / safeItems;

      const projTimeMin = (((m.wallMs / safeItems) * target) / 1000 / 60).toFixed(1);
      const projRamGB = ((ramPerItemBytes * target) / 1024 ** 3).toFixed(2);
      const projDiskGB = ((bytesPerItem * target) / 1024 ** 3).toFixed(2);
      const sysPct = m.wallMs > 0 ? Math.round((m.cpuSystemMs / m.wallMs) * 100) : 0;

      return `| ${m.stage} | ${m.items.toLocaleString()} | ${m.wallMs} ms | ${m.cpuUserMs} / ${m.cpuSystemMs} ms (${sysPct}% sys) | ${itemsPerSec.toLocaleString()}/s | ${m.rssDeltaMB} MB | ${bytesPerItem.toLocaleString()} B | **${projTimeMin} min** | **${projRamGB} GB** | **${projDiskGB} GB** |`;
    });

    const sections: string[] = [
      `# ${options.title ?? "TinyToken Indexing Capacity Report"}`,
      `- **Timestamp:** ${this.runDate}`,
      `- **Environment:** ${hostInfo} (Bun ${Bun.version})`,
    ];
    if (options.sourceDir) sections.push(`- **Dataset:** \`${options.sourceDir}\``);
    if (options.archivePath) sections.push(`- **Archive:** \`${options.archivePath}\``);

    sections.push(
      ``,
      `## Stage Breakdown & ${targetLabel} Scale Projections`,
      `| Stage | Batch | Wall Time | CPU (User / Sys) | Throughput | RAM Delta | Output/Item | Est. ${targetLabel} Time | Est. ${targetLabel} RAM | Est. ${targetLabel} Disk |`,
      `| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
      ...rows,
    );

    if (options.pipelineReport) {
      const p = options.pipelineReport;
      const ratio = p.archiveSizeBytes > 0 ? (p.totalFileBytes / p.archiveSizeBytes).toFixed(1) : "0.0";
      sections.push(
        ``,
        `## 8-Stage Tokenization Pipeline Telemetry`,
        `- **Compression:** ${(p.totalFileBytes / (1024 * 1024)).toFixed(1)} MB raw → ${(p.archiveSizeBytes / (1024 * 1024)).toFixed(2)} MB archive (**${ratio}×** smaller, ${p.summary.totalTokens.toLocaleString()} tokens @ ${p.summary.tokensPerSecond} tok/s)`,
        `- **End-to-End Token Latency:** min \`${p.latency.minMs} ms\` · avg \`${p.latency.avgMs} ms\` · p50 \`${p.latency.p50Ms} ms\` · p95 \`${p.latency.p95Ms} ms\` · p99 \`${p.latency.p99Ms} ms\` · max \`${p.latency.maxMs} ms\``,
        `- **Primary Bottleneck:** ${p.summary.primaryBottleneck}`,
        ``,
        `| Internal Stage | Rate / Per-Item | Total Stage Time |`,
        `| :--- | ---: | ---: |`,
        `| File Read | ${p.fileReadingMbSec} MB/s | ${p.fileReadingTotalMs.toFixed(1)} ms |`,
        `| Sharp Decode + WebP | ${p.sharpMsPerImage} ms/img | ${p.sharpTotalMs.toFixed(1)} ms |`,
        `| DINOv3 ViT-S/16 | ${p.dinoMsPerImage} ms/img | ${p.dinoTotalMs.toFixed(1)} ms |`,
        `| 16×16 VQ Codebook | ${p.vqMsPerImage} ms/img | ${p.vqTotalMs.toFixed(1)} ms |`,
        `| Binary Encode + RS + Ed25519 | ${p.binaryEncodingMsPerToken} ms/tok | ${p.binaryEncodingTotalMs.toFixed(1)} ms |`,
        `| Binary Decode | ${p.binaryDecodingMsPerToken} ms/tok | ${p.binaryDecodingTotalMs.toFixed(1)} ms |`,
        `| Signature Verify | ${p.sigVerifyMsPerToken} ms/tok | ${p.sigVerifyTotalMs.toFixed(1)} ms |`,
        `| ZIP Archive Write | ${p.archiveWritingMbSec} MB/s | ${p.archiveWritingTotalMs.toFixed(1)} ms |`,
      );
    }

    if (options.coarseRows && options.coarseRows.length > 0) {
      sections.push(
        ``,
        `## Normalized Coarse Index Comparison (Real Dataset Embeddings)`,
        `| Mode | Bytes/Vec | Index RAM | Build Time | Avg Query | Real Recall@10 |`,
        `| :--- | ---: | ---: | ---: | ---: | ---: |`,
        ...options.coarseRows.map(
          (r) =>
            `| \`${r.mode}\` | ${r.bytesPerVec} B | ${(r.indexBytes / 1024).toFixed(1)} KB | ${r.buildMs.toFixed(2)} ms | ${r.queryAvgMs.toFixed(3)} ms | **${r.recallAt10Pct.toFixed(1)}%** |`,
        ),
      );
    }

    const highSys = this.metrics.filter((m) => m.wallMs > 0 && m.cpuSystemMs / m.wallMs > 0.3);
    sections.push(
      ``,
      `## Oracle VM Sizing Checkpoints (OCI Free ARM: 4 OCPUs / 24 GB RAM)`,
      `- **RAM Limit:** Keep **Est. ${targetLabel} RAM** under **20 GB** (out of 24 GB max) to avoid OOM kills during index reloads & SQLite sync.`,
      `- **CPU Scaling:** Divide single-threaded **Est. ${targetLabel} Time** by **4** when parallelizing across 4 OCPUs (already parallelized by \`APP_WORKER_COUNT\` during tokenization).`,
      `- **I/O Bottleneck Check:** ${highSys.length > 0 ? `⚠️ High kernel/sys time (>30%) in: ${highSys.map((m) => `\`${m.stage}\``).join(", ")} — batch disk writes or raise chunk sizes.` : "✅ All stages stayed under 30% CPU Sys time (compute-bound, not I/O-bound)."}`,
      ``,
    );

    return sections.join("\n");
  }

  public async saveMarkdownReport(
    filePath = "tinytoken-perf-report.md",
    options: MarkdownReportOptions = {},
  ): Promise<string> {
    const md = this.formatMarkdown(options);
    await Bun.write(filePath, md);
    return md;
  }
}

