import { compileConverters } from './converter-recipes.js';
import type { ModelExtensions } from './types/external.js';
import type { DefineModelConfig } from './types/definition.js';

export type DtoIDFn = ( id: unknown ) => string;

export type DtoIDRef =
    {
        current : DtoIDFn
    };

export function createDtoIDRef( override?: DtoIDFn ): DtoIDRef
{
    return {
        current : override ?? (( id ) => String( id ))
    };
}

export function bindInstanceDtoID(
    ref: DtoIDRef,
    instance: { dtoID : ( id: any ) => any },
    configOverride?: DtoIDFn,
    defaultDtoID?: ( id: any ) => any
): void
{
    if( configOverride ){ return }

    if( defaultDtoID && instance.dtoID === defaultDtoID ){ return }

    ref.current = ( id ) => instance.dtoID( id );
}

export function buildDefinedModelExtensions(
    config: Omit<DefineModelConfig<any, any, any, any>, 'path'> & { inheritParentSoftDelete? : boolean, inheritParentAccess? : boolean },
    dtoID: DtoIDFn
): ModelExtensions<any, any, any>
{
    return {
        name                    : config.name,
        discriminator           : config.discriminator,
        cache                   : config.cache,
        converters              : compileConverters( config.converters, { dtoID }),
        smartFilters            : config.smartFilters,
        computedProperties      : config.computedProperties,
        access                  : config.access,
        optimizer               : config.optimizer,
        observability           : config.observability,
        schema                  : config.schema,
        jsonSchema              : config.jsonSchema,
        validate                : config.validate,
        indexes                 : config.indexes,
        timestamps              : config.timestamps,
        softDelete              : config.softDelete,
        inheritParentSoftDelete : config.inheritParentSoftDelete,
        inheritParentAccess     : config.inheritParentAccess,
        versioning              : config.versioning,
        relations               : config.relations,
        hooks                   : config.hooks,
        id                      : config.id,
        queryDefaults           : config.queryDefaults,
        collation               : config.collation,
        maxTimeMS               : config.maxTimeMS,
        retry                   : config.retry,
        audit                   : config.audit,
        cursorSecret            : config.cursorSecret,
        cursorNullSafe          : config.cursorNullSafe
    };
}
