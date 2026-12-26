import { Binary, Decimal128, Long, ObjectId, UUID } from 'mongodb';
import { isForeignObjectIdLike, isLibraryObjectId } from './helpers/mongo.js';

export type ModelCacheBatchGetEntry =
    {
        key  : string
        ids? : string[]
    };

export type ModelCacheBatchSetEntry<T = unknown> =
    {
        key   : string
        value : T
        ids?  : string[]
    };

export interface ModelExternalCacheStore
{
    get( key: string ): unknown | undefined | Promise<unknown | undefined>
    getMany?( keys: string[]): Array<unknown | undefined> | Record<string, unknown> | Map<string, unknown> | Promise<Array<unknown | undefined> | Record<string, unknown> | Map<string, unknown>>
    set( key: string, value: unknown, ttlMs?: number, ids?: string[]): void | Promise<void>
    setMany?( entries: ModelCacheBatchSetEntry[], ttlMs?: number ): void | Promise<void>
    invalidateIds?( ids: string[]): string[] | void | Promise<string[] | void>
    delete?( key: string | string[]): void | Promise<void>
    clear?( prefix?: string ): void | Promise<void>
}

export type ModelCacheStats =
    {
        enabled       : boolean
        hits          : number
        misses        : number
        sets          : number
        invalidations : number
        clears        : number
        size          : number
        hitRate       : number
    };

export type ModelCacheOptions =
    {
        ttl?          : number
        maxTTL?       : number
        sliding?      : boolean
        maxSize?      : number
        clone?        : boolean
        namespace?    : string
        singleflight? : boolean
        store?        : ModelExternalCacheStore
    };

export interface ModelCacheInstance
{
    get( key: string ): unknown | undefined
    getMany?( keys: string[]): Array<unknown | undefined>
    set( key: string, value: unknown, ids?: string[]): void
    setMany?( entries: ModelCacheBatchSetEntry[]): void
    invalidateIds( ids: string[]): string[]
    clear(): void
    stats?(): ModelCacheStats
}

export type ModelCacheConfig = boolean | ModelCacheOptions | ModelCacheInstance;

type CacheEntry =
    {
        value     : unknown
        createdAt : number
        expiresAt : number
        ids       : string[]
    };

function isCustomCacheInstance( config: ModelCacheConfig ): config is ModelCacheInstance
{
    return typeof config === 'object'
        && config !== null
        && typeof ( config as ModelCacheInstance ).get === 'function'
        && typeof ( config as ModelCacheInstance ).set === 'function'
        && typeof ( config as ModelCacheInstance ).invalidateIds === 'function'
        && typeof ( config as ModelCacheInstance ).clear === 'function';
}

const IMMUTABLE_BSON_TYPES = new Set([ 'Decimal128', 'Long', 'Int32', 'Double', 'Timestamp', 'MinKey', 'MaxKey', 'BSONRegExp', 'BSONSymbol', 'Code' ]);

function cloneCachedValueInternal<T>( value: T, seen: WeakMap<object, unknown> ): T
{
    if( value === null || typeof value !== 'object' ){ return value }

    const existing = seen.get( value as object );

    if( existing !== undefined ){ return existing as T }

    if( Array.isArray( value ))
    {
        const len = value.length;
        const cloned = new Array( len );

        seen.set( value, cloned );

        for( let i = 0; i < len; i++ )
        {
            cloned[i] = cloneCachedValueInternal( value[i], seen );
        }

        return cloned as unknown as T;
    }

    if( value.constructor === Object && !( '_bsontype' in value ))
    {
        const cloned: Record<string, unknown> = {};
        const rec = value as Record<string, unknown>;

        seen.set( value, cloned );

        for( const key in rec )
        {
            cloned[key] = cloneCachedValueInternal( rec[key], seen );
        }

        return cloned as T;
    }

    if( isLibraryObjectId( value )){ return new ObjectId( value.toHexString()) as unknown as T }

    if( isForeignObjectIdLike( value )){ return new ObjectId( String( value )) as unknown as T }

    if( value instanceof Date ){ return new Date( value.getTime()) as unknown as T }

    if( value instanceof RegExp ){ return new RegExp( value.source, value.flags ) as unknown as T }

    if( Buffer.isBuffer( value )){ return Buffer.from( value ) as unknown as T }

    if( value instanceof ArrayBuffer ){ return value.slice( 0 ) as unknown as T }

    if( ArrayBuffer.isView( value ))
    {
        if( value instanceof DataView )
        {
            return new DataView( value.buffer.slice( value.byteOffset, value.byteOffset + value.byteLength )) as unknown as T;
        }

        const TypedCtor = value.constructor as new ( src: ArrayBufferView ) => ArrayBufferView;

        return new TypedCtor( value ) as unknown as T;
    }

    if( value instanceof Map )
    {
        const clonedMap = new Map();

        seen.set( value, clonedMap );

        for( const [ k, v ] of value.entries())
        {
            clonedMap.set( cloneCachedValueInternal( k, seen ), cloneCachedValueInternal( v, seen ));
        }

        return clonedMap as unknown as T;
    }

    if( value instanceof Set )
    {
        const clonedSet = new Set();

        seen.set( value, clonedSet );

        for( const item of value.values())
        {
            clonedSet.add( cloneCachedValueInternal( item, seen ));
        }

        return clonedSet as unknown as T;
    }

    if( '_bsontype' in value && typeof ( value as any )._bsontype === 'string' )
    {
        const bsonType = ( value as any )._bsontype as string;

        if( bsonType === 'Binary' && ( value as any ).buffer instanceof Uint8Array )
        {
            const BinaryCtor = value.constructor as new ( buf: Uint8Array, subType?: number ) => unknown;

            return new BinaryCtor( Uint8Array.from(( value as any ).buffer ), ( value as any ).sub_type ) as T;
        }

        if( bsonType === 'UUID' && typeof ( value as any ).toHexString === 'function' )
        {
            const UuidCtor = value.constructor as new ( input: string ) => unknown;

            return new UuidCtor(( value as any ).toString()) as T;
        }

        if( IMMUTABLE_BSON_TYPES.has( bsonType ))
        {
            return value;
        }
    }

    const proto = Object.getPrototypeOf( value );
    const cloned: Record<string, unknown> = proto && proto !== Object.prototype
        ? Object.create( proto )
        : {};
    const rec = value as Record<string, unknown>;

    seen.set( value, cloned );

    for( const key of Object.keys( rec ))
    {
        cloned[key] = cloneCachedValueInternal( rec[key], seen );
    }

    return cloned as T;
}

