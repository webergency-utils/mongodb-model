import { ClientSession, CollationOptions, Document, Filter, ObjectId, ReadPreferenceLike, UpdateFilter, UpdateOptions } from 'mongodb';
import { getCursor, isExclusionProjection, isForeignObjectIdLike, isLibraryObjectId, propertyModelTargetUpdateParams } from '../helpers/mongo.js';
import { ConverterManager } from '../converters.js';
import
{
    GetManyOptions,
    GetOptions,
    ListResult,
    ModelCollationConfig,
    ModelCreateOptions,
    ModelQueryExecutionOptions,
    PopulateSpec,
    PropertyModelUpdateResponse,
    WithTotal
}
    from '../types/external.js';

function hasOwnKeys( obj: object ): boolean
{
    for( const key in obj )
    {
        if( Object.prototype.hasOwnProperty.call( obj, key )){ return true }
    }

    return false;
}

export function combineMongoFilters<T = Document>( ...filters: Array<Filter<T> | Document | undefined | null> ): Filter<T> | undefined
{
    let first: Filter<T> | undefined;
    let nonEmpty: Filter<T>[] | undefined;

    for( let i = 0; i < filters.length; i++ )
    {
        const f = filters[i];

        if( f && typeof f === 'object' && hasOwnKeys( f ))
        {
            if( first === undefined )
            {
                first = f as Filter<T>;
            }
            else
            {
                nonEmpty ??= [ first ];
                nonEmpty.push( f as Filter<T> );
            }
        }
    }

    if( nonEmpty ){ return { $and : nonEmpty } as unknown as Filter<T> }

    return first;
}

export function mergeSortIntoInclusionProjection( projection: Document | undefined, sort: Document ): Document | undefined
{
    if( !projection || typeof projection !== 'object' || Array.isArray( projection )){ return projection }

    try
    {
        if( isExclusionProjection( projection )){ return projection }
    }
    catch
    {
        return projection;
    }

    const projKeys = Object.keys( projection );

    if( projKeys.length === 0 || ( projKeys.length === 1 && projKeys[0] === '_id' && !projection._id )){ return projection }

    let extra: Record<string, any> | undefined;

    for( const sortKey of Object.keys( sort ))
    {
        if( sortKey === '_id' && projection._id !== 0 && projection._id !== false ){ continue }

        if( sortKey.startsWith( '_root.' ))
        {
            const rootField = sortKey.slice( 6 );
            const existingRoot = projection._root ?? extra?._root;

            if( existingRoot === 1 || existingRoot === true ){ continue }

            if( existingRoot && typeof existingRoot === 'object' && !Array.isArray( existingRoot ))
            {
                const rk = Object.keys( existingRoot );

                if( rk.some( k => k === rootField || rootField.startsWith( k + '.' ) || k.startsWith( rootField + '.' ))){ continue }

                extra ??= {};
                extra._root = { ...existingRoot, [rootField] : 1 };
            }
            else if( existingRoot === undefined )
            {
                extra ??= {};
                extra._root = { [rootField] : 1 };
            }

            continue;
        }

        const extraKeys = extra ? Object.keys( extra ) : [];
        const hasOverlap = projKeys.some( pk => pk === sortKey || sortKey.startsWith( pk + '.' ) || pk.startsWith( sortKey + '.' ))
            || extraKeys.some( ek => ek === sortKey || sortKey.startsWith( ek + '.' ) || ek.startsWith( sortKey + '.' ));

        if( !hasOverlap )
        {
            extra ??= {};
            extra[sortKey] = 1;
        }
    }

    return extra ? { ...projection, ...extra } : projection;
}

export function attachListMetadata<T>(
    items: T[],
    total: number | undefined,
    cursors: { prev? : string, next? : string }
): WithTotal<T[]>
{
    const nextCursor = cursors.next ? `next:${cursors.next}` : undefined;
    const prevCursor = cursors.prev ? `prev:${cursors.prev}` : undefined;

    Object.defineProperties( items,
        {
            items      : { value : items, enumerable : false, writable : false, configurable : true },
            total      : { value : total, enumerable : false, writable : false, configurable : true },
            cursors    : { value : cursors, enumerable : false, writable : false, configurable : true },
            nextCursor : { value : nextCursor, enumerable : false, writable : false, configurable : true },
            prevCursor : { value : prevCursor, enumerable : false, writable : false, configurable : true }
        });

    return items as WithTotal<T[]>;
}

