import { Document, Filter, UpdateFilter } from 'mongodb';
import { isUpdateOperator } from '../helpers/mongo.js';
import
{
    ModelChangeEvent,
    ModelChangeStream,
    ModelDiscriminatorConfig,
    ModelExplainResult,
    ModelIndexDefinition,
    ModelIndexSpecification,
    ModelSoftDeleteConfig,
    ModelTimestampsConfig,
    ModelVersioningConfig,
    NormalizedModelIndex,
    PopulateSpec
}
    from '../types/external.js';

export type ResolvedTimestampsConfig =
    {
        createdAt? : string
        updatedAt? : string
    };

export type ResolvedSoftDeleteConfig =
    {
        field           : string
        deletedAtField? : string
        inheritParent?  : boolean
    };

export type ResolvedDiscriminatorConfig =
    {
        field : string
        value : string | number | boolean
    };

export function resolveDiscriminatorConfig( config?: ModelDiscriminatorConfig ): ResolvedDiscriminatorConfig | undefined
{
    if( config === undefined ){ return undefined }

    if( typeof config === 'string' ){ return { field : '__t', value : config } }

    return {
        field : config.field ?? '__t',
        value : config.value
    };
}

export type ResolvedVersioningConfig =
    {
        field          : string
        initialVersion : number
    };

export type NormalizedPopulateSpec =
    {
        path            : string
        as?             : string
        access?         : string | false
        includeDeleted? : boolean
        populate?       : PopulateSpec
    };

export function resolveVersioningConfig( config?: ModelVersioningConfig ): ResolvedVersioningConfig | undefined
{
    if( !config ){ return undefined }

    if( config === true ){ return { field : 'version', initialVersion : 1 } }

    if( typeof config === 'string' ){ return { field : config, initialVersion : 1 } }

    return {
        field          : config.field ?? 'version',
        initialVersion : config.initialVersion ?? 1
    };
}

export function applyCreateVersioning<T extends Record<string, any>>(
    doc: T,
    versioning?: ResolvedVersioningConfig
): T
{
    if( !versioning || doc[versioning.field] !== undefined ){ return doc }

    return {
        ...doc,
        [versioning.field] : versioning.initialVersion
    };
}

export function applyUpdateVersioning<T extends Record<string, any>>(
    update: T,
    versioning?: ResolvedVersioningConfig
): T
{
    if( !versioning || !update || typeof update !== 'object' ){ return update }

    const field = versioning.field;

    if( isUpdateOperator( update ))
    {
        if( update.$set?.[field] !== undefined || update.$inc?.[field] !== undefined ){ return update }

        return {
            ...update,
            $inc : { ...( update.$inc ?? {}), [field] : 1 }
        } as unknown as T;
    }

    if( update[field] !== undefined ){ return update }

    const $set: Record<string, any> = {};
    const $unset: Record<string, 1> = {};

    for( const [ key, value ] of Object.entries( update ))
    {
        if( value === undefined )
        {
            $unset[key] = 1;
        }
        else
        {
            $set[key] = value;
        }
    }

    return {
        ...( Object.keys( $set ).length > 0 ? { $set } : {}),
        ...( Object.keys( $unset ).length > 0 ? { $unset } : {}),
        $inc : { [field] : 1 }
    } as unknown as T;
}

export function normalizePopulateSpecs( populate?: PopulateSpec ): NormalizedPopulateSpec[]
{
    if( !populate ){ return [] }

    const items = Array.isArray( populate ) ? populate : [ populate ];
    const byRootPath = new Map<string, NormalizedPopulateSpec>();

    for( const raw of items )
    {
        if( !raw ){ continue }

        const item = typeof raw === 'string' ? { path : raw } : raw;
        const dotIdx = item.path.indexOf( '.' );

        if( dotIdx !== -1 )
        {
            const rootPath = item.path.slice( 0, dotIdx );
            const childSpec: NormalizedPopulateSpec =
            {
                ...item,
                path : item.path.slice( dotIdx + 1 )
            };
            const existing = byRootPath.get( rootPath );

            if( existing )
            {
                const prevNested = existing.populate
                    ? ( Array.isArray( existing.populate ) ? existing.populate : [ existing.populate ])
                    : [];
                existing.populate = [ ...prevNested, childSpec ];
            }
            else
            {
                byRootPath.set( rootPath, { path : rootPath, populate : [ childSpec ] });
            }
        }
        else
        {
            const existing = byRootPath.get( item.path );

            if( existing )
            {
                if( item.as !== undefined )
                {
                    existing.as = item.as;
                }

                if( item.access !== undefined )
                {
                    existing.access = item.access;
                }

                if( item.includeDeleted !== undefined )
                {
                    existing.includeDeleted = item.includeDeleted;
                }

                if( item.populate !== undefined )
                {
                    const prevNested = existing.populate
                        ? ( Array.isArray( existing.populate ) ? existing.populate : [ existing.populate ])
                        : [];
                    const nextNested = Array.isArray( item.populate ) ? item.populate : [ item.populate ];
                    existing.populate = [ ...prevNested, ...nextNested ];
                }
            }
            else
            {
                byRootPath.set( item.path, { ...item });
            }
        }
    }

    return Array.from( byRootPath.values());
}

