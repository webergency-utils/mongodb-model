import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ClientSession, Db, MongoClient, WithTransactionCallback } from 'mongodb';
import { ModelError } from './errors.js';
import { objectHash } from './helpers/object.js';
import { getMigrationStatus, rollbackMigrations, runMigrations } from './migrations.js';
import { ResolvedAuditConfig, ResolvedRetryConfig, createChangeStreamController, executeWithTransientRetry, resolveAuditConfig, resolveRetryConfig } from './operations.js';
import
{
    ModelEventEmitter,
    ModelEventHandler,
    ModelEventName,
    ModelEventsMap,
    ObservabilityOptions,
    resolveObservabilityOptions
}
    from './events.js';
import
{
    flowExecute,
    flowGet,
    flowSet,
    flowStart,
    TRANSACTION_POST_COMMIT_KEY,
    TRANSACTION_SESSION_KEY
}
    from './flow.js';
import
{
    CLEAR_LOCAL_CACHE,
    EMIT_OBSERVABILITY_EVENT,
    GET_ANCESTORS,
    GET_CURSOR_SECRET,
    GET_DISCRIMINATOR,
    GET_OBSERVABILITY_OPTIONS,
    GET_OPTIMIZER_OPTIONS,
    GET_PARENT,
    HAS_OBSERVABILITY_LISTENERS,
    INVALIDATE_COLLECTION_CACHE,
    REGISTER_MODEL
}
    from './symbols.js';
import type { AbstractBaseModel } from './base-model.js';
import type
{
    ModelChangeEvent,
    ModelChangeStream,
    ModelMigrateOptions,
    ModelMigrateResult,
    ModelMigrationDefinition,
    ModelMigrationStatusResult,
    ModelQueryDefaultsConfig,
    ModelRetryConfig,
    ModelRollbackMigrationOptions,
    ModelRollbackMigrationResult,
    ModelSyncIndexesOptions,
    ModelSyncIndexesResult,
    ModelSyncValidatorOptions,
    ModelSyncValidatorResult,
    ModelTransactionOptions,
    ModelWatchOptions,
    ModelsHealthCheckResult,
    ModelsOptions,
    OptimizerConfig,
    OptimizerOptions
}
    from './types/external.js';

let cachedDefaultCompressors: Array<'snappy' | 'zlib'> | undefined;

export function resolveDefaultCompressors( probe?: ( moduleId: string ) => unknown ): Array<'snappy' | 'zlib'>
{
    if( !probe && cachedDefaultCompressors ){ return cachedDefaultCompressors }

    const resolver = probe ?? (() =>
    {
        const req = typeof require === 'function'
            ? require
            : createRequire( typeof __filename === 'string' ? pathToFileURL( __filename ).href : import.meta.url );

        return req.resolve( 'snappy' );
    });

    let compressors: Array<'snappy' | 'zlib'>;

    try
    {
        resolver( 'snappy' );
        compressors = [ 'snappy' ];
    }
    catch
    {
        compressors = [ 'zlib' ];
    }

    if( !probe )
    {
        cachedDefaultCompressors = compressors;
    }

    return compressors;
}

const Clients = new Map<string, MongoClient>();
const ClientRefCounts = new WeakMap<MongoClient, number>();
const ClosedClients = new WeakSet<MongoClient>();

type InflightState =
    {
        count   : number
        waiters : Array<() => void>
    };

const Inflight = new WeakMap<MongoClient, InflightState>();

function inflightState( client: MongoClient ): InflightState
{
    let state = Inflight.get( client );

    if( !state )
    {
        state = { count : 0, waiters : [] };
        Inflight.set( client, state );
    }

    return state;
}

export type ModelsShutdownOptions =
    {
        timeout? : number
    };

type ModelInstance = AbstractBaseModel<any, any, any, any, any, any, any, any, any, any, any, any, any, any>;

