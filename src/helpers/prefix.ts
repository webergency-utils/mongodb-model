import { Document, FindOptions, ObjectId, UpdateFilter } from 'mongodb';
import { isNonPlainOptimizerValue } from './bson.js';
import { objectSet } from './object.js';

type Filter = Record<string, any>;

const EXPRESSION_OPERATORS = new Set(
    [
        '$cond',
        '$switch',
        '$function',
        '$accumulator',
        '$reduce',
        '$map',
        '$filter',
        '$convert',
        '$dateFromString'
    ]);

const VALUE_PIPELINE_STAGES = new Set([ '$addFields', '$match', '$set', '$sort' ]);
const QUERY_COMPARISON_OPERATORS = new Set([ '$eq', '$ne', '$in', '$nin', '$gt', '$gte', '$lt', '$lte', '$all', '$regex', '$options', '$exists', '$type', '$size', '$mod' ]);
const COMPOUND_PIPELINE_STAGES = new Set([ '$bucket', '$bucketAuto', '$fill', '$graphLookup', '$replaceRoot', '$replaceWith', '$sample', '$unwind' ]);

function getSingleOwnKey( obj: object ): string | undefined
{
    let singleKey: string | undefined;

    for( const key in obj )
    {
        if( Object.prototype.hasOwnProperty.call( obj, key ))
        {
            if( singleKey !== undefined ){ return undefined }

            singleKey = key;
        }
    }

    return singleKey;
}

function getFirstOwnKey( obj: object ): string | undefined
{
    for( const key in obj )
    {
        if( Object.prototype.hasOwnProperty.call( obj, key )){ return key }
    }

    return undefined;
}

function addPrefixToValue( filter: Filter | any, prefix: string, prefixKeys: boolean = true, prefixStrings: boolean = true ): Filter | any
{
    if( typeof filter === 'string' )
    {
        if( !prefixStrings || !filter.startsWith( '$' )){ return filter }

        if( filter.startsWith( '$$ROOT.' )){ return '$' + filter.substring( 7 ) }

        if( filter.startsWith( '$_root.' )){ return '$' + filter.substring( 7 ) }

        if( filter.length > 1 && filter.charCodeAt( 1 ) !== 36 )
        {
            return prefix ? '$' + prefix + '.' + filter.substring( 1 ) : filter;
        }

        return filter;
    }

    if( typeof filter !== 'object' || filter === null ){ return filter }

    if( Array.isArray( filter ))
    {
        const len = filter.length;
        const out = new Array( len );

        for( let i = 0; i < len; i++ )
        {
            out[i] = addPrefixToValue( filter[i], prefix, prefixKeys, prefixStrings );
        }

        return out;
    }

    if( isNonPlainOptimizerValue( filter )){ return filter }

    const singleKey = getSingleOwnKey( filter );

    if( singleKey !== undefined && EXPRESSION_OPERATORS.has( singleKey ))
    {
        if( singleKey === '$switch' )
        {
            return {
                $switch :
                {
                    branches : filter.$switch.branches.map(( branch: any ) => ({
                        ...branch,
                        case : addPrefixToValue( branch.case, prefix, prefixKeys, true ),
                        ...( branch.then !== undefined ? { then : addPrefixToValue( branch.then, prefix, false, true ) } : {})
                    })),
                    ...( filter.$switch.default !== undefined ? { default : addPrefixToValue( filter.$switch.default, prefix, false, true ) } : {})
                }
            };
        }

        if( singleKey === '$function' )
        {
            return {
                $function :
                {
                    lang : filter.$function.lang,
                    args : addPrefixToValue( filter.$function.args, prefix, false, true ),
                    body : filter.$function.body
                }
            };
        }

        const inner = filter[singleKey];

        if( Array.isArray( inner ) || typeof inner !== 'object' || inner === null )
        {
            return { [singleKey] : addPrefixToValue( inner, prefix, false, true ) };
        }

        const mapped: Record<string, any> = {};

        for( const k in inner )
        {
            if( Object.prototype.hasOwnProperty.call( inner, k ))
            {
                mapped[k] = addPrefixToValue( inner[k], prefix, false, true );
            }
        }

        return { [singleKey] : mapped };
    }

    if( !prefixKeys && singleKey !== undefined && singleKey.startsWith( '$' ))
    {
        if( QUERY_COMPARISON_OPERATORS.has( singleKey ))
        {
            return { [singleKey] : addPrefixToValue( filter[singleKey], prefix, false, false ) };
        }

        return { [singleKey] : addPrefixToValue( filter[singleKey], prefix, false, true ) };
    }

    return addPrefixToFilter( filter, prefix, prefixKeys, prefixStrings );
}

