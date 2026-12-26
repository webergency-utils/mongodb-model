import { Document, FindOptions, ObjectId } from 'mongodb';
import
{
    AbstractModelConverter,
    AbstractModelConverters,
    AbstractModelProperties,
    AbstractModelSmartFilters,
    InferSchemaOutput,
    ModelAccessConfig,
    ModelAuditConfig,
    ModelCacheConfig,
    ModelCollationConfig,
    ModelDiscriminatorConfig,
    ModelExtensions,
    ModelHooksConfig,
    ModelIdConfig,
    ModelIndexDefinition,
    ModelJsonSchemaConfig,
    ModelQueryDefaultsConfig,
    ModelRelationsConfig,
    ModelRetryConfig,
    ModelSchemaInput,
    ModelSoftDeleteConfig,
    ModelTimestampsConfig,
    ModelValidatorConfig,
    ModelVersioningConfig,
    MongoPropertyDocument,
    MongoRootDocument,
    ObservabilityConfig,
    OptimizerConfig,
    PropertyModelExtensions
}
    from './external.js';
import { AbstractModelFromConverter, ComputedPropertiesParam } from './internal.js';

export type CompileConverterContext =
    {
        dtoID : ( id: unknown ) => string
    };

export type ConverterRecipeMetadata =
    {
        projection?         : FindOptions['projection'] | false
        computedProperties? : ComputedPropertiesParam<any>
    };

export type CustomConverterRecipe<DBE extends Document> =
    ConverterRecipeMetadata &
    {
        custom : ( dbe: DBE ) => unknown | Promise<unknown>
    };

export type RawConverterRecipe<DBE extends Document> =
    ConverterRecipeMetadata &
    {
        converter : AbstractModelConverter<DBE>
    };

export type PickConverterRecipe<DBE extends Document> =
    ConverterRecipeMetadata &
    {
        pick : readonly ( keyof DBE & string )[]
    };

export type OmitConverterRecipe<DBE extends Document> =
    ConverterRecipeMetadata &
    {
        omit : readonly ( keyof DBE & string )[]
    };

export type ExtendsConverterRecipe =
    ConverterRecipeMetadata &
    {
        extends : string
        pick?   : readonly string[]
        omit?   : readonly string[]
    };

export type RenameConverterRecipe =
    ConverterRecipeMetadata &
    {
        rename : Record<string, keyof Document & string | '_id' | 'id'>
        pick?  : readonly string[]
    };

export type ConverterRecipe<DBE extends Document> =
    | 'auto'
    | PickConverterRecipe<DBE>
    | OmitConverterRecipe<DBE>
    | ExtendsConverterRecipe
    | RenameConverterRecipe
    | CustomConverterRecipe<DBE>
    | RawConverterRecipe<DBE>;

export type ConverterRecipeMap<DBE extends Document> =
{
    from? : { [key: string] : AbstractModelFromConverter<DBE, any> } | ConverterRecipe<DBE>
}
&
{
    [name: string] : ConverterRecipe<DBE> | { [key: string] : AbstractModelFromConverter<DBE, any> } | undefined
};

export type RootModelDefinition
<
    DBE extends MongoRootDocument | MongoPropertyDocument,
    SmartFilters = never,
    ComputedProperties = never,
    Recipes extends ConverterRecipeMap<DBE> | undefined = ConverterRecipeMap<DBE> | undefined
>
    =
        {
            name?               : string
            discriminator?      : ModelDiscriminatorConfig
            cache?              : ModelCacheConfig
            converters?         : Recipes
            smartFilters?       : SmartFilters
            computedProperties? : ComputedProperties
            access?             : ModelAccessConfig<DBE>
            optimizer?          : OptimizerConfig
            observability?      : ObservabilityConfig
            schema?             : ModelSchemaInput<Partial<DBE> | any>
            jsonSchema?         : ModelJsonSchemaConfig
            validate?           : ModelValidatorConfig<DBE>
            indexes?            : ModelIndexDefinition[]
            timestamps?         : ModelTimestampsConfig
            softDelete?         : ModelSoftDeleteConfig
            versioning?         : ModelVersioningConfig
            relations?          : ModelRelationsConfig<DBE>
            hooks?              : ModelHooksConfig<DBE>
            id?                 : ModelIdConfig
            queryDefaults?      : ModelQueryDefaultsConfig
            collation?          : ModelCollationConfig
            maxTimeMS?          : number
            retry?              : ModelRetryConfig
            audit?              : ModelAuditConfig<DBE>
            cursorSecret?       : string | Buffer
            cursorNullSafe?     : boolean
            dtoID?              : ( id: unknown ) => string
            dbeID?              : ( id: any ) => any
        };

