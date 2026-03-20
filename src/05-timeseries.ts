/**
 * Step 5: Time series analysis of citation insularity.
 *
 * Tracks how thematic clustering and citation flow patterns evolve
 * year-by-year. Uses global centroids (computed from all years combined)
 * to ensure consistent cluster labeling across the time series.
 *
 * For each year:
 * - Assigns articles to clusters using global centroids
 * - Computes within-year silhouette score
 * - Measures intra- vs cross-cluster citation rates
 * - Tests against null model with chi-squared
 * - Reports journal composition per cluster
 *
 * Usage:
 *   bun run src/05-timeseries.ts
 *   bun run src/05-timeseries.ts --journals "RRQ,JLR,SSR,RW,WC,RTE"
 */

import { pg, ensureSchema } from "./db";
import { parseArgs } from "util";

// --- Vector math (same as 04-analyze.ts) ---

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
function norm(a: number[]): number {
  return Math.sqrt(dot(a, a));
}
function cosine(a: number[], b: number[]): number {
  const d = norm(a) * norm(b);
  return d === 0 ? 0 : dot(a, b) / d;
}
function vecAdd(a: number[], b: number[]): number[] {
  return a.map((v, i) => v + b[i]);
}
function vecScale(a: number[], s: number): number[] {
  return a.map((v) => v * s);
}
function vecZero(dim: number): number[] {
  return new Array(dim).fill(0);
}

// --- K-means (k=2 only, for global centroid computation) ---

interface KResult {
  assignments: number[];
  centroids: number[][];
  silhouette: number;
}

/**
 * Run k-means with k=2 and return the best result.
 * Used to compute stable global centroids across the full time range.
 */
function kmeans2(vectors: number[][]): KResult {
  const n = vectors.length;
  if (n < 4)
    return {
      assignments: new Array(n).fill(0),
      centroids: [vectors[0] ?? vecZero(3072)],
      silhouette: 0,
    };
  const dim = vectors[0].length;

  // k-means++ for k=2
  const c0 = [...vectors[Math.floor(Math.random() * n)]];
  const dists = vectors.map((v) => 1 - cosine(v, c0));
  const total = dists.reduce((s, d) => s + d, 0);
  let r = Math.random() * total,
    chosen = 0;
  for (let i = 0; i < n; i++) {
    r -= dists[i];
    if (r <= 0) {
      chosen = i;
      break;
    }
  }
  const c1 = [...vectors[chosen]];
  const centroids = [c0, c1];

  let assignments = new Array(n).fill(0);
  for (let iter = 0; iter < 50; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      const best =
        cosine(vectors[i], centroids[0]) >= cosine(vectors[i], centroids[1])
          ? 0
          : 1;
      if (assignments[i] !== best) {
        assignments[i] = best;
        changed = true;
      }
    }
    if (!changed) break;
    for (let c = 0; c < 2; c++) {
      let sum = vecZero(dim),
        count = 0;
      for (let i = 0; i < n; i++) {
        if (assignments[i] === c) {
          sum = vecAdd(sum, vectors[i]);
          count++;
        }
      }
      if (count > 0) centroids[c] = vecScale(sum, 1 / count);
    }
  }

  // Compute silhouette
  let silTotal = 0;
  for (let i = 0; i < n; i++) {
    let aSum = 0,
      aCount = 0,
      bSum = 0,
      bCount = 0;
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const d = 1 - cosine(vectors[i], vectors[j]);
      if (assignments[j] === assignments[i]) {
        aSum += d;
        aCount++;
      } else {
        bSum += d;
        bCount++;
      }
    }
    const a = aCount > 0 ? aSum / aCount : 0;
    const b = bCount > 0 ? bSum / bCount : 0;
    silTotal += b - a === 0 ? 0 : (b - a) / Math.max(a, b);
  }

  return { assignments, centroids, silhouette: silTotal / n };
}

// --- Main ---

