/**
 * Step 1: Fetch journal articles from the CrossRef API.
 *
 * Queries CrossRef for all journal-article records within a date range for a
 * given journal (identified by ISSN). Stores article metadata and raw reference
 * lists in PostgreSQL.
 *
 * Usage:
 *   bun run src/01-fetch-articles.ts --journal RRQ --from 2014 --to 2024
 *   bun run src/01-fetch-articles.ts --issn 1234-5678 --from 2014 --to 2024
 *
 * Supported journal codes (with their electronic ISSNs):
 *   RRQ  - Reading Research Quarterly          (primary)
 *   JLR  - Journal of Literacy Research         (primary)
 *   SSR  - Scientific Studies of Reading         (primary)
 *   RW   - Reading & Writing                     (control)
 *   WC   - Written Communication                 (control)
 *   RTE  - Research in the Teaching of English   (control)
 *   RER  - Review of Educational Research        (contextual)
 *   AERJ - Am. Educational Research Journal      (contextual)
 *   ER   - Educational Researcher                (contextual)
 *   JEP  - Journal of Educational Psychology     (contextual)
 *
 * Set CROSSREF_EMAIL for polite-pool access (faster rate limits).
 */

import { pg, ensureSchema } from "./db";
import { parseArgs } from "util";

const ROWS_PER_PAGE = 100;
const DELAY_MS = 150; // Be polite to CrossRef

/** Journal short codes mapped to electronic ISSNs */
const JOURNALS: Record<string, string> = {
  // Primary journals (reading research focus)
  RRQ: "1936-2722",
  JLR: "1554-8430",
  SSR: "1532-799X",
  // Control journals (related literacy/writing fields)
  RW: "1573-0905",
  WC: "1552-8472",
  RTE: "1943-2348",
  // Contextual journals (broad education research)
  RER: "1935-1046",
  AERJ: "1935-1011",
  ER: "1935-102X",
  JEP: "1939-2176",
};

// --- CrossRef response types ---

interface CrossRefAuthor {
  given?: string;
  family?: string;
  sequence?: string;
}

interface CrossRefReference {
  DOI?: string;
  unstructured?: string;
  author?: string;
  year?: string;
  "article-title"?: string;
  "journal-title"?: string;
}

interface CrossRefWork {
  DOI: string;
  title?: string[];
  abstract?: string;
  author?: CrossRefAuthor[];
  published?: { "date-parts"?: number[][] };
  volume?: string;
  issue?: string;
  "references-count"?: number;
  reference?: CrossRefReference[];
  type?: string;
}

// --- Helpers ---

