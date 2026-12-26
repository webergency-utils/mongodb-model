import { ClientSession, CollationOptions, Collection, CreateIndexesOptions, Db, Document, Filter, FindOptions, IndexDescription, IndexDirection, MongoClient, MongoClientOptions, ObjectId, OneOrMore, ReadPreferenceLike, TransactionOptions, UpdateFilter } from 'mongodb';
import type { OptimizerOptions } from '@webergency-utils/mongodb-query-optimizer';
import type { ModelCacheConfig } from '../cache.js';
import type { ModelValidationIssue } from '../errors.js';
import type { ModelMutationOperation, ObservabilityConfig } from '../events.js';
import type { ModelAtlasSearchSpec, ModelGroupBySpec, ModelVectorSearchSpec } from '../search.js';
import
{
    AbstractConverterOptions,
    AbstractModelFromConverter,
    ComputedPropertyMethod,
    ComputedPropertiesParam,
    ExpandPaths,
    FirstParameter,
    PathValue,
    PublicMethodNames,
    SmartFilterMethod
}
    from './internal.js';

export type { OptimizerOptions } from '@webergency-utils/mongodb-query-optimizer';
export type
    {
    InMemoryExternalCacheStoreOptions,
    ModelCacheBatchGetEntry,
    ModelCacheBatchSetEntry,
    ModelCacheConfig,
    ModelCacheInstance,
    ModelCacheOptions,
    ModelCacheStats,
    ModelExternalCacheStore,
    RedisCacheStoreOptions,
    RedisLikeClient
}
    from '../cache.js';
export type
    {
    BlindIndexOptions,
    FieldCipherConfig,
    FieldCipherKeyInput,
    FieldEncryptionHooksConfig,
    FieldEncryptionSpec
}
    from '../encryption.js';
export type
    {
    ModelAtlasSearchSpec,
    ModelFacetSliceSpec,
    ModelGroupBySpec,
    ModelVectorSearchSpec
}
    from '../search.js';
export type
    {
    ModelQueryContext,
    ObservabilityConfig,
    ObservabilityContextResolver,
    ObservabilityLogger,
    ObservabilityOperationCategory,
    ObservabilityOperationFilter,
    ObservabilityOptions
}
    from '../events.js';
export type CacheOptions = ModelCacheConfig;
export type OptimizerConfig = boolean | OptimizerOptions;

export type ModelCollationConfig = CollationOptions | string | false;

export type ModelQueryExecutionOptions =
    {
        collation?      : ModelCollationConfig
        maxTimeMS?      : number
        hint?           : string | Document
        readPreference? : ReadPreferenceLike
    };

export type ModelQueryDefaultsConfig = ModelQueryExecutionOptions;

export type ModelRetryOptions =
    {
        maxAttempts? : number
        baseDelayMs? : number
        maxDelayMs?  : number
        jitter?      : boolean
        shouldRetry? : ( error: unknown, attempt: number ) => boolean | Promise<boolean>
        onRetry?     : ( error: unknown, attempt: number, delayMs: number ) => void | Promise<void>
    };

export type ModelRetryConfig = boolean | number | ModelRetryOptions;

export type ModelTransactionOptions = TransactionOptions &
{
    retry? : ModelRetryConfig
};

export type ModelsOptions = MongoClientOptions &
{
    optimizer?               : OptimizerConfig
    observability?           : ObservabilityConfig
    queryDefaults?           : ModelQueryDefaultsConfig
    collation?               : ModelCollationConfig
    maxTimeMS?               : number
    retry?                   : ModelRetryConfig
    audit?                   : ModelAuditConfig
    cursorSecret?            : string | Buffer
    inheritParentSoftDelete? : boolean
    inheritParentAccess?     : boolean
    cursorNullSafe?          : boolean
    migrations?              : ModelMigrationDefinition<any>[]
    migrationsCollection?    : string
    migrationsDatabase?      : string
};

export type ModelCreateOptions =
    {
        duplicateIgnore?  : boolean
        maxRetries?       : number
        verifyUniqueness? : boolean
        collation?        : ModelCollationConfig
        access?           : string | false
        context?          : Record<string, unknown>
        traceID?          : string
        session?          : ClientSession
    };

export type ModelUpdateOptions =
    {
        documentBefore?  : boolean
        documentAfter?   : boolean
        expectedVersion? : number
        collation?       : ModelCollationConfig
        access?          : string | false
        context?         : Record<string, unknown>
        traceID?         : string
        session?         : ClientSession
    };

export type PopulateItemSpec =
    | string
    | {
        path            : string
        as?             : string
        access?         : string | false
        includeDeleted? : boolean
        populate?       : PopulateSpec
    };

export type PopulateSpec = PopulateItemSpec | PopulateItemSpec[];

export type ModelFindOneAndUpdateOptions<K extends string | number | symbol = 'dto'> =
    {
        as?              : K
        returnDocument?  : 'before' | 'after'
        upsert?          : boolean
        id?              : any
        sort?            : FindOptions['sort']
        expectedVersion? : number
        collation?       : ModelCollationConfig
        populate?        : PopulateSpec
        includeDeleted?  : boolean
        access?          : string | false
        context?         : Record<string, unknown>
        traceID?         : string
        session?         : ClientSession
    };

export type ModelFindOneAndDeleteOptions<K extends string | number | symbol = 'dto'> =
    {
        as?             : K
        hard?           : boolean
        sort?           : FindOptions['sort']
        collation?      : ModelCollationConfig
        populate?       : PopulateSpec
        includeDeleted? : boolean
        access?         : string | false
        context?        : Record<string, unknown>
        traceID?        : string
        session?        : ClientSession
    };