export function normalizeCursorOption( options?: { cursor? : string, after? : string, before? : string }): string | undefined
{
    if( !options ){ return undefined }

    if( options.cursor !== undefined ){ return options.cursor }

    if( options.after !== undefined )
    {
        return options.after.startsWith( 'next:' ) || options.after.startsWith( 'prev:' )
            ? options.after
            : `next:${options.after}`;
    }

    if( options.before !== undefined )
    {
        return options.before.startsWith( 'prev:' ) || options.before.startsWith( 'next:' )
            ? options.before
            : `prev:${options.before}`;
    }

    return undefined;
}

export function attachCursorToItem<T>(
    dto: T,
    dbe: Document,
    sort: Document,
    cursorSecret?: string | Buffer,
    cursorNullSafe?: boolean
): T & { $cursor? : string }
{
    if( dto && typeof dto === 'object' )
    {
        const cursorOpts = cursorSecret !== undefined || cursorNullSafe !== undefined
            ? {
                ...( cursorSecret !== undefined ? { secret : cursorSecret } : {}),
                ...( cursorNullSafe !== undefined ? { nullSafe : cursorNullSafe } : {})
            }
            : undefined;

        if( dto === dbe )
        {
            Object.defineProperty( dto, '$cursor',
                {
                    value        : getCursor( dbe, sort, cursorOpts ),
                    enumerable   : false,
                    writable     : true,
                    configurable : true
                });
        }
        else
        {
            let cached: string | undefined;
            let hasValue = false;

            Object.defineProperty( dto, '$cursor',
                {
                    get()
                    {
                        if( !hasValue )
                        {
                            cached = getCursor( dbe, sort, cursorOpts );
                            hasValue = true;
                        }

                        return cached;
                    },
                    set( val: string | undefined )
                    {
                        cached = val;
                        hasValue = true;
                    },
                    enumerable   : false,
                    configurable : true
                });
        }
    }

    return dto as T & { $cursor? : string };
}

const CREATE_OPTION_KEYS = new Set([ 'duplicateIgnore', 'maxRetries', 'verifyUniqueness', 'access', 'context', 'traceID', 'session' ]);
const FIND_OPTION_KEYS = new Set([ 'filter', 'smartFilter', 'populate', 'cursor', 'after', 'before', 'cursorNullSafe', 'includeDeleted', 'access', 'context', 'traceID', 'session', 'collation', 'maxTimeMS', 'hint', 'readPreference' ]);
const PRIMARY_FIND_OPTION_KEYS = new Set([ 'filter', 'smartFilter', 'populate', 'cursor', 'after', 'before', 'cursorNullSafe', 'includeDeleted', 'access', 'session', 'collation', 'maxTimeMS', 'hint', 'readPreference' ]);
const FIELD_LEVEL_QUERY_OPERATORS = new Set(
    [
        '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin',
        '$regex', '$options', '$exists', '$type', '$mod',
        '$all', '$elemMatch', '$size', '$not',
        '$bitsAllClear', '$bitsAllSet', '$bitsAnyClear', '$bitsAnySet'
    ]);

function isPlainNonSpecialObject( v: unknown ): v is Record<string, unknown>
{
    return typeof v === 'object'
        && v !== null
        && !Array.isArray( v )
        && !( v instanceof Date )
        && !( v instanceof RegExp )
        && !isLibraryObjectId( v )
        && !isForeignObjectIdLike( v );
}