export function extractExplainSummary(
    collectionOrRaw: string | Document,
    pipelineOrUndefined?: Document[],
    maybeRaw?: Document
): ModelExplainResult
{
    const hasCollectionArg = typeof collectionOrRaw === 'string';
    const collection = hasCollectionArg ? collectionOrRaw : '';
    const pipeline = hasCollectionArg ? ( pipelineOrUndefined ?? []) : [];
    const raw = ( hasCollectionArg ? maybeRaw : collectionOrRaw ) ?? {};

    let isCollectionScan = false;
    const indexNames = new Set<string>();

    const walkPlan = ( node: any ): void =>
    {
        if( !node || typeof node !== 'object' ){ return }

        if( node.stage === 'COLLSCAN' )
        {
            isCollectionScan = true;
        }

        if( typeof node.indexName === 'string' )
        {
            indexNames.add( node.indexName );
        }

        for( const key of [ 'inputStage', 'queryPlan', 'queryPlanner', 'winningPlan', 'executionStats', 'executionStages', '$cursor' ])
        {
            if( node[key]){ walkPlan( node[key]) }
        }

        for( const listKey of [ 'inputStages', 'stages' ])
        {
            if( Array.isArray( node[listKey]))
            {
                for( const item of node[listKey]){ walkPlan( item ) }
            }
        }

        if( node.shards && typeof node.shards === 'object' )
        {
            const shardList = Array.isArray( node.shards ) ? node.shards : Object.values( node.shards );

            for( const shard of shardList ){ walkPlan( shard ) }
        }
    };

    walkPlan( raw );

    const cursorBlock = Array.isArray( raw?.stages ) ? raw.stages[0]?.$cursor : undefined;
    const queryPlanner = raw?.queryPlanner ?? cursorBlock?.queryPlanner;
    const executionStats = raw?.executionStats ?? cursorBlock?.executionStats;
    const winningPlan = queryPlanner?.winningPlan;
    const indexes = Array.from( indexNames );

    return {
        collection,
        pipeline,
        winningPlan,
        indexUsed           : indexes.length === 1 ? indexes[0] : ( indexes.length > 1 ? indexes : undefined ),
        isCollectionScan,
        totalDocsExamined   : executionStats?.totalDocsExamined,
        totalKeysExamined   : executionStats?.totalKeysExamined,
        executionTimeMillis : executionStats?.executionTimeMillis,
        nReturned           : executionStats?.nReturned,
        raw
    };
}

