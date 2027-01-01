# @kasbly/connector

A lightweight, read-only data bridge that exposes a client's existing database as a REST API for Kasbly to consume in real-time. Clients deploy the connector on their own infrastructure — Kasbly queries it remotely, never storing a local copy.

## Architecture

```
Client Infrastructure                    Kasbly Cloud
┌──────────────────────┐                ┌──────────────┐
│  PostgreSQL Database  │◄──read-only───│  Connector   │◄──HTTPS──│  Kasbly API  │
│  (client's own data)  │               │  (Fastify)   │          │  (NestJS)    │
└──────────────────────┘                └──────────────┘          └──────────────┘
```

- **Zero writes** to the client's database (enforced via `SET default_transaction_read_only = ON`)
- **No sync** — all queries are proxied in real-time
- **File-based audit log** (NDJSON) — no tables created in client's DB
- **YAML config** with environment variable interpolation

## Quick Start

### 1. Clone and run the interactive setup (recommended)

```bash
git clone https://github.com/kasbly/connecter.git
cd connecter
npm ci
npm run setup
```

The wizard connects to your database, introspects tables/columns/foreign keys, and auto-generates `connector.config.yml` + `.env` with sensible defaults. It also asks which reverse proxy will front the connector. Choosing the bundled Caddy proxy also asks for a public DNS name, writes `CONNECTOR_DOMAIN` and `server.trustedProxies`, and ends by recommending `docker compose up -d` (or `docker compose restart connector` after a rerun). Choosing your own proxy or none skips the public-DNS-name prompt entirely and instead recommends `npm run build && npm start` — the bundled Caddy service must not be started in either case, since its traffic would arrive from Caddy's fixed internal address rather than from the internet or your own proxy. For every choice, setup keeps the host-side `DB_HOST` for setup and validation, while Docker uses `CONNECTOR_CONTAINER_DB_HOST` when a loopback database must be reached from the container. Choosing "None" also writes `CONNECTOR_BIND=0.0.0.0` so that if you run the Docker deployment instead, its published port is actually reachable from the network. With Docker, start only the connector with `docker compose up -d connector`: that leaves the bundled Caddy service stopped, with no edit to `docker-compose.yml`.

#### Lookup tables (brand, category)

When your listing table only holds a key into another table (`products.brand_id` →
`brands.id`), setup finds that single-column foreign key and asks, for example,
"Use categories.name as the category?" and "Publish brands.name as make?". An accepted
lookup is published as one value under that name, searched by `search`, and filterable
with `filter.category` / `filter.make`. A listing whose key is NULL or matches no row is
served without the value. Tables such as suppliers or users are offered too, but default
to No. Setup names the `*_id` columns it leaves out, and a rerun keeps your answers.

Setup needs a foreign key and a text column called `name`, `title` or `label` (or one
named after the table, such as `brand_name`). Without them, create a view that joins the
name onto the listing rows and select the view as the inventory table, or add the lookup
to `connector.config.yml` by hand:

```yaml
relations:
  brands:
    table: 'brands'
    foreignKey: '"id"' # key column on the lookup table
    referenceKey: '"brand_id"' # listing column holding that key
    fields: { make: '"name"' }
    flatten: 'make'
    publishAs: 'make' # `category` fills the listing's category
    lookup: true
```

A hand-written lookup is filterable as `filter.<publishAs>`; an entry of the same name
under `filterableColumns` takes precedence. A setup rerun removes such an entry when the
lookup's own question is accepted, so the filter reads the value the lookup publishes.

#### Join tables (categories, tags, photos)

When a listing can have several values (`product_categories(product_id, category_id)`),
setup looks for a table with one single-column foreign key to the listing table and one
to another table, and asks, for example, "Publish categories.name through
product_categories?" or "Use media.url as product photos, through product_media?".

- Names are published as a list (`attributes.tags`), searched by `search`, and
  `filter.tags` matches any entry.
- Categories also fill the listing's `category` with the first one (by an `is_primary`
  or `position` column on the join table, otherwise by name). The whole list is
  `attributes.categories`, and `filter.category` matches any entry. When the listing
  already has a category, the list is published and filtered as `categories` only.
- Photos follow a `position` column on the join table when there is one.

Catalog facts (category, tags, brand, colour and the like) and photo tables default to
Yes, anything else to No, and a rerun keeps your answers.

The same applies to a table of photo rows (`product_images.product_id`). Declining one is
saved as `skippedRelations`, so a rerun defaults it to No, while a photo table added since
the last setup still defaults to Yes.

Setup says when it cannot publish a join table: it links to more than one other table, a
foreign key spans several columns, the other table has no name or photo URL column, or a
`type` column means photos cannot be told apart from other files. Join tables without
foreign keys are not recognised. For these, create a view with one row per listing that
gathers the values (for example with `array_agg`) and select it as the inventory table,
or write the relation by hand:

```yaml
relations:
  categories:
    table: 'product_categories' # the join table
    foreignKey: '"product_id"' # its column holding the listing key
    referenceKey: '"id"' # that key on the listing table
    through:
      table: 'categories'
      column: '"category_id"' # join table column pointing at it
      key: '"id"' # the column it references
    fields: { category: '"name"' } # columns of `through.table`
    flatten: 'category'
    publishAs: 'category'
    orderBy: { column: '"position"', direction: 'asc' } # a join table column
```

In such a relation `filter` applies to the join table's rows.

#### Variants (sizes, colours)

When prices live in a variants table (`product_variants.price`) and names live in the
table it points at (`products.title`), neither table works as the inventory table. The
variants table would publish one listing per variant, called "S" or "L", and the
products table has no price to choose.

When you pick either one, setup says so and prints a `CREATE VIEW` for your own tables,
like this one:

