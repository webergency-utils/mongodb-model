import { ClientSession, Collection, Document } from 'mongodb';
import { ModelError } from '../errors.js';
import { ResolvedModelJsonSchema, resolveModelJsonSchema } from '../operations.js';
import { GET_MANAGED_INDEXES } from '../symbols.js';
import type
{
    ModelJsonSchemaConfig,
    ModelSchemaInput,
    ModelSyncIndexesOptions,
    ModelSyncIndexesResult,
    ModelSyncValidatorOptions,
    ModelSyncValidatorResult,
    NormalizedModelIndex
}
    from '../types/external.js';

function stableJson( v: unknown ): string
{
    if( v === undefined ){ return 'undefined' }

    if( v === null || typeof v !== 'object' ){ return JSON.stringify( v ) }

    if( Array.isArray( v )){ return '[' + v.map( stableJson ).join( ',' ) + ']' }

    const keys = Object.keys( v as Record<string, unknown> ).sort();

    return '{' + keys.map( k => JSON.stringify( k ) + ':' + stableJson(( v as Record<string, unknown> )[k])).join( ',' ) + '}';
}

function indexMatches( existing: Document, target: NormalizedModelIndex ): boolean
{
    if( stableJson( existing.key ) !== stableJson( target.key )){ return false }

    if( Boolean( existing.unique ) !== Boolean( target.options.unique )){ return false }

    if( Boolean( existing.sparse ) !== Boolean( target.options.sparse )){ return false }

    if(( existing.expireAfterSeconds ?? undefined ) !== ( target.options.expireAfterSeconds ?? undefined )){ return false }

    if( stableJson( existing.partialFilterExpression ) !== stableJson( target.options.partialFilterExpression )){ return false }

    if( stableJson( existing.collation ) !== stableJson( target.options.collation )){ return false }

    if( stableJson( existing.weights ) !== stableJson( target.options.weights )){ return false }

    if(( existing.default_language ?? undefined ) !== ( target.options.default_language ?? undefined )){ return false }

    if( stableJson( existing.wildcardProjection ) !== stableJson( target.options.wildcardProjection )){ return false }

    return true;
}

function mergeSchemaProperties( target: Record<string, any>, source: Record<string, any> ): Record<string, any>
{
    const out: Record<string, any> = { ...target };

    for( const [ k, v ] of Object.entries( source ))
    {
        const existing = out[k];

        if(
            existing && typeof existing === 'object' && !Array.isArray( existing )
            && v && typeof v === 'object' && !Array.isArray( v )
        )
        {
            if( existing.properties && v.properties )
            {
                out[k] = { ...existing, properties : mergeSchemaProperties( existing.properties, v.properties ) };
            }
            else if( existing.items?.properties && v.items?.properties )
            {
                out[k] =
                {
                    ...existing,
                    items : { ...existing.items, properties : mergeSchemaProperties( existing.items.properties, v.items.properties ) }
                };
            }
            else
            {
                out[k] = v;
            }
        }
        else
        {
            out[k] = v;
        }
    }

    return out;
}

export type SyncIndexesHost =
    {
        collection     : Collection<any>
        indexes        : NormalizedModelIndex[]
        siblingModels? : Set<any>
        sessionArg( explicitSession?: ClientSession ): [ { session : ClientSession } ] | []
        withSession<T extends Record<string, any>>( baseOptions: T, explicitSession?: ClientSession ): T
    };

