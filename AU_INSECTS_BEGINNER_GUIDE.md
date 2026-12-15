# Beginner Guide: Tokenizing & Searching Images with TinyToken
### Using existing TinyToken index of images collection: au_insects

This guide walks you step by step through turning a folder of  photos, using insects as interest group, into a portable, cryptographically signed **TinyToken** zip -archive, inspecting it, and searching it visually in the browser.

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

### 6. Configuring Extra Collections on Oracle VM (Linux)
`data/collections.json` is excluded in `.gitignore` so Windows paths don't overwrite Linux paths on deploy. Built-in `default-images` (`APP_IMAGE_DIR`) and `default-documents` (`APP_DOCUMENT_DIR`) always work automatically.

To add extra collections on Oracle, either:
- Set it in Oracle's `.env` (easiest, zero extra files):
  ```env
  TINYTOKEN_COLLECTIONS=au-insects-10000=/home/ubuntu/au_insects_10000
  ```
- Or create an Oracle-local `data/collections.json` on the VM with Linux paths (`git` will never overwrite it on `git pull`).

---

## 6. Scaling Up Beyond 1,000 Insects (2-Byte & 4-Byte Coarse Indexing)

Right now `au_insects` has 50 images, so TinyToken compares every insect directly in `< 1 ms`.

Once your insect database grows large (thousands to 100,000+ photos), TinyToken automatically uses a **two-step search** (`utils/coarseIndex.ts`):
1. **Fast coarse sieve:** Shrinks each 384-byte DINOv3 vector to just **2 bytes** or **4 bytes** in RAM, scans 100,000 insects in `~2–3 ms`, and keeps the top ~300–500 candidates.
2. **Exact re-ranking:** Scores those shortlisted candidates with the full 384-byte DINOv3 + 256-byte VQ grid so Top-10 accuracy stays virtually identical to a full scan.

### `.env` Settings (`APP_COARSE_INDEX_MODE` & `APP_COARSE_PRUNE_THRESHOLD`)

| Env Variable | Valid Values | Default | What It Controls |
| :--- | :--- | :--- | :--- |
| **`APP_COARSE_INDEX_MODE`** | `abq32` *(4 B/img)* · `abq16` *(2 B/img)* | `abq32` | Picks the in-RAM coarse sieve size. `abq16` enables **2-byte mode** immediately with zero training; `abq32` uses 4 bytes for slightly higher precision and speed. *(A trained 2-byte `rvq2` mode with `.idx` sidecar save/load is also built in `utils/coarseIndex.ts` for large 5k–100k+ corpora.)* |
| **`APP_COARSE_PRUNE_THRESHOLD`** | Any positive integer (e.g. `10`, `1000`, `5000`, `999999`) | `1000` | Minimum number of DINOv3 image tokens required before coarse pruning turns on. Set to `10` to test pruning on your 50-insect pilot; set very high (e.g. `999999`) to disable pruning and force exact scan. |

Example `.env` snippet to try **2-byte mode** right now on your 50 insects:
```env
APP_COARSE_INDEX_MODE=abq16
APP_COARSE_PRUNE_THRESHOLD=10
```
Restart `bun run start` and open `GET http://localhost:3000/api/stats` — look for the `coarseIndex` object (`active: true`, `mode: "abq16"`, `bytesInRam: 100`).

### 2-Byte Mode (`abq16` / `rvq2`): Plus & Minus

| Mode | Bytes / Insect (100k RAM) | 100k Scan Time | Top-10 Recall (Bench) | Plus (+) | Minus (−) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`abq16` (2-byte, live today)** | **2 B** (`200 KB`) | `~2.8 ms` | `99.0%` | **+ Half the RAM** of `abq32` (fits L2 cache even at 100k–500k insects)<br>**+ Zero training** — builds in milliseconds on boot<br>**+ Easy to switch** via `APP_COARSE_INDEX_MODE=abq16` | **− Larger candidate budget** (`500` vs `300`) needed to keep high recall, making it slightly slower than `abq32`<br>**− Slightly lower coarse accuracy** on very subtle look-alike species compared to `abq32` / `rvq2` |
| **`abq32` (4-byte, default)** | **4 B** (`400 KB`) | `~1.9 ms` | `99.5%` | **+ Fastest overall** (smaller re-rank shortlist of `300`)<br>**+ Higher recall** with zero training<br>**+ Still tiny RAM** (`400 KB` per 100k insects) | **− Uses 2× the index memory** of 2-byte mode (`400 KB` vs `200 KB` per 100k) |
| **`rvq2` (2-byte trained, for large DBs)** | **2 B** (`200 KB`) + `~1 MB` codebook | `~4.2 ms` | `100.0%` | **+ Best 2-byte accuracy** (`100%` R@10 in benchmark) by learning insect-specific centroids<br>**+ Tiny 2-byte codes** saveable to a portable `.idx` sidecar file | **− Needs a larger corpus** (5k–100k+ insects) to train 256 centroids meaningfully<br>**− Requires training step** and re-training if your domain shifts dramatically |

> **Beginner Rule of Thumb:** Leave defaults (`abq32`, threshold `1000`) for normal use. Switch to `APP_COARSE_INDEX_MODE=abq16` when you want the smallest possible **2-byte** RAM footprint with zero setup; upgrade to `rvq2` sidecar `.idx` once your insect DB reaches thousands of specimens.

---

## 7. Quick Troubleshooting

| Problem | Fix |
| :--- | :--- |
| **`401 Administrator authentication required`** | Your `.env` sets `TINYTOKEN_ADMIN_TOKEN`. Click **Unlock** in the web UI (or send `X-TinyToken-Admin-Token` in API calls). |
| **Backslashes fail in JSON paths on Windows** | Use forward slashes (`C:/Users/risto/Videos/au_insects`) or use the logical collection ID `"au-insects"` configured in [`data/collections.json`](data/collections.json). |
| **New archive doesn't show up in the gallery yet** | Building into `data/archives/` keeps your current gallery safe. Use **Ingest Archive** in the UI to switch to the new `.zip`. |
| **First run feels slow** | On the first run, `@huggingface/transformers` downloads and caches the DINOv3 ONNX weights into `.cache/`. Subsequent runs reuse the local cache. |