/** Extract a YYYY-MM-DD date string from a CrossRef work's published field */
function parseDate(work: CrossRefWork): string | null {
  const parts = work.published?.["date-parts"]?.[0];
  if (!parts?.length) return null;
  const [y, m = 1, d = 1] = parts;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Strip JATS/XML tags from CrossRef abstract HTML */
function stripJats(html: string | undefined): string | null {
  if (!html) return null;
  return html.replace(/<[^>]+>/g, "").trim() || null;
}

/** Fetch one page of results from CrossRef */
async function fetchPage(
  issn: string,
  from: string,
  to: string,
  offset: number,
  email: string,
): Promise<{ items: CrossRefWork[]; totalResults: number }> {
  const url = new URL(`https://api.crossref.org/journals/${issn}/works`);
  url.searchParams.set("filter", `from-pub-date:${from},until-pub-date:${to}`);
  url.searchParams.set("rows", String(ROWS_PER_PAGE));
  url.searchParams.set("offset", String(offset));
  if (email) url.searchParams.set("mailto", email);

  const resp = await fetch(url.toString());
  if (!resp.ok) throw new Error(`CrossRef ${resp.status}: ${resp.statusText}`);
  const data = await resp.json();
  return {
    items: data.message.items as CrossRefWork[],
    totalResults: data.message["total-results"] as number,
  };
}

// --- Main ---

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      from: { type: "string", default: "2014" },
      to: { type: "string", default: "2024" },
      journal: { type: "string", default: "RRQ" },
      issn: { type: "string" },
    },
  });

  const journal = values.journal!.toUpperCase();
  const issn = values.issn ?? JOURNALS[journal];
  if (!issn) {
    console.error(
      `Unknown journal "${journal}". Known: ${Object.keys(JOURNALS).join(", ")}. Or pass --issn.`,
    );
    process.exit(1);
  }

  const fromDate = `${values.from}-01-01`;
  const toDate = `${values.to}-12-31`;
  const email = process.env.CROSSREF_EMAIL ?? "";

  console.log(`Fetching ${journal} (ISSN ${issn}) articles from ${fromDate} to ${toDate}...`);
  await ensureSchema();

  let offset = 0;
  let totalResults = Infinity;
  let articleCount = 0;
  let refCount = 0;
  let skippedNonArticle = 0;

  while (offset < totalResults) {
    const { items, totalResults: total } = await fetchPage(
      issn, fromDate, toDate, offset, email,
    );
    totalResults = total;
    console.log(
      `  Page ${Math.floor(offset / ROWS_PER_PAGE) + 1}: ${items.length} items (${totalResults} total)`,
    );

    for (const work of items) {
      // Only process journal articles (skip editorials, reviews, etc.)
      if (work.type && work.type !== "journal-article") {
        skippedNonArticle++;
        continue;
      }

      const doi = work.DOI.toLowerCase();
      const title = work.title?.[0] ?? null;
      const abstract = stripJats(work.abstract);
      const authors = work.author?.length
        ? work.author.map((a) => ({
            given: a.given ?? null,
            family: a.family ?? null,
            sequence: a.sequence ?? null,
          }))
        : null;
      const pubDate = parseDate(work);
      const volume = work.volume ?? null;
      const issue = work.issue ?? null;
      const refCountVal = work["references-count"] ?? null;

      // Insert article (skip if DOI already exists)
      const result = await pg.unsafe(
        `INSERT INTO rrq_articles (doi, title, abstract, authors, published_date, volume, issue, reference_count, journal)
         VALUES ($1, $2, $3, $4::jsonb, $5::date, $6, $7, $8, $9)
         ON CONFLICT (doi) DO NOTHING
         RETURNING id`,
        [doi, title, abstract, authors ? JSON.stringify(authors) : null, pubDate, volume, issue, refCountVal, journal],
      );

      if (result.length > 0) {
        articleCount++;

        // Insert all references from this article
        if (work.reference?.length) {
          for (const ref of work.reference) {
            const citedDoi = ref.DOI?.toLowerCase() ?? null;
            await pg.unsafe(
              `INSERT INTO rrq_references (source_doi, cited_doi, unstructured, author, year, article_title, journal_title)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [
                doi,
                citedDoi,
                ref.unstructured ?? null,
                ref.author ?? null,
                ref.year ?? null,
                ref["article-title"] ?? null,
                ref["journal-title"] ?? null,
              ],
            );
            refCount++;
          }
        }
      }
    }

    offset += ROWS_PER_PAGE;
    if (offset < totalResults) {
      await new Promise((r) => setTimeout(r, DELAY_MS));
    }
  }

  // Summary
  console.log(`\nDone.`);
  console.log(`  Articles inserted: ${articleCount}`);
  console.log(`  References inserted: ${refCount}`);
  console.log(`  Non-articles skipped: ${skippedNonArticle}`);

  const [{ count: totalArticles }] = await pg.unsafe(
    "SELECT COUNT(*)::int as count FROM rrq_articles WHERE journal = $1",
    [journal],
  );
  const [{ count: withAbstract }] = await pg.unsafe(
    "SELECT COUNT(*)::int as count FROM rrq_articles WHERE journal = $1 AND abstract IS NOT NULL",
    [journal],
  );
  console.log(`\n${journal} totals: ${totalArticles} articles (${withAbstract} with abstracts)`);

  const [{ count: allArticles }] = await pg.unsafe(
    "SELECT COUNT(*)::int as count FROM rrq_articles",
  );
  const [{ count: allRefs }] = await pg.unsafe(
    "SELECT COUNT(*)::int as count FROM rrq_references",
  );
  console.log(`DB totals: ${allArticles} articles, ${allRefs} references`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