export type ModelDeleteOptions =
    {
        hard?      : boolean
        collation? : ModelCollationConfig
        access?    : string | false
        context?   : Record<string, unknown>
        traceID?   : string
        session?   : ClientSession
    };

export type ModelExistsOptions = ModelQueryExecutionOptions &
{
    includeDeleted? : boolean
    access?         : string | false
    context?        : Record<string, unknown>
    traceID?        : string
    session?        : ClientSession
};

export type ModelDistinctOptions<DBE = Document, Filters = never> = ModelQueryExecutionOptions &
{
    filter?         : Filter<DBE>
    smartFilter?    : ModelSmartFilter<Filters>
    includeDeleted? : boolean
    access?         : string | false
    context?        : Record<string, unknown>
    traceID?        : string
    session?        : ClientSession
};

export type PropertyModelDistinctOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never
>
    = ModelQueryExecutionOptions &
{
    filter?         : PropertyModelFilter<RootDBE, DBE>
    smartFilter?    : ModelSmartFilter<SecondType<Filters>>
    includeDeleted? : boolean
    access?         : string | false
    context?        : Record<string, unknown>
    traceID?        : string
    session?        : ClientSession
};

export type ModelUpsertOptions<IdType = any> = ModelUpdateOptions &
{
    id? : IdType
};

export type ModelUpsertResponse<DBE extends Document, IdType = any> =
    {
        id?             : IdType
        upsertedId?     : IdType
        upserted        : boolean
        created         : boolean
        upsertedCount   : number
        matchedCount    : number
        modifiedCount   : number
        documentBefore? : DBE
        documentAfter?  : DBE
    };

export type PropertyModelUpsertResponse<DBE extends Document, IdType = any> =
    {
        id?               : IdType
        upsertedId?       : IdType
        upserted          : boolean
        created           : boolean
        upsertedCount     : number
        matchedRootCount  : number
        modifiedRootCount : number
        matchedCount      : number
        modifiedCount     : number
        documentBefore?   : DBE
        documentAfter?    : DBE
    };

export type ModelBulkWriteOptions =
    {
        ordered?         : boolean
        expectedVersion? : number
        collation?       : ModelCollationConfig
        access?          : string | false
        context?         : Record<string, unknown>
        traceID?         : string
        session?         : ClientSession
    };

export type ModelBulkWriteOperation<DBE extends Document, IdType = any, Filters = never> =
    | { create : Omit<DBE, '_id'> & { _id? : DBE['_id'] }, id? : IdType }
    | { create : { data : Omit<DBE, '_id'> & { _id? : DBE['_id'] }, id? : IdType } }
    | { insertOne : { document : Omit<DBE, '_id'> & { _id? : DBE['_id'] } } }
    | { update : { id : IdType, update : Partial<DBE> | UpdateFilter<DBE>, expectedVersion? : number } }
    | { updateOne : { filter : Filter<DBE> | ModelFindOptions<DBE, Filters>, update : Partial<DBE> | UpdateFilter<DBE>, upsert? : boolean, id? : IdType, expectedVersion? : number } }
    | { updateMany : { filter : IdType[] | Filter<DBE> | ModelFindOptions<DBE, Filters>, update : Partial<DBE> | UpdateFilter<DBE>, upsert? : boolean, expectedVersion? : number } }
    | { upsert : { filter : Filter<DBE> | ModelFindOptions<DBE, Filters>, update : Partial<DBE> | UpdateFilter<DBE>, expectedVersion? : number } }
    | { delete : { id : IdType, hard? : boolean } }
    | { deleteOne : { filter : Filter<DBE> | ModelFindOptions<DBE, Filters>, hard? : boolean } }
    | { deleteMany : { filter : IdType[] | Filter<DBE> | ModelFindOptions<DBE, Filters>, hard? : boolean } };

export type PropertyModelBulkWriteOperation
<
    RootDBE extends Document,
    DBE extends Document,
    IdType = any,
    Filters extends AbstractModelSmartFilters<any> = never
>
    =
    | { create : { parentID : any, data : Omit<DBE, 'id'> & { id? : DBE['id'] }, id? : IdType } }
    | { update : { id : IdType, update : Partial<DBE> | UpdateFilter<DBE>, expectedVersion? : number } }
    | { updateOne : { filter : PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, Filters>, update : Partial<DBE> | UpdateFilter<DBE>, expectedVersion? : number } }
    | { updateMany : { filter : IdType[] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, Filters>, update : Partial<DBE> | UpdateFilter<DBE>, expectedVersion? : number } }
    | { upsert : { parentID : any, filter : PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, Filters>, update : Partial<DBE> | UpdateFilter<DBE>, id? : IdType, ancestorIds? : any[], expectedVersion? : number } }
    | { delete : { id : IdType, hard? : boolean } }
    | { deleteOne : { filter : PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, Filters>, hard? : boolean } }
    | { deleteMany : { filter : IdType[] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, Filters>, hard? : boolean } };

export type ModelBulkWriteResult<IdType = any> =
    {
        insertedCount : number
        matchedCount  : number
        modifiedCount : number
        deletedCount  : number
        upsertedCount : number
        insertedIds   : IdType[]
        upsertedIds   : Record<number, IdType>
    };

export type ModelIndexSpecification<DBE extends Document = Document> = Record<Extract<keyof DBE, string> | ( string & {}), IndexDirection>;

