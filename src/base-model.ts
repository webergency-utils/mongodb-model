import
{
    ClientSession,
    CollationOptions,
    Collection,
    Document,
    Filter,
    FindOptions,
    ObjectId
}
    from 'mongodb';
import Aggregator from '@webergency-utils/aggregator';
import { optimizePipeline } from '@webergency-utils/mongodb-query-optimizer';
import { AccessControl } from './access-control.js';
import { ModelCache, ModelCacheBatchGetEntry, ModelCacheBatchSetEntry, ModelCacheConfig, ModelCacheStats, buildCacheKey } from './cache.js';
import { ConverterManager } from './converters.js';
import { ModelAccessDeniedError, ModelConverterError, ModelCursorError, ModelError, ModelIdCollisionError } from './errors.js';
import
{
    ModelCacheEvent,
    ModelErrorEvent,
    ModelEventEmitter,
    ModelEventHandler,
    ModelEventName,
    ModelMutationEvent,
    ModelMutationOperation,
    ModelQueryContext,
    ModelQueryEvent,
    ModelQueryOperation,
    ObservabilityConfig,
    ObservabilityOptions,
    dispatchObservabilityEvent,
    isOperationObserved,
    isSlowQueryObserved,
    redactSensitiveData,
    resolveObservabilityContext,
    resolveObservabilityOptions
}
    from './events.js';
import { flowGet, getActiveSession, registerTransactionPostCommit } from './flow.js';
import { Benchmark } from './helpers/benchmark.js';
import
{
    Arr,
    DUMP,
    LOG_FILE,
    getCursor,
    isForeignObjectIdLike,
    isLibraryObjectId,
    isSet,
    map,
    objectHash,
    resolveBSONObject
}
    from './helpers/index.js';
import { AbstractModels } from './models.js';
import
{
    ResolvedAuditConfig,
    ResolvedDiscriminatorConfig,
    ResolvedIdConfig,
    ResolvedModelJsonSchema,
    ResolvedRetryConfig,
    ResolvedSoftDeleteConfig,
    ResolvedTimestampsConfig,
    ResolvedVersioningConfig,
    applyCreateSoftDelete,
    applyCreateTimestamps,
    applyCreateVersioning,
    applyUpdateTimestamps,
    applyUpdateVersioning,
    attachCursorToItem,
    attachListMetadata,
    buildSoftDeleteFilter,
    combineMongoFilters,
    computeAuditDiff,
    convertDocuments,
    createChangeStreamController,
    createSchemaValidatorConfig,
    estimateIdCollisionRisk,
    executeModelValidator,
    executeWithTransientRetry,
    extractExplainSummary,
    mergeSortIntoInclusionProjection,
    normalizeCursorOption,
    normalizeExistsOptions,
    normalizeFindMatch,
    normalizeGetManyOptions,
    normalizeGetOptions,
    normalizeModelIndexes,
    normalizePopulateSpecs,
    resolveAuditConfig,
    resolveCollationOption,
    resolveDiscriminatorConfig,
    resolveIdConfig,
    resolveModelJsonSchema,
    resolveRetryConfig,
    resolveSoftDeleteConfig,
    resolveTimestampsConfig,
    resolveVersioningConfig
}
    from './operations.js';
import { PipelineBuilder } from './pipeline-builder.js';
import { ComputedPropertyResolver, SmartFilterResolver, SmartFilterResolverOptions, ComputedPropertyResolverOptions } from './resolvers.js';
import
{
    ModelAtlasSearchSpec,
    ModelFacetSliceSpec,
    ModelVectorSearchSpec,
    buildFacetStage,
    buildGroupByStages
}
    from './search.js';
import
{
    CLEAR_LOCAL_CACHE,
    GET_CURSOR_SECRET,
    GET_DISCRIMINATOR,
    GET_MANAGED_INDEXES,
    GET_OBSERVABILITY_OPTIONS,
    GET_OPTIMIZER_OPTIONS,
    GET_PARENT,
    HAS_OBSERVABILITY_LISTENERS,
    INCLUDE_DELETED,
    INVALIDATE_COLLECTION_CACHE,
    REGISTER_MODEL,
    RESOLVED_ACCESS,
    RESOLVED_SESSION
}
    from './symbols.js';
import
{
    AbstractModelConverters,
    AccessFilterResult,
    GetManyOptions,
    GetOptions,
    ModelAccessConfig,
    ModelAuditConfig,
    ModelAuditEntry,
    ModelBatchCallbackMeta,
    ModelChangeEvent,
    ModelChangeOperationType,
    ModelChangeStream,
    ModelCollationConfig,
    ModelDiscriminatorConfig,
    ModelDistinctOptions,
    ModelExistsOptions,
    ModelExplainResult,
    ModelExplainVerbosity,
    ModelFacetOptions,
    ModelGroupByOptions,
    ModelHookContext,
    ModelHooksConfig,
    ModelIdCollisionRiskOptions,
    ModelIdCollisionRiskResult,
    ModelIdConfig,
    ModelIdGeneratorContext,
    ModelIndexDefinition,
    ModelJsonSchemaConfig,
    ModelQueryDefaultsConfig,
    ModelQueryExecutionOptions,
    ModelRelationsConfig,
    ModelRetryConfig,
    ModelSchemaInput,
    ModelSoftDeleteConfig,
    ModelSyncIndexesOptions,
    ModelSyncIndexesResult,
    ModelSyncValidatorOptions,
    ModelSyncValidatorResult,
    ModelTimestampsConfig,
    ModelUpdateOptions,
    ModelValidationContext,
    ModelValidationOperation,
    ModelValidatorConfig,
    ModelVersioningConfig,
    ModelWatchOptions,
    MongoRootDocument,
    NormalizedModelIndex,
    OptimizerConfig,
    OptimizerOptions,
    PopulateSpec,
    WithTotal
}
    from './types/external.js';
import { ComputedPropertiesParam } from './types/internal.js';

type ObservabilityBatchEntry =
    {
        ids       : Set<string>
        operation : 'get' | 'getMany'
        access?   : string | false
        context?  : Record<string, unknown>
        traceID?  : string
    };

export type BaseModelParams<DBE extends Document> =
    {
        name?                    : string
        discriminator?           : ModelDiscriminatorConfig<DBE>
        cache?                   : ModelCacheConfig
        converters?              : AbstractModelConverters<DBE>
        smartFilters?            : any
        computedProperties?      : any
        access?                  : ModelAccessConfig<DBE>
        optimizer?               : OptimizerConfig
        observability?           : ObservabilityConfig
        schema?                  : ModelSchemaInput<any>
        jsonSchema?              : ModelJsonSchemaConfig
        validate?                : ModelValidatorConfig<DBE>
        indexes?                 : ModelIndexDefinition[]
        timestamps?              : ModelTimestampsConfig
        softDelete?              : ModelSoftDeleteConfig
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
        idField                  : '_id' | 'id'
        prefix?                  : string
        smartFilterOptions?      : SmartFilterResolverOptions
        computedPropertyOptions? : ComputedPropertyResolverOptions
    };

/**
 * Shared abstract base class for root-level (`AbstractModel`) and subdocument (`AbstractPropertyModel`) models.
 */
export abstract class AbstractBaseModel
<
    DBE extends Document,
    DTO extends Document,
    Extensions extends { converters : AbstractModelConverters<DBE>, smartFilters? : any, computedProperties? : any },
    CollectionDoc extends MongoRootDocument = DBE & MongoRootDocument,
    AccessFilterDoc = DBE,
    IdType = any,
    FindOpts = any,
    AggregateOpts = any,
    ExistsInput = any,
    ResolvedComputedProps = any,
    ListOpts = any,
    StreamOpts = any,
    FacetOpts = ModelFacetOptions<DBE, any, any>,
    GroupByOpts = ModelGroupByOptions<DBE, any, any>
