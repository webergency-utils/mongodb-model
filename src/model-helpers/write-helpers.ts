import type { ResolvedDiscriminatorConfig, ResolvedSoftDeleteConfig, ResolvedTimestampsConfig, ResolvedVersioningConfig } from '../operations.js';

export type SystemFieldsConfig =
    {
        timestamps?    : ResolvedTimestampsConfig
        softDelete?    : ResolvedSoftDeleteConfig
        versioning?    : ResolvedVersioningConfig
        discriminator? : ResolvedDiscriminatorConfig
    };

export function collectSystemFieldValues( doc: Record<string, any>, config: SystemFieldsConfig ): Record<string, any>
{
    const saved: Record<string, any> = {};
    const keys: string[] = [];

    if( config.timestamps?.createdAt ){ keys.push( config.timestamps.createdAt ) }

    if( config.timestamps?.updatedAt ){ keys.push( config.timestamps.updatedAt ) }

    if( config.softDelete?.field ){ keys.push( config.softDelete.field ) }

    if( config.softDelete?.deletedAtField ){ keys.push( config.softDelete.deletedAtField ) }

    if( config.versioning?.field ){ keys.push( config.versioning.field ) }

    if( config.discriminator?.field ){ keys.push( config.discriminator.field ) }

    for( const k of keys )
    {
        if( Object.prototype.hasOwnProperty.call( doc, k ) && doc[k] !== undefined )
        {
            saved[k] = doc[k];
        }
    }

    return saved;
}

export function applyUpsertSetOnInsertDefaults(
    updateOps: Record<string, any>,
    params:
        {
            hasExactId     : boolean
            dbeId          : any
            discriminator? : ResolvedDiscriminatorConfig
            softDelete?    : ResolvedSoftDeleteConfig
        }
): void
{
    const setOnInsert: Record<string, any> = { ...( updateOps.$setOnInsert ?? {}) };

    if( setOnInsert._id === undefined && updateOps.$set?._id === undefined && !params.hasExactId )
    {
        setOnInsert._id = params.dbeId;
    }

    if( params.discriminator && setOnInsert[params.discriminator.field] === undefined && updateOps.$set?.[params.discriminator.field] === undefined )
    {
        setOnInsert[params.discriminator.field] = params.discriminator.value;
    }

    if( params.softDelete && setOnInsert[params.softDelete.field] === undefined && updateOps.$set?.[params.softDelete.field] === undefined )
    {
        setOnInsert[params.softDelete.field] = params.softDelete.field === params.softDelete.deletedAtField ? null : false;
    }

    if( Object.keys( setOnInsert ).length > 0 )
    {
        updateOps.$setOnInsert = setOnInsert;
    }
}