export type ModelIndexOptions = Omit<IndexDescription, 'key'> & CreateIndexesOptions;

export type ModelIndexDefinition<DBE extends Document = Document> =
    | ModelIndexSpecification<DBE>
    | ( ModelIndexOptions & {
        key      : ModelIndexSpecification<DBE>
        options? : ModelIndexOptions
    })
    | ( ModelIndexOptions & {
        keys     : ModelIndexSpecification<DBE>
        options? : ModelIndexOptions
    });

export type NormalizedModelIndex =
    {
        key     : ModelIndexSpecification
        name    : string
        options : ModelIndexOptions & { name : string }
    };

export type ModelSyncIndexesOptions =
    {
        dryRun?               : boolean
        dropObsolete?         : boolean
        background?           : boolean
        includeSiblingModels? : boolean
        session?              : ClientSession
    };

export type ModelSyncIndexesResult =
    {
        collection : string
        created    : string[]
        existing   : string[]
        unchanged  : string[]
        dropped    : string[]
    };

export type ModelValidationLevel = 'off' | 'strict' | 'moderate';

export type ModelValidationAction = 'error' | 'warn';

export type ModelJsonSchemaOptions =
    {
        schema            : Document
        validationLevel?  : ModelValidationLevel
        validationAction? : ModelValidationAction
    };

export type ModelJsonSchemaConfig = Document | ModelJsonSchemaOptions;

export type ModelSyncValidatorOptions =
    {
        dryRun?               : boolean
        validationLevel?      : ModelValidationLevel
        validationAction?     : ModelValidationAction
        includeSiblingModels? : boolean
        session?              : ClientSession
    };

export type ModelSyncValidatorResult =
    {
        collection       : string
        applied          : boolean
        created          : boolean
        dryRun           : boolean
        jsonSchema?      : Document
        validationLevel  : ModelValidationLevel
        validationAction : ModelValidationAction
    };

export type ModelTimestampsOptions =
    {
        createdAt? : string | false
        updatedAt? : string | false
    };

export type ModelTimestampsConfig = boolean | ModelTimestampsOptions;

export type ModelSoftDeleteOptions =
    {
        field?          : string
        deletedAtField? : string | false
        inheritParent?  : boolean
    };

export type ModelSoftDeleteConfig = boolean | ModelSoftDeleteOptions;

export type ModelDiscriminatorOptions<DBE extends Document = Document> =
    {
        field? : Extract<keyof DBE, string> | ( string & {})
        value  : string | number | boolean
    };

export type ModelDiscriminatorConfig<DBE extends Document = Document> = string | ModelDiscriminatorOptions<DBE>;

export type ModelVersioningOptions =
    {
        field?          : string
        initialVersion? : number
    };

export type ModelVersioningConfig = boolean | string | ModelVersioningOptions;

export type ModelIdStrategy = 'objectId' | 'cryptoHex' | 'uuid' | 'ulid' | 'nanoid' | 'base62';

export type ModelIdCollisionRiskLevel = 'negligible' | 'low' | 'moderate' | 'high' | 'critical';

export type ModelIdGeneratorContext =
    {
        attempt : number
        model?  : unknown
    };

export type ModelIdGeneratorFn<IdType = string> = (
    context?: ModelIdGeneratorContext
) => IdType | Promise<IdType>;

export type ModelIdGeneratorOptions<IdType = string> =
    {
        strategy?         : ModelIdStrategy
        generator?        : ModelIdGeneratorFn<IdType>
        length?           : number
        alphabet?         : string
        prefix?           : string
        maxRetries?       : number
        verifyUniqueness? : boolean
        expectedCount?    : number
        maxCollisionRisk? : number
        minEntropyBits?   : number
    };

export type ModelIdConfig<IdType = any> =
    | ModelIdStrategy
    | ModelIdGeneratorFn<IdType>
    | ModelIdGeneratorOptions<IdType>;

export type ModelIdCollisionRiskOptions =
    {
        strategy?      : ModelIdStrategy
        length?        : number
        alphabet?      : string
        alphabetSize?  : number
        entropyBits?   : number
        expectedCount? : number
    };

export type ModelIdCollisionRiskResult =
    {
        strategy?                : ModelIdStrategy
        alphabetSize             : number
        length                   : number
        entropyBits              : number
        expectedCount            : number
        collisionProbability     : number
        maxCountForOneInBillion  : number
        maxCountForOneInMillion  : number
        maxCountForOneInThousand : number
        riskLevel                : ModelIdCollisionRiskLevel
    };

export type ModelRelationTarget =
    | string
    | { getMany : ( ...args: any[]) => Promise<any[]>, list : ( ...args: any[]) => Promise<any[]>, dtoID? : ( id: any ) => any }
    | (() => string | { getMany : ( ...args: any[]) => Promise<any[]>, list : ( ...args: any[]) => Promise<any[]>, dtoID? : ( id: any ) => any } | undefined );

export type ModelRelationDefinition<DBE extends Document = Document> =
    {
        model           : ModelRelationTarget
        localField?     : ( keyof DBE & string ) | ( string & {})
        foreignField?   : string
        type?           : 'one' | 'many'
        as?             : string
        justOne?        : boolean
        access?         : string | false
        includeDeleted? : boolean
    };

export type ModelRelationsConfig<DBE extends Document = Document> = Record<string, ModelRelationDefinition<DBE>>;

export type ModelExplainVerbosity = 'queryPlanner' | 'executionStats' | 'allPlansExecution';