```sql
CREATE VIEW "public"."products_listings" AS
SELECT
  p."id",
  p."title",
  v."price",
  v."in_stock",
  p."description",
  p."status",
  v."options"
FROM "public"."products" AS p
JOIN (
  SELECT
    "product_id",
    COALESCE(MIN("price") FILTER (WHERE "inventory_quantity" > 0), MIN("price")) AS "price",
    COALESCE(BOOL_OR("inventory_quantity" > 0), FALSE) AS "in_stock",
    ARRAY_AGG(DISTINCT "title"::text) FILTER (WHERE "inventory_quantity" > 0) AS "options"
  FROM "public"."product_variants"
  WHERE "price" IS NOT NULL
  GROUP BY "product_id"
) AS v ON v."product_id" = p."id";

GRANT SELECT ON "public"."products_listings" TO "your_connector_user";
```

Run it as the owner of the tables, then run `npm run setup` again and choose the view.

- Each product is one listing at its lowest in-stock variant price, and price filters and
  sorting use that price. A product with nothing in stock keeps its lowest price and has
  `in_stock = false`, so the "Only expose in-stock items?" answer decides whether it is
  listed.
- The product's name, description and status apply. Products without a priced variant
  are left out.
- Tick `options` (and `sizes` or `colors`, when the view has them) as attributes.
- Read the view before running it. It does not know your own rules (backorders, hidden
  variant states), and it compares prices as numbers, so all variants of a product must
  use one currency.
- A view has no foreign keys. Join brand or category names into the view, and add a photo
  table at the related-table question.

Setup recognises a variants table by a single-column foreign key and a name ending in
`variants`, `variations`, `skus`, `_sizes` or `_options` that matches the parent
(`product_variants` for `products`). For other names, write a view like this yourself.

#### Stock tables

When stock is kept in its own table (`inventories.product_id`, `inventories.quantity`),
setup asks `Only expose items in stock? (inventories.quantity)` and writes the answer to
`baseFilter`. A listing is in stock when any of its rows is:

```yaml
baseFilter: >-
  EXISTS (SELECT 1 FROM "public"."inventories" AS stock_row
  WHERE stock_row."product_id" = "products"."id" AND stock_row."quantity" > 0)
```

A listing with no row at all may be sold out or simply not tracked, so you choose whether
to hide it (the default) or keep it. Keeping it adds `OR NOT EXISTS (...)` for the same
rows.

Setup recognises a table named `inventory`, `inventories`, `stock`, `stocks`,
`stock_levels` or `inventory_levels` (also after the listing table, as in
`product_stock`), with a single-column foreign key to the listing table and a quantity or
in-stock column. Order lines, stock movements and purchases are not stock levels. The
connector's database user needs `SELECT` on the stock table too.

#### Status tables

A status held in its own table (`products.status_id` → `statuses.id`) is mapped as the
status column, not published as a lookup. Setup preselects a single-column foreign key
named `status_id`, `listing_status_id` or `state_id` when its table has a name column
(`state_id` only when at least one of the names is a status) and no status column sits on
the listing table. Each value is asked with its name, for example
`Which Kasbly status matches "2" (Sold)?`, and names such as Available, Sold or Draft
are preselected. The config keeps the source ids under `statusValues`.

#### Yes/no status columns

A boolean `sold` or `is_sold` column is preselected as the status column when nothing
else holds the status. Each value is asked by column, for example
`is_sold = true: which Kasbly status is that?`. The suggested answer follows the column
name: a sold column reads `true` as Sold, an archived, disabled or hidden column reads it
as Draft, and an available, in-stock or published column reads it as Active. For any
other name nothing is preselected, and an unmapped value uses `unknownStatusPolicy`.

### 2. Manual Setup

```bash
cp .env.example .env
cp connector.config.example.yml connector.config.yml
# Edit both files for your database
```

### 3. Run

```bash
# Development
npm run dev

# Production (Docker, HTTPS)
# Before starting: set CONNECTOR_DOMAIN in .env and point that DNS name at this host.
docker compose up -d

# After rerunning `npm run setup` to change mappings (with CONFIG_PATH set, use
# `docker compose up -d --force-recreate connector` instead)
docker compose restart connector

# Verify the public, TLS-protected endpoint
curl -fsS https://"$CONNECTOR_DOMAIN"/health

# Production (Node)
npm run build && npm start
```

## Scripts

Run these commands from the connector directory:

```bash
npm run dev        # Start the dev server
npm run build      # Compile TypeScript
npm start          # Start the built server
npm run setup      # Launch the interactive setup wizard
npm run validate   # Validate config and probe the live inventory mapping
npm run typecheck  # Run `tsc --noEmit`
npm run lint       # Run ESLint
npm test           # Run the Vitest suite
```

For validation from inside the Docker network, run
`docker compose exec connector node dist/setup/cli.js validate`. This is useful
when the database is reachable only from the container; normal `npm run validate`
uses the host-side `DB_HOST` from `.env`.

## API Endpoints

All endpoints (except `/health`) require an `X-API-Key` header.

### `GET /health`