export function isCreateOptionsObject( v: unknown ): v is ModelCreateOptions
{
    if( !isPlainNonSpecialObject( v )){ return false }

    const keys = Object.keys( v );

    if( keys.length === 0 || !keys.every( k => CREATE_OPTION_KEYS.has( k ))){ return false }

    if( 'duplicateIgnore' in v && v.duplicateIgnore !== undefined && typeof v.duplicateIgnore !== 'boolean' ){ return false }

    if( 'maxRetries' in v && v.maxRetries !== undefined && typeof v.maxRetries !== 'number' ){ return false }

    if( 'verifyUniqueness' in v && v.verifyUniqueness !== undefined && typeof v.verifyUniqueness !== 'boolean' ){ return false }

    if( 'access' in v && v.access !== undefined && v.access !== false && typeof v.access !== 'string' ){ return false }

    if( 'traceID' in v && v.traceID !== undefined && typeof v.traceID !== 'string' ){ return false }

    if( 'context' in v && v.context !== undefined && !isPlainNonSpecialObject( v.context )){ return false }

    if( 'session' in v && v.session !== undefined && ( !isPlainNonSpecialObject( v.session ) || Object.keys( v.session ).some( k => k.startsWith( '$' )))){ return false }

    return true;
}

export function resolveCreateFromArgs<ID>(
    fromMap: Record<string, unknown> | undefined,
    fromKeyOrId?: string | ID | ModelCreateOptions,
    idOrOptions?: ID | ModelCreateOptions,
    options?: ModelCreateOptions
): { fromKey? : string, explicitId? : ID, resolvedOptions? : ModelCreateOptions }
{
    if( isCreateOptionsObject( fromKeyOrId )){ return { resolvedOptions : fromKeyOrId } }

    const isKnownKey = typeof fromKeyOrId === 'string' && Boolean( fromMap && fromKeyOrId in fromMap );
    const isInferredKey = typeof fromKeyOrId === 'string' && !isKnownKey && (
        ( idOrOptions !== undefined && !isCreateOptionsObject( idOrOptions ))
        || options !== undefined
        || !fromMap
        || ( !( 'default' in fromMap ) && ( Object.keys( fromMap ).length !== 1 || !ObjectId.isValid( fromKeyOrId )))
    );

    if( isKnownKey || isInferredKey )
    {
        if( isCreateOptionsObject( idOrOptions )){ return { fromKey : fromKeyOrId as string, resolvedOptions : idOrOptions } }

        return {
            fromKey         : fromKeyOrId as string,
            explicitId      : idOrOptions as ID | undefined,
            resolvedOptions : options
        };
    }

    return {
        explicitId      : fromKeyOrId as ID | undefined,
        resolvedOptions : isCreateOptionsObject( idOrOptions ) ? idOrOptions : options
    };
}

export function resolveCreateManyFromArgs<ID>(
    fromMap: Record<string, unknown> | undefined,
    fromKeyOrIdsOrOptions?: string | ID[] | ModelCreateOptions,
    idsOrOptions?: ID[] | ModelCreateOptions,
    options?: ModelCreateOptions
): { fromKey? : string, explicitIds? : ID[], resolvedOptions? : ModelCreateOptions }
{
    void fromMap;

    if( isCreateOptionsObject( fromKeyOrIdsOrOptions )){ return { resolvedOptions : fromKeyOrIdsOrOptions } }

    if( Array.isArray( fromKeyOrIdsOrOptions ))
    {
        return {
            explicitIds     : fromKeyOrIdsOrOptions,
            resolvedOptions : isCreateOptionsObject( idsOrOptions ) ? idsOrOptions : options
        };
    }

    if( typeof fromKeyOrIdsOrOptions === 'string' )
    {
        if( isCreateOptionsObject( idsOrOptions )){ return { fromKey : fromKeyOrIdsOrOptions, resolvedOptions : idsOrOptions } }

        return {
            fromKey         : fromKeyOrIdsOrOptions,
            explicitIds     : Array.isArray( idsOrOptions ) ? idsOrOptions : undefined,
            resolvedOptions : options
        };
    }

    return {
        resolvedOptions : isCreateOptionsObject( idsOrOptions ) ? idsOrOptions : options
    };
}

