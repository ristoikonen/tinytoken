# Beginner Guide: Tokenizing & Searching `au_insects` with TinyToken

This guide walks you step by step through turning a folder of insect photos (`C:\Users\risto\Videos\au_insects`) into a portable, cryptographically signed **TinyToken** archive (`.zip`), inspecting it, and searching it visually in the browser.

---

## 1. What Is a TinyToken Archive?

Instead of loading hundreds of megabytes of raw JPEGs into memory, TinyToken compresses each photo into a single self-contained binary **token** (always **under 25 KB**). Each token packs:

- **Visual fingerprint (DINOv3 ViT-S/16, 384 bytes)** — lets TinyToken find visually similar insects even under different lighting or camera angles.
- **Spatial color map (16×16 VQ Grid, 256 bytes)** — captures where colors sit in the photo for microsecond filtering.
- **Tiny preview image (WebP/AVIF)** — lets you browse photos instantly without needing the original folder.
- **Metadata & cryptographic signature (Ed25519 + SHA-256 Merkle root)** — proves every token is intact and untampered.

All tokens are bundled into one standard `.zip` file that you can share, back up, or hot-swap into the TinyToken viewer at any time.

---

## 2. What Was Already Built for You

Your 50 downloaded Australian insect photos have already been registered as a collection and tokenized into a real archive:

| Item | Value |
| :--- | :--- |
| **Source folder** | `C:\Users\risto\Videos\au_insects` (50 `.jpg` files, `12.7 MB` total) |
| **Registered collection** | `au-insects` in [`data/collections.json`](data/collections.json) |
| **Output archive** | `data/archives/au_insects_2026-12-12_182147_50tok.zip` |
| **Archive size** | `656.8 KB` (`672,568` bytes — **~19.8× smaller** than the originals) |
| **Token sizes** | Min `5.2 KB` · Avg `13.3 KB` · Max `18.0 KB` (all 50 well under the `25 KB` cap) |
| **Integrity & AI status** | `50 / 50` Ed25519 verified · `50 / 50` DINOv3 384-byte embeddings · CRC-32 `0x70704DC3` |
| **Build speed** | `5.51 s` total (`9.1 tokens/sec`) · RAM load time: `40.5 ms` |

> **Note:** Your existing default `./data/tokens.zip` was **not** overwritten. The new insect archive lives safely in `data/archives/` until you decide to load it into the dashboard.

---

## 3. Prerequisites (First-Time Setup)