export function createChangeStreamController<TEvent extends ModelChangeEvent<any, any, any> = ModelChangeEvent<any, any, any>>(
    onClose?: () => void | Promise<void>,
    maxBufferSize: number = 1000
): {
    stream     : ModelChangeStream<any, any, any>
    emitChange : ( ev: TEvent ) => void
    emitError  : ( err: Error ) => void
    isClosed   : () => boolean
}
{
    const changeListeners = new Set<( ev: TEvent ) => void>();
    const errorListeners = new Set<( err: Error ) => void>();
    const queue: TEvent[] = [];
    const pendingWaiters: Array<{ resolve : ( res: IteratorResult<TEvent> ) => void, reject : ( err: Error ) => void }> = [];
    let iteratorActive = false;
    let closed = false;
    const preIteratorCap = Math.min( 32, Math.max( 1, maxBufferSize ));
    const activeCap = Math.max( 1, maxBufferSize );

    const emitChange = ( ev: TEvent ) =>
    {
        if( closed ){ return }

        for( const fn of changeListeners )
        {
            try { fn( ev ) }
            catch{}
        }

        if( pendingWaiters.length > 0 )
        {
            pendingWaiters.shift()!.resolve({ value : ev, done : false });
        }
        else
        {
            const limit = iteratorActive ? activeCap : preIteratorCap;

            if( queue.length >= limit )
            {
                queue.shift();
            }

            queue.push( ev );
        }
    };

    const emitError = ( err: Error ) =>
    {
        if( closed ){ return }

        if( errorListeners.size > 0 )
        {
            for( const fn of errorListeners )
            {
                try { fn( err ) }
                catch{}
            }

            return;
        }

        if( pendingWaiters.length > 0 )
        {
            pendingWaiters.shift()!.reject( err );
        }
    };

    const stream: ModelChangeStream<any, any, any> =
    {
        get closed()
        {
            return closed;
        },
        on( event: 'change' | 'error', listener: any )
        {
            if( event === 'change' )
            {
                changeListeners.add( listener );
            }
            else if( event === 'error' )
            {
                errorListeners.add( listener );
            }

            return stream;
        },
        async close()
        {
            if( closed ){ return }

            closed = true;
            queue.length = 0;

            while( pendingWaiters.length > 0 )
            {
                pendingWaiters.shift()!.resolve({ value : undefined as any, done : true });
            }

            await onClose?.();
        },
        [Symbol.asyncIterator]()
        {
            iteratorActive = true;

            return {
                next(): Promise<IteratorResult<TEvent>>
                {
                    if( queue.length > 0 ){ return Promise.resolve({ value : queue.shift()!, done : false }) }

                    if( closed ){ return Promise.resolve({ value : undefined as any, done : true }) }

                    return new Promise<IteratorResult<TEvent>>(( resolve, reject ) => pendingWaiters.push({ resolve, reject }));
                },
                async return(): Promise<IteratorResult<TEvent>>
                {
                    await stream.close();

                    return { value : undefined as any, done : true };
                }
            };
        }
    };

    return {
        stream,
        emitChange,
        emitError,
        isClosed : () => closed
    };
}

export function resolveTimestampsConfig( config?: ModelTimestampsConfig ): ResolvedTimestampsConfig | undefined
{
    if( !config ){ return undefined }

    if( config === true ){ return { createdAt : 'createdAt', updatedAt : 'updatedAt' } }

    const createdAt = config.createdAt === false ? undefined : ( config.createdAt ?? 'createdAt' );
    const updatedAt = config.updatedAt === false ? undefined : ( config.updatedAt ?? 'updatedAt' );

    if( !createdAt && !updatedAt ){ return undefined }

    return { createdAt, updatedAt };
}

export function resolveSoftDeleteConfig( config?: ModelSoftDeleteConfig ): ResolvedSoftDeleteConfig | undefined
{
    if( !config ){ return undefined }

    if( config === true ){ return { field : 'deleted', deletedAtField : 'deletedAt' } }

    const field = config.field ?? 'deleted';
    const deletedAtField = config.deletedAtField === false ? undefined : ( config.deletedAtField ?? 'deletedAt' );

    return {
        field,
        deletedAtField,
        ...( config.inheritParent !== undefined ? { inheritParent : config.inheritParent } : {})
    };
}

export function applyCreateTimestamps<T extends Record<string, any>>(
    doc: T,
    timestamps?: ResolvedTimestampsConfig,
    now: Date = new Date()
): T
{
    if( !timestamps ){ return doc }

    const out: Record<string, any> = { ...doc };

    if( timestamps.createdAt && out[timestamps.createdAt] === undefined )
    {
        out[timestamps.createdAt] = now;
    }

    if( timestamps.updatedAt && out[timestamps.updatedAt] === undefined )
    {
        out[timestamps.updatedAt] = now;
    }

    return out as T;
}

export function applyUpdateTimestamps<T extends Record<string, any>>(
    update: T,
    timestamps?: ResolvedTimestampsConfig,
    now: Date = new Date(),
    isUpsert: boolean = false
): T
{
    if( !timestamps || ( !timestamps.updatedAt && ( !isUpsert || !timestamps.createdAt ))){ return update }

    if( isUpdateOperator( update ))
    {
        const out: Record<string, any> = { ...update };

        if( timestamps.updatedAt && out.$set?.[timestamps.updatedAt] === undefined )
        {
            out.$set = { ...( out.$set ?? {}), [timestamps.updatedAt] : now };
        }

        if( isUpsert && timestamps.createdAt && out.$set?.[timestamps.createdAt] === undefined && out.$setOnInsert?.[timestamps.createdAt] === undefined )
        {
            out.$setOnInsert = { ...( out.$setOnInsert ?? {}), [timestamps.createdAt] : now };
        }

        return out as T;
    }

    const out: Record<string, any> = { ...update };

    if( timestamps.updatedAt && out[timestamps.updatedAt] === undefined )
    {
        out[timestamps.updatedAt] = now;
    }

    if( isUpsert && timestamps.createdAt && out[timestamps.createdAt] === undefined )
    {
        const $set: Record<string, any> = {};
        const $unset: Record<string, 1> = {};
        let hasUnset = false;

        for( const [ key, val ] of Object.entries( out ))
        {
            if( val === undefined )
            {
                $unset[key] = 1;
                hasUnset = true;
            }
            else
            {
                $set[key] = val;
            }
        }

        return {
            ...( Object.keys( $set ).length > 0 ? { $set } : {}),
            ...( hasUnset ? { $unset } : {}),
            $setOnInsert : { [timestamps.createdAt] : now }
        } as unknown as T;
    }

    return out as T;
}

