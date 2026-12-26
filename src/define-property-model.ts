import { Collection, Document } from 'mongodb';
import { bindInstanceDtoID, buildDefinedModelExtensions, createDtoIDRef } from './dto-id-bind.js';
import { AbstractPropertyModel } from './property-model.js';
import { AbstractModels } from './models.js';
import
{
    ConstructorExtensions,
    ModelSchemaInput,
    MongoPropertyDocument,
    MongoRootDocument
}
    from './types/external.js';
import
{
    ConverterRecipeMap,
    DefinePropertyModelConfig,
    DefineSchemaPropertyModelConfig,
    InferModelDefaultDTO,
    InferPropertyDBEFromSchema,
    InferredPropertyModelExtensions
}
    from './types/definition.js';

export function definePropertyModel
<
    Schema extends ModelSchemaInput<any>,
    RootDBE extends MongoRootDocument = MongoRootDocument,
    SmartFilters = never,
    ComputedProperties = never,
    const Recipes extends ConverterRecipeMap<InferPropertyDBEFromSchema<Schema>> | undefined = undefined,
    ParentSmartFilters = never,
    ParentComputedProperties = never
>(
    models: AbstractModels,
    collection: Collection<RootDBE>,
    config: DefineSchemaPropertyModelConfig<Schema, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>
): AbstractPropertyModel<
    RootDBE,
    InferPropertyDBEFromSchema<Schema>,
    InferModelDefaultDTO<InferPropertyDBEFromSchema<Schema>, Recipes>,
    InferredPropertyModelExtensions<InferPropertyDBEFromSchema<Schema>, InferModelDefaultDTO<InferPropertyDBEFromSchema<Schema>, Recipes>, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>
>;
export function definePropertyModel
<
    RootDBE extends MongoRootDocument,
    DBE extends MongoPropertyDocument,
    DTO extends Document = Document,
    SmartFilters = never,
    ComputedProperties = never,
    const Recipes extends ConverterRecipeMap<DBE> | undefined = ConverterRecipeMap<DBE> | undefined,
    ParentSmartFilters = never,
    ParentComputedProperties = never
>(
    models: AbstractModels,
    collection: Collection<RootDBE>,
    config: DefinePropertyModelConfig<DBE, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>
): AbstractPropertyModel<RootDBE, DBE, DTO, InferredPropertyModelExtensions<DBE, DTO, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>>;
export function definePropertyModel(
    models: AbstractModels,
    collection: Collection<any>,
    config: DefinePropertyModelConfig<any, any, any, any, any, any>
): AbstractPropertyModel<any, any, any, any>
{
    const DefinedPropertyModel = PropertyModel( config as any );

    return new DefinedPropertyModel( models, collection );
}

export function PropertyModel
<
    Schema extends ModelSchemaInput<any>,
    RootDBE extends MongoRootDocument = MongoRootDocument,
    SmartFilters = never,
    ComputedProperties = never,
    const Recipes extends ConverterRecipeMap<InferPropertyDBEFromSchema<Schema>> | undefined = undefined,
    ParentSmartFilters = never,
    ParentComputedProperties = never
>(
    config: DefineSchemaPropertyModelConfig<Schema, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>
): new ( models: AbstractModels, collection: Collection<RootDBE> ) => AbstractPropertyModel<
    RootDBE,
    InferPropertyDBEFromSchema<Schema>,
    InferModelDefaultDTO<InferPropertyDBEFromSchema<Schema>, Recipes>,
    InferredPropertyModelExtensions<InferPropertyDBEFromSchema<Schema>, InferModelDefaultDTO<InferPropertyDBEFromSchema<Schema>, Recipes>, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>
>;
export function PropertyModel
<
    RootDBE extends MongoRootDocument,
    DBE extends MongoPropertyDocument,
    DTO extends Document = Document,
    SmartFilters = never,
    ComputedProperties = never,
    const Recipes extends ConverterRecipeMap<DBE> | undefined = ConverterRecipeMap<DBE> | undefined,
    ParentSmartFilters = never,
    ParentComputedProperties = never
>(
    config: DefinePropertyModelConfig<DBE, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>
): new ( models: AbstractModels, collection: Collection<RootDBE> ) => AbstractPropertyModel<RootDBE, DBE, DTO, InferredPropertyModelExtensions<DBE, DTO, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>>;
export function PropertyModel(
    config: DefinePropertyModelConfig<any, any, any, any, any, any>
): new ( models: AbstractModels, collection: Collection<any> ) => AbstractPropertyModel<any, any, any, any>
{
    const { path, ...rest } = config;
    const dtoIDOverride = rest.dtoID;
    const dbeIDOverride = rest.dbeID;

    const GeneratedPropertyModel = class PropertyModelBase extends AbstractPropertyModel<any, any, any, any>
    {
        constructor( models: AbstractModels, collection: Collection<any> )
        {
            const dtoIDRef = createDtoIDRef( dtoIDOverride );
            const extensions = buildDefinedModelExtensions( rest, ( id ) => dtoIDRef.current( id )) as unknown as ConstructorExtensions<any>;

            super( models, collection, path, extensions );
            bindInstanceDtoID( dtoIDRef, this, dtoIDOverride, AbstractPropertyModel.prototype.dtoID );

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

    if( rest.name )
    {
        Object.defineProperty( GeneratedPropertyModel, 'name', { value : rest.name, configurable : true });
    }

    return GeneratedPropertyModel;
}

export type
    {
    DefinePropertyModelConfig,
    DefineSchemaPropertyModelConfig,
    InferPropertyDBEFromSchema,
    InferredPropertyModelExtensions,
    PropertyModelDefinition
}
    from './types/definition.js';