async function main() {
  await ensureSchema();

  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      journals: { type: "string", default: "RRQ,JLR,SSR" },
    },
  });

  const targetJournals = values
    .journals!.split(",")
    .map((j) => j.trim().toUpperCase());

  console.log(`Time series analysis for: ${targetJournals.join(", ")}\n`);

  // Load all embedded articles for the target journals
  const journalPlaceholders = targetJournals
    .map((_, i) => `$${i + 1}`)
    .join(", ");
  const articles = await pg.unsafe(
    `
    SELECT doi, title, authors->0->>'family' as first_author,
           EXTRACT(YEAR FROM published_date)::int as year,
           journal, embedding::text
    FROM rrq_articles
    WHERE embedding IS NOT NULL
      AND journal IN (${journalPlaceholders})
      AND published_date IS NOT NULL
    ORDER BY published_date
  `,
    targetJournals,
  );

  // Group by year
  const byYear = new Map<number, typeof articles>();
  for (const a of articles) {
    if (!byYear.has(a.year)) byYear.set(a.year, []);
    byYear.get(a.year)!.push(a);
  }

  const years = [...byYear.keys()].sort();

  // Load citation edges
  const edges = await pg.unsafe(
    "SELECT citing_doi, cited_doi FROM rrq_citation_edges",
  );
  const edgeSet = new Map<string, string[]>();
  for (const e of edges) {
    if (!edgeSet.has(e.citing_doi)) edgeSet.set(e.citing_doi, []);
    edgeSet.get(e.citing_doi)!.push(e.cited_doi);
  }

  // Compute global k=2 centroids (stable reference across all years)
  const allVecs = articles.map((a: any) => JSON.parse(a.embedding) as number[]);
  let globalBest: KResult | null = null;
  for (let run = 0; run < 10; run++) {
    const r = kmeans2(allVecs);
    if (!globalBest || r.silhouette > globalBest.silhouette) globalBest = r;
  }
  const globalCentroids = globalBest!.centroids;

  // --- Year-by-year analysis ---

  console.log(
    "Year | Articles | Silhouette | C0 size | C1 size | Cross% | Expected% | Chi2 | Sig",
  );
  console.log(
    "-----|----------|------------|---------|---------|--------|-----------|------|----",
  );

  for (const year of years) {
    const yearArticles = byYear.get(year)!;
    if (yearArticles.length < 10) {
      console.log(
        `${year} |     ${String(yearArticles.length).padStart(4)} | (too few)  |         |         |        |           |      |`,
      );
      continue;
    }

    const vecs = yearArticles.map(
      (a: any) => JSON.parse(a.embedding) as number[],
    );
    const dois = yearArticles.map((a: any) => a.doi as string);

    // Assign using global centroids (consistent labeling across years)
    const assignments = vecs.map((v) =>
      cosine(v, globalCentroids[0]) >= cosine(v, globalCentroids[1]) ? 0 : 1,
    );

    const c0Size = assignments.filter((a) => a === 0).length;
    const c1Size = assignments.filter((a) => a === 1).length;

    // Within-year silhouette using global assignments
    let silTotal = 0;
    for (let i = 0; i < vecs.length; i++) {
      let aSum = 0,
        aCount = 0,
        bSum = 0,
        bCount = 0;
      for (let j = 0; j < vecs.length; j++) {
        if (j === i) continue;
        const d = 1 - cosine(vecs[i], vecs[j]);
        if (assignments[j] === assignments[i]) {
          aSum += d;
          aCount++;
        } else {
          bSum += d;
          bCount++;
        }
      }
      const a = aCount > 0 ? aSum / aCount : 0;
      const b = bCount > 0 ? bSum / bCount : 0;
      silTotal += b - a === 0 ? 0 : (b - a) / Math.max(a, b);
    }
    const silhouette = silTotal / vecs.length;

    // Citation flow: build cluster map for ALL articles (not just this year)
    const clusterOf = new Map<string, number>();
    for (let i = 0; i < articles.length; i++) {
      const v = JSON.parse((articles[i] as any).embedding);
      clusterOf.set(
        (articles[i] as any).doi,
        cosine(v, globalCentroids[0]) >= cosine(v, globalCentroids[1]) ? 0 : 1,
      );
    }

    let intra = 0,
      cross = 0;
    for (const doi of dois) {
      const cited = edgeSet.get(doi) ?? [];
      for (const citedDoi of cited) {
        const cFrom = clusterOf.get(doi);
        const cTo = clusterOf.get(citedDoi);
        if (cFrom === undefined || cTo === undefined) continue;
        if (cFrom === cTo) intra++;
        else cross++;
      }
    }

    const total = intra + cross;
    const expectedCross =
      c0Size > 0 && c1Size > 0
        ? (2 * c0Size * c1Size) / (yearArticles.length * yearArticles.length)
        : 0;
    const observedCross = total > 0 ? cross / total : 0;

    let chi2 = 0,
      sig = "";
    if (total > 5 && expectedCross > 0) {
      const expI = total * (1 - expectedCross);
      const expC = total * expectedCross;
      chi2 =
        Math.pow(intra - expI, 2) / expI + Math.pow(cross - expC, 2) / expC;
      sig =
        chi2 > 10.83
          ? "***"
          : chi2 > 6.63
            ? "**"
            : chi2 > 3.84
              ? "*"
              : "ns";
    }

    console.log(
      `${year} |     ${String(yearArticles.length).padStart(4)} |     ${silhouette.toFixed(4)} |    ${String(c0Size).padStart(4)} |    ${String(c1Size).padStart(4)} |  ${(observedCross * 100).toFixed(1).padStart(5)}% |     ${(expectedCross * 100).toFixed(1).padStart(5)}% | ${chi2.toFixed(1).padStart(5)} | ${sig}`,
    );
  }

  // --- Journal composition per cluster per year ---

  console.log(
    "\n\nYear | " +
      targetJournals.map((j) => `${j}_C0 | ${j}_C1`).join(" | "),
  );
  console.log(
    "-----|" + targetJournals.map(() => "------|------").join("|"),
  );

  for (const year of years) {
    const yearArticles = byYear.get(year)!;
    if (yearArticles.length < 10) continue;

    const vecs = yearArticles.map(
      (a: any) => JSON.parse(a.embedding) as number[],
    );
    const assignments = vecs.map((v) =>
      cosine(v, globalCentroids[0]) >= cosine(v, globalCentroids[1]) ? 0 : 1,
    );

    const parts: string[] = [String(year)];
    for (const j of targetJournals) {
      let c0 = 0,
        c1 = 0;
      for (let i = 0; i < yearArticles.length; i++) {
        if ((yearArticles[i] as any).journal === j) {
          if (assignments[i] === 0) c0++;
          else c1++;
        }
      }
      parts.push(`  ${String(c0).padStart(4)} |  ${String(c1).padStart(4)}`);
    }
    console.log(parts.join(" | "));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