export function applyCreateSoftDelete<T extends Record<string, any>>(
    doc: T,
    softDelete?: ResolvedSoftDeleteConfig
): T
{
    if( !softDelete || doc[softDelete.field] !== undefined ){ return doc }

    return {
        ...doc,
        [softDelete.field] : softDelete.field === softDelete.deletedAtField ? null : false
    };
}

export function buildSoftDeleteFilter<T = Document>( softDelete?: ResolvedSoftDeleteConfig, includeDeleted?: boolean ): Filter<T> | undefined
{
    if( !softDelete || includeDeleted ){ return undefined }

    return { [softDelete.field] : { $in : [ null, false ] } } as unknown as Filter<T>;
}

export function buildSoftDeleteUpdate<T = Document>(
    softDelete: ResolvedSoftDeleteConfig,
    timestamps?: ResolvedTimestampsConfig,
    now: Date = new Date()
): UpdateFilter<T>
{
    const setFields: Record<string, any> =
    {
        [softDelete.field] : softDelete.field === softDelete.deletedAtField ? now : true
    };

    if( softDelete.deletedAtField )
    {
        setFields[softDelete.deletedAtField] = now;
    }

    if( timestamps?.updatedAt )
    {
        setFields[timestamps.updatedAt] = now;
    }

    return { $set : setFields } as unknown as UpdateFilter<T>;
}

export function buildRestoreUpdate<T = Document>(
    softDelete: ResolvedSoftDeleteConfig,
    timestamps?: ResolvedTimestampsConfig,
    now: Date = new Date()
): UpdateFilter<T>
{
    const setFields: Record<string, any> =
    {
        [softDelete.field] : softDelete.field === softDelete.deletedAtField ? null : false
    };

    if( softDelete.deletedAtField && softDelete.deletedAtField !== softDelete.field )
    {
        setFields[softDelete.deletedAtField] = null;
    }

    if( timestamps?.updatedAt )
    {
        setFields[timestamps.updatedAt] = now;
    }

    return { $set : setFields } as unknown as UpdateFilter<T>;
}

export function defaultIndexName( keys: ModelIndexSpecification ): string
{
    return Object.entries( keys ).map(([ field, dir ]) => `${field}_${String( dir )}` ).join( '_' );
}

export function normalizeModelIndexes(
    indexes: ModelIndexDefinition<any>[] | undefined,
    prefix?: string
): NormalizedModelIndex[]
{
    if( !indexes?.length ){ return [] }

    return indexes.map(( def: any ) =>
    {
        const hasKeyProp = def && typeof def === 'object' && (( 'key' in def && typeof def.key === 'object' ) || ( 'keys' in def && typeof def.keys === 'object' ));
        const rawKeySpec: ModelIndexSpecification = hasKeyProp ? ( def.key ?? def.keys ) : def;
        const { key: _k, keys: _ks, options: nestedOptions, ...topLevelOptions } = hasKeyProp ? def : { key : undefined, keys : undefined, options : undefined };
        const mergedOptions = { ...topLevelOptions, ...( nestedOptions ?? {}) };
        const key: ModelIndexSpecification = {};

        for( const [ field, dir ] of Object.entries( rawKeySpec ))
        {
            if( prefix )
            {
                const normalizedKey = field === '_root' || field.startsWith( '_root.' )
                    ? field.replace( /^_root\.?/, '' )
                    : ( field.startsWith( `${prefix}.` ) ? field : `${prefix}.${field}` );

                key[normalizedKey] = dir;
            }
            else
            {
                key[field] = dir;
            }
        }

        const name = mergedOptions.name ?? defaultIndexName( key );

        return {
            key,
            name,
            options : { ...mergedOptions, name }
        };
    });
}
