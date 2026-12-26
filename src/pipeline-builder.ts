import { Document, Filter, Sort } from 'mongodb';
import { collectAddedFields, generateCursorCondition, isExclusionProjection, isSet, optimizeMatch, resolveBSONObject, reverseSort } from './helpers/mongo.js';
import { buildAtlasSearchStages, buildVectorSearchStages } from './search.js';
import { ModelAtlasSearchSpec, ModelVectorSearchSpec, MongoRootDocument } from './types/external.js';

export type PipelineParams<DBE extends MongoRootDocument> =
    {
        accessFilter?       : Filter<DBE>
        computedProperties? : { fields : Document | null, pipeline : Document[] | null }
        filter?             : Filter<DBE>
        smartFilter?        : { filter? : Filter<DBE>, pipeline? : Document[] }
        search?             : ModelAtlasSearchSpec
        vectorSearch?       : ModelVectorSearchSpec<DBE>
        pipeline?           : Document[]
        projection?         : Document
        skip?               : number
        sort?               : Sort
        limit?              : number
        sample?             : number
        cursor?             : string
        cursorSecret?       : string | Buffer
        cursorNullSafe?     : boolean
        countLimit?         : number
    };

const COUNT_IGNORE_STAGES = new Set([ '$limit', '$skip', '$sample', '$sort', '$project', '$addFields', '$set', '$unset', '$replaceWith', '$replaceRoot' ]);

function getFirstStageKey( stage: Document ): string | undefined
{
    for( const key in stage )
    {
        if( Object.prototype.hasOwnProperty.call( stage, key )){ return key }
    }

    return undefined;
}