Open PowerShell or Terminal in the `tinytoken` repository folder and make sure [Bun](https://bun.sh) is installed:

```powershell
bun --version
bun install
```

---

## 4. Method A — Using the Web Dashboard (Easiest for Beginners)

### Step 1: Start the TinyToken Server
```powershell
bun run start
```
Open your browser and go to: **http://localhost:3000**

*(If `TINYTOKEN_ADMIN_TOKEN` is set in your `.env` file, click the **Unlock** button in the top-right header and enter your admin token before creating or swapping archives.)*

### Step 2: Load the `au_insects` Archive (Hot-Swap)
1. Click **Ingest Archive** in the dashboard toolbar.
2. Select `data/archives/au_insects_2026-12-12_182147_50tok.zip` from your computer.
3. TinyToken validates the ZIP and switches the active gallery immediately — **without erasing** any labels or object recipes you have already taught.

### Step 3: Search Visually & Teach Insect Labels
- **Find similar insects:** Click any insect card and trigger **Similar** search. TinyToken fuses DINOv3 shape similarity (`85%`) with VQ color layout (`15%`) to rank the closest matches in milliseconds.
- **Filter by name:** Type a genus or species (for example `Myrmecia` or `Nacaduba`) into the search box.
- **Teach an object:** Open an insect, draw a bounding box around the insect, give it a label (e.g., `"Bull Ant"`), and save. That learned recipe transfers automatically if you later load a bigger insect archive.

### Step 4: Build a Fresh Archive Anytime from the UI
When you download more insect photos into `C:\Users\risto\Videos\au_insects` (or another folder):
1. In the **Create Archive (Images & Docs)** panel, type an archive name (for example `au_insects`).
2. Add your folder path (`C:/Users/risto/Videos/au_insects`) or select the `au-insects` collection.
3. Click **Create Archive**. TinyToken saves a timestamped archive automatically in `data/archives/` using the naming pattern:
   `au_insects_YYYY-MM-DD_HHMMSS_<count>tok.zip`

---

## 5. Method B — Using the Terminal (CLI & Bun)

### 1. Verify an Archive's Integrity
Checks ZIP structure, token count, CRC-32 checksum, and `GF28` magic bytes:
```powershell
bun run cli.ts archive verify ./data/archives/au_insects_2026-12-12_182147_50tok.zip
```

### 2. Inspect Tokens Without Decompressing Anything
Reads binary headers straight from the archive in microseconds:
```powershell
bun run cli.ts struct ./data/archives/au_insects_2026-12-12_182147_50tok.zip --limit 10
```

You can also extract a single field (such as `uuid`, `merkle`, `dims`, `model`, or `vq`):
```powershell
bun run cli.ts struct ./data/archives/au_insects_2026-12-12_182147_50tok.zip -f dims --limit 10
```

### 3. List All Saved Archives
```powershell
bun run cli.ts archive list
```

### 4. Re-Tokenize `au_insects` from the Command Line (Without Replacing Active `tokens.zip`)
Whenever you add new images to `C:\Users\risto\Videos\au_insects`, run this Bun one-liner from the repo root:

```powershell
bun -e '
import { Win11TokenPipeline } from "./utils/indexer";
import { AllowedFileTypes } from "./models/token";
import { syncArchiveRegistry, getAppArchiveDir } from "./utils/archiveManager";

const srcDir = "C:/Users/risto/Videos/au_insects";
const archiveDir = getAppArchiveDir();
const tmpPath = `${archiveDir}/.au_insects_build.tmp.zip`;

const pipeline = new Win11TokenPipeline({
  sourceDirectory: srcDir,
  documentDirectory: "./__no_docs__",
  outputZipPath: tmpPath,
  dataDirectory: "./data",
  useZip: true,
  allowedExtensions: AllowedFileTypes.list(),
  maxTokenSizeKb: 25,
});

const res = await pipeline.buildTokenArchive({ folders: [srcDir] });

const now = new Date();
const pad = (n: number) => String(n).padStart(2, "0");
const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const finalPath = `${archiveDir}/au_insects_${stamp}_${res.totalTokens}tok.zip`;

await Bun.write(finalPath, Bun.file(tmpPath));
await Bun.file(tmpPath).unlink();
await syncArchiveRegistry();

console.log(`Created ${finalPath} (${res.totalTokens} tokens, ${(res.archiveBytes / 1024).toFixed(1)} KB)`);
'
```

### 5. Create an Archive via the HTTP API (Using the Registered `au-insects` Collection)
With `bun run start` running in another terminal:
```powershell
curl.exe -X POST http://localhost:3000/api/archive/create `
  -H "Content-Type: application/json" `
  -H "Origin: http://localhost:3000" `
  -d '{"collectionIds":["au-insects"],"archiveName":"au_insects"}'
```

---

## 6. Scaling Up Beyond 1,000 Insects (Automatic Coarse Indexing)

Right now `au_insects` has 50 images, so TinyToken scores every insect directly in `< 1 ms`.

Once your insect database grows past **1,000 images**, TinyToken's built-in **ABQ-32 coarse vector index** (`utils/coarseIndex.ts`) turns on automatically:
- Uses just **4 bytes per insect** in RAM (`400 KB` for 100,000 insects).
- Prunes 100,000 insects down to the top candidates in **~2 ms**, then re-ranks with exact 384-byte DINOv3 + 256-byte VQ scoring.
- You can check its live status anytime at `GET http://localhost:3000/api/stats` (look for the `coarseIndex` object) or tune the threshold with `COARSE_PRUNE_THRESHOLD` in `.env`.

---

## 7. Quick Troubleshooting

| Problem | Fix |
| :--- | :--- |
| **`401 Administrator authentication required`** | Your `.env` sets `TINYTOKEN_ADMIN_TOKEN`. Click **Unlock** in the web UI (or send `X-TinyToken-Admin-Token` in API calls). |
| **Backslashes fail in JSON paths on Windows** | Use forward slashes (`C:/Users/risto/Videos/au_insects`) or use the logical collection ID `"au-insects"` configured in [`data/collections.json`](data/collections.json). |
| **New archive doesn't show up in the gallery yet** | Building into `data/archives/` keeps your current gallery safe. Use **Ingest Archive** in the UI to switch to the new `.zip`. |
| **First run feels slow** | On the first run, `@huggingface/transformers` downloads and caches the DINOv3 ONNX weights into `.cache/`. Subsequent runs reuse the local cache. |
