/**
 * Step 4: Cluster analysis and citation insularity testing.
 *
 * Performs k-means clustering (k=2..5) on article embedding vectors using
 * cosine similarity, then analyzes whether citation patterns show
 * "insularity" -- do articles preferentially cite within their own
 * thematic cluster more than a null model would predict?
 *
 * Key outputs:
 * - Silhouette scores for each k to identify optimal cluster count
 * - Cluster characterization (most representative articles per cluster)
 * - Bridge articles (closest to the overall centroid)
 * - Citation flow analysis with chi-squared test against null model
 *
 * Usage:
 *   bun run src/04-analyze.ts                  # All journals combined + each individually
 *   bun run src/04-analyze.ts --journal RRQ    # Single journal
 *   bun run src/04-analyze.ts --journal ALL    # All combined + each individually
 */

import { pg, ensureSchema } from "./db";
import { parseArgs } from "util";

// ===================================================================
// Vector math utilities
// ===================================================================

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

// ===================================================================
// K-Means clustering (cosine distance, k-means++ init)
// ===================================================================

interface KMeansResult {
  k: number;
  assignments: number[];
  centroids: number[][];
  silhouette: number;
  iterations: number;
}

/**
 * K-means clustering with k-means++ initialization and cosine similarity.
 * Returns cluster assignments, centroids, and silhouette score.
 */
