import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ClientSession, CollationOptions, Collection, Document, Filter, ObjectId, ReadPreferenceLike, UpdateFilter, UpdateOptions } from 'mongodb';
import { getCursor, isExclusionProjection, isForeignObjectIdLike, isLibraryObjectId, isUpdateOperator, propertyModelTargetUpdateParams } from './helpers/mongo.js';
import { objectSet } from './helpers/object.js';
import { ConverterManager } from './converters.js';
import { ModelError, ModelValidationError, ModelValidationIssue } from './errors.js';
import { resolveRedactFieldsSet } from './events.js';
import
{
    GetManyOptions,
    GetOptions,
    ListResult,
    ModelAuditAction,
    ModelAuditCallback,
    ModelAuditConfig,
    ModelAuditDiffChange,
    ModelChangeEvent,
    ModelChangeStream,
    ModelCollationConfig,
    ModelCreateOptions,
    ModelDiscriminatorConfig,
    ModelExplainResult,
    ModelIdCollisionRiskLevel,
    ModelIdCollisionRiskOptions,
    ModelIdCollisionRiskResult,
    ModelIdConfig,
    ModelIdGeneratorContext,
    ModelIdGeneratorOptions,
    ModelIdStrategy,
    ModelIndexDefinition,
    ModelIndexSpecification,
    ModelJsonSchemaConfig,
    ModelQueryExecutionOptions,
    ModelRetryConfig,
    ModelRetryOptions,
    ModelSchemaInput,
    ModelSoftDeleteConfig,
    ModelTimestampsConfig,
    ModelValidationAction,
    ModelValidationContext,
    ModelValidationLevel,
    ModelValidationOperation,
    ModelValidatorConfig,
    ModelValidatorFn,
    ModelValidatorInput,
    ModelVersioningConfig,
    NormalizedModelIndex,
    PopulateSpec,
    PropertyModelUpdateResponse,
    WithTotal
}
    from './types/external.js';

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

function isPerOperationValidatorMap( config: ModelValidatorConfig<any> ): config is { create? : ModelValidatorInput<any>, update? : ModelValidatorInput<any> }
{
    return typeof config === 'object'
        && config !== null
        && !( '~standard' in config )
        && !( 'safeParse' in config )
        && !( 'safeParseAsync' in config )
        && !( 'parse' in config )
        && ( 'create' in config || 'update' in config );
}

function extractIssuePathSegments( issue: ModelValidationIssue ): string[]
{
    const rawPath = ( issue as any )?.path;

    if( typeof rawPath === 'string' && rawPath.length > 0 )
    {
        return rawPath.split( '.' );
    }

    if( Array.isArray( rawPath ))
    {
        const segments: string[] = [];

        for( const item of rawPath )
        {
            if( typeof item === 'string' || typeof item === 'number' )
            {
                segments.push( String( item ));
            }
            else if( item && typeof item === 'object' && 'key' in item && ( typeof item.key === 'string' || typeof item.key === 'number' ))
            {
                segments.push( String( item.key ));
            }
        }

        return segments;
    }

    return [];
}

function expandDottedUpdatePatch( patch: Record<string, any> ): { expanded : Record<string, any>, hasDotted : boolean, patchKeys : string[] }
{
    const expanded: Record<string, any> = {};
    const patchKeys = Object.keys( patch );
    let hasDotted = false;

    for( const key of patchKeys )
    {
        if( key.includes( '.' ))
        {
            hasDotted = true;
            objectSet( expanded, key.split( '.' ), patch[key]);
        }
        else
        {
            expanded[key] = patch[key];
        }
    }

    return { expanded, hasDotted, patchKeys };
}

async function evaluateSchemaIssues(
    schema: ModelSchemaInput<any>,
    candidate: unknown
): Promise<{ ok : true, value : any } | { ok : false, issues : ReadonlyArray<ModelValidationIssue>, message : string, hasStructuredPaths : boolean }>
{
    try
    {
        if( '~standard' in schema )
        {
            const res = await schema['~standard'].validate( candidate );

            if( res.issues )
            {
                const hasPaths = res.issues.some( i => extractIssuePathSegments( i ).length > 0 );

                return {
                    ok                 : false,
                    issues             : res.issues,
                    message            : res.issues[0]?.message ?? 'Validation failed',
                    hasStructuredPaths : hasPaths
                };
            }

            return { ok : true, value : res.value };
        }

        if( 'safeParseAsync' in schema && typeof schema.safeParseAsync === 'function' )
        {
            const res = await schema.safeParseAsync( candidate );

            if( !res.success )
            {
                const issues = res.error?.issues ?? [];
                const hasPaths = issues.some( i => extractIssuePathSegments( i ).length > 0 );

                return {
                    ok                 : false,
                    issues,
                    message            : issues[0]?.message ?? res.error?.message ?? 'Validation failed',
                    hasStructuredPaths : hasPaths
                };
            }

            return { ok : true, value : res.data ?? candidate };
        }

        if( 'safeParse' in schema && typeof schema.safeParse === 'function' )
        {
            const res = schema.safeParse( candidate );

            if( !res.success )
            {
                const issues = res.error?.issues ?? [];
                const hasPaths = issues.some( i => extractIssuePathSegments( i ).length > 0 );

                return {
                    ok                 : false,
                    issues,
                    message            : issues[0]?.message ?? res.error?.message ?? 'Validation failed',
                    hasStructuredPaths : hasPaths
                };
            }

            return { ok : true, value : res.data ?? candidate };
        }

        if( 'parse' in schema && typeof schema.parse === 'function' )
        {
            const val = await schema.parse( candidate );

            return { ok : true, value : val };
        }

        return { ok : true, value : candidate };
    }
    catch( err: any )
    {
        const rawIssues: ModelValidationIssue[] = Array.isArray( err?.issues )
            ? err.issues
            : ( Array.isArray( err?.errors ) ? err.errors : []);
        const hasPaths = rawIssues.some( i => extractIssuePathSegments( i ).length > 0 );
        const message = rawIssues[0]?.message ?? err?.message ?? String( err );

        return {
            ok                 : false,
            issues             : rawIssues.length > 0 ? rawIssues : [{ message }],
            message,
            hasStructuredPaths : hasPaths
        };
    }
}