export type ModelExplainResult =
    {
        collection           : string
        pipeline             : Document[]
        winningPlan?         : Document
        indexUsed?           : string | string[]
        isCollectionScan     : boolean
        totalDocsExamined?   : number
        totalKeysExamined?   : number
        executionTimeMillis? : number
        nReturned?           : number
        raw                  : Document
    };

export type ModelsHealthCheckResult =
    {
        ok               : boolean
        latencyMs        : number
        modelsCount      : number
        collectionsCount : number
        inflightCount    : number
        closed           : boolean
        error?           : string
    };

export type ModelChangeOperationType = 'insert' | 'update' | 'replace' | 'delete' | 'invalidate' | 'drop';

export type ModelChangeEvent<DBE extends Document = Document, DTO = Document, IdType = any> =
    {
        operationType      : ModelChangeOperationType
        collection         : string
        model?             : string
        id?                : IdType
        documentKey?       : Document
        fullDocument?      : DBE
        dto?               : DTO | null
        updateDescription?  :
        {
            updatedFields?   : Record<string, any>
            removedFields?   : string[]
            truncatedArrays? : Array<{ field : string, newSize : number }>
        }
        resumeToken? : unknown
        raw          : Document
    };

export type ModelWatchOptions<K extends string | number | symbol = 'dto'> =
    {
        operations?      : ModelChangeOperationType[]
        filter?          : Document
        pipeline?        : Document[]
        fullDocument?    : 'default' | 'updateLookup' | 'whenAvailable' | 'required'
        resumeAfter?     : unknown
        startAfter?      : unknown
        batchSize?       : number
        maxAwaitTimeMS?  : number
        invalidateCache? : boolean
        as?              : K
        convert?         : boolean
        onChange?        : ( event: ModelChangeEvent<any, any, any> ) => void | Promise<void>
        onError?         : ( error: Error ) => void
    };

export interface ModelChangeStream<DBE extends Document = Document, DTO = Document, IdType = any> extends AsyncIterable<ModelChangeEvent<DBE, DTO, IdType>>
{
    on( event: 'change', listener: ( change: ModelChangeEvent<DBE, DTO, IdType> ) => void ): this
    on( event: 'error', listener: ( error: Error ) => void ): this
    close(): Promise<void>
    readonly closed : boolean
}

export type ModelHookContext<DBE extends Document = Document> =
    {
        model?          : unknown
        collection?     : string
        operation       : 'create' | 'update' | 'delete'
        method          : ModelMutationOperation
        id?             : unknown
        ids?            : unknown[]
        parentID?       : unknown
        filter?         : Document
        smartFilter?    : Record<string, unknown>
        data?           : Partial<DBE> | UpdateFilter<DBE>
        update?         : Partial<DBE> | UpdateFilter<DBE> | Document
        items?          : Array<Partial<DBE>>
        result?         : unknown
        insertedCount?  : number
        matchedCount?   : number
        modifiedCount?  : number
        deletedCount?   : number
        upsertedCount?  : number
        documentBefore? : DBE
        documentAfter?  : DBE
        context?        : Record<string, unknown>
        traceID?        : string
        session?        : ClientSession
        afterCommit     : ( callback: () => void | Promise<void> ) => void
    };

export type ModelBeforeHookFn<DBE extends Document = Document> = (
    ctx: ModelHookContext<DBE>
) => void | Partial<DBE> | UpdateFilter<DBE> | Document | Promise<void | Partial<DBE> | UpdateFilter<DBE> | Document>;

export type ModelAfterHookFn<DBE extends Document = Document> = (
    ctx: ModelHookContext<DBE>
) => void | Promise<void>;

export type ModelHooksConfig<DBE extends Document = Document> =
    {
        beforeCreate? : OneOrMore<ModelBeforeHookFn<DBE>>
        afterCreate?  : OneOrMore<ModelAfterHookFn<DBE>>
        beforeUpdate? : OneOrMore<ModelBeforeHookFn<DBE>>
        afterUpdate?  : OneOrMore<ModelAfterHookFn<DBE>>
        beforeDelete? : OneOrMore<ModelAfterHookFn<DBE>>
        afterDelete?  : OneOrMore<ModelAfterHookFn<DBE>>
    };

export type ModelAuditAction = 'create' | 'update' | 'delete';

export type ModelAuditDiffChange =
    {
        before : unknown
        after  : unknown
    };

export type ModelAuditEntry<DBE extends Document = Document> =
    {
        collection   : string
        model?       : string
        action       : ModelAuditAction
        method       : ModelMutationOperation
        documentId?  : unknown
        documentIds? : unknown[]
        parentId?    : unknown
        timestamp    : Date
        context?     : Record<string, unknown>
        traceID?     : string
        before?      : Partial<DBE> | Document
        after?       : Partial<DBE> | Document
        changes?     : Record<string, ModelAuditDiffChange>
        data?        : Document
    };

export type ModelAuditCallback<DBE extends Document = Document> = (
    entry: ModelAuditEntry<DBE>
) => void | Promise<void>;

export type ModelAuditOptions<DBE extends Document = Document> =
    {
        enabled?           : boolean
        collection?        : string | Collection<Document>
        onAudit?           : ModelAuditCallback<DBE>
        actions?           : ModelAuditAction[]
        captureBefore?     : boolean
        captureAfter?      : boolean
        computeDiff?       : boolean
        redactFields?      : string[] | boolean
        redactReplacement? : string
    };

export type ModelAuditConfig<DBE extends Document = Document> =
    | boolean
    | string
    | ModelAuditCallback<DBE>
    | ModelAuditOptions<DBE>;

