# @webergency-utils/mongodb-model

Type-safe MongoDB model abstraction for Node.js — schema-first inference, converter recipes with auto-derived projections, smart filters, computed properties, named access policies, batched L1/L2 caching, HMAC-signed cursor pagination, streaming, and versioned migrations over root and embedded documents.

[![npm](https://img.shields.io/npm/v/@webergency-utils/mongodb-model)](https://www.npmjs.com/package/@webergency-utils/mongodb-model)
[![license](https://img.shields.io/npm/l/@webergency-utils/mongodb-model)](./LICENSE)
[![Maintenance](https://img.shields.io/badge/maintenance-active-brightgreen.svg)](#maintenance)
[![dependencies](https://img.shields.io/badge/dependencies-4-brightgreen.svg)](https://www.npmjs.com/package/@webergency-utils/mongodb-model?activeTab=dependencies)
[![npm downloads](https://img.shields.io/npm/dm/@webergency-utils/mongodb-model)](https://www.npmjs.com/package/@webergency-utils/mongodb-model)
<br>
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/webergency-utils/mongodb-model/badge)](https://securityscorecards.dev/viewer/?uri=github.com/webergency-utils/mongodb-model)
[![codecov](https://codecov.io/gh/webergency-utils/mongodb-model/graph/badge.svg)](https://codecov.io/gh/webergency-utils/mongodb-model)
[![CI](https://github.com/webergency-utils/mongodb-model/actions/workflows/ci.yml/badge.svg)](https://github.com/webergency-utils/mongodb-model/actions/workflows/ci.yml)
[![CodeQL](https://github.com/webergency-utils/mongodb-model/actions/workflows/codeql.yml/badge.svg)](https://github.com/webergency-utils/mongodb-model/actions/workflows/codeql.yml)

## TL;DR

```typescript
import { AbstractModels, ObjectId, defineModel } from '@webergency-utils/mongodb-model';

type JobDBE = { _id: ObjectId, title: string, status: 'draft' | 'published', internalNotes?: string };
type JobDTO = { id: string, title: string, status: 'draft' | 'published', internalNotes?: string };

class Models extends AbstractModels
{
    jobs;

    constructor( uri: string )
    {
        super( uri, { cursorSecret: process.env.CURSOR_SECRET });

        this.jobs = defineModel<JobDBE, JobDTO>(
            this,
            this.client.db( 'app' ).collection<JobDBE>( 'jobs' ),
            {
                cache      : { ttl: 60_000 },
                timestamps : true,
                converters :
                {
                    card : { pick: [ 'title', 'status' ] }
                },
                access :
                {
                    filters :
                    {
                        'guest-read' : async() => ({ status: 'published' }),
                        'admin'      : async() => ({})
                    },
                    defaults : ({ operation }) => operation === 'read' ? 'guest-read' : undefined
                }
            }
        );
    }
}

const models = new Models( process.env.MONGODB_URI! );

await models.scope.execute( async() =>
{
    const page = await models.jobs.list({ limit: 20, sort: { title: 1 } }, 'card' );
    console.log( page.items, page.nextCursor );
}, { auth: { role: 'guest' } });

await models.shutdown();
```

## Installation & Setup

```bash
npm install @webergency-utils/mongodb-model
```

**Requirements:** Node.js `>=22.24.0` (required by `mongodb@^8.0.0`).

`mongodb` (`^8.0.0`) is a normal dependency of this package (not a peer dependency). Prefer a single `mongodb` install in your dependency tree so app and library share one `ObjectId` class. If two copies are present, the library still rewrites foreign ObjectId-like values to its own `ObjectId` on query and write paths.

`snappy` is declared in `optionalDependencies` for MongoDB wire-protocol compression. When native `snappy` bindings are installed, `AbstractModels` defaults `compressors` to `['snappy']`; if `snappy` is omitted (`npm install --omit=optional`) or unavailable on the target platform, `resolveDefaultCompressors()` falls back automatically to Node's built-in `['zlib']`.

Auth for named access policies is read from async scope backed by Node's built-in `AsyncLocalStorage` (with automatic interop if the host app uses `@liqd-js/flow`). Pass it with `models.scope.execute(fn, { auth })` (or equivalent scope start); `scope.assign` alone is not enough outside an active scope.

See `example/` for a full domain (organizations → jobs → embedded applications) with converters, smart filters, computed properties, employer/recruiter access, cursors, and streams.

## Architecture & Internals

- **Registry:** `AbstractModels` owns the shared `MongoClient`, Flow `scope`, transactions, collection-wide cache invalidation, index & `$jsonSchema` validator synchronization (`syncIndexes`, `syncValidators`), distributed-lock versioned migrations (`migrate`, `rollbackMigration`, `migrationStatus`), inheritable `cursorSecret`, and graceful `shutdown()`.
- **Shared Base Model:** `AbstractBaseModel` is the shared superclass of `AbstractModel` and `AbstractPropertyModel`, owning collaborator state, lifecycle tracking, `ModelCache`, observability emitters (`on` / `off`), `Aggregator` batching, `$jsonSchema` validator sync (`syncValidator`), and read methods (`get`, `getMany`, `find`, `aggregate`, `count`, `exists`).
- **Root models:** `AbstractModel` / `defineModel` / `Model` — document CRUD (`create`, `createFrom`, `createMany`, `createManyFrom`, `update`, `updateOne`, `updateMany`, `upsert`, `findOneAndUpdate`, `findOneAndDelete`, `delete`, `deleteMany`, `restore`, `restoreMany`, `hardDelete`, `hardDeleteMany`, `bulkWrite`), `list`/`stream`/`find`/`aggregate`/`count`/`exists`/`distinct`/`explain`/`watch`/`forEachBatch`/`backfill`, `syncIndexes`/`syncValidator`, schema-first inference (`schema`), converter recipes with auto-derived projections, smart filters, computed properties, relations (`populate`), named access, timestamps, soft delete, optimistic concurrency (`versioning`), audit trails (`audit`), and lifecycle hooks.
- **Property models:** `AbstractPropertyModel` / `definePropertyModel` / `PropertyModel` — embedded array/object paths (e.g. `applications[]`) with the same read/write surface (`create(parentID, ...)`, `createFrom(parentID, ...)`, `createMany(parentID, ...)`, `createManyFrom(parentID, ...)`, `update`, `updateOne`, `updateMany`, `upsert`, `findOneAndUpdate`, `findOneAndDelete`, `delete`, `deleteMany`, `restore`, `restoreMany`, `hardDelete`, `hardDeleteMany`, segment-batched single-roundtrip `bulkWrite`, `distinct`, `explain`, `watch`, `syncIndexes`, `syncValidator`).
- **Auto-derived projections:** Declarative `pick`, `rename`, and `extends` converter recipes automatically derive inclusion `$project` stages (`projection: false` opts out), and `mergeSortIntoInclusionProjection` merges required `sort` fields without MongoDB path collisions during `list`, `stream`, `find`, and `explain`.
- **Access:** Named policies in `access.filters`; `defaults` picks a policy from operation + Flow auth. Subdocument ID mutations verify subdocument predicates via pipeline before mutating.
- **Caching:** Built-in `ModelCache` (`cache: true | ModelCacheOptions | ModelCacheInstance`) caches `get` / `getMany` results per conversion and access scope with optional distributed L2 store (`store: ModelExternalCacheStore`), batching multi-ID L2 reads and writes via `getMany` / `setMany` (with automatic `Promise.all` fallback for single-key stores), invalidating on ID mutations, clearing on filter mutations, and invalidating sibling models registered on the same collection.
- **Observability:** Hierarchical `observability` configuration (`AbstractModels` -> `AbstractModel` -> `AbstractPropertyModel`) with O(1) fast-path operation filtering (`operations`), three-tier synchronous `context` resolution (`options.context` > `models.scope` `context` > `observability.context`), PII redaction (`redactFields`), rich caller `query` / `mutation` metadata, and `internal: true` pre-query attribution.
- **Pagination & cursor security:** Opaque cursors from `list` (`next:` / `prev:`) are strictly validated against non-array payloads and NoSQL operator injection (throwing `ModelCursorError`), with optional HMAC-SHA256 signing via `cursorSecret`; `stream` yields one converted document at a time.
- **Dual ObjectId installs:** BSON resolve / update / access / cursor paths coerce foreign ObjectId-like values.

Runtime dependencies (4): `mongodb` (driver & BSON types), `@webergency-utils/aggregator` (same-tick `get` / `getMany` DataLoader batching), `@webergency-utils/object-hash` (deterministic access-filter scope hashing), `@webergency-utils/mongodb-query-optimizer` (aggregation pipeline stage fusion & pruning). Async request context & transaction session propagation use Node's built-in `AsyncLocalStorage` (with automatic fallback interop when `@liqd-js/flow` is active). Optional dependency (1): `snappy` (wire compression, with automatic built-in `zlib` fallback).

## Glossary

- **DBE / DTO** — database entity vs API shape; converters map between them.
- **Converter recipe** — declarative `pick`, `omit`, `rename`, `extends`, `custom`, or `'auto'` DTO mapping with optional auto-derived MongoDB projection.
- **Schema-first model** — model whose `DBE`, default `DTO`, converter return types, and runtime validator are inferred directly from a `Standard Schema v1` or Zod/Valibot `schema`.
- **Smart filter** — named filter/pipeline methods passed as `smartFilter: { byStatus: 'new' }`.
- **Computed property** — `$addFields` / `$lookup` stages attached via converters or aggregate options.
- **Named access policy** — string key under `access.filters` resolved by `defaults` or per-call `access`.
- **Property model** — model bound to an embedded path on a root collection.
- **Cursor** — opaque, optionally HMAC-signed pagination token from `list` (`cursors.next` / `cursors.prev`, `nextCursor` / `prevCursor`).
- **Migration** — versioned `{ id, description?, transactional?, up, down? }` step tracked and lease-locked in `_migrations`.

## API Reference

### `AbstractModels`

Registry for models sharing one Mongo client.

- **constructor(`connectionString`, `options?`)** — creates or reuses a pooled `MongoClient`. Supports `ModelsOptions` (`optimizer`, `observability`, `queryDefaults`, `retry`, `audit`, `cursorSecret`, `migrations`, `migrationsCollection`, `migrationsDatabase`, plus `MongoClientOptions`).
- **`scope`** — `{ start, assign, set, get, execute }` Flow helpers; use `execute(fn, scope)` for request auth.
- **`transaction(fn, options?)`** — `withTransaction` wrapper with automatic `ClientSession` propagation and optional transient retry.
- **`syncIndexes(options?)` / `syncValidators(options?)`** — synchronize declarative indexes and MongoDB `$jsonSchema` collection validators across all registered models.
- **`registerMigrations(migrations)` / `migrate(migrationsOrOptions?, options?)` / `rollbackMigration(migrationsOrOptions?, options?)` / `migrationStatus(migrations?, options?)`** — register and run versioned database migrations with distributed lease locking.
- **`ping()` / `healthCheck()` / `withRetry(fn, options?)` / `watch(options?)`** — diagnostics, transient retry wrapper, and multi-collection Change Stream watcher.
- **`shutdown({ timeout? })`** — wait for in-flight ops (optional timeout), then close the client.
- **`assertOpen()` / `trackOperation()`** — used by models during queries.
- **`resolveDefaultCompressors(probe?)`** — returns `['snappy']` when `snappy` resolves or `['zlib']` otherwise.

### `AbstractBaseModel`

Shared superclass extended by both `AbstractModel` and `AbstractPropertyModel`. Exported so consumers can write helpers that accept either a root model or a subdocument property model.

- **Reads:** `get(idOrIds, options?)`, `getMany(ids, options?)`, `find(options, conversion?, sort?)`, `aggregate(pipeline, options?)`, `count(pipelineOrOptions?, options?)`, `exists(idOrFilter?, options?)`, `explain(listOptionsOrPipeline?, verbosity?)`
- **Schema & Indexes:** `syncIndexes(options?)`, `syncValidator(options?)`
- **Cache & Diagnostics:** `cacheStats()`, `invalidateCache(ids?, options?)`, `primeCache(id, value, options?)`, `idCollisionRisk(options?)`, `withRetry(fn, options?)`
- **IDs:** `dbeID(id)`, `dtoID(id)`
- **Events:** `on(event, handler)`, `off(event, handler)` for `'query' | 'mutation' | 'slowQuery' | 'cache' | 'error'`
- **Resolvers:** `resolveSmartFilter(smartFilter)`, `resolveComputedProperties(properties)`

### `AbstractModel` / `defineModel` / `Model`

Root collection model (extends `AbstractBaseModel`). Supports both explicit `<DBE, DTO>` generics and schema-first inference via `{ schema }` (Standard Schema v1 / Zod / Valibot).

- **Reads:** `get`, `getMany`, `find`, `list`, `stream`, `aggregate`, `count`, `exists`, `distinct`, `explain`, `watch`, `forEachBatch`
- **Writes:** `create`, `createFrom`, `createMany`, `createManyFrom`, `update`, `updateOne`, `updateMany`, `upsert`, `findOneAndUpdate`, `findOneAndDelete`, `delete`, `deleteMany`, `restore`, `restoreMany`, `hardDelete`, `hardDeleteMany`, `bulkWrite`, `backfill`
- **Extensions:** `schema`, `jsonSchema`, `validate`, `converters`, `smartFilters`, `computedProperties`, `access`, `cache`, `optimizer`, `observability`, `indexes`, `timestamps`, `softDelete`, `versioning`, `relations`, `hooks`, `id`, `queryDefaults`, `collation`, `maxTimeMS`, `retry`, `audit`, `cursorSecret`
- **IDs:** override `dbeID` / `dtoID` when ids are not raw ObjectIds (`defineModel` and `Model` convert `_id` via `String(id)` by default unless `dtoID` is overridden)
- **Events:** `on('query' | 'mutation' | 'slowQuery' | 'cache' | 'error', handler)` / `off`

`list` returns an array augmented with `{ items, total?, cursors: { next?, prev? }, nextCursor?, prevCursor? }`. Pass `cursor: page.nextCursor` (or `{ after: page.cursors.next }`) with the same `sort` for the next page.

### `AbstractPropertyModel` / `definePropertyModel` / `PropertyModel`

Embedded-document model (`path` like `applications[]`, extends `AbstractBaseModel`). Supports both explicit `<RootDBE, DBE, DTO>` generics and schema-first inference via `{ path, schema }`.

- **Reads:** `get`, `getMany`, `find`, `list`, `stream`, `aggregate`, `count`, `exists`, `distinct`, `explain`, `watch`, `forEachBatch`
- **Writes:** `create(parentID, dbe, id?, options?)`, `createFrom(parentID, data, fromKeyOrId?, idOrOptions?, options?)`, `createMany(parentID, items, idsOrOptions?, options?)`, `createManyFrom(parentID, items, ...)`, `update(id, update, options?)`, `updateOne(match, update, options?)`, `updateMany(idsOrFilter, update, options?)`, `upsert(...)`, `findOneAndUpdate(...)`, `findOneAndDelete(...)`, `delete(id, options?)`, `deleteMany(idsOrFilter, options?)`, `restore`, `restoreMany`, `hardDelete`, `hardDeleteMany`, `bulkWrite(operations, options?)`, `backfill`
- `bulkWrite` compiles consecutive batchable subdocument mutations (`create`, `update`, ID-array `updateMany`, `delete`, ID-array `deleteMany`) into single-roundtrip `collection.bulkWrite` segments while caching parent lookups per `parentID` and supporting `ordered: false` partial-progress error aggregation.
- Access filters may use `_root` to constrain the parent document, and subdocument-level access filters are verified before ID updates/deletes.

### `ModelCache`

In-memory TTL/LRU cache with optional distributed L2 store (`cache: true | ModelCacheOptions | ModelCacheInstance`):

- **Options:** `{ ttl?: number, maxTTL?: number, sliding?: boolean, maxSize?: number, clone?: boolean, store?: ModelExternalCacheStore }`
- **Batch methods:** `getMany(keys)`, `getManyAsync(entries)`, `setMany(entries)`, `setManyAsync(entries)` (alongside `get`, `getAsync`, `set`, `setAsync`, `invalidateIds`, `invalidateIdsAsync`, `clear`, `clearAsync`, `stats`, and `buildCacheKey`).
- Automatically caches `get` / `getMany` responses by conversion and access filter hash, batching L2 reads and writes in a single round-trip when `store.getMany` / `store.setMany` are provided (or `Promise.all` over `store.get` / `store.set` otherwise).
- Automatically invalidates affected IDs on `update`, `updateOne`, `updateMany`, `delete`, and `deleteMany`, clears on non-ID filter mutations, and invalidates sibling models registered on the same collection in `AbstractModels`.

### Observability & Query Context

Configure `observability` on `AbstractModels`, `AbstractModel`, or `AbstractPropertyModel` (`boolean | ObservabilityOptions`) and/or subscribe via `models.on(event, handler)` and `model.on(event, handler)`:

- **Selective Operation Filtering (`operations`):** Pass an array of categories/operations (e.g. `['mutation']`, `['find', 'aggregate', 'update', 'delete']`) or a boolean override map (e.g. `{ mutation: true, delete: false }`, `{ internal: false }`). Supported category tokens: `'query'`, `'mutation'`, `'create'`, `'update'`, `'delete'`, `'cache'`, `'error'`, `'slowQuery'`, `'internal'`, plus exact operations (`'get'`, `'getMany'`, `'find'`, `'list'`, `'stream'`, `'aggregate'`, `'count'`, `'exists'`, `'create'`, `'createFrom'`, `'createMany'`, `'update'`, `'updateOne'`, `'updateMany'`, `'delete'`, `'deleteMany'`).
- **Zero-Overhead Fast Path:** Disabled read queries skip payload construction and scope lookups in O(1) unless `slowQueryMs` is exceeded (`slowQuery` event) or an `error` occurs (`error` event).
- **Three-Tier Context Resolution (`context` & `traceID`):** Merged synchronously when an event is observed in priority order:
  1. Per-call `options.context` (and `options.traceID`) on any read or mutation call
  2. Scoped `context` object in `models.scope.execute(fn, { context: { route: 'POST /jobs' }, traceID: 'req-1' })`
  3. `observability.context` configured as an array of scope keys (e.g. `['userID', 'tenant']`) or a synchronous resolver `() => Record<string, unknown> | undefined`
- **Rich Caller Metadata & Internal Pre-Queries:**
  - `ModelQueryEvent`, `ModelSlowQueryEvent`, and `ModelErrorEvent` include `query?: ModelQueryContext` (`filter`, `smartFilter`, `computedProperties`, `sort`, `limit`, `skip`, `cursor`, `access`, `ids`).
  - `ModelMutationEvent` includes `ids`, `parentID` (for `PropertyModel` creates), `filter`, and `smartFilter`.
  - Internal pre-queries (pipeline smartFilter resolution, `documentBefore` + `documentAfter` snapshots, `duplicateIgnore` fallback, and `PropertyModel` subdocument ID resolution) emit `query` events with `internal: true` and `parentOperation`.

### Converters

- **`createDefaultConverters({ dtoID })`** — default `dto` / `dbe`
- **`compileConverters(recipes, { dtoID })`** — compiles `pick` / `omit` / `rename` / `custom` / `extends` / `computedProperties` / `projection` recipes. `pick`, `rename`, and `extends` recipes automatically derive an inclusion `projection` unless overridden or disabled with `projection: false`.
- **`mergeSortIntoInclusionProjection(projection, sort)`** — safely merges sort keys (including `_root.*` fields) into an inclusion projection without introducing MongoDB path collisions or modifying exclusion projections.

### Access

- **`AccessControl`** — named filters + defaults; deny-fast on `false`
- Per-call `access: 'policy-name' | false` overrides defaults

### Transactions, Validation & Cursor Pagination

- **Transactions (`models.transaction(fn)` & `options.session`)**: `await models.transaction(async (session) => { ... })` automatically propagates the active `ClientSession` through `AsyncLocalStorage` scope to every read (`get`, `getMany`, `find`, `list`, `stream`, `count`, `exists`, `aggregate`, `distinct`) and write (`create`, `createFrom`, `createMany`, `update`, `updateOne`, `updateMany`, `upsert`, `delete`, `deleteMany`, `restore`, `restoreMany`, `hardDelete`, `hardDeleteMany`, `bulkWrite`) inside the callback. You can also pass `{ session }` per call. Active transactions bypass reading/populating `ModelCache` and replay cache invalidations after commit.
- **Runtime Validation (`validate`)**: Pass a function `(data, ctx) => ...`, a Standard Schema v1 (`~standard.validate`), a Zod/Valibot-compatible schema (`safeParse` / `safeParseAsync` / `parse`), or `{ create?, update? }` in `defineModel` / `definePropertyModel` (or override `protected validate(data, ctx)` on subclasses). Failures throw `ModelValidationError` (`MODEL_VALIDATION_ERROR`, with `issues`) and emit `error` observability events.
- **Keyset Cursor Pagination (`after` / `before` / `nextCursor` / `prevCursor`)**: `list()` results include ready-to-pass `page.nextCursor` (`next:<token>`) and `page.prevCursor` (`prev:<token>`) alongside `page.cursors`. `list()`, `stream()`, `find()`, and `aggregate()` accept `{ after }` and `{ before }` (either raw base64url tokens or prefixed tokens) in addition to `{ cursor }`.

### Timestamps, Soft Delete, Upsert, Distinct, Hooks, Indexes & Bulk Operations

- **Lifecycle Timestamps (`timestamps`)**: Configure `timestamps: true` or `{ createdAt?: string | false, updatedAt?: string | false }` on `defineModel` / `definePropertyModel` (or constructor extensions) to automatically manage `createdAt` and `updatedAt` across `create`, `createMany`, `update`, `updateOne`, `updateMany`, `upsert`, and `bulkWrite`.
- **Soft Delete (`softDelete`)**: Configure `softDelete: true` or `{ field?: string, deletedAtField?: string | false }`. Read operations (`get`, `getMany`, `find`, `list`, `stream`, `count`, `exists`, `distinct`) automatically exclude soft-deleted documents unless `{ includeDeleted: true }` is passed. `delete` / `deleteMany` perform soft deletes by default; use `restore(id)` / `restoreMany(idsOrFilter)` to restore soft-deleted records, and `hardDelete(id)` / `hardDeleteMany(idsOrFilter)` (or `{ hard: true }`) for physical removal.
- **Atomic Upsert (`upsert`) & `distinct()`**:
  - `await model.upsert(filter, update, options?)` (and `await propModel.upsert(parentID, filter, update, options?)`) atomically updates a matching document/subdocument or inserts a new one with a generated ID, timestamps, validation, hooks, and cache invalidation.
  - `await model.distinct(field, filterOrOptions?, options?)` returns unique values for `field` while respecting access policies, smart filters, and soft-delete filters.
- **Lifecycle Hooks (`hooks`)**: Configure `beforeCreate`, `afterCreate`, `beforeUpdate`, `afterUpdate`, `beforeDelete`, and `afterDelete` (or define methods on model subclasses). `beforeCreate` / `beforeUpdate` may return a transformed payload, and any hook can register `ctx.afterCommit(fn)` callbacks that run only after an active `models.transaction()` commits (or immediately when outside a transaction).
- **Declarative Index Management (`indexes` & `syncIndexes`)**: Declare `indexes` on root and property models (property model index keys are automatically prefixed with the embedded path). Call `await model.syncIndexes({ dryRun?, dropObsolete?, background? })` or `await models.syncIndexes(...)` to inspect and synchronize collection indexes.
- **Bulk Operations (`bulkWrite`)**: `await model.bulkWrite(operations, options?)` executes mixed batch mutations (`create`, `insertOne`, `update`, `updateOne`, `updateMany`, `upsert`, `delete`, `deleteOne`, `deleteMany`) with full access control, timestamps, soft-delete translation, validation, hooks, observability, and cache invalidation.

### Atomic `findOneAndUpdate` & `findOneAndDelete`, Optimistic Concurrency, Relations, Explain, Change Streams & L2 Cache

- **Atomic `findOneAndUpdate` & `findOneAndDelete`:**
  - `await model.findOneAndUpdate(idOrFilter, update, options?)` and `await model.findOneAndDelete(idOrFilter, options?)` (available on both `AbstractModel` and `AbstractPropertyModel`) atomically mutate and return the converted DTO (default `'dto'`, or any converter via `{ as: 'summary' }` or shorthand `'summary'`).
  - Supports `{ returnDocument: 'before' | 'after', sort, upsert, expectedVersion, populate, hard }`.
- **Optimistic Concurrency Control (`versioning` & `ModelVersionConflictError`):**
  - Configure `versioning: true | 'versionField' | { field?: string, initialVersion?: number }` on models.
  - Automatically initializes the version field on `create` / `createMany` / `upsert` and increments it via `$inc` on updates.
  - Pass `{ expectedVersion: number }` to `update`, `updateOne`, `updateMany`, `findOneAndUpdate`, or `bulkWrite` operations; if a concurrent write modified the document first, throws `ModelVersionConflictError` (`MODEL_VERSION_CONFLICT`).
- **Application-Level Relation Hydration (`relations` & `populate`):**
  - Declare `relations` on `defineModel` / `definePropertyModel` (`{ author: { model: () => users, localField: 'authorId', type: 'one' }, comments: { model: 'comments', foreignField: 'postId', type: 'many' } }`).
  - Pass `populate: 'author' | ['author', 'comments'] | [{ path: 'author', as: 'summary', populate: 'organization' }]` (or dot-notation `'author.organization'`) to `get`, `getMany`, `find`, `list`, `findOneAndUpdate`, and `findOneAndDelete`. Hydrates related records in batched `getMany` / `list` calls (DataLoader-style) without `$lookup` pipeline bloat.
- **Query Plan Inspection & Diagnostics (`explain`, `ping`, `healthCheck`, `cacheStats`):**
  - `await model.explain(listOptionsOrPipeline?, verbosity?)` returns a structured `ModelExplainResult` (`collection`, `pipeline`, `winningPlan`, `indexUsed`, `isCollectionScan`, `totalDocsExamined`, `totalKeysExamined`, `executionTimeMillis`, `nReturned`, `raw`).
  - `await models.ping()` and `await models.healthCheck()` report connectivity, latency, registered model/collection counts, in-flight operation count, and shutdown status.
  - `model.cacheStats()` returns `{ hits, misses, sets, invalidations, clears, size, hitRate }`.
- **Change Streams & Cross-Instance Cache Invalidation (`watch`):**
  - `const stream = model.watch({ operations, filter, fullDocument, as, invalidateCache, onChange, onError })` (and `models.watch(...)`) wraps MongoDB Change Streams with automatic local/sibling cache invalidation, DTO conversion, event emitter (`stream.on('change' | 'error', ...)`), and `AsyncIterable` (`for await (const ev of stream)`) support.
- **Async / Distributed L2 Cache Adapter (`ModelExternalCacheStore`, `invalidateCache`, `primeCache`):**
  - Pass `store: ModelExternalCacheStore` (`get`, `getMany`, `set`, `setMany`, `delete`, `clear`) in `cache` options for a two-tier L1 (in-memory) + L2 (Redis / Valkey / custom) cache with automatic L1 backfill on L2 hits.
  - `model.invalidateCache(idOrIds?)` and `model.primeCache(id, value, options?)` provide public cache invalidation and warming hooks.
- **Safe Cryptographic ID Generation & Collision Protection (`id`, `generateRandomId`, `estimateIdCollisionRisk`, `ModelIdCollisionError`):**
  - Default `id()` uses Node's `node:crypto` (`randomBytes`) to generate a 24-hex ObjectId-compatible string (4-byte Unix epoch timestamp + 8-byte per-call CSPRNG entropy), eliminating static process-random/counter collisions across serverless workers.
  - Configure `id` in `defineModel` / `definePropertyModel` (or constructor extensions) using built-in strategies (`'objectId' | 'cryptoHex' | 'uuid' | 'ulid' | 'nanoid' | 'base62'`), custom `{ strategy, length, alphabet, prefix, maxRetries, verifyUniqueness, expectedCount, minEntropyBits, maxCollisionRisk }`, or a custom generator function `(ctx) => ...`.
  - Automatic collision retry: `create`, `createMany`, and `bulkWrite` guarantee intra-batch uniqueness, check existing parent subdocuments on `PropertyModel`, and automatically regenerate and retry auto-generated IDs on `E11000` `_id` / `id` collisions up to `maxRetries` (default `5`), throwing `ModelIdCollisionError` (`MODEL_ID_COLLISION`) if exhausted.
  - Birthday-paradox collision risk calculator: `estimateIdCollisionRisk(options)` and `model.idCollisionRisk(expectedCountOrOptions?)` return `{ entropyBits, alphabetSize, length, expectedCount, collisionProbability, maxCountForOneInBillion, maxCountForOneInMillion, maxCountForOneInThousand, riskLevel }`.
- **Batch `createManyFrom` (`model.createManyFrom` & `propModel.createManyFrom`):**
  - Converts an array of external payloads through `converters.from` (`default` or any named converter key) in parallel and inserts them in a single batched `createMany` call: `await model.createManyFrom(items, fromKey?, ids?, options?)` or `await model.createManyFrom(fromKey, items, ids?, options?)`.
- **Configurable `collation`, `maxTimeMS`, `hint`, & `readPreference` (`queryDefaults`):**
  - Configure `queryDefaults: { collation, maxTimeMS, hint, readPreference }` (or top-level `collation` / `maxTimeMS`) on `AbstractModels`, `defineModel`, or `definePropertyModel`, and override per call on `get`, `getMany`, `list`, `find`, `aggregate`, `exists`, `distinct`, and `explain`.
  - Pass `collation: false` to disable the default `{ locale: 'en' }` collation (for binary index comparisons), a locale string shorthand like `collation: 'cs'`, or a full `CollationOptions` object.
- **Transient Error & `WriteConflict` Retry with Exponential Backoff (`retry`, `withRetry`, `models.transaction`):**
  - Configure `retry: true | maxAttempts | { maxAttempts?, baseDelayMs?, maxDelayMs?, jitter?, shouldRetry?, onRetry? }` on `AbstractModels` or individual models.
  - Use `await model.withRetry(fn, options?)`, `await models.withRetry(fn, options?)`, or `await models.transaction(fn, { retry: true })` to automatically retry `WriteConflict` (`112`), `TransientTransactionError`, `UnknownTransactionCommitResult`, `PrimarySteppedDown`, and network reset errors with exponential backoff and jitter.
- **Observability PII / Secret Redaction (`redactFields` & `redactReplacement`):**
  - Configure `observability: { redactFields: true | ['password', 'ssn', 'apiKey'], redactReplacement: '[REDACTED]' }` to recursively mask sensitive keys across `pipeline`, `filter`, `smartFilter`, `update`, `query`, `context`, `documentBefore`, and `documentAfter` in `query`, `mutation`, `slowQuery`, and `error` events.
- **Cursor-Paginated Batch Processor & Backfill Helper (`forEachBatch` & `backfill`):**
  - `await model.forEachBatch(options?, async (batch, meta) => { ... })` iterates through large collections or subdocument arrays in cursor-paginated batches (`batchSize`, `maxBatches`, `maxItems`; return `false` to stop early) without holding a long-lived server cursor open.
  - `await model.backfill(async (doc, meta) => patchOrNull, { batchSize?, dryRun?, onProgress? })` scans documents in batches and applies chunked `bulkWrite` updates, returning `{ batches, scanned, matched, modified, skipped, dryRun }`.
- **Declarative Audit Trail (`audit`):**
  - Configure `audit: true | 'audit_logs' | onAuditFn | { collection?, onAudit?, actions?, captureBefore?, captureAfter?, computeDiff?, redactFields?, redactReplacement? }` on `AbstractModels` or individual models.
  - Automatically captures `before` and `after` snapshots on updates, computes field-level `changes` (`{ [field]: { before, after } }`) via `computeAuditDiff`, redacts sensitive fields, and dispatches `ModelAuditEntry` records to `onAudit` and/or a MongoDB audit collection.

### Schema-First Type Inference, `$jsonSchema` Sync, Signed Cursors & Versioned Migrations

- **Schema-First Type Inference (`schema`) & MongoDB `$jsonSchema` Sync (`jsonSchema`, `syncValidator`, `syncValidators`):**
  - Pass `schema` (any `Standard Schema v1` object with `~standard.validate` or Zod/Valibot schema with `safeParse` / `parse`) to `defineModel`, `Model`, `definePropertyModel`, or `PropertyModel` without writing manual `<DBE, DTO>` generics. TypeScript automatically infers `DBE`, default `DTO` (`_id` mapped to `id: string`), and converter recipe return types (`pick`, `omit`, `rename`, `extends`), while auto-wiring `schema` as the runtime `validate` guard.
  - Configure `jsonSchema` (`Document | { schema, validationLevel?: 'off' | 'strict' | 'moderate', validationAction?: 'error' | 'warn' }`) or let `extractSchemaJsonSchema(schema)` extract it from `~standard.jsonSchema` / `schema.toJSONSchema()`. `normalizeMongoJsonSchema` strips `$schema` / `$id` / `$defs` / `default`, converts `const` to single-element `enum`, and maps `type: 'integer'` to `bsonType: ['int', 'long']`.
  - Call `await model.syncValidator({ dryRun?, validationLevel?, validationAction?, session? })` or `await models.syncValidators(options?)` to apply `$jsonSchema` collection validators via `collMod` (automatically falling back to `createCollection` on `NamespaceNotFound` code `26`).
- **Typed Cursor Validation & HMAC-SHA256 Tamper Protection (`ModelCursorError` & `cursorSecret`):**
  - `generateCursorCondition(cursor, sort, options?)` strictly validates base64url encoding, array structure, sort-key arity, and BSON scalar payloads (`null`, `string`, `boolean`, finite `number`, valid `{ $oid }`, valid `{ $date }`), rejecting malformed or operator-injected tokens with `ModelCursorError` (`code: 'MODEL_CURSOR_ERROR'`, `reason: 'INVALID_FORMAT' | 'INVALID_SIGNATURE' | 'SORT_MISMATCH' | 'INVALID_VALUE'`).
  - Configure `cursorSecret: string | Buffer` on `AbstractModels` (inherited by all registered root and property models) or per model to sign every cursor token (`<payload>.<hmac-sha256>`) over both the sort specification and cursor values using `getCursor(dbe, sort, { secret })` and constant-time `timingSafeEqual` verification.
- **Versioned Migration Runner (`registerMigrations`, `migrate`, `rollbackMigration`, `migrationStatus`):**
  - Register `ModelMigrationDefinition[]` (`{ id, description?, transactional?, up(ctx), down?(ctx) }`) via `new AbstractModels(uri, { migrations, migrationsCollection?, migrationsDatabase? })` or `models.registerMigrations([...])`.
  - `await models.migrate({ to?, steps?, dryRun?, transactional?, lockTTL?, owner?, collection?, database? })` acquires an atomic lease lock in `_migrations` (`__migration_lock__`, automatically taking over expired leases), runs pending `up` handlers (wrapping `transactional: true` steps in `models.transaction()`), records execution metadata, and releases the lock.
  - `await models.rollbackMigration({ steps?, to?, dryRun?, transactional? })` rolls back applied migrations in reverse order (`to: ''` rolls back all), and `await models.migrationStatus()` reports `{ applied, pending, unknownApplied }`. Failures throw `ModelMigrationError` (`MODEL_MIGRATION_ERROR | MODEL_MIGRATION_LOCKED | MODEL_MIGRATION_CONFLICT`). Standalone helpers `runMigrations`, `rollbackMigrations`, and `getMigrationStatus` are also exported.

### Polymorphism, Atlas & Vector Search, Facets & GroupBy, Distributed Redis Cache & Field-Level Encryption

- **Explicit Access Policy Bypass (`access: false`):**
  - Pass `{ access: false }` on any read or write call (trusted system/cron/webhook paths) to explicitly bypass `access.defaults` without registering a dummy pass-through policy.
- **Partial & Operator-Aware Schema Update Validation:**
  - Models configured with `schema` automatically validate both full creates and partial/operator updates (`{ status: 'published' }`, dotted paths `'profile.bio'`, `$set`, `$setOnInsert`, `$inc`, `$mul`, `$min`, `$max`, `$push`, `$addToSet`, and `$unset` required-field checks) without requiring full-document payloads on updates.
- **Inherited Parent Soft-Delete & Access on `PropertyModel` (`inheritParentSoftDelete`, `inheritParentAccess`):**
  - Configure `inheritParentSoftDelete: true` and/or `inheritParentAccess: true` on `definePropertyModel` / `PropertyModel` (or globally on `AbstractModels`) so subdocument reads (`list`, `get`, `count`) and writes (`create`, `update`, `delete`, `restore`) automatically enforce all ancestor soft-delete and access filters.
- **Single-Collection Polymorphism / Discriminators (`discriminator`):**
  - Share one MongoDB collection across multiple typed models via `discriminator: 'article'` or `discriminator: { field: 'kind', value: 'article' }` (plus optional `name` for `models.getModel(name)`). Automatically stamps the discriminator on `create` / `createMany` / `upsert` / `bulkWrite` and scopes every read, aggregation, update, delete, and `watch` stream.
- **Atlas Search (`search`) & Vector Search (`vectorSearch`):**
  - `await model.search({ index?, text?, phrase?, autocomplete?, compound?, operator?, highlight?, count?, includeScore?, includeHighlights?, includePaginationToken? }, listOptions?, as?)` compiles Stage-0 `$search` pipelines and attaches `searchScore` / `searchHighlights` / `searchSequenceToken` metadata.
  - `await model.vectorSearch({ index, path, queryVector, numCandidates?, limit, exact?, filter?, includeScore? }, listOptions?, as?)` compiles Stage-0 `$vectorSearch` ANN/ENN pipelines, merging model access, soft-delete, and discriminator filters directly into `$vectorSearch.filter` and attaching `vectorScore`.
- **Typed Faceted Search (`facet`) & Declarative Aggregations (`groupBy`):**
  - `await model.facet({ items: { limit: 20, as: 'card' }, byStatus: { sortByCount: 'status' }, salaryBands: { bucket: { groupBy: 'salary', boundaries: [0, 100_000, 200_000], default: '200k+' } }, total: { count: true } }, options?)` runs multi-slice `$facet` queries with automatic DTO conversion per slice.
  - `await model.groupBy({ by: ['status', 'department'], count: true, avg: { avgSalary: 'salary' }, max: { topSalary: 'salary' }, having: { count: { $gte: 2 } }, sort: { count: -1 }, limit: 10 })` builds access- and soft-delete-aware `$group` summaries.
- **Distributed Redis / Valkey L2 Cache & Stampede Protection (`RedisCacheStore`, `InMemoryExternalCacheStore`, `enableChangeStreamInvalidation`):**
  - `new RedisCacheStore(redisClient, { prefix?, defaultTTL?, clientStyle?, serializer? })` implements `ModelExternalCacheStore` over any `ioredis` / `node-redis`-compatible client with `MGET`, `SET PX` + reverse ID-set indexing (`SADD` / `SMEMBERS` + `DEL`), and `KEYS` / `SCAN`-based `clear()`.
  - `ModelCache` supports `{ namespace, singleflight: true }` (`getOrLoadAsync`) to coalesce concurrent L1/L2 cache misses and `clearLocal()`, while `models.enableChangeStreamInvalidation()` watches collection Change Streams to evict local L1 caches across multi-node deployments without redundant L2 write-backs.
- **Application-Layer Field-Level Encryption (`createFieldCipher`, `createFieldEncryptionHooks`, `createBlindIndexSmartFilter`):**
  - `const cipher = createFieldCipher({ key, keyId: 'v2', previousKeys: { v1: oldKey }, blindIndexKey })` provides authenticated AES-256-GCM field envelopes (`enc:v1:<keyId>:<iv>:<tag>:<ct>`) bound to field-path AAD, transparent key rotation (`needsRotation`, `reencrypt`), and deterministic HMAC-SHA256 blind indexes (`cipher.blindIndex(value)`).
  - `createFieldEncryptionHooks({ cipher, fields: [{ field: 'ssn', blindIndexField: 'ssnHash' }, 'profile.taxId'] })` encrypts plaintext fields on `beforeCreate` / `beforeUpdate` (including `$set` / `$setOnInsert` / dotted paths), and `decryptDocumentFields(doc, cipher, fields)` / `createBlindIndexSmartFilter(cipher, 'ssnHash', { domain: 'ssn' })` decrypt DTOs and query equality via blind indexes.

### Helpers (selected)

Re-exported helpers include `objectHash`, `objectFlatten`, `deleteNullishProperties`, `i18n`, `resolveBSONObject`, `getCursor`, `generateCursorCondition`, `mergeSortIntoInclusionProjection`, `normalizeMongoJsonSchema`, `extractSchemaJsonSchema`, `resolveModelJsonSchema`, `resolveDefaultCompressors`, `generateRandomId`, `createIdGenerator`, `estimateIdCollisionRisk`, `getActiveSession`, and related utilities. Pipeline/converter/access internals (`PipelineBuilder`, `type PipelineParams`, `type ResolvedModelJsonSchema`, `ConverterManager`, `AccessControl`) and internal symbols (`CLEAR_LOCAL_CACHE`, `EMIT_OBSERVABILITY_EVENT`, `GET_ANCESTORS`, `GET_CURSOR_SECRET`, `GET_DISCRIMINATOR`, `GET_MANAGED_INDEXES`, `GET_OBSERVABILITY_OPTIONS`, `GET_OPTIMIZER_OPTIONS`, `GET_PARENT`, `HAS_OBSERVABILITY_LISTENERS`, `INCLUDE_DELETED`, `INVALIDATE_COLLECTION_CACHE`, `REGISTER_MODEL`, `RESOLVED_ACCESS`, `RESOLVED_OPERATION_FILTER`, `RESOLVED_SESSION`) are exported for advanced composition.

### Errors

- `ModelError`, `ModelQueryError`, `ModelConverterError`, `ModelAccessDeniedError`, `ModelAccessConfigError`, `ModelValidationError`, `ModelVersionConflictError`, `ModelIdCollisionError`, `ModelCursorError`, `ModelMigrationError`, `ConverterRecipeError`

## Troubleshooting

### Access always looks like guest / deny

Cause: auth was set with `scope.assign` outside Flow.  
Fix: wrap work in `models.scope.execute(async () => { ... }, { auth })`.

### ObjectId filters miss documents

Cause: app and library resolved different `mongodb` copies (`instanceof` fails).  
Fix: dedupe `mongodb` in the lockfile. The library also coerces foreign ObjectId-like values on model paths.

### Property `list({ count: true, cursor: 'prev:…' })` threw sort mismatch

Fixed: count pipelines omit the pagination cursor and reuse the normalized list sort. Upgrade to a build that includes that fix.

### Cursor throws `ModelCursorError` (`INVALID_SIGNATURE` or `SORT_MISMATCH`)

Cause: the client replayed a cursor token under a different `sort` specification than the `list()` call that issued it, or `cursorSecret` was rotated / omitted when the cursor was generated.  
Fix: pass the exact same `sort` object across paginated `list()` / `stream()` / `find()` calls and ensure all app instances share the same `cursorSecret`. Catch `err instanceof ModelCursorError` and inspect `err.reason` to return HTTP `400 Bad Request` instead of `500`.

### `models.migrate()` throws `ModelMigrationError` (`MODEL_MIGRATION_LOCKED`)

Cause: another instance is actively running migrations (holding `__migration_lock__` in `_migrations` before `expiresAt`), or a previous runner crashed and its lease TTL (`lockTTL`, default `300000` ms) has not expired yet.  
Fix: run `await models.migrationStatus()` to inspect applied vs pending migrations, wait for the active runner or lease TTL expiration, or configure a shorter `lockTTL` for short-lived migration jobs.

## Maintenance

This package is actively maintained.

Bug reports and pull requests are welcome. Security issues and critical
regressions are prioritized. New features are considered when they align
with the package's existing scope.