export class PipelineBuilder<DBE extends MongoRootDocument = MongoRootDocument>
{
    async pipeline( params: PipelineParams<DBE> )
    {
        const { cursorSecret, search, vectorSearch, cursorNullSafe, ...bsonParams } = params;

        if( search && vectorSearch )
        {
            throw new Error( 'Cannot combine search ($search) and vectorSearch ($vectorSearch) in the same pipeline' );
        }

        const options = resolveBSONObject( bsonParams );
        const { fields: computedFields, pipeline: computedPipeline } = options.computedProperties || {};
        const f1 = options.filter;
        const f2 = options.smartFilter?.filter;
        const f3 = options.accessFilter;
        const filterCount = ( f1 ? 1 : 0 ) + ( f2 ? 1 : 0 ) + ( f3 ? 1 : 0 );
        const filter = filterCount === 0
            ? { $and : [] }
            : ( filterCount === 1
                ? ( f1 || f2 || f3 )!
                : { $and : [ f1, f2, f3 ] });

        const prev = options.cursor?.startsWith( 'prev:' );
        const addedFieldsComputedProperties = ( computedFields && isSet( computedFields )) || computedPipeline?.length
            ? new Set( collectAddedFields(
                [
                    ...( computedFields && isSet( computedFields ) ? [{ $addFields : computedFields }] : []),
                    ...( computedPipeline?.length && computedPipeline || [])
                ]))
            : undefined;
        const addedFieldsSmartFilterAll = options.smartFilter?.pipeline?.length
            ? new Set( collectAddedFields( options.smartFilter.pipeline ))
            : undefined;
        let addedFieldsSmartFilter: string[] = [];

        if( addedFieldsSmartFilterAll && addedFieldsSmartFilterAll.size > 0 )
        {
            addedFieldsSmartFilter = addedFieldsComputedProperties
                ? [ ...addedFieldsSmartFilterAll ].filter( x => !addedFieldsComputedProperties.has( x ))
                : [ ...addedFieldsSmartFilterAll ];
        }

        const stages: Document[] = [];
        const optimizedFilter = isSet( filter ) ? optimizeMatch( filter ) : undefined;
        let searchMetaKeys: string[] | undefined;

        if( search )
        {
            const built = buildAtlasSearchStages( search );

            stages.push( built.stage );

            if( built.metaAddFields )
            {
                stages.push( built.metaAddFields );
                searchMetaKeys = Object.keys( built.metaAddFields.$addFields ?? {});
            }

            if( optimizedFilter )
            {
                stages.push({ $match : optimizedFilter });
            }
        }
        else if( vectorSearch )
        {
            const built = buildVectorSearchStages( vectorSearch, optimizedFilter );

            stages.push( built.stage );

            if( built.metaAddFields )
            {
                stages.push( built.metaAddFields );
                searchMetaKeys = Object.keys( built.metaAddFields.$addFields ?? {});
            }

            if( optimizedFilter )
            {
                stages.push({ $match : optimizedFilter });
            }
        }
        else if( optimizedFilter )
        {
            stages.push({ $match : optimizedFilter });
        }

        if( computedPipeline?.length )
        {
            stages.push( ...computedPipeline );
        }

        if( computedFields )
        {
            stages.push({ $addFields : computedFields });
        }

        if( options.smartFilter?.pipeline?.length )
        {
            stages.push( ...options.smartFilter.pipeline );
        }

        if( addedFieldsSmartFilter.length )
        {
            stages.push({ $unset : addedFieldsSmartFilter });
        }

        if( options.projection )
        {
            let mergedProjection = options.projection;
            const autoIncludedKeys = new Set<string>(
                [
                    ...( addedFieldsComputedProperties ?? []),
                    ...( searchMetaKeys ?? [])
                ]);

            if( autoIncludedKeys.size > 0 )
            {
                let isExcl = false;

                try
                {
                    isExcl = isExclusionProjection( options.projection );
                }
                catch{}

                if( !isExcl )
                {
                    const existingKeys = Object.keys( options.projection ).filter( k => options.projection[k] !== 0 && options.projection[k] !== false );
                    const hasPathConflict = ( candidate: string ): boolean =>
                        existingKeys.some( ek => ek === candidate || ek.startsWith( `${candidate}.` ) || candidate.startsWith( `${ek}.` ));
                    const extraInclusion: Document = {};

                    for( const key of autoIncludedKeys )
                    {
                        if( !hasPathConflict( key ))
                        {
                            extraInclusion[key] = 1;
                            existingKeys.push( key );
                        }
                    }

                    if( Object.keys( extraInclusion ).length > 0 )
                    {
                        mergedProjection = { ...options.projection, ...extraInclusion };
                    }
                }
            }

            stages.push({ $project : mergedProjection });
        }

        if( options.pipeline?.length )
        {
            stages.push( ...options.pipeline );
        }

        if( options.cursor )
        {
            const cursorOpts = cursorSecret !== undefined || cursorNullSafe !== undefined
                ? {
                    ...( cursorSecret !== undefined ? { secret : cursorSecret } : {}),
                    ...( cursorNullSafe !== undefined ? { nullSafe : cursorNullSafe } : {})
                }
                : undefined;

            stages.push({
                $match : resolveBSONObject( generateCursorCondition(
                    options.cursor,
                    options.sort || {},
                    cursorOpts
                ))
            });
        }

        if( options.sort )
        {
            stages.push({ $sort : prev ? reverseSort( options.sort ) : options.sort });
        }

        if( options.skip )
        {
            stages.push({ $skip : options.skip });
        }

        if( options.limit )
        {
            stages.push({ $limit : options.limit });
        }

        if( options.sample )
        {
            stages.push({ $sample : { size : options.sample } });
        }

        return stages;
    }

    async count( params: PipelineParams<DBE> )
    {
        const { cursor: _cursor, cursorSecret: _cursorSecret, cursorNullSafe: _cursorNullSafe, computedProperties: _computedProperties, countLimit, ...options } = params;

        return this.buildCountPipeline( await this.pipeline({ ...options }), countLimit );
    }

    buildCountPipeline( pipeline: Document[], countLimit?: number )
    {
        const countPipeline = [ ...pipeline ];

        while( countPipeline.length > 0 )
        {
            const stageKey = getFirstStageKey( countPipeline[countPipeline.length - 1]);

            if( !stageKey || !COUNT_IGNORE_STAGES.has( stageKey )){ break }

            countPipeline.pop();
        }

        if( countLimit )
        {
            countPipeline.push({ $limit : countLimit + 1 });
        }

        countPipeline.push({ $count : 'count' });

        return countPipeline;
    }
}