Returns a liveness verdict only: service status, database connectivity, whether the
configured inventory resource can be queried, and audit-log persistence — no
diagnostic detail. The resource check is cached briefly to keep health checks
lightweight. A failed mapping check or an enabled audit log that cannot write, rotate,
or prune returns HTTP 503, but the _why_ is not in this response: `/health` is the
connector's one unauthenticated route, so it never echoes the driver error text (which
would otherwise embed the generated SQL, your schema/table name, and the full mapped
column list), unmapped source status values, or catalogue-derived listing ids to an
anonymous caller (#26697). Fetch `GET /diagnostics` with your API key for that detail.

`version` is read from `version.json` when present — written by `sync-connector.yml` at sync
time as the short tree SHA of the connector source, so it changes whenever a real connector fix ships —
falling back to `package.json`'s version (`1.0.0`) for a checkout that predates `version.json`. See
"Updating the connector" below.

```json
{
  "status": "ok",
  "version": "a1b2c3d",
  "database": "connected",
  "resources": "ok",
  "audit": "ok",
  "uptime": 42
}
```

### `GET /diagnostics`

Same liveness verdict as `GET /health`, plus the operator-facing detail behind it:
`resourceError` (the driver error from a failed inventory probe), `auditError`,
`auditLastSuccessfulAppendAt`, `unknownStatusValues`, `wireContractViolationIds`,
`unservableImageIds`, `unservableListingUrlIds`, `unsearchableRelations` (flattened relations
served but left out of search), and `unreadableUpdatedAtIds`. Requires an `X-API-Key` header like every other endpoint. Kasbly's
Test-connection and connectivity-health checks call this automatically when a read
fails; use it yourself when troubleshooting a merchant's mapping.

```json
{
  "status": "degraded",
  "version": "a1b2c3d",
  "database": "connected",
  "resources": "misconfigured",
  "audit": "ok",
  "resourceError": "Inventory resource probe failed for table \"cars\" (columns: id, title, price): column \"price\" does not exist",
  "uptime": 42
}
```

### `GET /inventory`

Paginated inventory search with filters.

Numeric Unix last-updated values are emitted as ISO timestamps (seconds below
`1e12` in absolute value, otherwise milliseconds). For an integer epoch column
or a text column that stores Unix epoch digits, set
`resources.inventory.updatedAtEpoch` to `s` or `ms` alongside `updatedAtColumn`;
setup asks for these units when a numeric column is selected, or when a sampled
text value looks like an epoch. This also converts `updatedSince` into a bound
in the source units, keeping fractional Unix seconds so a decimal/numeric
column stays inclusive at a sub-second checkpoint. Whole-second and millisecond
cutoffs stay integers. Omit `updatedAtEpoch` for PostgreSQL timestamp/date
columns and for text columns that already store ISO dates.

A `date` column published as an attribute or related-table value is emitted as
the calendar day (`2027-01-05`); timestamps are emitted as ISO instants.

| Parameter       | Type            | Description                                                                                                                                                         |
| --------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pageSize`      | number          | Items per page (1-100, default 20)                                                                                                                                  |
| `page`          | number          | Page number (default 1)                                                                                                                                             |
| `search`        | string          | Full-text search across searchable columns                                                                                                                          |
| `sortBy`        | string          | `price`, `title`, `updatedAt` (resolved through the mapping) or a mapped column; unservable values fall back to the default sort and are listed in `ignoredFilters` |
| `sortDirection` | `asc` \| `desc` | Sort direction (default: desc)                                                                                                                                      |
| `updatedSince`  | ISO 8601        | Only items updated after this timestamp                                                                                                                             |
| `filter.<name>` | string/number   | Dynamic filters defined in config                                                                                                                                   |

Results are always ordered by the requested sort column and then by
`resources.inventory.idColumn` descending. That second key keeps consecutive
pages disjoint when many rows share the sort value — for example a catalogue
whose rows all carry the same `updated_at` after a nightly import.

Both keys sort `DESC NULLS LAST`, which is not PostgreSQL's default for a
`DESC` sort (`NULLS FIRST`) — so a plain `btree(column)` index cannot serve
this query, and every page falls back to sorting your whole table. Only a
composite index built with the same `DESC NULLS LAST` clause can. `npm run
setup` prints this statement for your actual table/columns at the end of the
wizard; for the example config above it would be:

```sql
CREATE INDEX CONCURRENTLY kasbly_connector_sort_idx ON "public"."Car" ("updatedAt" DESC NULLS LAST, "id" DESC);
```

The index serves a timestamp, date or numeric last-updated column. A `text` or
`varchar` one is ordered by the instant or number its characters spell, which no
index can serve, so every page sorts the whole table; expose a real timestamp
through a view to avoid that.

A view cannot be indexed: put the index on the underlying table's sort column,
or select a materialized view. A partitioned table rejects `CONCURRENTLY`, so
run the statement without it; it blocks writes while the index builds.

The connector runs with `default_transaction_read_only = ON`, so it can never
create this index itself — run it against your database by hand.

Example:

```bash
curl -H "X-API-Key: $KEY" \
  "localhost:4000/inventory?filter.year=2024&filter.make=Hyundai&pageSize=10"
```

Response:

```json
{
  "items": [
    {
      "externalId": "12345",
      "title": "2024 Hyundai Sonata",
      "description": "Low-mileage sedan with a full service history",
      "price": 3500,
      "currency": "KRW",
      "category": "car",
      "status": "ACTIVE",
      "images": ["https://..."],
      "attributes": { "makeEn": "Hyundai", "year": 2024, "features": ["ABS", "Airbag"] },
      "updatedAt": "2026-02-28T10:00:00.000Z"
    }
  ],
  "total": 1000,
  "totalIsCapped": true,
  "page": 1,
  "pageSize": 10,
  "totalPages": 100
}
```

`total` is counted through a `LIMIT`ed subquery so a list request never pays a
full extra scan of your table just to produce a page count. It is exact for
result sets up to 1000 rows (`"totalIsCapped": false`); past that it stops at
the cap and reports `"totalIsCapped": true`, meaning "at least this many" —
render it as `1000+` rather than as an exact figure. The cap is always lifted
far enough to cover the page being requested, so deep pagination still works.

### `GET /inventory/:id`

Single item by ID with all relations.

### `GET /audit-log`

Query the NDJSON audit log (newest first, filterable by `since`). Each completed
read is itself recorded. Offset `page` values therefore shift as those rows
append; follow the `continuation` token from the previous response instead.
That walk returns each entry from the first page's history once and then
`null`, even while the review generates more events.

| Parameter      | Description                                                      |
| -------------- | ---------------------------------------------------------------- |
| `pageSize`     | Entries per page (1-100, default 50)                             |
| `page`         | Page number (default 1). Ignored when `continuation` is present. |
| `since`        | Inclusive lower bound timestamp                                  |
| `continuation` | Opaque cursor from the previous response's `continuation` field  |

## Configuration

### `connector.config.yml`

```yaml
version: 1

server:
  port: 4000
  host: '0.0.0.0'
  # trustedProxies: '10.0.0.0/8' # Optional — only if run behind your own reverse proxy

auth:
  apiKeys:
    - key: '${CONNECTOR_API_KEY}' # Interpolated from .env
      label: 'kasbly-production'

database:
  type: postgres
  host: '${DB_HOST}'
  port: 5432
  database: '${DB_NAME}'
  user: '${DB_USER}'
  password: '${DB_PASSWORD}'
  ssl: false # Set true to enable TLS with certificate verification
  # sslCa: '${DB_SSL_CA}' # Optional PEM CA certificate/bundle for a private CA
  # sslRejectUnauthorized: true # Default; false disables server authentication
  statementTimeoutMs: 10000 # Cancels merchant DB queries that exceed 10 seconds
  pool: { min: 2, max: 10 }

rateLimit:
  maxRequests: 100
  windowSeconds: 60

audit:
  enabled: true
  filePath: './logs/audit.log'
  maxFileSizeMB: 50
  maxFiles: 10
  retentionDays: 90

# Audit history lasts the smaller of retentionDays and the time traffic fills
# (maxFiles + 1) x maxFileSizeMB. Raise maxFiles or maxFileSizeMB for busy connectors.

resources:
  inventory:
    # PostgreSQL schema. Omit to use public.
    schema: 'public'
    table: 'Car'
    baseFilter: 'published = true AND "deletedAt" IS NULL'
    idColumn: 'id'
    updatedAtColumn: '"updatedAt"'

    # Standard fields mapped to the Kasbly inventory schema
    fields:
      externalId: 'id'
      title: 'title'
      description: 'description'
      price: 'price'
      currency: "'KRW'" # Literal value (single quotes)
      category: "'car'"
      status: 'status' # Leave unmapped only when every listing is Active
      # Optional: one URL, a PostgreSQL text[] value, or a JSON array of URL strings.
      # Row images come first, followed by images from relations below.
      # Values may be absolute http(s) URLs, site-relative paths, or bare
      # filenames. During `npm run setup`, enter the public photo base address
      # when prompted to resolve relative values. `/diagnostics` reports any values
      # that still cannot be served under `unservableImageIds`.
      images: 'image_urls'

    # Unit of the price column: 'minor' when it stores cents, halalas or fils,
    # 'whole' when it stores whole currency. Omitted: published as it is.
    # priceUnit: minor

    # Optional public address that relative image paths are appended to. It may
    # include a folder (Django `/media/`, Laravel `/storage/`) or be another
    # host, such as a CDN. A leading `/` in a stored path stays under the folder:
    # `products/a.jpg` and `/products/a.jpg` both become `/media/products/a.jpg`.
    imageUrlPrefix: 'https://shop.example.com/media/'

    # Optional public address for relative listing links. Omit to use the origin
    # of imageUrlPrefix; set it when photos live on another host, or to name the
    # folder product pages live in when the column holds bare slugs:
    # with `https://shop.example.com/products/` (the trailing `/` is optional),
    # `blue-shirt` becomes `/products/blue-shirt`. A value starting with `/` is a
    # path from the site root and skips the folder. Setup shows one resolved link
    # before saving. A `handle` attribute is never joined to this address.
    # listingUrlOrigin: 'https://shop.example.com/products/'

    # Source-system values for Kasbly's accepted status tokens.
    # Omit the whole block to accept ACTIVE, DRAFT, RESERVED, SOLD, and EXPIRED
    # (case-insensitive). List only the tokens your catalogue actually uses.
    statusValues:
      ACTIVE: ['active', 'for_sale']
      DRAFT: ['draft']
      RESERVED: ['reserved']
      SOLD: ['sold']
      EXPIRED: ['expired']

    # Additional columns exposed as key-value attributes
    attributes:
      makeEn: '"makeEn"' # Quoted = case-sensitive column
      year: 'year' # Unquoted = lowercase column
      fuelType: '"fuelType"'

    # Columns for ILIKE search (OR logic across columns). Array and JSON
    # tag/feature columns are matched against their text form.
    searchableColumns:
      - 'title'
      - '"makeEn"'
      - '"modelEn"'

    # Filters available via ?filter.<name>=<value>
    filterableColumns:
      status: { column: 'status', type: 'string' }
      year: { column: 'year', type: 'number' }
      minYear: { column: 'year', type: 'gte' }
      maxYear: { column: 'year', type: 'lte' }
      make: { column: '"makeEn"', type: 'string' }
      fuelType: { column: '"fuelType"', type: 'string' }
      minPrice: { column: 'price', type: 'gte' }
      maxPrice: { column: 'price', type: 'lte' }

    # Related tables fetched per item.
    # `schema` on a relation is optional — omit it and the relation inherits
    # the inventory resource's own `schema` (above), not always 'public'.
    # Set it explicitly only when the related table lives in a different
    # schema than the resource itself.
    relations:
      images:
        schema: 'public'
        table: 'Image'
        foreignKey: '"carId"'
        referenceKey: 'id'
        fields: { url: 'url', type: 'type' }
        imageUrlField: 'url' # Extracts URLs into images[]
        filter: "type = 'gallery' OR type = 'featured'"
        orderBy: { column: 'position', direction: 'asc' } # Stable image order
      features:
        schema: 'public'
        table: 'CarFeatures'
        foreignKey: '"carId"'
        referenceKey: 'id'
        fields: { name: '"featureName"' }
        flatten: 'name' # Flattens to string[]
```

### Database TLS

When `database.ssl` is `true`, the connector verifies the Postgres server certificate and
hostname by default. Publicly trusted certificates need no additional configuration. For a
private CA or self-signed deployment, provide its PEM certificate or bundle through
`database.sslCa` (for example, `${DB_SSL_CA}`). `npm run setup` asks for the _path_ to that PEM
file and writes its contents to `.env` as a quoted, multi-line `DB_SSL_CA` value.

`database.sslRejectUnauthorized: false` is an explicit compatibility escape hatch that disables
server authentication. It makes the connection vulnerable to interception and should only be used
temporarily while a valid CA bundle is configured.

### Column Name Quoting

| Syntax       | Meaning               | Example                       |
| ------------ | --------------------- | ----------------------------- |
| `year`       | Lowercase column      | `SELECT year ...`             |
| `'"makeEn"'` | Case-sensitive column | `SELECT "makeEn" ...`         |
| `"'KRW'"`    | Literal string value  | Returns `"KRW"` for every row |

### Rows That Are Not for Sale

Setup asks one question for each column below on the listing table, and saves a
`baseFilter` clause for each one you accept:

| Column                                                 | Type            | Rows kept                              | Empty value |
| ------------------------------------------------------ | --------------- | -------------------------------------- | ----------- |
| `deleted_at`, `removed_at`, `archived_at`              | any             | `"deleted_at" IS NULL`                 | listed      |
| `deleted`, `removed`, `archived`, `disabled`, `hidden` | yes/no          | `"is_deleted" IS NOT TRUE`             | listed      |
| the same names                                         | 0/1             | `COALESCE("is_deleted", 0) = 0`        | listed      |
| `published`, `active`, `visible`, `enabled`            | yes/no, 0/1     | `"enabled" = true` or `"enabled" <> 0` | hidden      |
| `published_at`                                         | date, timestamp | `"published_at" <= now()`              | hidden      |

The yes/no and 0/1 names are also matched with an `is_` prefix, such as `is_deleted`.
A first setup, or a switch to another table, answers Yes to each by default. A rerun on the
same table defaults to what the saved filter does, so answer Yes to a question that an
earlier version of setup did not ask. `published_at <= now()` compares with the database
clock: if the column has no time zone, check that it holds the database's local time.

### One Column per Language

When the title, description or category comes in columns such as `name_ar` and `name_en`
(suffix `ar`, `en`, `arabic` or `english`), setup asks once which language to publish and
preselects that column for each of them. Every language of a mapped title, description or
category is ticked for search, so a customer can ask in either one. A plain `title`,
`description` or `category` column is still preselected over the language columns, and a
rerun keeps your saved answers. An empty value in the published column does not fall back
to the other language.

### Translated Names (JSON by Language)

Some shops keep every language in one `json`/`jsonb` column, such as
`{"ar": "حذاء رياضي", "en": "Running shoe"}` (Laravel's translatable models do this).
Setup samples the JSON columns, offers the ones whose keys are two-letter language codes
for the title, category, description and lookup names, and asks which language to
publish. A JSON column it cannot use is named with the reason. By hand:

```yaml
publishLanguage: 'ar'
translatedColumns: ['"name"', '"description"'] # columns of the inventory table
fields:
  title: '"name"'
  description: '"description"'
relations:
  categories__category_id:
    # … a lookup or join table relation, as described above
    translated: true # its `flatten` column is translated too
```

The listing, the text filters and sorting by title read `publishLanguage`; when that
text is empty, the first other language (by code) is used. `search` matches every stored
language. A JSON path such as `name->>'ar'` is not a supported column value.

### Sale and Regular Price

A shop that fills `sale_price` only while an item is on sale maps that column as the price and
names the regular price as the fallback:

```yaml
resources:
  inventory:
    fields:
      price: 'sale_price'
    priceFallback: 'regular_price'
```

A sale price that is empty, `0` or negative means "not on sale", and the listing is published at
`priceFallback`. The list, the detail, `minPrice`/`maxPrice`, sorting by price and `priceUnit`
(which applies to both columns) all use that price. Text in the sale column that is not a number
still withholds the listing. Sale start and end dates are not read: the sale price applies
whenever it is set, so clear it when a sale ends, or publish a view that returns the current price.

`npm run setup` preselects `sale_price` and asks about the fallback when the table also has a
`regular_price`, `price`, `list_price`, `retail_price`, `unit_price` or `amount` column (in the
same currency, for names such as `sale_price_sar`). If a `selling_price`, `current_price` or
`final_price` column exists, or both `price` and `regular_price`, setup preselects the column
that holds what is charged instead. A rerun keeps your answer; declining is saved as
`priceFallback: false`.

### Prices Stored in Cents or Halalas

Some schemas store money in the currency's smallest unit, for example `price_cents = 49900`
for 499 SAR. When the price column you choose is named like that (`price_cents`, `amount_minor`,
`price_halalas`), `npm run setup` asks which of the two it holds. For any other column name, add
the setting to the config by hand:

```yaml
resources:
  inventory:
    fields:
      price: 'price'
    priceUnit: minor # or 'whole'
```

With `priceUnit: minor` the published price, every filter on the price column (`minPrice`,
`maxPrice`) and sorting by price all use whole currency. The divisor follows each listing's
currency code: 1000 for `BHD`, `IQD`, `JOD`, `KWD`, `LYD`, `OMR` and `TND`; 1 for currencies
without a smaller unit such as `JPY` and `KRW`; 100 for every other value, including a code the
connector does not recognize. So make sure the currency mapping holds ISO 4217 codes.

With no `priceUnit`, or `whole`, the column's number is published unchanged. Do not also divide
in a SQL view, or prices are divided twice. Before saving, setup prints one sample listing with
its price and currency; check it against your shop.

### Inventory Status Mapping

Kasbly accepts these inventory status tokens: `ACTIVE`, `DRAFT`, `RESERVED`, `SOLD`, and
`EXPIRED`. Map the source status column in `fields.status`, then use `statusValues` to translate
the source system's vocabulary. Omitting the whole `statusValues` block recognizes each token in
either uppercase or lowercase; add source-specific values such as `for_sale`, `under_offer`, or
`backorder` to the corresponding list. A block you do provide is read literally — tokens you leave
out are taken as "this catalogue has no listings in that status", never filled in from the
defaults. When `fields.status` is not mapped, the connector logs a startup warning and reports every
listing as `ACTIVE`: an absent mapping is read as "this catalog is entirely live".

Once a status column **is** mapped, a source value that none of the `statusValues` lists recognize
is treated as drift rather than a declaration. Those rows are reported as `unknownStatusPolicy`
(default `DRAFT`) and stay out of customer-facing search until you add the value to `statusValues`.
`/diagnostics` names any such values under `unknownStatusValues`.

In a text or enum status column, as in a status table, setup preselects values it knows, such as
`available`, `published`, `for_sale`, `in stock`, `on hold`, `sold out`, متاح or مباع. Any other
value stays unmapped until you answer. Values you leave unmapped are saved under
`unmappedStatusValues`, so a setup rerun keeps that answer; the connector does not use this list
at runtime.

A blank cell is one of those values. SQL `NULL` and a value that is empty after trimming are both
the empty string `""` in `statusValues` and in `unknownStatusValues`. Setup asks about that value
as **blank**, and the unknown-status warning names it `blank`. Map `""` under `statusValues.ACTIVE`
when an empty status means the listing is still for sale: inventory reads and `filter.status=ACTIVE`
(including Test connection) then match both `NULL` and an empty string. Until you map it, every
blank row is reported as `unknownStatusPolicy`, so an all-blank column is not an empty catalog.

Status filters use the same mapping as reads: `filter.status=SOLD` matches every source value
configured under `statusValues.SOLD`, and filtering by `unknownStatusPolicy` also matches source
values that mapping does not recognize — the same rows list and detail already report as that
policy. A token with no configured source values and that is not the policy returns an empty page
rather than comparing the Kasbly token against your status column.

### Filter Types

| Type     | Operator | Use case                                       |
| -------- | -------- | ---------------------------------------------- |
| `string` | `=`      | Exact match, ignoring case and Arabic spelling |
| `number` | `=`      | Exact numeric match (year)                     |
| `gte`    | `>=`     | Range lower bound (minPrice, minYear)          |
| `lte`    | `<=`     | Range upper bound (maxPrice, maxYear)          |

### Arabic spelling

`search` and `string` filters treat the ways one Arabic word is typed as the same
word: alef with or without hamza (أ إ آ ا), final ة and ه, ى and ي, vowel marks,
tatweel, and Arabic, Persian and Western digits. «ساعه» finds «ساعة», and `15`
finds `١٥`. This uses built-in PostgreSQL functions, so there is no extension to
install and your data is not changed. It needs a `UTF8` database; `WIN1256` and
`ISO_8859_6` databases fold the letters and marks, and other encodings compare
the text as stored.

A search that needs folding cannot use an index on the raw column, such as a
`pg_trgm` index.

## Environment Variables

| Variable                      | Required | Description                                                                                                                                                  |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DB_HOST`                     | Yes      | Database hostname                                                                                                                                            |
| `CONNECTOR_CONTAINER_DB_HOST` | No       | Hostname used only inside the Docker connector container; setup writes `host.docker.internal` for a loopback database                                        |
| `DB_NAME`                     | Yes      | Database name                                                                                                                                                |
| `DB_USER`                     | Yes      | Database username                                                                                                                                            |
| `DB_PASSWORD`                 | Yes      | Database password                                                                                                                                            |
| `DB_SSL_CA`                   | No       | PEM CA bundle referenced by `database.sslCa` for a private CA                                                                                                |
| `CONNECTOR_API_KEY`           | Yes      | API key shared with Kasbly                                                                                                                                   |
| `CONNECTOR_API_KEY_PENDING`   | No       | Staged replacement key during rotation; setup writes and removes it (see "Rotating the API key")                                                             |
| `CONNECTOR_DOMAIN`            | Docker   | Public DNS name used by the bundled HTTPS proxy                                                                                                              |
| `CONNECTOR_BIND`              | No       | Host interface Docker publishes `CONNECTOR_PORT` on (default `127.0.0.1`; `npm run setup` writes `0.0.0.0` for the "None" reverse-proxy topology)            |
| `CONNECTOR_PORT`              | No       | TCP port Docker publishes, health-checks, and Caddy proxies to; must match `server.port` (default `4000`; `npm run setup` writes the configured listen port) |
| `CONNECTOR_NETWORK_SUBNET`    | No       | Compose IPAM subnet (default `172.30.0.0/24`). Set a non-overlapping IPv4 /24 when `docker compose up` reports a pool overlap; `npm run setup` writes it     |
| `CONNECTOR_CADDY_IPV4`        | No       | Static address of the bundled Caddy container (default `172.30.0.2`, always `.2` of the subnet). Must match `server.trustedProxies`                          |
| `CONNECTOR_IPV4`              | No       | Static address of the connector container (default `172.30.0.3`, always `.3` of the subnet)                                                                  |
| `CONFIG_PATH`                 | No       | Config file path (default: `./connector.config.yml`); under Docker Compose, the host file to mount (see "Docker HTTPS Deployment")                           |

## Rotating the API key

Rotate the key without downtime by staging a second key: the connector accepts both keys while Kasbly tests and switches to the new one. Do not overwrite `CONNECTOR_API_KEY` in place — Kasbly would keep sending the old key and every request would fail with 401.

**With the setup wizard (recommended):**

1. On the connector host, run `npm run setup`. Answer Yes to "Existing connector configuration was found. Continue and create timestamped backups before saving?" (the default is No).
2. Steps 1–5 (database, table, field mapping, search, filters and relations) ask every question again, because the wizard rebuilds the mapping from your answers. Each prompt defaults to your saved value, so press Enter through them after checking the defaults. The saved database password is reused automatically while the host, port, database and user are unchanged.
3. In Step 6, answer Yes to "Generate and stage a replacement API key for zero-downtime rotation?". When setup finishes, it prints `New staged API key: kc_...` once. Copy it then.
4. Answer the reverse-proxy (and public DNS name) prompts; they default to your saved values. Then recreate the connector with the command the wizard prints, for example `docker compose up -d --force-recreate connector` for the bundled Docker deployment, or restart your `npm start` process. A plain `docker compose restart connector` does not reload `.env`.
5. In Kasbly, open the source’s **Edit** dialog, paste the key under **Stage replacement API key**, and click **Save**. Reopen **Edit**, click **Test staged key**, then **Switch to staged key**. To cancel before switching, click **Discard staged key**; Kasbly continues using the current key. Discarding in Kasbly does not remove the pending credential on the connector host — finish that with the host step below.
6. Once Kasbly has switched, run `npm run setup` again. Step 6 asks what to do with the staged API key (the default is **Keep both keys**). Choose **Retire the previous API key**. The staged key becomes `CONNECTOR_API_KEY` and `CONNECTOR_API_KEY_PENDING` is removed. Recreate the connector again with the printed command. This time the wizard does not print a key.
7. To cancel the pending key on the host — the same outcome as **Discard staged key** in Kasbly — choose **Discard the staged key**. Setup keeps `CONNECTOR_API_KEY` and any extra labeled keys, removes the `kasbly-pending` YAML entry and `CONNECTOR_API_KEY_PENDING` from `.env`, and prints the reload command. You can then answer Yes to "Generate and stage a replacement API key for zero-downtime rotation?" to start a fresh rotation, or decline and keep only the live key.

Setup saves timestamped `.bak` copies of `.env` and `connector.config.yml` next to the originals. They still contain the old key, so delete them once the rotation is finished.

**By hand:**

1. Add the new key to `.env` as `CONNECTOR_API_KEY_PENDING=<new key>`.
2. Add a second entry to `auth.apiKeys` in `connector.config.yml`:

   ```yaml
   auth:
     apiKeys:
       - key: '${CONNECTOR_API_KEY}'
         label: 'kasbly-current'
       - key: '${CONNECTOR_API_KEY_PENDING}'
         label: 'kasbly-pending'
   ```

3. Recreate the connector so it reads the new `.env` (`docker compose up -d --force-recreate connector`, or restart `npm start`), then stage, test and switch the key in Kasbly as above.
4. After Kasbly has switched, set `CONNECTOR_API_KEY` to the new key, delete `CONNECTOR_API_KEY_PENDING` from `.env`, remove the `kasbly-pending` entry from `auth.apiKeys`, and recreate the connector again.

## Docker HTTPS Deployment

The bundled Compose deployment is the supported production path. It includes Caddy, which
terminates HTTPS, automatically obtains and renews a publicly trusted certificate, and proxies
requests to the connector over an internal Docker network. The connector's Docker port is published
on loopback only (`CONNECTOR_BIND`, default `127.0.0.1`), so it is not reachable over the network
and Kasbly must use the HTTPS URL.

1. Create a public DNS `A` (and, when applicable, `AAAA`) record for the hostname you will use,
   pointing to this server. Allow inbound TCP ports 80 and 443; Caddy uses port 80 to complete the
   initial certificate challenge and redirects users to HTTPS.
2. Set `CONNECTOR_DOMAIN` in `.env` to that hostname, for example
   `CONNECTOR_DOMAIN=connector.merchant.example`. `npm run setup` prompts for it and writes it for
   you; set it by hand only on the manual path.
3. Keep `server.trustedProxies` equal to Caddy's container address (`CONNECTOR_CADDY_IPV4`,
   default `172.30.0.2`). That is `.2` of `CONNECTOR_NETWORK_SUBNET`, so client IP forwarding
   remains trusted only from the proxy. `npm run setup` writes that value when you pick the
   bundled proxy, and asks before keeping the default `172.30.0.0/24` so a second catalog (or
   a host whose Docker networks already claim that range) can pick a non-overlapping /24.
   After changing the subnet, run `docker compose down && docker compose up -d` so Docker
   replaces the network.