export function cloneCachedValue<T>( value: T ): T
{
    if( value === null || typeof value !== 'object' ){ return value }

    return cloneCachedValueInternal( value, new WeakMap<object, unknown>());
}

export function buildCacheKey( conversion: string, id: string, scopeKey?: string, namespace?: string ): string
{
    const base = scopeKey ? `${conversion}:${id}:${scopeKey}` : `${conversion}:${id}`;

    return namespace ? `${namespace}:${base}` : base;
}

function isDirectIdCandidate( value: unknown ): boolean
{
    if( typeof value === 'string' || typeof value === 'number' ){ return true }

    if( isLibraryObjectId( value ) || isForeignObjectIdLike( value )){ return true }

    if( typeof value === 'object' && value !== null && !Array.isArray( value ))
    {
        const keys = Object.keys( value );

        return keys.length === 1 && keys[0] === '$oid' && typeof ( value as { $oid? : unknown }).$oid === 'string';
    }

    return false;
}

function normalizeCandidate( value: unknown, normalizeId: ( id: any ) => string ): string
{
    if( typeof value === 'object' && value !== null && '$oid' in value && typeof ( value as { $oid? : unknown }).$oid === 'string' )
    {
        return normalizeId(( value as { $oid : string }).$oid );
    }

    return normalizeId( value );
}

function extractFieldTargetIds( fieldCondition: unknown, normalizeId: ( id: any ) => string ): string[]
{
    if( isDirectIdCandidate( fieldCondition )){ return [ normalizeCandidate( fieldCondition, normalizeId ) ] }

    if( typeof fieldCondition !== 'object' || fieldCondition === null || Array.isArray( fieldCondition ) || fieldCondition instanceof RegExp || fieldCondition instanceof Date )
    {
        return [];
    }

    const opObj = fieldCondition as Record<string, unknown>;
    const opKeys = Object.keys( opObj );

    if( opKeys.length === 0 || !opKeys.every( k => k === '$eq' || k === '$in' )){ return [] }

    const ids: string[] = [];

    if( '$eq' in opObj )
    {
        if( !isDirectIdCandidate( opObj.$eq )){ return [] }

        ids.push( normalizeCandidate( opObj.$eq, normalizeId ));
    }

    if( '$in' in opObj )
    {
        if( !Array.isArray( opObj.$in ) || opObj.$in.length === 0 ){ return [] }

        for( const item of opObj.$in )
        {
            if( !isDirectIdCandidate( item )){ return [] }

            ids.push( normalizeCandidate( item, normalizeId ));
        }
    }

    return ids;
}

export function extractTargetIdsFromFilter(
    match: unknown,
    idField: '_id' | 'id',
    normalizeId: ( id: any ) => string,
    allowIdAlias: boolean = true
): string[]
{
    if( typeof match !== 'object' || match === null || Array.isArray( match )){ return [] }

    const record = match as Record<string, unknown>;

    if( 'filter' in record && !( idField in record ) && !( allowIdAlias && idField === '_id' && 'id' in record ) && !( '$and' in record ) && !( '$or' in record ))
    {
        return extractTargetIdsFromFilter( record.filter, idField, normalizeId, allowIdAlias );
    }

    const collected: string[] = [];

    if( idField in record )
    {
        collected.push( ...extractFieldTargetIds( record[idField], normalizeId ));
    }
    else if( allowIdAlias && idField === '_id' && 'id' in record )
    {
        collected.push( ...extractFieldTargetIds( record.id, normalizeId ));
    }

    if( Array.isArray( record.$and ))
    {
        for( const branch of record.$and )
        {
            collected.push( ...extractTargetIdsFromFilter( branch, idField, normalizeId, allowIdAlias ));
        }
    }

    if( Array.isArray( record.$or ) && record.$or.length > 0 )
    {
        const branchResults = record.$or.map( branch => extractTargetIdsFromFilter( branch, idField, normalizeId, allowIdAlias ));

        if( branchResults.every( ids => ids.length > 0 ))
        {
            for( const ids of branchResults )
            {
                collected.push( ...ids );
            }
        }
    }

    return Array.from( new Set( collected ));
}

export class ModelCache implements ModelCacheInstance
{
    #delegate?    : ModelCacheInstance;
    #store?       : ModelExternalCacheStore;
    #entries = new Map<string, CacheEntry>();
    #idIndex = new Map<string, Set<string>>();
    #inflightGets = new Map<string, Promise<unknown>>();
    #inflightLoads = new Map<string, Promise<unknown>>();
    #knownConversions = new Set<string>([ 'dto' ]);
    #ttl          : number;
    #maxTTL?      : number;
    #sliding      : boolean;
    #maxSize?     : number;
    #clone        : boolean;
    #namespace?   : string;
    #singleflight : boolean;
    #hits = 0;
    #misses = 0;
    #sets = 0;
    #invalidations = 0;
    #clears = 0;
    #generation = 0;

    constructor( config: ModelCacheConfig = true )
    {
        if( isCustomCacheInstance( config ))
        {
            this.#delegate = config;
            this.#ttl = 60_000;
            this.#sliding = false;
            this.#clone = true;
            this.#singleflight = true;

            return;
        }

        const options: ModelCacheOptions = typeof config === 'object' && config !== null ? config : {};

        this.#ttl = options.ttl ?? 60_000;
        this.#maxTTL = options.maxTTL;
        this.#sliding = options.sliding ?? false;
        this.#maxSize = options.maxSize;
        this.#clone = options.clone ?? true;
        this.#namespace = options.namespace;
        this.#singleflight = options.singleflight ?? true;
        this.#store = options.store;
    }