function getJsonSchemaPropertyDef( jsonSchema: Document | undefined, dottedField: string ): { prop? : Document, required : boolean }
{
    if( !jsonSchema || typeof jsonSchema !== 'object' ){ return { required : false } }

    const parts = dottedField.split( '.' );
    let current: Document | undefined = jsonSchema;

    for( let i = 0; i < parts.length; i++ )
    {
        if( !current || typeof current !== 'object' ){ return { required : false } }

        const part = parts[i]!;
        const props = current.properties as Record<string, Document> | undefined;
        const reqList = Array.isArray( current.required ) ? current.required : [];
        const isReq = reqList.includes( part );
        const prop = props?.[part];

        if( i === parts.length - 1 )
        {
            return { prop, required : isReq };
        }

        current = prop?.items && typeof prop.items === 'object' && !Array.isArray( prop.items )
            ? prop.items
            : prop;
    }

    return { required : false };
}

function isDefinitelyNonNumericJsonSchemaProp( prop?: Document ): boolean
{
    if( !prop || typeof prop !== 'object' ){ return false }

    const t = prop.type ?? prop.bsonType;

    if( typeof t === 'string' )
    {
        return t === 'string' || t === 'boolean' || t === 'bool' || t === 'object' || t === 'array';
    }

    if( Array.isArray( t ) && t.length > 0 )
    {
        return !t.some( item => item === 'number' || item === 'integer' || item === 'int' || item === 'long' || item === 'double' || item === 'decimal' );
    }

    return false;
}

export function createPartialUpdateValidator( schema: ModelSchemaInput<any> ): ModelValidatorFn<any>
{
    let cachedJsonSchema: Document | undefined | null = null;
    const getJsonSchema = (): Document | undefined =>
    {
        if( cachedJsonSchema === null )
        {
            cachedJsonSchema = extractSchemaJsonSchema( schema );
        }

        return cachedJsonSchema;
    };

    const validatePartialPatch = async(
        patch: Record<string, any>,
        options?: { elementOnlyForArrays? : boolean, arrayPushPaths? : string[] }
    ): Promise<Record<string, any>> =>
    {
        if( !patch || typeof patch !== 'object' || Array.isArray( patch )){ return patch }

        const { expanded, hasDotted, patchKeys } = expandDottedUpdatePatch( patch );

        if( patchKeys.length === 0 ){ return patch }

        // Guard against setting required fields to undefined (which becomes $unset)
        if( !options?.elementOnlyForArrays )
        {
            const undefFields = patchKeys.filter( k => patch[k] === undefined );

            if( undefFields.length > 0 )
            {
                const js = getJsonSchema();

                for( const field of undefFields )
                {
                    const { required } = getJsonSchemaPropertyDef( js, field );

                    if( required )
                    {
                        const message = `Cannot unset required field "${field}"`;

                        throw Object.assign( new Error( message ), { issues : [{ message, path : field.split( '.' ) }] });
                    }

                    const single = expandDottedUpdatePatch({ [field] : undefined });
                    const check = await evaluateSchemaIssues( schema, single.expanded );

                    if( !check.ok && check.hasStructuredPaths )
                    {
                        const matching = check.issues.filter( issue =>
                            extractIssuePathSegments( issue ).join( '.' ) === field
                        );

                        if( matching.length > 0 )
                        {
                            throw Object.assign(
                                new Error( matching[0]?.message ?? `Cannot unset required field "${field}"` ),
                                { issues : matching }
                            );
                        }
                    }
                }
            }
        }

        const partialMethod = typeof ( schema as any ).partial === 'function' ? ( schema as any ).partial : undefined;
        const targetSchema: ModelSchemaInput<any> = partialMethod && !hasDotted
            ? partialMethod.call( schema )
            : schema;
        const usedPartialMethod = targetSchema !== schema;
        const outcome = await evaluateSchemaIssues( targetSchema, expanded );

        if( outcome.ok )
        {
            if( usedPartialMethod && !hasDotted && outcome.value && typeof outcome.value === 'object' )
            {
                return outcome.value;
            }

            return patch;
        }

        if( usedPartialMethod && !options?.elementOnlyForArrays )
        {
            throw Object.assign( new Error( outcome.message ), { issues : outcome.issues });
        }

        if( !outcome.hasStructuredPaths )
        {
            // parse()-only schema without path-level issues cannot distinguish omitted fields from invalid fields on partial updates
            return patch;
        }

        const relevantIssues = outcome.issues.filter( issue =>
        {
            const segs = extractIssuePathSegments( issue );

            if( segs.length === 0 ){ return false }

            const issuePath = segs.join( '.' );

            if( options?.elementOnlyForArrays && ( issue as any ).code === 'too_small' && ( options.arrayPushPaths ? options.arrayPushPaths.includes( issuePath ) : segs.length >= 1 ))
            {
                return false;
            }

            return patchKeys.some( k => issuePath === k || issuePath.startsWith( `${k}.` ));
        });

        if( relevantIssues.length > 0 )
        {
            throw Object.assign(
                new Error( relevantIssues[0]?.message ?? outcome.message ),
                { issues : relevantIssues }
            );
        }

        return patch;
    };

    return async( data: any, context: ModelValidationContext ) =>
    {
        if( !data || typeof data !== 'object' ){ return data }

        if( !context.isUpdateOperator )
        {
            return validatePartialPatch( data );
        }

        const nextData: Record<string, any> = { ...data };

        if( data.$set && typeof data.$set === 'object' && !Array.isArray( data.$set ))
        {
            nextData.$set = await validatePartialPatch( data.$set );
        }

        if( data.$setOnInsert && typeof data.$setOnInsert === 'object' && !Array.isArray( data.$setOnInsert ))
        {
            nextData.$setOnInsert = await validatePartialPatch( data.$setOnInsert );
        }

        for( const numOp of [ '$inc', '$mul' ] as const )
        {
            const opSpec = data[numOp];

            if( opSpec && typeof opSpec === 'object' && !Array.isArray( opSpec ))
            {
                const js = getJsonSchema();

                for( const [ field, amount ] of Object.entries( opSpec ))
                {
                    if( typeof amount !== 'number' || !Number.isFinite( amount ))
                    {
                        const message = `Update operator ${numOp} on "${field}" requires a finite number`;

                        throw Object.assign( new Error( message ), { issues : [{ message, path : field.split( '.' ) }] });
                    }

                    const { prop } = getJsonSchemaPropertyDef( js, field );

                    if( isDefinitelyNonNumericJsonSchemaProp( prop ))
                    {
                        const message = `Update operator ${numOp} cannot be applied to non-numeric field "${field}"`;

                        throw Object.assign( new Error( message ), { issues : [{ message, path : field.split( '.' ) }] });
                    }
                }
            }
        }

        for( const cmpOp of [ '$min', '$max' ] as const )
        {
            if( data[cmpOp] && typeof data[cmpOp] === 'object' && !Array.isArray( data[cmpOp]))
            {
                nextData[cmpOp] = await validatePartialPatch( data[cmpOp]);
            }
        }

        for( const arrOp of [ '$push', '$addToSet' ] as const )
        {
            const opSpec = data[arrOp];

            if( opSpec && typeof opSpec === 'object' && !Array.isArray( opSpec ))
            {
                const arrayPatch: Record<string, any> = {};

                for( const [ field, rawVal ] of Object.entries( opSpec ))
                {
                    const items = rawVal && typeof rawVal === 'object' && !Array.isArray( rawVal ) && '$each' in rawVal && Array.isArray(( rawVal as any ).$each )
                        ? ( rawVal as any ).$each
                        : [ rawVal ];

                    arrayPatch[field] = items;
                }

                await validatePartialPatch( arrayPatch, { elementOnlyForArrays : true, arrayPushPaths : Object.keys( arrayPatch ) });
            }
        }

        if( data.$unset && typeof data.$unset === 'object' && !Array.isArray( data.$unset ))
        {
            const js = getJsonSchema();

            for( const field of Object.keys( data.$unset ))
            {
                const { required } = getJsonSchemaPropertyDef( js, field );

                if( required )
                {
                    const message = `Cannot $unset required field "${field}"`;

                    throw Object.assign( new Error( message ), { issues : [{ message, path : field.split( '.' ) }] });
                }

                const { expanded } = expandDottedUpdatePatch({ [field] : undefined });
                const outcome = await evaluateSchemaIssues( schema, expanded );

                if( !outcome.ok && outcome.hasStructuredPaths )
                {
                    const matching = outcome.issues.filter( issue =>
                    {
                        const segs = extractIssuePathSegments( issue );

                        return segs.join( '.' ) === field;
                    });

                    if( matching.length > 0 )
                    {
                        throw Object.assign(
                            new Error( `Cannot $unset required field "${field}": ${matching[0]?.message ?? outcome.message}` ),
                            { issues : matching }
                        );
                    }
                }
            }
        }

        return nextData;
    };
}