>
{
    static #sessionIds = new WeakMap<ClientSession, number>();
    static #nextSessionId = 1;

    protected _models             : AbstractModels;
    protected _converters         : ConverterManager<DBE>;
    protected _access             : AccessControl<DBE>;
    protected _smartFilters       : SmartFilterResolver;
    protected _computedProperties : ComputedPropertyResolver;
    protected _pipelineBuilder    : PipelineBuilder<CollectionDoc>;
    protected _events = new ModelEventEmitter();
    protected _discriminator?     : ResolvedDiscriminatorConfig;
    protected _cache?             : ModelCache;
    protected _optimizer?         : OptimizerConfig;
    protected _observability?     : ObservabilityConfig;
    protected _schema?            : ModelSchemaInput<any>;
    protected _jsonSchema?        : ModelJsonSchemaConfig;
    protected _validator?         : ModelValidatorConfig<DBE>;
    protected _indexes            : NormalizedModelIndex[];
    protected _timestamps?        : ResolvedTimestampsConfig;
    protected _softDelete?        : ResolvedSoftDeleteConfig;
    protected _versioning?        : ResolvedVersioningConfig;
    protected _relations?         : ModelRelationsConfig<DBE>;
    protected _hooks?             : ModelHooksConfig<DBE>;
    protected _idConfig           : ResolvedIdConfig<DTO['id']>;
    protected _queryDefaults      : ModelQueryDefaultsConfig;
    protected _retry?             : ResolvedRetryConfig;
    protected _audit?             : ResolvedAuditConfig<DBE>;
    protected _cursorSecret?      : string | Buffer;
    protected _cursorNullSafe?    : boolean;
    protected _idField            : '_id' | 'id';
    protected _prefix?            : string;

    #findAggregator        : Aggregator<any, DBE | null>;
    #pendingBatchMeta = new Map<string, ObservabilityBatchEntry[]>();
    #resolvedObservability : ObservabilityOptions | undefined | null = null;
    #observabilityDisabled = false;
    #collectionLabel       : string;

    readonly modelName : string;
    collection         : Collection<CollectionDoc>;
    converters         : Extensions['converters'];

    protected constructor(
        models: AbstractModels,
        collection: Collection<CollectionDoc>,
        params: BaseModelParams<DBE>
    )
    {
        this._models = models;
        this.collection = collection;
        this.modelName = params.name ?? this.constructor.name;
        this._discriminator = resolveDiscriminatorConfig( params.discriminator );
        this._idField = params.idField;
        this._prefix = params.prefix;
        this.#collectionLabel = params.prefix ? `${collection.collectionName}.${params.prefix}` : collection.collectionName;
        this._cache = params.cache ? new ModelCache( params.cache ) : undefined;
        this._optimizer = params.optimizer;
        this._observability = params.observability;
        this._schema = params.schema;
        this._jsonSchema = params.jsonSchema;
        this._validator = params.validate ?? ( params.schema ? createSchemaValidatorConfig( params.schema ) : undefined );
        this._cursorSecret = params.cursorSecret;
        this._cursorNullSafe = params.cursorNullSafe ?? ( models as any )._cursorNullSafe;
        this._indexes = normalizeModelIndexes( params.indexes, params.prefix );
        this._timestamps = resolveTimestampsConfig( params.timestamps );
        this._softDelete = resolveSoftDeleteConfig( params.softDelete );
        this._versioning = resolveVersioningConfig( params.versioning );
        this._relations = params.relations;
        this._hooks = params.hooks;
        this._idConfig = resolveIdConfig( params.id, this );
        const containerQueryDefaults = ( models as any )._queryDefaults as ModelQueryDefaultsConfig | undefined;
        this._queryDefaults =
        {
            ...containerQueryDefaults,
            ...params.queryDefaults,
            ...( params.collation !== undefined ? { collation : params.collation } : {}),
            ...( params.maxTimeMS !== undefined ? { maxTimeMS : params.maxTimeMS } : {})
        };
        this._retry = resolveRetryConfig( params.retry, ( models as any )._retry );
        this._audit = resolveAuditConfig( params.audit, ( models as any )._audit );
        this._pipelineBuilder = new PipelineBuilder<CollectionDoc>();
        const rawConverters = params.converters
            ? ( 'dbe' in params.converters
                ? params.converters
                : { dbe : { converter : ( dbe: DBE ) => dbe }, ...params.converters })
            : { dto : { converter : ( dbe: DBE ) => dbe }, dbe : { converter : ( dbe: DBE ) => dbe } };
        this.converters = rawConverters as unknown as Extensions['converters'];
        this._converters = new ConverterManager( this, this.converters, ( err, op ) => this._emitError( err, op ));
        this._access = new AccessControl(
            {
                model            : this,
                config           : params.access,
                filterOverridden : this.accessFilter !== AbstractBaseModel.prototype.accessFilter,
                invokeFilter     : ( name ) => this.accessFilter( name ) as any
            });
        this._smartFilters = new SmartFilterResolver( this, params.smartFilters, params.smartFilterOptions );
        this._computedProperties = new ComputedPropertyResolver( this, params.computedProperties, params.computedPropertyOptions );

        this.#findAggregator = new Aggregator( async( ids: Array<any>, conversion: keyof Extensions['converters'], accessCtx?: { access? : string | false, scopeKey? : string, queryOptions? : ModelQueryExecutionOptions, [RESOLVED_ACCESS]? : { denied : boolean, filter? : Filter<DBE> }, [RESOLVED_SESSION]? : ClientSession, [INCLUDE_DELETED]? : boolean }) =>
        {
            const metaKey = this.#batchMetaKey( conversion, accessCtx?.access, accessCtx?.scopeKey );
            const queue = this.#pendingBatchMeta.get( metaKey );
            const batchEntries: ObservabilityBatchEntry[] = [];
            let dtoIds: Array<DTO['id']> | undefined;

            if( queue && queue.length > 0 )
            {
                dtoIds = ids.map( id => this.dtoID( id ));
                const requestedIdSet = new Set( dtoIds.map( String ));

                for( let i = 0; i < queue.length; i++ )
                {
                    const entry = queue[i];
                    let matched = false;

                    for( const reqId of requestedIdSet )
                    {
                        if( entry.ids.delete( reqId ))
                        {
                            matched = true;
                        }
                    }

                    if( matched )
                    {
                        batchEntries.push( entry );
                    }

                    if( entry.ids.size === 0 )
                    {
                        queue.splice( i, 1 );
                        i--;
                    }
                }

                if( queue.length === 0 )
                {
                    this.#pendingBatchMeta.delete( metaKey );
                }
            }

            const hasGet = batchEntries.some( e => e.operation === 'get' );
            const hasGetMany = batchEntries.some( e => e.operation === 'getMany' );
            const obsOptions = this[GET_OBSERVABILITY_OPTIONS]() ?? this._models[GET_OBSERVABILITY_OPTIONS]?.();
            let batchOperation: 'get' | 'getMany' = hasGetMany && !hasGet ? 'getMany' : 'get';

            if( hasGet && hasGetMany && !isOperationObserved( obsOptions, 'query', 'get' ) && isOperationObserved( obsOptions, 'query', 'getMany' ))
            {
                batchOperation = 'getMany';
            }

            const resolveBatchMeta = () =>
            {
                let batchContext: Record<string, unknown> | undefined;
                let batchTraceID: string | undefined;

                for( const entry of batchEntries )
                {
                    if( entry.context )
                    {
                        batchContext = Object.assign( batchContext ?? {}, entry.context );
                    }

                    if( entry.traceID !== undefined )
                    {
                        batchTraceID = entry.traceID;
                    }
                }

                return {
                    context : batchContext,
                    traceID : batchTraceID
                };
            };

            let start = Date.now();

            try
            {
                dtoIds ??= ids.map( id => this.dtoID( id ));
                const dbeIds = ids.map( id => this.dbeID( id ));

                let pipeline = await this.pipeline(
                    {
                        filter            : { [this._idField] : { $in : dbeIds } } as any,
                        projection        : this.converters[conversion].projection,
                        access            : accessCtx?.access,
                        [RESOLVED_ACCESS] : accessCtx?.[RESOLVED_ACCESS],
                        [INCLUDE_DELETED] : accessCtx?.[INCLUDE_DELETED]
                    } as any, conversion, batchOperation );

                pipeline = this._optimizePipeline( pipeline );

                if( flowGet( 'log' ))
                {
                    DUMP( pipeline );
                }

                start = Date.now();
                const documents = await this.collection.aggregate(
                    pipeline,
                    this._buildAggregateOptions({ ...accessCtx?.queryOptions, session : accessCtx?.[RESOLVED_SESSION] })
                ).toArray() as DBE[];
                const duration = Date.now() - start;

                this._logQuery( pipeline, duration );

                this._emitQuery( batchOperation, pipeline, duration, () => (
                    {
                        resultCount : documents.length,
                        conversion  : String( conversion ),
                        query       : { ids : dtoIds!, access : accessCtx?.access },
                        ...resolveBatchMeta()
                    }));

                return map(
                    dtoIds,
                    documents,
                    ( dbe: DBE ) => this.dtoID(( dbe as any )[this._idField])
                );
            }
            catch( e: any )
            {
                this._emitError( e, batchOperation, Date.now() - start, () => (
                    {
                        query : { ids : dtoIds ?? ids.map( id => this.dtoID( id )), access : accessCtx?.access },
                        ...resolveBatchMeta()
                    }));

                if( e instanceof ModelError ){ throw e }

                throw new ModelError( 'MODEL_GET_ERROR', this, e?.toString?.() ?? String( e ), e );
            }
        }, { normalizeID : ( id: any ) => String( this.dtoID( id )) });

        models[REGISTER_MODEL]( this as any, collection.collectionName, this._prefix );
    }

    #batchMetaKey( conversion: string | number | symbol, access?: string | false, scopeKey?: string ): string
    {
        return `${String( conversion )}:${scopeKey ?? ''}:${access === false ? '__bypass__' : ( access ?? '' )}`;
    }

    #hasAnyObservabilityActive(): boolean
    {
        return Boolean(
            this[GET_OBSERVABILITY_OPTIONS]()
            || this._events.hasListeners()
            || this._models[HAS_OBSERVABILITY_LISTENERS]?.()
        );
    }

    #enqueueBatchMeta(
        conversion: string | number | symbol,
        access: string | false | undefined,
        scopeKey: string | undefined,
        rawIds: Array<any>,
        entry: Omit<ObservabilityBatchEntry, 'ids'>
    ): ObservabilityBatchEntry | undefined
    {
        if( rawIds.length === 0 || !this.#hasAnyObservabilityActive()){ return undefined }

        const key = this.#batchMetaKey( conversion, access, scopeKey );
        let list = this.#pendingBatchMeta.get( key );

        if( !list )
        {
            list = [];
            this.#pendingBatchMeta.set( key, list );
        }

        const fullEntry: ObservabilityBatchEntry =
        {
            ...entry,
            ids : new Set( rawIds.map( id => String( this.dtoID( id ))))
        };

        list.push( fullEntry );

        return fullEntry;
    }

    #cleanupBatchMetaEntry(
        conversion: string | number | symbol,
        access: string | false | undefined,
        scopeKey: string | undefined,
        entry: ObservabilityBatchEntry | undefined
    ): void
    {
        if( !entry ){ return }

        const key = this.#batchMetaKey( conversion, access, scopeKey );
        const list = this.#pendingBatchMeta.get( key );

        if( !list ){ return }

        const idx = list.indexOf( entry );

        if( idx !== -1 )
        {
            list.splice( idx, 1 );
        }

        if( list.length === 0 )
        {
            this.#pendingBatchMeta.delete( key );
        }
    }

    [GET_DISCRIMINATOR](): ResolvedDiscriminatorConfig | undefined
    {
        return this._discriminator;
    }

    protected _resolveCursorNullSafe( explicit?: boolean ): boolean | undefined
    {
        return explicit ?? this._cursorNullSafe;
    }

    protected _resolveDb(): any
    {
        const colDbName = typeof ( this.collection as any )?.dbName === 'string' && ( this.collection as any ).dbName.length > 0
            ? ( this.collection as any ).dbName
            : undefined;

        return ( this.collection as any )?.db
            ?? ( this.collection as any )?.s?.db
            ?? ( this._models as any )?.client?.db?.( colDbName );
    }

    protected get _collectionLabel(): string
    {
        return this.#collectionLabel;
    }

    protected _logQuery( pipeline: Document[], duration: number ): void
    {
        if( !( flowGet( 'experimentalFlags' ) as any )?.['logQueries']){ return }

        LOG_FILE( `Collection: ${this.#collectionLabel}` );
        LOG_FILE( `TIME: ${duration} ms` );
        LOG_FILE( pipeline, true );
    }

    [GET_OPTIMIZER_OPTIONS](): OptimizerOptions | undefined
    {
        if( this._optimizer === undefined )
        {
            if( this._prefix )
            {
                const parent = this._models[GET_PARENT]( this.collection.collectionName, this._prefix );

                return typeof parent?.[GET_OPTIMIZER_OPTIONS] === 'function'
                    ? parent[GET_OPTIMIZER_OPTIONS]()
                    : this._models[GET_OPTIMIZER_OPTIONS]();
            }

            return this._models[GET_OPTIMIZER_OPTIONS]();
        }

        if( this._optimizer === false ){ return undefined }

        if( this._optimizer === true ){ return {} }

        return this._optimizer;
    }

    [GET_CURSOR_SECRET](): string | Buffer | undefined
    {
        return this._resolveCursorSecret();
    }

    protected _resolveCursorSecret(): string | Buffer | undefined
    {
        if( this._cursorSecret !== undefined ){ return this._cursorSecret }

        if( this._prefix )
        {
            const parent = this._models[GET_PARENT]( this.collection.collectionName, this._prefix );

            return typeof parent?.[GET_CURSOR_SECRET] === 'function'
                ? parent[GET_CURSOR_SECRET]()
                : this._models[GET_CURSOR_SECRET]?.();
        }

        return this._models[GET_CURSOR_SECRET]?.();
    }

    [GET_OBSERVABILITY_OPTIONS](): ObservabilityOptions | undefined
    {
        if( this.#resolvedObservability !== null ){ return this.#resolvedObservability }

        const selfDisabled = this._observability === false
            || ( typeof this._observability === 'object' && this._observability.enabled === false );

        if( this._prefix )
        {
            const parent = this._models[GET_PARENT]( this.collection.collectionName, this._prefix ) as AbstractBaseModel<any, any, any, any, any> | undefined;
            const parentOptions = typeof parent?.[GET_OBSERVABILITY_OPTIONS] === 'function'
                ? parent[GET_OBSERVABILITY_OPTIONS]()
                : this._models[GET_OBSERVABILITY_OPTIONS]();

            this.#resolvedObservability = resolveObservabilityOptions( this._observability, parentOptions );
            this.#observabilityDisabled = selfDisabled
                || ( this._observability === undefined && Boolean( parent && #observabilityDisabled in parent && parent.#observabilityDisabled ));
        }
        else
        {
            this.#resolvedObservability = resolveObservabilityOptions( this._observability, this._models[GET_OBSERVABILITY_OPTIONS]());
            this.#observabilityDisabled = selfDisabled;
        }

        return this.#resolvedObservability;
    }

    #dispatchOptions(): ObservabilityOptions | undefined
    {
        const options = this[GET_OBSERVABILITY_OPTIONS]();

        return options ?? ( this.#observabilityDisabled ? { enabled : false } : undefined );
    }

    #hasOptionsConsumer( options: ObservabilityOptions | undefined, event: ModelEventName ): boolean
    {
        if( !options || options.enabled === false ){ return false }

        if( typeof options.logger === 'function' ){ return true }

        const objLogger = typeof options.logger === 'object' && options.logger !== null ? options.logger : undefined;

        if( event === 'query' ){ return Boolean( options.onQuery || objLogger?.info ) }

        if( event === 'mutation' ){ return Boolean( options.onMutation || objLogger?.info ) }

        if( event === 'cache' ){ return Boolean( options.onCache || objLogger?.debug ) }

        if( event === 'error' ){ return Boolean( options.onError || objLogger?.error ) }

        if( event === 'slowQuery' ){ return Boolean( options.onSlowQuery || objLogger?.warn ) }

        return false;
    }

    protected _shouldObserve(
        event: ModelEventName,
        operation?: string,
        duration?: number,
        extra?: { internal? : boolean, parentOperation? : ModelMutationOperation }
    ): boolean
    {
        const options = this[GET_OBSERVABILITY_OPTIONS]();
        const isDisabled = this.#observabilityDisabled;
        const modelsOptions = this._models[GET_OBSERVABILITY_OPTIONS]?.();
        const filterOptions = options ?? modelsOptions;
        const hasLocalListener = this._events.hasListeners( event );
        const hasContainerListener = !isDisabled
            && Boolean( this._models[HAS_OBSERVABILITY_LISTENERS]?.( event ))
            && modelsOptions?.enabled !== false;
        const hasPrimaryListener = hasLocalListener || hasContainerListener || this.#hasOptionsConsumer( options, event );

        if( hasPrimaryListener && isOperationObserved( filterOptions, event, operation, extra )){ return true }

        const slowOptions = ( options && options.enabled !== false && options.slowQueryMs !== undefined )
            ? options
            : ( !isDisabled ? modelsOptions : undefined );

        if(( event === 'query' || event === 'mutation' ) && isSlowQueryObserved( slowOptions, duration ))
        {
            return this._events.hasListeners( 'slowQuery' )
                || ( !isDisabled && Boolean( this._models[HAS_OBSERVABILITY_LISTENERS]?.( 'slowQuery' )))
                || this.#hasOptionsConsumer( options, 'slowQuery' );
        }

        return false;
    }

    protected _optimizePipeline( pipeline: Document[]): Document[]
    {
        const options = this[GET_OPTIMIZER_OPTIONS]();

        return options !== undefined ? optimizePipeline( pipeline, options ) : pipeline;
    }

    on<E extends ModelEventName>( event: E, handler: ModelEventHandler<E> ): () => void
    {
        return this._events.on( event, handler );
    }

    off<E extends ModelEventName>( event: E, handler: ModelEventHandler<E> ): void
    {
        this._events.off( event, handler );
    }

    #resolveEmitExtra<T extends Record<string, any>>( extra?: T | (() => T )): T | undefined
    {
        if( !extra ){ return undefined }

        const raw = typeof extra === 'function' ? extra() : extra;
        const cleaned = {} as T;

        for( const key in raw )
        {
            const value = raw[key];

            if( value === undefined ){ continue }

            if( key === 'query' && value && typeof value === 'object' )
            {
                const cleanedQuery: Record<string, unknown> = {};

                for( const qKey in value )
                {
                    if( value[qKey] !== undefined )
                    {
                        cleanedQuery[qKey] = value[qKey];
                    }
                }

                cleaned[key] = cleanedQuery as T[Extract<keyof T, string>];
            }
            else
            {
                cleaned[key] = value;
            }
        }

        return cleaned;
    }

    protected _emitQuery(
        operation: ModelQueryOperation,
        pipeline: Document[],
        duration: number,
        extra?: Partial<Omit<ModelQueryEvent, 'collection' | 'operation' | 'pipeline' | 'duration'>>
            | (() => Partial<Omit<ModelQueryEvent, 'collection' | 'operation' | 'pipeline' | 'duration'>> ),
        filterHint?: { internal? : boolean, parentOperation? : ModelMutationOperation }
    ): void
    {
        const resolvedHint = filterHint ?? ( typeof extra === 'object' && extra !== null ? { internal : extra.internal, parentOperation : extra.parentOperation } : undefined );

        if( !this._shouldObserve( 'query', operation, duration, resolvedHint )){ return }

        const resolvedExtra = this.#resolveEmitExtra( extra );

        dispatchObservabilityEvent(
            'query',
            {
                collection : this._collectionLabel,
                model      : this.constructor.name,
                pipeline,
                duration,
                operation,
                ...resolvedExtra
            },
            this._events,
            this._models,
            this.#dispatchOptions()
        );
    }

    protected _emitMutation(
        operation: ModelMutationOperation,
        duration: number,
        extra?: Partial<Omit<ModelMutationEvent, 'collection' | 'operation' | 'duration'>>
            | (() => Partial<Omit<ModelMutationEvent, 'collection' | 'operation' | 'duration'>> )
    ): void
    {
        if( !this._shouldObserve( 'mutation', operation, duration )){ return }

        const resolvedExtra = this.#resolveEmitExtra( extra );

        dispatchObservabilityEvent(
            'mutation',
            {
                collection : this._collectionLabel,
                model      : this.constructor.name,
                operation,
                duration,
                ...resolvedExtra
            },
            this._events,
            this._models,
            this.#dispatchOptions()
        );
    }

    protected _emitCache(
        operation: ModelCacheEvent['operation'],
        extra?: Partial<Omit<ModelCacheEvent, 'collection' | 'operation'>>
            | (() => Partial<Omit<ModelCacheEvent, 'collection' | 'operation'>> )
    ): void
    {
        if( !this._shouldObserve( 'cache', operation )){ return }

        const resolvedExtra = this.#resolveEmitExtra( extra );

        dispatchObservabilityEvent(
            'cache',
            {
                collection : this._collectionLabel,
                model      : this.constructor.name,
                operation,
                ...resolvedExtra
            },
            this._events,
            this._models,
            this.#dispatchOptions()
        );
    }

    protected _emitError(
        error: unknown,
        operation?: string,
        duration?: number,
        extra?: Partial<Omit<ModelErrorEvent, 'collection' | 'model' | 'error' | 'operation' | 'duration'>>
            | (() => Partial<Omit<ModelErrorEvent, 'collection' | 'model' | 'error' | 'operation' | 'duration'>> )
    ): void
    {
        if( !this._shouldObserve( 'error', operation, duration )){ return }

        const resolvedExtra = this.#resolveEmitExtra( extra );

        dispatchObservabilityEvent(
            'error',
            {
                collection : this._collectionLabel,
                model      : this.constructor.name,
                error      : error instanceof Error ? error : new Error( String( error )),
                operation,
                duration,
                ...resolvedExtra
            },
            this._events,
            this._models,
            this.#dispatchOptions()
        );
    }

    [CLEAR_LOCAL_CACHE](): void
    {
        if( !this._cache ){ return }

        this._cache.clearLocal();
        this._emitCache( 'invalidate' );
    }

    cacheStats(): ModelCacheStats
    {
        if( !this._cache )
        {
            return {
                enabled       : false,
                hits          : 0,
                misses        : 0,
                sets          : 0,
                invalidations : 0,
                clears        : 0,
                size          : 0,
                hitRate       : 0
            };
        }

        return this._cache.stats();
    }

    async invalidateCache( ids?: IdType | IdType[], options?: { notifySiblings? : boolean }): Promise<void>
    {
        const notifySiblings = options?.notifySiblings !== false;

        if( ids === undefined )
        {
            if( notifySiblings )
            {
                this._notifySiblingCacheInvalidation();
            }

            if( this._cache )
            {
                await this._cache.clearAsync();
                this._emitCache( 'invalidate' );
            }

            return;
        }

        const idArray = Array.isArray( ids ) ? ids : [ ids ];

        if( idArray.length === 0 ){ return }

        const normalizedIds = idArray.map( id => String( this.dtoID( id )));

        if( notifySiblings )
        {
            this._notifySiblingCacheInvalidation();
        }

        if( this._cache )
        {
            const evicted = await this._cache.invalidateIdsAsync( normalizedIds );

            if( evicted.length > 0 )
            {
                this._emitCache( 'invalidate', { ids : normalizedIds });
            }
        }
    }

    async primeCache<K extends keyof Extensions['converters'] = 'dto'>(
        id: IdType,
        value: unknown,
        options?: { as? : K, access? : string | false, includeDeleted? : boolean }
    ): Promise<void>
    {
        if( !this._cache ){ return }

        const conversion = String( options?.as ?? 'dto' );
        const access = await this._access.resolveOrDeny({ operation : 'read', method : 'get', access : options?.access });

        if( access.denied ){ return }

        const baseScopeFilter = await this._resolveCacheScopeFilter( access.filter, 'read', 'get', options?.access, Boolean( options?.includeDeleted ));
        const baseScopeKey = baseScopeFilter ? objectHash( baseScopeFilter ) : undefined;
        const scopeKey = options?.includeDeleted ? `${baseScopeKey ?? ''}|incDel` : baseScopeKey;
        const dtoId = String( this.dtoID( id ));
        const cacheKey = buildCacheKey( conversion, dtoId, scopeKey );

        await this._cache.setAsync( cacheKey, value, [ dtoId ]);
        this._emitCache( 'set', { key : cacheKey, ids : [ dtoId ], conversion });
    }

    protected async _resolveCacheScopeFilter(
        accessFilter: Filter<DBE> | undefined,
        _operation: 'read' | 'create' | 'update' | 'delete',
        _method: string,
        _accessName: string | false | undefined,
        _includeDeleted: boolean
    ): Promise<Filter<any> | undefined>
    {
        return accessFilter;
    }

    protected _notifySiblingCacheInvalidation(): void
    {
        this._models[INVALIDATE_COLLECTION_CACHE]?.( this as any, this.collection.collectionName );
    }

    protected _invalidateCache( ids: Array<any>, notifySiblings: boolean = true, localOnly: boolean = false ): void
    {
        if( !ids.length ){ return }

        const normalizedIds = ids.map( id => String( this.dtoID( id )));

        const performInvalidation = () =>
        {
            if( notifySiblings )
            {
                this._notifySiblingCacheInvalidation();
            }

            if( !this._cache ){ return }

            const evicted = localOnly
                ? this._cache.invalidateIdsLocal( normalizedIds )
                : this._cache.invalidateIds( normalizedIds );

            if( evicted.length > 0 )
            {
                this._emitCache( 'invalidate', { ids : normalizedIds });
            }
        };

        performInvalidation();
        registerTransactionPostCommit( performInvalidation );
    }

    protected _clearCache( notifySiblings: boolean = true, localOnly: boolean = false ): void
    {
        const performClear = () =>
        {
            if( notifySiblings )
            {
                this._notifySiblingCacheInvalidation();
            }

            if( localOnly )
            {
                this[CLEAR_LOCAL_CACHE]();

                return;
            }

            if( !this._cache ){ return }

            this._cache.clear();
            this._emitCache( 'invalidate' );
        };

        performClear();
        registerTransactionPostCommit( performClear );
    }

    protected _resolveSession( explicitSession?: ClientSession ): ClientSession | undefined
    {
        return getActiveSession( explicitSession );
    }

    protected _withSession<T extends Record<string, any>>( baseOptions: T, explicitSession?: ClientSession ): T & { session? : ClientSession }
    {
        const session = this._resolveSession( explicitSession );

        return session ? { ...baseOptions, session } : baseOptions;
    }

    protected _buildAggregateOptions( options?: ModelQueryExecutionOptions & { session? : ClientSession }): Record<string, any>
    {
        const out: Record<string, any> = {};
        const collation = resolveCollationOption( options?.collation, this._queryDefaults.collation, 'en' );
        const maxTimeMS = options?.maxTimeMS ?? this._queryDefaults.maxTimeMS;
        const hint = options?.hint ?? this._queryDefaults.hint;
        const readPreference = options?.readPreference ?? this._queryDefaults.readPreference;

        if( collation !== undefined )
        {
            out.collation = collation;
        }

        if( maxTimeMS !== undefined )
        {
            out.maxTimeMS = maxTimeMS;
        }

        if( hint !== undefined )
        {
            out.hint = hint;
        }

        if( readPreference !== undefined )
        {
            out.readPreference = readPreference;
        }

        return this._withSession( out, options?.session );
    }

    #extractQueryExecutionOptions( options?: ModelQueryExecutionOptions ): ModelQueryExecutionOptions | undefined
    {
        if( !options || ( options.collation === undefined && options.maxTimeMS === undefined && options.hint === undefined && options.readPreference === undefined ))
        {
            return undefined;
        }

        const out: ModelQueryExecutionOptions = {};

        for( const key of [ 'collation', 'maxTimeMS', 'hint', 'readPreference' ] as const )
        {
            if( options[key] !== undefined )
            {
                ( out as Record<string, any> )[key] = options[key];
            }
        }

        return out;
    }

    protected _withAuditSnapshotOptions<T extends ModelUpdateOptions>( options?: T ): T | undefined
    {
        if( !this._audit || !this._audit.actions.has( 'update' )){ return options }

        const wantBefore = this._audit.captureBefore || this._audit.computeDiff;
        const wantAfter = this._audit.captureAfter || this._audit.computeDiff;

        if( !wantBefore && !wantAfter ){ return options }

        return {
            ...options,
            ...( wantBefore ? { documentBefore : true } : {}),
            ...( wantAfter ? { documentAfter : true } : {})
        } as T;
    }

    protected _sessionArg( explicitSession?: ClientSession ): [ { session : ClientSession } ] | []
    {
        const session = this._resolveSession( explicitSession );

        return session ? [{ session }] : [];
    }

    protected _withWriteCollation<T extends Record<string, any>>(
        baseOptions: T,
        options?: { collation? : ModelCollationConfig, session? : ClientSession },
        defaultLocale: string | false = false
    ): T & { collation? : CollationOptions, session? : ClientSession }
    {
        const collation = resolveCollationOption( options?.collation, this._queryDefaults.collation, defaultLocale );
        const withCol = collation !== undefined ? { ...baseOptions, collation } : baseOptions;

        return this._withSession( withCol, options?.session );
    }

    protected _writeCallArgs(
        options?: { collation? : ModelCollationConfig, session? : ClientSession }
    ): [ { collation? : CollationOptions, session? : ClientSession } ] | []
    {
        const resolved = this._withWriteCollation({}, options, false );

        return Object.keys( resolved ).length > 0 ? [ resolved ] : [];
    }

    #sessionScopeToken( session?: ClientSession ): string | undefined
    {
        if( !session ){ return undefined }

        let id = AbstractBaseModel.#sessionIds.get( session );

        if( !id )
        {
            id = AbstractBaseModel.#nextSessionId++;
            AbstractBaseModel.#sessionIds.set( session, id );
        }

        return `tx:${id}`;
    }

    protected validate?( data: any, context: ModelValidationContext ): void | boolean | any | Promise<void | boolean | any>;
    protected beforeCreate?( ctx: ModelHookContext<DBE> ): void | Partial<DBE> | Promise<void | Partial<DBE>>;
    protected afterCreate?( ctx: ModelHookContext<DBE> ): void | Promise<void>;
    protected beforeUpdate?( ctx: ModelHookContext<DBE> ): void | Document | Promise<void | Document>;
    protected afterUpdate?( ctx: ModelHookContext<DBE> ): void | Promise<void>;
    protected beforeDelete?( ctx: ModelHookContext<DBE> ): void | Promise<void>;
    protected afterDelete?( ctx: ModelHookContext<DBE> ): void | Promise<void>;

    protected _applyCreateTimestamps( doc: Record<string, any>, now: Date = new Date()): Record<string, any>
    {
        return applyCreateVersioning( applyCreateTimestamps( doc, this._timestamps, now ), this._versioning );
    }

    protected _applyCreateSoftDelete<T extends Record<string, any>>( doc: T ): T
    {
        return applyCreateSoftDelete( doc, this._softDelete );
    }

    protected _applyUpdateTimestamps( update: Record<string, any>, now: Date = new Date(), isUpsert: boolean = false ): Record<string, any>
    {
        return applyUpdateTimestamps( update, this._timestamps, now, isUpsert );
    }

    protected _applyUpdateVersioning<T extends Record<string, any>>( update: T ): T
    {
        return applyUpdateVersioning( update, this._versioning );
    }

    protected async _hydrateRelations<T>(
        items: T[],
        populate?: PopulateSpec,
        options?: { access? : string | false, includeDeleted? : boolean, context? : Record<string, unknown>, traceID? : string, session? : ClientSession }
    ): Promise<T[]>
    {
        if( !populate || !this._relations || items.length === 0 ){ return items }

        const specs = normalizePopulateSpecs( populate );

        if( specs.length === 0 ){ return items }

        const validItems = items.filter(( item ): item is NonNullable<T> => item !== null && item !== undefined && typeof item === 'object' );

        if( validItems.length === 0 ){ return items }

        for( const spec of specs )
        {
            const relName = spec.path;
            const def = this._relations[relName];

            if( !def ){ continue }

            const rawTarget = typeof def.model === 'function' ? def.model() : def.model;
            const targetModel = typeof rawTarget === 'string' ? this._models.getModel( rawTarget ) : rawTarget;

            if( !targetModel ){ continue }

            const conversion = spec.as ?? def.as ?? 'dto';
            const includeDeleted = spec.includeDeleted ?? def.includeDeleted ?? options?.includeDeleted;
            const foreignField = def.foreignField ?? '_id';
            const relAccess = ( spec as any ).access !== undefined
                ? ( spec as any ).access
                : ( def.access !== undefined ? def.access : ( options?.access === false ? false : undefined ));

            if( foreignField !== '_id' && foreignField !== 'id' )
            {
                const localField = ( def.localField as string | undefined ) ?? 'id';
                const getLocalVal = ( item: any ) => def.localField ? item[localField] : ( item[localField] ?? item._id );
                const uniqueLocalVals = Array.from( new Set( validItems.map( getLocalVal ).filter( v => v !== undefined && v !== null )));
                const isSingle = Boolean( def.type === 'one' || def.justOne );

                if( uniqueLocalVals.length > 0 )
                {
                    const queryVals: any[] = [];

                    for( const val of uniqueLocalVals )
                    {
                        queryVals.push( val );

                        if( typeof val === 'string' && /^[0-9a-fA-F]{24}$/.test( val ))
                        {
                            queryVals.push( new ObjectId( val ));
                        }
                        else if( isLibraryObjectId( val ) || isForeignObjectIdLike( val ))
                        {
                            queryVals.push( String( val ));
                        }
                    }

                    const relatedList = await targetModel.list(
                        {
                            filter   : { [foreignField] : { $in : queryVals } },
                            limit    : 0,
                            includeDeleted,
                            populate : spec.populate,
                            access   : relAccess,
                            context  : options?.context,
                            traceID  : options?.traceID,
                            session  : options?.session
                        },
                        conversion as any
                    );

                    let fkById: Map<string, any> | undefined;

                    if(
                        relatedList.length > 0
                        && relatedList.every( r => ( r as any )?.[foreignField] === undefined )
                        && ( targetModel as any ).converters?.dbe
                    )
                    {
                        const rawDocs = await targetModel.list(
                            {
                                filter     : { [foreignField] : { $in : queryVals } },
                                projection : { _id : 1, id : 1, [foreignField] : 1 },
                                limit      : 0,
                                includeDeleted,
                                access     : relAccess,
                                context    : options?.context,
                                traceID    : options?.traceID,
                                session    : options?.session
                            },
                            'dbe' as any
                        );

                        fkById = new Map<string, any>();

                        for( const rawDoc of rawDocs )
                        {
                            const rawDocId = ( rawDoc as any )?._id ?? ( rawDoc as any )?.id;

                            if( rawDocId !== undefined && rawDocId !== null )
                            {
                                const normKey = String(
                                    typeof ( targetModel as any ).dtoID === 'function'
                                        ? ( targetModel as any ).dtoID( rawDocId )
                                        : rawDocId
                                );

                                fkById.set( normKey, ( rawDoc as any )?.[foreignField]);
                            }
                        }
                    }

                    const grouped = new Map<string, any[]>();

                    for( const relItem of relatedList )
                    {
                        const relId = ( relItem as any )?.id ?? ( relItem as any )?._id;
                        const fkVal = ( relItem as any )?.[foreignField]
                            ?? ( fkById && relId !== undefined ? fkById.get( String( relId )) : undefined );

                        if( fkVal === undefined || fkVal === null ){ continue }

                        for( const k of ( Array.isArray( fkVal ) ? fkVal : [ fkVal ]))
                        {
                            const key = String( k );
                            const bucket = grouped.get( key ) ?? [];

                            bucket.push( relItem );
                            grouped.set( key, bucket );
                        }
                    }

                    for( const item of validItems )
                    {
                        const matches = grouped.get( String( getLocalVal( item ))) ?? [];

                        ( item as any )[relName] = isSingle ? ( matches[0] ?? null ) : matches;
                    }
                }
                else
                {
                    for( const item of validItems )
                    {
                        ( item as any )[relName] = isSingle ? null : [];
                    }
                }

                continue;
            }

            const resolveLocalField = ( item: Record<string, any> ): string =>
            {
                if( def.localField ){ return def.localField as string }

                if( `${relName}Id` in item ){ return `${relName}Id` }

                if( `${relName}Ids` in item ){ return `${relName}Ids` }

                if( `${relName}_id` in item ){ return `${relName}_id` }

                return relName;
            };

            const normId = ( v: unknown ) => String( typeof ( targetModel as any ).dtoID === 'function' ? ( targetModel as any ).dtoID( v ) : v );
            const idMap = new Map<string, any>();

            for( const item of validItems )
            {
                const rawVal = ( item as any )[resolveLocalField( item as Record<string, any> )];

                for( const v of ( Array.isArray( rawVal ) ? rawVal : [ rawVal ]))
                {
                    if( v !== undefined && v !== null )
                    {
                        idMap.set( normId( v ), v );
                    }
                }
            }

            const uniqueIds = Array.from( idMap.values());
            const uniqueNormKeys = Array.from( idMap.keys());
            const fetched = uniqueIds.length > 0
                ? await targetModel.getMany( uniqueIds,
                    {
                        as       : conversion as any,
                        includeDeleted,
                        populate : spec.populate,
                        access   : relAccess,
                        context  : options?.context,
                        traceID  : options?.traceID,
                        session  : options?.session
                    })
                : [];

            const byId = new Map<string, any>();

            for( let i = 0; i < uniqueNormKeys.length; i++ )
            {
                if( fetched[i] !== null && fetched[i] !== undefined )
                {
                    byId.set( uniqueNormKeys[i], fetched[i]);
                }
            }

            for( const item of validItems )
            {
                const rawVal = ( item as any )[resolveLocalField( item as Record<string, any> )];
                const isMany = def.type === 'many' || ( def.type === undefined && !def.justOne && Array.isArray( rawVal ));

                if( isMany )
                {
                    const list = Array.isArray( rawVal ) ? rawVal : ( rawVal !== undefined && rawVal !== null ? [ rawVal ] : []);

                    ( item as any )[relName] = list.filter( v => v !== undefined && v !== null ).map( v => byId.get( normId( v ))).filter( Boolean );
                }
                else
                {
                    ( item as any )[relName] = ( rawVal !== undefined && rawVal !== null && byId.get( normId( rawVal ))) || null;
                }
            }
        }

        return items;
    }

    protected _softDeleteFilter( includeDeleted?: boolean ): Document | undefined
    {
        return buildSoftDeleteFilter( this._softDelete, includeDeleted );
    }

    protected _baseScopeFilter( includeDeleted?: boolean ): Filter<DBE> | undefined
    {
        return this._softDeleteFilter( includeDeleted ) as Filter<DBE> | undefined;
    }

    protected _hasHook( name: keyof ModelHooksConfig<DBE> ): boolean
    {
        return Boolean( this._hooks?.[name] || typeof ( this as any )[name] === 'function' );
    }

    protected async _runBeforeHook(
        name: 'beforeCreate' | 'beforeUpdate' | 'beforeDelete',
        ctxInput: Omit<ModelHookContext<DBE>, 'model' | 'collection' | 'afterCommit'>,
        pendingAfterCommit?: Array<() => void | Promise<void>>
    ): Promise<any>
    {
        if( !this._hasHook( name )){ return name === 'beforeCreate' ? ctxInput.data : ctxInput.update }

        const afterCommit = ( callback: () => void | Promise<void> ) =>
        {
            if( !registerTransactionPostCommit( callback ))
            {
                pendingAfterCommit?.push( callback );
            }
        };

        const ctx: ModelHookContext<DBE> =
        {
            ...ctxInput,
            model      : this,
            collection : this._collectionLabel,
            afterCommit
        };

        const configHook = this._hooks?.[name];
        const hooks = configHook ? ( Array.isArray( configHook ) ? configHook : [ configHook ]) : [];
        const methodHook = typeof ( this as any )[name] === 'function'
            ? ( c: ModelHookContext<DBE> ) => ( this as any )[name]( c )
            : undefined;
        const allHooks = methodHook ? [ ...hooks, methodHook ] : hooks;

        for( const hook of allHooks )
        {
            const result = await hook( ctx as any );

            if( result && typeof result === 'object' )
            {
                if( name === 'beforeCreate' )
                {
                    ctx.data = result as Partial<DBE>;
                }
                else if( name === 'beforeUpdate' )
                {
                    ctx.update = result as Document;
                }
            }
        }

        return name === 'beforeCreate' ? ctx.data : ctx.update;
    }

    protected async _runAfterHook(
        name: 'afterCreate' | 'afterUpdate' | 'afterDelete',
        ctxInput: Omit<ModelHookContext<DBE>, 'model' | 'collection' | 'afterCommit'>,
        pendingAfterCommit?: Array<() => void | Promise<void>>
    ): Promise<void>
    {
        const localCallbacks: Array<() => void | Promise<void>> = pendingAfterCommit ? [ ...pendingAfterCommit ] : [];

        if( this._hasHook( name ))
        {
            const afterCommit = ( callback: () => void | Promise<void> ) =>
            {
                if( !registerTransactionPostCommit( callback ))
                {
                    localCallbacks.push( callback );
                }
            };

            const ctx: ModelHookContext<DBE> =
            {
                ...ctxInput,
                model      : this,
                collection : this._collectionLabel,
                afterCommit
            };

            const configHook = this._hooks?.[name];
            const hooks = configHook ? ( Array.isArray( configHook ) ? configHook : [ configHook ]) : [];
            const methodHook = typeof ( this as any )[name] === 'function'
                ? ( c: ModelHookContext<DBE> ) => ( this as any )[name]( c )
                : undefined;
            const allHooks = methodHook ? [ ...hooks, methodHook ] : hooks;

            for( const hook of allHooks )
            {
                await hook( ctx );
            }
        }

        await this.#recordAudit( ctxInput );

        for( const callback of localCallbacks )
        {
            await callback();
        }
    }

    async #recordAudit(
        ctxInput: Omit<ModelHookContext<DBE>, 'model' | 'collection' | 'afterCommit'>
    ): Promise<void>
    {
        if( !this._audit || !this._audit.actions.has( ctxInput.operation )){ return }

        const isNoOpMutation =
            ( ctxInput.operation === 'create' && ctxInput.insertedCount === 0 )
            || ( ctxInput.operation === 'update' && ctxInput.matchedCount === 0 && ( ctxInput.upsertedCount ?? 0 ) === 0 )
            || ( ctxInput.operation === 'delete' && ctxInput.deletedCount === 0 && ( ctxInput.matchedCount === undefined || ctxInput.matchedCount === 0 ));

        if( isNoOpMutation ){ return }

        const resolvedContext = resolveObservabilityContext( this[GET_OBSERVABILITY_OPTIONS]()?.context, ctxInput.context );
        const resolvedTraceID = ctxInput.traceID ?? ( flowGet( 'traceID' ) as string | undefined );
        const rawBefore = this._audit.captureBefore
            ? ctxInput.documentBefore
            : undefined;
        const rawAfter = this._audit.captureAfter
            ? ( ctxInput.documentAfter ?? ( ctxInput.operation === 'create' ? ctxInput.data as Partial<DBE> | undefined : undefined ))
            : undefined;
        const rawChanges = this._audit.computeDiff && ctxInput.operation === 'update'
            ? computeAuditDiff(
                ctxInput.documentBefore as Record<string, any> | undefined,
                ctxInput.documentAfter as Record<string, any> | undefined,
                this._audit.redactFields
            )
            : undefined;
        const rawData = ( ctxInput.update ?? ctxInput.data ?? ( ctxInput.items ? { items : ctxInput.items } : undefined )) as Document | undefined;

        const redact = <T>( val: T ): T =>
            this._audit?.redactFields
                ? redactSensitiveData( val, this._audit.redactFields, this._audit.redactReplacement )
                : val;

        const entry: ModelAuditEntry<DBE> =
        {
            collection : this._collectionLabel,
            model      : this.constructor.name,
            action     : ctxInput.operation,
            method     : ctxInput.method,
            ...( ctxInput.id !== undefined ? { documentId : ctxInput.id } : {}),
            ...( ctxInput.ids !== undefined ? { documentIds : ctxInput.ids } : ( ctxInput.id !== undefined ? { documentIds : [ ctxInput.id ] } : {})),
            ...( ctxInput.parentID !== undefined ? { parentId : ctxInput.parentID } : {}),
            timestamp  : new Date(),
            ...( resolvedContext !== undefined ? { context : redact( resolvedContext ) } : {}),
            ...( resolvedTraceID !== undefined ? { traceID : resolvedTraceID } : {}),
            ...( rawBefore !== undefined ? { before : redact( rawBefore ) } : {}),
            ...( rawAfter !== undefined ? { after : redact( rawAfter ) } : {}),
            ...( rawChanges !== undefined ? { changes : redact( rawChanges ) } : {}),
            ...( rawData !== undefined ? { data : redact( rawData ) } : {})
        };

        if( this._audit.onAudit )
        {
            await this._audit.onAudit( entry );
        }

        if( this._audit.collection )
        {
            const targetCol = typeof this._audit.collection === 'string'
                ? this._resolveDb()?.collection?.( this._audit.collection )
                : this._audit.collection;

            if( targetCol && typeof targetCol.insertOne === 'function' )
            {
                await targetCol.insertOne( entry as Document, ...this._sessionArg( ctxInput.session ));
            }
        }
    }

    [GET_MANAGED_INDEXES](): NormalizedModelIndex[]
    {
        return this._indexes;
    }

    async syncIndexes( options?: ModelSyncIndexesOptions ): Promise<ModelSyncIndexesResult>
    {
        return this.runOperation( async() =>
        {
            const created: string[] = [];
            const dropped: string[] = [];
            const unchanged: string[] = [];
            const siblingModels = ( this._models as any )?.getCollectionModels?.( this.collection.collectionName, ( this.collection as any )?.dbName ) as Set<AbstractBaseModel<any, any, any, any>> | undefined;
            const includeSiblings = ( options as any )?.includeSiblingModels !== false;
            const managedMap = new Map<string, NormalizedModelIndex>();

            for( const idx of this._indexes )
            {
                if( idx.options.name )
                {
                    managedMap.set( idx.options.name, idx );
                }
            }

            if( includeSiblings && siblingModels )
            {
                for( const sibling of siblingModels )
                {
                    for( const idx of sibling[GET_MANAGED_INDEXES]())
                    {
                        if( idx.options.name && !managedMap.has( idx.options.name ))
                        {
                            managedMap.set( idx.options.name, idx );
                        }
                    }
                }
            }

            const managed = Array.from( managedMap.values());
            let existingIndexes: Document[] = [];

            if( typeof ( this.collection as any ).indexes === 'function' )
            {
                try
                {
                    existingIndexes = await this.collection.indexes( ...this._sessionArg( options?.session )) as Document[];
                }
                catch( e: any )
                {
                    if( e?.code !== 26 ){ throw e }
                }
            }

            const existingByName = new Map<string, Document>();

            for( const idx of existingIndexes )
            {
                if( typeof idx.name === 'string' )
                {
                    existingByName.set( idx.name, idx );
                }
            }

            const allManagedNames = new Set<string>( managed.map( m => m.options.name! ));

            if( siblingModels )
            {
                for( const sibling of siblingModels )
                {
                    for( const idx of sibling[GET_MANAGED_INDEXES]())
                    {
                        if( idx.options.name )
                        {
                            allManagedNames.add( idx.options.name );
                        }
                    }
                }
            }

            const stableJson = ( v: unknown ): string =>
            {
                if( v === undefined ){ return 'undefined' }

                if( v === null || typeof v !== 'object' ){ return JSON.stringify( v ) }

                if( Array.isArray( v )){ return '[' + v.map( stableJson ).join( ',' ) + ']' }

                const keys = Object.keys( v as Record<string, unknown> ).sort();

                return '{' + keys.map( k => JSON.stringify( k ) + ':' + stableJson(( v as Record<string, unknown> )[k])).join( ',' ) + '}';
            };

            const indexMatches = ( existing: Document, target: NormalizedModelIndex ): boolean =>
            {
                if( stableJson( existing.key ) !== stableJson( target.key )){ return false }

                if( Boolean( existing.unique ) !== Boolean( target.options.unique )){ return false }

                if( Boolean( existing.sparse ) !== Boolean( target.options.sparse )){ return false }

                if(( existing.expireAfterSeconds ?? undefined ) !== ( target.options.expireAfterSeconds ?? undefined )){ return false }

                if( stableJson( existing.partialFilterExpression ) !== stableJson( target.options.partialFilterExpression )){ return false }

                if( stableJson( existing.collation ) !== stableJson( target.options.collation )){ return false }

                if( stableJson( existing.weights ) !== stableJson( target.options.weights )){ return false }

                if(( existing.default_language ?? undefined ) !== ( target.options.default_language ?? undefined )){ return false }

                if( stableJson( existing.wildcardProjection ) !== stableJson( target.options.wildcardProjection )){ return false }

                return true;
            };

            if( options?.dropObsolete )
            {
                for( const existing of existingIndexes )
                {
                    const name = existing.name as string | undefined;

                    if( !name || name === '_id_' ){ continue }

                    const matchingManaged = managed.find( m => m.options.name === name );

                    if( !allManagedNames.has( name ) || ( matchingManaged && !indexMatches( existing, matchingManaged )))
                    {
                        if( !options?.dryRun )
                        {
                            await this.collection.dropIndex( name, ...this._sessionArg( options?.session ));
                        }

                        dropped.push( name );
                        existingByName.delete( name );
                    }
                }
            }

            for( const idx of managed )
            {
                const name = idx.options.name!;
                const existing = existingByName.get( name );

                if( existing && indexMatches( existing, idx ))
                {
                    unchanged.push( name );
                    continue;
                }

                if( !options?.dryRun )
                {
                    if( existing && !indexMatches( existing, idx ) && typeof ( this.collection as any ).dropIndex === 'function' )
                    {
                        await this.collection.dropIndex( name, ...this._sessionArg( options?.session ));
                        dropped.push( name );
                    }

                    const createOpts = options?.background !== undefined
                        ? { ...idx.options, background : options.background }
                        : idx.options;

                    if( typeof ( this.collection as any ).createIndex === 'function' )
                    {
                        await this.collection.createIndex( idx.key, this._withSession( createOpts, options?.session ));
                    }
                    else if( typeof ( this.collection as any ).createIndexes === 'function' )
                    {
                        await this.collection.createIndexes([{ key : idx.key, ...createOpts }], ...this._sessionArg( options?.session ));
                    }
                }

                created.push( name );
            }

            return {
                collection : this.collection.collectionName,
                created,
                dropped,
                unchanged,
                existing   : unchanged
            };
        });
    }

    protected _resolveJsonSchema( options?: ModelSyncValidatorOptions ): ResolvedModelJsonSchema | undefined
    {
        const overrideSchema = ( options as any )?.jsonSchema as Document | undefined;
        const resolved = overrideSchema
            ? {
                jsonSchema       : overrideSchema,
                validationLevel  : options?.validationLevel ?? 'strict',
                validationAction : options?.validationAction ?? 'error'
            }
            : resolveModelJsonSchema( this._jsonSchema, this._schema, options );
        const includeSiblings = Boolean(( options as any )?.includeSiblingModels ) && !this._prefix;

        if( !includeSiblings ){ return resolved }

        const siblingModels = ( this._models as any )?.getCollectionModels?.(
            this.collection.collectionName,
            ( this.collection as any )?.dbName
        ) as Set<AbstractBaseModel<any, any, any, any>> | undefined;

        if( !siblingModels || siblingModels.size === 0 ){ return resolved }

        const mergeSchemaProperties = ( target: Record<string, any>, source: Record<string, any> ): Record<string, any> =>
        {
            const out: Record<string, any> = { ...target };

            for( const [ k, v ] of Object.entries( source ))
            {
                const existing = out[k];

                if(
                    existing && typeof existing === 'object' && !Array.isArray( existing )
                    && v && typeof v === 'object' && !Array.isArray( v )
                )
                {
                    if( existing.properties && v.properties )
                    {
                        out[k] = { ...existing, properties : mergeSchemaProperties( existing.properties, v.properties ) };
                    }
                    else if( existing.items?.properties && v.items?.properties )
                    {
                        out[k] = {
                            ...existing,
                            items : { ...existing.items, properties : mergeSchemaProperties( existing.items.properties, v.items.properties ) }
                        };
                    }
                    else
                    {
                        out[k] = v;
                    }
                }
                else
                {
                    out[k] = v;
                }
            }

            return out;
        };

        let mergedProps: Record<string, any> = resolved?.jsonSchema?.properties ? { ...resolved.jsonSchema.properties } : {};
        let hasSiblingProps = false;

        for( const sibling of siblingModels )
        {
            if( sibling === ( this as any ) || !sibling._prefix ){ continue }

            const sibResolved = sibling._resolveJsonSchema({ ...options, includeSiblingModels : false } as any );

            if( sibResolved?.jsonSchema?.properties )
            {
                mergedProps = mergeSchemaProperties( mergedProps, sibResolved.jsonSchema.properties );
                hasSiblingProps = true;
            }
        }

        if( !hasSiblingProps ){ return resolved }

        if( resolved )
        {
            return {
                ...resolved,
                jsonSchema :
                {
                    ...resolved.jsonSchema,
                    properties : mergedProps
                }
            };
        }

        return {
            jsonSchema       : { bsonType : 'object', properties : mergedProps },
            validationLevel  : options?.validationLevel ?? 'strict',
            validationAction : options?.validationAction ?? 'error'
        };
    }

    async syncValidator( options?: ModelSyncValidatorOptions ): Promise<ModelSyncValidatorResult>
    {
        return this.runOperation( async() =>
        {
            const resolved = this._resolveJsonSchema( options );
            const dryRun = Boolean( options?.dryRun );

            if( !resolved )
            {
                return {
                    collection       : this.collection.collectionName,
                    applied          : false,
                    created          : false,
                    dryRun,
                    validationLevel  : options?.validationLevel ?? 'strict',
                    validationAction : options?.validationAction ?? 'error'
                };
            }

            if( dryRun )
            {
                return {
                    collection       : this.collection.collectionName,
                    applied          : false,
                    created          : false,
                    dryRun           : true,
                    jsonSchema       : resolved.jsonSchema,
                    validationLevel  : resolved.validationLevel,
                    validationAction : resolved.validationAction
                };
            }

            const db = this._resolveDb();

            if( !db || typeof db.command !== 'function' )
            {
                throw new ModelError( 'MODEL_DATABASE_UNAVAILABLE', this, 'Cannot resolve MongoDB Db instance for syncValidator()' );
            }

            const session = this._resolveSession( options?.session );
            const validatorSpec = { $jsonSchema : resolved.jsonSchema };

            try
            {
                await db.command(
                    {
                        collMod          : this.collection.collectionName,
                        validator        : validatorSpec,
                        validationLevel  : resolved.validationLevel,
                        validationAction : resolved.validationAction
                    },
                    ...( session ? [{ session }] : [])
                );

                return {
                    collection       : this.collection.collectionName,
                    applied          : true,
                    created          : false,
                    dryRun           : false,
                    jsonSchema       : resolved.jsonSchema,
                    validationLevel  : resolved.validationLevel,
                    validationAction : resolved.validationAction
                };
            }
            catch( e: any )
            {
                if( e?.code !== 26 && e?.codeName !== 'NamespaceNotFound' ){ throw e }

                if( typeof db.createCollection !== 'function' ){ throw e }

                await db.createCollection(
                    this.collection.collectionName,
                    this._withSession(
                        {
                            validator        : validatorSpec,
                            validationLevel  : resolved.validationLevel,
                            validationAction : resolved.validationAction
                        },
                        options?.session
                    )
                );

                return {
                    collection       : this.collection.collectionName,
                    applied          : true,
                    created          : true,
                    dryRun           : false,
                    jsonSchema       : resolved.jsonSchema,
                    validationLevel  : resolved.validationLevel,
                    validationAction : resolved.validationAction
                };
            }
        });
    }

    protected async _validateWrite<T>(
        data: T,
        operationOrMeta: ModelValidationOperation | { operation : 'create' | 'update', method : ModelMutationOperation, id? : unknown, ids? : unknown[], filter? : Document, parentID? : unknown },
        start: number = Date.now(),
        options?: { context? : Record<string, unknown>, traceID? : string },
        filter?: Document,
        smartFilter?: Record<string, unknown>,
        parentID?: unknown
    ): Promise<T>
    {
        const isMetaObj = typeof operationOrMeta !== 'string';
        const validationOp: ModelValidationOperation = isMetaObj ? operationOrMeta.operation : operationOrMeta;
        const logOp: ModelValidationOperation = isMetaObj ? ( operationOrMeta.method as ModelValidationOperation ) : operationOrMeta;
        const methodValidator = typeof this.validate === 'function'
            ? ( d: any, ctx: ModelValidationContext ) => this.validate!( d, ctx )
            : undefined;

        try
        {
            return await executeModelValidator( this, this._validator, methodValidator, data, validationOp );
        }
        catch( e )
        {
            this._emitError( e, logOp, Date.now() - start,
                {
                    filter,
                    smartFilter,
                    parentID,
                    context : options?.context,
                    traceID : options?.traceID
                });

            throw e;
        }
    }

    protected id( context?: ModelIdGeneratorContext ): DTO['id'] | Promise<DTO['id']>
    {
        return this._idConfig.generator({ attempt : context?.attempt ?? 0, model : this });
    }

    protected _resolveIdRetryOptions( options?: { maxRetries? : number, verifyUniqueness? : boolean }): { maxRetries : number, verifyUniqueness : boolean }
    {
        return {
            maxRetries       : options?.maxRetries !== undefined ? Math.max( 0, Math.floor( options.maxRetries )) : this._idConfig.maxRetries,
            verifyUniqueness : options?.verifyUniqueness ?? this._idConfig.verifyUniqueness
        };
    }

    protected async _tryGenerateUniqueId(
        usedIds: Set<string> | undefined,
        maxRetries: number,
        verifyUniqueness: boolean,
        session?: ClientSession
    ): Promise<{ id : DTO['id'], collided : boolean }>
    {
        let lastCandidate: DTO['id'] | undefined;

        for( let attempt = 0; attempt <= maxRetries; attempt++ )
        {
            const rawCandidate = await this.id({ attempt, model : this });
            const candidate = this.dtoID( rawCandidate ) as DTO['id'];
            const key = String( candidate );

            lastCandidate = candidate;

            if( usedIds?.has( key )){ continue }

            if( verifyUniqueness )
            {
                let alreadyExists: boolean;

                if( this._discriminator && this._idField === '_id' && typeof this.collection.aggregate === 'function' )
                {
                    const rows = await this.collection.aggregate(
                        [{ $match : { _id : this.dbeID( candidate ) } }, { $limit : 1 }, { $project : { _id : 1 } }],
                        this._withSession({}, session )
                    ).toArray();

                    alreadyExists = rows.length > 0;
                }
                else
                {
                    alreadyExists = await this.exists( candidate as any, { includeDeleted : true, access : false, session });
                }

                if( alreadyExists )
                {
                    usedIds?.add( key );

                    continue;
                }
            }

            usedIds?.add( key );

            return { id : candidate, collided : false };
        }

        return { id : lastCandidate as DTO['id'], collided : true };
    }

    protected async _generateUniqueId(
        usedIds: Set<string> | undefined,
        maxRetries: number,
        verifyUniqueness: boolean,
        session?: ClientSession
    ): Promise<DTO['id']>
    {
        const { id, collided } = await this._tryGenerateUniqueId( usedIds, maxRetries, verifyUniqueness, session );

        if( collided ){ throw new ModelIdCollisionError( this, id, maxRetries + 1 ) }

        return id;
    }

    async generateId( options?: { verifyUniqueness? : boolean, maxRetries? : number, session? : ClientSession }): Promise<DTO['id']>
    {
        const { maxRetries, verifyUniqueness } = this._resolveIdRetryOptions( options );

        return this._generateUniqueId( new Set<string>(), maxRetries, verifyUniqueness, options?.session );
    }

    idCollisionRisk( options?: ModelIdCollisionRiskOptions | number ): ModelIdCollisionRiskResult
    {
        if( options === undefined ){ return this._idConfig.risk }

        const opts: ModelIdCollisionRiskOptions = typeof options === 'number'
            ? { expectedCount : options }
            : options;

        const hasCustomShape = Boolean( opts.strategy || opts.length !== undefined || opts.alphabet || opts.alphabetSize !== undefined || opts.entropyBits !== undefined );

        return estimateIdCollisionRisk(
            {
                strategy      : opts.strategy ?? ( hasCustomShape ? undefined : this._idConfig.strategy ),
                length        : opts.length ?? ( hasCustomShape ? undefined : this._idConfig.risk.length ),
                alphabet      : opts.alphabet,
                alphabetSize  : opts.alphabetSize ?? ( hasCustomShape ? undefined : this._idConfig.risk.alphabetSize ),
                entropyBits   : opts.entropyBits ?? ( hasCustomShape ? undefined : this._idConfig.risk.entropyBits ),
                expectedCount : opts.expectedCount ?? this._idConfig.risk.expectedCount
            });
    }

    dbeID( id: any ): any
    {
        return id;
    }

    dtoID( dbeID: any ): DTO['id']
    {
        return dbeID as DTO['id'];
    }

    protected ensureOpen(): void
    {
        this._models.assertOpen();
    }

    protected trackOperation(): () => void
    {
        return this._models.trackOperation();
    }

    protected async runOperation<T>( operation: () => Promise<T> ): Promise<T>
    {
        const release = this.trackOperation();

        try
        {
            return await operation();
        }
        finally
        {
            release();
        }
    }

    protected abstract pipeline<K extends keyof Extensions['converters']>(
        options: any,
        conversion?: K,
        method?: string
    ): Promise<Document[]>;

    #emitCacheEntry(
        operation: 'hit' | 'miss' | 'set',
        key: string,
        dtoId: string,
        conversion: string | number | symbol,
        options: { context? : Record<string, unknown>, traceID? : string }
    ): void
    {
        this._emitCache( operation, () => (
            {
                key,
                ids        : [ dtoId ],
                conversion : String( conversion ),
                context    : options.context,
                traceID    : options.traceID
            }));
    }

    async get<K extends keyof Extensions['converters'] = 'dto'>(
        id: IdType,
        options?: GetOptions<K> | K
    ): Promise<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>;
    async get<K extends keyof Extensions['converters'] = 'dto'>(
        ids: Array<IdType>,
        conversion: K,
        filtered: true
    ): Promise<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>>;
    async get<K extends keyof Extensions['converters'] = 'dto'>(
        ids: Array<IdType>,
        options: GetManyOptions<K> & { filter : true }
    ): Promise<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>>;
    async get<K extends keyof Extensions['converters'] = 'dto'>(
        ids: Array<IdType>,
        optionsOrConversion?: GetManyOptions<K> | K,
        filtered?: boolean
    ): Promise<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>>;
    async get<K extends keyof Extensions['converters'] = 'dto'>(
        idOrIds: IdType | Array<IdType>,
        optionsOrConversion?: GetOptions<K> | GetManyOptions<K> | K,
        filtered?: boolean
    ): Promise<
        | Awaited<ReturnType<Extensions['converters'][K]['converter']>>
        | null
        | Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>
    >
    {
        if( Array.isArray( idOrIds ))
        {
            return this.getMany( idOrIds, normalizeGetManyOptions<K>( optionsOrConversion as GetManyOptions<K> | K, filtered ));
        }

        return this.runOperation( async(): Promise<any> =>
        {
            const options = normalizeGetOptions<K>( optionsOrConversion as GetOptions<K> | K );
            const conversion = ( options.as ?? 'dto' ) as K;
            const access = await this._access.resolveOrDeny({ operation : 'read', method : 'get', access : options.access });

            if( access.denied ){ return null }

            const session = this._resolveSession( options.session );
            const queryOptions = this.#extractQueryExecutionOptions( options );
            const baseScopeFilter = await this._resolveCacheScopeFilter( access.filter, 'read', 'get', options.access, Boolean( options.includeDeleted ));
            const baseScopeKey = baseScopeFilter ? objectHash( baseScopeFilter ) : undefined;
            const scopeKey = options.includeDeleted ? `${baseScopeKey ?? ''}|incDel` : baseScopeKey;
            let batchScopeKey = session ? `${scopeKey ?? ''}|${this.#sessionScopeToken( session )}` : scopeKey;

            if( queryOptions )
            {
                batchScopeKey = `${batchScopeKey ?? ''}|q:${objectHash( queryOptions )}`;
            }

            let dtoId: string | undefined;
            let cacheKey: string | undefined;

            if( this._cache && !session )
            {
                dtoId = String( this.dtoID( idOrIds ));
                cacheKey = buildCacheKey( String( conversion ), dtoId, scopeKey );
                const cached = this._cache.hasAsyncStore
                    ? await this._cache.getAsync<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>( cacheKey, [ dtoId ])
                    : this._cache.get<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>( cacheKey );

                if( cached !== undefined )
                {
                    this.#emitCacheEntry( 'hit', cacheKey, dtoId, conversion, options );

                    if( options.populate )
                    {
                        await this._hydrateRelations([ cached ], options.populate, options );
                    }

                    return cached;
                }

                this.#emitCacheEntry( 'miss', cacheKey, dtoId, conversion, options );
            }

            const benchmark = flowGet( 'benchmark' ) ? new Benchmark( this.constructor.name + ':get(' + String( conversion ) + ')' ) : undefined;
            const rawIds = Arr( idOrIds );
            const batchMetaEntry = this.#enqueueBatchMeta( conversion, options.access, batchScopeKey, rawIds,
                {
                    operation : 'get',
                    access    : options.access,
                    context   : options.context,
                    traceID   : options.traceID
                });

            let documents: Array<DBE | null>;

            try
            {
                documents = await this.#findAggregator.execute(
                    rawIds,
                    conversion,
                    { access : options.access, scopeKey : batchScopeKey, queryOptions, [RESOLVED_ACCESS] : access, [RESOLVED_SESSION] : session, [INCLUDE_DELETED] : options.includeDeleted }
                ) as unknown as Array<DBE | null>;
            }
            finally
            {
                this.#cleanupBatchMetaEntry( conversion, options.access, batchScopeKey, batchMetaEntry );
            }

            benchmark?.step( 'QUERY' );

            const entries = await convertDocuments( this._converters, documents, conversion );

            benchmark?.step( 'CONVERTER' );

            const result = ( entries[0] ?? null ) as Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null;

            if( this._cache && !session && cacheKey && dtoId !== undefined && result !== null )
            {
                if( this._cache.hasAsyncStore )
                {
                    await this._cache.setAsync( cacheKey, result, [ dtoId ]);
                }
                else
                {
                    this._cache.set( cacheKey, result, [ dtoId ]);
                }

                this.#emitCacheEntry( 'set', cacheKey, dtoId, conversion, options );
            }

            if( result !== null && options.populate )
            {
                await this._hydrateRelations([ result ], options.populate, options );
            }

            return result;
        });
    }

    async getMany<K extends keyof Extensions['converters'] = 'dto'>(
        ids: Array<IdType>,
        options: GetManyOptions<K> & { filter : true }
    ): Promise<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>>;
    async getMany<K extends keyof Extensions['converters'] = 'dto'>(
        ids: Array<IdType>,
        conversion: K,
        filtered: true
    ): Promise<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>>;
    async getMany<K extends keyof Extensions['converters'] = 'dto'>(
        ids: Array<IdType>,
        optionsOrConversion?: GetManyOptions<K> | K,
        filtered?: boolean
    ): Promise<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>>;
    async getMany<K extends keyof Extensions['converters'] = 'dto'>(
        ids: Array<IdType>,
        optionsOrConversion?: GetManyOptions<K> | K,
        filtered?: boolean
    ): Promise<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>>
    {
        return this.runOperation( async() =>
        {
            const options = normalizeGetManyOptions<K>( optionsOrConversion, filtered );
            const conversion = ( options.as ?? 'dto' ) as K;
            const access = await this._access.resolveOrDeny({ operation : 'read', method : 'getMany', access : options.access });

            if( access.denied ){ return options.filter ? [] : ids.map(() => null ) }

            const session = this._resolveSession( options.session );
            const queryOptions = this.#extractQueryExecutionOptions( options );
            const baseScopeFilter = await this._resolveCacheScopeFilter( access.filter, 'read', 'getMany', options.access, Boolean( options.includeDeleted ));
            const baseScopeKey = baseScopeFilter ? objectHash( baseScopeFilter ) : undefined;
            const scopeKey = options.includeDeleted ? `${baseScopeKey ?? ''}|incDel` : baseScopeKey;
            let batchScopeKey = session ? `${scopeKey ?? ''}|${this.#sessionScopeToken( session )}` : scopeKey;

            if( queryOptions )
            {
                batchScopeKey = `${batchScopeKey ?? ''}|q:${objectHash( queryOptions )}`;
            }

            const benchmark = flowGet( 'benchmark' ) ? new Benchmark( this.constructor.name + ':getMany(' + String( conversion ) + ')' ) : undefined;

            if( this._cache && !session )
            {
                const results: Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null> = new Array( ids.length ).fill( null );
                const missing: Array<{ index : number, id : any, dtoId : string, cacheKey : string }> = [];
                const observeCache = this._shouldObserve( 'cache' );

                if( ids.length > 0 )
                {
                    const lookupEntries: Array<{ index : number, id : any, dtoId : string, cacheKey : string }> = new Array( ids.length );
                    const batchGetReq: ModelCacheBatchGetEntry[] = new Array( ids.length );

                    for( let i = 0; i < ids.length; i++ )
                    {
                        const id = ids[i];
                        const dtoId = String( this.dtoID( id ));
                        const cacheKey = buildCacheKey( String( conversion ), dtoId, scopeKey );

                        lookupEntries[i] = { index : i, id, dtoId, cacheKey };
                        batchGetReq[i] = { key : cacheKey, ids : [ dtoId ] };
                    }

                    const cachedValues = this._cache.hasAsyncStore
                        ? await this._cache.getManyAsync<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>( batchGetReq )
                        : this._cache.getMany<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>( batchGetReq.map( e => e.key ));

                    for( let i = 0; i < lookupEntries.length; i++ )
                    {
                        const entry = lookupEntries[i];
                        const cached = cachedValues[i];

                        if( cached !== undefined )
                        {
                            results[i] = cached;

                            if( observeCache )
                            {
                                this.#emitCacheEntry( 'hit', entry.cacheKey, entry.dtoId, conversion, options );
                            }
                        }
                        else
                        {
                            if( observeCache )
                            {
                                this.#emitCacheEntry( 'miss', entry.cacheKey, entry.dtoId, conversion, options );
                            }

                            missing.push( entry );
                        }
                    }
                }

                if( missing.length > 0 )
                {
                    const missingIds = missing.map( m => m.id );
                    const batchMetaEntry = this.#enqueueBatchMeta( conversion, options.access, batchScopeKey, missingIds,
                        {
                            operation : 'getMany',
                            access    : options.access,
                            context   : options.context,
                            traceID   : options.traceID
                        });

                    let documents: Array<DBE | null>;

                    try
                    {
                        documents = await this.#findAggregator.execute(
                            missingIds,
                            conversion,
                            { access : options.access, scopeKey : batchScopeKey, queryOptions, [RESOLVED_ACCESS] : access, [RESOLVED_SESSION] : session, [INCLUDE_DELETED] : options.includeDeleted }
                        ) as unknown as Array<DBE | null>;
                    }
                    finally
                    {
                        this.#cleanupBatchMetaEntry( conversion, options.access, batchScopeKey, batchMetaEntry );
                    }

                    benchmark?.step( 'QUERY' );

                    const converted = await convertDocuments( this._converters, documents, conversion, false );

                    benchmark?.step( 'CONVERTER' );

                    const toCache: Array<ModelCacheBatchSetEntry<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>> = [];

                    for( let j = 0; j < missing.length; j++ )
                    {
                        const entry = ( converted[j] ?? null ) as Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null;
                        const target = missing[j];

                        results[target.index] = entry;

                        if( entry !== null )
                        {
                            toCache.push({ key : target.cacheKey, value : entry, ids : [ target.dtoId ] });
                        }
                    }

                    if( toCache.length > 0 )
                    {
                        if( this._cache.hasAsyncStore )
                        {
                            await this._cache.setManyAsync( toCache );
                        }
                        else
                        {
                            this._cache.setMany( toCache );
                        }

                        if( observeCache )
                        {
                            for( const cachedItem of toCache )
                            {
                                this.#emitCacheEntry( 'set', cachedItem.key, cachedItem.ids![0], conversion, options );
                            }
                        }
                    }
                }

                const finalCachedResults = options.filter ? results.filter( Boolean ) : results;

                if( options.populate )
                {
                    await this._hydrateRelations( finalCachedResults, options.populate, options );
                }

                return finalCachedResults;
            }

            const batchMetaEntry = this.#enqueueBatchMeta( conversion, options.access, batchScopeKey, ids,
                {
                    operation : 'getMany',
                    access    : options.access,
                    context   : options.context,
                    traceID   : options.traceID
                });

            let documents: Array<DBE | null>;

            try
            {
                documents = await this.#findAggregator.execute(
                    ids,
                    conversion,
                    { access : options.access, scopeKey : batchScopeKey, queryOptions, [RESOLVED_ACCESS] : access, [RESOLVED_SESSION] : session, [INCLUDE_DELETED] : options.includeDeleted }
                ) as unknown as Array<DBE | null>;
            }
            finally
            {
                this.#cleanupBatchMetaEntry( conversion, options.access, batchScopeKey, batchMetaEntry );
            }

            benchmark?.step( 'QUERY' );

            const entries = await convertDocuments( this._converters, documents, conversion, options.filter === true );

            benchmark?.step( 'CONVERTER' );

            if( options.populate )
            {
                await this._hydrateRelations( entries, options.populate, options );
            }

            return entries as Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>;
        });
    }

    protected _stripObservabilityOptions<T extends ModelQueryExecutionOptions & { context? : Record<string, unknown>, traceID? : string, session? : ClientSession, populate? : PopulateSpec }>( options: T ): Omit<T, 'context' | 'traceID' | 'session' | 'populate' | 'collation' | 'maxTimeMS' | 'hint' | 'readPreference'>
    {
        if(
            !options
            || (
                options.context === undefined
                && options.traceID === undefined
                && options.session === undefined
                && options.populate === undefined
                && options.collation === undefined
                && options.maxTimeMS === undefined
                && options.hint === undefined
                && options.readPreference === undefined
            )
        )
        {
            return ( options ?? {}) as Omit<T, 'context' | 'traceID' | 'session' | 'populate' | 'collation' | 'maxTimeMS' | 'hint' | 'readPreference'>;
        }

        const { context: _c, traceID: _t, session: _s, populate: _p, collation: _col, maxTimeMS: _mt, hint: _h, readPreference: _rp, ...rest } = options;

        return rest;
    }

    #extractSearchMetaKeys( options: any ): string[] | undefined
    {
        if( !options?.search && !options?.vectorSearch ){ return undefined }

        const keys: string[] = [];

        if( options.search )
        {
            if( options.search.includeScore )
            {
                keys.push( typeof options.search.includeScore === 'string' ? options.search.includeScore : 'searchScore' );
            }

            if( options.search.includeHighlights )
            {
                keys.push( typeof options.search.includeHighlights === 'string' ? options.search.includeHighlights : 'searchHighlights' );
            }

            if( options.search.includePaginationToken )
            {
                keys.push( typeof options.search.includePaginationToken === 'string' ? options.search.includePaginationToken : 'searchSequenceToken' );
            }
        }

        if( options.vectorSearch?.includeScore )
        {
            keys.push( typeof options.vectorSearch.includeScore === 'string' ? options.vectorSearch.includeScore : 'vectorScore' );
        }

        return keys.length > 0 ? keys : undefined;
    }

    protected async _executeList<K extends keyof Extensions['converters']>(
        pipeline: Document[],
        countPipeline: Document[] | undefined,
        options: any,
        sort: Document | undefined,
        conversion: K,
        benchmark?: Benchmark,
        includeCount?: boolean
    ): Promise<WithTotal<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>>>
    {
        const { context, traceID } = options;
        const effectiveCursor = normalizeCursorOption( options );
        const prev = effectiveCursor?.startsWith( 'prev:' );
        const aggOpts = this._buildAggregateOptions( options );
        const start = Date.now();
        let queryDuration = 0;
        let entries: Document[];
        let total: number | undefined;

        try
        {
            if( countPipeline )
            {
                [ entries, total ] = await Promise.all(
                    [
                        this.collection.aggregate( pipeline, aggOpts ).toArray().then( r =>
                        {
                            queryDuration = Date.now() - start;
                            this._logQuery( pipeline, queryDuration );

                            return r;
                        }),
                        this.collection.aggregate( countPipeline, aggOpts ).toArray().then( r =>
                        {
                            const duration = Date.now() - start;
                            this._logQuery( countPipeline, duration );
                            this._emitQuery( 'count', countPipeline, duration, () => (
                                {
                                    resultCount : r[0]?.count ?? 0,
                                    query       : this._buildListQueryContext( options, sort ),
                                    context,
                                    traceID
                                }));

                            return r[0]?.count ?? 0;
                        })
                    ]);
            }
            else
            {
                entries = await this.collection.aggregate( pipeline, aggOpts ).toArray();
                queryDuration = Date.now() - start;
                this._logQuery( pipeline, queryDuration );
            }
        }
        catch( e )
        {
            this._emitError( e, 'list', Date.now() - start, () => (
                {
                    filter      : options.filter,
                    smartFilter : options.smartFilter as Record<string, unknown>,
                    query       : this._buildListQueryContext( options, sort ),
                    context,
                    traceID
                }));

            throw e;
        }

        benchmark?.step( 'QUERY' );

        const orderedEntries = prev ? [ ...entries ].reverse() : entries;
        const convStart = Date.now();
        const len = orderedEntries.length;
        const rawItems = new Array( len );
        const cursorSecret = this._resolveCursorSecret();
        const cursorNullSafe = this._resolveCursorNullSafe( options?.cursorNullSafe );
        const searchMetaKeys = this.#extractSearchMetaKeys( options );
        const attachMeta = <T>( dto: T, dbe: Document ): T =>
        {
            if( searchMetaKeys && dto && typeof dto === 'object' )
            {
                for( const mk of searchMetaKeys )
                {
                    if( dbe[mk] !== undefined && ( dto as Record<string, unknown> )[mk] === undefined )
                    {
                        ( dto as Record<string, unknown> )[mk] = dbe[mk];
                    }
                }
            }

            return sort ? attachCursorToItem( dto, dbe, sort, cursorSecret, cursorNullSafe ) : dto;
        };
        let hasPromise = false;

        for( let i = 0; i < len; i++ )
        {
            const dbe = orderedEntries[i];
            const converted = this._converters.convert( dbe as DBE, conversion );

            if( converted instanceof Promise || ( typeof converted === 'object' && converted !== null && typeof ( converted as PromiseLike<unknown> ).then === 'function' ))
            {
                hasPromise = true;
                rawItems[i] = ( converted as Promise<any> ).then( dto => attachMeta( dto, dbe ));
            }
            else
            {
                rawItems[i] = attachMeta( converted, dbe );
            }
        }

        const items = ( hasPromise ? await Promise.all( rawItems ) : rawItems ) as Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>;
        const converterDuration = Date.now() - convStart;

        this._emitQuery( 'list', pipeline, queryDuration, () => (
            {
                converterDuration,
                resultCount : items.length,
                conversion  : String( conversion ),
                query       : this._buildListQueryContext( options, sort ),
                context,
                traceID
            }));

        benchmark?.step( 'CONVERTER' );

        if( options.populate )
        {
            await this._hydrateRelations( items, options.populate, options );
        }

        const first = orderedEntries[0];
        const last = orderedEntries[len - 1];
        const cursorOpts = cursorSecret !== undefined || cursorNullSafe !== undefined
            ? {
                ...( cursorSecret !== undefined ? { secret : cursorSecret } : {}),
                ...( cursorNullSafe !== undefined ? { nullSafe : cursorNullSafe } : {})
            }
            : undefined;
        const prevCursor = first && sort ? getCursor( first, sort, cursorOpts ) : undefined;
        const nextCursor = last && sort ? ( last === first ? prevCursor : getCursor( last, sort, cursorOpts )) : undefined;

        return attachListMetadata(
            items,
            ( includeCount ?? options.count ) ? total : undefined,
            sort
                ? {
                    prev : prevCursor,
                    next : nextCursor
                }
                : {}
        );
    }

    protected async *_executeStream<K extends keyof Extensions['converters']>(
        pipeline: Document[],
        options: any,
        sort: Document | undefined,
        conversion: K
    ): AsyncGenerator<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>
    {
        const { context, traceID } = options;
        const effectiveCursor = normalizeCursorOption( options );
        const prev = effectiveCursor?.startsWith( 'prev:' );
        const aggOpts = this._buildAggregateOptions( options );
        const start = Date.now();
        const emitStreamQuery = ( duration: number ) =>
        {
            this._emitQuery( 'stream', pipeline, duration, () => (
                {
                    conversion : String( conversion ),
                    query      : this._buildListQueryContext( options, sort ),
                    context,
                    traceID
                }));
        };

        try
        {
            const cursorDocs = this.collection.aggregate( pipeline, aggOpts );

            const searchMetaKeys = this.#extractSearchMetaKeys( options );
            const attachSearchMeta = <T>( dto: T, dbe: Document ): T =>
            {
                if( searchMetaKeys && dto && typeof dto === 'object' )
                {
                    for( const mk of searchMetaKeys )
                    {
                        if( dbe[mk] !== undefined && ( dto as Record<string, unknown> )[mk] === undefined )
                        {
                            ( dto as Record<string, unknown> )[mk] = dbe[mk];
                        }
                    }
                }

                return dto;
            };

            if( prev )
            {
                const entries = await cursorDocs.toArray();
                const duration = Date.now() - start;

                this._logQuery( pipeline, duration );
                emitStreamQuery( duration );

                const convertedItems: Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>>> = [];

                for( const dbe of entries.reverse())
                {
                    const converted = await this._converters.convert( dbe as DBE, conversion ) as Awaited<ReturnType<Extensions['converters'][K]['converter']>>;

                    convertedItems.push( attachSearchMeta( converted, dbe ));
                }

                if( options.populate && convertedItems.length > 0 )
                {
                    await this._hydrateRelations( convertedItems, options.populate, options );
                }

                for( const item of convertedItems )
                {
                    yield item;
                }

                return;
            }

            let emitted = false;

            for await( const dbe of cursorDocs )
            {
                if( !emitted )
                {
                    emitted = true;
                    const duration = Date.now() - start;

                    this._logQuery( pipeline, duration );
                    emitStreamQuery( duration );
                }

                const convertedItem = attachSearchMeta(
                    await this._converters.convert( dbe as DBE, conversion ) as Awaited<ReturnType<Extensions['converters'][K]['converter']>>,
                    dbe
                );

                if( options.populate && convertedItem !== null && convertedItem !== undefined )
                {
                    await this._hydrateRelations([ convertedItem ], options.populate, options );
                }

                yield convertedItem;
            }

            if( !emitted )
            {
                emitStreamQuery( Date.now() - start );
            }
        }
        catch( e )
        {
            if( !( e instanceof ModelConverterError ))
            {
                this._emitError( e, 'stream', Date.now() - start, () => (
                    {
                        filter      : options.filter,
                        smartFilter : options.smartFilter as Record<string, unknown>,
                        query       : this._buildListQueryContext( options, sort ),
                        context,
                        traceID
                    }));
            }

            throw e;
        }
    }

    async list<K extends keyof Extensions['converters']>(
        options: ListOpts = {} as ListOpts,
        conversion: K = 'dto' as K
    ): Promise<WithTotal<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>>>
    {
        return this.runOperation( async() =>
        {
            const opts = ( options ?? {}) as any;
            const bsonInput = this._stripObservabilityOptions( opts );
            const { projection: convProjection } = this.converters[conversion];
            const benchmark = flowGet( 'benchmark' ) ? new Benchmark( this.constructor.name + ':list(' + String( conversion ) + ')' ) : undefined;
            const access = await this._access.resolveOrDeny({ operation : 'read', method : 'list', access : opts.access });

            if( access.denied ){ return attachListMetadata([], opts.count ? 0 : undefined, {}) }

            const resolvedList = bsonInput;
            const effectiveCursor = normalizeCursorOption( resolvedList );
            const cursorNullSafe = this._resolveCursorNullSafe( resolvedList.cursorNullSafe );
            const isSearchQuery = Boolean( resolvedList.search || resolvedList.vectorSearch );
            const hasPipelineSort = Boolean( Array.isArray( resolvedList.pipeline ) && resolvedList.pipeline.some(( stage: any ) => stage && typeof stage === 'object' && '$sort' in stage ));
            const { sort: rawSort, projection: explicitProjection, countLimit, cursor: _cursor, after: _after, before: _before, count: _count, ...countRest } = resolvedList;
            const sort = (( isSearchQuery || hasPipelineSort ) && !rawSort && !effectiveCursor )
                ? undefined
                : ( !(( rawSort ?? { [this._idField] : 1 })[this._idField])
                    ? { ...( rawSort ?? {}), [this._idField] : 1 }
                    : ( rawSort ?? { [this._idField] : 1 }));
            const projection = explicitProjection !== undefined
                ? ( explicitProjection === false ? undefined : ( sort ? mergeSortIntoInclusionProjection( explicitProjection as Document | undefined, sort ) : explicitProjection as Document | undefined ))
                : ( sort ? mergeSortIntoInclusionProjection( convProjection as Document | undefined, sort ) : convProjection as Document | undefined );

            const resolvedAccess = { denied : false, filter : access.filter };
            const pipelineStart = Date.now();
            let pipeline: Document[];
            let countPipeline: Document[] | undefined;

            try
            {
                if( resolvedList.count )
                {
                    const hasPipelineRef = Boolean( resolvedList.pipeline?.length || ( resolvedList.smartFilter && typeof resolvedList.smartFilter === 'object' ));

                    [ pipeline, countPipeline ] = await Promise.all(
                        [
                            this.pipeline(
                                {
                                    ...resolvedList,
                                    cursor            : effectiveCursor,
                                    cursorNullSafe,
                                    sort,
                                    projection,
                                    [RESOLVED_ACCESS] : resolvedAccess
                                } as any,
                                conversion,
                                'list'
                            ),
                            this.pipeline(
                                {
                                    ...countRest,
                                    ...( this._idField === '_id' && !hasPipelineRef ? { computedProperties : undefined } : {}),
                                    sort,
                                    projection,
                                    [RESOLVED_ACCESS] : resolvedAccess
                                } as any,
                                conversion,
                                'listCount'
                            ).then( p => this._pipelineBuilder.buildCountPipeline( p, countLimit ))
                        ]);
                }
                else
                {
                    pipeline = await this.pipeline(
                        {
                            ...resolvedList,
                            cursor            : effectiveCursor,
                            cursorNullSafe,
                            sort,
                            projection,
                            [RESOLVED_ACCESS] : resolvedAccess
                        } as any,
                        conversion,
                        'list'
                    );
                }
            }
            catch( e )
            {
                const err = e instanceof ModelCursorError ? e.withModel( this ) : e;

                this._emitError( err, 'list', Date.now() - pipelineStart, () => (
                    {
                        filter      : opts.filter,
                        smartFilter : opts.smartFilter as Record<string, unknown>,
                        query       : this._buildListQueryContext( opts, sort ),
                        context     : opts.context,
                        traceID     : opts.traceID
                    }));

                throw err;
            }

            pipeline = this._optimizePipeline( pipeline );

            if( countPipeline )
            {
                countPipeline = this._optimizePipeline( countPipeline );
            }

            if( flowGet( 'log' ))
            {
                DUMP( pipeline );

                if( countPipeline )
                {
                    DUMP( countPipeline );
                }
            }

            return this._executeList( pipeline, countPipeline, opts, sort, conversion, benchmark, Boolean( resolvedList.count ));
        });
    }

    async *stream<K extends keyof Extensions['converters']>(
        options: StreamOpts = {} as StreamOpts,
        conversion: K = 'dto' as K
    ): AsyncGenerator<Awaited<ReturnType<Extensions['converters'][K]['converter']>>>
    {
        const release = this.trackOperation();

        try
        {
            const opts = ( options ?? {}) as any;
            const bsonInput = this._stripObservabilityOptions( opts );
            const { projection: convProjection } = this.converters[conversion];
            const access = await this._access.resolveOrDeny({ operation : 'read', method : 'stream', access : opts.access });

            if( access.denied ){ return }

            const resolvedList = resolveBSONObject( bsonInput );
            const effectiveCursor = normalizeCursorOption( resolvedList );
            const cursorNullSafe = this._resolveCursorNullSafe( resolvedList.cursorNullSafe );
            const isSearchQuery = Boolean( resolvedList.search || resolvedList.vectorSearch );
            const hasPipelineSort = Boolean( Array.isArray( resolvedList.pipeline ) && resolvedList.pipeline.some(( stage: any ) => stage && typeof stage === 'object' && '$sort' in stage ));
            const { sort: rawSort, projection: explicitProjection } = resolvedList;
            const sort = (( isSearchQuery || hasPipelineSort ) && !rawSort && !effectiveCursor )
                ? undefined
                : ( !(( rawSort ?? { [this._idField] : 1 })[this._idField])
                    ? { ...( rawSort ?? {}), [this._idField] : 1 }
                    : ( rawSort ?? { [this._idField] : 1 }));
            const projection = explicitProjection !== undefined
                ? ( explicitProjection === false ? undefined : ( sort ? mergeSortIntoInclusionProjection( explicitProjection as Document | undefined, sort ) : explicitProjection as Document | undefined ))
                : ( sort ? mergeSortIntoInclusionProjection( convProjection as Document | undefined, sort ) : convProjection as Document | undefined );
            const pipelineStart = Date.now();

            let pipeline: Document[];

            try
            {
                pipeline = await this.pipeline(
                    {
                        ...resolvedList,
                        cursor            : effectiveCursor,
                        cursorNullSafe,
                        sort,
                        projection,
                        [RESOLVED_ACCESS] : { denied : false, filter : access.filter }
                    } as any,
                    conversion,
                    'stream'
                );
            }
            catch( e )
            {
                const err = e instanceof ModelCursorError ? e.withModel( this ) : e;

                this._emitError( err, 'stream', Date.now() - pipelineStart, () => (
                    {
                        filter      : opts.filter,
                        smartFilter : opts.smartFilter as Record<string, unknown>,
                        query       : this._buildListQueryContext( opts, sort ),
                        context     : opts.context,
                        traceID     : opts.traceID
                    }));

                throw err;
            }

            pipeline = this._optimizePipeline( pipeline );

            if( flowGet( 'log' ))
            {
                DUMP( pipeline );
            }

            yield* this._executeStream( pipeline, opts, sort, conversion );
        }
        finally
        {
            release();
        }
    }

    protected _buildListQueryContext( options: any, sort?: Document ): ModelQueryContext
    {
        const query: ModelQueryContext = {};
        const effectiveCursor = normalizeCursorOption( options );

        if( options?.filter !== undefined )
        {
            query.filter = options.filter;
        }

        if( options?.smartFilter !== undefined )
        {
            query.smartFilter = options.smartFilter as Record<string, unknown>;
        }

        if( Array.isArray( options?.computedProperties ))
        {
            query.computedProperties = options.computedProperties;
        }
        else if( options?.computedProperties && typeof options.computedProperties === 'object' )
        {
            query.computedProperties = Object.keys( options.computedProperties );
        }

        if( sort !== undefined )
        {
            query.sort = sort as Record<string, 1 | -1>;
        }

        if( options?.limit !== undefined )
        {
            query.limit = options.limit;
        }

        if( options?.skip !== undefined )
        {
            query.skip = options.skip;
        }

        if( effectiveCursor !== undefined )
        {
            query.cursor = effectiveCursor;
        }

        if( options?.access !== undefined )
        {
            query.access = options.access;
        }

        return query;
    }

    #buildFindQueryContext( options: any, sort?: FindOptions['sort']): ModelQueryContext | undefined
    {
        const query = this._buildListQueryContext( options, sort as Document | undefined );

        return isSet( query ) ? query : undefined;
    }

    #buildAggregateQueryContext( options: any ): ModelQueryContext | undefined
    {
        if( !options ){ return undefined }

        const query = this._buildListQueryContext( options, options.sort );

        return isSet( query ) ? query : undefined;
    }

    #buildExistsQueryContext( idOrFilter: unknown, isPrimitiveId: boolean, findOptions: any ): ModelQueryContext
    {
        return {
            ids         : isPrimitiveId ? [ this.dtoID( idOrFilter ) ] : undefined,
            filter      : findOptions.filter,
            smartFilter : findOptions.smartFilter,
            access      : findOptions.access
        };
    }

    async find<K extends keyof Extensions['converters']>(
        options: FindOpts,
        conversion: K = 'dto' as K,
        sort?: FindOptions['sort']
    ): Promise<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>
    {
        return this.runOperation( async() =>
        {
            const opts = options as any;
            const access = await this._access.resolveOrDeny({ operation : 'read', method : 'find', access : opts.access });

            if( access.denied ){ return null }

            const { projection: convProjection } = this.converters[conversion];
            const benchmark = flowGet( 'benchmark' ) ? new Benchmark( this.constructor.name + ':find(' + String( conversion ) + ')' ) : undefined;
            const effectiveCursor = normalizeCursorOption( opts );
            let effectiveSort: any = sort;

            if( effectiveCursor !== undefined )
            {
                effectiveSort = effectiveSort ? { ...( effectiveSort as Record<string, any> ) } : { [this._idField] : 1 };

                if( !effectiveSort[this._idField])
                {
                    effectiveSort[this._idField] = 1;
                }
            }

            const projection = effectiveSort && typeof effectiveSort === 'object' && !Array.isArray( effectiveSort )
                ? mergeSortIntoInclusionProjection( convProjection as Document | undefined, effectiveSort )
                : (( convProjection as unknown ) === false ? undefined : convProjection );

            const pipelineStart = Date.now();
            let pipeline: Document[];

            try
            {
                pipeline = await this.pipeline(
                    {
                        filter            : opts.filter,
                        smartFilter       : opts.smartFilter,
                        projection,
                        sort              : effectiveSort,
                        ...( effectiveCursor !== undefined ? { cursor : effectiveCursor } : {}),
                        cursorNullSafe    : this._resolveCursorNullSafe( opts.cursorNullSafe ),
                        limit             : 1,
                        access            : opts.access,
                        includeDeleted    : opts.includeDeleted,
                        [RESOLVED_ACCESS] : access,
                        [INCLUDE_DELETED] : opts.includeDeleted
                    }, conversion, 'find' );
            }
            catch( e )
            {
                const err = e instanceof ModelCursorError ? e.withModel( this ) : e;

                this._emitError( err, 'find', Date.now() - pipelineStart, () => (
                    {
                        filter      : opts.filter,
                        smartFilter : opts.smartFilter,
                        query       : this.#buildFindQueryContext( opts, effectiveSort ),
                        context     : opts.context,
                        traceID     : opts.traceID
                    }));

                throw err;
            }

            pipeline = this._optimizePipeline( pipeline );

            if( flowGet( 'log' ))
            {
                DUMP( pipeline );
            }

            const start = Date.now();
            let dbe: DBE | undefined;

            try
            {
                dbe = ( await this.collection.aggregate( pipeline, this._buildAggregateOptions( opts )).toArray())[0] as DBE | undefined;
            }
            catch( e )
            {
                this._emitError( e, 'find', Date.now() - start, () => (
                    {
                        filter      : opts.filter,
                        smartFilter : opts.smartFilter,
                        query       : this.#buildFindQueryContext( opts, effectiveSort ),
                        context     : opts.context,
                        traceID     : opts.traceID
                    }));

                throw e;
            }

            const duration = Date.now() - start;

            this._logQuery( pipeline, duration );

            benchmark?.step( 'QUERY' );

            const convStart = Date.now();
            const data = dbe ? await this._converters.convert( dbe, conversion ) as Awaited<ReturnType<Extensions['converters'][K]['converter']>> : null;
            const converterDuration = Date.now() - convStart;

            this._emitQuery( 'find', pipeline, duration, () => (
                {
                    converterDuration,
                    resultCount : data ? 1 : 0,
                    conversion  : String( conversion ),
                    query       : this.#buildFindQueryContext( opts, effectiveSort ),
                    context     : opts.context,
                    traceID     : opts.traceID
                }));

            benchmark?.step( 'CONVERTER' );

            if( data && opts.populate )
            {
                await this._hydrateRelations([ data ], opts.populate, opts );
            }

            return data;
        }) as Promise<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>;
    }

    async #executeAggregate<T>(
        pipeline: Document[],
        options: any,
        operation: 'aggregate' | 'count'
    ): Promise<T[]>
    {
        return this.runOperation( async() =>
        {
            const { context, traceID, session, collation, maxTimeMS, hint, readPreference, ...pipelineOptions } = ( options ?? {}) as Record<string, any>;
            const access = await this._access.resolveOrDeny({ operation : 'read', method : operation, access : pipelineOptions.access });

            if( access.denied ){ return [] }

            const effectiveCursor = normalizeCursorOption( pipelineOptions );
            const normalizedPipelineOpts = effectiveCursor !== undefined
                ? { ...pipelineOptions, cursor : effectiveCursor }
                : pipelineOptions;
            let aggregationPipeline: Document[];

            if( isSet( normalizedPipelineOpts ))
            {
                aggregationPipeline = [ ...await this.pipeline({ ...normalizedPipelineOpts, [RESOLVED_ACCESS] : access, [INCLUDE_DELETED] : normalizedPipelineOpts.includeDeleted }, 'dbe' as any, operation ), ...( resolveBSONObject( pipeline ) as Document[]) ];
            }
            else if( this._idField === '_id' )
            {
                const effectiveAccessFilter = combineMongoFilters( access.filter, this._baseScopeFilter( normalizedPipelineOpts.includeDeleted ));

                aggregationPipeline = effectiveAccessFilter
                    ? [{ $match : effectiveAccessFilter }, ...( resolveBSONObject( pipeline ) as Document[])]
                    : resolveBSONObject( pipeline ) as Document[];
            }
            else
            {
                aggregationPipeline = [ ...await this.pipeline({ [RESOLVED_ACCESS] : access, [INCLUDE_DELETED] : normalizedPipelineOpts.includeDeleted }, 'dbe' as any, operation ), ...( resolveBSONObject( pipeline ) as Document[]) ];
            }

            aggregationPipeline = this._optimizePipeline( aggregationPipeline );

            if( flowGet( 'log' ))
            {
                DUMP( aggregationPipeline );
            }

            const start = Date.now();
            let res: T[];

            try
            {
                res = await this.collection.aggregate(
                    aggregationPipeline,
                    this._buildAggregateOptions({ session, collation, maxTimeMS, hint, readPreference })
                ).toArray() as T[];
            }
            catch( e )
            {
                this._emitError( e, operation, Date.now() - start, () => (
                    {
                        filter      : pipelineOptions.filter,
                        smartFilter : pipelineOptions.smartFilter,
                        query       : this.#buildAggregateQueryContext( pipelineOptions ),
                        context,
                        traceID
                    }));

                throw e;
            }

            const duration = Date.now() - start;

            this._logQuery( aggregationPipeline, duration );

            const resultCount = operation === 'count'
                ? (( res[0] as { count? : number } | undefined )?.count ?? 0 )
                : res.length;

            this._emitQuery( operation, aggregationPipeline, duration, () => (
                {
                    resultCount,
                    query : this.#buildAggregateQueryContext( pipelineOptions ),
                    context,
                    traceID
                }));

            return res;
        });
    }

    async aggregate<T>(
        pipeline: Document[],
        options?: AggregateOpts
    ): Promise<T[]>
    {
        return this.#executeAggregate<T>( pipeline, options, 'aggregate' );
    }

    async count(
        options?: AggregateOpts
    ): Promise<number>;
    async count(
        pipeline: Document[],
        options?: AggregateOpts
    ): Promise<number>;
    async count(
        pipelineOrOptions?: Document[] | AggregateOpts,
        options?: AggregateOpts
    ): Promise<number>
    {
        if( Array.isArray( pipelineOrOptions ))
        {
            const countPipeline = [ ...pipelineOrOptions, { $count : 'count' }];

            return this.#executeAggregate<{ count : number }>( countPipeline, options, 'count' ).then( r => r[0]?.count ?? 0 );
        }

        return this.#executeAggregate<{ count : number }>([{ $count : 'count' }], pipelineOrOptions, 'count' ).then( r => r[0]?.count ?? 0 );
    }

    async exists(
        idOrFilter?: ExistsInput,
        options?: ModelExistsOptions
    ): Promise<boolean>
    {
        return this.runOperation( async() =>
        {
            const findOptions = normalizeExistsOptions<any, any>(
                idOrFilter,
                this._idField,
                id => this.dbeID( id ),
                options
            );

            const access = await this._access.resolveOrDeny({ operation : 'read', method : 'exists', access : findOptions.access });

            if( access.denied ){ return false }

            let pipeline = await this.pipeline(
                {
                    filter            : findOptions.filter,
                    smartFilter       : findOptions.smartFilter as any,
                    projection        : { [this._idField] : 1 },
                    limit             : 1,
                    access            : findOptions.access,
                    includeDeleted    : findOptions.includeDeleted,
                    [RESOLVED_ACCESS] : access,
                    [INCLUDE_DELETED] : findOptions.includeDeleted
                }, 'dbe' as any, 'exists' );

            pipeline = this._optimizePipeline( pipeline );

            const start = Date.now();
            let res: Document[];

            try
            {
                res = await this.collection.aggregate( pipeline, this._buildAggregateOptions( findOptions )).toArray();
            }
            catch( e )
            {
                this._emitError( e, 'exists', Date.now() - start, () => (
                    {
                        filter      : findOptions.filter,
                        smartFilter : findOptions.smartFilter,
                        query       : this.#buildExistsQueryContext( idOrFilter, Boolean( findOptions.isPrimitiveId ), findOptions ),
                        context     : findOptions.context,
                        traceID     : findOptions.traceID
                    }));

                throw e;
            }

            const duration = Date.now() - start;

            this._emitQuery( 'exists', pipeline, duration, () => (
                {
                    resultCount : res.length,
                    query       : this.#buildExistsQueryContext( idOrFilter, Boolean( findOptions.isPrimitiveId ), findOptions ),
                    context     : findOptions.context,
                    traceID     : findOptions.traceID
                }));

            return res.length > 0;
        });
    }

    async distinct<T = any>(
        field: string,
        filterOrOptions?: Filter<AccessFilterDoc> | ModelDistinctOptions<AccessFilterDoc, Record<string, any>>,
        options?: ModelDistinctOptions<AccessFilterDoc, Record<string, any>>
    ): Promise<T[]>
    {
        return this.runOperation( async() =>
        {
            const distinctOptions = filterOrOptions === undefined
                ? ( options ?? {})
                : normalizeFindMatch<any, any>( filterOrOptions as any, options as any );

            const access = await this._access.resolveOrDeny({ operation : 'read', method : 'distinct', access : distinctOptions.access });

            if( access.denied ){ return [] }

            const basePipeline = await this.pipeline(
                {
                    filter            : distinctOptions.filter,
                    smartFilter       : distinctOptions.smartFilter as any,
                    access            : distinctOptions.access,
                    includeDeleted    : distinctOptions.includeDeleted,
                    [RESOLVED_ACCESS] : access,
                    [INCLUDE_DELETED] : distinctOptions.includeDeleted
                } as any, 'dbe' as any, 'distinct' );

            const pipeline = this._optimizePipeline([ ...basePipeline, { $group : { _id : `$${field}` } }]);
            const start = Date.now();
            let res: Document[];

            try
            {
                res = await this.collection.aggregate( pipeline, this._buildAggregateOptions( distinctOptions )).toArray();
            }
            catch( e )
            {
                this._emitError( e, 'distinct', Date.now() - start, () => (
                    {
                        filter      : distinctOptions.filter,
                        smartFilter : distinctOptions.smartFilter as Record<string, unknown>,
                        query       : this.#buildFindQueryContext( distinctOptions ),
                        context     : distinctOptions.context,
                        traceID     : distinctOptions.traceID
                    }));

                throw e;
            }

            const duration = Date.now() - start;
            const values = res
                .filter( r => r && r._id !== undefined && r._id !== null )
                .flatMap( r => Array.isArray( r._id ) ? r._id : [ r._id ]) as T[];
            const seen = new Set<string>();
            const uniqueValues: T[] = [];

            for( const v of values )
            {
                let key: string;

                if( isLibraryObjectId( v ) || isForeignObjectIdLike( v ))
                {
                    key = `oid:${String( v )}`;
                }
                else if( v instanceof Date )
                {
                    key = `date:${v.getTime()}`;
                }
                else if( typeof v === 'object' && v !== null )
                {
                    key = `obj:${objectHash( v )}`;
                }
                else
                {
                    key = `${typeof v}:${String( v )}`;
                }

                if( !seen.has( key ))
                {
                    seen.add( key );
                    uniqueValues.push( v );
                }
            }

            this._emitQuery( 'distinct', pipeline, duration, () => (
                {
                    resultCount : uniqueValues.length,
                    query       : this.#buildFindQueryContext( distinctOptions ),
                    context     : distinctOptions.context,
                    traceID     : distinctOptions.traceID
                }));

            return uniqueValues;
        });
    }

    async explain(
        optionsOrPipeline: ListOpts | Document[] = {} as ListOpts,
        verbosity: ModelExplainVerbosity = 'executionStats'
    ): Promise<ModelExplainResult>
    {
        return this.runOperation( async() =>
        {
            let pipeline: Document[];
            let session: ClientSession | undefined;

            if( Array.isArray( optionsOrPipeline ))
            {
                const access = await this._access.resolveOrDeny({ operation : 'read', method : 'explain' });

                if( access.denied ){ throw new ModelAccessDeniedError( this ) }

                pipeline = this._optimizePipeline([
                    ...await this.pipeline({ [RESOLVED_ACCESS] : access }, 'dbe' as any, 'explain' ),
                    ...( resolveBSONObject( optionsOrPipeline ) as Document[])
                ]);
            }
            else
            {
                const opts = ( optionsOrPipeline ?? {}) as any;
                session = opts.session;
                const bsonInput = this._stripObservabilityOptions( opts );
                const { projection: convProjection } = this.converters['dto'];
                const access = await this._access.resolveOrDeny({ operation : 'read', method : 'explain', access : opts.access });

                if( access.denied ){ throw new ModelAccessDeniedError( this ) }

                const resolvedList = resolveBSONObject( bsonInput );
                const effectiveCursor = normalizeCursorOption( resolvedList );
                const cursorNullSafe = this._resolveCursorNullSafe( resolvedList.cursorNullSafe );
                const { sort: rawSort = { [this._idField] : 1 }, projection: explicitProjection } = resolvedList;
                const sort = !rawSort[this._idField] ? { ...rawSort, [this._idField] : 1 } : rawSort;
                const projection = explicitProjection !== undefined
                    ? ( explicitProjection === false ? undefined : mergeSortIntoInclusionProjection( explicitProjection as Document | undefined, sort ))
                    : mergeSortIntoInclusionProjection( convProjection as Document | undefined, sort );

                pipeline = await this.pipeline(
                    {
                        ...resolvedList,
                        cursor            : effectiveCursor,
                        cursorNullSafe,
                        sort,
                        projection,
                        [RESOLVED_ACCESS] : access,
                        [INCLUDE_DELETED] : opts.includeDeleted
                    } as any, 'dto' as any, 'explain' );

                pipeline = this._optimizePipeline( pipeline );
            }

            const aggOpts = this._buildAggregateOptions( Array.isArray( optionsOrPipeline ) ? { session } : ( optionsOrPipeline as any ));
            const cursor = this.collection.aggregate( pipeline, aggOpts ) as any;
            const db = this._resolveDb();
            const raw: Document = ( await cursor?.explain?.( verbosity ))
                ?? ( await db?.command?.({ explain : { aggregate : this.collection.collectionName, pipeline, cursor : {} }, verbosity }))
                ?? { stages : pipeline };

            return extractExplainSummary( this._collectionLabel, pipeline, raw );
        });
    }

    watch<K extends keyof Extensions['converters'] = 'dto'>(
        options?: ModelWatchOptions<K>
    ): ModelChangeStream<DBE, Awaited<ReturnType<Extensions['converters'][K]['converter']>>, IdType>
    {
        type DTOOut = Awaited<ReturnType<Extensions['converters'][K]['converter']>>;
        type EventOut = ModelChangeEvent<DBE, DTOOut, IdType>;

        const watchPipeline: Document[] = [];

        if( options?.operations?.length )
        {
            watchPipeline.push({ $match : { operationType : { $in : options.operations } } });
        }

        if( options?.filter )
        {
            watchPipeline.push({ $match : options.filter });
        }

        if( options?.pipeline?.length )
        {
            watchPipeline.push( ...options.pipeline );
        }

        const watchOpts: Record<string, any> = {};

        for( const key of [ 'fullDocument', 'resumeAfter', 'startAfter', 'batchSize', 'maxAwaitTimeMS' ] as const )
        {
            if( options?.[key] !== undefined )
            {
                watchOpts[key] = options[key];
            }
        }

        const rawWatch = ( this.collection as any ).watch?.(
            watchPipeline,
            ...( Object.keys( watchOpts ).length > 0 ? [ watchOpts ] : [])
        );

        const { stream, emitChange, emitError, isClosed } = createChangeStreamController<EventOut>( async() =>
        {
            await rawWatch?.close?.();
        });

        const handleRawChange = async( rawChange: Document ): Promise<void> =>
        {
            if( isClosed() || !rawChange ){ return }

            const operationType = ( rawChange.operationType ?? 'update' ) as ModelChangeOperationType;

            if( this._prefix && operationType === 'update' && rawChange.updateDescription )
            {
                const updatedKeys = Object.keys( rawChange.updateDescription.updatedFields ?? {});
                const removedKeys = Array.isArray( rawChange.updateDescription.removedFields )
                    ? rawChange.updateDescription.removedFields as string[]
                    : [];
                const truncatedKeys = Array.isArray( rawChange.updateDescription.truncatedArrays )
                    ? ( rawChange.updateDescription.truncatedArrays as Array<{ field? : string }> ).map( t => t?.field ).filter(( f ): f is string => Boolean( f ))
                    : [];
                const changedPaths = [ ...updatedKeys, ...removedKeys, ...truncatedKeys ];

                if( changedPaths.length > 0 )
                {
                    const prefix = this._prefix;
                    const matchesPrefix = changedPaths.some( p =>
                    {
                        const norm = p.split( '.' ).filter( seg => !/^\d+$/.test( seg )).join( '.' );

                        return norm === prefix || norm.startsWith( `${prefix}.` ) || prefix.startsWith( `${norm}.` );
                    });

                    if( !matchesPrefix ){ return }
                }
            }

            if(
                this._discriminator
                && ( !rawChange.fullDocument || rawChange.fullDocument[this._discriminator.field] !== this._discriminator.value )
            )
            {
                return;
            }

            const rawId = rawChange.documentKey?._id ?? rawChange.fullDocument?._id;
            const dtoId = rawId !== undefined ? ( this.dtoID( rawId ) as unknown as IdType ) : undefined;

            if( options?.invalidateCache !== false )
            {
                if( this._idField === '_id' && rawId !== undefined )
                {
                    this._invalidateCache([ rawId ], true, true );
                }
                else
                {
                    this._clearCache( true, true );
                }
            }

            let dto: DTOOut | null | undefined = undefined;

            if( options?.convert !== false && rawChange.fullDocument && this._idField === '_id' )
            {
                const conversion = ( options?.as ?? 'dto' ) as K;
                dto = await this._converters.convert( rawChange.fullDocument as DBE, conversion ) as DTOOut;
            }

            const event: EventOut =
            {
                operationType,
                collection        : this._collectionLabel,
                model             : this.constructor.name,
                id                : dtoId,
                documentKey       : rawChange.documentKey,
                fullDocument      : rawChange.fullDocument as DBE | undefined,
                dto,
                updateDescription : rawChange.updateDescription,
                resumeToken       : rawChange._id as Record<string, unknown> | undefined,
                raw               : rawChange
            };

            await Promise.resolve( options?.onChange?.( event )).catch(() => {});
            emitChange( event );
        };

        const handleRawError = ( err: unknown ): void =>
        {
            if( isClosed()){ return }

            const normalizedErr = err instanceof Error ? err : new Error( String( err ));

            options?.onError?.( normalizedErr );
            emitError( normalizedErr );
        };

        if( typeof rawWatch?.on === 'function' )
        {
            let chain: Promise<void> = Promise.resolve();

            rawWatch.on( 'change', ( doc: Document ) =>
            {
                chain = chain.then(() => handleRawChange( doc )).catch( handleRawError );
            });

            rawWatch.on( 'error', handleRawError );
        }
        else if( typeof rawWatch?.[Symbol.asyncIterator] === 'function' )
        {
            void ( async() =>
            {
                try
                {
                    for await( const doc of rawWatch )
                    {
                        if( isClosed()){ break }

                        await handleRawChange( doc );
                    }
                }
                catch( err )
                {
                    handleRawError( err );
                }
            })();
        }

        return stream;
    }

    async withRetry<T>(
        fn: ( attempt: number ) => Promise<T>,
        options?: ModelRetryConfig
    ): Promise<T>
    {
        return this.runOperation( async() =>
            executeWithTransientRetry( fn, options, this._retry )
        );
    }

    async forEachBatch<K extends keyof Extensions['converters'] = 'dto'>(
        callback: (
            batch: Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>,
            meta: ModelBatchCallbackMeta
        ) => void | false | Promise<void | false>
    ): Promise<{ batches : number, processed : number }>;
    async forEachBatch<K extends keyof Extensions['converters'] = 'dto'>(
        options: ( Omit<ListOpts, 'limit' | 'skip' | 'count' | 'countLimit'> & { as? : K, batchSize? : number, maxBatches? : number, maxItems? : number }) | undefined,
        callback: (
            batch: Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>,
            meta: ModelBatchCallbackMeta
        ) => void | false | Promise<void | false>
    ): Promise<{ batches : number, processed : number }>;
    async forEachBatch<K extends keyof Extensions['converters'] = 'dto'>(
        optionsOrCallback?: ( Omit<ListOpts, 'limit' | 'skip' | 'count' | 'countLimit'> & { as? : K, batchSize? : number, maxBatches? : number, maxItems? : number })
            | ((
                batch: Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>,
                meta: ModelBatchCallbackMeta
            ) => void | false | Promise<void | false> ),
        maybeCallback?: (
            batch: Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>,
            meta: ModelBatchCallbackMeta
        ) => void | false | Promise<void | false>
    ): Promise<{ batches : number, processed : number }>
    {
        const isCallbackFirst = typeof optionsOrCallback === 'function';
        const rawOptions = ( isCallbackFirst ? {} : ( optionsOrCallback ?? {})) as Record<string, any>;
        const callback = ( isCallbackFirst ? optionsOrCallback : maybeCallback )!;
        const { as: conversionOption, batchSize: rawBatchSize, maxBatches: rawMaxBatches, maxItems: rawMaxItems, ...listBase } = rawOptions;
        const conversion = ( conversionOption ?? 'dto' ) as K;
        const batchSize = Math.max( 1, Math.floor( rawBatchSize ?? 100 ));
        const maxBatches = rawMaxBatches !== undefined ? Math.max( 0, Math.floor( rawMaxBatches )) : Infinity;
        const maxItems = rawMaxItems !== undefined ? Math.max( 0, Math.floor( rawMaxItems )) : Infinity;

        let batches = 0;
        let processed = 0;
        let currentCursor = normalizeCursorOption( listBase );
        const isBackward = Boolean( listBase.before ) || ( typeof currentCursor === 'string' && currentCursor.startsWith( 'prev:' ));

        while( batches < maxBatches && processed < maxItems )
        {
            const remainingItems = maxItems === Infinity ? batchSize : Math.min( batchSize, maxItems - processed );

            if( remainingItems <= 0 ){ break }

            const page = await this.list(
                {
                    ...listBase,
                    after  : undefined,
                    before : undefined,
                    cursor : currentCursor,
                    limit  : remainingItems,
                    count  : false
                } as unknown as ListOpts,
                conversion
            );

            if( page.length === 0 ){ break }

            if( page.length > remainingItems )
            {
                let offset = 0;

                while( offset < page.length && batches < maxBatches && processed < maxItems )
                {
                    const sliceSize = maxItems === Infinity ? batchSize : Math.min( batchSize, maxItems - processed );
                    const batch = page.slice( offset, offset + sliceSize );

                    if( batch.length === 0 ){ break }

                    offset += batch.length;
                    processed += batch.length;
                    batches++;
                    currentCursor = batch[batch.length - 1]?.$cursor
                        ? `next:${batch[batch.length - 1].$cursor}`
                        : page.nextCursor;

                    const shouldContinue = await callback( batch,
                        {
                            batchIndex : batches - 1,
                            cursor     : currentCursor,
                            processed
                        });

                    if( shouldContinue === false ){ break }
                }

                break;
            }

            processed += page.length;
            batches++;
            currentCursor = isBackward ? page.prevCursor : page.nextCursor;

            const shouldContinue = await callback( page,
                {
                    batchIndex : batches - 1,
                    cursor     : currentCursor,
                    processed
                });

            if( shouldContinue === false || !currentCursor || page.length < remainingItems ){ break }
        }

        return { batches, processed };
    }

    async facet<F extends Record<string, ModelFacetSliceSpec<DBE>>>(
        facets: F,
        options?: FacetOpts
    ): Promise<{ [K in keyof F]: any[] }>
    {
        const { stage, conversions } = buildFacetStage( facets );
        const rows = await this.#executeAggregate<Record<string, any[]>>([ stage ], options, 'aggregate' );
        const rawFacet = rows[0] ?? {};
        const output: Record<string, any[]> = {};

        for( const key of Object.keys( facets ))
        {
            const sliceDocs = Array.isArray( rawFacet[key]) ? rawFacet[key] : [];
            const targetConv = conversions[key];

            if( targetConv && sliceDocs.length > 0 && this.converters[targetConv as keyof Extensions['converters']])
            {
                output[key] = await convertDocuments( this._converters, sliceDocs as DBE[], targetConv, true );
            }
            else
            {
                output[key] = sliceDocs;
            }
        }

        return output as { [K in keyof F]: any[] };
    }

    async groupBy<R extends Document = Document>(
        options: GroupByOpts
    ): Promise<R[]>
    {
        const {
            by,
            count,
            sum,
            avg,
            min,
            max,
            first,
            last,
            having,
            sort,
            skip,
            limit,
            ...aggOpts
        } = options as Record<string, any>;

        const stages = buildGroupByStages(
            {
                by,
                count,
                sum,
                avg,
                min,
                max,
                first,
                last,
                having,
                sort,
                skip,
                limit
            });

        return this.#executeAggregate<R>( stages, aggOpts, 'aggregate' );
    }

    async search<K extends keyof Extensions['converters'] = 'dto'>(
        searchSpec: ModelAtlasSearchSpec,
        options?: Omit<ListOpts, 'search'>,
        conversion: K = 'dto' as K
    ): Promise<WithTotal<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>>>
    {
        return this.list({ ...( options ?? {}), search : searchSpec } as unknown as ListOpts, conversion );
    }

    async vectorSearch<K extends keyof Extensions['converters'] = 'dto'>(
        vectorSpec: ModelVectorSearchSpec<DBE>,
        options?: Omit<ListOpts, 'vectorSearch'>,
        conversion: K = 'dto' as K
    ): Promise<WithTotal<Array<Awaited<ReturnType<Extensions['converters'][K]['converter']>> & { $cursor? : string }>>>
    {
        return this.list({ ...( options ?? {}), vectorSearch : vectorSpec } as unknown as ListOpts, conversion );
    }

    protected async accessFilter( _name: string ): Promise<AccessFilterResult<AccessFilterDoc>> {}

    async resolveSmartFilter( smartFilter: Record<string, any> ): Promise<{ filter? : Filter<AccessFilterDoc>, pipeline? : Document[] }>
    {
        return this._smartFilters.resolve( smartFilter ) as Promise<{ filter? : Filter<AccessFilterDoc>, pipeline? : Document[] }>;
    }

    async resolveComputedProperties( properties?: ComputedPropertiesParam<any> ): Promise<ResolvedComputedProps>
    {
        return this._computedProperties.resolve( properties ) as Promise<ResolvedComputedProps>;
    }
}