export function addPrefixToFilter( filter: Filter, prefix: string, prefixKeys: boolean = true, prefixStrings: boolean = false ): Filter
{
    if( Array.isArray( filter ))
    {
        const len = filter.length;
        const out = new Array( len );

        for( let i = 0; i < len; i++ )
        {
            out[i] = addPrefixToValue( filter[i], prefix, prefixKeys, prefixStrings );
        }

        return out;
    }

    const newFilter: Filter = {};
    let rootFilterObj: Filter | undefined;

    for( const key in filter )
    {
        if( Object.prototype.hasOwnProperty.call( filter, key ))
        {
            if( key === '_root' )
            {
                rootFilterObj = addPrefixToValue( filter[key], prefix, false, prefixStrings );
            }
            else if( key.startsWith( '_root.' ))
            {
                newFilter[key.substring( 6 )] = addPrefixToValue( filter[key], prefix, false, prefixStrings );
            }
            else if( key === '$function' )
            {
                const fnVal = filter.$function;

                newFilter.$function = fnVal && typeof fnVal === 'object'
                    ? {
                        lang : fnVal.lang,
                        args : addPrefixToValue( fnVal.args, prefix, false, true ),
                        body : fnVal.body
                    }
                    : fnVal;
            }
            else if( key === '$expr' )
            {
                newFilter.$expr = addPrefixToValue( filter.$expr, prefix, false, true );
            }
            else if( !prefixKeys || key.startsWith( '$' ))
            {
                const nextPrefixStrings = QUERY_COMPARISON_OPERATORS.has( key ) ? false : prefixStrings;

                newFilter[key] = addPrefixToValue( filter[key], prefix, prefixKeys, nextPrefixStrings );
            }
            else
            {
                const outKey = prefix ? `${prefix}.${key}` : key;
                const val = filter[key];
                const isExprVal = val !== null && typeof val === 'object' && !Array.isArray( val ) && !isNonPlainOptimizerValue( val );

                newFilter[outKey] = addPrefixToValue( val, prefix, false, prefixStrings || isExprVal );
            }
        }
    }

    if( rootFilterObj && typeof rootFilterObj === 'object' && !Array.isArray( rootFilterObj ))
    {
        for( const rKey in rootFilterObj )
        {
            if( !Object.prototype.hasOwnProperty.call( rootFilterObj, rKey )){ continue }

            if( Object.prototype.hasOwnProperty.call( newFilter, rKey ))
            {
                const existing = newFilter[rKey];
                const incoming = rootFilterObj[rKey];

                if( rKey === '$and' && Array.isArray( existing ) && Array.isArray( incoming ))
                {
                    newFilter.$and = [ ...existing, ...incoming ];
                }
                else
                {
                    const andBranches = Array.isArray( newFilter.$and ) ? [ ...newFilter.$and ] : [];

                    andBranches.push({ [rKey] : existing }, { [rKey] : incoming });
                    delete newFilter[rKey];
                    newFilter.$and = andBranches;
                }
            }
            else
            {
                newFilter[rKey] = rootFilterObj[rKey];
            }
        }
    }

    return newFilter;
}