export type ModelBatchCallbackMeta =
    {
        batchIndex : number
        cursor?    : string
        processed  : number
    };

export type ModelBackfillTransformResult<DBE extends Document> =
    | Partial<DBE>
    | UpdateFilter<DBE>
    | null
    | undefined
    | false
    | void;

export type ModelBackfillTransformFn<DBE extends Document, Item = DBE> = (
    doc: Item,
    meta: ModelBatchCallbackMeta & { indexInBatch : number }
) => ModelBackfillTransformResult<DBE> | Promise<ModelBackfillTransformResult<DBE>>;

export type ModelBackfillResult =
    {
        batches  : number
        scanned  : number
        matched  : number
        modified : number
        skipped  : number
        dryRun   : boolean
    };

export type MongoRootDocument = Document & { _id : any };
export type MongoPropertyDocument = Document & { id : any };

export type ListResult<T> =
    {
        items       : T[]
        total?      : number
        cursors     : { next? : string, prev? : string }
        nextCursor? : string
        prevCursor? : string
    };

export type WithTotal<T> = T extends Array<infer U>
    ? Array<U> & ListResult<U>
    : T & { total? : number, cursors? : { next? : string, prev? : string }, nextCursor? : string, prevCursor? : string };

export type GetOptions<K extends string | number | symbol = 'dto'> = ModelQueryExecutionOptions &
{
    as?             : K
    populate?       : PopulateSpec
    includeDeleted? : boolean
    access?         : string | false
    context?        : Record<string, unknown>
    traceID?        : string
    session?        : ClientSession
};

export type GetManyOptions<K extends string | number | symbol = 'dto'> = ModelQueryExecutionOptions &
{
    as?             : K
    filter?         : boolean
    populate?       : PopulateSpec
    includeDeleted? : boolean
    access?         : string | false
    context?        : Record<string, unknown>
    traceID?        : string
    session?        : ClientSession
};

export type ModelSmartFilter<T> = { [K in PublicMethodNames<T>]?: FirstParameter<T[K]> };

export type PropertyModelFilter<RootDBE extends Document, DBE extends Document> = Filter<DBE> & { _root? : Filter<RootDBE> };

export type ModelListOptions<DBE extends Document, Filters = never, Properties = never> =
    Omit<FindOptions, 'collation' | 'hint' | 'maxTimeMS' | 'readPreference'> &
    ModelQueryExecutionOptions &
{
    filter?             : Filter<DBE>
    smartFilter?        : ModelSmartFilter<Filters>
    computedProperties? : ComputedPropertiesParam<Properties extends AbstractModelProperties<any> ? Properties : any>
    populate?           : PopulateSpec
    search?             : ModelAtlasSearchSpec
    vectorSearch?       : ModelVectorSearchSpec<DBE>
    cursor?             : string
    after?              : string
    before?             : string
    cursorNullSafe?     : boolean
    pipeline?           : Document[]
    count?              : boolean
    sample?             : number
    countLimit?         : number
    includeDeleted?     : boolean
    access?             : string | false
    context?            : Record<string, unknown>
    traceID?            : string
    session?            : ClientSession
};

export type ModelStreamOptions<DBE extends Document, Filters = never, Properties = never> =
    Omit<ModelListOptions<DBE, Filters, Properties>, 'count' | 'countLimit'>;

export type ModelForEachBatchOptions<DBE extends Document, Filters = never, Properties = never, K extends string | number | symbol = 'dto'> =
    Omit<ModelListOptions<DBE, Filters, Properties>, 'limit' | 'skip' | 'count' | 'countLimit'> &
    {
        as?         : K
        batchSize?  : number
        maxBatches? : number
        maxItems?   : number
    };

export type ModelBackfillOptions<DBE extends Document, Filters = never, Properties = never> =
    Omit<ModelListOptions<DBE, Filters, Properties>, 'limit' | 'skip' | 'count' | 'countLimit'> &
    {
        batchSize?  : number
        maxBatches? : number
        maxItems?   : number
        dryRun?     : boolean
        ordered?    : boolean
        onProgress? : ( stats: ModelBackfillResult ) => void | Promise<void>
    };

export type PropertyModelListOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never,
    Properties = never
>
    = Omit<FindOptions, 'projection' | 'collation' | 'hint' | 'maxTimeMS' | 'readPreference'> &
    ModelQueryExecutionOptions &
{
    filter?             : PropertyModelFilter<RootDBE, DBE>
    smartFilter?        : ModelSmartFilter<SecondType<Filters>>
    computedProperties? : ComputedPropertiesParam<SecondType<Properties> extends AbstractModelProperties<any> ? SecondType<Properties> : any>
    populate?           : PopulateSpec
    search?             : ModelAtlasSearchSpec
    vectorSearch?       : ModelVectorSearchSpec<RootDBE>
    cursor?             : string
    after?              : string
    before?             : string
    cursorNullSafe?     : boolean
    projection?         : FindOptions['projection'] & { _root? : FindOptions['projection'] }
    pipeline?           : Document[]
    count?              : boolean
    sample?             : number
    countLimit?         : number
    includeDeleted?     : boolean
    access?             : string | false
    context?            : Record<string, unknown>
    traceID?            : string
    session?            : ClientSession
};

export type PropertyModelStreamOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never,
    Properties = never
>
    = Omit<PropertyModelListOptions<RootDBE, DBE, Filters, Properties>, 'count' | 'countLimit'>;

export type PropertyModelForEachBatchOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never,
    Properties = never,
    K extends string | number | symbol = 'dto'
