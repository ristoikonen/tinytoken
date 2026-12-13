#!/usr/bin/env bun
/**
 * TinyToken Insect Dataset Downloader
 * Downloads the large (1024px) JPEGs for all species in au_insects.sqlite 
 * with no limit, using a concurrent worker pool so it pulls static files 
 * from S3 quickly while staying completely resumable.
 *
 * Usage:
 *   bun run download_images.ts
 */
import { Database } from "bun:sqlite";

interface SpeciesQueueItem {
    taxon_id: number;
    scientific_name: string;
    photo_url: string;
}

const db = new Database("au_insects.sqlite");
const IMAGE_DIR = (Bun.argv[2] ?? "./images").replace(/\\/g, "/").replace(/\/+$/, "");
const CONCURRENCY = 8; // S3 static CDN handles 8-12 concurrent downloads easily

// 1. Add tracking columns to SQLite if they don't exist yet
const cols = db.query("PRAGMA table_info(species)").all() as { name: string }[];
if (cols.length === 0) {
    throw new Error("Table 'species' not found in au_insects.sqlite. Run scripts/fetch_au_insects.ts first from the same directory.");
}
const colNames = new Set(cols.map((c) => c.name));

if (!colNames.has("local_path")) db.run("ALTER TABLE species ADD COLUMN local_path TEXT");
if (!colNames.has("download_status")) db.run("ALTER TABLE species ADD COLUMN download_status TEXT");

// 2. Query all species that haven't been downloaded yet, ordered by observation count
const queue = db
    .query(`
    SELECT taxon_id, scientific_name, photo_url
    FROM species
    WHERE photo_url IS NOT NULL
      AND (download_status IS NULL OR download_status != 'ok')
    ORDER BY observations_count DESC
  `)
    .all() as SpeciesQueueItem[];

console.log(`Found ${queue.length} species pending image download.`);

const updateStatus = db.prepare(`
  UPDATE species
  SET local_path = $local_path, download_status = $status
  WHERE taxon_id = $taxon_id
`);

let cursor = 0;
let completed = 0;
let failed = 0;

function getExtension(url: string): string {
    const cleanUrl = url.split("?")[0] ?? "";
    const ext = cleanUrl.split(".").pop()?.toLowerCase();
    if (ext && ["jpg", "jpeg", "png", "webp"].includes(ext)) return ext;
    return "jpg";
}

async function downloadOne(item: SpeciesQueueItem) {
    const ext = getExtension(item.photo_url);
    const fileName = `${item.taxon_id}.${ext}`;
    const filePath = `${IMAGE_DIR}/${fileName}`;

    try {
        const headers = {
            "User-Agent": "Tinytoken-AU-Insect-Harvester/1.0 (contact: local-dev)",
        };
        let res = await fetch(item.photo_url, { headers });

        // Fallback to 'medium' if 'large' doesn't exist on older uploads
        if (res.status === 404 && item.photo_url.includes("/large.")) {
            const fallbackUrl = item.photo_url.replace("/large.", "/medium.");
            res = await fetch(fallbackUrl, { headers });
        }

        if (!res.ok) {
            updateStatus.run({
                $taxon_id: item.taxon_id,
                $local_path: null,
                $status: `http_${res.status}`,
            });
            failed++;
            return;
        }

        const buffer = await res.arrayBuffer();
        await Bun.write(filePath, buffer);

        updateStatus.run({
            $taxon_id: item.taxon_id,
            $local_path: filePath,
            $status: "ok",
        });
        completed++;
    } catch (err) {
        updateStatus.run({
            $taxon_id: item.taxon_id,
            $local_path: null,
            $status: "error",
        });
        failed++;
    }
}

async function worker() {
    while (cursor < queue.length) {
        const index = cursor++;
        const item = queue[index];
        if (!item) break;
        await downloadOne(item);

        const totalProcessed = completed + failed;
        if (totalProcessed % 100 === 0 || totalProcessed === queue.length) {
            console.log(
                `Progress: ${totalProcessed} / ${queue.length} | Downloaded: ${completed} | Failed: ${failed}`
            );
        }
    }
}

// 3. Run concurrent workers
const startTime = Date.now();
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
console.log(`\nFinished in ${elapsedSec}s! Downloaded: ${completed} | Failed: ${failed}`);