export class AbstractModels
{
    protected client          : MongoClient;
    protected _queryDefaults? : ModelQueryDefaultsConfig;
    protected _retry?         : ResolvedRetryConfig;
    protected _audit?         : ResolvedAuditConfig<any>;
    _inheritParentSoftDelete? : boolean;
    _inheritParentAccess?     : boolean;
    _cursorNullSafe?          : boolean;
    #connectionString         : string;
    #clientCacheKey           : string;
    #closed = false;
    #shutdownPromise?         : Promise<void>;
    #invalidationStream?      : ModelChangeStream;
    #models = new Map<string, ModelInstance>();
    #namedModels = new Map<string, ModelInstance>();
    #collectionModels = new Map<string, Set<ModelInstance>>();
    #optimizer                : OptimizerConfig = true;
    #resolvedObservability?   : ObservabilityOptions;
    #cursorSecret?            : string | Buffer;
    #migrations               : ModelMigrationDefinition<any>[] = [];
    #migrationsCollection?    : string;
    #migrationsDatabase?      : string;
    #events = new ModelEventEmitter();

    readonly scope = Object.freeze(
        {
            start   : flowStart,
            assign  : ( scope: object ) => { Object.entries( scope ).forEach(([ key, value ]) => flowSet( key, value )) },
            set     : flowSet,
            get     : flowGet,
            execute : flowExecute
        });