4. Start the deployment and verify the exact URL to enter in Kasbly Cloud:

```bash
docker compose up -d
curl -fsS https://"$CONNECTOR_DOMAIN"/health
```

The response must report a healthy connector before using the URL in Kasbly. Caddy stores its
certificate state in named Docker volumes, so renewal survives container replacement. The
`docker-compose.yml` mounts `connector.config.yml` as read-only and persists audit logs in a
volume; its internal health check hits `GET /health` every 30 seconds.

To keep the configuration in another file, set `CONFIG_PATH` in `.env` to a path relative to the
connector directory (for example `./live.config.yml`) or an absolute path. Compose mounts that
host file at `/app/connector.config.yml` and points the connector there, so do not set it to a path
inside the container. A `CONFIG_PATH` exported in the shell that runs `docker compose` takes
precedence over `.env`. The file must exist before the container is created. After setting,
changing or removing `CONFIG_PATH`, run `docker compose up -d --force-recreate connector`: a plain
restart keeps the previous mount.

## Updating the connector

Kasbly ships behavior fixes to this connector regularly. `GET /health` and `GET /diagnostics`
report the version you are running (see `version.json`, written for you at the mirror's next sync
after you last cloned/pulled — see "API Endpoints" above); Kasbly's Test connection and
Connectivity Health checks compare it against the latest known build and show an "Update
available" hint when yours is behind. Applying the update is a normal `git pull` — `.env` and
`connector.config.yml` are both git-ignored (see `.gitignore`), so your credentials and mapping
survive it untouched.

