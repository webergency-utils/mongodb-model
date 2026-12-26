import { Document, Filter, Sort } from 'mongodb';
import { resolveBSONObject } from './helpers/bson.js';

export type ModelAtlasSearchSpec =
    {
        index?                  : string
        text?                   : { query : string | string[], path : string | string[], fuzzy? : Record<string, unknown>, score? : Record<string, unknown> }
        phrase?                 : { query : string | string[], path : string | string[], slop? : number }
        autocomplete?           : { query : string | string[], path : string, fuzzy? : Record<string, unknown>, tokenOrder? : 'any' | 'sequential' }
        compound?               : { must? : Document[], mustNot? : Document[], should? : Document[], filter? : Document[], minimumShouldMatch? : number }
        operator?               : Document
        highlight?              : { path : string | string[], maxCharsToExamine? : number, maxNumPassages? : number }
        count?                  : { type : 'lowerBound' | 'total', threshold? : number }
        returnStoredSource?     : boolean
        scoreDetails?           : boolean
        searchAfter?            : string
        searchBefore?           : string
        sort?                   : Sort
        concurrent?             : boolean
        includeScore?           : boolean | string
        includeHighlights?      : boolean | string
        includePaginationToken? : boolean | string
    };

export type ModelVectorSearchSpec<DBE extends Document = Document> =
    {
        index          : string
        path           : string
        queryVector    : number[]
        limit          : number
        numCandidates? : number
        exact?         : boolean
        filter?        : Filter<DBE>
        includeScore?  : boolean | string
    };

export type ModelFacetSliceSpec<DBE extends Document = Document> =
    | Document[]
    | {
        filter?      : Filter<DBE>
        sort?        : Sort
        skip?        : number
        limit?       : number
        projection?  : Document
        sortByCount? : string
        bucket?      : { groupBy : string, boundaries : unknown[], default? : unknown, output? : Document }
        bucketAuto?  : { groupBy : string, buckets : number, output? : Document, granularity? : string }
        group?       : Document
        count?       : string | true
        pipeline?    : Document[]
        as?          : string
    };

export type ModelGroupBySpec =
    {
        by      : string | readonly string[]
        count?  : boolean | string
        sum?    : string | readonly string[] | Record<string, string | number>
        avg?    : string | readonly string[] | Record<string, string>
        min?    : string | readonly string[] | Record<string, string>
        max?    : string | readonly string[] | Record<string, string>
        first?  : string | readonly string[] | Record<string, string>
        last?   : string | readonly string[] | Record<string, string>
        having? : Document
        sort?   : Sort
        skip?   : number
        limit?  : number
    };

export function buildAtlasSearchStages( spec: ModelAtlasSearchSpec ): { stage : Document, metaAddFields? : Document }
{
    const {
        includeScore,
        includeHighlights,
        includePaginationToken,
        operator,
        ...rest
    } = spec;

    const searchBody: Record<string, unknown> = operator
        ? { ...rest, ...operator }
        : { ...rest };

    const metaFields: Record<string, unknown> = {};

    if( includeScore )
    {
        const fieldName = typeof includeScore === 'string' ? includeScore : 'searchScore';
        metaFields[fieldName] = { $meta : 'searchScore' };
    }

    if( includeHighlights )
    {
        const fieldName = typeof includeHighlights === 'string' ? includeHighlights : 'searchHighlights';
        metaFields[fieldName] = { $meta : 'searchHighlights' };
    }

    if( includePaginationToken )
    {
        const fieldName = typeof includePaginationToken === 'string' ? includePaginationToken : 'searchSequenceToken';
        metaFields[fieldName] = { $meta : 'searchSequenceToken' };
    }

    return {
        stage : { $search : resolveBSONObject( searchBody ) },
        ...( Object.keys( metaFields ).length > 0 ? { metaAddFields : { $addFields : metaFields } } : {})
    };
}