export function isFindOptionsObject( match: unknown ): match is { filter? : unknown, smartFilter? : unknown, populate? : PopulateSpec, cursor? : string, after? : string, before? : string, cursorNullSafe? : boolean, includeDeleted? : boolean, access? : string | false, context? : Record<string, unknown>, traceID? : string, session? : ClientSession, collation? : ModelCollationConfig, maxTimeMS? : number, hint? : string | Document, readPreference? : ReadPreferenceLike }
{
    if( !isPlainNonSpecialObject( match )){ return false }

    const keys = Object.keys( match );

    if( keys.length === 0 || !keys.every( k => FIND_OPTION_KEYS.has( k )) || !keys.some( k => PRIMARY_FIND_OPTION_KEYS.has( k )))
    {
        return false;
    }

    for( const key of keys )
    {
        const val = match[key];

        if( val === undefined ){ continue }

        switch ( key )
        {
            case 'cursor':
            case 'after':
            case 'before':
            case 'traceID':
                if( typeof val !== 'string' ){ return false }
                break;

            case 'cursorNullSafe':
            case 'includeDeleted':
                if( typeof val !== 'boolean' ){ return false }
                break;

            case 'maxTimeMS':
                if( typeof val !== 'number' || !Number.isFinite( val )){ return false }
                break;

            case 'access':
                if( val !== false && typeof val !== 'string' ){ return false }
                break;

            case 'filter':
                if( !isPlainNonSpecialObject( val ) || Object.keys( val ).some( k => FIELD_LEVEL_QUERY_OPERATORS.has( k )))
                {
                    return false;
                }
                break;

            case 'smartFilter':
            case 'context':
            case 'session':
                if( !isPlainNonSpecialObject( val ) || Object.keys( val ).some( k => k.startsWith( '$' )))
                {
                    return false;
                }
                break;

            case 'collation':
                if( val !== false && typeof val !== 'string' && !( isPlainNonSpecialObject( val ) && typeof val.locale === 'string' ))
                {
                    return false;
                }
                break;

            case 'populate':
                if( typeof val !== 'string' && !Array.isArray( val ) && !( isPlainNonSpecialObject( val ) && typeof val.path === 'string' ))
                {
                    return false;
                }
                break;

            case 'hint':
                if( typeof val !== 'string' && !( isPlainNonSpecialObject( val ) && !Object.keys( val ).some( k => k.startsWith( '$' ))))
                {
                    return false;
                }
                break;

            case 'readPreference':
                if( typeof val !== 'string' && !( isPlainNonSpecialObject( val ) && !Object.keys( val ).some( k => k.startsWith( '$' ))))
                {
                    return false;
                }
                break;
        }
    }

    return true;
}