>
    = Omit<PropertyModelListOptions<RootDBE, DBE, Filters, Properties>, 'limit' | 'skip' | 'count' | 'countLimit'> &
{
    as?         : K
    batchSize?  : number
    maxBatches? : number
    maxItems?   : number
};

export type PropertyModelBackfillOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never,
    Properties = never
>
    = Omit<PropertyModelListOptions<RootDBE, DBE, Filters, Properties>, 'limit' | 'skip' | 'count' | 'countLimit'> &
{
    batchSize?  : number
    maxBatches? : number
    maxItems?   : number
    dryRun?     : boolean
    ordered?    : boolean
    onProgress? : ( stats: ModelBackfillResult ) => void | Promise<void>
};

export type ModelFindOptions<DBE extends Document, Filters = never> = ModelQueryExecutionOptions &
{
    filter?         : Filter<DBE>
    smartFilter?    : ModelSmartFilter<Filters>
    populate?       : PopulateSpec
    cursor?         : string
    after?          : string
    before?         : string
    cursorNullSafe? : boolean
    includeDeleted? : boolean
    access?         : string | false
    context?        : Record<string, unknown>
    traceID?        : string
    session?        : ClientSession
};

export type PropertyModelFindOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never
>
    = ModelQueryExecutionOptions &
{
    filter?         : PropertyModelFilter<RootDBE, DBE>
    smartFilter?    : ModelSmartFilter<SecondType<Filters>>
    populate?       : PopulateSpec
    cursor?         : string
    after?          : string
    before?         : string
    cursorNullSafe? : boolean
    includeDeleted? : boolean
    access?         : string | false
    context?        : Record<string, unknown>
    traceID?        : string
    session?        : ClientSession
};

export type ModelAggregateOptions
<
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never,
    Properties extends AbstractModelProperties<any> = never
>
    = ModelQueryExecutionOptions &
{
    filter?             : Filter<DBE>
    smartFilter?        : ModelSmartFilter<Filters>
    computedProperties? : ComputedPropertiesParam<Properties>
    search?             : ModelAtlasSearchSpec
    vectorSearch?       : ModelVectorSearchSpec<DBE>
    projection?         : FindOptions['projection']
    sort?               : FindOptions['sort']
    limit?              : number
    skip?               : number
    cursor?             : string
    after?              : string
    before?             : string
    cursorNullSafe?     : boolean
    sample?             : number
    pipeline?           : Document[]
    includeDeleted?     : boolean
    access?             : string | false
    context?            : Record<string, unknown>
    traceID?            : string
    session?            : ClientSession
};

export type PropertyModelAggregateOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractPropertyModelSmartFilters<any, any> = never,
    Properties extends AbstractPropertyModelComputedProperties<any, any> = never
>
    = ModelQueryExecutionOptions &
{
    filter?             : PropertyModelFilter<RootDBE, DBE>
    smartFilter?        : ModelSmartFilter<SecondType<Filters>>
    computedProperties? : ComputedPropertiesParam<SecondType<Properties>>
    projection?         : FindOptions['projection']
    sort?               : FindOptions['sort']
    limit?              : number
    skip?               : number
    cursor?             : string
    after?              : string
    before?             : string
    cursorNullSafe?     : boolean
    sample?             : number
    pipeline?           : Document[]
    includeDeleted?     : boolean
    access?             : string | false
    context?            : Record<string, unknown>
    traceID?            : string
    session?            : ClientSession
};

export type ModelFacetOptions
<
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never,
    Properties extends AbstractModelProperties<any> = never
>
    = ModelQueryExecutionOptions &
{
    filter?             : Filter<DBE>
    smartFilter?        : ModelSmartFilter<Filters>
    computedProperties? : ComputedPropertiesParam<Properties>
    search?             : ModelAtlasSearchSpec
    vectorSearch?       : ModelVectorSearchSpec<DBE>
    includeDeleted?     : boolean
    access?             : string | false
    context?            : Record<string, unknown>
    traceID?            : string
    session?            : ClientSession
};

export type PropertyModelFacetOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractPropertyModelSmartFilters<any, any> = never,
    Properties extends AbstractPropertyModelComputedProperties<any, any> = never
>
    = ModelQueryExecutionOptions &
{
    filter?             : PropertyModelFilter<RootDBE, DBE>
    smartFilter?        : ModelSmartFilter<SecondType<Filters>>
    computedProperties? : ComputedPropertiesParam<SecondType<Properties>>
    includeDeleted?     : boolean
    access?             : string | false
    context?            : Record<string, unknown>
    traceID?            : string
    session?            : ClientSession
};

export type ModelGroupByOptions
<
    DBE extends Document,
    Filters extends AbstractModelSmartFilters<any> = never,
    Properties extends AbstractModelProperties<any> = never
>
    = ModelFacetOptions<DBE, Filters, Properties> & ModelGroupBySpec;

export type PropertyModelGroupByOptions
<
    RootDBE extends Document,
    DBE extends Document,
    Filters extends AbstractPropertyModelSmartFilters<any, any> = never,
    Properties extends AbstractPropertyModelComputedProperties<any, any> = never
>
    = PropertyModelFacetOptions<RootDBE, DBE, Filters, Properties> & ModelGroupBySpec;

export type FirstType<T> = T extends [ infer U, ...unknown[] ] ? U : undefined;
export type SecondType<T> = T extends [ unknown, infer V, ...unknown[] ] ? V : undefined;
export type ExtractSmartFilters<T extends PropertyModelExtensions<any, any, any> | ModelExtensions<any, any, any>> = T['smartFilters'];
export type ExtractComputedProperties<T extends PropertyModelExtensions<any, any, any> | ModelExtensions<any, any, any>> = T['computedProperties'];

