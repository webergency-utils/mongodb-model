import { Document, Filter as MongoFilter, ObjectId } from 'mongodb';
import { getStageInfo, optimizeFilter } from '@webergency-utils/mongodb-query-optimizer';
import { hasOwnKeys, isNonPlainOptimizerValue } from './bson.js';
import { objectHash } from './object.js';
import { SyncComputedPropertyMethod } from '../types/index.js';

export * from './bson.js';
export * from './prefix.js';

export function collectAddedFields( pipeline: any[]): string[]
{
    const fields = new Set<string>();

    for( let i = 0; i < pipeline.length; i++ )
    {
        const stage = pipeline[i];
        const info = getStageInfo( stage, i );

        if( info.isUnknown )
        {
            const addedFields = stage?.$addFields || stage?.$set;

            if( addedFields && typeof addedFields === 'object' && !Array.isArray( addedFields ))
            {
                for( const prop in addedFields )
                {
                    if( Object.prototype.hasOwnProperty.call( addedFields, prop ))
                    {
                        fields.add( prop );
                    }
                }

                continue;
            }

            if( stage?.$lookup && typeof stage.$lookup.as === 'string' )
            {
                fields.add( stage.$lookup.as );

                continue;
            }

            if( stage?.$search || stage?.$searchMeta || stage?.$vectorSearch || stage?.$facet || stage?.$sortByCount || stage?.$bucket || stage?.$bucketAuto )
            {
                if( stage.$facet && typeof stage.$facet === 'object' )
                {
                    for( const prop in stage.$facet )
                    {
                        if( Object.prototype.hasOwnProperty.call( stage.$facet, prop ))
                        {
                            fields.add( prop );
                        }
                    }
                }

                continue;
            }

            if( stage?.$unset && Array.isArray( stage.$unset ) && stage.$unset.length === 0 ){ continue }

            throw new Error( `Unsupported pipeline stage: "${Object.keys( stage || {})[0]}"` );
        }

        for( const field of info.producedFields )
        {
            if( field !== '*' )
            {
                fields.add( field );
            }
        }

        for( const field of info.removedFields )
        {
            fields.delete( field );
        }
    }

    return [ ...fields ];
}

function copyKeysBefore( obj: Record<string, any>, stopKey: string ): Record<string, any>
{
    const out: Record<string, any> = {};

    for( const k in obj )
    {
        if( k === stopKey ){ break }

        if( Object.prototype.hasOwnProperty.call( obj, k ))
        {
            out[k] = obj[k];
        }
    }

    return out;
}

function cleanFilterForOptimizer( obj: any, preserveEmptyObjects: boolean = false ): any
{
    if( !obj || typeof obj !== 'object' ){ return obj }

    if( Array.isArray( obj ))
    {
        let out: any[] | undefined;
        const len = obj.length;

        for( let i = 0; i < len; i++ )
        {
            const rawItem = obj[i];
            const item = cleanFilterForOptimizer( rawItem, false );
            const isEmptyObj = item !== null && typeof item === 'object' && !Array.isArray( item ) && !hasOwnKeys( item );
            const keep = item !== undefined && item !== null && (
                typeof item !== 'object'
                || ( Array.isArray( item ) ? item.length > 0 : ( preserveEmptyObjects ? true : !isEmptyObj ))
            );

            if( !keep || item !== rawItem )
            {
                if( !out )
                {
                    out = obj.slice( 0, i );
                }
            }

            if( keep && out )
            {
                out.push( item );
            }
        }

        return out ?? obj;
    }

    if( isNonPlainOptimizerValue( obj )){ return obj }

    let result: Record<string, any> | undefined;

    for( const key in obj )
    {
        if( !Object.prototype.hasOwnProperty.call( obj, key )){ continue }

        const value = obj[key];

        if( value === undefined )
        {
            if( !key.startsWith( '$' ) || key === '$and' || key === '$or' )
            {
                if( !result )
                {
                    result = copyKeysBefore( obj, key );
                }

                continue;
            }

            if( result )
            {
                result[key] = value;
            }

            continue;
        }

        if( key === '$and' || key === '$or' )
        {
            const cleanedArr = Array.isArray( value ) ? cleanFilterForOptimizer( value, key === '$or' ) : [];

            if( cleanedArr.length === 0 )
            {
                if( !result )
                {
                    result = copyKeysBefore( obj, key );
                }
            }
            else if( cleanedArr !== value )
            {
                if( !result )
                {
                    result = copyKeysBefore( obj, key );
                }

                result[key] = cleanedArr;
            }
            else if( result )
            {
                result[key] = cleanedArr;
            }

            continue;
        }

        if( key === '$expr' && value !== null && typeof value === 'object' )
        {
            if( result )
            {
                result[key] = value;
            }

            continue;
        }

        if( value !== null && typeof value === 'object' && !Array.isArray( value ) && !isNonPlainOptimizerValue( value ))
        {
            const cleanedSub = cleanFilterForOptimizer( value );
            const keepSub = hasOwnKeys( cleanedSub ) || !hasOwnKeys( value );

            if( !keepSub )
            {
                if( !result )
                {
                    result = copyKeysBefore( obj, key );
                }
            }
            else if( cleanedSub !== value )
            {
                if( !result )
                {
                    result = copyKeysBefore( obj, key );
                }

                result[key] = cleanedSub;
            }
            else if( result )
            {
                result[key] = cleanedSub;
            }

            continue;
        }

        if( result )
        {
            result[key] = value;
        }
    }

    return result ?? obj;
}