**Docker (recommended), with the bundled Caddy proxy:**

```bash
git pull
docker compose up -d --build
```

**Docker without the bundled proxy** (you chose your own proxy or "None" in `npm run setup`):

```bash
git pull
docker compose up -d --build connector
```

Naming the `connector` service keeps Caddy from starting. If you removed the `caddy` service from
`docker-compose.yml` by hand and `git pull` now refuses to overwrite your change, run
`git checkout HEAD -- docker-compose.yml` (this discards all your edits to that file), then run the
two commands above.

`docker-compose.yml` builds the connector image from this checkout (`build: .`), so `--build` is
required — a plain `up -d` reuses the previously built image and silently keeps running the old
code.

**Plain Node (the manual/`npm run dev`/`npm run build && npm start` path):**

```bash
git pull
npm ci
npm run build
```

Restart however you run the process (`npm start`, your process manager, etc.) after the build
completes.

**Mapping-default fixes need `npm run setup`.** Some behavior fixes change what the setup wizard
suggests rather than what the code does at runtime — for example searching by SKU/barcode/VIN, or
hiding sold-out items with an in-stock filter. The runtime only reads `searchableColumns` and
`baseFilter` from your git-ignored `connector.config.yml`, so `git pull` never rewrites them. To
pick the new defaults up, re-run `npm run setup` (it starts from your existing answers, pre-checks
newly suggested identifier search columns, and defaults a newly detected in-stock filter to Yes),
then rebuild/restart as above. Any extra `AND` clause you added to `baseFilter` by hand (for
example `"store_id" = 42`) is carried forward in parentheses, and the wizard prints the old and new
filter before saving when they differ. `npm run validate` only probes the existing mapping; it does
not change it.