export function createSchemaValidatorConfig<DBE extends Document = Document>( schema?: ModelSchemaInput<any> ): ModelValidatorConfig<DBE> | undefined
{
    if( !schema ){ return undefined }

    return {
        create : schema,
        update : createPartialUpdateValidator( schema )
    };
}

function validateNumericOperatorFields( model: object, data: Record<string, any> ): void
{
    for( const numOp of [ '$inc', '$mul' ] as const )
    {
        const opSpec = data[numOp];

        if( opSpec && typeof opSpec === 'object' && !Array.isArray( opSpec ))
        {
            for( const [ field, amount ] of Object.entries( opSpec ))
            {
                if( typeof amount !== 'number' || !Number.isFinite( amount ))
                {
                    const message = `Update operator ${numOp} on "${field}" requires a finite number`;

                    throw new ModelValidationError( model, message, [{ message, path : field.split( '.' ) }]);
                }
            }
        }
    }
}

async function runSingleValidator(
    model: object,
    validator: ModelValidatorInput<any>,
    data: any,
    context: ModelValidationContext
): Promise<any>
{
    try
    {
        if( typeof validator === 'function' )
        {
            const res = await validator( data, context );

            if( res === false ){ throw new ModelValidationError( model, 'Validation failed' ) }

            return res && typeof res === 'object' ? res : data;
        }

        const isSchemaTargetOperator = context.isUpdateOperator && data && typeof data === 'object';

        if( isSchemaTargetOperator )
        {
            validateNumericOperatorFields( model, data );
        }

        const target = isSchemaTargetOperator ? data.$set : data;

        if( isSchemaTargetOperator && ( target === undefined || typeof target !== 'object' || target === null ))
        {
            return data;
        }

        let validatedTarget = target;

        if( '~standard' in validator )
        {
            const res = await validator['~standard'].validate( target );

            if( res.issues )
            {
                throw new ModelValidationError( model, res.issues[0]?.message ?? 'Validation failed', res.issues );
            }

            validatedTarget = res.value;
        }
        else if( 'safeParseAsync' in validator && typeof validator.safeParseAsync === 'function' )
        {
            const res = await validator.safeParseAsync( target );

            if( !res.success )
            {
                const issues = res.error?.issues ?? [];

                throw new ModelValidationError( model, issues[0]?.message ?? res.error?.message ?? 'Validation failed', issues );
            }

            validatedTarget = res.data ?? target;
        }
        else if( 'safeParse' in validator && typeof validator.safeParse === 'function' )
        {
            const res = validator.safeParse( target );

            if( !res.success )
            {
                const issues = res.error?.issues ?? [];

                throw new ModelValidationError( model, issues[0]?.message ?? res.error?.message ?? 'Validation failed', issues );
            }

            validatedTarget = res.data ?? target;
        }
        else if( 'parse' in validator && typeof validator.parse === 'function' )
        {
            validatedTarget = await validator.parse( target );
        }

        return isSchemaTargetOperator ? { ...data, $set : validatedTarget } : validatedTarget;
    }
    catch( err: any )
    {
        if( err instanceof ModelValidationError ){ throw err }

        const rawIssues = Array.isArray( err?.issues ) ? err.issues : ( Array.isArray( err?.errors ) ? err.errors : []);
        const message = rawIssues[0]?.message ?? err?.message ?? String( err );
        const issues = rawIssues.length > 0 ? rawIssues : [{ message }];

        throw new ModelValidationError( model, message, issues, err instanceof Error ? err : undefined );
    }
}