export function buildVectorSearchStages<DBE extends Document = Document>(
    spec: ModelVectorSearchSpec<DBE>,
    preFilter?: Filter<DBE>
): { stage : Document, metaAddFields? : Document }
{
    const { includeScore, filter: specFilter, exact, numCandidates, ...rest } = spec;
    const mergedFilter = preFilter && Object.keys( preFilter ).length > 0
        ? ( specFilter && Object.keys( specFilter ).length > 0
            ? { $and : [ specFilter, preFilter ] }
            : preFilter )
        : specFilter;

    const vectorBody: Record<string, unknown> =
    {
        ...rest,
        ...( exact ? { exact : true } : { numCandidates : numCandidates ?? Math.max( spec.limit * 10, 50 ) }),
        ...( mergedFilter && Object.keys( mergedFilter ).length > 0 ? { filter : resolveBSONObject( mergedFilter as Record<string, any> ) } : {})
    };

    const metaFields: Record<string, unknown> = {};

    if( includeScore )
    {
        const fieldName = typeof includeScore === 'string' ? includeScore : 'vectorScore';
        metaFields[fieldName] = { $meta : 'vectorSearchScore' };
    }

    return {
        stage : { $vectorSearch : vectorBody },
        ...( Object.keys( metaFields ).length > 0 ? { metaAddFields : { $addFields : metaFields } } : {})
    };
}

function normalizeFieldRef( field: string ): string
{
    return field.startsWith( '$' ) ? field : `$${field}`;
}

export function buildFacetStage<DBE extends Document = Document>(
    facets: Record<string, ModelFacetSliceSpec<DBE>>
): { stage : Document, conversions : Record<string, string> }
{
    const facetMap: Record<string, Document[]> = {};
    const conversions: Record<string, string> = {};

    for( const [ key, rawSpec ] of Object.entries( facets ))
    {
        if( Array.isArray( rawSpec ))
        {
            facetMap[key] = rawSpec;
            continue;
        }

        const stages: Document[] = [];

        if( rawSpec.filter && Object.keys( rawSpec.filter ).length > 0 )
        {
            stages.push({ $match : resolveBSONObject( rawSpec.filter as Record<string, any> ) });
        }

        if( rawSpec.sortByCount )
        {
            stages.push({ $sortByCount : normalizeFieldRef( rawSpec.sortByCount ) });
        }

        if( rawSpec.bucket )
        {
            stages.push({
                $bucket :
                {
                    ...rawSpec.bucket,
                    groupBy : normalizeFieldRef( rawSpec.bucket.groupBy )
                }
            });
        }

        if( rawSpec.bucketAuto )
        {
            stages.push({
                $bucketAuto :
                {
                    ...rawSpec.bucketAuto,
                    groupBy : normalizeFieldRef( rawSpec.bucketAuto.groupBy )
                }
            });
        }

        if( rawSpec.group )
        {
            stages.push({ $group : resolveBSONObject( rawSpec.group ) });
        }

        if( rawSpec.sort && Object.keys( rawSpec.sort ).length > 0 )
        {
            stages.push({ $sort : rawSpec.sort });
        }

        if( rawSpec.skip )
        {
            stages.push({ $skip : rawSpec.skip });
        }

        if( rawSpec.limit )
        {
            stages.push({ $limit : rawSpec.limit });
        }

        if( rawSpec.projection && Object.keys( rawSpec.projection ).length > 0 )
        {
            stages.push({ $project : rawSpec.projection });
        }

        if( rawSpec.count )
        {
            stages.push({ $count : typeof rawSpec.count === 'string' ? rawSpec.count : 'count' });
        }

        if( rawSpec.pipeline?.length )
        {
            stages.push( ...rawSpec.pipeline );
        }

        if( rawSpec.as )
        {
            conversions[key] = rawSpec.as;
        }

        facetMap[key] = stages;
    }

    return {
        stage : { $facet : facetMap },
        conversions
    };
}

function sanitizeGroupKey( key: string, used: Set<string> ): string
{
    let candidate = key.replace( /\./g, '__' );

    if( !used.has( candidate ))
    {
        used.add( candidate );

        return candidate;
    }

    let suffix = 1;

    while( used.has( `${candidate}_${suffix}` ))
    {
        suffix++;
    }

    candidate = `${candidate}_${suffix}`;
    used.add( candidate );

    return candidate;
}

