#!/usr/bin/env bun
/**
 * TinyToken Insect Dataset Downloader
 * Partitions Australian insects by major taxonomic order to avoid iNaturalist's 10,000-record pagination cap, 
 * respects the 1-request-per-second rate limit,  
 * saves unique species metadata along with high-resolution (large) image URLs into SQLite.
 *
 * Usage:
 *   bun run fetch_au_insects.ts
 */

import { Database } from "bun:sqlite";

const db = new Database("au_insects.sqlite");

db.run(`
  CREATE TABLE IF NOT EXISTS species (
    taxon_id INTEGER PRIMARY KEY,
    scientific_name TEXT NOT NULL,
    common_name TEXT,
    order_name TEXT NOT NULL,
    ancestry TEXT NOT NULL,
    observations_count INTEGER NOT NULL,
    photo_url TEXT,
    photo_license TEXT,
    wikipedia_url TEXT
  )
`);

// Major Australian Insecta orders (avoids the 10k pagination limit per query)
const INSECT_ORDERS: Record<string, number> = {
  Lepidoptera: 47157,   // Butterflies & Moths
  Coleoptera: 47208,    // Beetles
  Hymenoptera: 47201,   // Bees, Wasps, Ants
  Diptera: 47822,       // Flies
  Hemiptera: 47744,     // True Bugs
  Orthoptera: 47651,    // Grasshoppers & Crickets
  Odonata: 47792,       // Dragonflies & Damselflies
  Neuroptera: 48763,    // Lacewings & Antlions
  Mantodea: 48112,      // Mantises
  Phasmatodea: 47198,   // Stick Insects
  Blattodea: 81769,     // Cockroaches & Termites
};

const PLACE_ID = 6744; // Australia
const PER_PAGE = 500;
const RATE_LIMIT_MS = 1100; // ~55 req/min (iNaturalist limit is 60/min)

const upsertSpecies = db.prepare(`
  INSERT INTO species (
    taxon_id, scientific_name, common_name, order_name,
    ancestry, observations_count, photo_url, photo_license, wikipedia_url
  ) VALUES (
    $taxon_id, $scientific_name, $common_name, $order_name,
    $ancestry, $observations_count, $photo_url, $photo_license, $wikipedia_url
  )
  ON CONFLICT(taxon_id) DO UPDATE SET
    observations_count = excluded.observations_count,
    photo_url = COALESCE(excluded.photo_url, species.photo_url)
`);

interface INatPhoto {
  url?: string | null;
  medium_url?: string | null;
  license_code?: string | null;
}

interface INatTaxon {
  id: number;
  name: string;
  preferred_common_name?: string | null;
  ancestry?: string | null;
  wikipedia_url?: string | null;
  default_photo?: INatPhoto | null;
}

interface INatSpeciesCountItem {
  count?: number;
  taxon?: INatTaxon | null;
}

interface INatSpeciesCountsResponse {
  total_results: number;
  results?: INatSpeciesCountItem[];
}

const insertBatch = db.transaction((rows: INatSpeciesCountItem[], orderName: string) => {
  for (const item of rows) {
    const taxon = item.taxon;
    if (!taxon) continue;

    // Upgrade 'square' thumbnail to 'large' (1024px)
    const rawUrl: string | null = taxon.default_photo?.medium_url ?? taxon.default_photo?.url ?? null;
    const largeUrl = rawUrl ? rawUrl.replace(/\/(square|medium)\./, "/large.") : null;

    upsertSpecies.run({
      $taxon_id: taxon.id,
      $scientific_name: taxon.name,
      $common_name: taxon.preferred_common_name ?? null,
      $order_name: orderName,
      $ancestry: taxon.ancestry ?? "",
      $observations_count: item.count ?? 0,
      $photo_url: largeUrl,
      $photo_license: taxon.default_photo?.license_code ?? null,
      $wikipedia_url: taxon.wikipedia_url ?? null,
    });
  }
});

async function fetchOrder(orderName: string, orderId: number) {
  let page = 1;
  let totalFetched = 0;
  let totalResults = Infinity;

  console.log(`\n--- Fetching ${orderName} (taxon_id=${orderId}) ---`);

  while (totalFetched < totalResults) {
    // Safety guard for iNaturalist's 10,000 result offset ceiling
    if (page * PER_PAGE > 10000) {
      console.warn(`Reached 10,000 API offset limit for ${orderName}. Sub-partition by family if needed.`);
      break;
    }

    const url = new URL("https://api.inaturalist.org/v1/observations/species_counts");
    url.searchParams.set("taxon_id", String(orderId));
    url.searchParams.set("place_id", String(PLACE_ID));
    url.searchParams.set("quality_grade", "research");
    url.searchParams.set("hrank", "species");
    url.searchParams.set("lrank", "species");
    url.searchParams.set("per_page", String(PER_PAGE));
    url.searchParams.set("page", String(page));

    const res = await fetch(url.toString(), {
      headers: {
        "User-Agent": "Tinytoken-AU-Insect-Harvester/1.0 (contact: local-dev)",
      },
    });

    if (res.status === 429) {
      console.warn("Rate limited (429). Sleeping 15s...");
      await Bun.sleep(15000);
      continue;
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on ${orderName} page ${page}`);
    }

    const data = (await res.json()) as INatSpeciesCountsResponse;
    totalResults = data.total_results;
    const results = data.results ?? [];

    if (results.length === 0) break;

    insertBatch(results, orderName);
    totalFetched += results.length;

    console.log(`[${orderName}] Page ${page}: Saved ${totalFetched} / ${totalResults} species`);

    page++;
    await Bun.sleep(RATE_LIMIT_MS);
  }
}

async function main() {
  for (const [orderName, orderId] of Object.entries(INSECT_ORDERS)) {
    await fetchOrder(orderName, orderId);
  }

  const count = db.query("SELECT COUNT(*) as total FROM species").get() as { total: number };
  console.log(`\nDone! Total unique Australian insect species in SQLite: ${count.total}`);
}

main().catch(console.error);