export type AbstractModelConverter<DBE extends Document> = ( dbe: DBE ) => unknown | Promise<unknown>;

export type AbstractModelConverters<DBE extends Document> =
{
    from? : { [key: string] : AbstractModelFromConverter<DBE, any> }
    dto   : AbstractConverterOptions<DBE>
}
&
{
    [key: string] : AbstractConverterOptions<DBE>
};

export type AbstractModelSmartFilters<T> = T extends never ? undefined : { [K in keyof T]: T[K] extends Function ? SmartFilterMethod : T[K] };
export type AbstractPropertyModelSmartFilters
<
    T extends AbstractModelSmartFilters<any>,
    P extends AbstractModelSmartFilters<any>
>
    = T extends never ? undefined : [ T, P ];

export type AbstractModelProperties<T> = T extends never ? undefined : { [K in keyof T]: T[K] extends Function ? ComputedPropertyMethod : T[K] };
export type AbstractPropertyModelComputedProperties
<
    T extends AbstractModelProperties<any>,
    P extends AbstractModelProperties<any>
>
    = T extends never ? undefined : [ T, P ];

export type ModelUpdateResponse<DBE extends Document> =
    {
        matchedCount    : number
        modifiedCount   : number
        documentBefore? : DBE
        documentAfter?  : DBE
    };

export type PropertyModelUpdateResponse<DBE extends Document> =
    {
        matchedRootCount  : number
        modifiedRootCount : number
        documentBefore?   : DBE
        documentAfter?    : DBE
    };

export type ConstructorExtensions<E extends PropertyModelExtensions<any, any, any>> =
    Omit<E, 'smartFilters' | 'computedProperties'>
    &
    {
        name?                    : string
        discriminator?           : ModelDiscriminatorConfig
        cache?                   : ModelCacheConfig
        smartFilters?            : FirstType<ExtractSmartFilters<E>>
        computedProperties?      : FirstType<ExtractComputedProperties<E>>
        optimizer?               : OptimizerConfig
        observability?           : ObservabilityConfig
        schema?                  : ModelSchemaInput<any>
        jsonSchema?              : ModelJsonSchemaConfig
        validate?                : E['validate']
        indexes?                 : ModelIndexDefinition[]
        timestamps?              : ModelTimestampsConfig
        softDelete?              : ModelSoftDeleteConfig
        inheritParentSoftDelete? : boolean
        inheritParentAccess?     : boolean
        versioning?              : ModelVersioningConfig
        relations?               : E['relations']
        hooks?                   : E['hooks']
        id?                      : ModelIdConfig
        queryDefaults?           : ModelQueryDefaultsConfig
        collation?               : ModelCollationConfig
        maxTimeMS?               : number
        retry?                   : ModelRetryConfig
        audit?                   : E['audit']
        cursorSecret?            : string | Buffer
        cursorNullSafe?          : boolean
    };

export type ModelExtensions
<
    DBE extends MongoRootDocument | MongoPropertyDocument,
    SmartFilters extends AbstractModelSmartFilters<any> = never,
    ComputedProperties extends AbstractModelProperties<any> = never
>
    =
        {
            name?                    : string
            discriminator?           : ModelDiscriminatorConfig
            cache?                   : ModelCacheConfig
            converters               : AbstractModelConverters<DBE>
            smartFilters?            : SmartFilters
            computedProperties?      : ComputedProperties
            access?                  : ModelAccessConfig<DBE>
            optimizer?               : OptimizerConfig
            observability?           : ObservabilityConfig
            schema?                  : ModelSchemaInput<Partial<DBE> | any>
            jsonSchema?              : ModelJsonSchemaConfig
            validate?                : ModelValidatorConfig<DBE>
            indexes?                 : ModelIndexDefinition[]
            timestamps?              : ModelTimestampsConfig
            softDelete?              : ModelSoftDeleteConfig
            inheritParentSoftDelete? : boolean
            inheritParentAccess?     : boolean
            versioning?              : ModelVersioningConfig
            relations?               : ModelRelationsConfig<DBE>
            hooks?                   : ModelHooksConfig<DBE>
            id?                      : ModelIdConfig
            queryDefaults?           : ModelQueryDefaultsConfig
            collation?               : ModelCollationConfig
            maxTimeMS?               : number
            retry?                   : ModelRetryConfig
            audit?                   : ModelAuditConfig<DBE>
            cursorSecret?            : string | Buffer
            cursorNullSafe?          : boolean
        };

export type PropertyModelExtensions
<
    DBE extends MongoRootDocument | MongoPropertyDocument,
    SmartFilters extends AbstractPropertyModelSmartFilters<any, any> = never,
    ComputedProperties extends AbstractPropertyModelComputedProperties<any, any> = never
>
    = Omit<ModelExtensions<DBE, never, never>, 'smartFilters' | 'computedProperties'> &
{
    smartFilters?       : SmartFilters
    computedProperties? : ComputedProperties
};

export type MongoBSONTypes<T> = T extends ObjectId
    ? ObjectId | { $oid : string }
    : T extends ( infer U )[]
        ? MongoBSONTypes<U>[]
        :
        {
            [K in keyof T]: T[K] extends ObjectId
                ? ObjectId | { $oid : string }
                : T[K] extends ( infer U )[]
                    ? MongoBSONTypes<U>[]
                    : T[K] extends object
                        ? MongoBSONTypes<T[K]>
                        : T[K]
        };