export async function executeSyncIndexes(
    host: SyncIndexesHost,
    options?: ModelSyncIndexesOptions
): Promise<ModelSyncIndexesResult>
{
    const created: string[] = [];
    const dropped: string[] = [];
    const unchanged: string[] = [];
    const includeSiblings = ( options as any )?.includeSiblingModels !== false;
    const managedMap = new Map<string, NormalizedModelIndex>();

    for( const idx of host.indexes )
    {
        if( idx.options.name )
        {
            managedMap.set( idx.options.name, idx );
        }
    }

    if( includeSiblings && host.siblingModels )
    {
        for( const sibling of host.siblingModels )
        {
            for( const idx of sibling[GET_MANAGED_INDEXES]())
            {
                if( idx.options.name && !managedMap.has( idx.options.name ))
                {
                    managedMap.set( idx.options.name, idx );
                }
            }
        }
    }

    const managed = Array.from( managedMap.values());
    let existingIndexes: Document[] = [];

    if( typeof ( host.collection as any ).indexes === 'function' )
    {
        try
        {
            existingIndexes = await host.collection.indexes( ...host.sessionArg( options?.session )) as Document[];
        }
        catch( e: any )
        {
            if( e?.code !== 26 ){ throw e }
        }
    }

    const existingByName = new Map<string, Document>();

    for( const idx of existingIndexes )
    {
        if( typeof idx.name === 'string' )
        {
            existingByName.set( idx.name, idx );
        }
    }

    const allManagedNames = new Set<string>( managed.map( m => m.options.name! ));

    if( host.siblingModels )
    {
        for( const sibling of host.siblingModels )
        {
            for( const idx of sibling[GET_MANAGED_INDEXES]())
            {
                if( idx.options.name )
                {
                    allManagedNames.add( idx.options.name );
                }
            }
        }
    }

    if( options?.dropObsolete )
    {
        for( const existing of existingIndexes )
        {
            const name = existing.name as string | undefined;

            if( !name || name === '_id_' ){ continue }

            const matchingManaged = managed.find( m => m.options.name === name );

            if( !allManagedNames.has( name ) || ( matchingManaged && !indexMatches( existing, matchingManaged )))
            {
                if( !options?.dryRun )
                {
                    await host.collection.dropIndex( name, ...host.sessionArg( options?.session ));
                }

                dropped.push( name );
                existingByName.delete( name );
            }
        }
    }

    for( const idx of managed )
    {
        const name = idx.options.name!;
        const existing = existingByName.get( name );

        if( existing && indexMatches( existing, idx ))
        {
            unchanged.push( name );
            continue;
        }

        if( !options?.dryRun )
        {
            if( existing && !indexMatches( existing, idx ) && typeof ( host.collection as any ).dropIndex === 'function' )
            {
                await host.collection.dropIndex( name, ...host.sessionArg( options?.session ));
                dropped.push( name );
            }

            const createOpts = options?.background !== undefined
                ? { ...idx.options, background : options.background }
                : idx.options;

            if( typeof ( host.collection as any ).createIndex === 'function' )
            {
                await host.collection.createIndex( idx.key, host.withSession( createOpts, options?.session ));
            }
            else if( typeof ( host.collection as any ).createIndexes === 'function' )
            {
                await host.collection.createIndexes([ { key : idx.key, ...createOpts } ], ...host.sessionArg( options?.session ));
            }
        }

        created.push( name );
    }

    return {
        collection : host.collection.collectionName,
        created,
        dropped,
        unchanged,
        existing   : unchanged
    };
}

export type ResolveJsonSchemaHost =
    {
        self           : any
        prefix?        : string
        jsonSchema?    : ModelJsonSchemaConfig
        schema?        : ModelSchemaInput<any>
        siblingModels? : Set<any>
    };