export function normalizeFindMatch<FilterType = Record<string, any>, SmartFilterType = any>(
    match: FilterType | ( ModelQueryExecutionOptions & { filter? : FilterType, smartFilter? : SmartFilterType, populate? : PopulateSpec, cursor? : string, after? : string, before? : string, cursorNullSafe? : boolean, includeDeleted? : boolean, access? : string | false, context? : Record<string, unknown>, traceID? : string, session? : ClientSession }),
    optionsOrAccess?: string | false | ( ModelQueryExecutionOptions & { populate? : PopulateSpec, includeDeleted? : boolean, access? : string | false, context? : Record<string, unknown>, traceID? : string, session? : ClientSession, cursorNullSafe? : boolean })
): ModelQueryExecutionOptions & { filter : FilterType, smartFilter? : SmartFilterType, populate? : PopulateSpec, cursor? : string, cursorNullSafe? : boolean, includeDeleted? : boolean, access? : string | false, context? : Record<string, unknown>, traceID? : string, session? : ClientSession }
{
    const opts = typeof optionsOrAccess === 'string' || optionsOrAccess === false
        ? { access : optionsOrAccess }
        : optionsOrAccess;

    if( isFindOptionsObject( match ))
    {
        const context = opts?.context && match.context
            ? { ...match.context, ...opts.context }
            : ( opts?.context ?? match.context );
        const traceID = opts?.traceID ?? match.traceID;
        const session = opts?.session ?? match.session;
        const includeDeleted = opts?.includeDeleted ?? match.includeDeleted;
        const populate = opts?.populate ?? match.populate;
        const cursor = normalizeCursorOption( match );
        const cursorNullSafe = opts?.cursorNullSafe ?? match.cursorNullSafe;
        const collation = opts?.collation !== undefined ? opts.collation : match.collation;
        const maxTimeMS = opts?.maxTimeMS ?? match.maxTimeMS;
        const hint = opts?.hint ?? match.hint;
        const readPreference = opts?.readPreference ?? match.readPreference;

        return {
            filter      : ( match.filter ?? {}) as FilterType,
            smartFilter : match.smartFilter as SmartFilterType | undefined,
            access      : opts?.access !== undefined ? opts.access : match.access,
            ...( populate !== undefined ? { populate } : {}),
            ...( cursor !== undefined ? { cursor } : {}),
            ...( cursorNullSafe !== undefined ? { cursorNullSafe } : {}),
            ...( includeDeleted !== undefined ? { includeDeleted } : {}),
            ...( context !== undefined ? { context } : {}),
            ...( traceID !== undefined ? { traceID } : {}),
            ...( session !== undefined ? { session } : {}),
            ...( collation !== undefined ? { collation } : {}),
            ...( maxTimeMS !== undefined ? { maxTimeMS } : {}),
            ...( hint !== undefined ? { hint } : {}),
            ...( readPreference !== undefined ? { readPreference } : {})
        };
    }

    return {
        filter : ( match ?? {}) as FilterType,
        access : opts?.access,
        ...( opts?.populate !== undefined ? { populate : opts.populate } : {}),
        ...( opts?.cursorNullSafe !== undefined ? { cursorNullSafe : opts.cursorNullSafe } : {}),
        ...( opts?.includeDeleted !== undefined ? { includeDeleted : opts.includeDeleted } : {}),
        ...( opts?.context !== undefined ? { context : opts.context } : {}),
        ...( opts?.traceID !== undefined ? { traceID : opts.traceID } : {}),
        ...( opts?.session !== undefined ? { session : opts.session } : {}),
        ...( opts?.collation !== undefined ? { collation : opts.collation } : {}),
        ...( opts?.maxTimeMS !== undefined ? { maxTimeMS : opts.maxTimeMS } : {}),
        ...( opts?.hint !== undefined ? { hint : opts.hint } : {}),
        ...( opts?.readPreference !== undefined ? { readPreference : opts.readPreference } : {})
    };
}

export function normalizeExistsOptions<FilterType = Record<string, any>, SmartFilterType = any>(
    idOrFilter: unknown,
    idKey: '_id' | 'id',
    dbeID: ( id: any ) => any,
    optionsOrAccess?: string | false | ( ModelQueryExecutionOptions & { includeDeleted? : boolean, access? : string | false, context? : Record<string, unknown>, traceID? : string, session? : ClientSession })
): ModelQueryExecutionOptions & { filter : FilterType, smartFilter? : SmartFilterType, cursor? : string, includeDeleted? : boolean, access? : string | false, context? : Record<string, unknown>, traceID? : string, session? : ClientSession, isPrimitiveId? : boolean }
{
    if( idOrFilter === undefined || idOrFilter === null )
    {
        return normalizeFindMatch<FilterType, SmartFilterType>( undefined as any, optionsOrAccess );
    }

    if(
        typeof idOrFilter === 'string'
        || typeof idOrFilter === 'number'
        || isLibraryObjectId( idOrFilter )
        || isForeignObjectIdLike( idOrFilter )
    )
    {
        return {
            ...normalizeFindMatch<FilterType, SmartFilterType>(
                { [idKey] : dbeID( idOrFilter ) } as unknown as FilterType,
                optionsOrAccess
            ),
            isPrimitiveId : true
        };
    }

    return normalizeFindMatch<FilterType, SmartFilterType>( idOrFilter as any, optionsOrAccess );
}

export function normalizeGetOptions<K extends string | number | symbol = 'dto'>( optionsOrConversion?: GetOptions<K> | K ): GetOptions<K>
{
    if( optionsOrConversion !== undefined && ( typeof optionsOrConversion !== 'object' || optionsOrConversion === null ))
    {
        return { as : optionsOrConversion as K };
    }

    return ( optionsOrConversion ?? {}) as GetOptions<K>;
}

export function normalizeGetManyOptions<K extends string | number | symbol = 'dto'>(
    optionsOrConversion?: GetManyOptions<K> | K,
    filtered?: boolean
): GetManyOptions<K>
{
    if( optionsOrConversion !== undefined && ( typeof optionsOrConversion !== 'object' || optionsOrConversion === null ))
    {
        return { as : optionsOrConversion as K, filter : filtered };
    }

    return {
        ...( optionsOrConversion as GetManyOptions<K> | undefined ),
        ...( filtered !== undefined ? { filter : filtered } : {})
    };
}

