import { ClientSession, ObjectId } from 'mongodb';
import { isForeignObjectIdLike, isLibraryObjectId } from '../helpers/mongo.js';
import { normalizePopulateSpecs } from '../operations.js';
import type { ModelRelationsConfig, PopulateSpec } from '../types/external.js';

export type RelationHydrationHost =
    {
        readonly relations? : ModelRelationsConfig
        getModel( name: string ): any
    };

export async function hydrateModelRelations<T>(
    host: RelationHydrationHost,
    items: T[],
    populate?: PopulateSpec,
    options?: { access? : string | false, includeDeleted? : boolean, context? : Record<string, unknown>, traceID? : string, session? : ClientSession }
): Promise<T[]>
{
    if( !populate || !host.relations || items.length === 0 ){ return items }

    const specs = normalizePopulateSpecs( populate );

    if( specs.length === 0 ){ return items }

    const validItems = items.filter(( item ): item is NonNullable<T> => item !== null && item !== undefined && typeof item === 'object' );

    if( validItems.length === 0 ){ return items }

    for( const spec of specs )
    {
        const relName = spec.path;
        const def: any = host.relations[relName];

        if( !def ){ continue }

        const rawTarget = typeof def.model === 'function' ? def.model() : def.model;
        const targetModel = typeof rawTarget === 'string' ? host.getModel( rawTarget ) : rawTarget;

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
                    && relatedList.every(( r: any ) => r?.[foreignField] === undefined )
                    && targetModel.converters?.dbe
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
                        const rawDocId = rawDoc?._id ?? rawDoc?.id;

                        if( rawDocId !== undefined && rawDocId !== null )
                        {
                            const normKey = String(
                                typeof targetModel.dtoID === 'function'
                                    ? targetModel.dtoID( rawDocId )
                                    : rawDocId
                            );

                            fkById.set( normKey, rawDoc?.[foreignField]);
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

        const normId = ( v: unknown ) => String( typeof targetModel.dtoID === 'function' ? targetModel.dtoID( v ) : v );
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