export function addPrefixToPipeline( pipeline: Document[], prefix: string ): Document[]
{
    if( !prefix ){ return pipeline }

    const prefixed: Document[] = [];

    for( let i = 0; i < pipeline.length; i++ )
    {
        const pipelineStage = pipeline[i];
        const stage = getFirstOwnKey( pipelineStage )!;
        const query = pipelineStage[stage];

        if( VALUE_PIPELINE_STAGES.has( stage ))
        {
            prefixed.push({ [stage] : addPrefixToValue( query, prefix, true, stage !== '$match' ) });
        }
        else if( stage === '$facet' )
        {
            const facetOut: Record<string, Document[]> = {};

            for( const key in query )
            {
                if( Object.prototype.hasOwnProperty.call( query, key ))
                {
                    facetOut[key] = Array.isArray( query[key]) ? addPrefixToPipeline( query[key], prefix ) : query[key];
                }
            }

            prefixed.push({ $facet : facetOut });
        }
        else if( stage === '$group' )
        {
            const grouped: Record<string, any> = {};

            for( const key in query )
            {
                if( Object.prototype.hasOwnProperty.call( query, key ))
                {
                    grouped[key === '_id' ? key : prefix + '.' + key] = addPrefixToValue( query[key], prefix );
                }
            }

            prefixed.push({ [stage] : grouped });
        }
        else if( stage === '$limit' || stage === '$skip' )
        {
            prefixed.push({ [stage] : query });
        }
        else if( stage === '$unset' || stage === '$count' )
        {
            prefixed.push({ [stage] : Array.isArray( query ) ? query.map( field => `${prefix}.${field}` ) : `${prefix}.${query}` });
        }
        else if( stage === '$project' )
        {
            prefixed.push({ [stage] : projectionToProject( query, prefix ) });
        }
        else if( stage === '$densify' )
        {
            const densifyField = typeof query.field === 'string' && !query.field.startsWith( '$' )
                ? `${prefix}.${query.field}`
                : addPrefixToValue( query.field, prefix );
            const partitionByFields = Array.isArray( query.partitionByFields )
                ? query.partitionByFields.map(( field: string ) =>
                    typeof field === 'string' && !field.startsWith( '$' )
                        ? `${prefix}.${field}`
                        : addPrefixToValue( field, prefix ))
                : undefined;
            const bounds = Array.isArray( query.range?.bounds )
                ? query.range.bounds.map(( bound: any ) => addPrefixToValue( bound, prefix ))
                : query.range?.bounds;

            prefixed.push(
                {
                    $densify :
                    {
                        field : densifyField,
                        ...( partitionByFields ? { partitionByFields } : {}),
                        range :
                        {
                            step : query.range.step,
                            ...( query.range.unit !== undefined ? { unit : query.range.unit } : {}),
                            bounds
                        }
                    }
                });
        }
        else if( stage === '$geoNear' )
        {
            const geo: Record<string, any> = {};

            for( const key in query )
            {
                if( Object.prototype.hasOwnProperty.call( query, key ))
                {
                    geo[key] = addPrefixToValue( query[key], prefix );
                }
            }

            geo.near = query.near;
            prefixed.push({ $geoNear : geo });
        }
        else if( stage === '$lookup' )
        {
            let letVars: Record<string, any> | undefined;

            if( query.let )
            {
                letVars = {};

                for( const key in query.let )
                {
                    if( Object.prototype.hasOwnProperty.call( query.let, key ))
                    {
                        letVars[key] = addPrefixToValue( query.let[key], prefix );
                    }
                }
            }

            prefixed.push(
                {
                    $lookup :
                    {
                        ...query,
                        from : query.from,
                        ...( query.localField ? { localField : prefix + '.' + query.localField } : undefined ),
                        ...( query.foreignField ? { foreignField : query.foreignField } : undefined ),
                        as   : prefix + '.' + query.as,
                        ...( letVars ? { let : letVars } : undefined )
                    }
                });
        }
        else if( COMPOUND_PIPELINE_STAGES.has( stage ))
        {
            if( typeof query === 'string' )
            {
                prefixed.push({ [stage] : addPrefixToValue( query, prefix ) });
            }
            else
            {
                const mapped: Record<string, any> = {};

                for( const key in query )
                {
                    if( Object.prototype.hasOwnProperty.call( query, key ))
                    {
                        mapped[key] = addPrefixToValue( query[key], prefix );
                    }
                }

                prefixed.push({ [stage] : mapped });
            }
        }
        else
        {
            throw new Error( `Unsupported pipeline stage: "${stage}"` );
        }
    }

    return prefixed;
}

export function addPrefixToUpdate<RootDBE, DBE>( update: Partial<DBE> | UpdateFilter<DBE>, prefix: string, parentOp?: string ): Partial<RootDBE> | UpdateFilter<RootDBE>
{
    const newUpdate: Record<string, any> = {};
    const record = update as Record<string, any>;

    for( const key in record )
    {
        if( Object.prototype.hasOwnProperty.call( record, key ))
        {
            const value = record[key];

            if( key.startsWith( '$' ))
            {
                newUpdate[key] = addPrefixToUpdate( value, prefix, key );
            }
            else
            {
                newUpdate[`${prefix}.${key}`] = parentOp === '$rename' && typeof value === 'string'
                    ? `${prefix}.${value}`
                    : value;
            }
        }
    }

    return newUpdate;
}

