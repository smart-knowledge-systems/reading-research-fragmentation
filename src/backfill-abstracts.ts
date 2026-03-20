/**
 * Backfill missing abstracts from OpenAlex.
 *
 * CrossRef often lacks abstracts, especially for older articles. OpenAlex
 * stores abstracts as inverted indexes and has much better coverage. This
 * script finds articles missing abstracts and batch-fetches them from the
 * OpenAlex API (up to 50 DOIs per request).
 *
 * Usage:
 *   bun run src/backfill-abstracts.ts
 *   bun run src/backfill-abstracts.ts --journal RRQ
 */

import { pg, ensureSchema } from "./db";
import { parseArgs } from "util";

const DELAY_MS = 200; // Polite delay between OpenAlex requests

/**
 * Convert an OpenAlex inverted index abstract to plain text.
 * Format: { "word": [position1, position2, ...], ... }
 */
function invertedIndexToText(inv: Record<string, number[]>): string {
  const words: [number, string][] = [];
  for (const [word, positions] of Object.entries(inv)) {
    for (const pos of positions) {
      words.push([pos, word]);
    }
  }
  words.sort((a, b) => a[0] - b[0]);
  return words.map(([, w]) => w).join(" ");
}

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      journal: { type: "string" },
    },
  });

  await ensureSchema();

  // Find articles missing abstracts, optionally filtered by journal
  const whereJournal = values.journal ? "AND journal = $1" : "";
  const params = values.journal ? [values.journal.toUpperCase()] : [];

  const missing = await pg.unsafe(
    `SELECT doi FROM rrq_articles WHERE abstract IS NULL ${whereJournal} ORDER BY doi`,
    params,
  );

  console.log(`Articles missing abstracts${values.journal ? ` (${values.journal})` : ""}: ${missing.length}`);
  if (missing.length === 0) return;

  // Batch fetch from OpenAlex (up to 50 DOIs per request)
  let updated = 0;
  const batchSize = 50;

  for (let i = 0; i < missing.length; i += batchSize) {
    const batch = missing.slice(i, i + batchSize);
    const dois = batch.map((r: any) => r.doi as string);

    // OpenAlex accepts pipe-separated DOI filter
    const doiFilter = dois.map((d: string) => `https://doi.org/${d}`).join("|");
    const url = `https://api.openalex.org/works?filter=doi:${encodeURIComponent(doiFilter)}&per_page=${batchSize}&select=doi,abstract_inverted_index`;

    const resp = await fetch(url);
    if (!resp.ok) {
      console.error(`  OpenAlex error ${resp.status} for batch ${Math.floor(i / batchSize) + 1}`);
      continue;
    }

    const data = (await resp.json()) as any;

    for (const work of data.results ?? []) {
      if (!work.abstract_inverted_index) continue;

      const abstract = invertedIndexToText(work.abstract_inverted_index);
      if (!abstract) continue;

      // Normalize DOI to lowercase without prefix
      const doi = work.doi?.replace("https://doi.org/", "").toLowerCase();
      if (!doi) continue;

      await pg.unsafe(
        "UPDATE rrq_articles SET abstract = $1 WHERE doi = $2 AND abstract IS NULL",
        [abstract, doi],
      );
      updated++;
    }

    console.log(`  Batch ${Math.floor(i / batchSize) + 1}: ${data.results?.length ?? 0} results from OpenAlex`);

    if (i + batchSize < missing.length) {
      await new Promise((r) => setTimeout(r, DELAY_MS));
    }
  }

  console.log(`\nUpdated ${updated} abstracts from OpenAlex`);

  // Report coverage
  const [{ count: totalWithAbstract }] = await pg.unsafe(
    `SELECT COUNT(*)::int as count FROM rrq_articles WHERE abstract IS NOT NULL ${whereJournal}`,
    params,
  );
  const [{ count: totalArticles }] = await pg.unsafe(
    `SELECT COUNT(*)::int as count FROM rrq_articles ${values.journal ? "WHERE journal = $1" : ""}`,
    params,
  );
  console.log(`${values.journal ?? "All"}: ${totalWithAbstract}/${totalArticles} with abstracts`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