**After either path**, re-run `npm run validate` to confirm your configuration and inventory
mapping still hold against the updated code before pointing traffic at it:

```bash
npm run validate
```

## Security

- **Bounded read-only database access** — every read, in setup and at runtime, runs in its own `READ ONLY` transaction with a `SET LOCAL` statement timeout (configurable at runtime). No session-level setting is left on the connection, so this also holds behind a pooler in transaction mode (PgBouncer)
- **API key authentication** — timing-safe comparison on every request (except `/health`)
- **Rate limiting** — configurable per-IP request limits, keyed on the real client IP (see below);
  requests with a wrong or missing API key count too
- **No SQL/stack trace exposure** — errors return generic messages to clients
- **Audit trail** — every API request logged with timestamp, method, query, response time, and client IP

### Use a dedicated read-only database user

Do not give the connector your application's database user. Create one that can only `SELECT`
the catalog tables and views you publish, then enter it in `npm run setup`:

```sql
CREATE ROLE kasbly_connector LOGIN PASSWORD 'choose-a-strong-password';
GRANT CONNECT ON DATABASE your_database TO kasbly_connector;
GRANT USAGE ON SCHEMA public TO kasbly_connector;
-- Every table or view the inventory reads, including photo, lookup, join, and stock tables
GRANT SELECT ON public.products, public.product_images TO kasbly_connector;
```