const optimizedFilterCache = new WeakMap<object, MongoFilter<any>>();

function isShallowIdentical( a: Record<string, any>, b: Record<string, any> ): boolean
{
    let countA = 0;

    for( const k in a )
    {
        if( Object.prototype.hasOwnProperty.call( a, k ))
        {
            if( a[k] !== b[k] || !Object.prototype.hasOwnProperty.call( b, k )){ return false }

            countA++;
        }
    }

    let countB = 0;

    for( const k in b )
    {
        if( Object.prototype.hasOwnProperty.call( b, k ))
        {
            countB++;
        }
    }

    return countA === countB;
}

/**
 * Optimizes match filter by delegating to @webergency-utils/mongodb-query-optimizer
 * @param obj - filter to optimize
 * @returns optimized filter
 */
export function optimizeMatch( obj: MongoFilter<any> ): MongoFilter<any> | undefined
{
    if( !obj ){ return undefined }

    const cleaned = cleanFilterForOptimizer( obj );

    if( !cleaned || typeof cleaned !== 'object' ){ return undefined }

    if( !hasOwnKeys( cleaned )){ return {} }

    const cached = optimizedFilterCache.get( cleaned );

    if( cached !== undefined ){ return cached }

    const optimized = optimizeFilter( cleaned );

    if( optimized && typeof optimized === 'object' )
    {
        if( isShallowIdentical( cleaned, optimized ))
        {
            optimizedFilterCache.set( cleaned, cleaned );

            return cleaned;
        }

        optimizeFilter( optimized );
        optimizedFilterCache.set( cleaned, optimized );
    }

    return optimized;
}

export function mergeComputedProperties( ...objects: Array<{ [path: string] : Awaited<ReturnType<SyncComputedPropertyMethod>> | undefined } | undefined> ): { [path: string] : Awaited<ReturnType<SyncComputedPropertyMethod>> }
{
    const computed: { [path: string] : Awaited<ReturnType<SyncComputedPropertyMethod>> } = {};

    for( const properties of objects )
    {
        if( !properties ){ continue }

        for( const prefix in properties )
        {
            const prop = properties[prefix];

            if( !prop ){ continue }

            if( !computed[prefix])
            {
                computed[prefix] = { fields : {}, pipeline : [] };
            }

            computed[prefix].fields = { ...computed[prefix].fields, ...prop.fields };

            if( prop.pipeline )
            {
                computed[prefix].pipeline!.push( ...prop.pipeline );
            }
        }
    }

    for( const prefix in computed )
    {
        if( !computed[prefix].fields || !hasOwnKeys( computed[prefix].fields! ))
        {
            computed[prefix].fields = null;
        }

        if( !computed[prefix].pipeline?.length )
        {
            computed[prefix].pipeline = null;
        }

        if( !computed[prefix].fields && !computed[prefix].pipeline )
        {
            delete computed[prefix];
        }
    }

    return computed;
}

/**
 * Merges properties of multiple objects into one object - helper for optimizeMatch
 * @param objects - objects to merge
 * @returns merged object or false if there are conflicting properties
 */