export function attachPropertyUpdateMetadata<DBE extends Document>(
    res: { matchedCount : number, modifiedCount : number, documentBefore? : DBE, documentAfter? : DBE }
): PropertyModelUpdateResponse<DBE> & { matchedCount : number, modifiedCount : number }
{
    const out: any =
    {
        matchedCount  : res.matchedCount,
        modifiedCount : res.modifiedCount
    };

    if( res.documentBefore !== undefined )
    {
        out.documentBefore = res.documentBefore;
    }

    if( res.documentAfter !== undefined )
    {
        out.documentAfter = res.documentAfter;
    }

    Object.defineProperties( out,
        {
            matchedRootCount  : { value : res.matchedCount, enumerable : false, writable : true, configurable : true },
            modifiedRootCount : { value : res.modifiedCount, enumerable : false, writable : true, configurable : true }
        });

    return out;
}

export function buildPropertyDeleteOperation<RootDBE extends Document>(
    paths: Array<{ path : string, array : boolean }>,
    dbeIdOrCondition: any
): { operations : UpdateFilter<RootDBE>, updateOptions : UpdateOptions }
{
    const leaf = paths[paths.length - 1];

    if( leaf.array )
    {
        const ancestorPrefix = paths.slice( 0, -1 ).map( p => p.path + ( p.array ? '.$[]' : '' )).join( '.' );
        const pullPath = ( ancestorPrefix ? ancestorPrefix + '.' : '' ) + leaf.path;

        return {
            operations    : { $pull : { [pullPath] : { id : dbeIdOrCondition } } } as unknown as UpdateFilter<RootDBE>,
            updateOptions : {}
        };
    }

    const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( paths, dbeIdOrCondition );

    return {
        operations    : { $unset : { [updatePrefix] : '' } } as unknown as UpdateFilter<RootDBE>,
        updateOptions : arrayFilters ? { arrayFilters } : {}
    };
}

export function buildListResult<T extends Document>(
    items: T[],
    sort: Document,
    options?: { total? : number, reversed? : boolean, cursorSecret? : string | Buffer, cursorNullSafe? : boolean }
): ListResult<T>
{
    const ordered = options?.reversed ? [ ...items ].reverse() : items;
    const first = ordered[0];
    const last = ordered[ordered.length - 1];
    const cursorOpts = options?.cursorSecret !== undefined || options?.cursorNullSafe !== undefined
        ? {
            ...( options?.cursorSecret !== undefined ? { secret : options.cursorSecret } : {}),
            ...( options?.cursorNullSafe !== undefined ? { nullSafe : options.cursorNullSafe } : {})
        }
        : undefined;
    const prev = first ? getCursor( first, sort, cursorOpts ) : undefined;
    const next = last ? getCursor( last, sort, cursorOpts ) : undefined;

    return {
        items : ordered,
        total : options?.total,
        cursors :
        {
            prev,
            next
        },
        nextCursor : next ? `next:${next}` : undefined,
        prevCursor : prev ? `prev:${prev}` : undefined
    };
}

export async function convertDocuments
<
    DBE extends Document,
    K extends string | number | symbol
>(
    converters: ConverterManager<DBE>,
    documents: Array<DBE | null>,
    conversion: K,
    filtered: boolean = false
)
{
    let entries = await converters.convertMany( documents, conversion as any );

    if( filtered )
    {
        entries = entries.filter( Boolean );
    }

    return entries;
}

export function resolveCollationOption(
    collation?: ModelCollationConfig,
    fallback?: ModelCollationConfig,
    defaultLocale: string | false = 'en'
): CollationOptions | undefined
{
    const chosen = collation !== undefined ? collation : fallback;

    if( chosen === false ){ return undefined }

    if( typeof chosen === 'string' ){ return { locale : chosen } }

    if( chosen && typeof chosen === 'object' ){ return chosen }

    if( defaultLocale === false ){ return undefined }

    return { locale : defaultLocale };
}