Repeat the schema and table grants for each schema you read from. PgBouncer keeps a separate
server pool per database and user, so a dedicated user also keeps the connector's connections
apart from your application's.

Connector versions that set read-only mode per session could leave it on pooled server
connections, where your application then failed with `cannot execute INSERT in a read-only
transaction`. After updating, have the pooler close those connections (`RECONNECT` in the
PgBouncer admin console, or restart the pooler).

### Client IP and trusted proxies

The connector does not trust `X-Forwarded-For`/`X-Real-IP` headers unless
`server.trustedProxies` is set. The bundled Docker HTTPS deployment sets this to Caddy's
internal address (`CONNECTOR_CADDY_IPV4`, default `172.30.0.2`), so rate limiting and audit
logging use the real client IP only for requests that Caddy forwarded. If you use a different
proxy topology, replace that value with only the direct proxy IPs/CIDRs; do not use a broad
network range and never trust forwarded headers for a directly exposed connector.

With your own proxy on the same Linux host and the connector in Docker, that address is not
`127.0.0.1`. Requests through the published port arrive from the Docker network's gateway: `.1` of
`CONNECTOR_NETWORK_SUBNET`, `172.30.0.1` by default. Enter that address, or every request is logged
and rate limited under it. The `ip` field in `logs/audit.log` shows which address the connector
attributed to a request.

## Development

```bash
# Install dependencies
npm ci

# Run tests
npm test

# Dev server with hot reload
npm run dev
```

## Project Structure

```
src/
├── config/          Config loading, Zod validation, env interpolation
├── db/              Database adapter interface + PostgreSQL implementation
├── mapping/         Row-to-item mapping, query building, column extraction
├── auth/            API key guard (Fastify preHandler hook)
├── audit/           NDJSON file-based audit logger
├── middleware/       Rate limiter config
├── routes/          Fastify route handlers (health, inventory, audit-log)
├── setup/           Interactive CLI wizard (introspect, suggest, generate)
├── server.ts        Fastify app builder
└── index.ts         Entry point
```