    get hasAsyncStore(): boolean
    {
        return Boolean( this.#store );
    }

    get namespace(): string | undefined
    {
        return this.#namespace;
    }

    #toStoreKey( key: string ): string
    {
        return this.#namespace ? `${this.#namespace}:${key}` : key;
    }

    #fromStoreKey( storeKey: string ): string
    {
        if( this.#namespace && storeKey.startsWith( `${this.#namespace}:` ))
        {
            return storeKey.slice( this.#namespace.length + 1 );
        }

        return storeKey;
    }

    #toStoreIds( ids: string[]): string[]
    {
        return this.#namespace ? ids.map( id => `${this.#namespace}:${id}` ) : ids;
    }

    #recordConversionFromKey( key: string ): void
    {
        const colonIdx = key.indexOf( ':' );

        if( colonIdx > 0 )
        {
            this.#knownConversions.add( key.slice( 0, colonIdx ));
        }
    }

    #buildFallbackStoreKeysForIds( ids: string[], localEvictedKeys: string[]): string[]
    {
        const keySet = new Set<string>( localEvictedKeys.map( k => this.#toStoreKey( k )));

        for( const id of ids )
        {
            for( const conv of this.#knownConversions )
            {
                keySet.add( this.#toStoreKey( buildCacheKey( conv, id )));
            }
        }

        return Array.from( keySet );
    }

    stats(): ModelCacheStats
    {
        if( this.#delegate?.stats ){ return this.#delegate.stats() }

        const total = this.#hits + this.#misses;

        return {
            enabled       : true,
            hits          : this.#hits,
            misses        : this.#misses,
            sets          : this.#sets,
            invalidations : this.#invalidations,
            clears        : this.#clears,
            size          : this.#entries.size,
            hitRate       : total > 0 ? this.#hits / total : 0
        };
    }

    get<T = unknown>( key: string ): T | undefined
    {
        if( this.#delegate )
        {
            const val = this.#delegate.get( key );

            if( val !== undefined )
            {
                this.#hits++;

                return ( this.#clone ? cloneCachedValue( val ) : val ) as T;
            }

            this.#misses++;

            return undefined;
        }

        const entry = this.#entries.get( key );

        if( !entry )
        {
            this.#misses++;

            return undefined;
        }

        const now = Date.now();

        if( now >= entry.expiresAt )
        {
            this.#deleteKey( key, entry );
            this.#misses++;

            return undefined;
        }

        if( this.#sliding )
        {
            const nextExpiry = now + this.#ttl;
            entry.expiresAt = this.#maxTTL !== undefined
                ? Math.min( nextExpiry, entry.createdAt + this.#maxTTL )
                : nextExpiry;
        }

        // Refresh LRU order when maxSize is configured
        if( this.#maxSize !== undefined && this.#entries.size > 1 )
        {
            this.#entries.delete( key );
            this.#entries.set( key, entry );
        }

        this.#hits++;

        return ( this.#clone ? cloneCachedValue( entry.value ) : entry.value ) as T;
    }

    #effectiveStoreTTL(): number
    {
        return this.#maxTTL !== undefined ? Math.min( this.#ttl, this.#maxTTL ) : this.#ttl;
    }

    #namespacePrefix(): string | undefined
    {
        return this.#namespace ? `${this.#namespace}:` : undefined;
    }

    async getAsync<T = unknown>( key: string, ids: string[] = []): Promise<T | undefined>
    {
        const local = this.get<T>( key );

        if( local !== undefined || !this.#store ){ return local }

        const startGen = this.#generation;
        const storeKey = this.#toStoreKey( key );
        let externalVal: unknown;

        if( this.#singleflight )
        {
            let inflight = this.#inflightGets.get( storeKey );

            if( !inflight )
            {
                inflight = Promise.resolve( this.#store.get( storeKey )).finally(() =>
                {
                    this.#inflightGets.delete( storeKey );
                });
                this.#inflightGets.set( storeKey, inflight );
            }

            externalVal = await inflight;
        }
        else
        {
            externalVal = await this.#store.get( storeKey );
        }

        if( externalVal !== undefined )
        {
            this.#misses--;
            this.#hits++;

            if( this.#generation === startGen )
            {
                this.#setLocal( key, externalVal, ids );
            }

            return ( this.#clone ? cloneCachedValue( externalVal ) : externalVal ) as T;
        }

        return undefined;
    }

    async getOrLoadAsync<T = unknown>(
        key: string,
        ids: string[],
        loader: () => Promise<T>
    ): Promise<T>
    {
        const existingInflight = this.#singleflight
            ? this.#inflightLoads.get( key ) as Promise<T> | undefined
            : undefined;

        if( existingInflight )
        {
            const resolved = await existingInflight;

            if( resolved !== undefined && resolved !== null )
            {
                this.#hits++;

                return ( this.#clone ? cloneCachedValue( resolved ) : resolved );
            }

            return resolved;
        }

        const cached = await this.getAsync<T>( key, ids );

        if( cached !== undefined ){ return cached }

        const startGen = this.#generation;

        if( !this.#singleflight )
        {
            const loaded = await loader();

            if( loaded !== undefined && loaded !== null && this.#generation === startGen )
            {
                await this.setAsync( key, loaded, ids );
            }

            return loaded;
        }

        let inflight = this.#inflightLoads.get( key ) as Promise<T> | undefined;
        let isLeader = false;

        if( !inflight )
        {
            isLeader = true;
            inflight = ( async() =>
            {
                const loaded = await loader();

                if( loaded !== undefined && loaded !== null && this.#generation === startGen )
                {
                    await this.setAsync( key, loaded, ids );
                }

                return loaded;
            })().finally(() =>
            {
                this.#inflightLoads.delete( key );
            });
            this.#inflightLoads.set( key, inflight );
        }

        const resolved = await inflight;

        if( !isLeader && resolved !== undefined && resolved !== null )
        {
            this.#misses = Math.max( 0, this.#misses - 1 );
            this.#hits++;

            return ( this.#clone ? cloneCachedValue( resolved ) : resolved );
        }

        return ( this.#clone && resolved !== undefined && resolved !== null ? cloneCachedValue( resolved ) : resolved );
    }

    getMany<T = unknown>( keys: string[]): Array<T | undefined>
    {
        if( keys.length === 0 ){ return [] }

        if( this.#delegate?.getMany )
        {
            const raw = this.#delegate.getMany( keys );
            const out = new Array<T | undefined>( keys.length );

            for( let i = 0; i < keys.length; i++ )
            {
                const val = raw[i];

                if( val !== undefined )
                {
                    this.#hits++;
                    out[i] = ( this.#clone ? cloneCachedValue( val ) : val ) as T;
                }
                else
                {
                    this.#misses++;
                    out[i] = undefined;
                }
            }

            return out;
        }

        const out = new Array<T | undefined>( keys.length );

        for( let i = 0; i < keys.length; i++ )
        {
            out[i] = this.get<T>( keys[i]! );
        }

        return out;
    }

    async getManyAsync<T = unknown>( entries: Array<string | ModelCacheBatchGetEntry> ): Promise<Array<T | undefined>>
    {
        const len = entries.length;

        if( len === 0 ){ return [] }

        const results = new Array<T | undefined>( len );
        const l1Misses: Array<{ index : number, key : string, ids : string[] }> = [];

        for( let i = 0; i < len; i++ )
        {
            const item = entries[i]!;
            const key = typeof item === 'string' ? item : item.key;
            const ids = typeof item === 'string' ? [] : ( item.ids ?? []);
            const local = this.get<T>( key );

            if( local !== undefined )
            {
                results[i] = local;
            }
            else
            {
                results[i] = undefined;
                l1Misses.push({ index : i, key, ids });
            }
        }

        if( l1Misses.length === 0 || !this.#store ){ return results }

        const startGen = this.#generation;
        let externalValues: Array<unknown | undefined>;

        if( typeof this.#store.getMany === 'function' )
        {
            const missKeys = new Array<string>( l1Misses.length );

            for( let i = 0; i < l1Misses.length; i++ )
            {
                missKeys[i] = this.#toStoreKey( l1Misses[i]!.key );
            }

            const rawBatch = await this.#store.getMany( missKeys );

            externalValues = new Array<unknown | undefined>( l1Misses.length );

            if( Array.isArray( rawBatch ))
            {
                for( let i = 0; i < l1Misses.length; i++ )
                {
                    externalValues[i] = rawBatch[i];
                }
            }
            else if( rawBatch instanceof Map )
            {
                for( let i = 0; i < l1Misses.length; i++ )
                {
                    externalValues[i] = rawBatch.get( missKeys[i]! );
                }
            }
            else if( rawBatch && typeof rawBatch === 'object' )
            {
                const rec = rawBatch as Record<string, unknown>;

                for( let i = 0; i < l1Misses.length; i++ )
                {
                    const key = missKeys[i]!;

                    externalValues[i] = Object.prototype.hasOwnProperty.call( rec, key ) ? rec[key] : undefined;
                }
            }
        }
        else
        {
            externalValues = await Promise.all( l1Misses.map( m => this.#store!.get( this.#toStoreKey( m.key ))));
        }

        for( let i = 0; i < l1Misses.length; i++ )
        {
            const externalVal = externalValues[i];

            if( externalVal !== undefined )
            {
                const miss = l1Misses[i]!;

                this.#misses--;
                this.#hits++;

                if( this.#generation === startGen )
                {
                    this.#setLocal( miss.key, externalVal, miss.ids );
                }

                results[miss.index] = ( this.#clone ? cloneCachedValue( externalVal ) : externalVal ) as T;
            }
        }

        return results;
    }

    #setLocal( key: string, value: unknown, ids: string[] = []): unknown
    {
        this.#recordConversionFromKey( key );
        const storedValue = this.#clone ? cloneCachedValue( value ) : value;
        const existing = this.#entries.get( key );

        if( existing )
        {
            this.#deleteKey( key, existing );
        }
        else if( this.#maxSize !== undefined && this.#maxSize > 0 && this.#entries.size >= this.#maxSize )
        {
            const oldestKey = this.#entries.keys().next().value;

            if( oldestKey !== undefined )
            {
                const oldestEntry = this.#entries.get( oldestKey );

                if( oldestEntry )
                {
                    this.#deleteKey( oldestKey, oldestEntry );
                }
            }
        }

        const now = Date.now();
        const initialExpiry = now + this.#ttl;
        const expiresAt = this.#maxTTL !== undefined
            ? Math.min( initialExpiry, now + this.#maxTTL )
            : initialExpiry;

        const copiedIds = ids.length > 0 ? [ ...ids ] : [];
        const entry: CacheEntry =
        {
            value     : storedValue,
            createdAt : now,
            expiresAt,
            ids       : copiedIds
        };

        this.#entries.set( key, entry );

        for( const id of copiedIds )
        {
            let keysForId = this.#idIndex.get( id );

            if( !keysForId )
            {
                keysForId = new Set<string>();
                this.#idIndex.set( id, keysForId );
            }

            keysForId.add( key );
        }

        return storedValue;
    }

    set( key: string, value: unknown, ids: string[] = []): void
    {
        this.#sets++;

        if( this.#delegate )
        {
            const storedValue = this.#clone ? cloneCachedValue( value ) : value;

            this.#delegate.set( key, storedValue, ids );

            return;
        }

        const storedValue = this.#setLocal( key, value, ids );

        if( this.#store )
        {
            void Promise.resolve( this.#store.set( this.#toStoreKey( key ), storedValue, this.#effectiveStoreTTL(), this.#toStoreIds( ids ))).catch(() => {});
        }
    }

    async setAsync( key: string, value: unknown, ids: string[] = []): Promise<void>
    {
        if( !this.#store )
        {
            this.set( key, value, ids );

            return;
        }

        this.#sets++;
        const storedValue = this.#setLocal( key, value, ids );
        await this.#store.set( this.#toStoreKey( key ), storedValue, this.#effectiveStoreTTL(), this.#toStoreIds( ids ));
    }

    setMany( entries: ModelCacheBatchSetEntry[]): void
    {
        if( entries.length === 0 ){ return }

        if( this.#delegate )
        {
            this.#sets += entries.length;

            if( typeof this.#delegate.setMany === 'function' )
            {
                const prepared = entries.map( e => (
                    {
                        key   : e.key,
                        value : this.#clone ? cloneCachedValue( e.value ) : e.value,
                        ids   : e.ids
                    }));

                this.#delegate.setMany( prepared );
            }
            else
            {
                for( let i = 0; i < entries.length; i++ )
                {
                    const e = entries[i]!;
                    const storedValue = this.#clone ? cloneCachedValue( e.value ) : e.value;

                    this.#delegate.set( e.key, storedValue, e.ids );
                }
            }

            return;
        }

        this.#sets += entries.length;
        const storedEntries = new Array<ModelCacheBatchSetEntry>( entries.length );

        for( let i = 0; i < entries.length; i++ )
        {
            const e = entries[i]!;
            const storedValue = this.#setLocal( e.key, e.value, e.ids ?? []);

            storedEntries[i] =
            {
                key   : this.#toStoreKey( e.key ),
                value : storedValue,
                ids   : e.ids ? this.#toStoreIds( e.ids ) : undefined
            };
        }

        if( this.#store )
        {
            const storeTtl = this.#effectiveStoreTTL();

            if( typeof this.#store.setMany === 'function' )
            {
                void Promise.resolve( this.#store.setMany( storedEntries, storeTtl )).catch(() => {});
            }
            else
            {
                for( let i = 0; i < storedEntries.length; i++ )
                {
                    const e = storedEntries[i]!;

                    void Promise.resolve( this.#store.set( e.key, e.value, storeTtl, e.ids )).catch(() => {});
                }
            }
        }
    }

    async setManyAsync( entries: ModelCacheBatchSetEntry[]): Promise<void>
    {
        if( entries.length === 0 ){ return }

        if( !this.#store )
        {
            this.setMany( entries );

            return;
        }

        this.#sets += entries.length;
        const storedEntries = new Array<ModelCacheBatchSetEntry>( entries.length );

        for( let i = 0; i < entries.length; i++ )
        {
            const e = entries[i]!;
            const storedValue = this.#setLocal( e.key, e.value, e.ids ?? []);

            storedEntries[i] =
            {
                key   : this.#toStoreKey( e.key ),
                value : storedValue,
                ids   : e.ids ? this.#toStoreIds( e.ids ) : undefined
            };
        }

        const storeTtl = this.#effectiveStoreTTL();

        if( typeof this.#store.setMany === 'function' )
        {
            await this.#store.setMany( storedEntries, storeTtl );
        }
        else
        {
            await Promise.all( storedEntries.map( e => this.#store!.set( e.key, e.value, storeTtl, e.ids )));
        }
    }

    #invalidateLocalIds( ids: string[]): string[]
    {
        const evictedKeys: string[] = [];

        for( const id of ids )
        {
            const keys = this.#idIndex.get( id );

            if( !keys ){ continue }

            this.#idIndex.delete( id );

            for( const key of keys )
            {
                const entry = this.#entries.get( key );

                if( entry )
                {
                    this.#deleteKey( key, entry );
                    evictedKeys.push( key );
                }
            }
        }

        return evictedKeys;
    }

    invalidateIdsLocal( ids: string[]): string[]
    {
        this.#invalidations++;
        this.#generation++;

        if( this.#delegate )
        {
            if( typeof ( this.#delegate as any ).invalidateIdsLocal === 'function' )
            {
                return ( this.#delegate as any ).invalidateIdsLocal( ids );
            }

            return this.#delegate.invalidateIds( ids );
        }

        return this.#invalidateLocalIds( ids );
    }

    invalidateIds( ids: string[]): string[]
    {
        this.#invalidations++;
        this.#generation++;

        if( this.#delegate ){ return this.#delegate.invalidateIds( ids ) }

        const evictedKeys = this.#invalidateLocalIds( ids );

        if( this.#store && ids.length > 0 )
        {
            if( typeof this.#store.invalidateIds === 'function' )
            {
                void Promise.resolve( this.#store.invalidateIds( this.#toStoreIds( ids ))).catch(() => {});
            }
            else if( typeof this.#store.delete === 'function' )
            {
                const storeKeys = this.#buildFallbackStoreKeysForIds( ids, evictedKeys );

                if( storeKeys.length > 0 )
                {
                    void Promise.resolve( this.#store.delete( storeKeys )).catch(() => {});
                }
            }
        }

        return evictedKeys;
    }

    async invalidateIdsAsync( ids: string[]): Promise<string[]>
    {
        if( !this.#store ){ return this.invalidateIds( ids ) }

        this.#invalidations++;
        this.#generation++;
        const evictedKeys = this.#invalidateLocalIds( ids );

        if( ids.length === 0 ){ return evictedKeys }

        if( typeof this.#store.invalidateIds === 'function' )
        {
            const storeEvicted = await this.#store.invalidateIds( this.#toStoreIds( ids ));

            if( Array.isArray( storeEvicted ) && storeEvicted.length > 0 )
            {
                const unprefixed = storeEvicted.map( k => this.#fromStoreKey( k ));

                return Array.from( new Set([ ...evictedKeys, ...unprefixed ]));
            }
        }
        else if( typeof this.#store.delete === 'function' )
        {
            const storeKeys = this.#buildFallbackStoreKeysForIds( ids, evictedKeys );

            if( storeKeys.length > 0 )
            {
                await this.#store.delete( storeKeys );
            }
        }

        return evictedKeys;
    }

    clearLocal(): void
    {
        this.#generation++;

        if( this.#delegate )
        {
            if( typeof ( this.#delegate as any ).clearLocal === 'function' )
            {
                ( this.#delegate as any ).clearLocal();
            }
            else
            {
                this.#delegate.clear();
            }

            return;
        }

        this.#entries.clear();
        this.#idIndex.clear();
    }

    clear(): void
    {
        this.#clears++;
        this.#generation++;

        if( this.#delegate )
        {
            this.#delegate.clear();

            return;
        }

        this.#entries.clear();
        this.#idIndex.clear();

        if( this.#store?.clear )
        {
            void Promise.resolve( this.#store.clear( this.#namespacePrefix())).catch(() => {});
        }
    }

    async clearAsync(): Promise<void>
    {
        if( !this.#store )
        {
            this.clear();

            return;
        }

        this.#clears++;
        this.#generation++;
        this.#entries.clear();
        this.#idIndex.clear();
        await this.#store.clear?.( this.#namespacePrefix());
    }

    #deleteKey( key: string, entry: CacheEntry ): void
    {
        this.#entries.delete( key );

        for( const id of entry.ids )
        {
            const keysForId = this.#idIndex.get( id );

            if( keysForId )
            {
                keysForId.delete( key );

                if( keysForId.size === 0 )
                {
                    this.#idIndex.delete( id );
                }
            }
        }
    }
}

export type InMemoryExternalCacheStoreOptions =
    {
        prefix?     : string
        maxSize?    : number
        defaultTTL? : number
    };

export class InMemoryExternalCacheStore implements ModelExternalCacheStore
{
    #entries = new Map<string, { value : unknown, expiresAt : number, ids : string[] }>();
    #idTags = new Map<string, Set<string>>();
    #prefix     : string;
    #maxSize?   : number;
    #defaultTTL : number;

    constructor( options: InMemoryExternalCacheStoreOptions = {})
    {
        this.#prefix = options.prefix ?? '';
        this.#maxSize = options.maxSize;
        this.#defaultTTL = options.defaultTTL ?? 60_000;
    }

    #fullKey( key: string ): string
    {
        return this.#prefix ? `${this.#prefix}${key}` : key;
    }

    #logicalKey( fullKey: string ): string
    {
        return this.#prefix && fullKey.startsWith( this.#prefix )
            ? fullKey.slice( this.#prefix.length )
            : fullKey;
    }

    get size(): number
    {
        return this.#entries.size;
    }

    async get( key: string ): Promise<unknown | undefined>
    {
        const fk = this.#fullKey( key );
        const entry = this.#entries.get( fk );

        if( !entry ){ return undefined }

        if( Date.now() >= entry.expiresAt )
        {
            this.#evictFullKey( fk, entry.ids );

            return undefined;
        }

        return cloneCachedValue( entry.value );
    }

    async getMany( keys: string[]): Promise<Array<unknown | undefined>>
    {
        return Promise.all( keys.map( k => this.get( k )));
    }

    async set( key: string, value: unknown, ttlMs?: number, ids: string[] = []): Promise<void>
    {
        const fk = this.#fullKey( key );
        const existing = this.#entries.get( fk );

        if( existing )
        {
            this.#evictFullKey( fk, existing.ids );
        }
        else if( this.#maxSize !== undefined && this.#maxSize > 0 && this.#entries.size >= this.#maxSize )
        {
            const oldest = this.#entries.keys().next().value;

            if( oldest !== undefined )
            {
                const oldEntry = this.#entries.get( oldest );

                this.#evictFullKey( oldest, oldEntry?.ids ?? []);
            }
        }

        const effectiveTtl = ttlMs !== undefined && ttlMs > 0 ? ttlMs : this.#defaultTTL;

        this.#entries.set( fk,
            {
                value     : cloneCachedValue( value ),
                expiresAt : Date.now() + effectiveTtl,
                ids       : [ ...ids ]
            });

        for( const id of ids )
        {
            const tagKey = this.#fullKey( `id:${id}` );
            let set = this.#idTags.get( tagKey );

            if( !set )
            {
                set = new Set<string>();
                this.#idTags.set( tagKey, set );
            }

            set.add( fk );
        }
    }

    async setMany( entries: ModelCacheBatchSetEntry[], ttlMs?: number ): Promise<void>
    {
        for( const entry of entries )
        {
            await this.set( entry.key, entry.value, ttlMs, entry.ids ?? []);
        }
    }

    async invalidateIds( ids: string[]): Promise<string[]>
    {
        const evictedLogical: string[] = [];

        for( const id of ids )
        {
            const tagKey = this.#fullKey( `id:${id}` );
            const fullKeys = this.#idTags.get( tagKey );

            if( !fullKeys ){ continue }

            this.#idTags.delete( tagKey );

            for( const fk of Array.from( fullKeys ))
            {
                const existing = this.#entries.get( fk );

                if( existing )
                {
                    this.#evictFullKey( fk, existing.ids );
                    evictedLogical.push( this.#logicalKey( fk ));
                }
            }
        }

        return Array.from( new Set( evictedLogical ));
    }

    async delete( key: string | string[]): Promise<void>
    {
        const keys = Array.isArray( key ) ? key : [ key ];

        for( const k of keys )
        {
            const fk = this.#fullKey( k );
            const existing = this.#entries.get( fk );

            if( existing )
            {
                this.#evictFullKey( fk, existing.ids );
            }
        }
    }

    async clear( prefix?: string ): Promise<void>
    {
        if( !prefix )
        {
            this.#entries.clear();
            this.#idTags.clear();

            return;
        }

        const fullPrefix = this.#fullKey( prefix );

        for( const [ fk, entry ] of Array.from( this.#entries.entries()))
        {
            if( fk.startsWith( fullPrefix ))
            {
                this.#evictFullKey( fk, entry.ids );
            }
        }
    }

    #evictFullKey( fk: string, ids: string[]): void
    {
        this.#entries.delete( fk );

        for( const id of ids )
        {
            const tagKey = this.#fullKey( `id:${id}` );
            const set = this.#idTags.get( tagKey );

            if( set )
            {
                set.delete( fk );

                if( set.size === 0 )
                {
                    this.#idTags.delete( tagKey );
                }
            }
        }
    }
}

export interface RedisLikeClient
{
    get( key: string ): Promise<string | null | undefined>
    mGet?( keys: string[]): Promise<Array<string | null | undefined>>
    mget?( ...args: any[]): Promise<Array<string | null | undefined>>
    set( key: string, value: string, ...args: any[]): Promise<unknown>
    pSetEx?( key: string, ttlMs: number, value: string ): Promise<unknown>
    psetex?( key: string, ttlMs: number, value: string ): Promise<unknown>
    del( ...args: any[]): Promise<unknown>
    sAdd?( key: string, members: string | string[]): Promise<unknown>
    sadd?( key: string, ...members: any[]): Promise<unknown>
    sMembers?( key: string ): Promise<string[]>
    smembers?( key: string ): Promise<string[]>
    pExpire?( key: string, ttlMs: number ): Promise<unknown>
    pexpire?( key: string, ttlMs: number ): Promise<unknown>
    keys?( pattern: string ): Promise<string[]>
    scan?( ...args: any[]): Promise<[string | number, string[]] | { cursor : string | number, keys : string[] }>
}

export type RedisCacheStoreOptions =
    {
        prefix?      : string
        defaultTTL?  : number
        clientStyle? : 'auto' | 'node-redis' | 'ioredis'
        serializer?  :
        {
            serialize   : ( value: unknown ) => string
            deserialize : ( raw: string ) => unknown
        }
    };

function serializeCachePayload( value: unknown ): string
{
    if( value === undefined ){ return '{"$mmUndef":true}' }

    return JSON.stringify( value, function( _key, v )
    {
        const raw = this && typeof this === 'object' ? ( this as Record<string, unknown> )[_key] : v;

        if( raw instanceof Date )
        {
            const ms = raw.getTime();

            return { $mmDate : Number.isNaN( ms ) ? null : raw.toISOString() };
        }

        if( isLibraryObjectId( raw ) || isForeignObjectIdLike( raw ))
        {
            return { $mmOid : String( raw ) };
        }

        if( raw instanceof RegExp )
        {
            return { $mmRegExp : [ raw.source, raw.flags ] };
        }

        if( raw instanceof Map )
        {
            return { $mmMap : Array.from( raw.entries()) };
        }

        if( raw instanceof Set )
        {
            return { $mmSet : Array.from( raw.values()) };
        }

        if( Buffer.isBuffer( raw ))
        {
            return { $mmBuf : raw.toString( 'base64' ) };
        }

        if( raw instanceof Uint8Array )
        {
            return { $mmU8 : Buffer.from( raw.buffer, raw.byteOffset, raw.byteLength ).toString( 'base64' ) };
        }

        if( raw instanceof UUID )
        {
            return { $mmUuid : raw.toString() };
        }

        if( raw && typeof raw === 'object' && '_bsontype' in raw )
        {
            const bsonType = ( raw as { _bsontype? : string })._bsontype;

            if( bsonType === 'Decimal128' )
            {
                return { $mmDec : String( raw ) };
            }

            if( bsonType === 'Long' )
            {
                return { $mmLong : String( raw ) };
            }

            if( bsonType === 'Binary' )
            {
                const bin = raw as Binary;
                const bytes = Buffer.from( bin.buffer.buffer, bin.buffer.byteOffset, bin.position ?? bin.buffer.byteLength );

                return { $mmBin : [ bytes.toString( 'base64' ), bin.sub_type ?? 0 ] };
            }
        }

        return v;
    });
}

function deserializeCachePayload( raw: string ): unknown
{
    const parsed = JSON.parse( raw, ( _key, v ) =>
    {
        if( v && typeof v === 'object' && !Array.isArray( v ))
        {
            const keys = Object.keys( v );

            if( keys.length === 1 )
            {
                const k = keys[0]!;

                if( k === '$mmDate' )
                {
                    if( v.$mmDate === null ){ return new Date( NaN ) }

                    if( typeof v.$mmDate === 'string' ){ return new Date( v.$mmDate ) }
                }
                else if( k === '$mmOid' && typeof v.$mmOid === 'string' && ObjectId.isValid( v.$mmOid ))
                {
                    return new ObjectId( v.$mmOid );
                }
                else if( k === '$mmRegExp' && Array.isArray( v.$mmRegExp ) && typeof v.$mmRegExp[0] === 'string' )
                {
                    return new RegExp( v.$mmRegExp[0], typeof v.$mmRegExp[1] === 'string' ? v.$mmRegExp[1] : '' );
                }
                else if( k === '$mmMap' && Array.isArray( v.$mmMap ))
                {
                    return new Map( v.$mmMap );
                }
                else if( k === '$mmSet' && Array.isArray( v.$mmSet ))
                {
                    return new Set( v.$mmSet );
                }
                else if( k === '$mmBuf' && typeof v.$mmBuf === 'string' )
                {
                    return Buffer.from( v.$mmBuf, 'base64' );
                }
                else if( k === '$mmU8' && typeof v.$mmU8 === 'string' )
                {
                    const buf = Buffer.from( v.$mmU8, 'base64' );

                    return new Uint8Array( buf.buffer.slice( buf.byteOffset, buf.byteOffset + buf.byteLength ));
                }
                else if( k === '$mmDec' && typeof v.$mmDec === 'string' )
                {
                    return Decimal128.fromString( v.$mmDec );
                }
                else if( k === '$mmLong' && typeof v.$mmLong === 'string' )
                {
                    return Long.fromString( v.$mmLong );
                }
                else if( k === '$mmUuid' && typeof v.$mmUuid === 'string' )
                {
                    return new UUID( v.$mmUuid );
                }
                else if( k === '$mmBin' && Array.isArray( v.$mmBin ) && typeof v.$mmBin[0] === 'string' )
                {
                    return new Binary( Buffer.from( v.$mmBin[0], 'base64' ), typeof v.$mmBin[1] === 'number' ? v.$mmBin[1] : 0 );
                }
            }
        }

        return v;
    });

    if( parsed && typeof parsed === 'object' && !Array.isArray( parsed ) && Object.keys( parsed ).length === 1 && parsed.$mmUndef === true )
    {
        return undefined;
    }

    return parsed;
}

export class RedisCacheStore implements ModelExternalCacheStore
{
    #client      : RedisLikeClient;
    #prefix      : string;
    #defaultTTL  : number;
    #clientStyle : 'auto' | 'node-redis' | 'ioredis';
    #serializer  : { serialize : ( value: unknown ) => string, deserialize : ( raw: string ) => unknown };

    constructor( client: RedisLikeClient, options: RedisCacheStoreOptions = {})
    {
        this.#client = client;
        this.#prefix = options.prefix ?? 'mm:';
        this.#defaultTTL = options.defaultTTL ?? 60_000;
        this.#clientStyle = options.clientStyle ?? 'auto';
        this.#serializer = options.serializer ?? {
            serialize   : serializeCachePayload,
            deserialize : deserializeCachePayload
        };
    }

    #dataKey( key: string ): string
    {
        return `${this.#prefix}k:${key}`;
    }

    #logicalKey( dataKey: string ): string
    {
        const pfx = `${this.#prefix}k:`;

        return dataKey.startsWith( pfx ) ? dataKey.slice( pfx.length ) : dataKey;
    }

    #tagKey( id: string ): string
    {
        return `${this.#prefix}id:${id}`;
    }

    async #setWithTtl( redisKey: string, payload: string, ttlMs: number ): Promise<void>
    {
        if( ttlMs <= 0 )
        {
            await this.#client.set( redisKey, payload );

            return;
        }

        if( typeof this.#client.pSetEx === 'function' )
        {
            await this.#client.pSetEx( redisKey, ttlMs, payload );

            return;
        }

        if( typeof this.#client.psetex === 'function' )
        {
            await this.#client.psetex( redisKey, ttlMs, payload );

            return;
        }

        if( this.#clientStyle === 'ioredis' )
        {
            await this.#client.set( redisKey, payload, 'PX', ttlMs );

            return;
        }

        if( this.#clientStyle === 'node-redis' )
        {
            await this.#client.set( redisKey, payload, { PX : ttlMs });

            return;
        }

        // Auto-detect: try node-redis options object first, fall back to ioredis positional 'PX'
        try
        {
            await this.#client.set( redisKey, payload, { PX : ttlMs });
        }
        catch
        {
            await this.#client.set( redisKey, payload, 'PX', ttlMs );
        }
    }

    async #addTagMembers( tagKey: string, members: string[], ttlMs: number ): Promise<void>
    {
        if( members.length === 0 ){ return }

        if( typeof this.#client.sAdd === 'function' )
        {
            await this.#client.sAdd( tagKey, members );
        }
        else if( typeof this.#client.sadd === 'function' )
        {
            await this.#client.sadd( tagKey, ...members );
        }

        if( ttlMs > 0 )
        {
            if( typeof this.#client.pExpire === 'function' )
            {
                await this.#client.pExpire( tagKey, ttlMs );
            }
            else if( typeof this.#client.pexpire === 'function' )
            {
                await this.#client.pexpire( tagKey, ttlMs );
            }
        }
    }

    async #readTagMembers( tagKey: string ): Promise<string[]>
    {
        if( typeof this.#client.sMembers === 'function' )
        {
            return ( await this.#client.sMembers( tagKey )) ?? [];
        }

        if( typeof this.#client.smembers === 'function' )
        {
            return ( await this.#client.smembers( tagKey )) ?? [];
        }

        return [];
    }

    async #deleteRedisKeys( redisKeys: string[]): Promise<void>
    {
        if( redisKeys.length === 0 ){ return }

        if( redisKeys.length === 1 )
        {
            await this.#client.del( redisKeys[0]! );

            return;
        }

        const preferArrayArg = this.#clientStyle === 'node-redis'
            || ( this.#clientStyle === 'auto' && ( typeof this.#client.sMembers === 'function' || typeof this.#client.mGet === 'function' ));

        const CHUNK_SIZE = 500;

        for( let i = 0; i < redisKeys.length; i += CHUNK_SIZE )
        {
            const chunk = redisKeys.slice( i, i + CHUNK_SIZE );

            if( chunk.length === 1 )
            {
                await this.#client.del( chunk[0]! );
                continue;
            }

            if( preferArrayArg )
            {
                try
                {
                    await this.#client.del( chunk );
                }
                catch
                {
                    await this.#client.del( ...chunk );
                }
            }
            else
            {
                try
                {
                    await this.#client.del( ...chunk );
                }
                catch
                {
                    await this.#client.del( chunk );
                }
            }
        }
    }

    async get( key: string ): Promise<unknown | undefined>
    {
        const raw = await this.#client.get( this.#dataKey( key ));

        if( raw === null || raw === undefined ){ return undefined }

        return this.#serializer.deserialize( raw );
    }

    async getMany( keys: string[]): Promise<Array<unknown | undefined>>
    {
        if( keys.length === 0 ){ return [] }

        const dataKeys = keys.map( k => this.#dataKey( k ));
        let rawList: Array<string | null | undefined>;

        if( typeof this.#client.mGet === 'function' )
        {
            rawList = await this.#client.mGet( dataKeys );
        }
        else if( typeof this.#client.mget === 'function' )
        {
            rawList = await this.#client.mget( ...dataKeys );
        }
        else
        {
            rawList = await Promise.all( dataKeys.map( k => this.#client.get( k )));
        }

        return rawList.map( raw => ( raw === null || raw === undefined ? undefined : this.#serializer.deserialize( raw )));
    }

    async set( key: string, value: unknown, ttlMs?: number, ids: string[] = []): Promise<void>
    {
        const dataKey = this.#dataKey( key );
        const effectiveTtl = ttlMs !== undefined && ttlMs > 0 ? ttlMs : this.#defaultTTL;
        const payload = this.#serializer.serialize( value );

        await this.#setWithTtl( dataKey, payload, effectiveTtl );

        for( const id of ids )
        {
            await this.#addTagMembers( this.#tagKey( id ), [ dataKey ], effectiveTtl );
        }
    }

    async setMany( entries: ModelCacheBatchSetEntry[], ttlMs?: number ): Promise<void>
    {
        await Promise.all( entries.map( entry => this.set( entry.key, entry.value, ( entry as any ).ttl ?? ttlMs, entry.ids ?? [])));
    }

    async invalidateIds( ids: string[]): Promise<string[]>
    {
        if( ids.length === 0 ){ return [] }

        const dataKeysToDelete = new Set<string>();
        const tagKeysToDelete: string[] = [];

        for( const id of ids )
        {
            const tagKey = this.#tagKey( id );

            tagKeysToDelete.push( tagKey );
            const members = await this.#readTagMembers( tagKey );

            for( const member of members )
            {
                dataKeysToDelete.add( member );
            }
        }

        const allToDelete = [ ...dataKeysToDelete, ...tagKeysToDelete ];

        await this.#deleteRedisKeys( allToDelete );

        return Array.from( dataKeysToDelete ).map( dk => this.#logicalKey( dk ));
    }

    async delete( key: string | string[]): Promise<void>
    {
        const keys = Array.isArray( key ) ? key : [ key ];

        await this.#deleteRedisKeys( keys.map( k => this.#dataKey( k )));
    }

    async clear( prefix?: string ): Promise<void>
    {
        const pattern = prefix ? `${this.#prefix}k:${prefix}*` : `${this.#prefix}*`;

        if( typeof this.#client.scan === 'function' )
        {
            const isNodeRedis = this.#clientStyle === 'node-redis'
                || ( this.#clientStyle === 'auto' && ( typeof this.#client.sMembers === 'function' || typeof this.#client.mGet === 'function' || typeof this.#client.pSetEx === 'function' ));
            let cursor = '0';

            do
            {
                const scanRes = isNodeRedis
                    ? await this.#client.scan( cursor, { MATCH : pattern, COUNT : 100 })
                    : await this.#client.scan( cursor, 'MATCH', pattern, 'COUNT', 100 );
                const nextCursor = Array.isArray( scanRes ) ? String( scanRes[0]) : String(( scanRes as any )?.cursor ?? '0' );
                const keys = Array.isArray( scanRes ) ? ( scanRes[1] ?? []) : (( scanRes as any )?.keys ?? []);

                if( keys.length > 0 )
                {
                    await this.#deleteRedisKeys( keys );
                }

                cursor = nextCursor;
            }
            while( cursor !== '0' );

            return;
        }

        if( typeof this.#client.keys === 'function' )
        {
            const matched = await this.#client.keys( pattern );

            await this.#deleteRedisKeys( matched );
        }
    }
}
