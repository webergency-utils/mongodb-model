import { Collection, Document } from 'mongodb';
import { bindInstanceDtoID, buildDefinedModelExtensions, createDtoIDRef } from './dto-id-bind.js';
import { AbstractModel } from './model.js';
import { AbstractModels } from './models.js';
import { ModelSchemaInput, MongoRootDocument } from './types/external.js';
import
{
    ConverterRecipeMap,
    DefineModelConfig,
    DefineSchemaModelConfig,
    InferModelDefaultDTO,
    InferRootDBEFromSchema,
    InferredModelExtensions
}
    from './types/definition.js';

export function defineModel
<
    Schema extends ModelSchemaInput<any>,
    SmartFilters = never,
    ComputedProperties = never,
    const Recipes extends ConverterRecipeMap<InferRootDBEFromSchema<Schema>> | undefined = undefined
>(
    models: AbstractModels,
    collection: Collection<any>,
    config: DefineSchemaModelConfig<Schema, SmartFilters, ComputedProperties, Recipes>
): AbstractModel<
    InferRootDBEFromSchema<Schema>,
    InferModelDefaultDTO<InferRootDBEFromSchema<Schema>, Recipes>,
    InferredModelExtensions<InferRootDBEFromSchema<Schema>, InferModelDefaultDTO<InferRootDBEFromSchema<Schema>, Recipes>, SmartFilters, ComputedProperties, Recipes>
>;
export function defineModel
<
    DBE extends MongoRootDocument,
    DTO extends Document = Document,
    SmartFilters = never,
    ComputedProperties = never,
    const Recipes extends ConverterRecipeMap<DBE> | undefined = ConverterRecipeMap<DBE> | undefined
>(
    models: AbstractModels,
    collection: Collection<DBE>,
    config?: DefineModelConfig<DBE, SmartFilters, ComputedProperties, Recipes>
): AbstractModel<DBE, DTO, InferredModelExtensions<DBE, DTO, SmartFilters, ComputedProperties, Recipes>>;
export function defineModel(
    models: AbstractModels,
    collection: Collection<any>,
    config: DefineModelConfig<any, any, any, any> = {} as any
): AbstractModel<any, any, any>
{
    const DefinedRootModel = Model<any, any, any, any, any>( config );

    return new DefinedRootModel( models, collection );
}

export function Model
<
    Schema extends ModelSchemaInput<any>,
    SmartFilters = never,
    ComputedProperties = never,
    const Recipes extends ConverterRecipeMap<InferRootDBEFromSchema<Schema>> | undefined = undefined
>(
    config: DefineSchemaModelConfig<Schema, SmartFilters, ComputedProperties, Recipes>
): new ( models: AbstractModels, collection: Collection<any> ) => AbstractModel<
    InferRootDBEFromSchema<Schema>,
    InferModelDefaultDTO<InferRootDBEFromSchema<Schema>, Recipes>,
    InferredModelExtensions<InferRootDBEFromSchema<Schema>, InferModelDefaultDTO<InferRootDBEFromSchema<Schema>, Recipes>, SmartFilters, ComputedProperties, Recipes>
>;
export function Model
<
    DBE extends MongoRootDocument,
    DTO extends Document = Document,
    SmartFilters = never,
    ComputedProperties = never,
    const Recipes extends ConverterRecipeMap<DBE> | undefined = ConverterRecipeMap<DBE> | undefined
>(
    config?: DefineModelConfig<DBE, SmartFilters, ComputedProperties, Recipes>
): new ( models: AbstractModels, collection: Collection<DBE> ) => AbstractModel<DBE, DTO, InferredModelExtensions<DBE, DTO, SmartFilters, ComputedProperties, Recipes>>;
export function Model(
    config: DefineModelConfig<any, any, any, any> = {} as any
): new ( models: AbstractModels, collection: Collection<any> ) => AbstractModel<any, any, any>
{
    const dtoIDOverride = config.dtoID;
    const dbeIDOverride = config.dbeID;

    const GeneratedModel = class ModelBase extends AbstractModel<any, any, any>
    {
        constructor( models: AbstractModels, collection: Collection<any> )
        {
            const dtoIDRef = createDtoIDRef( dtoIDOverride );
            const extensions = buildDefinedModelExtensions( config, ( id ) => dtoIDRef.current( id ));

            super( models, collection, extensions );
            bindInstanceDtoID( dtoIDRef, this, dtoIDOverride, AbstractModel.prototype.dtoID );

            if( dtoIDOverride )
            {
                this.dtoID = dtoIDOverride as any;
            }

            if( dbeIDOverride )
            {
                this.dbeID = dbeIDOverride as any;
            }
        }
    };

    if( config.name )
    {
        Object.defineProperty( GeneratedModel, 'name', { value : config.name, configurable : true });
    }

    return GeneratedModel;
}

export type
    {
    ConverterRecipe,
    ConverterRecipeMap,
    DefineModelConfig,
    DefineSchemaModelConfig,
    InferAutoDTO,
    InferModelDefaultDTO,
    InferRootDBEFromSchema,
    InferredModelExtensions,
    RootModelDefinition
}
    from './types/definition.js';