export type PropertyModelDefinition
<
    DBE extends MongoPropertyDocument,
    SmartFilters = never,
    ComputedProperties = never,
    Recipes extends ConverterRecipeMap<DBE> | undefined = ConverterRecipeMap<DBE> | undefined,
    ParentSmartFilters = never,
    ParentComputedProperties = never
>
    = RootModelDefinition<DBE, SmartFilters, ComputedProperties, Recipes> &
{
    path                      : string
    inheritParentSoftDelete?  : boolean
    inheritParentAccess?      : boolean
    parentSmartFilters?       : ParentSmartFilters
    parentComputedProperties? : ParentComputedProperties
};

export type InferAutoDTO<DBE extends Document> =
    {
        [K in 'id' | Exclude<keyof DBE, '_id' | 'id'>]: K extends 'id'
            ? string
            : K extends keyof DBE
                ? DBE[K]
                : never
    };

export type InferRootDBEFromSchema<S> =
    InferSchemaOutput<S> extends infer O extends Document
        ? ( '_id' extends keyof O
            ? O & MongoRootDocument
            : O & { _id : ObjectId | string })
        : MongoRootDocument;

export type InferPropertyDBEFromSchema<S> =
    InferSchemaOutput<S> extends infer O extends Document
        ? ( 'id' extends keyof O
            ? O & MongoPropertyDocument
            : O & { id : string })
        : MongoPropertyDocument;

export type InferCustomConverterReturn<T> =
    T extends { custom : ( ...args: never[]) => infer R }
        ? Awaited<R>
        : never;

export type InferRenamedFieldType<DBE extends Document, OutKey, SrcKey> =
    OutKey extends 'id'
        ? string
        : SrcKey extends '_id'
            ? string
            : SrcKey extends keyof DBE
                ? DBE[SrcKey]
                : string;

export type ApplyExtendsTransforms<Base, T> =
    T extends { pick : readonly ( infer PK extends string )[], omit : readonly ( infer OK extends string )[] }
        ? Omit<Pick<Base, Extract<keyof Base, PK>>, OK>
        : T extends { pick : readonly ( infer PK2 extends string )[] }
            ? Pick<Base, Extract<keyof Base, PK2>>
            : T extends { omit : readonly ( infer OK2 extends string )[] }
                ? Omit<Base, OK2>
                : Base;

export type InferBaseRecipeConverterReturn<DBE extends Document, T, DefaultDTO extends Document = InferAutoDTO<DBE>> =
    T extends 'auto'
        ? DefaultDTO
        : T extends CustomConverterRecipe<DBE>
            ? InferCustomConverterReturn<T>
            : T extends RawConverterRecipe<DBE>
                ? Awaited<ReturnType<T['converter']>>
                : T extends PickConverterRecipe<DBE>
                    ? { id : string } & Omit<Pick<DBE, T['pick'][number]>, '_id' | 'id'>
                    : T extends OmitConverterRecipe<DBE>
                        ? Omit<DBE, '_id' | 'id' | T['omit'][number]> & { id : string }
                        : T extends RenameConverterRecipe
                            ? ( T['pick'] extends readonly ( infer PK extends string )[]
                                ? { [K in Extract<keyof T['rename'] & string, PK>]: InferRenamedFieldType<DBE, K, T['rename'][K]> }
                                : { [K in keyof T['rename'] & string]: InferRenamedFieldType<DBE, K, T['rename'][K]> })
                            : Document;

export type InferRecipeConverterReturn
<
    DBE extends Document,
    T,
    Recipes extends ConverterRecipeMap<DBE> | undefined = undefined,
    DefaultDTO extends Document = InferAutoDTO<DBE>
>
    = T extends ExtendsConverterRecipe
        ? ApplyExtendsTransforms<
            T['extends'] extends 'dto'
                ? DefaultDTO
                : T['extends'] extends 'dbe'
                    ? DBE
                    : ( Recipes extends ConverterRecipeMap<DBE>
                        ? ( T['extends'] extends keyof Recipes
                            ? InferBaseRecipeConverterReturn<DBE, Recipes[T['extends']], DefaultDTO>
                            : Document )
                        : Document ),
            T
        >
        : InferBaseRecipeConverterReturn<DBE, T, DefaultDTO>;

export type InferModelDefaultDTO<DBE extends Document, Recipes extends ConverterRecipeMap<DBE> | undefined> =
    Recipes extends { dto : infer DtoRecipe }
        ? ( DtoRecipe extends undefined | 'auto'
            ? InferAutoDTO<DBE>
            : ( InferRecipeConverterReturn<DBE, DtoRecipe, Recipes, InferAutoDTO<DBE>> extends infer R extends Document ? R : InferAutoDTO<DBE> ))
        : InferAutoDTO<DBE>;

export type InferConverterMapFromRecipes
<
    DBE extends Document,
    T extends ConverterRecipeMap<DBE> | undefined,
    DefaultDTO extends Document = InferAutoDTO<DBE>
