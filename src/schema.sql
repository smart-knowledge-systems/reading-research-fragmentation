-- Reading Research Fragmentation - Database Schema
-- Requires PostgreSQL with pgvector extension
--
-- Tables store articles from multiple education/reading research journals,
-- their citation references, resolved citation edges, author-mediated
-- citation links, and cluster assignments from embedding-based analysis.

CREATE EXTENSION IF NOT EXISTS vector;

-- Articles fetched from CrossRef, one row per journal article
CREATE TABLE IF NOT EXISTS rrq_articles (
  id SERIAL PRIMARY KEY,
  doi TEXT UNIQUE NOT NULL,
  title TEXT,
  abstract TEXT,
  authors JSONB,                  -- Array of {given, family, sequence}
  published_date DATE,
  volume TEXT,
  issue TEXT,
  reference_count INTEGER,
  journal TEXT,                   -- Short code: RRQ, JLR, SSR, etc.
  embedding vector(3072)          -- OpenAI text-embedding-3-large
);
CREATE INDEX IF NOT EXISTS idx_articles_journal ON rrq_articles(journal);
CREATE INDEX IF NOT EXISTS idx_articles_doi ON rrq_articles(doi);

-- Raw references from each article's CrossRef reference list
CREATE TABLE IF NOT EXISTS rrq_references (
  id SERIAL PRIMARY KEY,
  source_doi TEXT NOT NULL REFERENCES rrq_articles(doi),
  cited_doi TEXT,
  unstructured TEXT,
  author TEXT,
  year TEXT,
  article_title TEXT,
  journal_title TEXT
);
CREATE INDEX IF NOT EXISTS idx_rrq_refs_source ON rrq_references(source_doi);
CREATE INDEX IF NOT EXISTS idx_rrq_refs_cited ON rrq_references(cited_doi);

-- Resolved citation edges where both citing and cited DOIs exist in our corpus
CREATE TABLE IF NOT EXISTS rrq_citation_edges (
  id SERIAL PRIMARY KEY,
  citing_doi TEXT NOT NULL REFERENCES rrq_articles(doi),
  cited_doi TEXT NOT NULL REFERENCES rrq_articles(doi),
  UNIQUE(citing_doi, cited_doi)
);
CREATE INDEX IF NOT EXISTS idx_edges_citing ON rrq_citation_edges(citing_doi);
CREATE INDEX IF NOT EXISTS idx_edges_cited ON rrq_citation_edges(cited_doi);

-- Author-mediated citation links: article A cites ANY work by a corpus author B.
-- Captures cross-journal influence even when the cited work itself is not in the corpus.
-- Uses (surname, initial) disambiguation to reduce false positives on common names.
CREATE TABLE IF NOT EXISTS rrq_author_edges (
  id SERIAL PRIMARY KEY,
  citing_doi TEXT NOT NULL REFERENCES rrq_articles(doi),
  cited_author_family TEXT NOT NULL,   -- Normalized lowercase family name
  cited_author_initial TEXT,           -- First initial, lowercase (nullable)
  cited_doi TEXT,                       -- The specific cited DOI (may be outside corpus)
  cited_unstructured TEXT,              -- Raw reference string for non-DOI refs
  UNIQUE(citing_doi, cited_author_family, cited_author_initial)
);
CREATE INDEX IF NOT EXISTS idx_author_edges_citing ON rrq_author_edges(citing_doi);
CREATE INDEX IF NOT EXISTS idx_author_edges_author ON rrq_author_edges(cited_author_family);
CREATE INDEX IF NOT EXISTS idx_author_edges_author_initial ON rrq_author_edges(cited_author_family, cited_author_initial);

-- Cluster assignments from embedding-based analysis
CREATE TABLE IF NOT EXISTS rrq_clusters (
  id SERIAL PRIMARY KEY,
  doi TEXT NOT NULL REFERENCES rrq_articles(doi),
  cluster_id INTEGER NOT NULL,
  distance_to_centroid REAL,
  method TEXT DEFAULT 'kmeans'         -- e.g. 'kmeans_k2_all', 'kmeans_k2_rrq'
);