function hasNonOperatorKeys( obj: object ): boolean
{
    for( const key in obj )
    {
        if( Object.prototype.hasOwnProperty.call( obj, key ) && key.startsWith( '$' ))
        {
            return false;
        }
    }

    return true;
}

export function isExclusionProjection( projection: FindOptions['projection']): boolean
{
    if( typeof projection !== 'object' || projection === null ){ return false }

    let isExclusion: boolean | undefined = undefined;
    let sawIdExclusion = false;
    const record = projection as Record<string, any>;

    for( const key in record )
    {
        if( !Object.prototype.hasOwnProperty.call( record, key )){ continue }

        const value = record[key];
        const isZeroOrFalse = ( typeof value === 'number' && value === 0 ) || value === false;

        if( isZeroOrFalse )
        {
            if( key === '_id' )
            {
                sawIdExclusion = true;
                continue;
            }

            if( isExclusion === false ){ throw new Error( 'Projection cannot contain both exclusion and inclusion' ) }

            isExclusion = true;
        }
        else if( typeof value === 'object' && value !== null && hasNonOperatorKeys( value ))
        {
            const res = isExclusionProjection( value );

            if( isExclusion !== undefined && isExclusion !== res )
            {
                throw new Error( 'Projection cannot contain both exclusion and inclusion' );
            }

            isExclusion = res;
        }
        else
        {
            if( isExclusion === true ){ throw new Error( 'Projection cannot contain both exclusion and inclusion' ) }

            isExclusion = false;
        }
    }

    if( isExclusion !== undefined ){ return isExclusion }

    return sawIdExclusion;
}

/**
 * Converts projection to project object
 * @param projection - projection to convert
 * @param prefix - prefix to add to keys
 * @param prefixKeys - whether to add prefix to object keys
 * @param fullPath - full path to the object - used for nested object projections
 * @param simpleKeys - true if keys are simple - without dots
 */
function projectionToProjectInternal(
    projection: FindOptions['projection'] = {},
    prefix: string = '',
    prefixKeys: boolean = false,
    fullPath: string = '',
    simpleKeys?: boolean
): Record<string, unknown>
{
    if( Array.isArray( projection ))
    {
        return projection.map( item =>
        {
            if( item )
            {
                if( item instanceof ObjectId || item instanceof Date || item instanceof RegExp )
                {
                    return item;
                }
                else if( typeof item === 'string' )
                {
                    return addPrefixToValue( item, prefix, false );
                }
                else if( typeof item === 'object' )
                {
                    return projectionToProjectInternal( item, prefix, false, fullPath );
                }
            }

            return item;
        }) as unknown as Record<string, unknown>;
    }

    const result: Document = {};
    const record = ( projection || {}) as Record<string, any>;

    for( const key in record )
    {
        if( !Object.prototype.hasOwnProperty.call( record, key )){ continue }

        const value = record[key];

        if( key.startsWith( '$' ) && prefixKeys ){ throw new Error( 'Projection key cannot start with "$"' ) }

        if( key.startsWith( '$' ))
        {
            result[key] = projectionToProjectInternal( value, prefix, false, fullPath );
        }
        else
        {
            const prefixedKey = prefix ? prefix + '.' + key : key;
            const keyFullPath = fullPath ? fullPath + '.' + key : key;
            let projectedValue: any;

            switch ( typeof value )
            {
                case 'number':
                    projectedValue = ( value === 0 ) ? 0 : '$' + keyFullPath;
                    break;

                case 'boolean':
                    projectedValue = value ? '$' + keyFullPath : 0;
                    break;

                case 'string':
                    projectedValue = addPrefixToValue( value, prefix, false );
                    break;

                case 'object':
                    projectedValue = projectionToProjectInternal( value, prefix, false, keyFullPath );
                    break;

                default:
                    throw new Error( 'Unsupported projection value type' );
            }

            if( simpleKeys )
            {
                const targetKey = prefixKeys ? prefixedKey : key;

                if( targetKey.includes( '.' ))
                {
                    objectSet( result, targetKey.split( '.' ), projectedValue );
                }
                else
                {
                    result[targetKey] = projectedValue;
                }
            }
            else
            {
                result[prefixKeys ? prefixedKey : key] = projectedValue;
            }
        }
    }

    return result;
}