export function mergeProperties( ...objects: object[]): object | false
{
    const result: any = {};

    if( !objects.every( el => el !== null && typeof el === 'object' && !Array.isArray( el )))
    {
        throw new Error( 'Invalid input - expected objects' );
    }

    for( const obj of objects as any[])
    {
        for( const [ key, value ] of Object.entries( obj ))
        {
            if( !Object.prototype.hasOwnProperty.call( result, key ))
            {
                result[key] = value;
                continue;
            }

            if( isConflicting( result[key], value )){ return false }

            if( isEq( result[key]) && !( result[key] !== null && typeof result[key] === 'object' && '$eq' in result[key]))
            {
                result[key] = { $eq : result[key] };
            }

            if( value !== null && typeof value === 'object' && ( value instanceof Date || value instanceof ObjectId || value instanceof RegExp ))
            {
                result[key] = { ...result[key], $eq : value };
            }
            else if( value !== null && typeof value === 'object' )
            {
                result[key] = { ...result[key], ...value };
            }
            else if( result[key] !== null && typeof result[key] === 'object' && !hasOwnKeys( result[key]))
            {
                result[key] = value;
            }
            else
            {
                result[key] = { ...result[key], $eq : value };
            }
        }
    }

    return result;
}

function isConflicting( obj1: any, obj2: any )
{
    if( obj1 === undefined || obj2 === undefined ){ return false }

    if( isEq( obj1 ) && isEq( obj2 )){ return true }

    if( obj1 !== null && obj2 !== null && typeof obj1 === 'object' && typeof obj2 === 'object' )
    {
        for( const key in obj1 )
        {
            if( Object.prototype.hasOwnProperty.call( obj1, key ) && Object.prototype.hasOwnProperty.call( obj2, key ))
            {
                return true;
            }
        }
    }

    return false;
}

function isEq( obj: any )
{
    return typeof obj === 'string' || typeof obj === 'number' || typeof obj === 'boolean' || obj === null
        || ( typeof obj === 'object'
            && (
                obj instanceof ObjectId
                || obj instanceof Date
                || obj instanceof RegExp
                || ( Object.keys( obj ).length === 1 && Object.prototype.hasOwnProperty.call( obj, '$eq' ))
            )
        );
}

/**
 * Extracts fields used in the pipeline by delegating to @webergency-utils/mongodb-query-optimizer
 * @param pipeline
 */
export function getUsedFields( pipeline: Document[]): { used : string[], ignored : string[] }
{
    const usedFields = new Set<string>();
    const ignoredFields = new Set<string>();

    for( let i = 0; i < pipeline.length; i++ )
    {
        const el = pipeline[i];
        const stage = Object.keys( el || {})[0];
        const info = getStageInfo( el, i );

        if( info.isUnknown )
        {
            if( stage === '$match' && el.$match && typeof el.$match === 'object' )
            {
                for( const key of Object.keys( el.$match ))
                {
                    if( !key.startsWith( '$' ) && !ignoredFields.has( key )){ usedFields.add( key ) }
                }

                continue;
            }

            if( stage === '$group' && el.$group && typeof el.$group === 'object' )
            {
                const withId = getStageInfo({ $group : { _id : null, ...el.$group } }, i );

                if( !withId.isUnknown )
                {
                    for( const field of withId.usedFields )
                    {
                        if( field !== '*' && !ignoredFields.has( field ))
                        {
                            usedFields.add( field );
                        }
                    }

                    for( const key of Object.keys( el.$group ))
                    {
                        ignoredFields.add( key );
                    }

                    continue;
                }
            }

            if( stage === '$search' || stage === '$searchMeta' || stage === '$vectorSearch' || stage === '$sortByCount' || stage === '$bucket' || stage === '$bucketAuto' )
            {
                if( stage === '$sortByCount' && typeof el.$sortByCount === 'string' && el.$sortByCount.startsWith( '$' ))
                {
                    const ref = el.$sortByCount.slice( 1 );

                    if( !ignoredFields.has( ref )){ usedFields.add( ref ) }
                }

                continue;
            }

            if( stage === '$facet' && el.$facet && typeof el.$facet === 'object' )
            {
                for( const subPipeline of Object.values( el.$facet ))
                {
                    if( Array.isArray( subPipeline ))
                    {
                        const subUsed = getUsedFields( subPipeline as Document[]);

                        for( const f of subUsed.used )
                        {
                            if( !ignoredFields.has( f )){ usedFields.add( f ) }
                        }
                    }
                }

                continue;
            }

            throw new Error( `Unsupported pipeline stage: "${stage}"` );
        }

        for( const field of info.usedFields )
        {
            if( field === '*' || ignoredFields.has( field )){ continue }

            if( stage === '$project' && el.$project?.[field] === 1 ){ continue }

            usedFields.add( field );
        }

        if( stage === '$replaceWith' && el.$replaceWith && typeof el.$replaceWith === 'object' && !Array.isArray( el.$replaceWith ))
        {
            for( const key of Object.keys( el.$replaceWith ))
            {
                if( !key.startsWith( '$' ))
                {
                    ignoredFields.add( key );
                }
            }
        }
        else if( stage === '$project' && el.$project && typeof el.$project === 'object' )
        {
            for( const key of Object.keys( el.$project ))
            {
                ignoredFields.add( key );
            }
        }
        else
        {
            for( const field of info.producedFields )
            {
                if( field !== '*' )
                {
                    ignoredFields.add( field );
                }
            }
        }
    }

    return { used : Array.from( usedFields ), ignored : Array.from( ignoredFields ) };
}