export async function executeModelValidator<T>(
    model: object,
    validatorConfig: ModelValidatorConfig<any> | undefined,
    methodValidator: ModelValidatorFn<any> | undefined,
    data: T,
    operation: ModelValidationOperation
): Promise<T>
{
    if( !validatorConfig && !methodValidator ){ return data }

    const isCreate = operation === 'create' || operation === 'createMany';
    const isOp = !isCreate && typeof data === 'object' && data !== null && isUpdateOperator( data as object );
    const context: ModelValidationContext = { operation, isUpdateOperator : isOp };
    const configValidator = validatorConfig
        ? ( isPerOperationValidatorMap( validatorConfig )
            ? ( isCreate ? validatorConfig.create : validatorConfig.update )
            : validatorConfig )
        : undefined;

    let current: any = data;

    if( configValidator )
    {
        current = await runSingleValidator( model, configValidator, current, context );
    }

    if( methodValidator )
    {
        current = await runSingleValidator( model, methodValidator, current, context );
    }

    return current as T;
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

export const DEFAULT_ID_MAX_RETRIES = 5;

const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const NANOID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz-';
const CROCKFORD_BASE32_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export type ResolvedIdConfig<IdType = any> =
    {
        strategy?        : ModelIdStrategy
        generator        : ( context?: ModelIdGeneratorContext ) => IdType | Promise<IdType>
        maxRetries       : number
        verifyUniqueness : boolean
        risk             : ModelIdCollisionRiskResult
    };

function generateCryptoObjectIdHex(): string
{
    const buf = Buffer.allocUnsafe( 12 );

    buf.writeUInt32BE( Math.floor( Date.now() / 1000 ) >>> 0, 0 );
    randomBytes( 8 ).copy( buf, 4 );

    return buf.toString( 'hex' );
}

function generateUlidString( now: number = Date.now()): string
{
    let time = Math.max( 0, Math.floor( now ));
    const chars = new Array<string>( 26 );

    for( let i = 9; i >= 0; i-- )
    {
        const mod = time % 32;

        chars[i] = CROCKFORD_BASE32_ALPHABET[mod];
        time = ( time - mod ) / 32;
    }

    const rand = randomBytes( 10 );
    let hi = ( rand[0] * 0x100000000 ) + (( rand[1] << 24 ) >>> 0 ) + ( rand[2] << 16 ) + ( rand[3] << 8 ) + rand[4];
    let lo = ( rand[5] * 0x100000000 ) + (( rand[6] << 24 ) >>> 0 ) + ( rand[7] << 16 ) + ( rand[8] << 8 ) + rand[9];

    for( let i = 7; i >= 0; i-- )
    {
        const modHi = hi % 32;

        chars[10 + i] = CROCKFORD_BASE32_ALPHABET[modHi];
        hi = ( hi - modHi ) / 32;

        const modLo = lo % 32;

        chars[18 + i] = CROCKFORD_BASE32_ALPHABET[modLo];
        lo = ( lo - modLo ) / 32;
    }

    return chars.join( '' );
}

function generateCustomAlphabetString( alphabet: string, length: number ): string
{
    const safeLen = Math.max( 1, Math.floor( length ));
    const alphaLen = alphabet.length;

    if( alphaLen < 2 || alphaLen > 256 )
    {
        throw new RangeError( 'ID alphabet must contain between 2 and 256 characters' );
    }

    const mask = ( 2 << Math.floor( Math.log2( alphaLen - 1 ))) - 1;
    const step = Math.max( safeLen, Math.ceil(( 1.6 * mask * safeLen ) / alphaLen ));
    const out: string[] = [];

    while( out.length < safeLen )
    {
        const bytes = randomBytes( step );

        for( let i = 0; i < bytes.length && out.length < safeLen; i++ )
        {
            const idx = bytes[i] & mask;

            if( idx < alphaLen )
            {
                out.push( alphabet[idx]);
            }
        }
    }

    return out.join( '' );
}

export function generateRandomId( options?: ModelIdStrategy | ModelIdGeneratorOptions<string> ): string
{
    const opts: ModelIdGeneratorOptions<string> = typeof options === 'string'
        ? { strategy : options }
        : ( options ?? {});
    const prefix = opts.prefix ?? '';

    if( opts.alphabet )
    {
        const defaultLen = opts.strategy === 'base62' ? 22 : ( opts.strategy === 'nanoid' ? 21 : 21 );

        return `${prefix}${generateCustomAlphabetString( opts.alphabet, opts.length ?? defaultLen )}`;
    }

    const strategy: ModelIdStrategy = opts.strategy ?? ( opts.length !== undefined ? 'cryptoHex' : 'objectId' );

    switch ( strategy )
    {
        case 'objectId':
        {
            if( opts.length !== undefined && opts.length !== 24 )
            {
                const byteCount = Math.ceil( Math.max( 1, opts.length ) / 2 );

                return `${prefix}${randomBytes( byteCount ).toString( 'hex' ).slice( 0, Math.max( 1, opts.length ))}`;
            }

            return `${prefix}${generateCryptoObjectIdHex()}`;
        }

        case 'cryptoHex':
        {
            const len = Math.max( 1, Math.floor( opts.length ?? 24 ));
            const byteCount = Math.ceil( len / 2 );

            return `${prefix}${randomBytes( byteCount ).toString( 'hex' ).slice( 0, len )}`;
        }

        case 'uuid':
            return `${prefix}${randomUUID()}`;

        case 'ulid':
            return `${prefix}${generateUlidString()}`;

        case 'nanoid':
            return `${prefix}${generateCustomAlphabetString( NANOID_ALPHABET, opts.length ?? 21 )}`;

        case 'base62':
            return `${prefix}${generateCustomAlphabetString( BASE62_ALPHABET, opts.length ?? 22 )}`;
    }
}

export function estimateIdCollisionRisk( options?: ModelIdStrategy | ModelIdCollisionRiskOptions ): ModelIdCollisionRiskResult
{
    const opts: ModelIdCollisionRiskOptions = typeof options === 'string'
        ? { strategy : options }
        : ( options ?? {});
    const expectedCount = Math.max( 0, Math.floor( opts.expectedCount ?? 1_000_000 ));
    const strategy: ModelIdStrategy | undefined = opts.strategy ?? ( opts.alphabet || opts.alphabetSize || opts.entropyBits !== undefined ? undefined : 'objectId' );
    let alphabetSize: number;
    let length: number;
    let entropyBits: number;

    if( opts.entropyBits !== undefined )
    {
        entropyBits = Math.max( 1, opts.entropyBits );
        alphabetSize = opts.alphabetSize ?? ( opts.alphabet ? new Set( opts.alphabet ).size : 16 );
        length = opts.length ?? Math.ceil( entropyBits / Math.log2( Math.max( 2, alphabetSize )));
    }
    else if( opts.alphabet || opts.alphabetSize !== undefined )
    {
        alphabetSize = Math.max( 2, opts.alphabetSize ?? new Set( opts.alphabet ).size );
        length = Math.max( 1, Math.floor( opts.length ?? 21 ));
        entropyBits = length * Math.log2( alphabetSize );
    }
    else
    {
        switch ( strategy ?? 'objectId' )
        {
            case 'uuid':
                alphabetSize = 16;
                length = 32;
                entropyBits = 122;
                break;

            case 'ulid':
                alphabetSize = 32;
                length = 26;
                entropyBits = 80;
                break;

            case 'nanoid':
                alphabetSize = 64;
                length = Math.max( 1, Math.floor( opts.length ?? 21 ));
                entropyBits = length * 6;
                break;

            case 'base62':
                alphabetSize = 62;
                length = Math.max( 1, Math.floor( opts.length ?? 22 ));
                entropyBits = length * Math.log2( 62 );
                break;

            case 'cryptoHex':
                alphabetSize = 16;
                length = Math.max( 1, Math.floor( opts.length ?? 24 ));
                entropyBits = length * 4;
                break;

            case 'objectId':
            default:
                alphabetSize = 16;
                length = Math.max( 1, Math.floor( opts.length ?? 24 ));
                entropyBits = opts.length !== undefined && opts.length !== 24 ? length * 4 : 64;
                break;
        }
    }

    const spaceSize = Math.pow( 2, entropyBits );
    const pairs = expectedCount > 1 ? ( expectedCount * ( expectedCount - 1 )) / 2 : 0;
    const collisionProbability = pairs > 0
        ? Math.min( 1, Math.max( 0, -Math.expm1( -pairs / spaceSize )))
        : 0;
    const maxCountForProbability = ( targetProb: number ): number =>
    {
        const target = -Math.log1p( -targetProb );

        return Math.max( 1, Math.floor( Math.sqrt( 2 * spaceSize * target )));
    };

    let riskLevel: ModelIdCollisionRiskLevel;

    if( collisionProbability < 1e-9 )
    {
        riskLevel = 'negligible';
    }
    else if( collisionProbability < 1e-6 )
    {
        riskLevel = 'low';
    }
    else if( collisionProbability < 1e-3 )
    {
        riskLevel = 'moderate';
    }
    else if( collisionProbability < 1e-1 )
    {
        riskLevel = 'high';
    }
    else
    {
        riskLevel = 'critical';
    }

    return {
        strategy,
        alphabetSize,
        length,
        entropyBits              : Number( entropyBits.toFixed( 2 )),
        expectedCount,
        collisionProbability,
        maxCountForOneInBillion  : maxCountForProbability( 1e-9 ),
        maxCountForOneInMillion  : maxCountForProbability( 1e-6 ),
        maxCountForOneInThousand : maxCountForProbability( 1e-3 ),
        riskLevel
    };
}

export function resolveIdConfig<IdType = any>( config?: ModelIdConfig<IdType>, model?: object ): ResolvedIdConfig<IdType>
{
    if( !config )
    {
        return {
            strategy         : 'objectId',
            generator        : () => generateRandomId( 'objectId' ) as unknown as IdType,
            maxRetries       : DEFAULT_ID_MAX_RETRIES,
            verifyUniqueness : false,
            risk             : estimateIdCollisionRisk( 'objectId' )
        };
    }

    if( typeof config === 'function' )
    {
        return {
            generator        : ( ctx ) => config( ctx ),
            maxRetries       : DEFAULT_ID_MAX_RETRIES,
            verifyUniqueness : false,
            risk             : estimateIdCollisionRisk( 'objectId' )
        };
    }

    if( typeof config === 'string' )
    {
        return {
            strategy         : config,
            generator        : () => generateRandomId( config ) as unknown as IdType,
            maxRetries       : DEFAULT_ID_MAX_RETRIES,
            verifyUniqueness : false,
            risk             : estimateIdCollisionRisk( config )
        };
    }

    const risk = estimateIdCollisionRisk(
        {
            strategy      : config.strategy ?? ( config.alphabet ? undefined : ( config.length !== undefined ? 'cryptoHex' : 'objectId' )),
            length        : config.length,
            alphabet      : config.alphabet,
            expectedCount : config.expectedCount
        });

    if( config.minEntropyBits !== undefined && risk.entropyBits < config.minEntropyBits )
    {
        throw new ModelError(
            'MODEL_ID_CONFIG',
            model ?? {},
            `Configured ID generator provides ${risk.entropyBits} bits of entropy, below required minEntropyBits (${config.minEntropyBits})`
        );
    }

    if( config.maxCollisionRisk !== undefined && risk.collisionProbability > config.maxCollisionRisk )
    {
        throw new ModelError(
            'MODEL_ID_CONFIG',
            model ?? {},
            `Configured ID generator has collision probability ${risk.collisionProbability} at expectedCount=${risk.expectedCount}, exceeding maxCollisionRisk (${config.maxCollisionRisk})`
        );
    }

    const maxRetries = config.maxRetries !== undefined ? Math.max( 0, Math.floor( config.maxRetries )) : DEFAULT_ID_MAX_RETRIES;
    const verifyUniqueness = Boolean( config.verifyUniqueness );
    const generator = config.generator
        ? ( ctx?: ModelIdGeneratorContext ) => config.generator!( ctx )
        : () => generateRandomId( config as ModelIdGeneratorOptions<string> ) as unknown as IdType;

    return {
        strategy : config.strategy ?? risk.strategy,
        generator,
        maxRetries,
        verifyUniqueness,
        risk
    };
}

export function createIdGenerator<IdType = string>(
    config?: ModelIdConfig<IdType>,
    model?: object
): ( context?: ModelIdGeneratorContext ) => IdType | Promise<IdType>
{
    const resolved = resolveIdConfig( config, model );

    return ( context?: ModelIdGeneratorContext ) => resolved.generator( context );
}

export function isIdDuplicateKeyError( err: any, idField: '_id' | 'id' = '_id' ): boolean
{
    if( !err || ( err.code !== 11000 && err.code !== 11001 )){ return false }

    const keyPattern = err.keyPattern && typeof err.keyPattern === 'object' ? err.keyPattern : undefined;

    if( keyPattern && Object.keys( keyPattern ).length > 0 )
    {
        return idField in keyPattern || Object.keys( keyPattern ).some( k => k.endsWith( `.${idField}` ));
    }

    const keyValue = err.keyValue && typeof err.keyValue === 'object' ? err.keyValue : undefined;

    if( keyValue && Object.keys( keyValue ).length > 0 )
    {
        return idField in keyValue || Object.keys( keyValue ).some( k => k.endsWith( `.${idField}` ));
    }

    if( typeof err.message === 'string' && err.message.includes( 'index:' ))
    {
        const idIdxRe = new RegExp( `index:\\s+(?:[^\\s]*\\.)?${idField}_(?:1|-1)?\\b` );
        const dotIdIdxRe = new RegExp( `index:\\s+[^\\s]*\\.${idField}_(?:1|-1)?\\b` );

        return idIdxRe.test( err.message ) || dotIdIdxRe.test( err.message ) || /index:\s+_id_/.test( err.message );
    }

    return true;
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

const TRANSIENT_MONGO_ERROR_CODES = new Set(
    [
        6,      // HostUnreachable
        7,      // HostNotFound
        89,     // NetworkTimeout
        91,     // ShutdownInProgress
        112,    // WriteConflict
        189,    // PrimarySteppedDown
        262,    // ExceededTimeLimit
        9001,   // SocketException
        10107,  // NotWritablePrimary
        11600,  // InterruptedAtShutdown
        11602,  // InterruptedDueToReplStateChange
        13435,  // NotPrimaryNoSecondaryOk
        13436   // NotPrimaryOrSecondary
    ]);

const TRANSIENT_MONGO_ERROR_LABELS = new Set(
    [
        'TransientTransactionError',
        'UnknownTransactionCommitResult',
        'RetryableWriteError'
    ]);

const TRANSIENT_MONGO_ERROR_NAMES = new Set(
    [
        'MongoNetworkError',
        'MongoNetworkTimeoutError',
        'MongoServerSelectionError',
        'MongoWriteConcernError'
    ]);

export function isTransientMongoError( error: unknown ): boolean
{
    if( !error || typeof error !== 'object' ){ return false }

    const err = error as any;

    if( typeof err.hasErrorLabel === 'function' )
    {
        for( const label of TRANSIENT_MONGO_ERROR_LABELS )
        {
            if( err.hasErrorLabel( label )){ return true }
        }
    }

    if( Array.isArray( err.errorLabels ) && err.errorLabels.some(( l: unknown ) => typeof l === 'string' && TRANSIENT_MONGO_ERROR_LABELS.has( l )))
    {
        return true;
    }

    if( typeof err.code === 'number' && TRANSIENT_MONGO_ERROR_CODES.has( err.code )){ return true }

    if( typeof err.name === 'string' && TRANSIENT_MONGO_ERROR_NAMES.has( err.name )){ return true }

    if( typeof err.codeName === 'string' && /WriteConflict|TransientTransactionError|UnknownTransactionCommitResult|PrimarySteppedDown|NotWritablePrimary|InterruptedAtShutdown|InterruptedDueToReplStateChange|HostUnreachable|NetworkTimeout|SocketException|ExceededTimeLimit/i.test( err.codeName ))
    {
        return true;
    }

    if( typeof err.message === 'string' && /WriteConflict|TransientTransactionError|UnknownTransactionCommitResult|PrimarySteppedDown|NotWritablePrimary|ECONNRESET|ETIMEDOUT|socket hang up/i.test( err.message ))
    {
        return true;
    }

    return false;
}

export type ResolvedRetryConfig =
    {
        maxAttempts  : number
        baseDelayMs  : number
        maxDelayMs   : number
        jitter       : boolean
        shouldRetry? : ( error: unknown, attempt: number ) => boolean | Promise<boolean>
        onRetry?     : ( error: unknown, attempt: number, delayMs: number ) => void | Promise<void>
    };

export function resolveRetryConfig( config?: ModelRetryConfig, fallback?: ResolvedRetryConfig ): ResolvedRetryConfig | undefined
{
    if( config === false ){ return undefined }

    if( config === undefined ){ return fallback }

    const opts: ModelRetryOptions = config === true
        ? {}
        : ( typeof config === 'number' ? { maxAttempts : config } : config );

    return {
        maxAttempts : Math.max( 1, Math.floor( opts.maxAttempts ?? fallback?.maxAttempts ?? 3 )),
        baseDelayMs : Math.max( 0, opts.baseDelayMs ?? fallback?.baseDelayMs ?? 25 ),
        maxDelayMs  : Math.max( 0, opts.maxDelayMs ?? fallback?.maxDelayMs ?? 1000 ),
        jitter      : opts.jitter ?? fallback?.jitter ?? true,
        shouldRetry : opts.shouldRetry ?? fallback?.shouldRetry,
        onRetry     : opts.onRetry ?? fallback?.onRetry
    };
}

export async function executeWithTransientRetry<T>(
    fn: ( attempt: number ) => Promise<T>,
    options?: ModelRetryConfig,
    fallback?: ResolvedRetryConfig
): Promise<T>
{
    const resolved = resolveRetryConfig( options ?? true, fallback );

    if( !resolved || resolved.maxAttempts <= 1 ){ return fn( 1 ) }

    for( let attempt = 1; attempt <= resolved.maxAttempts; attempt++ )
    {
        try
        {
            return await fn( attempt );
        }
        catch( error )
        {
            if( attempt >= resolved.maxAttempts ){ throw error }

            const retryable = resolved.shouldRetry
                ? await resolved.shouldRetry( error, attempt )
                : isTransientMongoError( error );

            if( !retryable ){ throw error }

            const expDelay = Math.min( resolved.maxDelayMs, resolved.baseDelayMs * Math.pow( 2, attempt - 1 ));
            const delayMs = resolved.jitter
                ? Math.floor( expDelay * ( 0.5 + ( Math.random() * 0.5 )))
                : expDelay;

            await resolved.onRetry?.( error, attempt, delayMs );

            if( delayMs > 0 )
            {
                await new Promise( resolve => setTimeout( resolve, delayMs ));
            }
        }
    }

    /* c8 ignore next */
    return fn( resolved.maxAttempts );
}

export type ResolvedAuditConfig<DBE extends Document = Document> =
    {
        collection?       : string | Collection<Document>
        onAudit?          : ModelAuditCallback<DBE>
        actions           : Set<ModelAuditAction>
        captureBefore     : boolean
        captureAfter      : boolean
        computeDiff       : boolean
        redactFields?     : Set<string>
        redactReplacement : string
    };

export function resolveAuditConfig<DBE extends Document = Document>(
    config?: ModelAuditConfig<DBE>,
    fallback?: ResolvedAuditConfig<DBE>
): ResolvedAuditConfig<DBE> | undefined
{
    if( config === false ){ return undefined }

    if( config === undefined ){ return fallback }

    const opts = ( config === true
        ? {}
        : ( typeof config === 'string'
            ? { collection : config }
            : ( typeof config === 'function' ? { onAudit : config } : config ))) as {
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

    if( opts.enabled === false ){ return undefined }

    const onAudit = opts.onAudit ?? fallback?.onAudit;

    return {
        collection        : opts.collection ?? fallback?.collection ?? ( onAudit ? undefined : 'audit_logs' ),
        onAudit,
        actions           : opts.actions ? new Set<ModelAuditAction>( opts.actions ) : ( fallback?.actions ?? new Set<ModelAuditAction>([ 'create', 'update', 'delete' ])),
        captureBefore     : opts.captureBefore ?? fallback?.captureBefore ?? true,
        captureAfter      : opts.captureAfter ?? fallback?.captureAfter ?? true,
        computeDiff       : opts.computeDiff ?? fallback?.computeDiff ?? true,
        redactFields      : opts.redactFields !== undefined ? resolveRedactFieldsSet( opts.redactFields ) : fallback?.redactFields,
        redactReplacement : opts.redactReplacement ?? fallback?.redactReplacement ?? '[REDACTED]'
    };
}

function areAuditValuesEqual( a: unknown, b: unknown ): boolean
{
    if( a === b ){ return true }

    if(( isLibraryObjectId( a ) || isForeignObjectIdLike( a )) && ( isLibraryObjectId( b ) || isForeignObjectIdLike( b )))
    {
        return String( a ) === String( b );
    }

    return isDeepStrictEqual( a, b );
}

export function computeAuditDiff(
    before: Record<string, any> | undefined,
    after: Record<string, any> | undefined,
    redactFields?: Set<string>
): Record<string, ModelAuditDiffChange> | undefined
{
    if( !before || !after || typeof before !== 'object' || typeof after !== 'object' ){ return undefined }

    const keys = new Set([ ...Object.keys( before ), ...Object.keys( after ) ]);
    const changes: Record<string, ModelAuditDiffChange> = {};

    for( const key of keys )
    {
        if( redactFields && ( redactFields.has( key ) || redactFields.has( key.toLowerCase()))){ continue }

        if( !areAuditValuesEqual( before[key], after[key]))
        {
            changes[key] =
            {
                before : before[key],
                after  : after[key]
            };
        }
    }

    return Object.keys( changes ).length > 0 ? changes : undefined;
}

const UNSUPPORTED_MONGO_JSON_SCHEMA_KEYS = new Set([ '$schema', '$id', '$comment', '$defs', 'definitions', 'default', 'examples', 'format', 'readOnly', 'writeOnly', 'deprecated' ]);

function resolveJsonPointerRef( rootDoc: Document, ref: string ): Document | undefined
{
    if( !ref.startsWith( '#/' )){ return undefined }

    const segments = ref.slice( 2 ).split( '/' ).map( s => s.replace( /~1/g, '/' ).replace( /~0/g, '~' ));
    let current: any = rootDoc;

    for( const seg of segments )
    {
        if( !current || typeof current !== 'object' || !( seg in current )){ return undefined }

        current = current[seg];
    }

    return current && typeof current === 'object' && !Array.isArray( current ) ? current : undefined;
}

function mapJsonSchemaTypeToBsonTypes( t: string ): string[]
{
    switch ( t )
    {
        case 'integer':
            return [ 'int', 'long' ];

        case 'boolean':
            return [ 'bool' ];

        case 'number':
            return [ 'double', 'int', 'long', 'decimal' ];

        default:
            return [ t ];
    }
}

function normalizeMongoJsonSchemaInternal( node: Document, rootDoc: Document, seenRefs: Set<string> ): Document
{
    if( !node || typeof node !== 'object' || Array.isArray( node )){ return node }

    if( typeof node.$ref === 'string' )
    {
        const ref = node.$ref;
        const { $ref: _ignoredRef, ...siblings } = node;

        if( seenRefs.has( ref ))
        {
            const fallback = Object.keys( siblings ).length > 0 ? siblings : { bsonType : 'object' };

            return normalizeMongoJsonSchemaInternal( fallback, rootDoc, seenRefs );
        }

        const resolved = resolveJsonPointerRef( rootDoc, ref );

        if( resolved )
        {
            const nextSeen = new Set( seenRefs );

            nextSeen.add( ref );

            return normalizeMongoJsonSchemaInternal({ ...resolved, ...siblings }, rootDoc, nextSeen );
        }

        return Object.keys( siblings ).length > 0
            ? normalizeMongoJsonSchemaInternal( siblings, rootDoc, seenRefs )
            : {};
    }

    const out: Record<string, any> = {};

    for( const [ key, val ] of Object.entries( node ))
    {
        if( UNSUPPORTED_MONGO_JSON_SCHEMA_KEYS.has( key )){ continue }

        if( key === 'propertyNames' || key === 'if' || key === 'then' || key === 'else' || key === 'contains' )
        {
            continue;
        }

        if( key === 'exclusiveMinimum' && typeof val === 'number' )
        {
            out.minimum = val;
            out.exclusiveMinimum = true;
            continue;
        }

        if( key === 'exclusiveMaximum' && typeof val === 'number' )
        {
            out.maximum = val;
            out.exclusiveMaximum = true;
            continue;
        }

        if( key === 'const' )
        {
            out.enum = [ val ];
            continue;
        }

        if( key === 'type' && val === 'integer' )
        {
            out.bsonType = [ 'int', 'long' ];
            continue;
        }

        if( key === 'type' && Array.isArray( val ) && val.includes( 'integer' ))
        {
            const bsonSet = new Set<string>();

            for( const item of val )
            {
                if( typeof item === 'string' )
                {
                    for( const mapped of mapJsonSchemaTypeToBsonTypes( item ))
                    {
                        bsonSet.add( mapped );
                    }
                }
            }

            out.bsonType = Array.from( bsonSet );
            continue;
        }

        if( key === 'properties' && val && typeof val === 'object' && !Array.isArray( val ))
        {
            const props: Record<string, Document> = {};

            for( const [ pKey, pVal ] of Object.entries( val as Record<string, Document> ))
            {
                props[pKey] = pVal && typeof pVal === 'object' ? normalizeMongoJsonSchemaInternal( pVal, rootDoc, seenRefs ) : pVal;
            }

            out.properties = props;
            continue;
        }

        if( key === 'patternProperties' && val && typeof val === 'object' && !Array.isArray( val ))
        {
            const props: Record<string, Document> = {};

            for( const [ pKey, pVal ] of Object.entries( val as Record<string, Document> ))
            {
                props[pKey] = pVal && typeof pVal === 'object' ? normalizeMongoJsonSchemaInternal( pVal, rootDoc, seenRefs ) : pVal;
            }

            out.patternProperties = props;
            continue;
        }

        if(( key === 'anyOf' || key === 'oneOf' || key === 'allOf' ) && Array.isArray( val ))
        {
            out[key] = val.map( item => item && typeof item === 'object' ? normalizeMongoJsonSchemaInternal( item, rootDoc, seenRefs ) : item );
            continue;
        }

        if(( key === 'items' || key === 'additionalProperties' || key === 'not' ) && val && typeof val === 'object' )
        {
            out[key] = Array.isArray( val )
                ? val.map( item => item && typeof item === 'object' ? normalizeMongoJsonSchemaInternal( item, rootDoc, seenRefs ) : item )
                : normalizeMongoJsonSchemaInternal( val, rootDoc, seenRefs );
            continue;
        }

        out[key] = val;
    }

    return out;
}

export function normalizeMongoJsonSchema( raw: Document ): Document
{
    if( !raw || typeof raw !== 'object' || Array.isArray( raw )){ return raw }

    return normalizeMongoJsonSchemaInternal( raw, raw, new Set<string>());
}

export function wrapPropertyJsonSchema(
    subSchema: Document,
    paths: ReadonlyArray<{ path : string, array : boolean }>
): Document
{
    if( !paths.length ){ return subSchema }

    let current: Document = subSchema;

    for( let i = paths.length - 1; i >= 0; i-- )
    {
        const seg = paths[i]!;
        const fieldSchema: Document = seg.array
            ? { bsonType : 'array', items : current }
            : current;
        const parts = seg.path.split( '.' ).filter( Boolean );
        let wrapped = fieldSchema;

        for( let j = parts.length - 1; j >= 0; j-- )
        {
            wrapped =
            {
                bsonType : 'object',
                properties :
                {
                    [parts[j]!] : wrapped
                }
            };
        }

        current = wrapped;
    }

    return current;
}

export type ResolvedModelJsonSchema =
    {
        jsonSchema       : Document
        validationLevel  : ModelValidationLevel
        validationAction : ModelValidationAction
    };

function isJsonSchemaWrapper( config: ModelJsonSchemaConfig ): config is { schema : Document, validationLevel? : ModelValidationLevel, validationAction? : ModelValidationAction }
{
    return Boolean(
        config
        && typeof config === 'object'
        && !Array.isArray( config )
        && 'schema' in config
        && config.schema
        && typeof config.schema === 'object'
        && !( 'bsonType' in config )
        && !( 'properties' in config )
    );
}

export function extractSchemaJsonSchema( schema?: ModelSchemaInput<any> ): Document | undefined
{
    if( !schema || typeof schema !== 'object' ){ return undefined }

    if( '~standard' in schema && schema['~standard']?.jsonSchema )
    {
        const js = schema['~standard'].jsonSchema;
        const generator = js.input ?? js.output;

        if( typeof generator === 'function' )
        {
            return normalizeMongoJsonSchema( generator({ target : 'draft-07' }));
        }
    }

    if( 'toJSONSchema' in schema && typeof schema.toJSONSchema === 'function' )
    {
        return normalizeMongoJsonSchema( schema.toJSONSchema({ target : 'draft-7' }));
    }

    return undefined;
}

export function resolveModelJsonSchema(
    jsonSchemaConfig?: ModelJsonSchemaConfig,
    schema?: ModelSchemaInput<any>,
    overrides?: { validationLevel? : ModelValidationLevel, validationAction? : ModelValidationAction }
): ResolvedModelJsonSchema | undefined
{
    let rawSchema: Document | undefined;
    let level: ModelValidationLevel = overrides?.validationLevel ?? 'strict';
    let action: ModelValidationAction = overrides?.validationAction ?? 'error';

    if( jsonSchemaConfig )
    {
        if( isJsonSchemaWrapper( jsonSchemaConfig ))
        {
            rawSchema = normalizeMongoJsonSchema( jsonSchemaConfig.schema );
            level = overrides?.validationLevel ?? jsonSchemaConfig.validationLevel ?? 'strict';
            action = overrides?.validationAction ?? jsonSchemaConfig.validationAction ?? 'error';
        }
        else
        {
            rawSchema = normalizeMongoJsonSchema( jsonSchemaConfig );
        }
    }
    else
    {
        rawSchema = extractSchemaJsonSchema( schema );
    }

    if( !rawSchema ){ return undefined }

    return {
        jsonSchema       : rawSchema,
        validationLevel  : level,
        validationAction : action
    };
}