export function projectionToReplace( projection: FindOptions['projection'] = {}, prefix?: string ): Record<string, unknown>
{
    return projectionToProjectInternal( projection, prefix, false, prefix, true );
}

export function projectionToProject( projection: FindOptions['projection'] = {}, prefix?: string, prefixKeys: boolean = true ): Record<string, unknown>
{
    return projectionToProjectInternal( projection, prefix, prefixKeys, prefix, false );
}

/**
 * Builds update parameters for property model update
 * @param paths
 * @param parentID
 */
export function propertyModelUpdateParams( paths: { path : string, array : boolean }[], parentID: any, ancestorIds?: any[])
{
    let parentPath: string | undefined = paths.slice( 0, paths.length - 1 ).map( p => p.path ).join( '.' );
    parentPath = parentPath !== '' ? parentPath + '.' : undefined;
    const parentIDPath = parentPath ? parentPath + 'id' : '_id';

    const currModelSubPath = paths[paths.length - 1];

    let updatePath = paths.slice( 0, paths.length - 1 ).map(( p, i ) => p.path + ( p.array ? `.$[path${i}]` : '' )).join( '.' );
    updatePath = updatePath !== '' ? `${updatePath}.${currModelSubPath.path}` : currModelSubPath.path;

    const arrayFilters: Document[] = [];
    let ancestorIdx = 0;

    for( let i = 0; i < paths.length - 1; i++ )
    {
        const path = paths[i];

        if( path.array )
        {
            if( ancestorIds && ancestorIdx < ancestorIds.length )
            {
                let nextArrayOrEnd = i + 1;

                while( nextArrayOrEnd < paths.length - 1 && !paths[nextArrayOrEnd].array )
                {
                    nextArrayOrEnd++;
                }

                let segmentRest = paths.slice( i + 1, nextArrayOrEnd ).map( p => p.path ).join( '.' );
                segmentRest = segmentRest !== '' ? segmentRest + '.' : '';
                arrayFilters.push({ [`path${i}.${segmentRest}id`] : ancestorIds[ancestorIdx] });
                ancestorIdx++;
            }
            else
            {
                let pathRest = paths.slice( i + 1, paths.length - 1 ).map( p => p.path ).join( '.' );
                pathRest = pathRest !== '' ? pathRest + '.' : '';
                arrayFilters.push({ [`path${i}.${pathRest}id`] : parentID });
            }
        }
    }

    return { parentIDPath, updatePath, arrayFilters };
}

export function propertyModelTargetUpdateParams(
    paths: { path : string, array : boolean }[],
    targetIdCondition: any,
    extraEntryConditions?: Record<string, unknown>
): { updatePrefix : string, arrayFilters? : Document[] }
{
    const leaf = paths[paths.length - 1];

    if( leaf.array )
    {
        const ancestorPrefix = paths.slice( 0, -1 ).map( p => p.path + ( p.array ? '.$[]' : '' )).join( '.' );
        const updatePrefix = ( ancestorPrefix ? ancestorPrefix + '.' : '' ) + leaf.path + '.$[entry]';
        const entryFilter: Document = { 'entry.id' : targetIdCondition };

        if( extraEntryConditions )
        {
            for( const [ k, v ] of Object.entries( extraEntryConditions ))
            {
                entryFilter[`entry.${k}`] = v;
            }
        }

        return {
            updatePrefix,
            arrayFilters : [ entryFilter ]
        };
    }

    const lastArrayIdx = paths.findLastIndex( p => p.array );

    if( lastArrayIdx === -1 )
    {
        return {
            updatePrefix : paths.map( p => p.path ).join( '.' )
        };
    }

    const prefixParts = paths.map(( p, idx ) =>
    {
        if( idx < lastArrayIdx ){ return p.path + ( p.array ? '.$[]' : '' ) }

        if( idx === lastArrayIdx ){ return p.path + '.$[entry]' }

        return p.path;
    });

    const tailPath = paths.slice( lastArrayIdx + 1 ).map( p => p.path ).join( '.' );
    const entryFilter: Document = { [`entry.${tailPath}.id`] : targetIdCondition };

    if( extraEntryConditions )
    {
        for( const [ k, v ] of Object.entries( extraEntryConditions ))
        {
            entryFilter[`entry.${tailPath}.${k}`] = v;
        }
    }

    return {
        updatePrefix : prefixParts.join( '.' ),
        arrayFilters : [ entryFilter ]
    };
}
