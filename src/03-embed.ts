/**
 * Step 3: Generate embeddings for article abstracts.
 *
 * Uses OpenAI's text-embedding-3-large model (3072 dimensions) to embed
 * article abstracts. Embeddings are stored in the pgvector `embedding`
 * column for later clustering and similarity analysis.
 *
 * Only processes articles that have an abstract but no embedding yet,
 * so it's safe to run repeatedly (idempotent).
 *
 * Usage:
 *   OPENAI_API_KEY=sk-... bun run src/03-embed.ts
 *
 * Includes exponential backoff retry for rate limits and server errors.
 */

import OpenAI from "openai";
import { pg, ensureSchema, loadOpenAIKey } from "./db";

const MODEL = "text-embedding-3-large";
const DIMENSIONS = 3072;
const BATCH_SIZE = 100;     // OpenAI accepts up to 2048, but 100 is safer
const MAX_RETRIES = 5;
const BACKOFF_BASE_MS = 1000;

/**
 * Embed a batch of texts with exponential backoff retry on rate limits.
 */
async function embedBatch(
  client: OpenAI,
  texts: string[],
  attempt = 0,
): Promise<number[][]> {
  try {
    const response = await client.embeddings.create({
      model: MODEL,
      dimensions: DIMENSIONS,
      input: texts,
    });
    // Re-order by index (OpenAI may return out of order)
    const embeddings: number[][] = new Array(texts.length).fill([]);
    for (const item of response.data) {
      embeddings[item.index] = item.embedding;
    }
    return embeddings;
  } catch (err) {
    const isRetriable =
      err instanceof OpenAI.APIError &&
      (err.status === 429 || (err.status ?? 0) >= 500);
    if (isRetriable && attempt < MAX_RETRIES) {
      const delay = Math.min(
        BACKOFF_BASE_MS * Math.pow(2, attempt) * (0.75 + Math.random() * 0.5),
        60000,
      );
      console.log(
        `  Rate limited, retrying in ${(delay / 1000).toFixed(1)}s (attempt ${attempt + 1})...`,
      );
      await new Promise((r) => setTimeout(r, delay));
      return embedBatch(client, texts, attempt + 1);
    }
    throw err;
  }
}

async function main() {
  await ensureSchema();

  const apiKey = loadOpenAIKey();
  const client = new OpenAI({ apiKey });

  // Get articles that have abstracts but no embeddings yet
  const articles = await pg.unsafe(`
    SELECT doi, abstract FROM rrq_articles
    WHERE abstract IS NOT NULL AND embedding IS NULL
    ORDER BY doi
  `);

  console.log(`Articles to embed: ${articles.length}`);
  if (articles.length === 0) {
    console.log("Nothing to do.");
    return;
  }

  let embedded = 0;
  for (let i = 0; i < articles.length; i += BATCH_SIZE) {
    const batch = articles.slice(i, i + BATCH_SIZE);
    const texts = batch.map((a: any) => a.abstract as string);

    console.log(
      `  Embedding batch ${Math.floor(i / BATCH_SIZE) + 1} (${batch.length} articles)...`,
    );
    const embeddings = await embedBatch(client, texts);

    for (let j = 0; j < batch.length; j++) {
      const vec = embeddings[j];
      if (!vec?.length) continue;
      // Store as pgvector literal: [0.1,0.2,...]
      const vecStr = `[${vec.join(",")}]`;
      await pg.unsafe(
        `UPDATE rrq_articles SET embedding = $1::vector WHERE doi = $2`,
        [vecStr, batch[j].doi],
      );
      embedded++;
    }
  }

  console.log(`\nEmbedded: ${embedded} articles`);

  const [{ count }] = await pg.unsafe(
    "SELECT COUNT(*)::int as count FROM rrq_articles WHERE embedding IS NOT NULL",
  );
  console.log(`Total with embeddings: ${count}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
