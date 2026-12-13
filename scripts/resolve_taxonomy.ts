#!/usr/bin/env bun
/**
 * TinyToken Insect taxonomy resolution
 * extracts all unique ancestor IDs from your species table, 
 * batch-fetches them in chunks of 30 from /v1/taxa/{ids}, 
 * caches them in a taxa table, and backfills family and genus on your species rows.
 *
 * Usage:
 *   bun run resolve_taxonomy.ts
 */
import { Database } from "bun:sqlite";

const db = new Database("au_insects.sqlite");

// 1. Add family and genus columns if they don't exist yet
const cols = db.query("PRAGMA table_info(species)").all() as { name: string }[];
if (cols.length === 0) {
    throw new Error("Table 'species' not found in au_insects.sqlite. Run scripts/fetch_au_insects.ts first from the same directory.");
}
const colNames = new Set(cols.map((c) => c.name));

if (!colNames.has("family")) db.run("ALTER TABLE species ADD COLUMN family TEXT");
if (!colNames.has("genus")) db.run("ALTER TABLE species ADD COLUMN genus TEXT");

// 2. Create a local lookup cache for ancestor taxa
db.run(`
  CREATE TABLE IF NOT EXISTS taxa (
    taxon_id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    rank TEXT NOT NULL,
    common_name TEXT
  )
`);

// 3. Collect all unique ancestor IDs across all species
const rows = db.query("SELECT ancestry FROM species WHERE ancestry != ''").all() as { ancestry: string }[];
const allIds = new Set<number>();

for (const row of rows) {
    for (const part of row.ancestry.split("/")) {
        const id = Number(part);
        if (id > 0) allIds.add(id);
    }
}

// Filter out IDs already cached in the taxa table
const cachedRows = db.query("SELECT taxon_id FROM taxa").all() as { taxon_id: number }[];
const cachedIds = new Set(cachedRows.map((r) => r.taxon_id));
const missingIds = Array.from(allIds).filter((id) => !cachedIds.has(id));

console.log(`Total unique ancestor IDs: ${allIds.size} | Missing from cache: ${missingIds.length}`);

const insertTaxon = db.prepare(`
  INSERT OR REPLACE INTO taxa (taxon_id, name, rank, common_name)
  VALUES ($taxon_id, $name, $rank, $common_name)
`);

interface INatTaxonSummary {
    id: number;
    name: string;
    rank: string;
    preferred_common_name?: string | null;
}

interface INatTaxaResponse {
    results?: INatTaxonSummary[];
}

const insertBatch = db.transaction((taxaList: INatTaxonSummary[]) => {
    for (const t of taxaList) {
        insertTaxon.run({
            $taxon_id: t.id,
            $name: t.name,
            $rank: t.rank,
            $common_name: t.preferred_common_name ?? null,
        });
    }
});

const CHUNK_SIZE = 30; // iNaturalist allows up to 30 comma-separated IDs per call
const RATE_LIMIT_MS = 1100;

// 4. Batch-fetch missing ancestor taxa
for (let i = 0; i < missingIds.length; i += CHUNK_SIZE) {
    const chunk = missingIds.slice(i, i + CHUNK_SIZE);
    const url = `https://api.inaturalist.org/v1/taxa/${chunk.join(",")}`;

    const res = await fetch(url, {
        headers: {
            "User-Agent": "Tinytoken-AU-Insect-Harvester/1.0 (contact: local-dev)",
        },
    });

    if (res.status === 429) {
        console.warn("Rate limited (429). Sleeping 15s...");
        await Bun.sleep(15000);
        i -= CHUNK_SIZE;
        continue;
    }

    if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching taxa batch at index ${i}`);
    }

    const data = (await res.json()) as INatTaxaResponse;
    insertBatch(data.results ?? []);

    console.log(`Resolved ${Math.min(i + CHUNK_SIZE, missingIds.length)} / ${missingIds.length} ancestor taxa`);
    await Bun.sleep(RATE_LIMIT_MS);
}

// 5. Backfill family and genus columns on the species table
console.log("\nBackfilling family and genus onto species...");

const allTaxa = db.query("SELECT taxon_id, name, rank FROM taxa").all() as {
    taxon_id: number;
    name: string;
    rank: string;
}[];

const taxonMap = new Map<number, { name: string; rank: string }>();
for (const t of allTaxa) {
    taxonMap.set(t.taxon_id, { name: t.name, rank: t.rank });
}

const speciesRows = db.query("SELECT taxon_id, ancestry FROM species").all() as {
    taxon_id: number;
    ancestry: string;
}[];

const updateSpecies = db.prepare(`
  UPDATE species SET family = $family, genus = $genus WHERE taxon_id = $taxon_id
`);

const backfillTx = db.transaction(() => {
    for (const sp of speciesRows) {
        let family: string | null = null;
        let genus: string | null = null;

        for (const part of (sp.ancestry ?? "").split("/")) {
            const info = taxonMap.get(Number(part));
            if (!info) continue;
            if (info.rank === "family") family = info.name;
            if (info.rank === "genus") genus = info.name;
        }

        updateSpecies.run({
            $taxon_id: sp.taxon_id,
            $family: family,
            $genus: genus,
        });
    }
});

backfillTx();

const stats = db
    .query("SELECT COUNT(*) as total, COUNT(family) as with_family, COUNT(genus) as with_genus FROM species")
    .get() as { total: number; with_family: number; with_genus: number };

console.log(`Done! Total: ${stats.total} | With Family: ${stats.with_family} | With Genus: ${stats.with_genus}`);