export type ModelUpdateDocument<T> =
    {
        [P in ExpandPaths<T>]?: MongoBSONTypes<PathValue<T, P>>
    };

export type AccessFilterResult<T> = Filter<T> | false | void;

export type AccessOperation = 'create' | 'read' | 'update' | 'delete';

export type AccessResolveContext =
    {
        operation : AccessOperation
        method    : string
        access?   : string | false
    };

export type AccessFilterFn<T> = ( name: string ) => Promise<AccessFilterResult<T>> | AccessFilterResult<T>;

export type AccessDefaultsMap = Partial<Record<AccessOperation, string>>;

export type AccessDefaultsFn = (
    ctx: Pick<AccessResolveContext, 'operation' | 'method'>
) => string | undefined | Promise<string | undefined>;

export type ModelAccessConfig<T = Document> =
    {
        filters?  : Record<string, AccessFilterFn<T>>
        defaults? : AccessDefaultsMap | AccessDefaultsFn
    };

export type ModelValidationOperation = 'create' | 'createMany' | 'update' | 'updateOne' | 'updateMany' | 'upsert' | 'findOneAndUpdate' | 'bulkWrite';

export type ModelValidationContext =
    {
        operation        : ModelValidationOperation
        isUpdateOperator : boolean
    };

export type ModelStandardSchemaV1<T = unknown, Input = unknown> =
    {
        '~standard' :
        {
            types? :
            {
                input  : Input
                output : T
            }
            jsonSchema? :
            {
                input?  : ( options?: Record<string, unknown> ) => Document
                output? : ( options?: Record<string, unknown> ) => Document
            }
            validate : ( value: unknown ) =>
            | { value : T, issues? : undefined }
            | { issues : ReadonlyArray<ModelValidationIssue> }
            | Promise<{ value : T, issues? : undefined } | { issues : ReadonlyArray<ModelValidationIssue> }>
        }
    };

export type ModelParseSchema<T = unknown> =
    | {
        safeParse       : ( value: unknown ) => { success : boolean, data? : T, error? : { message? : string, issues? : ReadonlyArray<ModelValidationIssue> } }
        safeParseAsync? : ( value: unknown ) => Promise<{ success : boolean, data? : T, error? : { message? : string, issues? : ReadonlyArray<ModelValidationIssue> } }>
        toJSONSchema?   : ( options?: Record<string, unknown> ) => Document
    }
    | {
        parse         : ( value: unknown ) => T | Promise<T>
        toJSONSchema? : ( options?: Record<string, unknown> ) => Document
    };

export type ModelSchemaInput<T = any> =
    | ModelStandardSchemaV1<T, any>
    | ModelParseSchema<T>;

export type InferSchemaOutput<S> =
    S extends { '~standard' : { types : { output : infer O } } }
        ? O
        : S extends ModelStandardSchemaV1<infer V, any>
            ? V
            : S extends { parse : ( value: any ) => infer P }
                ? Awaited<P>
                : S extends { safeParse : ( value: any ) => infer R }
                    ? ( Extract<R, { success : true }> extends { data : infer D }
                        ? Exclude<D, undefined>
                        : ( R extends { data? : infer D2 } ? Exclude<D2, undefined> : never ))
                    : never;

export type ModelValidatorFn<T = any> = (
    data: T,
    context: ModelValidationContext
) => void | boolean | T | Promise<void | boolean | T>;

export type ModelValidatorInput<T = any> =
    | ModelValidatorFn<T>
    | ModelStandardSchemaV1<T, any>
    | ModelParseSchema<T>;

export type ModelValidatorConfig<DBE extends Document = Document> =
    | ModelValidatorInput<Partial<DBE> | any>
    | {
        create? : ModelValidatorInput<Partial<DBE> | any>
        update? : ModelValidatorInput<Partial<DBE> | any>
    };

export type ModelMigrationContext<M = any> =
    {
        models   : M
        db       : Db
        client   : MongoClient
        session? : ClientSession
        dryRun   : boolean
    };

export type ModelMigrationDefinition<M = any> =
    {
        id             : string
        description?   : string
        transactional? : boolean
        up             : ( ctx: ModelMigrationContext<M> ) => void | Promise<void>
        down?          : ( ctx: ModelMigrationContext<M> ) => void | Promise<void>
    };

export type ModelMigrationRecord =
    {
        _id          : string
        description? : string
        appliedAt    : Date
        durationMs   : number
    };

export type ModelAppliedMigration =
    {
        id           : string
        description? : string
        appliedAt    : Date
        durationMs   : number
    };

export type ModelMigrateOptions =
    {
        database?      : string
        collection?    : string
        to?            : string
        steps?         : number
        dryRun?        : boolean
        transactional? : boolean
        lockTTL?       : number
        owner?         : string
    };

export type ModelMigrateResult =
    {
        applied    : ModelAppliedMigration[]
        pending    : string[]
        skipped    : string[]
        dryRun     : boolean
        durationMs : number
    };

export type ModelRollbackMigrationOptions =
    {
        database?      : string
        collection?    : string
        to?            : string
        steps?         : number
        dryRun?        : boolean
        transactional? : boolean
        lockTTL?       : number
        owner?         : string
    };

export type ModelRollbackMigrationResult =
    {
        rolledBack : string[]
        remaining  : string[]
        dryRun     : boolean
        durationMs : number
    };

export type ModelMigrationStatusResult =
    {
        applied        : ModelMigrationRecord[]
        pending        : string[]
        unknownApplied : string[]
    };