function applyAccumulatorMap(
    groupStage: Record<string, unknown>,
    op: '$sum' | '$avg' | '$min' | '$max' | '$first' | '$last',
    input?: string | readonly string[] | Record<string, string | number>,
    defaultPrefix?: string
): void
{
    if( !input ){ return }

    if( typeof input === 'string' )
    {
        const safeField = input.replace( /\./g, '__' );
        const outKey = defaultPrefix ? `${defaultPrefix}_${safeField}` : safeField;
        groupStage[outKey] = { [op] : normalizeFieldRef( input ) };

        return;
    }

    if( Array.isArray( input ))
    {
        for( const field of input )
        {
            const safeField = field.replace( /\./g, '__' );
            const outKey = defaultPrefix ? `${defaultPrefix}_${safeField}` : safeField;
            groupStage[outKey] = { [op] : normalizeFieldRef( field ) };
        }

        return;
    }

    for( const [ alias, expr ] of Object.entries( input ))
    {
        groupStage[alias] = { [op] : typeof expr === 'number' ? expr : normalizeFieldRef( expr ) };
    }
}

export function buildGroupByStages( spec: ModelGroupBySpec ): Document[]
{
    const byFields = typeof spec.by === 'string' ? [ spec.by ] : [ ...spec.by ];
    const usedGroupIdKeys = new Set<string>();

    // Reserve non-dotted field names first so sanitized dotted keys never collide with them
    for( const f of byFields )
    {
        if( !f.includes( '.' ))
        {
            usedGroupIdKeys.add( f );
        }
    }

    const byKeyMap = byFields.map( f => ({
        original : f,
        safe     : f.includes( '.' ) ? sanitizeGroupKey( f, usedGroupIdKeys ) : f
    }));

    const groupId = byKeyMap.length === 1
        ? normalizeFieldRef( byKeyMap[0]!.original )
        : Object.fromEntries( byKeyMap.map( entry => [ entry.safe, normalizeFieldRef( entry.original ) ]));

    const groupStage: Record<string, unknown> = { _id : groupId };

    if( spec.count )
    {
        const countKey = typeof spec.count === 'string' ? spec.count : 'count';
        groupStage[countKey] = { $sum : 1 };
    }

    applyAccumulatorMap( groupStage, '$sum', spec.sum, 'sum' );
    applyAccumulatorMap( groupStage, '$avg', spec.avg, 'avg' );
    applyAccumulatorMap( groupStage, '$min', spec.min, 'min' );
    applyAccumulatorMap( groupStage, '$max', spec.max, 'max' );
    applyAccumulatorMap( groupStage, '$first', spec.first, 'first' );
    applyAccumulatorMap( groupStage, '$last', spec.last, 'last' );

    const projectStage: Record<string, unknown> = { _id : 0 };

    if( byKeyMap.length === 1 )
    {
        projectStage[byKeyMap[0]!.original] = '$_id';
    }
    else
    {
        for( const entry of byKeyMap )
        {
            projectStage[entry.original] = `$_id.${entry.safe}`;
        }
    }

    for( const k of Object.keys( groupStage ))
    {
        if( k !== '_id' )
        {
            projectStage[k] = 1;
        }
    }

    const stages: Document[] =
    [
        { $group : groupStage },
        { $project : projectStage }
    ];

    if( spec.having && Object.keys( spec.having ).length > 0 )
    {
        stages.push({ $match : resolveBSONObject( spec.having ) });
    }

    if( spec.sort && Object.keys( spec.sort ).length > 0 )
    {
        stages.push({ $sort : spec.sort });
    }
    else if( spec.count )
    {
        const countKey = typeof spec.count === 'string' ? spec.count : 'count';
        stages.push({ $sort : { [countKey] : -1 } });
    }

    if( spec.skip )
    {
        stages.push({ $skip : spec.skip });
    }

    if( spec.limit )
    {
        stages.push({ $limit : spec.limit });
    }

    return stages;
}