function kmeans(vectors: number[][], k: number, maxIter = 100): KMeansResult {
  const n = vectors.length;
  const dim = vectors[0].length;

  // k-means++ initialization: pick first centroid randomly, then
  // pick subsequent centroids with probability proportional to
  // distance from nearest existing centroid
  const centroids: number[][] = [];
  const usedIdx = new Set<number>();
  const first = Math.floor(Math.random() * n);
  centroids.push([...vectors[first]]);
  usedIdx.add(first);

  for (let c = 1; c < k; c++) {
    const dists = vectors.map((v, i) => {
      if (usedIdx.has(i)) return 0;
      let minD = Infinity;
      for (const cent of centroids) {
        const d = 1 - cosine(v, cent);
        if (d < minD) minD = d;
      }
      return minD;
    });
    const total = dists.reduce((s, d) => s + d, 0);
    let r = Math.random() * total;
    let chosen = 0;
    for (let i = 0; i < n; i++) {
      r -= dists[i];
      if (r <= 0) {
        chosen = i;
        break;
      }
    }
    centroids.push([...vectors[chosen]]);
    usedIdx.add(chosen);
  }

  let assignments = new Array(n).fill(0);
  let iterations = 0;

  for (let iter = 0; iter < maxIter; iter++) {
    iterations = iter + 1;
    let changed = false;

    // Assign each point to nearest centroid
    for (let i = 0; i < n; i++) {
      let bestK = 0,
        bestSim = -Infinity;
      for (let c = 0; c < k; c++) {
        const sim = cosine(vectors[i], centroids[c]);
        if (sim > bestSim) {
          bestSim = sim;
          bestK = c;
        }
      }
      if (assignments[i] !== bestK) {
        assignments[i] = bestK;
        changed = true;
      }
    }

    if (!changed) break;

    // Recompute centroids as mean of assigned vectors
    for (let c = 0; c < k; c++) {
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

  return {
    k,
    assignments,
    centroids,
    silhouette: computeSilhouette(vectors, assignments, k),
    iterations,
  };
}

/**
 * Compute mean silhouette score.
 * For each point: a = mean intra-cluster distance, b = mean nearest-cluster distance.
 * Silhouette = (b - a) / max(a, b). Range [-1, 1], higher = better separation.
 */
function computeSilhouette(
  vectors: number[][],
  assignments: number[],
  k: number,
): number {
  const n = vectors.length;
  if (n <= k) return 0;

  let totalSil = 0;
  for (let i = 0; i < n; i++) {
    const myCluster = assignments[i];

    // a: mean distance to same-cluster points
    let aSum = 0,
      aCount = 0;
    for (let j = 0; j < n; j++) {
      if (j !== i && assignments[j] === myCluster) {
        aSum += 1 - cosine(vectors[i], vectors[j]);
        aCount++;
      }
    }
    const a = aCount > 0 ? aSum / aCount : 0;

    // b: mean distance to nearest other cluster
    let b = Infinity;
    for (let c = 0; c < k; c++) {
      if (c === myCluster) continue;
      let bSum = 0,
        bCount = 0;
      for (let j = 0; j < n; j++) {
        if (assignments[j] === c) {
          bSum += 1 - cosine(vectors[i], vectors[j]);
          bCount++;
        }
      }
      if (bCount > 0) {
        const avg = bSum / bCount;
        if (avg < b) b = avg;
      }
    }
    if (b === Infinity) b = 0;

    totalSil += b - a === 0 ? 0 : (b - a) / Math.max(a, b);
  }
  return totalSil / n;
}

// ===================================================================
// Chi-squared test for citation insularity
// ===================================================================

/**
 * One-sample chi-squared test: is the observed cross-cluster citation
 * rate significantly different from what we'd expect by chance?
 *
 * expectedCrossRate = 2 * n0 * n1 / N^2 (probability of randomly
 * picking one article from each cluster).
 */
function chiSquaredTest(
  intra: number,
  cross: number,
  expectedCrossRate: number,
): { chi2: number; sig: string } {
  const total = intra + cross;
  if (total === 0) return { chi2: 0, sig: "n/a" };
  const expIntra = total * (1 - expectedCrossRate);
  const expCross = total * expectedCrossRate;
  const chi2 =
    Math.pow(intra - expIntra, 2) / expIntra +
    Math.pow(cross - expCross, 2) / expCross;

  let sig = "not significant";
  if (chi2 > 10.83) sig = "p < 0.001";
  else if (chi2 > 6.63) sig = "p < 0.01";
  else if (chi2 > 3.84) sig = "p < 0.05";
  return { chi2, sig };
}

// ===================================================================
// Main analysis
// ===================================================================

interface ArticleRow {
  doi: string;
  title: string;
  first_author: string;
  year: string;
  volume: string;
  journal: string;
  embedding: string;
}

function parseEmbedding(raw: string): number[] {
  return JSON.parse(raw);
}

/**
 * Run the full analysis for a given journal (or "ALL" for combined).
 */
async function runAnalysis(journalFilter: string) {
  const isAll = journalFilter === "ALL";
  const whereClause = isAll ? "" : "AND journal = $1";
  const params = isAll ? [] : [journalFilter];

  const articles = (await pg.unsafe(
    `
    SELECT doi, title, authors->0->>'family' as first_author,
           EXTRACT(YEAR FROM published_date)::text as year,
           volume, journal, embedding::text
    FROM rrq_articles
    WHERE embedding IS NOT NULL ${whereClause}
    ORDER BY doi
  `,
    params,
  )) as ArticleRow[];

  const label = isAll ? "ALL JOURNALS" : journalFilter;
  console.log(`\n${"=".repeat(60)}`);
  console.log(`  Analysis: ${label} (${articles.length} embedded articles)`);
  console.log(`${"=".repeat(60)}\n`);

  if (articles.length < 10) {
    console.log("Too few articles for meaningful clustering.");
    return;
  }

  // Journal composition (for combined analysis)
  if (isAll) {
    const counts = new Map<string, number>();
    for (const a of articles)
      counts.set(a.journal, (counts.get(a.journal) ?? 0) + 1);
    console.log("Journal composition:");
    for (const [j, c] of [...counts.entries()].sort())
      console.log(`  ${j}: ${c}`);
    console.log("");
  }

  const vectors = articles.map((a) => parseEmbedding(a.embedding));

  // --- K-means for k=2..5 (5 restarts each, keep best silhouette) ---

  console.log("=== K-Means Clustering ===\n");
  const results: KMeansResult[] = [];
  for (const k of [2, 3, 4, 5]) {
    let best: KMeansResult | null = null;
    for (let run = 0; run < 5; run++) {
      const result = kmeans(vectors, k);
      if (!best || result.silhouette > best.silhouette) best = result;
    }
    results.push(best!);
    const sizes = Array.from(
      { length: k },
      (_, c) => best!.assignments.filter((a) => a === c).length,
    );
    console.log(
      `k=${k}: silhouette=${best!.silhouette.toFixed(4)}, sizes=[${sizes.join(", ")}], iterations=${best!.iterations}`,
    );
  }

  const bestK = results.reduce((a, b) =>
    a.silhouette > b.silhouette ? a : b,
  );
  console.log(`\nBest silhouette: k=${bestK.k} (${bestK.silhouette.toFixed(4)})`);

  // Use k=2 for the binary insularity analysis
  const twoCluster = results.find((r) => r.k === 2)!;

  // Store cluster assignments in database
  const method = `kmeans_k2_${label.toLowerCase()}`;
  await pg.unsafe("DELETE FROM rrq_clusters WHERE method = $1", [method]);
  for (let i = 0; i < articles.length; i++) {
    const dist =
      1 - cosine(vectors[i], twoCluster.centroids[twoCluster.assignments[i]]);
    await pg.unsafe(
      `INSERT INTO rrq_clusters (doi, cluster_id, distance_to_centroid, method) VALUES ($1, $2, $3, $4)`,
      [articles[i].doi, twoCluster.assignments[i], dist, method],
    );
  }

  // --- Cluster characterization ---

  console.log("\n=== Cluster Characterization (k=2) ===\n");
  for (let c = 0; c < 2; c++) {
    const members = articles
      .map((a, i) => ({
        ...a,
        idx: i,
        sim: cosine(vectors[i], twoCluster.centroids[c]),
      }))
      .filter((_, i) => twoCluster.assignments[i] === c)
      .sort((a, b) => b.sim - a.sim);

    console.log(`--- Cluster ${c} (${members.length} articles) ---`);

    // Journal breakdown within cluster (for ALL mode)
    if (isAll) {
      const jCounts = new Map<string, number>();
      for (const m of members)
        jCounts.set(m.journal, (jCounts.get(m.journal) ?? 0) + 1);
      const breakdown = [...jCounts.entries()]
        .sort()
        .map(([j, n]) => `${j}:${n}`)
        .join(", ");
      console.log(`  Journals: ${breakdown}`);
    }

    console.log("  Most representative:");
    for (const m of members.slice(0, 7)) {
      const jTag = isAll ? `[${m.journal}] ` : "";
      console.log(
        `    [${m.sim.toFixed(3)}] ${jTag}${m.first_author} (${m.year}) ${m.title?.slice(0, 80)}`,
      );
    }
    console.log("");
  }

  // --- Bridge articles (closest to overall centroid) ---

  const overallCentroid = vecScale(
    vectors.reduce((sum, v) => vecAdd(sum, v), vecZero(vectors[0].length)),
    1 / vectors.length,
  );
  const bridgeArticles = articles
    .map((a, i) => ({ ...a, sim: cosine(vectors[i], overallCentroid) }))
    .sort((a, b) => b.sim - a.sim);

  console.log("=== Bridge Articles (closest to overall centroid) ===\n");
  for (const a of bridgeArticles.slice(0, 7)) {
    const jTag = isAll ? `[${a.journal}] ` : "";
    console.log(
      `  [${a.sim.toFixed(3)}] ${jTag}${a.first_author} (${a.year}) ${a.title?.slice(0, 85)}`,
    );
  }

  // --- Citation flow analysis ---

  const clusterOf = new Map<string, number>();
  for (let i = 0; i < articles.length; i++)
    clusterOf.set(articles[i].doi, twoCluster.assignments[i]);

  // Build author -> cluster mapping (majority cluster of their articles)
  const authorCluster = new Map<string, number>();
  {
    const authorArticles = await pg.unsafe(`
      SELECT lower(trim(elem->>'family')) as family, a.doi
      FROM rrq_articles a, jsonb_array_elements(a.authors) as elem
      WHERE authors IS NOT NULL AND jsonb_typeof(authors) = 'array'
        AND elem->>'family' IS NOT NULL AND trim(elem->>'family') != ''
    `);
    const authorClusters = new Map<string, number[]>();
    for (const row of authorArticles) {
      const c = clusterOf.get(row.doi);
      if (c === undefined) continue;
      if (!authorClusters.has(row.family))
        authorClusters.set(row.family, []);
      authorClusters.get(row.family)!.push(c);
    }
    for (const [author, clusters] of authorClusters) {
      const counts = new Map<number, number>();
      for (const c of clusters) counts.set(c, (counts.get(c) ?? 0) + 1);
      let best = 0,
        bestCount = 0;
      for (const [c, n] of counts) {
        if (n > bestCount) {
          best = c;
          bestCount = n;
        }
      }
      authorCluster.set(author, best);
    }
  }

  console.log("\n=== Citation Flow Analysis (k=2) ===\n");

  // Direct DOI edges
  const doiSet = new Set(articles.map((a) => a.doi));
  const directEdges = await pg.unsafe(
    "SELECT citing_doi, cited_doi FROM rrq_citation_edges",
  );
  let intra = 0,
    cross = 0,
    unmapped = 0;
  for (const e of directEdges) {
    if (!doiSet.has(e.citing_doi) && !doiSet.has(e.cited_doi)) continue;
    const cFrom = clusterOf.get(e.citing_doi);
    const cTo = clusterOf.get(e.cited_doi);
    if (cFrom === undefined || cTo === undefined) {
      unmapped++;
      continue;
    }
    if (cFrom === cTo) intra++;
    else cross++;
  }

  // Author-mediated edges
  const authorEdges = await pg.unsafe(
    "SELECT citing_doi, cited_author_family FROM rrq_author_edges",
  );
  let aIntra = 0,
    aCross = 0,
    aUnmapped = 0;
  for (const e of authorEdges) {
    if (!doiSet.has(e.citing_doi)) continue;
    const cFrom = clusterOf.get(e.citing_doi);
    const cTo = authorCluster.get(e.cited_author_family);
    if (cFrom === undefined || cTo === undefined) {
      aUnmapped++;
      continue;
    }
    if (cFrom === cTo) aIntra++;
    else aCross++;
  }

  // Null model: expected cross-cluster rate under random citation
  const c0Size = twoCluster.assignments.filter((a) => a === 0).length;
  const c1Size = twoCluster.assignments.filter((a) => a === 1).length;
  const expectedCross =
    (2 * c0Size * c1Size) / (articles.length * articles.length);

  const totalDirect = intra + cross;
  console.log(`--- Direct DOI citation edges ---`);
  console.log(
    `Total: ${totalDirect}${unmapped > 0 ? ` (${unmapped} unmapped)` : ""}`,
  );
  console.log(
    `  Intra-cluster: ${intra} (${totalDirect > 0 ? ((intra / totalDirect) * 100).toFixed(1) : 0}%)`,
  );
  console.log(
    `  Cross-cluster: ${cross} (${totalDirect > 0 ? ((cross / totalDirect) * 100).toFixed(1) : 0}%)`,
  );

  const totalAuthor = aIntra + aCross;
  console.log(`\n--- Author-mediated edges ---`);
  console.log(
    `Total: ${totalAuthor}${aUnmapped > 0 ? ` (${aUnmapped} unmapped)` : ""}`,
  );
  console.log(
    `  Intra-cluster: ${aIntra} (${totalAuthor > 0 ? ((aIntra / totalAuthor) * 100).toFixed(1) : 0}%)`,
  );
  console.log(
    `  Cross-cluster: ${aCross} (${totalAuthor > 0 ? ((aCross / totalAuthor) * 100).toFixed(1) : 0}%)`,
  );

  console.log(`\n--- Null model ---`);
  console.log(
    `  Expected cross-cluster: ${(expectedCross * 100).toFixed(1)}%`,
  );

  for (const [lbl, i, c] of [
    ["Direct DOI", intra, cross] as const,
    ["Author-mediated", aIntra, aCross] as const,
  ]) {
    if (i + c === 0) continue;
    const { chi2, sig } = chiSquaredTest(i, c, expectedCross);
    const observed = c / (i + c);
    console.log(
      `\n  ${lbl}: observed=${(observed * 100).toFixed(1)}% cross, chi2=${chi2.toFixed(2)} (${sig})`,
    );
    console.log(
      observed < expectedCross
        ? `    >> Citation insularity CONFIRMED`
        : `    >> No citation insularity detected`,
    );
  }

  // Best-k characterization if different from k=2
  if (bestK.k !== 2) {
    console.log(`\n=== Cluster Characterization (best k=${bestK.k}) ===\n`);
    for (let c = 0; c < bestK.k; c++) {
      const members = articles
        .map((a, i) => ({
          ...a,
          sim: cosine(vectors[i], bestK.centroids[c]),
        }))
        .filter((_, i) => bestK.assignments[i] === c)
        .sort((a, b) => b.sim - a.sim);
      console.log(`--- Cluster ${c} (${members.length} articles) ---`);
      if (isAll) {
        const jc = new Map<string, number>();
        for (const m of members)
          jc.set(m.journal, (jc.get(m.journal) ?? 0) + 1);
        console.log(
          `  Journals: ${[...jc.entries()]
            .sort()
            .map(([j, n]) => `${j}:${n}`)
            .join(", ")}`,
        );
      }
      for (const m of members.slice(0, 5)) {
        const jTag = isAll ? `[${m.journal}] ` : "";
        console.log(
          `  [${m.sim.toFixed(3)}] ${jTag}${m.first_author} (${m.year}) ${m.title?.slice(0, 80)}`,
        );
      }
      console.log("");
    }
  }
}

async function main() {
  await ensureSchema();

  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      journal: { type: "string", default: "ALL" },
    },
  });

  const journal = values.journal!.toUpperCase();

  if (journal === "ALL" || journal === "EACH") {
    // Run per-journal analysis first, then combined
    const journals = await pg.unsafe(`
      SELECT DISTINCT journal FROM rrq_articles WHERE embedding IS NOT NULL ORDER BY journal
    `);

    if (journal === "EACH" || journal === "ALL") {
      for (const row of journals) {
        await runAnalysis(row.journal);
      }
    }

    if (journal === "ALL") {
      await runAnalysis("ALL");
    }
  } else {
    await runAnalysis(journal);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