/**
 * Splits filter into stages to be put between unwinds based on the path
 * @param filter
 * @param paths
 * @returns {MongoFilter[]} - array of optimized filters for each stage
 */
export function splitFilterToStages<DBE>( filter: MongoFilter<DBE>, paths: { path : string, array : boolean }[]): MongoFilter<DBE>[]
{
    const result: MongoFilter<DBE>[] = [];
    const subPaths = getSubPaths( paths );

    for( let i = 0; i <= subPaths.length; i++ )
    {
        const stage = subPaths.slice( 0, i ).join( '.' );
        const nextStage = subPaths.slice( 0, i + 1 ).join( '.' );

        result.push( optimizeMatch( subfilter( filter, stage, nextStage, paths )) as MongoFilter<DBE> );
    }

    return result;
}

/**
 * Create subPaths for unwinds
 * a[].b.c[].d[].e.f  =>  a, b.c, d, e.f
 * @param paths
 */
export function getSubPaths( paths: { path : string, array : boolean }[]): string[]
{
    const subPaths: string[] = [];
    let current = '';

    for( const el of paths )
    {
        if( !el.array )
        {
            current += ( current ? '.' : '' ) + el.path;
        }
        else
        {
            current += ( current ? '.' : '' ) + el.path;
            subPaths.push( current );
            current = '';
        }
    }

    if( current !== '' )
    {
        subPaths.push( current );
    }

    return subPaths;
}

/**
 * Extracts properties from filter that are relevant for the given stage
 * @param filter
 * @param stage
 * @param nextStage
 * @param paths
 */
export function subfilter( filter: MongoFilter<any>, stage: string, nextStage: string, paths: { path : string, array : boolean }[])
{
    const result: MongoFilter<any> = {};

    if( stage === nextStage ){ return filter }

    const lastDot = stage.lastIndexOf( '.' );
    const lastStagePart = lastDot === -1 ? stage : stage.slice( lastDot + 1 );
    const currentStageIndex = paths.findIndex( s => s.path === lastStagePart );
    let lastArrayStageIndex = -1;

    for( let i = 0; i < paths.length; i++ )
    {
        if( paths[paths.length - 1 - i].array )
        {
            lastArrayStageIndex = paths.length - 1 - i;
            break;
        }
    }

    const isAfterLastArrayStage = currentStageIndex >= lastArrayStageIndex;

    for( const key in filter )
    {
        if( !Object.prototype.hasOwnProperty.call( filter, key )){ continue }

        const value = filter[key];

        if( key === '$and' )
        {
            for( const andCondition of value as any[])
            {
                const sub = subfilter( andCondition, stage, nextStage, paths );

                if( hasOwnKeys( sub ))
                {
                    if( !result.$and )
                    {
                        result.$and = [];
                    }

                    result.$and.push( sub );
                }
            }
        }
        else if( key === '$or' )
        {
            const tmpFilter: MongoFilter<any> = {};

            for( const orCondition of value as any[])
            {
                const sub = subfilter( orCondition, stage, nextStage, paths );

                if( !tmpFilter.$or )
                {
                    tmpFilter.$or = [];
                }

                tmpFilter.$or.push( sub );
            }

            if( objectHash( tmpFilter.$or ) === objectHash( value ))
            {
                result.$or = tmpFilter.$or;
            }
        }
        else if( shouldBeAddedToStage( key, value, stage, nextStage ))
        {
            result[key] = value;
        }
        else if( typeof value === 'object' && value !== null && Object.keys( value ).length === 1 )
        {
            const operator = value.$in
                ? '$in'
                : ( value.$nin || value.$not?.$in ? '$nin' : undefined );

            if( operator && !isAfterLastArrayStage )
            {
                const elemMatch = transformToElemMatch( key, value.$in || value.$nin || value.$not.$in, operator, paths );

                if( elemMatch && elemMatch.key !== '' )
                {
                    const existing = result[elemMatch.key];

                    if( existing && typeof existing === 'object' && existing.$elemMatch && typeof existing.$elemMatch === 'object' )
                    {
                        const nextElem = elemMatch.value.$elemMatch as Record<string, any>;
                        const hasKeyConflict = Object.keys( nextElem ).some( k => Object.prototype.hasOwnProperty.call( existing.$elemMatch, k ));

                        if( hasKeyConflict )
                        {
                            result[elemMatch.key] = { $elemMatch : { $and : [ existing.$elemMatch, nextElem ] } };
                        }
                        else
                        {
                            result[elemMatch.key] = { $elemMatch : { ...existing.$elemMatch, ...nextElem } };
                        }
                    }
                    else
                    {
                        result[elemMatch.key] = elemMatch.value;
                    }
                }
            }
            else if( isAfterLastArrayStage )
            {
                result[key] = value;
            }
        }
    }

    return result;
}

