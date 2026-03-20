/**
 * Step 2: Build citation network from raw references.
 *
 * Creates two types of citation edges:
 *
 * 1. **Direct DOI edges** (rrq_citation_edges): When article A's reference
 *    list contains a DOI that matches article B in our corpus.
 *
 * 2. **Author-mediated edges** (rrq_author_edges): When article A cites
 *    any work by an author who has published in our corpus. This captures
 *    cross-journal influence even when the cited work itself is outside
 *    our corpus. Uses (surname, initial) disambiguation to reduce false
 *    positives on common names.
 *
 * Usage:
 *   bun run src/02-build-network.ts
 */

import { pg, ensureSchema } from "./db";

async function main() {
  await ensureSchema();

  // ================================================================
  // Part 1: Direct citation edges (DOI-to-DOI within corpus)
  // ================================================================

  await pg.unsafe(`
    INSERT INTO rrq_citation_edges (citing_doi, cited_doi)
    SELECT DISTINCT r.source_doi, r.cited_doi
    FROM rrq_references r
    JOIN rrq_articles a ON a.doi = r.cited_doi
    WHERE r.cited_doi IS NOT NULL
    ON CONFLICT (citing_doi, cited_doi) DO NOTHING
  `);

  const [{ count: directEdges }] = await pg.unsafe(
    "SELECT COUNT(*)::int as count FROM rrq_citation_edges",
  );
  console.log(`Direct citation edges (DOI match): ${directEdges}`);

  // Breakdown by journal pair
  const edgesByJournal = await pg.unsafe(`
    SELECT a1.journal as from_journal, a2.journal as to_journal, COUNT(*)::int as edge_count
    FROM rrq_citation_edges e
    JOIN rrq_articles a1 ON a1.doi = e.citing_doi
    JOIN rrq_articles a2 ON a2.doi = e.cited_doi
    GROUP BY a1.journal, a2.journal
    ORDER BY edge_count DESC
  `);
  console.log("\n  Citation flow by journal pair:");
  for (const row of edgesByJournal) {
    console.log(`    ${row.from_journal} -> ${row.to_journal}: ${row.edge_count}`);
  }

  // ================================================================
  // Part 2: Author-mediated edges
  // ================================================================
  //
  // Build a corpus author index mapping (surname, initial) pairs to
  // determine which reference authors are also corpus-published authors.

  // Get all (family, initial) pairs from corpus article author lists
  const corpusAuthors = await pg.unsafe(`
    SELECT lower(trim(elem->>'family')) as family,
           left(lower(trim(elem->>'given')),1) as initial
    FROM rrq_articles, jsonb_array_elements(authors) as elem
    WHERE authors IS NOT NULL
      AND jsonb_typeof(authors) = 'array'
      AND elem->>'family' IS NOT NULL
      AND trim(elem->>'family') != ''
      AND elem->>'given' IS NOT NULL
      AND trim(elem->>'given') != ''
  `);

  // surname -> Set of initials in corpus
  const authorInitials = new Map<string, Set<string>>();
  for (const r of corpusAuthors) {
    const fam = r.family as string;
    const ini = r.initial as string;
    if (!authorInitials.has(fam)) authorInitials.set(fam, new Set());
    authorInitials.get(fam)!.add(ini);
  }

  // Plain surname set for authors with no given name in corpus
  const allAuthorRows = await pg.unsafe(`
    SELECT DISTINCT lower(trim(elem->>'family')) as family
    FROM rrq_articles, jsonb_array_elements(authors) as elem
    WHERE authors IS NOT NULL
      AND jsonb_typeof(authors) = 'array'
      AND elem->>'family' IS NOT NULL
      AND trim(elem->>'family') != ''
  `);
  const allSurnames = new Set(allAuthorRows.map((r: any) => r.family as string));

  // Surnames with multiple initials require initial-level disambiguation
  const ambiguousSurnames = new Set<string>();
  for (const [fam, inits] of authorInitials) {
    if (inits.size > 1) ambiguousSurnames.add(fam);
  }

  console.log(`\nPublished unique author surnames (all journals): ${allSurnames.size}`);
  console.log(`Disambiguated (surname, initial) pairs: ${corpusAuthors.length}`);
  console.log(`Ambiguous surnames (>1 initial): ${ambiguousSurnames.size}`);

  /**
   * Check if a (surname, initial?) pair matches a corpus author.
   * - If initial is available and surname is ambiguous: require initial match
   * - If initial is available and surname is unambiguous: match
   * - If no initial and surname is ambiguous: reject (too noisy)
   * - If no initial and surname is unambiguous: match
   */
  function matchesCorpusAuthor(surname: string, initial: string | null): boolean {
    if (!allSurnames.has(surname)) return false;
    if (initial) {
      const inits = authorInitials.get(surname);
      return inits ? inits.has(initial) : false;
    }
    return !ambiguousSurnames.has(surname);
  }

  /**
   * Parse (surname, initial) pairs from an unstructured reference string.
   * Handles APA-style patterns like:
   *   "Surname, F. M., Surname, F., & Surname, F. (Year)"
   *   "Surname F., Surname F., & Surname F. (Year)"
   */
  function parseAuthorsFromUnstructured(
    text: string,
  ): Array<{ surname: string; initial: string | null }> {
    const authors: Array<{ surname: string; initial: string | null }> = [];

    // Find everything before the year parenthetical
    const yearMatch = text.match(/^(.*?)\(?(?:19|20)\d{2}/);
    if (!yearMatch) return authors;
    let authorPart = yearMatch[1];

    // Clean up common noise
    authorPart = authorPart.replace(/&/g, ",").replace(/\band\b/gi, ",");

    // Strategy 1: APA style "Surname, F. M." (comma after surname)
    const apaPattern =
      /([A-Z][a-z\u00E0-\u00F6\u00F8-\u00FF\u2019\u2010-]+(?:\s[A-Z][a-z\u00E0-\u00F6\u00F8-\u00FF\u2019\u2010-]+)*)\s*,\s*([A-Z])\s*\./g;
    let match;
    while ((match = apaPattern.exec(authorPart)) !== null) {
      const surname = match[1].toLowerCase().trim();
      const initial = match[2].toLowerCase();
      if (surname.length >= 2) authors.push({ surname, initial });
    }
    if (authors.length > 0) return authors;

    // Strategy 2: "Surname F." (no comma between surname and initial)
    const noCommaPattern =
      /([A-Z][a-z\u00E0-\u00F6\u00F8-\u00FF\u2019\u2010-]+(?:\s[A-Z][a-z\u00E0-\u00F6\u00F8-\u00FF\u2019\u2010-]+)*)\s+([A-Z])\s*\./g;
    while ((match = noCommaPattern.exec(authorPart)) !== null) {
      const surname = match[1].toLowerCase().trim();
      const initial = match[2].toLowerCase();
      if (surname.length >= 2) authors.push({ surname, initial });
    }
    if (authors.length > 0) return authors;

    // Strategy 3: Fallback -- first capitalized word as surname (no initial)
    const fallback = authorPart.match(/^([A-Z][a-z\u00E0-\u00F6\u00F8-\u00FF\u2019\u2010-]+)/);
    if (fallback) {
      authors.push({ surname: fallback[1].toLowerCase().trim(), initial: null });
    }

    return authors;
  }

  /**
   * Parse (surname, initial) from the structured `author` field.
   * Typically "Surname F." or "Surname F. M."
   */
  function parseStructuredAuthor(
    author: string,
  ): { surname: string; initial: string | null } {
    const m = author.match(
      /^([A-Za-z\u00E0-\u00F6\u00F8-\u00FF\u2019\u2010-]+(?:\s[A-Za-z\u00E0-\u00F6\u00F8-\u00FF\u2019\u2010-]+)*)\s*,?\s*([A-Z])?/,
    );
    if (m) {
      return {
        surname: m[1].toLowerCase().trim(),
        initial: m[2] ? m[2].toLowerCase() : null,
      };
    }
    return { surname: author.toLowerCase().trim(), initial: null };
  }

  // Process all references that have author information
  const refs = await pg.unsafe(`
    SELECT id, source_doi, cited_doi, author, unstructured
    FROM rrq_references
    WHERE author IS NOT NULL OR unstructured IS NOT NULL
  `);

  let authorEdgeCount = 0;
  let multiAuthorRefs = 0;
  let disambiguatedMatches = 0;
  const edgeSet = new Set<string>(); // Dedup: "citing_doi|surname|initial"

  for (const ref of refs) {
    const candidates: Array<{ surname: string; initial: string | null }> = [];

    // From structured author field (first author only)
    if (ref.author) {
      candidates.push(parseStructuredAuthor(ref.author));
    }

    // From unstructured text (all authors)
    if (ref.unstructured) {
      const parsed = parseAuthorsFromUnstructured(ref.unstructured);
      for (const p of parsed) {
        // Avoid duplicate of the structured author
        if (candidates.length > 0 && candidates[0].surname === p.surname) continue;
        candidates.push(p);
      }
    }

    if (candidates.length > 1) multiAuthorRefs++;

    for (const { surname, initial } of candidates) {
      if (!matchesCorpusAuthor(surname, initial)) continue;
      if (initial && ambiguousSurnames.has(surname)) disambiguatedMatches++;

      const edgeKey = `${ref.source_doi}|${surname}|${initial || ""}`;
      if (edgeSet.has(edgeKey)) continue;
      edgeSet.add(edgeKey);

      try {
        await pg.unsafe(
          `INSERT INTO rrq_author_edges (citing_doi, cited_author_family, cited_author_initial, cited_doi, cited_unstructured)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT DO NOTHING`,
          [ref.source_doi, surname, initial, ref.cited_doi, ref.unstructured],
        );
        authorEdgeCount++;
      } catch {
        // Skip constraint violations
      }
    }
  }

  const [{ count: totalAuthorEdges }] = await pg.unsafe(
    "SELECT COUNT(*)::int as count FROM rrq_author_edges",
  );
  console.log(`\nAuthor-mediated citation edges: ${totalAuthorEdges}`);
  console.log(`  Multi-author references parsed: ${multiAuthorRefs}`);
  console.log(`  Edges from disambiguated (surname+initial) matches: ${disambiguatedMatches}`);

  // ================================================================
  // Summary statistics
  // ================================================================

  console.log("\n--- Most cited articles (direct DOI match, all journals) ---");
  const topCited = await pg.unsafe(`
    SELECT a.doi, a.journal, a.title, a.authors->0->>'family' as first_author,
           COUNT(*)::int as times_cited
    FROM rrq_citation_edges e
    JOIN rrq_articles a ON a.doi = e.cited_doi
    GROUP BY a.doi, a.journal, a.title, a.authors
    ORDER BY times_cited DESC
    LIMIT 15
  `);
  for (const row of topCited) {
    console.log(
      `  [${row.times_cited}x] [${row.journal}] ${row.first_author} - ${row.title?.slice(0, 75)}...`,
    );
  }

  // Per-journal summary
  const journalStats = await pg.unsafe(`
    SELECT journal, COUNT(*)::int as total,
           COUNT(*) FILTER (WHERE abstract IS NOT NULL)::int as with_abstract,
           COUNT(*) FILTER (WHERE embedding IS NOT NULL)::int as with_embedding
    FROM rrq_articles
    GROUP BY journal
    ORDER BY journal
  `);
  console.log("\n--- Per-journal article counts ---");
  for (const row of journalStats) {
    console.log(
      `  ${row.journal}: ${row.total} total, ${row.with_abstract} with abstract, ${row.with_embedding} embedded`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