>
    = T extends ConverterRecipeMap<DBE>
        ? {
            [K in Exclude<keyof T, 'dto' | 'dbe' | 'from'>]:
            {
                converter : ( dbe: DBE ) =>
                | InferRecipeConverterReturn<DBE, T[K], T, DefaultDTO>
                | Promise<InferRecipeConverterReturn<DBE, T[K], T, DefaultDTO>>
            }
        }
        : Record<string, never>;

export type DefinedModelConverters<DBE extends Document, DTO extends Document = DBE, Recipes extends ConverterRecipeMap<DBE> | undefined = undefined> =
{
    dto : { converter : ( dbe: DBE ) => DTO | Promise<DTO> }
    dbe : { converter : ( dbe: DBE ) => DBE | Promise<DBE> }
}
& AbstractModelConverters<DBE>
& InferConverterMapFromRecipes<DBE, Recipes, DTO>;

export type InferredModelExtensions
<
    DBE extends MongoRootDocument,
    DTO extends Document = DBE,
    SmartFilters = never,
    ComputedProperties = never,
    Recipes extends ConverterRecipeMap<DBE> | undefined = undefined
>
    = Omit<ModelExtensions<DBE, AbstractModelSmartFilters<SmartFilters>, AbstractModelProperties<ComputedProperties>>, 'converters'> &
{
    converters : DefinedModelConverters<DBE, DTO, Recipes>
};

export type MergePropertyCapabilities<Own, Parent> =
    [ Own ] extends [ never ]
        ? ([ Parent ] extends [ never ] ? never : Parent )
        : ([ Parent ] extends [ never ] ? Own : Own & Parent );

export type InferredPropertyModelExtensions
<
    DBE extends MongoPropertyDocument,
    DTO extends Document = DBE,
    SmartFilters = never,
    ComputedProperties = never,
    Recipes extends ConverterRecipeMap<DBE> | undefined = undefined,
    ParentSmartFilters = never,
    ParentComputedProperties = never
>
    = Omit<
        PropertyModelExtensions<
            DBE,
            [ MergePropertyCapabilities<SmartFilters, ParentSmartFilters> ] extends [ never ]
                ? undefined
                : [
                    AbstractModelSmartFilters< [ SmartFilters ] extends [ never ] ? Record<string, never> : SmartFilters >,
                    AbstractModelSmartFilters<MergePropertyCapabilities<SmartFilters, ParentSmartFilters>>
                ],
            [ MergePropertyCapabilities<ComputedProperties, ParentComputedProperties> ] extends [ never ]
                ? undefined
                : [
                    AbstractModelProperties< [ ComputedProperties ] extends [ never ] ? Record<string, never> : ComputedProperties >,
                    AbstractModelProperties<MergePropertyCapabilities<ComputedProperties, ParentComputedProperties>>
                ]
        >,
        'converters'
    > &
{
    converters : DefinedModelConverters<DBE, DTO, Recipes>
};

export type DefineModelConfig
<
    DBE extends MongoRootDocument,
    SmartFilters = never,
    ComputedProperties = never,
    Recipes extends ConverterRecipeMap<DBE> | undefined = ConverterRecipeMap<DBE> | undefined
>
    = RootModelDefinition<DBE, SmartFilters, ComputedProperties, Recipes>;

export type DefineSchemaModelConfig
<
    Schema extends ModelSchemaInput<any>,
    SmartFilters = never,
    ComputedProperties = never,
    Recipes extends ConverterRecipeMap<InferRootDBEFromSchema<Schema>> | undefined = ConverterRecipeMap<InferRootDBEFromSchema<Schema>> | undefined
>
    = Omit<RootModelDefinition<InferRootDBEFromSchema<Schema>, SmartFilters, ComputedProperties, Recipes>, 'schema'> &
{
    schema : Schema
};

export type DefinePropertyModelConfig
<
    DBE extends MongoPropertyDocument,
    SmartFilters = never,
    ComputedProperties = never,
    Recipes extends ConverterRecipeMap<DBE> | undefined = ConverterRecipeMap<DBE> | undefined,
    ParentSmartFilters = never,
    ParentComputedProperties = never
>
    = PropertyModelDefinition<DBE, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>;

export type DefineSchemaPropertyModelConfig
<
    Schema extends ModelSchemaInput<any>,
    SmartFilters = never,
    ComputedProperties = never,
    Recipes extends ConverterRecipeMap<InferPropertyDBEFromSchema<Schema>> | undefined = ConverterRecipeMap<InferPropertyDBEFromSchema<Schema>> | undefined,
    ParentSmartFilters = never,
    ParentComputedProperties = never
>
    = Omit<PropertyModelDefinition<InferPropertyDBEFromSchema<Schema>, SmartFilters, ComputedProperties, Recipes, ParentSmartFilters, ParentComputedProperties>, 'schema'> &
{
    schema : Schema
};