export function resolveModelJsonSchemaWithSiblings(
    host: ResolveJsonSchemaHost,
    options?: ModelSyncValidatorOptions
): ResolvedModelJsonSchema | undefined
{
    const overrideSchema = ( options as any )?.jsonSchema as Document | undefined;
    const resolved = overrideSchema
        ? {
            jsonSchema       : overrideSchema,
            validationLevel  : options?.validationLevel ?? 'strict',
            validationAction : options?.validationAction ?? 'error'
        }
        : resolveModelJsonSchema( host.jsonSchema, host.schema, options );
    const includeSiblings = Boolean(( options as any )?.includeSiblingModels ) && !host.prefix;

    if( !includeSiblings ){ return resolved }

    if( !host.siblingModels || host.siblingModels.size === 0 ){ return resolved }

    let mergedProps: Record<string, any> = resolved?.jsonSchema?.properties ? { ...resolved.jsonSchema.properties } : {};
    let hasSiblingProps = false;

    for( const sibling of host.siblingModels )
    {
        if( sibling === host.self || !sibling._prefix ){ continue }

        const sibResolved = sibling._resolveJsonSchema({ ...options, includeSiblingModels : false } as any );

        if( sibResolved?.jsonSchema?.properties )
        {
            mergedProps = mergeSchemaProperties( mergedProps, sibResolved.jsonSchema.properties );
            hasSiblingProps = true;
        }
    }

    if( !hasSiblingProps ){ return resolved }

    if( resolved )
    {
        return {
            ...resolved,
            jsonSchema :
            {
                ...resolved.jsonSchema,
                properties : mergedProps
            }
        };
    }

    return {
        jsonSchema       : { bsonType : 'object', properties : mergedProps },
        validationLevel  : options?.validationLevel ?? 'strict',
        validationAction : options?.validationAction ?? 'error'
    };
}

export type SyncValidatorHost =
    {
        model      : object
        collection : Collection<any>
        resolveJsonSchema( options?: ModelSyncValidatorOptions ): ResolvedModelJsonSchema | undefined
        resolveDb(): any
        resolveSession( explicitSession?: ClientSession ): ClientSession | undefined
        withSession<T extends Record<string, any>>( baseOptions: T, explicitSession?: ClientSession ): T
    };

export async function executeSyncValidator(
    host: SyncValidatorHost,
    options?: ModelSyncValidatorOptions
): Promise<ModelSyncValidatorResult>
{
    const resolved = host.resolveJsonSchema( options );
    const dryRun = Boolean( options?.dryRun );

    if( !resolved )
    {
        return {
            collection       : host.collection.collectionName,
            applied          : false,
            created          : false,
            dryRun,
            validationLevel  : options?.validationLevel ?? 'strict',
            validationAction : options?.validationAction ?? 'error'
        };
    }

    if( dryRun )
    {
        return {
            collection       : host.collection.collectionName,
            applied          : false,
            created          : false,
            dryRun           : true,
            jsonSchema       : resolved.jsonSchema,
            validationLevel  : resolved.validationLevel,
            validationAction : resolved.validationAction
        };
    }

    const db = host.resolveDb();

    if( !db || typeof db.command !== 'function' )
    {
        throw new ModelError( 'MODEL_DATABASE_UNAVAILABLE', host.model, 'Cannot resolve MongoDB Db instance for syncValidator()' );
    }

    const session = host.resolveSession( options?.session );
    const validatorSpec = { $jsonSchema : resolved.jsonSchema };

    try
    {
        await db.command(
            {
                collMod          : host.collection.collectionName,
                validator        : validatorSpec,
                validationLevel  : resolved.validationLevel,
                validationAction : resolved.validationAction
            },
            ...( session ? [ { session } ] : [])
        );

        return {
            collection       : host.collection.collectionName,
            applied          : true,
            created          : false,
            dryRun           : false,
            jsonSchema       : resolved.jsonSchema,
            validationLevel  : resolved.validationLevel,
            validationAction : resolved.validationAction
        };
    }
    catch( e: any )
    {
        if( e?.code !== 26 && e?.codeName !== 'NamespaceNotFound' ){ throw e }

        if( typeof db.createCollection !== 'function' ){ throw e }

        await db.createCollection(
            host.collection.collectionName,
            host.withSession(
                {
                    validator        : validatorSpec,
                    validationLevel  : resolved.validationLevel,
                    validationAction : resolved.validationAction
                },
                options?.session
            )
        );

        return {
            collection       : host.collection.collectionName,
            applied          : true,
            created          : true,
            dryRun           : false,
            jsonSchema       : resolved.jsonSchema,
            validationLevel  : resolved.validationLevel,
            validationAction : resolved.validationAction
        };
    }
}
