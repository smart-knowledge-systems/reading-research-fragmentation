# Reading Research Fragmentation

Bibliometric analysis pipeline that investigates **citation insularity** in reading research journals. The analysis asks: do reading researchers cite within thematic silos more than we would expect by chance?

## What This Does

This pipeline:

1. **Fetches** article metadata and reference lists from CrossRef for 10 education/reading research journals
2. **Backfills** missing abstracts from OpenAlex
3. **Builds** a citation network with two edge types: direct DOI matches and author-mediated links
4. **Embeds** article abstracts using OpenAI's `text-embedding-3-large` model (3072 dimensions)
5. **Clusters** articles using k-means (cosine similarity, k-means++ initialization) and tests whether citation patterns show statistically significant insularity via chi-squared tests
6. **Tracks** how citation insularity evolves year-by-year using stable global centroids

## Analysis Design

### Journal Tiers

| Tier | Journals | Purpose |
|------|----------|---------|
| **Primary** | RRQ, JLR | Core reading research journals under investigation |
| **Control** | SSR | publishes exclusively within the cognitive-empirical tradition |
| **Contextual** | RW, WC, RTE, RER, AERJ, ER, JEP | Broad education research baseline |

### Citation Edge Types

- **Direct DOI edges**: Article A's reference list contains a DOI matching Article B in the corpus
- **Author-mediated edges**: Article A cites any work by an author who has published in the corpus (uses surname + initial disambiguation for common names)

### Insularity Testing

For each k=2 clustering:
- **Null model**: Expected cross-cluster citation rate = 2 * n0 * n1 / N^2
- **Chi-squared test**: Compares observed vs expected cross-cluster rates
- If observed cross-cluster rate < expected, citation insularity is confirmed

## Prerequisites

- [Bun](https://bun.sh) runtime (v1.0+)
- PostgreSQL (v14+) with [pgvector](https://github.com/pgvector/pgvector) extension
- OpenAI API key (for embedding generation)

## Setup

```bash
# Clone and install dependencies
git clone https://github.com/smart-knowledge-systems/reading-research-fragmentation.git
cd reading-research-fragmentation
bun install

# Create the PostgreSQL database
createdb reading_research

# Set environment variables
export PGDATABASE=reading_research
export OPENAI_API_KEY=sk-...
export CROSSREF_EMAIL=your@email.com  # Optional: for polite-pool access
```

## Running the Pipeline

Run each step sequentially. Each script is idempotent and can be re-run safely.

### Step 1: Fetch articles from CrossRef

```bash
# Fetch each journal (repeat for all journals you want to analyze)
bun run step:fetch -- --journal RRQ --from 2012 --to 2026
bun run step:fetch -- --journal JLR --from 2012 --to 2026
bun run step:fetch -- --journal SSR --from 2012 --to 2026
bun run step:fetch -- --journal RW --from 2012 --to 2026
bun run step:fetch -- --journal WC --from 2012 --to 2026
bun run step:fetch -- --journal RTE --from 2012 --to 2026
bun run step:fetch -- --journal RER --from 2012 --to 2026
bun run step:fetch -- --journal AERJ --from 2012 --to 2026
bun run step:fetch -- --journal ER --from 2012 --to 2026
bun run step:fetch -- --journal JEP --from 2012 --to 2026
```

### Step 2: Backfill missing abstracts from OpenAlex

```bash
bun run step:backfill
# Or per-journal: bun run step:backfill -- --journal RRQ
```

### Step 3: Build citation network

```bash
bun run step:network
```

### Step 4: Generate embeddings

```bash
bun run step:embed
```

### Step 5: Run cluster analysis

```bash
bun run step:analyze                     # All journals + each individually
bun run step:analyze -- --journal RRQ    # Single journal only
```

### Step 6: Time series analysis

```bash
bun run step:timeseries
bun run step:timeseries -- --journals "RRQ,JLR,SSR,RW,WC,RTE"
```

## Database Schema

The pipeline creates five tables:

- **`rrq_articles`** — Article metadata with pgvector embeddings
- **`rrq_references`** — Raw reference lists from CrossRef
- **`rrq_citation_edges`** — Resolved DOI-to-DOI citation edges within the corpus
- **`rrq_author_edges`** — Author-mediated citation links with disambiguation
- **`rrq_clusters`** — Cluster assignments from embedding analysis

## Key Findings

The analysis reveals statistically significant citation insularity in reading research. Articles cluster into thematic groups (e.g., sociocultural/critical literacy vs. cognitive/developmental approaches), and citation patterns show that researchers cite within their thematic cluster significantly more than a random null model would predict (chi-squared, p < 0.001). This pattern persists across individual years, suggesting structural fragmentation rather than a recent trend.

## License

MIT
