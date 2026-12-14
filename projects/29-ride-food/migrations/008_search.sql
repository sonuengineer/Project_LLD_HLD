-- Stage 3: restaurant and dish search. Documents with a 'simple' tsvector (no stemming: dish names are mostly
-- proper nouns), and a per-city word list with a trigram index for typo correction.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE food.search_docs (
  id              TEXT    PRIMARY KEY,
  city_id         TEXT    NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('restaurant', 'dish')),
  restaurant_id   TEXT    NOT NULL,
  item_id         TEXT,
  title           TEXT    NOT NULL,
  body            TEXT    NOT NULL,
  restaurant_name TEXT    NOT NULL,
  is_open         BOOLEAN NOT NULL,
  price           BIGINT  CHECK (price IS NULL OR price >= 0),
  tsv             TSVECTOR GENERATED ALWAYS AS (
                    setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('simple', body), 'B')) STORED
);
CREATE INDEX search_docs_tsv ON food.search_docs USING GIN (tsv);
CREATE INDEX search_docs_restaurant ON food.search_docs (restaurant_id);
CREATE INDEX search_docs_city ON food.search_docs (city_id);

CREATE TABLE food.search_words (
  city_id TEXT NOT NULL,
  word    TEXT NOT NULL,
  PRIMARY KEY (city_id, word)
);
CREATE INDEX search_words_prefix ON food.search_words (city_id, word text_pattern_ops);
CREATE INDEX search_words_trgm ON food.search_words USING GIN (word gin_trgm_ops);