    protected constructor( connectionString: string, options: ModelsOptions = {})
    {
        const {
            optimizer = true,
            observability,
            queryDefaults,
            collation,
            maxTimeMS,
            retry,
            audit,
            cursorSecret,
            inheritParentSoftDelete,
            inheritParentAccess,
            cursorNullSafe,
            migrations,
            migrationsCollection,
            migrationsDatabase,
            ...mongoOptions
        } = options;

        this.#connectionString = connectionString;
        this.#clientCacheKey = Object.keys( mongoOptions ).length > 0
            ? `${connectionString}::${objectHash( mongoOptions )}`
            : connectionString;
        this.#optimizer = optimizer;
        this.#resolvedObservability = resolveObservabilityOptions( observability );
        this.#cursorSecret = cursorSecret;
        this._inheritParentSoftDelete = inheritParentSoftDelete;
        this._inheritParentAccess = inheritParentAccess;
        this._cursorNullSafe = cursorNullSafe;
        this.#migrations = migrations ? [ ...migrations ] : [];
        this.#migrationsCollection = migrationsCollection;
        this.#migrationsDatabase = migrationsDatabase;
        this._queryDefaults =
        {
            ...queryDefaults,
            ...( collation !== undefined ? { collation } : {}),
            ...( maxTimeMS !== undefined ? { maxTimeMS } : {})
        };
        this._retry = resolveRetryConfig( retry );
        this._audit = resolveAuditConfig( audit );

        if( Clients.has( this.#clientCacheKey ))
        {
            this.client = Clients.get( this.#clientCacheKey )!;
            ClientRefCounts.set( this.client, ( ClientRefCounts.get( this.client ) ?? 1 ) + 1 );
        }
        else
        {
            this.client = new MongoClient( connectionString,
                {
                    minPoolSize   : 0,
                    maxPoolSize   : 100,
                    maxIdleTimeMS : 15000,
                    compressors   : resolveDefaultCompressors(),
                    ...mongoOptions
                });

            Clients.set( this.#clientCacheKey, this.client );
            ClientRefCounts.set( this.client, 1 );
        }
    }

    on<E extends ModelEventName>( event: E, handler: ModelEventHandler<E> ): () => void
    {
        return this.#events.on( event, handler );
    }

    off<E extends ModelEventName>( event: E, handler: ModelEventHandler<E> ): void
    {
        this.#events.off( event, handler );
    }

    assertOpen(): void
    {
        if( this.#closed || ClosedClients.has( this.client ))
        {
            this.#closed = true;

            throw new ModelError( 'MODEL_SHUTDOWN', this, 'Models have been shut down' );
        }
    }

    trackOperation(): () => void
    {
        this.assertOpen();

        const state = inflightState( this.client );

        state.count++;

        let released = false;

        return () =>
        {
            if( released ){ return }

            released = true;
            state.count--;

            if( state.count === 0 )
            {
                const waiters = state.waiters.splice( 0 );

                for( const resolve of waiters )
                {
                    resolve();
                }
            }
        };
    }

    async shutdown( options: ModelsShutdownOptions = {}): Promise<void>
    {
        if( this.#shutdownPromise ){ return this.#shutdownPromise }

        this.#shutdownPromise = this.#shutdown( options );

        return this.#shutdownPromise;
    }

    async #shutdown( options: ModelsShutdownOptions ): Promise<void>
    {
        this.#closed = true;
        void this.#connectionString;

        if( this.#invalidationStream )
        {
            await this.#invalidationStream.close().catch(() => {});
            this.#invalidationStream = undefined;
        }

        if( Clients.get( this.#clientCacheKey ) === this.client )
        {
            Clients.delete( this.#clientCacheKey );
        }

        const prevRefs = ClientRefCounts.get( this.client );

        if( prevRefs !== undefined && prevRefs > 1 )
        {
            ClientRefCounts.set( this.client, prevRefs - 1 );

            return;
        }

        ClientRefCounts.delete( this.client );
        ClosedClients.add( this.client );

        await this.#waitForIdle( options.timeout ?? 0 );
        await this.client.close();
    }

    async #waitForIdle( timeout: number ): Promise<void>
    {
        const state = inflightState( this.client );

        if( state.count === 0 || timeout <= 0 ){ return }

        let timer: ReturnType<typeof setTimeout> | undefined;

        try
        {
            await Promise.race(
                [
                    new Promise<void>( resolve =>
                    {
                        if( state.count === 0 )
                        {
                            resolve();

                            return;
                        }

                        state.waiters.push( resolve );
                    }),
                    new Promise<void>( resolve =>
                    {
                        timer = setTimeout( resolve, timeout );
                        timer.unref?.();
                    })
                ]);
        }
        finally
        {
            if( timer !== undefined )
            {
                clearTimeout( timer );
            }
        }
    }

    #resolveCollectionScopeKey( collection: string, dbName?: string ): string
    {
        return dbName ? `${dbName}:${collection}` : collection;
    }

    getCollectionModels( collection: string, dbName?: string ): Set<ModelInstance> | undefined
    {
        if( dbName )
        {
            return this.#collectionModels.get( `${dbName}:${collection}` ) ?? this.#collectionModels.get( collection );
        }

        const direct = this.#collectionModels.get( collection );

        if( direct ){ return direct }

        const merged = new Set<ModelInstance>();
        const suffix = `:${collection}`;

        for( const [ key, set ] of this.#collectionModels.entries())
        {
            if( key.endsWith( suffix ))
            {
                for( const inst of set )
                {
                    merged.add( inst );
                }
            }
        }

        return merged.size > 0 ? merged : undefined;
    }

    getModel( name: string ): ModelInstance | undefined
    {
        return this.#namedModels.get( name ) ?? this.#models.get( name );
    }

    async ping( options?: { session? : ClientSession }): Promise<{ ok : boolean, latencyMs : number }>
    {
        const release = this.trackOperation();
        const start = Date.now();

        try
        {
            const db = ( this.client as any ).db?.();

            await db?.command?.({ ping : 1 }, ...( options?.session ? [{ session : options.session }] : []));

            return {
                ok        : true,
                latencyMs : Date.now() - start
            };
        }
        finally
        {
            release();
        }
    }

    async healthCheck(): Promise<ModelsHealthCheckResult>
    {
        const isClosed = this.#closed || ClosedClients.has( this.client );
        const state = inflightState( this.client );

        if( isClosed )
        {
            return {
                ok               : false,
                latencyMs        : 0,
                modelsCount      : this.#models.size,
                collectionsCount : this.#collectionModels.size,
                inflightCount    : state.count,
                closed           : true,
                error            : 'Models have been shut down'
            };
        }

        const start = Date.now();

        try
        {
            const { latencyMs } = await this.ping();

            return {
                ok               : true,
                latencyMs,
                modelsCount      : this.#models.size,
                collectionsCount : this.#collectionModels.size,
                inflightCount    : state.count,
                closed           : false
            };
        }
        catch( err: any )
        {
            return {
                ok               : false,
                latencyMs        : Date.now() - start,
                modelsCount      : this.#models.size,
                collectionsCount : this.#collectionModels.size,
                inflightCount    : state.count,
                closed           : false,
                error            : err?.message ?? String( err )
            };
        }
    }

    watch( options?: ModelWatchOptions ): ModelChangeStream
    {
        const childStreams: ModelChangeStream[] = [];
        const { stream, emitChange, emitError } = createChangeStreamController<ModelChangeEvent>( async() =>
        {
            await Promise.all( childStreams.map( s => s.close()));
        });

        for( const models of this.#collectionModels.values())
        {
            const modelList = Array.from( models ) as any[];
            const hasBaseRoot = modelList.some( m => !m._prefix && !m[GET_DISCRIMINATOR]?.());
            const distinctDiscriminators = !hasBaseRoot && modelList.filter( m => !m._prefix && m[GET_DISCRIMINATOR]?.()).length > 1;
            const distinctProperties = !hasBaseRoot && modelList.filter( m => Boolean( m._prefix )).length > 1;

            const targets = ( distinctDiscriminators || distinctProperties )
                ? modelList
                : [ modelList.find( m => !m._prefix ) ?? modelList[0] ].filter( Boolean );

            for( const targetModel of targets )
            {
                const child = targetModel.watch(
                    {
                        ...options,
                        onChange : undefined,
                        onError  : undefined
                    }) as ModelChangeStream;

                child.on( 'change', ( ev ) =>
                {
                    void Promise.resolve( options?.onChange?.( ev )).catch(() => {});
                    emitChange( ev );
                });

                child.on( 'error', ( err ) =>
                {
                    options?.onError?.( err );
                    emitError( err );
                });

                childStreams.push( child );
            }
        }

        return stream;
    }

    enableChangeStreamInvalidation( options?: Omit<ModelWatchOptions, 'invalidateCache'> ): ModelChangeStream
    {
        if( this.#invalidationStream && !this.#invalidationStream.closed )
        {
            return this.#invalidationStream;
        }

        this.#invalidationStream = this.watch(
            {
                ...options,
                invalidateCache : true,
                convert         : options?.convert ?? false
            });

        return this.#invalidationStream;
    }

    async syncIndexes( options?: ModelSyncIndexesOptions ): Promise<ModelSyncIndexesResult[]>
    {
        const results: ModelSyncIndexesResult[] = [];

        for( const models of this.#collectionModels.values())
        {
            const firstModel = models.values().next().value;

            if( firstModel )
            {
                results.push( await firstModel.syncIndexes({ ...options, includeSiblingModels : true } as any ));
            }
        }

        return results;
    }

    async syncValidators( options?: ModelSyncValidatorOptions ): Promise<ModelSyncValidatorResult[]>
    {
        const results: ModelSyncValidatorResult[] = [];

        for( const models of this.#collectionModels.values())
        {
            const modelList = Array.from( models );
            const baseRoot = modelList.find( m => !( m as any )._prefix && !( m as any )[GET_DISCRIMINATOR]?.());
            const discModels = modelList.filter( m => !( m as any )._prefix && Boolean(( m as any )[GET_DISCRIMINATOR]?.()));
            const propModels = modelList.filter( m => Boolean(( m as any )._prefix ));
            const primaryRoot = baseRoot ?? modelList.find( m => !( m as any )._prefix ) ?? modelList[0];

            if( !primaryRoot || typeof ( primaryRoot as any ).syncValidator !== 'function' ){ continue }

            if( !baseRoot && discModels.length > 1 )
            {
                const branches: Record<string, any>[] = [];
                let validationLevel: any;
                let validationAction: any;

                for( const dm of discModels )
                {
                    const disc = ( dm as any )[GET_DISCRIMINATOR]?.();
                    const resolved = ( dm as any )._resolveJsonSchema?.( options );

                    if( resolved?.jsonSchema )
                    {
                        validationLevel ??= resolved.validationLevel;
                        validationAction ??= resolved.validationAction;
                        branches.push(
                            {
                                allOf :
                                [
                                    resolved.jsonSchema,
                                    {
                                        properties :
                                        {
                                            [disc.field] : { enum : [ disc.value ] }
                                        },
                                        required : [ disc.field ]
                                    }
                                ]
                            });
                    }
                }

                if( branches.length > 0 )
                {
                    const combined = branches.length === 1 ? branches[0]! : { oneOf : branches };
                    const res = await ( primaryRoot as any ).syncValidator(
                        {
                            ...options,
                            jsonSchema           : combined,
                            validationLevel      : options?.validationLevel ?? validationLevel,
                            validationAction     : options?.validationAction ?? validationAction,
                            includeSiblingModels : false
                        } as any
                    ) as ModelSyncValidatorResult;

                    if( res.jsonSchema )
                    {
                        results.push( res );
                    }

                    continue;
                }
            }
            else if( !baseRoot && discModels.length === 0 && propModels.length > 1 )
            {
                const mergedProps: Record<string, any> = {};
                let validationLevel: any;
                let validationAction: any;

                for( const pm of propModels )
                {
                    const resolved = ( pm as any )._resolveJsonSchema?.( options );

                    if( resolved?.jsonSchema?.properties && typeof resolved.jsonSchema.properties === 'object' )
                    {
                        validationLevel ??= resolved.validationLevel;
                        validationAction ??= resolved.validationAction;
                        Object.assign( mergedProps, resolved.jsonSchema.properties );
                    }
                }

                if( Object.keys( mergedProps ).length > 0 )
                {
                    const res = await ( primaryRoot as any ).syncValidator(
                        {
                            ...options,
                            jsonSchema           : { bsonType : 'object', properties : mergedProps },
                            validationLevel      : options?.validationLevel ?? validationLevel,
                            validationAction     : options?.validationAction ?? validationAction,
                            includeSiblingModels : false
                        } as any
                    ) as ModelSyncValidatorResult;

                    if( res.jsonSchema )
                    {
                        results.push( res );
                    }

                    continue;
                }
            }

            const res = await ( primaryRoot as any ).syncValidator({ ...options, includeSiblingModels : true } as any ) as ModelSyncValidatorResult;

            if( res.jsonSchema )
            {
                results.push( res );
            }
        }

        return results;
    }

    registerMigrations( migrations: ModelMigrationDefinition<this>[]): this
    {
        this.#migrations.push( ...migrations );

        return this;
    }

    #resolveMigrationHost()
    {
        return {
            models             : this,
            client             : this.client,
            resolveMigrationDb : ( database?: string ): Db =>
            {
                const dbName = database ?? this.#migrationsDatabase;

                if( dbName ){ return this.client.db( dbName ) }

                for( const model of this.#models.values())
                {
                    const colDbName = ( model.collection as any )?.dbName;

                    if( typeof colDbName === 'string' && colDbName.length > 0 )
                    {
                        return this.client.db( colDbName );
                    }
                }

                return this.client.db();
            },
            transaction : <T>( fn: ( session: ClientSession ) => Promise<T> ): Promise<T> =>
                this.transaction( fn )
        };
    }

    async migrate(
        migrationsOrOptions?: ModelMigrationDefinition<this>[] | ModelMigrateOptions,
        options?: ModelMigrateOptions
    ): Promise<ModelMigrateResult>
    {
        const release = this.trackOperation();
        const migrations = Array.isArray( migrationsOrOptions ) ? migrationsOrOptions : this.#migrations;
        const opts = ( Array.isArray( migrationsOrOptions ) ? options : migrationsOrOptions ) ?? {};
        const mergedOpts: ModelMigrateOptions =
        {
            ...( this.#migrationsCollection ? { collection : this.#migrationsCollection } : {}),
            ...( this.#migrationsDatabase ? { database : this.#migrationsDatabase } : {}),
            ...opts
        };

        try
        {
            return await runMigrations( this.#resolveMigrationHost(), migrations, mergedOpts );
        }
        finally
        {
            release();
        }
    }

    async rollbackMigration(
        migrationsOrOptions?: ModelMigrationDefinition<this>[] | ModelRollbackMigrationOptions,
        options?: ModelRollbackMigrationOptions
    ): Promise<ModelRollbackMigrationResult>
    {
        const release = this.trackOperation();
        const migrations = Array.isArray( migrationsOrOptions ) ? migrationsOrOptions : this.#migrations;
        const opts = ( Array.isArray( migrationsOrOptions ) ? options : migrationsOrOptions ) ?? {};
        const mergedOpts: ModelRollbackMigrationOptions =
        {
            ...( this.#migrationsCollection ? { collection : this.#migrationsCollection } : {}),
            ...( this.#migrationsDatabase ? { database : this.#migrationsDatabase } : {}),
            ...opts
        };

        try
        {
            return await rollbackMigrations( this.#resolveMigrationHost(), migrations, mergedOpts );
        }
        finally
        {
            release();
        }
    }

    async migrationStatus(
        migrations?: ModelMigrationDefinition<this>[],
        options?: { database? : string, collection? : string }
    ): Promise<ModelMigrationStatusResult>
    {
        const release = this.trackOperation();
        const list = migrations ?? this.#migrations;
        const mergedOpts =
        {
            ...( this.#migrationsCollection ? { collection : this.#migrationsCollection } : {}),
            ...( this.#migrationsDatabase ? { database : this.#migrationsDatabase } : {}),
            ...options
        };

        try
        {
            return await getMigrationStatus( this.#resolveMigrationHost(), list, mergedOpts );
        }
        finally
        {
            release();
        }
    }

    [REGISTER_MODEL]( instance: ModelInstance, collection: string, path?: string )
    {
        const dbName = typeof ( instance.collection as any )?.dbName === 'string' && ( instance.collection as any ).dbName.length > 0
            ? ( instance.collection as any ).dbName as string
            : undefined;
        const disc = ( instance as any )[GET_DISCRIMINATOR]?.() as { field : string, value : string | number | boolean } | undefined;
        const logicalKey = collection + ( path ? '.' + path : '' );
        const scopedKey = dbName ? `${dbName}:${logicalKey}` : logicalKey;

        if( disc )
        {
            const discSuffix = `#${disc.field}=${String( disc.value )}`;

            this.#models.set( `${scopedKey}${discSuffix}`, instance );
            this.#models.set( `${logicalKey}${discSuffix}`, instance );

            if( !this.#models.has( scopedKey ))
            {
                this.#models.set( scopedKey, instance );
            }

            if( !this.#models.has( logicalKey ))
            {
                this.#models.set( logicalKey, instance );
            }
        }
        else
        {
            this.#models.set( scopedKey, instance );

            const existingUnscoped = this.#models.get( logicalKey );
            const existingDbName = existingUnscoped ? ( existingUnscoped.collection as any )?.dbName : undefined;

            if( !existingUnscoped || existingDbName === dbName || Boolean(( existingUnscoped as any )[GET_DISCRIMINATOR]?.()))
            {
                this.#models.set( logicalKey, instance );
            }
        }

        const customName = ( instance as any ).modelName as string | undefined;

        if( customName && customName !== 'ModelBase' && customName !== 'PropertyModelBase' )
        {
            this.#namedModels.set( customName, instance );
        }

        const colScopeKey = this.#resolveCollectionScopeKey( collection, dbName );
        let set = this.#collectionModels.get( colScopeKey );

        if( !set )
        {
            set = new Set();
            this.#collectionModels.set( colScopeKey, set );
        }

        set.add( instance );
    }

    [INVALIDATE_COLLECTION_CACHE]( source: ModelInstance, collection: string ): void
    {
        const dbName = typeof ( source.collection as any )?.dbName === 'string' && ( source.collection as any ).dbName.length > 0
            ? ( source.collection as any ).dbName as string
            : undefined;
        const set = this.#collectionModels.get( this.#resolveCollectionScopeKey( collection, dbName ))
            ?? this.#collectionModels.get( collection );

        if( !set ){ return }

        for( const instance of set )
        {
            if( instance === source ){ continue }

            instance[CLEAR_LOCAL_CACHE]?.();
        }
    }

    [GET_PARENT]( collection: string, path: string, dbName?: string ): ModelInstance | undefined
    {
        let parent = collection + ( path && path !== '' ? '.' + path : '' );

        while( parent.includes( '.' ))
        {
            parent = parent.replace( /\.[^.]+$/, '' );

            if( dbName )
            {
                const scoped = this.#models.get( `${dbName}:${parent}` );

                if( scoped ){ return scoped }
            }

            const unscoped = this.#models.get( parent );

            if( unscoped )
            {
                const unscopedDb = ( unscoped.collection as any )?.dbName;

                if( !dbName || !unscopedDb || unscopedDb === dbName ){ return unscoped }
            }
        }

        return undefined;
    }

    [GET_ANCESTORS]( collection: string, path: string, dbName?: string ): ModelInstance[]
    {
        const ancestors: ModelInstance[] = [];
        let cursor = collection + ( path && path !== '' ? '.' + path : '' );

        while( cursor.includes( '.' ))
        {
            cursor = cursor.replace( /\.[^.]+$/, '' );
            const scoped = dbName ? this.#models.get( `${dbName}:${cursor}` ) : undefined;
            const unscoped = this.#models.get( cursor );
            const unscopedDb = unscoped ? ( unscoped.collection as any )?.dbName : undefined;
            const found = scoped ?? ( unscoped && ( !dbName || !unscopedDb || unscopedDb === dbName ) ? unscoped : undefined );

            if( found )
            {
                ancestors.unshift( found );
            }
        }

        return ancestors;
    }

    [GET_OPTIMIZER_OPTIONS](): OptimizerOptions | undefined
    {
        if( this.#optimizer === false ){ return undefined }

        if( this.#optimizer === true ){ return {} }

        return this.#optimizer;
    }

    [GET_OBSERVABILITY_OPTIONS](): ObservabilityOptions | undefined
    {
        return this.#resolvedObservability;
    }

    [GET_CURSOR_SECRET](): string | Buffer | undefined
    {
        return this.#cursorSecret;
    }

    [HAS_OBSERVABILITY_LISTENERS]( event?: ModelEventName ): boolean
    {
        return this.#events.hasListeners( event );
    }

    [EMIT_OBSERVABILITY_EVENT]<E extends ModelEventName>( event: E, payload: ModelEventsMap[E]): void
    {
        this.#events.emit( event, payload );
    }

    async withRetry<T>(
        fn: ( attempt: number ) => Promise<T>,
        options?: ModelRetryConfig
    ): Promise<T>
    {
        const release = this.trackOperation();

        try
        {
            return await executeWithTransientRetry( fn, options, this._retry );
        }
        finally
        {
            release();
        }
    }

    async transaction<T = void>(
        fn: WithTransactionCallback<T>,
        options?: ModelTransactionOptions
    ): Promise<T>
    {
        const release = this.trackOperation();
        const { retry, ...txOptions } = options ?? {};
        const hasTxOptions = Object.keys( txOptions ).length > 0;
        const effectiveRetry = retry !== undefined ? retry : ( this._retry ?? false );

        try
        {
            const existingSession = flowGet( TRANSACTION_SESSION_KEY ) as ClientSession | undefined;
            const existingPostCommit = flowGet( TRANSACTION_POST_COMMIT_KEY ) as Set<() => void | Promise<void>> | undefined;

            if( existingSession && ( existingPostCommit !== undefined || ( typeof existingSession.inTransaction === 'function' && existingSession.inTransaction())))
            {
                return await fn( existingSession );
            }

            const postCommitCallbacks = new Set<() => void | Promise<void>>();
            let manuallyAborted = false;
            const result = await executeWithTransientRetry( async() =>
            {
                const session = this.client.startSession();
                const origAbort = typeof session.abortTransaction === 'function'
                    ? session.abortTransaction.bind( session )
                    : undefined;

                if( origAbort )
                {
                    ( session as any ).abortTransaction = async( ...args: any[]) =>
                    {
                        manuallyAborted = true;

                        return origAbort( ...args );
                    };
                }

                manuallyAborted = false;
                postCommitCallbacks.clear();

                try
                {
                    const txResult = await session.withTransaction(
                        async( txSession ) =>
                        {
                            const activeSession = txSession ?? session;

                            manuallyAborted = false;
                            postCommitCallbacks.clear();

                            return await flowExecute(
                                () => fn( activeSession ),
                                {
                                    [TRANSACTION_SESSION_KEY]     : activeSession,
                                    [TRANSACTION_POST_COMMIT_KEY] : postCommitCallbacks
                                },
                                false
                            );
                        },
                        ...( hasTxOptions ? [ txOptions ] : [])
                    );

                    return txResult as T;
                }
                finally
                {
                    await session.endSession();
                }
            }, effectiveRetry, this._retry );

            if( !manuallyAborted )
            {
                let firstCallbackErr: unknown;
                let hasCallbackErr = false;

                for( const callback of postCommitCallbacks )
                {
                    try
                    {
                        await callback();
                    }
                    catch( err )
                    {
                        if( !hasCallbackErr )
                        {
                            hasCallbackErr = true;
                            firstCallbackErr = err;
                        }
                    }
                }

                if( hasCallbackErr ){ throw firstCallbackErr }
            }

            return result;
        }
        finally
        {
            release();
        }
    }
}