export function transformToElemMatch( key: string, value: any[], operator: '$in' | '$nin', paths: { path : string, array : boolean }[]): { key : string, value : { $elemMatch : object } } | false
{
    const path = splitToSubPaths( key, paths );

    return {
        key   : path.prefix,
        value : { $elemMatch : { [path.property] : { [operator] : value } } }
    };
}

/**
 * Splits given path into prefix that is part of the full model path and the rest. Prefix is the furthest path that leads to an array, property is the rest.
 * @param path - path to split
 * @param paths - reference full path
 */
function splitToSubPaths( path: string, paths: { path : string, array : boolean }[]): { prefix : string, property : string }
{
    const splitPath = path.split( '.' );
    let furthestArrayIndex = -1;

    for( let i = 0; i < splitPath.length; i++ )
    {
        const p = splitPath[splitPath.length - 1 - i];

        if( paths.some( s => s.path === p && s.array ))
        {
            furthestArrayIndex = i;
            break;
        }
    }

    if( furthestArrayIndex === -1 ){ return { prefix : '', property : path } }

    return {
        prefix   : splitPath.slice( 0, splitPath.length - furthestArrayIndex ).join( '.' ),
        property : splitPath.slice( splitPath.length - furthestArrayIndex ).join( '.' )
    };
}

const BREAKING_OPERATORS = new Set([ '$not', '$ne', '$in', '$nin', '$expr', '$elemMatch', '$function' ]);

function matchesStagePrefix( key: string, prefix: string ): boolean
{
    if( prefix === '' ){ return true }

    return key === prefix || key.startsWith( prefix + '.' );
}

function shouldBeAddedToStage( key: string, value: any, stage: string, nextStage: string ): boolean
{
    if( !key.startsWith( '$' ) && ( !matchesStagePrefix( key, stage ) || ( matchesStagePrefix( key, stage ) && !matchesStagePrefix( key, nextStage ))))
    {
        return true;
    }

    if( matchesStagePrefix( key, nextStage ))
    {
        if( typeof value !== 'object' || value === null || allOperationsAllowed( value )){ return true }
    }

    return false;
}

function allOperationsAllowed( obj: any ): boolean
{
    return !hasBreakingOperation( obj )
        && ( obj['$exists'] === undefined || obj['$exists'] === true );
}

function hasBreakingOperation( obj: any ): boolean
{
    if( !obj || typeof obj !== 'object' ){ return false }

    for( const key in obj )
    {
        if( !Object.prototype.hasOwnProperty.call( obj, key )){ continue }

        if( key.startsWith( '$' ) && BREAKING_OPERATORS.has( key )){ return true }

        const value = obj[key];

        if( typeof value === 'object' && value !== null && hasBreakingOperation( value ))
        {
            return true;
        }
    }

    return false;
}
