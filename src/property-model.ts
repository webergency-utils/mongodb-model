import
{
    AnyBulkWriteOperation,
    ClientSession,
    Collection,
    Document,
    Filter,
    UpdateFilter,
    UpdateOptions
}
    from 'mongodb';
import { AbstractBaseModel } from './base-model.js';
import { extractTargetIdsFromFilter } from './cache.js';
import { ModelAccessConfigError, ModelAccessDeniedError, ModelError, ModelIdCollisionError, ModelVersionConflictError } from './errors.js';
import { ModelMutationOperation } from './events.js';
import { flowGet, registerTransactionPostCommit } from './flow.js';
import
{
    LOG,
    addPrefixToFilter,
    addPrefixToUpdate,
    collectAddedFields,
    generateCursorCondition,
    getSubPaths,
    getUsedFields,
    isExclusionProjection,
    isForeignObjectIdLike,
    isLibraryObjectId,
    isSet,
    mergeComputedProperties,
    objectSet,
    optimizeMatch,
    projectionToReplace,
    propertyModelUpdateParams,
    resolveBSONObject,
    reverseSort,
    splitFilterToStages,
    toUpdateOperations
}
    from './helpers/index.js';
import { propertyModelTargetUpdateParams } from './helpers/mongo.js';
import { AbstractModels } from './models.js';
import
{
    ResolvedModelJsonSchema,
    attachPropertyUpdateMetadata,
    buildPropertyDeleteOperation,
    buildRestoreUpdate,
    buildSoftDeleteUpdate,
    combineMongoFilters,
    isIdDuplicateKeyError,
    normalizeCursorOption,
    normalizeFindMatch,
    resolveCreateFromArgs,
    resolveCreateManyFromArgs,
    resolveModelJsonSchema,
    wrapPropertyJsonSchema
}
    from './operations.js';
import { buildAtlasSearchStages, buildVectorSearchStages } from './search.js';
import { GET_ANCESTORS, GET_PARENT, INCLUDE_DELETED, RESOLVED_ACCESS } from './symbols.js';
import
{
    AbstractPropertyModelComputedProperties,
    AbstractPropertyModelSmartFilters,
    ConstructorExtensions,
    ExtractComputedProperties,
    ExtractSmartFilters,
    FirstType,
    ModelBackfillResult,
    ModelBackfillTransformFn,
    ModelBulkWriteOptions,
    ModelBulkWriteResult,
    ModelCreateOptions,
    ModelDeleteOptions,
    ModelFindOneAndDeleteOptions,
    ModelFindOneAndUpdateOptions,
    ModelSyncValidatorOptions,
    ModelUpdateOptions,
    ModelUpsertOptions,
    MongoPropertyDocument,
    MongoRootDocument,
    PropertyModelAggregateOptions,
    PropertyModelBackfillOptions,
    PropertyModelBulkWriteOperation,
    PropertyModelExtensions,
    PropertyModelFacetOptions,
    PropertyModelFilter,
    PropertyModelFindOptions,
    PropertyModelGroupByOptions,
    PropertyModelListOptions,
    PropertyModelStreamOptions,
    PropertyModelUpdateResponse,
    PropertyModelUpsertResponse
}
    from './types/external.js';
import { ComputedPropertiesParam, SyncComputedPropertyMethod } from './types/internal.js';

/**
 * Abstract model for embedded / nested sub-documents.
 */
export abstract class AbstractPropertyModel
<
    RootDBE extends MongoRootDocument,
    DBE extends MongoPropertyDocument,
    DTO extends Document,
    Extensions extends PropertyModelExtensions<DBE, AbstractPropertyModelSmartFilters<any, any>, AbstractPropertyModelComputedProperties<any, any>>
>
    extends AbstractBaseModel<
        DBE,
        DTO,
        Extensions,
        RootDBE,
        PropertyModelFilter<RootDBE, DBE>,
    DTO['id'] | DBE['id'],
    PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
    PropertyModelAggregateOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>>,
    DTO['id'] | DBE['id'] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
    { [path: string] : Awaited<ReturnType<SyncComputedPropertyMethod>> },
    PropertyModelListOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>>,
    PropertyModelStreamOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>>,
    PropertyModelFacetOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>>,
    PropertyModelGroupByOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>>
    >
{
    #paths                   : { path : string, array : boolean }[];
    #subPaths                : string[];
    #prefix                  : string;
    #dbName?                 : string;
    #inheritParentSoftDelete : boolean;
    #inheritParentAccess     : boolean;

    smartFilters? : FirstType<ExtractSmartFilters<Extensions>>;

    protected constructor(
        models: AbstractModels,
        collection: Collection<RootDBE>,
        path: string,
        params: ConstructorExtensions<Extensions>
    )
    {
        const paths = [ ...path.matchAll( /[^[\]]+(\[\])?/g ) ].map( m => ({ path : m[0].replace( /^\./, '' ).replace( /\[\]$/, '' ), array : m[0].endsWith( '[]' ) }));
        const prefix = paths.map( p => p.path ).join( '.' );
        const dbName = ( collection as any )?.dbName as string | undefined;

        super( models, collection,
            {
                name               : ( params as any ).name,
                cache              : params.cache,
                converters         : params.converters,
                smartFilters       : params.smartFilters,
                computedProperties : params.computedProperties,
                access             : params.access,
                optimizer          : params.optimizer,
                observability      : params.observability,
                schema             : params.schema,
                jsonSchema         : params.jsonSchema,
                validate           : params.validate,
                indexes            : params.indexes,
                timestamps         : params.timestamps,
                softDelete         : params.softDelete,
                versioning         : params.versioning,
                relations          : params.relations,
                hooks              : params.hooks,
                id                 : params.id,
                queryDefaults      : params.queryDefaults,
                collation          : params.collation,
                maxTimeMS          : params.maxTimeMS,
                retry              : params.retry,
                audit              : params.audit,
                cursorSecret       : params.cursorSecret,
                cursorNullSafe     : ( params as any ).cursorNullSafe,
                idField            : 'id',
                prefix,
                smartFilterOptions :
            {
                prefix,
                parentResolve : ( smartFilter: Record<string, any> ) =>
                {
                    const parent = models[GET_PARENT]( collection.collectionName, prefix, dbName );

                    return parent ? parent.resolveSmartFilter( smartFilter ) : Promise.resolve({});
                }
            },
                computedPropertyOptions :
            {
                prefix,
                parentResolve : ( properties?: ComputedPropertiesParam<any> ) =>
                {
                    const parent = models[GET_PARENT]( collection.collectionName, prefix, dbName );

                    return parent ? parent.resolveComputedProperties( properties ) : Promise.resolve({});
                }
            }
            });

        this.#paths = paths;
        this.#subPaths = getSubPaths( paths );
        this.#prefix = prefix;
        this.#dbName = dbName;
        this.#inheritParentSoftDelete = Boolean(( params as any ).inheritParentSoftDelete ?? this._softDelete?.inheritParent ?? ( models as any )._inheritParentSoftDelete );
        this.#inheritParentAccess = Boolean(( params as any ).inheritParentAccess ?? ( models as any )._inheritParentAccess );
        this.smartFilters = params.smartFilters;

        if( this.#inheritParentAccess )
        {
            this._access.setFallbackOnUnknownPolicy( policyName =>
            {
                const ancestors = this._models[GET_ANCESTORS]( this.collection.collectionName, this.#prefix, this.#dbName );

                return ancestors.some( anc => Boolean(( anc as any )._access?.hasPolicy?.( policyName )));
            });

            this._access.setAncestorDeniedCheck( async ctx =>
            {
                const inherited = await this.#resolveInheritedRootFilter( ctx.operation, ctx.method, ctx.access, false );

                return inherited.denied;
            });
        }
    }

    protected override _resolveJsonSchema( options?: ModelSyncValidatorOptions ): ResolvedModelJsonSchema | undefined
    {
        if(( options as any )?.jsonSchema )
        {
            return {
                jsonSchema       : ( options as any ).jsonSchema as Document,
                validationLevel  : options?.validationLevel ?? 'strict',
                validationAction : options?.validationAction ?? 'error'
            };
        }

        const resolved = resolveModelJsonSchema( this._jsonSchema, this._schema, options );

        if( !resolved ){ return undefined }

        return {
            ...resolved,
            jsonSchema : wrapPropertyJsonSchema( resolved.jsonSchema, this.#paths )
        };
    }

    async #resolveInheritedRootFilter(
        operation: 'read' | 'create' | 'update' | 'delete',
        method: string,
        accessName: string | false | undefined,
        includeDeleted: boolean
    ): Promise<{ denied : boolean, rootFilter? : Filter<RootDBE> }>
    {
        if( !this.#inheritParentSoftDelete && !this.#inheritParentAccess ){ return { denied : false } }

        const ancestors = this._models[GET_ANCESTORS]( this.collection.collectionName, this.#prefix, this.#dbName );

        if( ancestors.length === 0 ){ return { denied : false } }

        const rootFilters: Array<Filter<RootDBE> | undefined> = [];

        for( const anc of ancestors )
        {
            const ancPrefix = ( anc as any )._prefix as string | undefined;

            if( this.#inheritParentSoftDelete && !includeDeleted )
            {
                const ancBase = ( anc as any )._baseScopeFilter?.( false ) ?? ( anc as any )._softDeleteFilter?.( false );

                if( ancBase )
                {
                    rootFilters.push(( ancPrefix ? addPrefixToFilter( ancBase, ancPrefix ) : ancBase ) as Filter<RootDBE> );
                }
            }

            if( this.#inheritParentAccess && accessName !== false )
            {
                let ancAccess: { denied : boolean, filter? : Filter<any> };

                try
                {
                    ancAccess = await ( anc as any )._access.resolveOrDeny({ operation, method, access : accessName });
                }
                catch( err )
                {
                    if( err instanceof ModelAccessConfigError && accessName !== undefined )
                    {
                        ancAccess = await ( anc as any )._access.resolveOrDeny({ operation, method, access : undefined });
                    }
                    else
                    {
                        throw err;
                    }
                }

                if( ancAccess.denied ){ return { denied : true } }

                if( ancAccess.filter )
                {
                    rootFilters.push(( ancPrefix ? addPrefixToFilter( ancAccess.filter, ancPrefix ) : ancAccess.filter ) as Filter<RootDBE> );
                }
            }
        }

        const rootFilter = combineMongoFilters<RootDBE>( ...rootFilters );

        return { denied : false, ...( rootFilter ? { rootFilter } : {}) };
    }

    protected override async _resolveCacheScopeFilter(
        accessFilter: Filter<DBE> | undefined,
        operation: 'read' | 'create' | 'update' | 'delete',
        method: string,
        accessName: string | false | undefined,
        includeDeleted: boolean
    ): Promise<Filter<any> | undefined>
    {
        if( !this.#inheritParentAccess && !this.#inheritParentSoftDelete ){ return accessFilter }

        const inherited = await this.#resolveInheritedRootFilter( operation, method, accessName, includeDeleted );

        if( !inherited.rootFilter ){ return accessFilter }

        if( !accessFilter ){ return { _root : inherited.rootFilter } }

        return { $and : [ accessFilter, { _root : inherited.rootFilter } ] };
    }

    #notifySiblingCachePostCommit(): void
    {
        const notify = () => this._notifySiblingCacheInvalidation();

        notify();
        registerTransactionPostCommit( notify );
    }

    #collectSystemFieldValues( doc: Record<string, any> ): Record<string, any>
    {
        const saved: Record<string, any> = {};
        const keys: string[] = [];

        if( this._timestamps?.createdAt ){ keys.push( this._timestamps.createdAt ) }

        if( this._timestamps?.updatedAt ){ keys.push( this._timestamps.updatedAt ) }

        if( this._softDelete?.field ){ keys.push( this._softDelete.field ) }

        if( this._softDelete?.deletedAtField ){ keys.push( this._softDelete.deletedAtField ) }

        if( this._versioning?.field ){ keys.push( this._versioning.field ) }

        for( const k of keys )
        {
            if( Object.prototype.hasOwnProperty.call( doc, k ) && doc[k] !== undefined )
            {
                saved[k] = doc[k];
            }
        }

        return saved;
    }

    async #validateCreateSubdoc(
        rawUserDoc: Record<string, any>,
        hookedData: Partial<DBE>,
        dtoId: DTO['id'],
        parentID: any,
        method: ModelMutationOperation,
        start: number,
        options?: { context? : Record<string, unknown>, traceID? : string }
    ): Promise<Partial<DBE>>
    {
        const systemFields = this.#collectSystemFieldValues( hookedData as Record<string, any> );
        const fullInput: Record<string, any> = { ...hookedData, id : this.dbeID( dtoId ) };
        let validationInput: Record<string, any> = fullInput;

        if( this._schema )
        {
            validationInput = { ...fullInput };

            if( !Object.prototype.hasOwnProperty.call( rawUserDoc, 'id' ))
            {
                delete validationInput.id;
            }

            for( const k of Object.keys( systemFields ))
            {
                if( !Object.prototype.hasOwnProperty.call( rawUserDoc, k ))
                {
                    delete validationInput[k];
                }
            }
        }

        const validated = await this._validateWrite(
            validationInput as Partial<DBE>,
            { operation : 'create', method, id : dtoId, parentID },
            start,
            options,
            undefined,
            undefined,
            parentID
        );

        return {
            ...systemFields,
            ...( validated as Record<string, any> ),
            id : this.dbeID( dtoId )
        } as Partial<DBE>;
    }

    #traversePathSegments( rootDoc: any, segments: ReadonlyArray<{ path : string, array : boolean }> ): any[]
    {
        let nodes: any[] = [ rootDoc ];

        for( const seg of segments )
        {
            const parts = seg.path.split( '.' ).filter( Boolean );
            const next: any[] = [];

            for( const node of nodes )
            {
                let cur: any = node;

                for( let p = 0; p < parts.length; p++ )
                {
                    if( !cur || typeof cur !== 'object' )
                    {
                        cur = undefined;
                        break;
                    }

                    cur = cur[parts[p]!];
                }

                if( seg.array )
                {
                    if( Array.isArray( cur )){ next.push( ...cur ) }
                }
                else if( cur && typeof cur === 'object' )
                {
                    next.push( cur );
                }
            }

            nodes = next;
        }

        return nodes;
    }

    async #subdocExistsWithoutVersion(
        dbeIds: Array<DBE['id']>,
        includeDeleted: boolean,
        session?: ClientSession,
        scope?: { accessFilter? : Filter<DBE>, inheritedRootFilter? : Filter<RootDBE>, callerFilter? : Filter<DBE> }
    ): Promise<boolean>
    {
        if( dbeIds.length === 0 ){ return false }

        if( typeof ( this.collection as any ).findOne !== 'function' ){ return true }

        const idCond = dbeIds.length === 1 ? dbeIds[0] : { $in : dbeIds };
        const query = combineMongoFilters<RootDBE>(
            { [`${this.#prefix}.id`] : idCond } as unknown as Filter<RootDBE>,
            scope?.accessFilter ? addPrefixToFilter( scope.accessFilter as any, this.#prefix ) as Filter<RootDBE> : undefined,
            scope?.callerFilter ? addPrefixToFilter( scope.callerFilter as any, this.#prefix ) as Filter<RootDBE> : undefined,
            scope?.inheritedRootFilter
        ) ?? ({ [`${this.#prefix}.id`] : idCond } as unknown as Filter<RootDBE> );
        const rootDoc = await this.collection.findOne(
            resolveBSONObject( query ) as Filter<RootDBE>,
            this._withSession({}, session )
        );

        if( !rootDoc ){ return false }

        const firstSeg = this.#paths[0];
        const firstPart = firstSeg?.path.split( '.' )[0];

        if( !firstPart || !( firstPart in ( rootDoc as Record<string, any> ))){ return true }

        const nodes = this.#traversePathSegments( rootDoc, this.#paths );
        const targetSet = new Set( dbeIds.map( x => String( this.dtoID( x ))));
        const sdField = this._softDelete && !includeDeleted ? this._softDelete.field : undefined;

        return nodes.some( sub =>
        {
            if( !sub || typeof sub !== 'object' || sub.id === undefined ){ return false }

            if( sdField && sub[sdField] !== undefined && sub[sdField] !== null && sub[sdField] !== false )
            {
                return false;
            }

            return targetSet.has( String( this.dtoID( sub.id )));
        });
    }

    async #fetchParentForCreate(
        parentID: any,
        options: ModelCreateOptions | undefined,
        method: string,
        needSubdocIds: boolean
    ): Promise<{ parentModel : any, parent : any, rootFilter? : Filter<RootDBE> }>
    {
        const inherited = await this.#resolveInheritedRootFilter( 'create', method, options?.access, false );

        if( inherited.denied ){ throw new ModelAccessDeniedError( this ) }

        const parentModel = this._models[GET_PARENT]( this.collection.collectionName, this.#prefix, this.#dbName );

        if( !parentModel ){ throw new ModelError( 'MODEL_PARENT_NOT_FOUND', this, `Parent document not found: ${parentID}` ) }

        const parentSegments = this.#paths.slice( 0, -1 );
        const directParentPrefix = parentSegments.map( p => p.path ).join( '.' );

        if( directParentPrefix && ( parentModel as any )._prefix !== directParentPrefix )
        {
            if( typeof ( this.collection as any ).findOne !== 'function' )
            {
                throw new ModelError( 'MODEL_PARENT_NOT_FOUND', this, `Parent document not found: ${parentID}` );
            }

            const rootQuery = combineMongoFilters<RootDBE>(
                { [`${directParentPrefix}.id`] : parentID } as unknown as Filter<RootDBE>,
                inherited.rootFilter
            ) ?? ({ [`${directParentPrefix}.id`] : parentID } as unknown as Filter<RootDBE> );
            const rootDoc = await this.collection.findOne(
                resolveBSONObject( rootQuery ) as Filter<RootDBE>,
                this._withSession({}, options?.session )
            );

            if( !rootDoc ){ throw new ModelError( 'MODEL_PARENT_NOT_FOUND', this, `Parent document not found: ${parentID}` ) }

            const nodes = this.#traversePathSegments( rootDoc, parentSegments );
            const matchedParent = nodes.find( n => n && typeof n === 'object' && String( n.id ) === String( parentID ));

            if( !matchedParent ){ throw new ModelError( 'MODEL_PARENT_NOT_FOUND', this, `Parent document not found: ${parentID}` ) }

            return {
                parentModel : { dbeID : ( x: any ) => x },
                parent      : matchedParent,
                rootFilter  : inherited.rootFilter
            };
        }

        const leafPath = this.#paths[this.#paths.length - 1]?.path;
        const dtoProj = ( parentModel as any ).converters?.dto?.projection;
        const omitsLeafInDto = Boolean(
            needSubdocIds
            && leafPath
            && ( parentModel as any ).converters?.dbe
            && dtoProj
            && typeof dtoProj === 'object'
            && Object.keys( dtoProj ).length > 0
            && !( leafPath in dtoProj )
            && !isExclusionProjection( dtoProj )
        );

        const getOpts: Record<string, any> = {};

        if( options?.session ){ getOpts.session = options.session }

        if( options?.access !== undefined ){ getOpts.access = options.access }

        if( omitsLeafInDto ){ getOpts.as = 'dbe' }

        const parent = await parentModel.get( parentID, Object.keys( getOpts ).length > 0 ? getOpts : undefined );

        if( !parent ){ throw new ModelError( 'MODEL_PARENT_NOT_FOUND', this, `Parent document not found: ${parentID}` ) }

        return { parentModel, parent, rootFilter : inherited.rootFilter };
    }

    override dbeID( id: DTO['id'] | DBE['id']): DBE['id']
    {
        return id as DBE['id'];
    }

    override dtoID( dbeID: DBE['id'] | DTO['id']): DTO['id']
    {
        return dbeID as DTO['id'];
    }

    protected override async pipeline<K extends keyof Extensions['converters']>(
        options: PropertyModelListOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>> = {},
        conversion?: K,
        method: string = 'list'
    ): Promise<Document[]>
    {
        const preResolvedAccess = ( options as any )?.[RESOLVED_ACCESS] as { denied : boolean, filter? : Filter<DBE> } | undefined;
        const { computedProperties } = this.converters[conversion ?? 'dto'];
        const { sort = { id : -1 }, projection, skip, limit, pipeline: userPipeline } = options;
        const cursor = normalizeCursorOption( options );

        const pipeline: Document[] = [];
        let prefix = '$';
        const searchMetaReplace: Record<string, string> = {};

        if(( options as any ).search )
        {
            const searchSpec = ( options as any ).search;
            const built = buildAtlasSearchStages( searchSpec );

            pipeline.push( built.stage );

            if( built.metaAddFields )
            {
                pipeline.push( built.metaAddFields );

                for( const mk of Object.keys( built.metaAddFields.$addFields ?? {}))
                {
                    searchMetaReplace[mk] = `$${mk}`;
                }
            }
        }
        else if(( options as any ).vectorSearch )
        {
            const vectorSpec = ( options as any ).vectorSearch;
            const built = buildVectorSearchStages( vectorSpec );

            pipeline.push( built.stage );

            if( built.metaAddFields )
            {
                pipeline.push( built.metaAddFields );

                for( const mk of Object.keys( built.metaAddFields.$addFields ?? {}))
                {
                    searchMetaReplace[mk] = `$${mk}`;
                }
            }
        }

        let smartFilter: { [prefix: string] : { filter? : Filter<any>, pipeline? : Document[] } } | undefined;
        let converterProperties: any;
        let optionsProperties: any;

        if( options.smartFilter || computedProperties || options.computedProperties )
        {
            [ smartFilter, converterProperties, optionsProperties ] = await Promise.all(
                [
                    options.smartFilter
                        ? this.resolveSmartFilter( resolveBSONObject( options.smartFilter ) as any ) as Promise<{ [prefix: string] : { filter? : Filter<any>, pipeline? : Document[] } }>
                        : undefined,
                    computedProperties ? this.resolveComputedProperties( computedProperties ) : undefined,
                    options.computedProperties ? this.resolveComputedProperties( resolveBSONObject( options.computedProperties )) : undefined
                ]);
        }

        const computed = ( converterProperties || optionsProperties )
            ? mergeComputedProperties( converterProperties as any, optionsProperties as any )
            : undefined;

        const gatheredFields = computed
            ? Object.values( computed ).reduce<{ fields : Record<string, any>, pipeline : Document[] }>(( acc, val ) =>
            {
                const fields = { ...acc.fields, ...val?.fields };
                const stages = [ ...acc.pipeline, ...( val?.pipeline || []) ];

                return { fields, pipeline : stages };
            }, { fields : {}, pipeline : [] })
            : { fields : {} as Record<string, any>, pipeline : [] as Document[] };

        let computedAddedFields: Record<string, any> = {};

        if( isSet( gatheredFields.fields ) || gatheredFields.pipeline.length > 0 )
        {
            const prefixDot = this.#prefix + '.';

            computedAddedFields = Object.fromEntries(([
                ...( isSet( gatheredFields.fields ) ? collectAddedFields([{ $addFields : gatheredFields.fields }]) : []),
                ...( gatheredFields.pipeline.length > 0 ? collectAddedFields( gatheredFields.pipeline ) : [])
            ]).map( f =>
            {
                if( f.startsWith( prefixDot )){ return [ f.slice( prefixDot.length ), 1 ] }

                return [ f.split( '.' ).reverse()[0], '$_root.' + f ];
            }));
            computedAddedFields = projectionToReplace( computedAddedFields, this.#prefix ) as Record<string, any>;
        }

        const gatheredPipeline = smartFilter
            ? Object.values( smartFilter ).flatMap( val => val?.pipeline || [])
            : [];
        const needRoot = gatheredPipeline.length > 0 && getUsedFields( gatheredPipeline ).used.some( el => el.startsWith( '_root.' ));

        const stages = await this.#filterStages( options, method, preResolvedAccess );
        const subPaths = this.#subPaths;

        for( let i = 0; i <= subPaths.length; i++ )
        {
            const last = i === subPaths.length;

            if( i !== 0 )
            {
                prefix = ( prefix === '$' ? prefix : prefix + '.' ) + subPaths[i - 1];

                if( !last || this.#paths[this.#paths.length - 1].array )
                {
                    pipeline.push({ $unwind : prefix });
                }
                else
                {
                    pipeline.push({ $match : { [prefix.slice( 1 )] : { $exists : true, $ne : null } } });
                }
            }

            const tmpPrefix = prefix.slice( 1 );

            if( needRoot && last )
            {
                pipeline.push({ $addFields : { _root : '$$ROOT' }});
            }

            const stageFilter = stages[i];
            const stageSmartFilter = smartFilter?.[tmpPrefix];
            const stageComputed = computed?.[tmpPrefix];

            if( stageFilter || stageSmartFilter || stageComputed )
            {
                pipeline.push( ...await this._pipelineBuilder.pipeline(
                    {
                        filter             : stageFilter,
                        smartFilter        : stageSmartFilter ? stageSmartFilter as { filter? : Filter<RootDBE>, pipeline : Document[] } : undefined,
                        computedProperties : stageComputed ? stageComputed : undefined
                    }));
            }

            if( needRoot && last )
            {
                pipeline.push({ $unset : '_root' });
            }
        }

        let $project: string | Record<string, unknown> = '$' + this.#prefix, $rootProject;

        const { rootProjection, propertyProjection } = this.#splitProjection( projection ?? {});

        const unsetFieldsRoot = isExclusionProjection( rootProjection ) && getUsedFields([{ $match : rootProjection }]).used.map( el => ( '_root.' + el )) || [];
        const unsetFieldsProperty = isExclusionProjection( propertyProjection ) && getUsedFields([{ $match : propertyProjection }]).used || [];

        if( isSet( propertyProjection ) && unsetFieldsProperty.length === 0 )
        {
            $project = projectionToReplace({ id : 1, ...propertyProjection }, this.#prefix );
        }

        if( rootProjection === 0 || rootProjection === false )
        {
            $rootProject = undefined;
        }
        else if( isSet( rootProjection ))
        {
            $rootProject = typeof rootProjection === 'object' && unsetFieldsRoot.length === 0 ? projectionToReplace( rootProjection ) : '$$ROOT';
        }

        if( $rootProject )
        {
            pipeline.push({ $replaceWith : { $mergeObjects : [ $project, { '_root' : $rootProject, ...computedAddedFields, ...searchMetaReplace }]}});
        }
        else
        {
            pipeline.push({ $replaceWith : { $mergeObjects : [ $project, { ...computedAddedFields, ...searchMetaReplace } ] } });
        }

        const unsetFields = [ ...unsetFieldsProperty, ...unsetFieldsRoot ];

        if( unsetFields.length )
        {
            pipeline.push({ $unset : unsetFields });
        }

        const prev = cursor?.startsWith( 'prev:' );

        pipeline.push( ...await this._pipelineBuilder.pipeline(
            {
                sort     : prev ? reverseSort( sort ) : sort,
                skip,
                limit,
                pipeline : userPipeline
            }));

        return pipeline;
    }

    #collectParentSubdocIds( parent: any ): Set<string>
    {
        const used = new Set<string>();

        if( !parent || typeof parent !== 'object' ){ return used }

        const leaf = this.#paths[this.#paths.length - 1];
        const parts = leaf ? leaf.path.split( '.' ).filter( Boolean ) : [];
        let container: any = parent;

        for( let i = 0; i < parts.length; i++ )
        {
            if( !container || typeof container !== 'object' )
            {
                container = undefined;
                break;
            }

            container = container[parts[i]!];
        }

        if( Array.isArray( container ))
        {
            for( const item of container )
            {
                if( item && typeof item === 'object' && item.id !== undefined )
                {
                    used.add( String( this.dtoID( item.id )));
                }
            }
        }
        else if( container && typeof container === 'object' && container.id !== undefined )
        {
            used.add( String( this.dtoID( container.id )));
        }

        return used;
    }

    async create( parentID: any, dbe: Omit<DBE, 'id'>, id?: DTO['id'], options?: ModelCreateOptions ): Promise<DTO['id']>
    {
        return this.runOperation( async() =>
        {
            const access = await this._access.resolveOrDeny({ operation : 'create', method : 'create', access : options?.access });

            if( access.denied ){ throw new ModelAccessDeniedError( this ) }

            const isAutoId = id === undefined;
            const { parentModel, parent, rootFilter: inheritedRootFilter } = await this.#fetchParentForCreate( parentID, options, 'create', isAutoId );

            const start = Date.now();
            const { maxRetries, verifyUniqueness } = this._resolveIdRetryOptions( options );
            const usedIds = isAutoId ? this.#collectParentSubdocIds( parent ) : undefined;
            const generated = isAutoId
                ? await this._tryGenerateUniqueId( usedIds, maxRetries, verifyUniqueness, options?.session )
                : { id : id as DTO['id'], collided : false };
            let _id: DTO['id'] = generated.id;

            const session = this._resolveSession( options?.session );
            const pendingAfterCommit: Array<() => void | Promise<void>> = [];
            const initialDoc = this._applyCreateSoftDelete( this._applyCreateTimestamps({ ...dbe, id : this.dbeID( _id ) })) as Partial<DBE>;

            const hookedData = await this._runBeforeHook( 'beforeCreate',
                {
                    operation : 'create',
                    method    : 'create',
                    id        : _id,
                    parentID,
                    data      : initialDoc,
                    context   : options?.context,
                    traceID   : options?.traceID,
                    session
                }, pendingAfterCommit );

            const validated = await this.#validateCreateSubdoc( dbe as Record<string, any>, hookedData, _id, parentID, 'create', start, options );

            const { parentIDPath, updatePath, arrayFilters } = propertyModelUpdateParams( this.#paths, parentModel.dbeID( parentID ));
            const operation = this.#paths[this.#paths.length - 1].array ? '$push' : '$set';
            const parentMatch = combineMongoFilters<RootDBE>(
                { [parentIDPath] : parentModel.dbeID( parentID ) } as unknown as Filter<RootDBE>,
                inheritedRootFilter
            ) ?? ({ [parentIDPath] : parentModel.dbeID( parentID ) } as unknown as Filter<RootDBE> );

            try
            {
                if( generated.collided ){ throw new ModelIdCollisionError( this, _id, maxRetries + 1 ) }

                for( let attempt = 0; ; attempt++ )
                {
                    try
                    {
                        await this.collection.updateOne(
                            resolveBSONObject( parentMatch ) as any,
                            resolveBSONObject({ [operation] : { [updatePath] : { ...validated, id : this.dbeID( _id ) } } }),
                            this._withWriteCollation( resolveBSONObject({ arrayFilters }), options, false )
                        );

                        break;
                    }
                    catch( updateErr: any )
                    {
                        if( options?.duplicateIgnore === true && ( updateErr?.code === 11000 || updateErr?.code === 11001 ))
                        {
                            this._emitMutation( 'create', Date.now() - start,
                                {
                                    insertedCount : 0,
                                    ids           : [ _id ],
                                    parentID,
                                    context       : options?.context,
                                    traceID       : options?.traceID
                                });

                            return _id;
                        }

                        if( isAutoId && options?.duplicateIgnore !== true && isIdDuplicateKeyError( updateErr, 'id' ))
                        {
                            if( attempt < maxRetries )
                            {
                                const nextGen = await this._tryGenerateUniqueId( usedIds, maxRetries - attempt - 1, verifyUniqueness, options?.session );

                                _id = nextGen.id;

                                if( !nextGen.collided ){ continue }
                            }

                            throw new ModelIdCollisionError( this, _id, maxRetries + 1, undefined, updateErr instanceof Error ? updateErr : undefined );
                        }

                        throw updateErr;
                    }
                }

                if( !this.#paths[this.#paths.length - 1].array )
                {
                    this._invalidateCache([ _id ], true );
                }
                else
                {
                    this.#notifySiblingCachePostCommit();
                }
                await this._runAfterHook( 'afterCreate',
                    {
                        operation     : 'create',
                        method        : 'create',
                        id            : _id,
                        parentID,
                        data          : { ...validated, id : this.dbeID( _id ) } as Partial<DBE>,
                        insertedCount : 1,
                        context       : options?.context,
                        traceID       : options?.traceID,
                        session
                    }, pendingAfterCommit );
                this._emitMutation( 'create', Date.now() - start,
                    {
                        insertedCount : 1,
                        ids           : [ _id ],
                        parentID,
                        context       : options?.context,
                        traceID       : options?.traceID
                    });

                return _id;
            }
            catch( e )
            {
                this._emitError( e, 'create', Date.now() - start,
                    {
                        parentID,
                        context : options?.context,
                        traceID : options?.traceID
                    });

                throw e;
            }
        });
    }

    async createFrom(
        parentID: any,
        data: unknown,
        fromKeyOrId?: string | DTO['id'] | ModelCreateOptions,
        idOrOptions?: DTO['id'] | ModelCreateOptions,
        options?: ModelCreateOptions
    ): Promise<DTO['id']>
    {
        return this.runOperation( async() =>
        {
            const { fromKey, explicitId, resolvedOptions } = resolveCreateFromArgs<DTO['id']>(
                this.converters.from as Record<string, unknown> | undefined,
                fromKeyOrId,
                idOrOptions,
                options
            );

            const start = Date.now();
            let dbe: Omit<DBE, 'id'> & { id? : DBE['id'] };

            try
            {
                dbe = await this._converters.convertFrom( data, fromKey ) as unknown as Omit<DBE, 'id'> & { id? : DBE['id'] };
            }
            catch( e )
            {
                this._emitError( e, 'createFrom', Date.now() - start,
                    {
                        parentID,
                        context : resolvedOptions?.context,
                        traceID : resolvedOptions?.traceID
                    });

                throw e;
            }

            const resolvedId = explicitId ?? ( dbe.id !== undefined ? this.dtoID( dbe.id ) as DTO['id'] : undefined );
            const createdId = await this.create( parentID, dbe, resolvedId, resolvedOptions );

            this._emitMutation( 'createFrom', Date.now() - start,
                {
                    insertedCount : 1,
                    ids           : [ createdId ],
                    parentID,
                    context       : resolvedOptions?.context,
                    traceID       : resolvedOptions?.traceID
                });

            return createdId;
        });
    }

    async createManyFrom(
        parentID: any,
        itemsOrFromKey: unknown[] | string,
        fromKeyOrItemsOrIdsOrOptions?: string | unknown[] | DTO['id'][] | ModelCreateOptions,
        idsOrOptions?: DTO['id'][] | ModelCreateOptions,
        options?: ModelCreateOptions
    ): Promise<DTO['id'][]>
    {
        return this.runOperation( async() =>
        {
            const isFromKeyFirst = typeof itemsOrFromKey === 'string' && Array.isArray( fromKeyOrItemsOrIdsOrOptions );
            const items = ( isFromKeyFirst ? fromKeyOrItemsOrIdsOrOptions : itemsOrFromKey ) as unknown[];
            const { fromKey, explicitIds, resolvedOptions } = resolveCreateManyFromArgs<DTO['id']>(
                this.converters.from as Record<string, unknown> | undefined,
                isFromKeyFirst ? itemsOrFromKey : ( fromKeyOrItemsOrIdsOrOptions as string | DTO['id'][] | ModelCreateOptions | undefined ),
                idsOrOptions,
                options
            );

            const start = Date.now();
            let dbeItems: Array<Omit<DBE, 'id'> & { id? : DBE['id'] }>;

            try
            {
                dbeItems = await Promise.all(
                    items.map( item => this._converters.convertFrom( item, fromKey ) as unknown as Promise<Omit<DBE, 'id'> & { id? : DBE['id'] }> )
                );
            }
            catch( e )
            {
                this._emitError( e, 'createManyFrom', Date.now() - start,
                    {
                        parentID,
                        context : resolvedOptions?.context,
                        traceID : resolvedOptions?.traceID
                    });

                throw e;
            }

            const createdIds = await this.createMany( parentID, dbeItems, explicitIds ?? resolvedOptions, explicitIds ? resolvedOptions : undefined );

            this._emitMutation( 'createManyFrom', Date.now() - start,
                {
                    insertedCount : createdIds.length,
                    ids           : createdIds,
                    parentID,
                    context       : resolvedOptions?.context,
                    traceID       : resolvedOptions?.traceID
                });

            return createdIds;
        });
    }

    async createMany(
        parentID: any,
        items: Array<Omit<DBE, 'id'> & { id? : DBE['id'] }>,
        idsOrOptions?: DTO['id'][] | ModelCreateOptions,
        options?: ModelCreateOptions
    ): Promise<DTO['id'][]>
    {
        return this.runOperation( async() =>
        {
            const explicitIds = Array.isArray( idsOrOptions ) ? idsOrOptions : undefined;
            const resolvedOptions = Array.isArray( idsOrOptions ) ? options : idsOrOptions;

            const access = await this._access.resolveOrDeny({ operation : 'create', method : 'createMany', access : resolvedOptions?.access });

            if( access.denied ){ throw new ModelAccessDeniedError( this ) }

            const needAutoIds = items.some(( item, idx ) => explicitIds?.[idx] === undefined && item.id === undefined );
            const { parentModel, parent, rootFilter: inheritedRootFilter } = await this.#fetchParentForCreate( parentID, resolvedOptions, 'createMany', needAutoIds );

            if( items.length === 0 )
            {
                this._emitMutation( 'createMany', 0,
                    {
                        insertedCount : 0,
                        ids           : [],
                        parentID,
                        context       : resolvedOptions?.context,
                        traceID       : resolvedOptions?.traceID
                    });

                return [];
            }

            const ids: DTO['id'][] = [];
            const docs: Document[] = [];
            const validatedDocs: Array<Partial<DBE>> = [];
            const autoIndices: number[] = [];
            const usedIds = this.#collectParentSubdocIds( parent );
            const { maxRetries, verifyUniqueness } = this._resolveIdRetryOptions( resolvedOptions );
            const start = Date.now();
            const now = new Date();
            const session = this._resolveSession( resolvedOptions?.session );
            const pendingAfterCommit: Array<() => void | Promise<void>> = [];
            let collidedId: DTO['id'] | undefined;
            let hasCollision = false;

            for( let i = 0; i < items.length; i++ )
            {
                const item = items[i];
                const isAutoId = explicitIds?.[i] === undefined && item.id === undefined;
                let dtoId: DTO['id'];

                if( isAutoId )
                {
                    const generated = await this._tryGenerateUniqueId( usedIds, maxRetries, verifyUniqueness, resolvedOptions?.session );

                    dtoId = generated.id;

                    if( generated.collided && !hasCollision )
                    {
                        hasCollision = true;
                        collidedId = dtoId;
                    }

                    autoIndices.push( i );
                }
                else
                {
                    dtoId = this.dtoID( explicitIds?.[i] ?? item.id ) as DTO['id'];
                    usedIds.add( String( dtoId ));
                }

                const initialDoc = this._applyCreateSoftDelete( this._applyCreateTimestamps({ ...item, id : this.dbeID( dtoId ) }, now )) as Partial<DBE>;

                const hookedData = await this._runBeforeHook( 'beforeCreate',
                    {
                        operation : 'create',
                        method    : 'createMany',
                        id        : dtoId,
                        parentID,
                        data      : initialDoc,
                        context   : resolvedOptions?.context,
                        traceID   : resolvedOptions?.traceID,
                        session
                    }, pendingAfterCommit );

                const validated = await this.#validateCreateSubdoc( item as Record<string, any>, hookedData, dtoId, parentID, 'createMany', start, resolvedOptions );

                ids.push( dtoId );
                validatedDocs.push( validated );
                docs.push( resolveBSONObject({ ...validated, id : this.dbeID( dtoId ) }));
            }

            const { parentIDPath, updatePath, arrayFilters } = propertyModelUpdateParams( this.#paths, parentModel.dbeID( parentID ));
            const isLeafArray = this.#paths[this.#paths.length - 1].array;
            const parentMatch = combineMongoFilters<RootDBE>(
                { [parentIDPath] : parentModel.dbeID( parentID ) } as unknown as Filter<RootDBE>,
                inheritedRootFilter
            ) ?? ({ [parentIDPath] : parentModel.dbeID( parentID ) } as unknown as Filter<RootDBE> );

            try
            {
                if( hasCollision ){ throw new ModelIdCollisionError( this, collidedId, maxRetries + 1 ) }

                for( let attempt = 0; ; attempt++ )
                {
                    const updatePayload = isLeafArray
                        ? { $push : { [updatePath] : { $each : docs } } }
                        : { $set : { [updatePath] : docs[docs.length - 1] } };

                    try
                    {
                        await this.collection.updateOne(
                            resolveBSONObject( parentMatch ) as any,
                            resolveBSONObject( updatePayload ),
                            this._withWriteCollation( resolveBSONObject({ arrayFilters }), resolvedOptions, false )
                        );

                        break;
                    }
                    catch( updateErr: any )
                    {
                        if( autoIndices.length > 0 && isIdDuplicateKeyError( updateErr, 'id' ))
                        {
                            if( attempt < maxRetries )
                            {
                                let retryCollided = false;

                                for( const idx of autoIndices )
                                {
                                    const nextGen = await this._tryGenerateUniqueId( usedIds, maxRetries - attempt - 1, verifyUniqueness, resolvedOptions?.session );

                                    ids[idx] = nextGen.id;
                                    docs[idx] = resolveBSONObject({ ...validatedDocs[idx], id : this.dbeID( nextGen.id ) });

                                    if( nextGen.collided )
                                    {
                                        retryCollided = true;
                                    }
                                }

                                if( !retryCollided ){ continue }
                            }

                            throw new ModelIdCollisionError( this, ids[autoIndices[0]], maxRetries + 1, undefined, updateErr instanceof Error ? updateErr : undefined );
                        }

                        throw updateErr;
                    }
                }

                if( !isLeafArray && ids.length > 0 )
                {
                    this._invalidateCache( ids, true );
                }
                else
                {
                    this.#notifySiblingCachePostCommit();
                }
                await this._runAfterHook( 'afterCreate',
                    {
                        operation     : 'create',
                        method        : 'createMany',
                        ids,
                        parentID,
                        insertedCount : docs.length,
                        context       : resolvedOptions?.context,
                        traceID       : resolvedOptions?.traceID,
                        session
                    }, pendingAfterCommit );
                this._emitMutation( 'createMany', Date.now() - start,
                    {
                        insertedCount : docs.length,
                        ids,
                        parentID,
                        context       : resolvedOptions?.context,
                        traceID       : resolvedOptions?.traceID
                    });

                return ids;
            }
            catch( e: any )
            {
                this._emitError( e, 'createMany', Date.now() - start,
                    {
                        parentID,
                        context : resolvedOptions?.context,
                        traceID : resolvedOptions?.traceID
                    });

                throw e;
            }
        });
    }

    #hasEffectiveSubdocAccessFilter( accessFilter?: Filter<any>, includeDeleted: boolean = false ): boolean
    {
        if( this._softDelete && !includeDeleted ){ return true }

        if(( this.#inheritParentSoftDelete && !includeDeleted ) || this.#inheritParentAccess ){ return true }

        if( !accessFilter ){ return false }

        const keys = Object.keys( accessFilter );

        if( keys.length === 0 ){ return false }

        return !keys.every( k => k === '_root' || k.startsWith( '_root.' ));
    }

    async update( id: DTO['id'] | DBE['id'], update: Partial<DBE> | UpdateFilter<DBE>, options?: ModelUpdateOptions ): Promise<PropertyModelUpdateResponse<DBE>>
    {
        return this.runOperation( async() =>
        {
            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'update', access : options?.access });

            if( access.denied ){ return { matchedRootCount : 0, modifiedRootCount : 0 } }

            return this.#updateById( id, update, options, access, false, 'update' );
        });
    }

    async #updateById(
        id: DTO['id'] | DBE['id'],
        update: Partial<DBE> | UpdateFilter<DBE>,
        options: ModelUpdateOptions | undefined,
        access: { denied : boolean, filter? : Filter<any> },
        accessVerified: boolean,
        method: 'update' | 'updateOne' | 'upsert' | 'restore' | 'findOneAndUpdate',
        callerFilter?: { filter? : Document, smartFilter? : Record<string, unknown> },
        includeDeleted: boolean = false
    ): Promise<PropertyModelUpdateResponse<DBE>>
    {
        const path = `${this.#prefix}.id`;
        const dbeId = this.dbeID( id );
        const expectedVersion = options?.expectedVersion;
        const versionField = this._versioning?.field ?? 'version';
        const inherited = await this.#resolveInheritedRootFilter( 'update', method, options?.access, includeDeleted );

        if( inherited.denied )
        {
            return { matchedRootCount : 0, modifiedRootCount : 0 };
        }

        const hasExtraCallerFilter = Boolean( callerFilter?.filter && Object.keys( callerFilter.filter ).some( k => k !== 'id' ));

        if( expectedVersion !== undefined || ( !accessVerified && ( hasExtraCallerFilter || this.#hasEffectiveSubdocAccessFilter( access.filter, includeDeleted ))))
        {
            const versionConstraint = expectedVersion !== undefined ? { [versionField] : expectedVersion } : {};
            const matchedIds = await this.#findMatchingSubdocIds(
                {
                    filter  : { ...( callerFilter?.filter ?? {}), id : dbeId, ...versionConstraint } as any,
                    access  : options?.access,
                    context : options?.context,
                    traceID : options?.traceID,
                    session : options?.session,
                    includeDeleted
                },
                access.filter,
                1,
                method
            );

            if( matchedIds.length === 0 )
            {
                this._invalidateCache([ id ], false );

                if( expectedVersion !== undefined )
                {
                    const existsWithoutVersion = await this.#subdocExistsWithoutVersion(
                        [ dbeId ],
                        includeDeleted,
                        options?.session,
                        { accessFilter : access.filter, inheritedRootFilter : inherited.rootFilter, callerFilter : callerFilter?.filter as Filter<DBE> | undefined }
                    );

                    if( existsWithoutVersion )
                    {
                        const conflictErr = new ModelVersionConflictError( this, id, expectedVersion );

                        this._emitError( conflictErr, method, 0,
                            {
                                filter      : callerFilter?.filter ?? { [path] : dbeId },
                                smartFilter : callerFilter?.smartFilter,
                                context     : options?.context,
                                traceID     : options?.traceID
                            });

                        throw conflictErr;
                    }
                }

                this._emitMutation( method, 0,
                    {
                        matchedCount  : 0,
                        modifiedCount : 0,
                        ids           : [ id ],
                        filter        : callerFilter?.filter,
                        smartFilter   : callerFilter?.smartFilter,
                        context       : options?.context,
                        traceID       : options?.traceID
                    });

                return { matchedRootCount : 0, modifiedRootCount : 0 };
            }
        }

        const start = Date.now();
        const session = this._resolveSession( options?.session );
        const pendingAfterCommit: Array<() => void | Promise<void>> = [];
        const hookedUpdate = await this._runBeforeHook( 'beforeUpdate',
            {
                operation : 'update',
                method,
                id,
                filter    : callerFilter?.filter ?? { [path] : dbeId },
                update    : update as Record<string, any>,
                context   : options?.context,
                traceID   : options?.traceID,
                session
            }, pendingAfterCommit );

        const validatedUpdate = method === 'restore'
            ? hookedUpdate
            : this._applyUpdateVersioning(
                this._applyUpdateTimestamps(
                    await this._validateWrite(
                        hookedUpdate,
                        { operation : 'update', method, id, filter : callerFilter?.filter },
                        start,
                        options,
                        callerFilter?.filter ?? { [path] : dbeId },
                        callerFilter?.smartFilter
                    ) as Record<string, any>
                )
            );

        const extraEntryCond = expectedVersion !== undefined ? { [versionField] : expectedVersion } : undefined;
        const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, dbeId, extraEntryCond );
        const operations = addPrefixToUpdate<RootDBE, DBE>( validatedUpdate, updatePrefix );
        const updateOptions: UpdateOptions = arrayFilters ? { arrayFilters } : {};
        const isLeafArray = Boolean( this.#paths[this.#paths.length - 1]?.array );
        const baseMatch: Filter<RootDBE> = ( expectedVersion !== undefined && !isLeafArray )
            ? { [path] : dbeId, [`${this.#prefix}.${versionField}`] : expectedVersion } as unknown as Filter<RootDBE>
            : { [path] : dbeId } as Filter<RootDBE>;

        const match: Filter<RootDBE> = combineMongoFilters<RootDBE>(
            baseMatch,
            access.filter ? addPrefixToFilter( access.filter as any, this.#prefix ) as Filter<RootDBE> : undefined,
            inherited.rootFilter
        ) ?? baseMatch;

        if( flowGet( 'log' ))
        {
            LOG({ match, operations, options : updateOptions });
        }

        const effectiveOptions = this._withAuditSnapshotOptions( options );
        const documentBefore = effectiveOptions?.documentBefore ? await this.#fetchSubdocSnapshot( id, dbeId, access, method, effectiveOptions, includeDeleted ) : undefined;
        let res: { matchedCount : number, modifiedCount : number };

        try
        {
            res = await this.collection.updateOne(
                resolveBSONObject( match ) as Filter<RootDBE>,
                toUpdateOperations( operations ),
                this._withWriteCollation( resolveBSONObject( updateOptions ), options, false )
            );
        }
        catch( e )
        {
            this._emitError( e, method, Date.now() - start,
                {
                    filter      : callerFilter?.filter ?? match,
                    smartFilter : callerFilter?.smartFilter,
                    context     : options?.context,
                    traceID     : options?.traceID
                });

            throw e;
        }

        if( expectedVersion !== undefined && ( res.matchedCount === 0 || ( isLeafArray && res.modifiedCount === 0 )))
        {
            if( res.matchedCount === 0 )
            {
                const existsAfter = await this.#subdocExistsWithoutVersion([ dbeId ], includeDeleted, options?.session );

                if( existsAfter )
                {
                    const conflictErr = new ModelVersionConflictError( this, id, expectedVersion );

                    this._emitError( conflictErr, method, Date.now() - start,
                        {
                            filter      : callerFilter?.filter ?? match,
                            smartFilter : callerFilter?.smartFilter,
                            context     : options?.context,
                            traceID     : options?.traceID
                        });

                    throw conflictErr;
                }
            }
            else
            {
                const conflictErr = new ModelVersionConflictError( this, id, expectedVersion );

                this._emitError( conflictErr, method, Date.now() - start,
                    {
                        filter      : callerFilter?.filter ?? match,
                        smartFilter : callerFilter?.smartFilter,
                        context     : options?.context,
                        traceID     : options?.traceID
                    });

                throw conflictErr;
            }
        }

        const duration = Date.now() - start;

        this._invalidateCache([ id ], res.matchedCount > 0 );

        const documentAfter = effectiveOptions?.documentAfter ? await this.#fetchSubdocSnapshot( id, dbeId, access, method, effectiveOptions, includeDeleted ) : undefined;

        await this._runAfterHook( 'afterUpdate',
            {
                operation     : 'update',
                method,
                id,
                filter        : callerFilter?.filter ?? match,
                update        : validatedUpdate as Document,
                matchedCount  : res.matchedCount,
                modifiedCount : res.modifiedCount,
                documentBefore,
                documentAfter,
                context       : options?.context,
                traceID       : options?.traceID,
                session
            }, pendingAfterCommit );

        this._emitMutation( method, duration,
            {
                matchedCount  : res.matchedCount,
                modifiedCount : res.modifiedCount,
                ids           : [ id ],
                filter        : callerFilter?.filter,
                smartFilter   : callerFilter?.smartFilter,
                context       : options?.context,
                traceID       : options?.traceID
            });

        if( flowGet( 'log' ))
        {
            LOG({ res });
        }

        return {
            matchedRootCount  : res.matchedCount,
            modifiedRootCount : res.modifiedCount,
            ...( options?.documentBefore ? { documentBefore } : {}),
            ...( options?.documentAfter ? { documentAfter } : {})
        };
    }

    async #fetchSubdocSnapshot(
        id: DBE['id'] | DTO['id'],
        dbeId: DBE['id'],
        access: { denied : boolean, filter? : Filter<any> },
        method: 'update' | 'updateOne' | 'upsert' | 'restore' | 'findOneAndUpdate' | 'findOneAndDelete',
        options?: ModelUpdateOptions,
        includeDeleted: boolean = false
    ): Promise<DBE | undefined>
    {
        const { projection } = this.converters.dbe;
        let pipeline = await this.pipeline(
            {
                filter            : { id : dbeId } as any,
                projection,
                access            : options?.access,
                includeDeleted,
                [RESOLVED_ACCESS] : access,
                [INCLUDE_DELETED] : includeDeleted
            } as any, 'dbe' as any, 'get' );

        pipeline = this._optimizePipeline( pipeline );

        const start = Date.now();
        let docs: DBE[];

        try
        {
            docs = await this.collection.aggregate(
                pipeline,
                this._buildAggregateOptions({ session : options?.session })
            ).toArray() as DBE[];
        }
        catch( e )
        {
            this._emitError( e, method, Date.now() - start, () => (
                {
                    filter  : { id : dbeId },
                    query   : { ids : [ id ], access : options?.access },
                    context : options?.context,
                    traceID : options?.traceID
                }));

            throw e;
        }

        const duration = Date.now() - start;
        const convStart = Date.now();
        const converted = docs[0] ? await this._converters.convert( docs[0], 'dbe' ) as DBE : undefined;
        const converterDuration = Date.now() - convStart;

        this._emitQuery( 'get', pipeline, duration, () => (
            {
                converterDuration,
                resultCount     : docs.length,
                conversion      : 'dbe',
                internal        : true,
                parentOperation : method,
                query           : { ids : [ id ], access : options?.access },
                context         : options?.context,
                traceID         : options?.traceID
            }), { internal : true, parentOperation : method });

        return converted || undefined;
    }

    async #findMatchingSubdocIds(
        findOptions: PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        accessFilter?: Filter<any>,
        limit?: number,
        parentOperation: ModelMutationOperation = 'updateMany',
        sort?: PropertyModelListOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>>['sort']
    ): Promise<Array<DBE['id']>>
    {
        const combinedFilter: PropertyModelFilter<RootDBE, DBE> = accessFilter
            ? ( Object.keys( findOptions.filter ?? {}).length > 0
                ? { $and : [ findOptions.filter, accessFilter ] } as any
                : accessFilter )
            : ( findOptions.filter ?? {} as PropertyModelFilter<RootDBE, DBE> );

        let pipeline = await this.pipeline(
            {
                filter            : combinedFilter,
                smartFilter       : findOptions.smartFilter as any,
                projection        : { id : 1 },
                ...( sort ? { sort } : {}),
                limit,
                access            : findOptions.access,
                includeDeleted    : findOptions.includeDeleted,
                [RESOLVED_ACCESS] : { denied : false, filter : undefined },
                [INCLUDE_DELETED] : findOptions.includeDeleted
            } as any, 'dbe' as any, 'find' );

        pipeline = this._optimizePipeline( pipeline );

        const preStart = Date.now();
        let docs: Array<{ id : DBE['id'] }>;

        try
        {
            docs = await this.collection.aggregate(
                pipeline,
                this._buildAggregateOptions( findOptions )
            ).toArray() as Array<{ id : DBE['id'] }>;
        }
        catch( e )
        {
            this._emitError( e, parentOperation, Date.now() - preStart,
                {
                    filter      : findOptions.filter,
                    smartFilter : findOptions.smartFilter as Record<string, unknown>,
                    query :
                {
                    filter      : findOptions.filter,
                    smartFilter : findOptions.smartFilter as Record<string, unknown>,
                    limit,
                    access      : findOptions.access
                },
                    context : findOptions.context,
                    traceID : findOptions.traceID
                });

            throw e;
        }

        const preDuration = Date.now() - preStart;

        this._emitQuery( 'aggregate', pipeline, preDuration, () => (
            {
                resultCount : docs.length,
                internal    : true,
                parentOperation,
                query :
            {
                filter      : findOptions.filter,
                smartFilter : findOptions.smartFilter as Record<string, unknown>,
                limit,
                access      : findOptions.access
            },
                context : findOptions.context,
                traceID : findOptions.traceID
            }), { internal : true, parentOperation });

        return docs.map( d => d.id ).filter( id => id !== undefined );
    }

    async #resolveBatchTargetIds(
        idsOrFilter: DBE['id'][] | DTO['id'][] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        findOptions: PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>> | undefined,
        accessFilter?: Filter<any>,
        parentOperation: ModelMutationOperation = 'updateMany',
        options?: { access? : string | false, context? : Record<string, unknown>, traceID? : string, session? : ModelUpdateOptions['session'], includeDeleted? : boolean },
        extraSubdocFilter?: Document
    ): Promise<{ dbeIds : Array<DBE['id']>, cacheIdsToInvalidate : Array<DBE['id'] | DTO['id'] | string> | null }>
    {
        const includeDeleted = Boolean( options?.includeDeleted || findOptions?.includeDeleted );
        const hasSubdocAccess = this.#hasEffectiveSubdocAccessFilter( accessFilter, includeDeleted ) || Boolean( extraSubdocFilter );

        if( Array.isArray( idsOrFilter ))
        {
            const dbeIds = idsOrFilter.map( id => this.dbeID( id ));

            if( hasSubdocAccess && idsOrFilter.length > 0 )
            {
                const filterObj = extraSubdocFilter
                    ? { $and : [{ id : { $in : dbeIds } }, extraSubdocFilter ] }
                    : { id : { $in : dbeIds } };
                const matchedDbeIds = await this.#findMatchingSubdocIds(
                    {
                        filter  : filterObj as any,
                        access  : options?.access,
                        context : options?.context,
                        traceID : options?.traceID,
                        session : options?.session,
                        includeDeleted
                    },
                    accessFilter,
                    undefined,
                    parentOperation
                );

                return { dbeIds : matchedDbeIds, cacheIdsToInvalidate : idsOrFilter };
            }

            return { dbeIds, cacheIdsToInvalidate : idsOrFilter };
        }

        const rawExtracted = extractTargetIdsFromFilter( idsOrFilter, 'id', id => id );
        const extractedCacheIds = rawExtracted.map( id => String( this.dtoID( id )));
        const filterKeys = Object.keys( findOptions!.filter ?? {});
        const isOnlyIdFilter = Boolean( rawExtracted.length > 0 && !findOptions!.smartFilter && filterKeys.every( k => k === 'id' ));

        if( isOnlyIdFilter && !hasSubdocAccess )
        {
            return {
                cacheIdsToInvalidate : extractedCacheIds,
                dbeIds               : rawExtracted.map( id => this.dbeID( id ))
            };
        }

        const effectiveFindOptions: PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>> = extraSubdocFilter
            ? {
                ...findOptions!,
                includeDeleted,
                filter : findOptions!.filter && Object.keys( findOptions!.filter ).length > 0
                    ? ({ $and : [ findOptions!.filter, extraSubdocFilter ] } as any )
                    : ( extraSubdocFilter as any )
            }
            : { ...findOptions!, includeDeleted };

        const matchedDbeIds = await this.#findMatchingSubdocIds( effectiveFindOptions, accessFilter, undefined, parentOperation );

        return {
            cacheIdsToInvalidate : extractedCacheIds.length > 0 ? extractedCacheIds : matchedDbeIds,
            dbeIds               : matchedDbeIds
        };
    }

    async updateOne(
        match: PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        update: Partial<DBE> | UpdateFilter<DBE>,
        options?: ModelUpdateOptions
    ): Promise<PropertyModelUpdateResponse<DBE> & { matchedCount : number, modifiedCount : number }>
    {
        return this.runOperation( async() =>
        {
            const findOptions = normalizeFindMatch<PropertyModelFilter<RootDBE, DBE>>( match, options );
            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'updateOne', access : findOptions.access });

            if( access.denied ){ return attachPropertyUpdateMetadata<DBE>({ matchedCount : 0, modifiedCount : 0 }) }

            const rawTargetIds = extractTargetIdsFromFilter( match, 'id', id => id );
            const cacheIds = rawTargetIds.map( id => String( this.dtoID( id )));
            const filterKeys = Object.keys( findOptions.filter ?? {});
            const isDirectSingleId = Boolean(
                rawTargetIds.length === 1
                && !findOptions.smartFilter
                && !this.#hasEffectiveSubdocAccessFilter( access.filter, false )
                && filterKeys.length === 1
                && filterKeys[0] === 'id'
            );

            let targetId: DTO['id'] | DBE['id'] | undefined = isDirectSingleId ? rawTargetIds[0] : undefined;

            if( targetId === undefined )
            {
                const matchedIds = await this.#findMatchingSubdocIds( findOptions, access.filter, 1, 'updateOne' );
                targetId = matchedIds[0];
            }

            if( targetId === undefined )
            {
                if( cacheIds.length > 0 )
                {
                    this._invalidateCache( cacheIds, false );
                }

                this._emitMutation( 'updateOne', 0,
                    {
                        matchedCount  : 0,
                        modifiedCount : 0,
                        ids           : cacheIds.length > 0 ? cacheIds : undefined,
                        filter        : findOptions.filter,
                        smartFilter   : findOptions.smartFilter as Record<string, unknown>,
                        context       : findOptions.context,
                        traceID       : findOptions.traceID
                    });

                return attachPropertyUpdateMetadata<DBE>({ matchedCount : 0, modifiedCount : 0 });
            }

            const res = await this.#updateById(
                targetId,
                update,
                { ...options, access : findOptions.access, context : findOptions.context, traceID : findOptions.traceID, session : findOptions.session },
                access,
                !isDirectSingleId,
                'updateOne',
                { filter : findOptions.filter, smartFilter : findOptions.smartFilter as Record<string, unknown> | undefined }
            );

            const targetDtoId = String( this.dtoID( targetId ));
            const extraIds = cacheIds.filter( id => String( id ) !== targetDtoId );

            if( extraIds.length > 0 )
            {
                this._invalidateCache( extraIds, false );
            }

            return attachPropertyUpdateMetadata<DBE>(
                {
                    matchedCount   : res.matchedRootCount,
                    modifiedCount  : res.modifiedRootCount,
                    documentBefore : res.documentBefore,
                    documentAfter  : res.documentAfter
                });
        });
    }

    async upsert(
        parentID: any,
        filter: PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        update: Partial<DBE> | UpdateFilter<DBE>,
        options?: ModelUpsertOptions
    ): Promise<PropertyModelUpsertResponse<DBE, DTO['id']>>;
    async upsert(
        filter: PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        update: Partial<DBE> | UpdateFilter<DBE>,
        options?: ModelUpsertOptions & { parentID? : any }
    ): Promise<PropertyModelUpsertResponse<DBE, DTO['id']>>;
    async upsert(
        parentIdOrFilter: any,
        filterOrUpdate: any,
        updateOrOptions?: any,
        maybeOptions?: ModelUpsertOptions
    ): Promise<PropertyModelUpsertResponse<DBE, DTO['id']>>
    {
        return this.runOperation( async() =>
        {
            const hasExplicitParent = maybeOptions !== undefined
                || ( updateOrOptions !== undefined && ( typeof parentIdOrFilter !== 'object' || parentIdOrFilter === null || isLibraryObjectId( parentIdOrFilter ) || isForeignObjectIdLike( parentIdOrFilter )));
            const parentID = hasExplicitParent ? parentIdOrFilter : updateOrOptions?.parentID;
            const rawMatch = hasExplicitParent ? filterOrUpdate : parentIdOrFilter;
            const update = hasExplicitParent ? updateOrOptions : filterOrUpdate;
            const options = ( hasExplicitParent ? maybeOptions : updateOrOptions ) as ModelUpsertOptions | undefined;

            const findOptions = normalizeFindMatch<PropertyModelFilter<RootDBE, DBE>>( rawMatch, options );
            const directParentPrefix = this.#paths.slice( 0, -1 ).map( p => p.path ).join( '.' );
            const parentFilterKey = directParentPrefix ? `_root.${directParentPrefix}.id` : '_root._id';
            const parentModel = this._models[GET_PARENT]( this.collection.collectionName, this.#prefix, this.#dbName );
            const convertedParentId = parentID !== undefined
                ? ( parentModel && ( !directParentPrefix || ( parentModel as any )._prefix === directParentPrefix )
                    ? parentModel.dbeID( parentID )
                    : parentID )
                : undefined;
            const scopedFilter = convertedParentId !== undefined
                ? { ...( findOptions.filter ?? {}), [parentFilterKey] : convertedParentId } as any
                : findOptions.filter;

            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'upsert', access : findOptions.access });
            const inherited = await this.#resolveInheritedRootFilter( 'update', 'upsert', findOptions.access, false );

            if( access.denied || inherited.denied )
            {
                return {
                    id                : undefined,
                    matchedRootCount  : 0,
                    modifiedRootCount : 0,
                    matchedCount      : 0,
                    modifiedCount     : 0,
                    upsertedCount     : 0,
                    upserted          : false,
                    created           : false
                };
            }

            const matchedIds = await this.#findMatchingSubdocIds(
                { ...findOptions, filter : scopedFilter },
                access.filter,
                1,
                'upsert'
            );

            if( matchedIds.length > 0 )
            {
                const targetId = matchedIds[0];
                const dtoId = this.dtoID( targetId );
                const res = await this.#updateById(
                    targetId,
                    update,
                    { ...options, access : findOptions.access, context : findOptions.context, traceID : findOptions.traceID, session : findOptions.session },
                    access,
                    true,
                    'upsert',
                    { filter : scopedFilter, smartFilter : findOptions.smartFilter as Record<string, unknown> | undefined }
                );

                return {
                    id                : dtoId,
                    matchedRootCount  : res.matchedRootCount,
                    modifiedRootCount : res.modifiedRootCount,
                    matchedCount      : res.matchedRootCount,
                    modifiedCount     : res.modifiedRootCount,
                    upsertedCount     : 0,
                    upserted          : false,
                    created           : false,
                    documentBefore    : res.documentBefore,
                    documentAfter     : res.documentAfter
                };
            }

            const targetParentId = parentID ?? ( findOptions.filter as any )?.[parentFilterKey] ?? ( findOptions.filter as any )?.['_root._id'];

            if( targetParentId === undefined ){ throw new ModelError( 'MODEL_PARENT_NOT_FOUND', this, 'Parent document ID is required when upserting a new PropertyModel subdocument' ) }

            const assignInsertField = ( target: Record<string, any>, key: string, val: unknown ) =>
            {
                if( key.includes( '.' ))
                {
                    objectSet( target, key.split( '.' ), val );
                }
                else
                {
                    target[key] = val;
                }
            };

            const baseDoc: Record<string, any> = {};

            for( const [ k, v ] of Object.entries( findOptions.filter ?? {}))
            {
                if( !k.startsWith( '$' ) && !k.startsWith( '_root' ) && ( typeof v !== 'object' || v === null || !( Object.keys( v ).some( ok => ok.startsWith( '$' )))))
                {
                    assignInsertField( baseDoc, k, v );
                }
            }

            const updateObj = update as Record<string, any>;

            if( updateObj && typeof updateObj === 'object' )
            {
                if( updateObj.$set && typeof updateObj.$set === 'object' )
                {
                    for( const [ k, v ] of Object.entries( updateObj.$set ))
                    {
                        assignInsertField( baseDoc, k, v );
                    }
                }

                if( updateObj.$setOnInsert && typeof updateObj.$setOnInsert === 'object' )
                {
                    for( const [ k, v ] of Object.entries( updateObj.$setOnInsert ))
                    {
                        if( baseDoc[k] === undefined )
                        {
                            assignInsertField( baseDoc, k, v );
                        }
                    }
                }

                if( updateObj.$inc && typeof updateObj.$inc === 'object' )
                {
                    for( const [ k, v ] of Object.entries( updateObj.$inc ))
                    {
                        if( typeof v === 'number' )
                        {
                            const prev = baseDoc[k];

                            assignInsertField( baseDoc, k, typeof prev === 'number' ? prev + v : v );
                        }
                    }
                }

                for( const [ k, v ] of Object.entries( updateObj ))
                {
                    if( !k.startsWith( '$' ))
                    {
                        assignInsertField( baseDoc, k, v );
                    }
                }
            }

            const explicitId = ( options?.id !== undefined ? this.dtoID( options.id ) : undefined )
                ?? ( baseDoc.id !== undefined ? this.dtoID( baseDoc.id ) : undefined );
            const createdId = await this.create( targetParentId, baseDoc as Omit<DBE, 'id'>, explicitId,
                {
                    access  : findOptions.access,
                    context : findOptions.context,
                    traceID : findOptions.traceID,
                    session : findOptions.session
                });

            const documentAfter = options?.documentAfter
                ? await this.#fetchSubdocSnapshot(
                    createdId,
                    this.dbeID( createdId ),
                    access,
                    'upsert',
                    {
                        ...options,
                        access  : findOptions.access,
                        context : findOptions.context,
                        traceID : findOptions.traceID,
                        session : findOptions.session
                    }
                )
                : undefined;

            return {
                id                : createdId,
                matchedRootCount  : 0,
                modifiedRootCount : 1,
                matchedCount      : 0,
                modifiedCount     : 0,
                upsertedCount     : 1,
                upsertedId        : createdId,
                upserted          : true,
                created           : true,
                documentAfter
            };
        });
    }

    async updateMany(
        idsOrFilter: DBE['id'][] | DTO['id'][] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        update: Partial<DBE> | UpdateFilter<DBE>,
        options?: ModelUpdateOptions
    ): Promise<PropertyModelUpdateResponse<DBE>>
    {
        return this.runOperation( async() =>
        {
            const path = `${this.#prefix}.id`;
            const findOptions = !Array.isArray( idsOrFilter ) ? normalizeFindMatch<PropertyModelFilter<RootDBE, DBE>>( idsOrFilter, options ) : undefined;
            const { access: effectiveAccess, context: effectiveContext, traceID: effectiveTraceID, session: effectiveSession } = findOptions ?? options ?? {};

            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'updateMany', access : effectiveAccess });
            const inherited = await this.#resolveInheritedRootFilter( 'update', 'updateMany', effectiveAccess, false );

            if( access.denied || inherited.denied ){ return { matchedRootCount : 0, modifiedRootCount : 0 } }

            const versionField = this._versioning?.field ?? 'version';
            const versionExtraFilter = options?.expectedVersion !== undefined
                ? { [versionField] : options.expectedVersion }
                : undefined;

            const { dbeIds, cacheIdsToInvalidate } = await this.#resolveBatchTargetIds(
                idsOrFilter,
                findOptions,
                access.filter,
                'updateMany',
                options,
                versionExtraFilter
            );

            if( Array.isArray( idsOrFilter ) && options?.expectedVersion !== undefined && dbeIds.length > 0 && dbeIds.length < idsOrFilter.length )
            {
                const matchedSet = new Set( dbeIds.map( x => String( this.dtoID( x ))));
                const missingDbeIds = idsOrFilter
                    .filter( x => !matchedSet.has( String( this.dtoID( x ))))
                    .map( x => this.dbeID( x ));

                if( missingDbeIds.length > 0 && await this.#subdocExistsWithoutVersion( missingDbeIds, false, effectiveSession, { accessFilter : access.filter, inheritedRootFilter : inherited.rootFilter }))
                {
                    const conflictErr = new ModelVersionConflictError( this, missingDbeIds[0], options.expectedVersion );

                    this._emitError( conflictErr, 'updateMany', 0,
                        {
                            filter      : findOptions?.filter,
                            smartFilter : findOptions?.smartFilter as Record<string, unknown>,
                            context     : effectiveContext,
                            traceID     : effectiveTraceID
                        });

                    throw conflictErr;
                }
            }

            if( dbeIds.length === 0 )
            {
                if( cacheIdsToInvalidate && cacheIdsToInvalidate.length > 0 )
                {
                    this._invalidateCache( cacheIdsToInvalidate, false );
                }

                if( options?.expectedVersion !== undefined )
                {
                    const checkIds = Array.isArray( idsOrFilter )
                        ? idsOrFilter.map( x => this.dbeID( x ))
                        : ( cacheIdsToInvalidate ?? []).map( x => this.dbeID( x as any ));
                    const existsWithoutVer = checkIds.length > 0
                        ? await this.#subdocExistsWithoutVersion( checkIds, false, effectiveSession, { accessFilter : access.filter, inheritedRootFilter : inherited.rootFilter, callerFilter : findOptions?.filter })
                        : ( findOptions ? ( await this.#findMatchingSubdocIds( findOptions, access.filter, 1, 'updateMany' )).length > 0 : false );

                    if( existsWithoutVer )
                    {
                        const conflictErr = new ModelVersionConflictError( this, cacheIdsToInvalidate?.[0], options.expectedVersion );

                        this._emitError( conflictErr, 'updateMany', 0,
                            {
                                filter      : findOptions?.filter,
                                smartFilter : findOptions?.smartFilter as Record<string, unknown>,
                                context     : effectiveContext,
                                traceID     : effectiveTraceID
                            });

                        throw conflictErr;
                    }
                }

                this._emitMutation( 'updateMany', 0,
                    {
                        matchedCount  : 0,
                        modifiedCount : 0,
                        ids           : cacheIdsToInvalidate ?? undefined,
                        filter        : findOptions?.filter,
                        smartFilter   : findOptions?.smartFilter as Record<string, unknown>,
                        context       : effectiveContext,
                        traceID       : effectiveTraceID
                    });

                return { matchedRootCount : 0, modifiedRootCount : 0 };
            }

            const start = Date.now();
            const session = this._resolveSession( effectiveSession );
            const pendingAfterCommit: Array<() => void | Promise<void>> = [];
            const hookedUpdate = await this._runBeforeHook( 'beforeUpdate',
                {
                    operation : 'update',
                    method    : 'updateMany',
                    ids       : cacheIdsToInvalidate ?? dbeIds,
                    filter    : findOptions?.filter,
                    update    : update as Record<string, any>,
                    context   : effectiveContext,
                    traceID   : effectiveTraceID,
                    session
                }, pendingAfterCommit );

            const validatedUpdate = this._applyUpdateVersioning(
                this._applyUpdateTimestamps(
                    await this._validateWrite(
                        hookedUpdate,
                        { operation : 'update', method : 'updateMany', ids : cacheIdsToInvalidate ?? dbeIds, filter : findOptions?.filter },
                        start,
                        { ...options, context : effectiveContext, traceID : effectiveTraceID },
                        findOptions?.filter,
                        findOptions?.smartFilter as Record<string, unknown>
                    ) as Record<string, any>
                )
            );

            const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, { $in : dbeIds }, versionExtraFilter );
            const operations = addPrefixToUpdate<RootDBE, DBE>( validatedUpdate, updatePrefix );
            const updateOptions: UpdateOptions = arrayFilters ? { arrayFilters } : {};
            const isLeafArray = Boolean( this.#paths[this.#paths.length - 1]?.array );
            const baseMatch: Filter<RootDBE> = ( options?.expectedVersion !== undefined && !isLeafArray )
                ? { [path] : { $in : dbeIds }, [`${this.#prefix}.${versionField}`] : options.expectedVersion } as unknown as Filter<RootDBE>
                : { [path] : { $in : dbeIds } } as Filter<RootDBE>;

            const match: Filter<RootDBE> = combineMongoFilters<RootDBE>(
                baseMatch,
                access.filter ? addPrefixToFilter( access.filter as any, this.#prefix ) as Filter<RootDBE> : undefined,
                inherited.rootFilter
            ) ?? baseMatch;

            if( flowGet( 'log' ))
            {
                LOG({ match, operations, options : updateOptions });
            }

            let res: { matchedCount : number, modifiedCount : number };

            try
            {
                res = await this.collection.updateMany(
                    resolveBSONObject( match ) as Filter<RootDBE>,
                    toUpdateOperations( operations ),
                    this._withWriteCollation( resolveBSONObject( updateOptions ), { collation : ( findOptions as any )?.collation ?? options?.collation, session : effectiveSession }, false )
                );
            }
            catch( e )
            {
                this._emitError( e, 'updateMany', Date.now() - start,
                    {
                        filter      : findOptions?.filter ?? match,
                        smartFilter : findOptions?.smartFilter as Record<string, unknown>,
                        context     : effectiveContext,
                        traceID     : effectiveTraceID
                    });

                throw e;
            }

            if( cacheIdsToInvalidate && cacheIdsToInvalidate.length > 0 )
            {
                this._invalidateCache( cacheIdsToInvalidate, res.matchedCount > 0 );
            }

            await this._runAfterHook( 'afterUpdate',
                {
                    operation     : 'update',
                    method        : 'updateMany',
                    ids           : cacheIdsToInvalidate ?? dbeIds,
                    filter        : findOptions?.filter ?? match,
                    update        : validatedUpdate as Document,
                    matchedCount  : res.matchedCount,
                    modifiedCount : res.modifiedCount,
                    context       : effectiveContext,
                    traceID       : effectiveTraceID,
                    session
                }, pendingAfterCommit );

            this._emitMutation( 'updateMany', Date.now() - start,
                {
                    matchedCount  : res.matchedCount,
                    modifiedCount : res.modifiedCount,
                    ids           : cacheIdsToInvalidate ?? undefined,
                    filter        : findOptions?.filter,
                    smartFilter   : findOptions?.smartFilter as Record<string, unknown>,
                    context       : effectiveContext,
                    traceID       : effectiveTraceID
                });

            if( flowGet( 'log' ))
            {
                LOG({ res });
            }

            return { matchedRootCount : res.matchedCount, modifiedRootCount : res.modifiedCount };
        });
    }

    async findOneAndUpdate<K extends keyof Extensions['converters'] = 'dto'>(
        idOrFilter: DTO['id'] | DBE['id'] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        update: Partial<DBE> | UpdateFilter<DBE>,
        options?: ( ModelFindOneAndUpdateOptions<K> & { parentID? : any }) | K
    ): Promise<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>
    {
        return this.runOperation( async(): Promise<any> =>
        {
            const opts: ModelFindOneAndUpdateOptions<K> & { parentID? : any } = options !== undefined && ( typeof options !== 'object' || options === null )
                ? { as : options as K }
                : ( options ?? {});
            const conversion = ( opts.as ?? 'dto' ) as K;
            const returnDocument = opts.returnDocument ?? 'after';
            const isPrimitiveId = typeof idOrFilter === 'string'
                || typeof idOrFilter === 'number'
                || isLibraryObjectId( idOrFilter )
                || isForeignObjectIdLike( idOrFilter );

            const findOptions: PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>> = isPrimitiveId
                ? {
                    filter         : { id : this.dbeID( idOrFilter as any ) } as any,
                    access         : opts.access,
                    context        : opts.context,
                    traceID        : opts.traceID,
                    session        : opts.session,
                    includeDeleted : opts.includeDeleted
                }
                : normalizeFindMatch<PropertyModelFilter<RootDBE, DBE>>( idOrFilter as any, opts );

            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'findOneAndUpdate', access : findOptions.access });
            const inherited = await this.#resolveInheritedRootFilter( 'update', 'findOneAndUpdate', findOptions.access, Boolean( opts.includeDeleted ));

            if( access.denied || inherited.denied ){ return null }

            const versionField = this._versioning?.field ?? 'version';
            const versionedFindOptions: PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>> = opts.expectedVersion !== undefined
                ? {
                    ...findOptions,
                    filter : findOptions.filter && Object.keys( findOptions.filter ).length > 0
                        ? ({ $and : [ findOptions.filter, { [versionField] : opts.expectedVersion } ] } as any )
                        : ({ [versionField] : opts.expectedVersion } as any )
                }
                : findOptions;

            const matchedIds = await this.#findMatchingSubdocIds(
                versionedFindOptions,
                access.filter,
                1,
                'findOneAndUpdate',
                opts.sort as any
            );

            if( matchedIds.length === 0 )
            {
                if( opts.expectedVersion !== undefined )
                {
                    const shouldThrowConflict = !this._versioning
                        ? true
                        : ( isPrimitiveId
                            ? await this.#subdocExistsWithoutVersion([ this.dbeID( idOrFilter as any ) ], Boolean( findOptions.includeDeleted || opts.includeDeleted ), opts.session, { accessFilter : access.filter, inheritedRootFilter : inherited.rootFilter })
                            : ( await this.#findMatchingSubdocIds( findOptions, access.filter, 1, 'findOneAndUpdate' )).length > 0 );

                    if( shouldThrowConflict )
                    {
                        const conflictErr = new ModelVersionConflictError( this, isPrimitiveId ? idOrFilter : undefined, opts.expectedVersion );

                        this._emitError( conflictErr, 'findOneAndUpdate', 0,
                            {
                                filter      : findOptions.filter,
                                smartFilter : findOptions.smartFilter as Record<string, unknown>,
                                context     : findOptions.context,
                                traceID     : findOptions.traceID
                            });

                        throw conflictErr;
                    }
                }

                if( !opts.upsert ){ return null }

                const directParentPrefix = this.#paths.slice( 0, -1 ).map( p => p.path ).join( '.' );
                const parentFilterKey = directParentPrefix ? `_root.${directParentPrefix}.id` : '_root._id';
                const parentID = opts.parentID ?? ( findOptions.filter as any )?.[parentFilterKey] ?? ( findOptions.filter as any )?.['_root._id'];
                const upserted = await this.upsert(
                    parentID,
                    findOptions,
                    update,
                    {
                        access        : findOptions.access,
                        context       : findOptions.context,
                        traceID       : findOptions.traceID,
                        session       : findOptions.session,
                        documentAfter : returnDocument === 'after'
                    }
                );

                if( returnDocument === 'before' || !upserted.documentAfter ){ return null }

                const convertedUpsert = await this._converters.convert( upserted.documentAfter, conversion ) as Awaited<ReturnType<Extensions['converters'][K]['converter']>>;

                if( convertedUpsert && opts.populate )
                {
                    await this._hydrateRelations([ convertedUpsert ], opts.populate, { ...findOptions, includeDeleted : opts.includeDeleted });
                }

                return convertedUpsert;
            }

            const targetId = matchedIds[0];
            const res = await this.#updateById(
                targetId,
                update,
                {
                    ...opts,
                    access         : findOptions.access,
                    context        : findOptions.context,
                    traceID        : findOptions.traceID,
                    session        : findOptions.session,
                    documentBefore : returnDocument === 'before',
                    documentAfter  : returnDocument === 'after'
                },
                access,
                true,
                'findOneAndUpdate',
                { filter : findOptions.filter, smartFilter : findOptions.smartFilter as Record<string, unknown> | undefined },
                Boolean( findOptions.includeDeleted || opts.includeDeleted )
            );

            const rawDoc = returnDocument === 'before' ? res.documentBefore : res.documentAfter;

            if( !rawDoc ){ return null }

            const converted = await this._converters.convert( rawDoc, conversion ) as Awaited<ReturnType<Extensions['converters'][K]['converter']>>;

            if( converted && opts.populate )
            {
                await this._hydrateRelations([ converted ], opts.populate, { ...findOptions, includeDeleted : Boolean( findOptions.includeDeleted || opts.includeDeleted ) });
            }

            return converted;
        });
    }

    async findOneAndDelete<K extends keyof Extensions['converters'] = 'dto'>(
        idOrFilter: DTO['id'] | DBE['id'] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        options?: ModelFindOneAndDeleteOptions<K> | K
    ): Promise<Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null>
    {
        return this.runOperation( async(): Promise<any> =>
        {
            const opts: ModelFindOneAndDeleteOptions<K> = options !== undefined && ( typeof options !== 'object' || options === null )
                ? { as : options as K }
                : ( options ?? {});
            const conversion = ( opts.as ?? 'dto' ) as K;
            const includeDeleted = Boolean( opts.includeDeleted || opts.hard );
            const isPrimitiveId = typeof idOrFilter === 'string'
                || typeof idOrFilter === 'number'
                || isLibraryObjectId( idOrFilter )
                || isForeignObjectIdLike( idOrFilter );

            const findOptions: PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>> = isPrimitiveId
                ? {
                    filter  : { id : this.dbeID( idOrFilter as any ) } as any,
                    access  : opts.access,
                    context : opts.context,
                    traceID : opts.traceID,
                    session : opts.session,
                    includeDeleted
                }
                : { ...normalizeFindMatch<PropertyModelFilter<RootDBE, DBE>>( idOrFilter as any, opts ), includeDeleted };

            const access = await this._access.resolveOrDeny({ operation : 'delete', method : 'findOneAndDelete', access : findOptions.access });
            const inherited = await this.#resolveInheritedRootFilter( 'delete', 'findOneAndDelete', findOptions.access, includeDeleted );

            if( access.denied || inherited.denied ){ return null }

            const matchedIds = await this.#findMatchingSubdocIds(
                findOptions,
                access.filter,
                1,
                'findOneAndDelete',
                opts.sort as any
            );

            if( matchedIds.length === 0 ){ return null }

            const targetId = matchedIds[0];
            const rawDoc = await this.#fetchSubdocSnapshot(
                targetId,
                this.dbeID( targetId ),
                access,
                'findOneAndDelete',
                findOptions,
                includeDeleted
            );

            let converted: Awaited<ReturnType<Extensions['converters'][K]['converter']>> | null = null;

            if( rawDoc )
            {
                converted = await this._converters.convert( rawDoc, conversion ) as Awaited<ReturnType<Extensions['converters'][K]['converter']>>;

                if( converted && opts.populate )
                {
                    await this._hydrateRelations([ converted ], opts.populate, { ...findOptions, includeDeleted });
                }
            }

            const deleted = await this.#executeDeleteById(
                targetId,
                {
                    ...opts,
                    access  : findOptions.access,
                    context : findOptions.context,
                    traceID : findOptions.traceID,
                    session : findOptions.session
                },
                'findOneAndDelete'
            );

            return deleted ? converted : null;
        });
    }

    async delete( id: DTO['id'] | DBE['id'], options?: ModelDeleteOptions ): Promise<boolean>
    {
        return this.#executeDeleteById( id, options, options?.hard ? 'hardDelete' : 'delete' );
    }

    async hardDelete( id: DTO['id'] | DBE['id'], options?: Omit<ModelDeleteOptions, 'hard'> ): Promise<boolean>
    {
        return this.#executeDeleteById( id, { ...options, hard : true }, 'hardDelete' );
    }

    async #executeDeleteById(
        id: DTO['id'] | DBE['id'],
        options: ModelDeleteOptions | undefined,
        method: 'delete' | 'hardDelete' | 'findOneAndDelete'
    ): Promise<boolean>
    {
        return this.runOperation( async() =>
        {
            const access = await this._access.resolveOrDeny({ operation : 'delete', method, access : options?.access });
            const isSoft = Boolean( this._softDelete && !options?.hard );
            const inherited = await this.#resolveInheritedRootFilter( 'delete', method, options?.access, Boolean( options?.hard ));

            if( access.denied || inherited.denied ){ return false }

            const dbeId = this.dbeID( id );

            if( this.#hasEffectiveSubdocAccessFilter( access.filter, Boolean( options?.hard )))
            {
                const matchedIds = await this.#findMatchingSubdocIds(
                    {
                        filter         : { id : dbeId } as any,
                        access         : options?.access,
                        context        : options?.context,
                        traceID        : options?.traceID,
                        session        : options?.session,
                        includeDeleted : Boolean( options?.hard )
                    },
                    access.filter,
                    1,
                    method
                );

                if( matchedIds.length === 0 )
                {
                    this._invalidateCache([ id ], false );
                    this._emitMutation( method, 0,
                        {
                            matchedCount  : 0,
                            modifiedCount : 0,
                            deletedCount  : 0,
                            ids           : [ id ],
                            context       : options?.context,
                            traceID       : options?.traceID
                        });

                    return false;
                }
            }

            const path = `${this.#prefix}.id`;
            const baseMatch: Filter<RootDBE> = { [path] : dbeId } as Filter<RootDBE>;
            const match: Filter<RootDBE> = combineMongoFilters<RootDBE>(
                baseMatch,
                access.filter ? addPrefixToFilter( access.filter as any, this.#prefix ) as Filter<RootDBE> : undefined,
                inherited.rootFilter
            ) ?? baseMatch;

            const start = Date.now();
            const session = this._resolveSession( options?.session );
            const pendingAfterCommit: Array<() => void | Promise<void>> = [];

            await this._runBeforeHook( 'beforeDelete',
                {
                    operation : 'delete',
                    method,
                    id,
                    filter    : match,
                    context   : options?.context,
                    traceID   : options?.traceID,
                    session
                }, pendingAfterCommit );

            let res: { matchedCount : number, modifiedCount : number };

            try
            {
                if( isSoft )
                {
                    const softUpdate = buildSoftDeleteUpdate( this._softDelete!, this._timestamps );
                    const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, dbeId );
                    const operations = addPrefixToUpdate<RootDBE, DBE>( softUpdate as any, updatePrefix );
                    const updateOptions: UpdateOptions = arrayFilters ? { arrayFilters } : {};

                    res = await this.collection.updateOne(
                        resolveBSONObject( match ) as Filter<RootDBE>,
                        toUpdateOperations( operations ),
                        this._withWriteCollation( resolveBSONObject( updateOptions ), options, false )
                    );
                }
                else
                {
                    const { operations, updateOptions } = buildPropertyDeleteOperation<RootDBE>( this.#paths, dbeId );

                    res = await this.collection.updateOne(
                        resolveBSONObject( match ) as Filter<RootDBE>,
                        resolveBSONObject( operations ) as UpdateFilter<RootDBE>,
                        this._withWriteCollation( resolveBSONObject( updateOptions ), options, false )
                    );
                }
            }
            catch( e )
            {
                this._emitError( e, method, Date.now() - start,
                    {
                        filter  : match,
                        context : options?.context,
                        traceID : options?.traceID
                    });

                throw e;
            }

            const deletedCount = res.modifiedCount ?? res.matchedCount ?? 0;

            this._invalidateCache([ id ], deletedCount > 0 );
            await this._runAfterHook( 'afterDelete',
                {
                    operation : 'delete',
                    method,
                    id,
                    filter    : match,
                    deletedCount,
                    context   : options?.context,
                    traceID   : options?.traceID,
                    session
                }, pendingAfterCommit );
            this._emitMutation( method, Date.now() - start,
                {
                    matchedCount  : res.matchedCount,
                    modifiedCount : res.modifiedCount,
                    deletedCount,
                    ids           : [ id ],
                    context       : options?.context,
                    traceID       : options?.traceID
                });

            return deletedCount > 0;
        });
    }

    async deleteMany(
        idsOrFilter: DBE['id'][] | DTO['id'][] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        options?: ModelDeleteOptions
    ): Promise<number>
    {
        return this.#executeDeleteMany( idsOrFilter, options, options?.hard ? 'hardDeleteMany' : 'deleteMany' );
    }

    async hardDeleteMany(
        idsOrFilter: DBE['id'][] | DTO['id'][] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        options?: Omit<ModelDeleteOptions, 'hard'>
    ): Promise<number>
    {
        return this.#executeDeleteMany( idsOrFilter, { ...options, hard : true }, 'hardDeleteMany' );
    }

    async #executeDeleteMany(
        idsOrFilter: DBE['id'][] | DTO['id'][] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        options: ModelDeleteOptions | undefined,
        method: 'deleteMany' | 'hardDeleteMany'
    ): Promise<number>
    {
        return this.runOperation( async() =>
        {
            const isSoft = Boolean( this._softDelete && !options?.hard );
            const findOptions = !Array.isArray( idsOrFilter ) ? normalizeFindMatch<PropertyModelFilter<RootDBE, DBE>>( idsOrFilter, options ) : undefined;
            const { access: effectiveAccess, context: effectiveContext, traceID: effectiveTraceID, session: effectiveSession } = findOptions ?? options ?? {};

            const access = await this._access.resolveOrDeny({ operation : 'delete', method, access : effectiveAccess });
            const inherited = await this.#resolveInheritedRootFilter( 'delete', method, effectiveAccess, Boolean( options?.hard ));

            if( access.denied || inherited.denied ){ return 0 }

            const { dbeIds, cacheIdsToInvalidate } = await this.#resolveBatchTargetIds(
                idsOrFilter,
                findOptions,
                access.filter,
                method,
                { ...options, includeDeleted : Boolean( options?.hard ) }
            );

            if( dbeIds.length === 0 )
            {
                if( cacheIdsToInvalidate && cacheIdsToInvalidate.length > 0 )
                {
                    this._invalidateCache( cacheIdsToInvalidate, false );
                }

                this._emitMutation( method, 0,
                    {
                        deletedCount : 0,
                        ids          : cacheIdsToInvalidate ?? undefined,
                        filter       : findOptions?.filter,
                        smartFilter  : findOptions?.smartFilter as Record<string, unknown>,
                        context      : effectiveContext,
                        traceID      : effectiveTraceID
                    });

                return 0;
            }

            const path = `${this.#prefix}.id`;
            const baseMatch: Filter<RootDBE> = { [path] : { $in : dbeIds } } as Filter<RootDBE>;
            const match: Filter<RootDBE> = combineMongoFilters<RootDBE>(
                baseMatch,
                access.filter ? addPrefixToFilter( access.filter as any, this.#prefix ) as Filter<RootDBE> : undefined,
                inherited.rootFilter
            ) ?? baseMatch;

            const start = Date.now();
            const session = this._resolveSession( effectiveSession );
            const pendingAfterCommit: Array<() => void | Promise<void>> = [];

            await this._runBeforeHook( 'beforeDelete',
                {
                    operation : 'delete',
                    method,
                    ids       : cacheIdsToInvalidate ?? dbeIds,
                    filter    : findOptions?.filter ?? match,
                    context   : effectiveContext,
                    traceID   : effectiveTraceID,
                    session
                }, pendingAfterCommit );

            let res: { matchedCount : number, modifiedCount : number };

            try
            {
                if( isSoft )
                {
                    const softUpdate = buildSoftDeleteUpdate( this._softDelete!, this._timestamps );
                    const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, { $in : dbeIds });
                    const operations = addPrefixToUpdate<RootDBE, DBE>( softUpdate as any, updatePrefix );
                    const updateOptions: UpdateOptions = arrayFilters ? { arrayFilters } : {};

                    res = await this.collection.updateMany(
                        resolveBSONObject( match ) as Filter<RootDBE>,
                        toUpdateOperations( operations ),
                        this._withWriteCollation( resolveBSONObject( updateOptions ), { collation : ( findOptions as any )?.collation ?? options?.collation, session : effectiveSession }, false )
                    );
                }
                else
                {
                    const { operations, updateOptions } = buildPropertyDeleteOperation<RootDBE>( this.#paths, { $in : dbeIds });

                    res = await this.collection.updateMany(
                        resolveBSONObject( match ) as Filter<RootDBE>,
                        resolveBSONObject( operations ) as UpdateFilter<RootDBE>,
                        this._withWriteCollation( resolveBSONObject( updateOptions ), { collation : ( findOptions as any )?.collation ?? options?.collation, session : effectiveSession }, false )
                    );
                }
            }
            catch( e )
            {
                this._emitError( e, method, Date.now() - start,
                    {
                        filter      : findOptions?.filter ?? match,
                        smartFilter : findOptions?.smartFilter as Record<string, unknown>,
                        context     : effectiveContext,
                        traceID     : effectiveTraceID
                    });

                throw e;
            }

            const deletedCount = res.modifiedCount ?? res.matchedCount ?? 0;

            if( cacheIdsToInvalidate && cacheIdsToInvalidate.length > 0 )
            {
                this._invalidateCache( cacheIdsToInvalidate, deletedCount > 0 );
            }

            await this._runAfterHook( 'afterDelete',
                {
                    operation : 'delete',
                    method,
                    ids       : cacheIdsToInvalidate ?? dbeIds,
                    filter    : findOptions?.filter ?? match,
                    deletedCount,
                    context   : effectiveContext,
                    traceID   : effectiveTraceID,
                    session
                }, pendingAfterCommit );

            this._emitMutation( method, Date.now() - start,
                {
                    matchedCount  : res.matchedCount,
                    modifiedCount : res.modifiedCount,
                    deletedCount,
                    ids           : cacheIdsToInvalidate ?? undefined,
                    filter        : findOptions?.filter,
                    smartFilter   : findOptions?.smartFilter as Record<string, unknown>,
                    context       : effectiveContext,
                    traceID       : effectiveTraceID
                });

            return deletedCount;
        });
    }

    async restore( id: DTO['id'] | DBE['id'], options?: Omit<ModelDeleteOptions, 'hard'> ): Promise<boolean>
    {
        return this.runOperation( async() =>
        {
            if( !this._softDelete ){ return false }

            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'restore', access : options?.access });

            if( access.denied ){ return false }

            const restoreUpdate = buildRestoreUpdate( this._softDelete, this._timestamps );
            const res = await this.#updateById(
                id,
                restoreUpdate as any,
                options,
                access,
                false,
                'restore',
                { filter : { [this._softDelete.field] : { $nin : [ null, false ] } } },
                true
            );

            return ( res.modifiedRootCount ?? res.matchedRootCount ?? 0 ) > 0;
        });
    }

    async restoreMany(
        idsOrFilter: DBE['id'][] | DTO['id'][] | PropertyModelFilter<RootDBE, DBE> | PropertyModelFindOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>,
        options?: Omit<ModelDeleteOptions, 'hard'>
    ): Promise<number>
    {
        return this.runOperation( async() =>
        {
            if( !this._softDelete ){ return 0 }

            const findOptions = !Array.isArray( idsOrFilter ) ? normalizeFindMatch<PropertyModelFilter<RootDBE, DBE>>( idsOrFilter, options ) : undefined;
            const { access: effectiveAccess, context: effectiveContext, traceID: effectiveTraceID, session: effectiveSession } = findOptions ?? options ?? {};

            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'restoreMany', access : effectiveAccess });
            const inherited = await this.#resolveInheritedRootFilter( 'update', 'restoreMany', effectiveAccess, true );

            if( access.denied || inherited.denied ){ return 0 }

            const deletedOnlyFilter = { [this._softDelete.field] : { $nin : [ null, false ] } };
            const { dbeIds, cacheIdsToInvalidate } = await this.#resolveBatchTargetIds(
                idsOrFilter,
                findOptions,
                access.filter,
                'restoreMany',
                { ...options, includeDeleted : true },
                deletedOnlyFilter
            );

            if( dbeIds.length === 0 ){ return 0 }

            const path = `${this.#prefix}.id`;
            const baseMatch: Filter<RootDBE> = { [path] : { $in : dbeIds } } as Filter<RootDBE>;
            const match: Filter<RootDBE> = combineMongoFilters<RootDBE>(
                baseMatch,
                access.filter ? addPrefixToFilter( access.filter as any, this.#prefix ) as Filter<RootDBE> : undefined,
                inherited.rootFilter
            ) ?? baseMatch;

            const restoreUpdate = buildRestoreUpdate( this._softDelete, this._timestamps );
            const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, { $in : dbeIds });
            const operations = addPrefixToUpdate<RootDBE, DBE>( restoreUpdate as any, updatePrefix );
            const updateOptions: UpdateOptions = arrayFilters ? { arrayFilters } : {};

            const start = Date.now();
            const session = this._resolveSession( effectiveSession );
            const pendingAfterCommit: Array<() => void | Promise<void>> = [];

            await this._runBeforeHook( 'beforeUpdate',
                {
                    operation : 'update',
                    method    : 'restoreMany',
                    ids       : cacheIdsToInvalidate ?? dbeIds,
                    filter    : findOptions?.filter ?? match,
                    update    : restoreUpdate,
                    context   : effectiveContext,
                    traceID   : effectiveTraceID,
                    session
                }, pendingAfterCommit );

            let res: { matchedCount : number, modifiedCount : number };

            try
            {
                res = await this.collection.updateMany(
                    resolveBSONObject( match ) as Filter<RootDBE>,
                    toUpdateOperations( operations ),
                    this._withWriteCollation( resolveBSONObject( updateOptions ), { collation : ( findOptions as any )?.collation ?? options?.collation, session : effectiveSession }, false )
                );
            }
            catch( e )
            {
                this._emitError( e, 'restoreMany', Date.now() - start,
                    {
                        filter      : findOptions?.filter ?? match,
                        smartFilter : findOptions?.smartFilter as Record<string, unknown>,
                        context     : effectiveContext,
                        traceID     : effectiveTraceID
                    });

                throw e;
            }

            const modifiedCount = res.modifiedCount ?? res.matchedCount ?? 0;

            if( cacheIdsToInvalidate && cacheIdsToInvalidate.length > 0 )
            {
                this._invalidateCache( cacheIdsToInvalidate, modifiedCount > 0 );
            }

            await this._runAfterHook( 'afterUpdate',
                {
                    operation    : 'update',
                    method       : 'restoreMany',
                    ids          : cacheIdsToInvalidate ?? dbeIds,
                    filter       : findOptions?.filter ?? match,
                    update       : restoreUpdate,
                    matchedCount : res.matchedCount,
                    modifiedCount,
                    context      : effectiveContext,
                    traceID      : effectiveTraceID,
                    session
                }, pendingAfterCommit );

            this._emitMutation( 'restoreMany', Date.now() - start,
                {
                    matchedCount : res.matchedCount,
                    modifiedCount,
                    ids          : cacheIdsToInvalidate ?? undefined,
                    filter       : findOptions?.filter,
                    smartFilter  : findOptions?.smartFilter as Record<string, unknown>,
                    context      : effectiveContext,
                    traceID      : effectiveTraceID
                });

            return modifiedCount;
        });
    }

    async bulkWrite(
        operations: Array<PropertyModelBulkWriteOperation<RootDBE, DBE, DTO['id'], ExtractSmartFilters<Extensions>>>,
        options?: ModelBulkWriteOptions
    ): Promise<ModelBulkWriteResult<DTO['id']>>
    {
        return this.runOperation( async() =>
        {
            if( operations.length === 0 )
            {
                this._emitMutation( 'bulkWrite', 0,
                    {
                        insertedCount : 0,
                        matchedCount  : 0,
                        modifiedCount : 0,
                        deletedCount  : 0,
                        upsertedCount : 0,
                        ids           : [],
                        context       : options?.context,
                        traceID       : options?.traceID
                    });

                return {
                    insertedCount : 0,
                    matchedCount  : 0,
                    modifiedCount : 0,
                    deletedCount  : 0,
                    upsertedCount : 0,
                    insertedIds   : [],
                    upsertedIds   : {}
                };
            }

            type SegmentKind = 'create' | 'update' | 'delete';
            type PendingSegment =
                {
                    kind               : SegmentKind
                    ops                : AnyBulkWriteOperation<RootDBE>[]
                    createIds          : DTO['id'][]
                    cacheIds           : any[]
                    afterHooks         : Array<{ hook : 'afterCreate' | 'afterUpdate' | 'afterDelete', ctx : any }>
                    pendingAfterCommit : Array<() => void | Promise<void>>
                };

            const start = Date.now();
            const now = new Date();
            const ordered = options?.ordered !== false;
            const session = this._resolveSession( options?.session );
            const { maxRetries, verifyUniqueness } = this._resolveIdRetryOptions();
            const effectiveAuditOpts = this._withAuditSnapshotOptions( options as ModelUpdateOptions | undefined );
            const needsUpdateSnapshot = Boolean( effectiveAuditOpts?.documentBefore || effectiveAuditOpts?.documentAfter );
            const parentCache = new Map<string, { parentModel : any, parent : any, rootFilter? : Filter<RootDBE>, usedIds : Set<string>, hasSubdocIds : boolean }>();
            const insertedIds: DTO['id'][] = [];
            const upsertedIds: Record<number, DTO['id']> = {};
            const errors: unknown[] = [];

            let insertedCount = 0;
            let matchedCount = 0;
            let modifiedCount = 0;
            let deletedCount = 0;
            let upsertedCount = 0;
            let currentSegment: PendingSegment | undefined;

            const recordError = ( err: unknown ) =>
            {
                if( ordered ){ throw err }

                errors.push( err );
            };

            const ensureSegment = async( kind: SegmentKind ): Promise<PendingSegment> =>
            {
                if( currentSegment && currentSegment.kind !== kind )
                {
                    await flushSegment();
                }

                if( !currentSegment )
                {
                    currentSegment =
                    {
                        kind,
                        ops                : [],
                        createIds          : [],
                        cacheIds           : [],
                        afterHooks         : [],
                        pendingAfterCommit : []
                    };
                }

                return currentSegment;
            };

            const flushSegment = async(): Promise<void> =>
            {
                if( !currentSegment || currentSegment.ops.length === 0 )
                {
                    currentSegment = undefined;

                    return;
                }

                const seg = currentSegment;
                currentSegment = undefined;

                try
                {
                    let segMatched = 0;
                    let segModified = 0;

                    if( seg.ops.length >= 2 && typeof ( this.collection as any ).bulkWrite === 'function' )
                    {
                        const bulkOpts = this._withSession(
                            options?.ordered !== undefined ? { ordered : options.ordered } : {},
                            options?.session
                        );
                        const bulkRes: any = Object.keys( bulkOpts ).length > 0
                            ? await this.collection.bulkWrite( seg.ops, bulkOpts )
                            : await this.collection.bulkWrite( seg.ops );

                        segMatched = bulkRes?.matchedCount ?? 0;
                        segModified = bulkRes?.modifiedCount ?? 0;
                    }
                    else
                    {
                        let hadFailure = false;

                        for( const rawOp of seg.ops )
                        {
                            try
                            {
                                if( 'updateOne' in rawOp )
                                {
                                    const spec = rawOp.updateOne;
                                    const callOpts = this._withWriteCollation(
                                        spec.arrayFilters ? { arrayFilters : spec.arrayFilters } : {},
                                        options,
                                        false
                                    );
                                    const res = await this.collection.updateOne(
                                        spec.filter as Filter<RootDBE>,
                                        spec.update as UpdateFilter<RootDBE>,
                                        callOpts
                                    );

                                    segMatched += res?.matchedCount ?? 0;
                                    segModified += res?.modifiedCount ?? 0;
                                }
                                else if( 'updateMany' in rawOp )
                                {
                                    const spec = rawOp.updateMany;
                                    const callOpts = this._withWriteCollation(
                                        spec.arrayFilters ? { arrayFilters : spec.arrayFilters } : {},
                                        options,
                                        false
                                    );
                                    const res = await this.collection.updateMany(
                                        spec.filter as Filter<RootDBE>,
                                        spec.update as UpdateFilter<RootDBE>,
                                        callOpts
                                    );

                                    segMatched += res?.matchedCount ?? 0;
                                    segModified += res?.modifiedCount ?? 0;
                                }
                            }
                            catch( opErr )
                            {
                                hadFailure = true;
                                recordError( opErr );
                            }
                        }

                        if( hadFailure )
                        {
                            if( seg.cacheIds.length > 0 )
                            {
                                this._invalidateCache( seg.cacheIds, true );
                            }

                            return;
                        }
                    }

                    if( seg.kind === 'create' )
                    {
                        insertedCount += seg.createIds.length;
                        insertedIds.push( ...seg.createIds );

                        if( !this.#paths[this.#paths.length - 1].array && seg.createIds.length > 0 )
                        {
                            this._invalidateCache( seg.createIds, true );
                        }
                        else
                        {
                            this.#notifySiblingCachePostCommit();
                        }
                    }
                    else if( seg.kind === 'update' )
                    {
                        matchedCount += segMatched;
                        modifiedCount += segModified;

                        if( seg.cacheIds.length > 0 )
                        {
                            this._invalidateCache( seg.cacheIds, segMatched > 0 );
                        }
                    }
                    else
                    {
                        const segDeleted = segModified || segMatched || 0;

                        deletedCount += segDeleted;

                        if( seg.cacheIds.length > 0 )
                        {
                            this._invalidateCache( seg.cacheIds, segDeleted > 0 );
                        }
                    }

                    for( let hIdx = 0; hIdx < seg.afterHooks.length; hIdx++ )
                    {
                        const h = seg.afterHooks[hIdx];

                        if( seg.kind === 'update' )
                        {
                            if( segMatched === 0 ){ continue }

                            h.ctx.matchedCount = seg.afterHooks.length === 1 ? segMatched : ( h.ctx.matchedCount ?? segMatched );
                            h.ctx.modifiedCount = seg.afterHooks.length === 1 ? segModified : ( h.ctx.modifiedCount ?? segModified );
                        }
                        else if( seg.kind === 'delete' )
                        {
                            const segDeleted = segModified || segMatched || 0;

                            if( segDeleted === 0 ){ continue }

                            h.ctx.deletedCount = seg.afterHooks.length === 1 ? segDeleted : ( h.ctx.deletedCount ?? segDeleted );
                        }

                        const commits = hIdx === 0 ? seg.pendingAfterCommit.splice( 0 ) : undefined;

                        await this._runAfterHook( h.hook, h.ctx, commits );
                    }

                    if( seg.pendingAfterCommit.length > 0 )
                    {
                        for( const cb of seg.pendingAfterCommit.splice( 0 ))
                        {
                            await cb();
                        }
                    }
                }
                catch( segErr: any )
                {
                    if( !ordered && segErr?.result )
                    {
                        if( seg.kind === 'update' )
                        {
                            matchedCount += segErr.result.matchedCount ?? 0;
                            modifiedCount += segErr.result.modifiedCount ?? 0;
                        }
                        else if( seg.kind === 'delete' )
                        {
                            deletedCount += segErr.result.modifiedCount ?? segErr.result.matchedCount ?? 0;
                        }
                        else if( seg.kind === 'create' )
                        {
                            const writeErrors = Array.isArray( segErr?.writeErrors ) ? segErr.writeErrors : undefined;

                            if( writeErrors && writeErrors.length > 0 )
                            {
                                const failedIdxSet = new Set<number>( writeErrors.map(( we: any ) => we?.index ?? we?.err?.index ).filter(( idx: any ): idx is number => typeof idx === 'number' ));
                                const succeededIds = seg.createIds.filter(( _id, idx ) => !failedIdxSet.has( idx ));

                                insertedCount += succeededIds.length;
                                insertedIds.push( ...succeededIds );
                            }
                            else
                            {
                                const okCount = segErr.result.modifiedCount ?? 0;

                                insertedCount += okCount;
                                insertedIds.push( ...seg.createIds.slice( 0, okCount ));
                            }
                        }
                    }

                    if( seg.cacheIds.length > 0 )
                    {
                        this._invalidateCache( seg.cacheIds, true );
                    }
                    else if( seg.kind === 'create' )
                    {
                        this._notifySiblingCacheInvalidation();
                    }

                    recordError( segErr );
                }
            };

            try
            {
                for( let i = 0; i < operations.length; i++ )
                {
                    const op = operations[i];

                    try
                    {
                        if( 'create' in op )
                        {
                            const access = await this._access.resolveOrDeny({ operation : 'create', method : 'bulkWrite', access : options?.access });

                            if( access.denied ){ throw new ModelAccessDeniedError( this ) }

                            const parentID = op.create.parentID;
                            const parentKey = String( parentID );
                            let cachedParent = parentCache.get( parentKey );
                            const rawData = op.create.data;
                            const explicitId = op.create.id ?? ( rawData.id !== undefined ? this.dtoID( rawData.id ) : undefined );

                            const needSubdocIds = explicitId === undefined;

                            if( !cachedParent || ( needSubdocIds && !cachedParent.hasSubdocIds ))
                            {
                                const fetched = await this.#fetchParentForCreate( parentID, options, 'bulkWrite', needSubdocIds );
                                const fetchedIds = this.#collectParentSubdocIds( fetched.parent );

                                if( cachedParent )
                                {
                                    for( const existingId of cachedParent.usedIds )
                                    {
                                        fetchedIds.add( existingId );
                                    }
                                }

                                cachedParent =
                                {
                                    parentModel  : fetched.parentModel,
                                    parent       : fetched.parent,
                                    rootFilter   : fetched.rootFilter,
                                    usedIds      : fetchedIds,
                                    hasSubdocIds : needSubdocIds
                                };
                                parentCache.set( parentKey, cachedParent );
                            }

                            let dtoId: DTO['id'];

                            if( explicitId === undefined )
                            {
                                dtoId = await this._generateUniqueId( cachedParent.usedIds, maxRetries, verifyUniqueness, options?.session );
                            }
                            else
                            {
                                dtoId = explicitId as DTO['id'];
                                cachedParent.usedIds.add( String( dtoId ));
                            }

                            const seg = await ensureSegment( 'create' );
                            const initialDoc = this._applyCreateSoftDelete( this._applyCreateTimestamps({ ...rawData, id : this.dbeID( dtoId ) }, now )) as Partial<DBE>;
                            const hookedData = await this._runBeforeHook( 'beforeCreate',
                                {
                                    operation : 'create',
                                    method    : 'bulkWrite',
                                    id        : dtoId,
                                    parentID,
                                    data      : initialDoc,
                                    context   : options?.context,
                                    traceID   : options?.traceID,
                                    session
                                }, seg.pendingAfterCommit );
                            const validated = await this.#validateCreateSubdoc( rawData as Record<string, any>, hookedData, dtoId, parentID, 'bulkWrite', start, options );

                            const { parentIDPath, updatePath, arrayFilters } = propertyModelUpdateParams( this.#paths, cachedParent.parentModel.dbeID( parentID ));
                            const pushOrSet = this.#paths[this.#paths.length - 1].array ? '$push' : '$set';
                            const finalDoc = { ...validated, id : this.dbeID( dtoId ) };
                            const resolvedCollation = this._withWriteCollation({}, options, false ).collation;
                            const parentFilter = combineMongoFilters<RootDBE>(
                                { [parentIDPath] : cachedParent.parentModel.dbeID( parentID ) } as unknown as Filter<RootDBE>,
                                cachedParent.rootFilter
                            ) ?? ({ [parentIDPath] : cachedParent.parentModel.dbeID( parentID ) } as unknown as Filter<RootDBE> );

                            seg.createIds.push( dtoId );
                            seg.afterHooks.push({
                                hook : 'afterCreate',
                                ctx :
                                {
                                    operation     : 'create',
                                    method        : 'bulkWrite',
                                    id            : dtoId,
                                    parentID,
                                    data          : finalDoc as Partial<DBE>,
                                    insertedCount : 1,
                                    context       : options?.context,
                                    traceID       : options?.traceID,
                                    session
                                }
                            });
                            seg.ops.push({
                                updateOne :
                                {
                                    filter : resolveBSONObject( parentFilter ) as Filter<RootDBE>,
                                    update : resolveBSONObject({ [pushOrSet] : { [updatePath] : finalDoc } }) as UpdateFilter<RootDBE>,
                                    ...( arrayFilters ? { arrayFilters : resolveBSONObject( arrayFilters ) as Document[] } : {}),
                                    ...( resolvedCollation ? { collation : resolvedCollation } : {})
                                }
                            });
                        }
                        else if( 'update' in op )
                        {
                            const expectedVer = op.update.expectedVersion ?? options?.expectedVersion;
                            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'bulkWrite', access : options?.access });

                            if( access.denied ){ continue }

                            if( expectedVer !== undefined || needsUpdateSnapshot || this.#hasEffectiveSubdocAccessFilter( access.filter, false ))
                            {
                                await flushSegment();
                                const res = await this.#updateById(
                                    op.update.id,
                                    op.update.update,
                                    { ...options, expectedVersion : expectedVer },
                                    access,
                                    false,
                                    'update'
                                );

                                matchedCount += res.matchedRootCount;
                                modifiedCount += res.modifiedRootCount;

                                continue;
                            }

                            const seg = await ensureSegment( 'update' );
                            const id = op.update.id;
                            const dbeId = this.dbeID( id );
                            const path = `${this.#prefix}.id`;
                            const hooked = await this._runBeforeHook( 'beforeUpdate',
                                {
                                    operation : 'update',
                                    method    : 'bulkWrite',
                                    id,
                                    filter    : { [path] : dbeId },
                                    update    : op.update.update as Record<string, any>,
                                    context   : options?.context,
                                    traceID   : options?.traceID,
                                    session
                                }, seg.pendingAfterCommit );
                            const validated = this._applyUpdateVersioning(
                                this._applyUpdateTimestamps(
                                    await this._validateWrite(
                                        hooked,
                                        { operation : 'update', method : 'bulkWrite', id, filter : { [path] : dbeId } },
                                        start,
                                        options,
                                        { [path] : dbeId }
                                    ) as Record<string, any>,
                                    now
                                )
                            );
                            const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, dbeId );
                            const prefixedOps = addPrefixToUpdate<RootDBE, DBE>( validated, updatePrefix );
                            const match: Filter<RootDBE> = access.filter
                                ? { $and : [{ [path] : dbeId }, addPrefixToFilter( access.filter as any, this.#prefix ) ] } as any
                                : { [path] : dbeId } as Filter<RootDBE>;
                            const resolvedCollation = this._withWriteCollation({}, options, false ).collation;

                            seg.cacheIds.push( id );
                            seg.afterHooks.push({
                                hook : 'afterUpdate',
                                ctx :
                                {
                                    operation : 'update',
                                    method    : 'bulkWrite',
                                    id,
                                    filter    : match,
                                    update    : validated as Document,
                                    context   : options?.context,
                                    traceID   : options?.traceID,
                                    session
                                }
                            });
                            seg.ops.push({
                                updateOne :
                                {
                                    filter : resolveBSONObject( match ) as Filter<RootDBE>,
                                    update : toUpdateOperations( prefixedOps ),
                                    ...( arrayFilters ? { arrayFilters : resolveBSONObject( arrayFilters ) as Document[] } : {}),
                                    ...( resolvedCollation ? { collation : resolvedCollation } : {})
                                }
                            });
                        }
                        else if( 'updateMany' in op && Array.isArray( op.updateMany.filter ))
                        {
                            const ids = op.updateMany.filter;
                            const expectedVer = op.updateMany.expectedVersion ?? options?.expectedVersion;
                            const access = await this._access.resolveOrDeny({ operation : 'update', method : 'bulkWrite', access : options?.access });

                            if( access.denied || ids.length === 0 ){ continue }

                            if( expectedVer !== undefined || this.#hasEffectiveSubdocAccessFilter( access.filter, false ))
                            {
                                await flushSegment();
                                const res = await this.updateMany( ids, op.updateMany.update, { ...options, expectedVersion : expectedVer });

                                matchedCount += res.matchedRootCount;
                                modifiedCount += res.modifiedRootCount;

                                continue;
                            }

                            const seg = await ensureSegment( 'update' );
                            const dbeIds = ids.map( id => this.dbeID( id ));
                            const path = `${this.#prefix}.id`;
                            const hooked = await this._runBeforeHook( 'beforeUpdate',
                                {
                                    operation : 'update',
                                    method    : 'bulkWrite',
                                    ids,
                                    filter    : { [path] : { $in : dbeIds } },
                                    update    : op.updateMany.update as Record<string, any>,
                                    context   : options?.context,
                                    traceID   : options?.traceID,
                                    session
                                }, seg.pendingAfterCommit );
                            const validated = this._applyUpdateVersioning(
                                this._applyUpdateTimestamps(
                                    await this._validateWrite(
                                        hooked,
                                        { operation : 'update', method : 'bulkWrite', ids, filter : { [path] : { $in : dbeIds } } },
                                        start,
                                        options,
                                        { [path] : { $in : dbeIds } }
                                    ) as Record<string, any>,
                                    now
                                )
                            );
                            const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, { $in : dbeIds });
                            const prefixedOps = addPrefixToUpdate<RootDBE, DBE>( validated, updatePrefix );
                            const match: Filter<RootDBE> = access.filter
                                ? { $and : [{ [path] : { $in : dbeIds } }, addPrefixToFilter( access.filter as any, this.#prefix ) ] } as any
                                : { [path] : { $in : dbeIds } } as Filter<RootDBE>;
                            const resolvedCollation = this._withWriteCollation({}, options, false ).collation;

                            seg.cacheIds.push( ...ids );
                            seg.afterHooks.push({
                                hook : 'afterUpdate',
                                ctx :
                                {
                                    operation : 'update',
                                    method    : 'bulkWrite',
                                    ids,
                                    filter    : match,
                                    update    : validated as Document,
                                    context   : options?.context,
                                    traceID   : options?.traceID,
                                    session
                                }
                            });
                            seg.ops.push({
                                updateMany :
                                {
                                    filter : resolveBSONObject( match ) as Filter<RootDBE>,
                                    update : toUpdateOperations( prefixedOps ),
                                    ...( arrayFilters ? { arrayFilters : resolveBSONObject( arrayFilters ) as Document[] } : {}),
                                    ...( resolvedCollation ? { collation : resolvedCollation } : {})
                                }
                            });
                        }
                        else if( 'delete' in op )
                        {
                            const isSoft = Boolean( this._softDelete && !op.delete.hard );
                            const access = await this._access.resolveOrDeny({ operation : 'delete', method : 'bulkWrite', access : options?.access });

                            if( access.denied ){ continue }

                            const hasNonSoftSubdocGuard = this.#hasEffectiveSubdocAccessFilter( access.filter, Boolean( op.delete.hard ));

                            if( hasNonSoftSubdocGuard )
                            {
                                await flushSegment();
                                const deleted = await this.delete( op.delete.id, { ...options, hard : op.delete.hard });

                                deletedCount += deleted ? 1 : 0;

                                continue;
                            }

                            const seg = await ensureSegment( 'delete' );
                            const id = op.delete.id;
                            const dbeId = this.dbeID( id );
                            const path = `${this.#prefix}.id`;
                            const isLeafArray = Boolean( this.#paths[this.#paths.length - 1]?.array );
                            const sdFilter = isSoft ? this._softDeleteFilter( false ) : undefined;
                            const baseMatch: Filter<RootDBE> = ( sdFilter && !isLeafArray )
                                ? combineMongoFilters<RootDBE>({ [path] : dbeId } as Filter<RootDBE>, addPrefixToFilter( sdFilter as any, this.#prefix ) as Filter<RootDBE> )!
                                : { [path] : dbeId } as Filter<RootDBE>;
                            const match: Filter<RootDBE> = access.filter
                                ? { $and : [ baseMatch, addPrefixToFilter( access.filter as any, this.#prefix ) ] } as any
                                : baseMatch;
                            const resolvedCollation = this._withWriteCollation({}, options, false ).collation;

                            await this._runBeforeHook( 'beforeDelete',
                                {
                                    operation : 'delete',
                                    method    : 'bulkWrite',
                                    id,
                                    filter    : match,
                                    context   : options?.context,
                                    traceID   : options?.traceID,
                                    session
                                }, seg.pendingAfterCommit );

                            seg.cacheIds.push( id );
                            seg.afterHooks.push({
                                hook : 'afterDelete',
                                ctx :
                                {
                                    operation    : 'delete',
                                    method       : 'bulkWrite',
                                    id,
                                    filter       : match,
                                    deletedCount : 1,
                                    context      : options?.context,
                                    traceID      : options?.traceID,
                                    session
                                }
                            });

                            if( isSoft )
                            {
                                const softUpdate = buildSoftDeleteUpdate( this._softDelete!, this._timestamps );
                                const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, dbeId, sdFilter );
                                const softOps = addPrefixToUpdate<RootDBE, DBE>( softUpdate as any, updatePrefix );

                                seg.ops.push({
                                    updateOne :
                                    {
                                        filter : resolveBSONObject( match ) as Filter<RootDBE>,
                                        update : toUpdateOperations( softOps ),
                                        ...( arrayFilters ? { arrayFilters : resolveBSONObject( arrayFilters ) as Document[] } : {}),
                                        ...( resolvedCollation ? { collation : resolvedCollation } : {})
                                    }
                                });
                            }
                            else
                            {
                                const { operations: delOps, updateOptions } = buildPropertyDeleteOperation<RootDBE>( this.#paths, dbeId );

                                seg.ops.push({
                                    updateOne :
                                    {
                                        filter : resolveBSONObject( match ) as Filter<RootDBE>,
                                        update : resolveBSONObject( delOps ) as UpdateFilter<RootDBE>,
                                        ...( updateOptions.arrayFilters ? { arrayFilters : resolveBSONObject( updateOptions.arrayFilters ) as Document[] } : {}),
                                        ...( resolvedCollation ? { collation : resolvedCollation } : {})
                                    }
                                });
                            }
                        }
                        else if( 'deleteMany' in op && Array.isArray( op.deleteMany.filter ))
                        {
                            const ids = op.deleteMany.filter;
                            const isSoft = Boolean( this._softDelete && !op.deleteMany.hard );
                            const access = await this._access.resolveOrDeny({ operation : 'delete', method : 'bulkWrite', access : options?.access });

                            if( access.denied || ids.length === 0 ){ continue }

                            const hasNonSoftSubdocGuard = this.#hasEffectiveSubdocAccessFilter( access.filter, Boolean( op.deleteMany.hard ));

                            if( hasNonSoftSubdocGuard )
                            {
                                await flushSegment();
                                const count = await this.deleteMany( ids, { ...options, hard : op.deleteMany.hard });

                                deletedCount += count;

                                continue;
                            }

                            const seg = await ensureSegment( 'delete' );
                            const dbeIds = ids.map( id => this.dbeID( id ));
                            const path = `${this.#prefix}.id`;
                            const isLeafArray = Boolean( this.#paths[this.#paths.length - 1]?.array );
                            const sdFilter = isSoft ? this._softDeleteFilter( false ) : undefined;
                            const baseMatch: Filter<RootDBE> = ( sdFilter && !isLeafArray )
                                ? combineMongoFilters<RootDBE>({ [path] : { $in : dbeIds } } as Filter<RootDBE>, addPrefixToFilter( sdFilter as any, this.#prefix ) as Filter<RootDBE> )!
                                : { [path] : { $in : dbeIds } } as Filter<RootDBE>;
                            const match: Filter<RootDBE> = access.filter
                                ? { $and : [ baseMatch, addPrefixToFilter( access.filter as any, this.#prefix ) ] } as any
                                : baseMatch;
                            const resolvedCollation = this._withWriteCollation({}, options, false ).collation;

                            await this._runBeforeHook( 'beforeDelete',
                                {
                                    operation : 'delete',
                                    method    : 'bulkWrite',
                                    ids,
                                    filter    : match,
                                    context   : options?.context,
                                    traceID   : options?.traceID,
                                    session
                                }, seg.pendingAfterCommit );

                            seg.cacheIds.push( ...ids );
                            seg.afterHooks.push({
                                hook : 'afterDelete',
                                ctx :
                                {
                                    operation    : 'delete',
                                    method       : 'bulkWrite',
                                    ids,
                                    filter       : match,
                                    deletedCount : ids.length,
                                    context      : options?.context,
                                    traceID      : options?.traceID,
                                    session
                                }
                            });

                            if( isSoft )
                            {
                                const softUpdate = buildSoftDeleteUpdate( this._softDelete!, this._timestamps );
                                const { updatePrefix, arrayFilters } = propertyModelTargetUpdateParams( this.#paths, { $in : dbeIds }, sdFilter );
                                const softOps = addPrefixToUpdate<RootDBE, DBE>( softUpdate as any, updatePrefix );

                                seg.ops.push({
                                    updateMany :
                                    {
                                        filter : resolveBSONObject( match ) as Filter<RootDBE>,
                                        update : toUpdateOperations( softOps ),
                                        ...( arrayFilters ? { arrayFilters : resolveBSONObject( arrayFilters ) as Document[] } : {}),
                                        ...( resolvedCollation ? { collation : resolvedCollation } : {})
                                    }
                                });
                            }
                            else
                            {
                                const { operations: delOps, updateOptions } = buildPropertyDeleteOperation<RootDBE>( this.#paths, { $in : dbeIds });

                                seg.ops.push({
                                    updateMany :
                                    {
                                        filter : resolveBSONObject( match ) as Filter<RootDBE>,
                                        update : resolveBSONObject( delOps ) as UpdateFilter<RootDBE>,
                                        ...( updateOptions.arrayFilters ? { arrayFilters : resolveBSONObject( updateOptions.arrayFilters ) as Document[] } : {}),
                                        ...( resolvedCollation ? { collation : resolvedCollation } : {})
                                    }
                                });
                            }
                        }
                        else if( 'updateOne' in op )
                        {
                            await flushSegment();
                            const res = await this.updateOne( op.updateOne.filter as any, op.updateOne.update, { ...options, expectedVersion : op.updateOne.expectedVersion ?? options?.expectedVersion });

                            matchedCount += res.matchedCount;
                            modifiedCount += res.modifiedCount;
                        }
                        else if( 'updateMany' in op )
                        {
                            await flushSegment();
                            const res = await this.updateMany( op.updateMany.filter as any, op.updateMany.update, { ...options, expectedVersion : op.updateMany.expectedVersion ?? options?.expectedVersion });

                            matchedCount += res.matchedRootCount;
                            modifiedCount += res.modifiedRootCount;
                        }
                        else if( 'upsert' in op )
                        {
                            await flushSegment();
                            const upsertSpec = op.upsert;
                            const callOpts = { ...options, id : upsertSpec.id, expectedVersion : upsertSpec.expectedVersion ?? options?.expectedVersion };
                            const res = upsertSpec.parentID !== undefined
                                ? await this.upsert( upsertSpec.parentID, upsertSpec.filter as any, upsertSpec.update, callOpts )
                                : await this.upsert( upsertSpec.filter as any, upsertSpec.update, callOpts );

                            matchedCount += res.matchedCount;
                            modifiedCount += res.modifiedCount;
                            upsertedCount += res.upsertedCount;

                            if( res.upsertedId !== undefined )
                            {
                                upsertedIds[i] = res.upsertedId;
                            }
                        }
                        else if( 'deleteOne' in op )
                        {
                            await flushSegment();
                            const deleted = await this.findOneAndDelete( op.deleteOne.filter as any, { ...options, hard : op.deleteOne.hard, as : 'dbe' as any });

                            deletedCount += deleted ? 1 : 0;
                        }
                        else if( 'deleteMany' in op )
                        {
                            await flushSegment();
                            const count = await this.deleteMany( op.deleteMany.filter as any, { ...options, hard : op.deleteMany.hard });

                            deletedCount += count;
                        }
                    }
                    catch( opErr )
                    {
                        recordError( opErr );
                    }
                }

                await flushSegment();
            }
            catch( e )
            {
                this._emitError( e, 'bulkWrite', Date.now() - start,
                    {
                        context : options?.context,
                        traceID : options?.traceID
                    });

                throw e;
            }

            if( errors.length > 0 )
            {
                const firstCause = errors.find(( e ): e is Error => e instanceof Error );
                const bulkErr = errors.length === 1 && errors[0] instanceof Error
                    ? errors[0]
                    : Object.assign(
                        new ModelError(
                            'MODEL_BULK_WRITE_ERROR',
                            this,
                            `Bulk write completed with ${errors.length} error(s)`,
                            firstCause
                        ),
                        { errors }
                    );

                this._emitError( bulkErr, 'bulkWrite', Date.now() - start,
                    {
                        context : options?.context,
                        traceID : options?.traceID
                    });

                throw bulkErr;
            }

            this._emitMutation( 'bulkWrite', Date.now() - start,
                {
                    insertedCount,
                    matchedCount,
                    modifiedCount,
                    deletedCount,
                    upsertedCount,
                    ids     : insertedIds.length > 0 ? insertedIds : undefined,
                    context : options?.context,
                    traceID : options?.traceID
                });

            return {
                insertedCount,
                matchedCount,
                modifiedCount,
                deletedCount,
                upsertedCount,
                insertedIds,
                upsertedIds
            };
        });
    }

    async backfill(
        transform: ModelBackfillTransformFn<DBE, DBE>,
        options?: PropertyModelBackfillOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>>
    ): Promise<ModelBackfillResult>
    {
        const dryRun = Boolean( options?.dryRun );
        const stats: ModelBackfillResult =
        {
            batches  : 0,
            scanned  : 0,
            matched  : 0,
            modified : 0,
            skipped  : 0,
            dryRun
        };
        const { dryRun: _d, ordered, onProgress, ...forEachOpts } = options ?? {};

        await this.forEachBatch(
            {
                ...forEachOpts,
                as : 'dbe' as any
            },
            async( batch, meta ) =>
            {
                stats.batches = meta.batchIndex + 1;
                stats.scanned += batch.length;

                const ops: Array<PropertyModelBulkWriteOperation<RootDBE, DBE, DTO['id'], ExtractSmartFilters<Extensions>>> = [];

                for( let i = 0; i < batch.length; i++ )
                {
                    const doc = batch[i] as unknown as DBE;
                    const patch = await transform( doc, { ...meta, indexInBatch : i });

                    if( !patch || typeof patch !== 'object' || Object.keys( patch ).length === 0 )
                    {
                        stats.skipped++;

                        continue;
                    }

                    stats.matched++;
                    ops.push({
                        update :
                        {
                            id     : this.dtoID( doc.id ),
                            update : patch as Partial<DBE> | UpdateFilter<DBE>
                        }
                    });
                }

                if( ops.length > 0 )
                {
                    if( dryRun )
                    {
                        stats.modified += ops.length;
                    }
                    else
                    {
                        const res = await this.bulkWrite( ops,
                            {
                                ordered,
                                access  : options?.access,
                                context : options?.context,
                                traceID : options?.traceID,
                                session : options?.session
                            });

                        stats.modified += res.modifiedCount;
                    }
                }

                await onProgress?.({ ...stats });
            }
        );

        return stats;
    }

    async #filterStages(
        list: PropertyModelListOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>, ExtractComputedProperties<Extensions>>,
        method: string = 'list',
        preResolvedAccess?: { denied : boolean, filter? : Filter<DBE> }
    )
    {
        const sort = list.sort ?? { id : -1 };
        const includeDeleted = Boolean( list.includeDeleted || ( list as any )?.[INCLUDE_DELETED]);
        const access = preResolvedAccess ?? await this._access.resolveOrDeny({ operation : 'read', method, access : list.access });
        const inherited = await this.#resolveInheritedRootFilter( 'read', method, list.access, includeDeleted );
        const accessFilter = ( access.denied || inherited.denied )
            ? { '_root._id' : { $exists : false }, id : { $exists : false } }
            : access.filter;
        const softDeleteFilter = this._softDeleteFilter( includeDeleted );
        const cursor = normalizeCursorOption( list );
        const cursorSecret = this._resolveCursorSecret();
        const cursorNullSafe = this._resolveCursorNullSafe( list.cursorNullSafe );
        const cursorFilter = cursor
            ? generateCursorCondition( cursor, sort, {
                ...( cursorSecret !== undefined ? { secret : cursorSecret } : {}),
                ...( cursorNullSafe ? { nullSafe : true } : {}),
                model : this
            })
            : undefined;
        const prefixedSubFilter = addPrefixToFilter({ $and : [ list.filter, accessFilter, softDeleteFilter, cursorFilter ] }, this.#prefix );
        const combinedStageInput = inherited.rootFilter
            ? { $and : [ prefixedSubFilter, inherited.rootFilter ] }
            : { $and : [ prefixedSubFilter ] };
        const stageFilter = optimizeMatch( resolveBSONObject( combinedStageInput ) as Filter<DBE> );

        return splitFilterToStages( stageFilter as Filter<DBE>, this.#paths ) as Filter<RootDBE>[];
    }

    #splitProjection( projection: PropertyModelListOptions<RootDBE, DBE, ExtractSmartFilters<Extensions>>['projection']): { rootProjection? : any, propertyProjection? : any }
    {
        if( !projection ){ return {} }

        const { _root: initialRoot, ...propertyProjection } = projection;
        let rootProjection: any = ( initialRoot && typeof initialRoot === 'object' && !Array.isArray( initialRoot ))
            ? { ...initialRoot }
            : initialRoot;

        for( const key in propertyProjection )
        {
            if( key.startsWith( '_root.' ))
            {
                if( rootProjection === 1 || rootProjection === true )
                {
                    delete propertyProjection[key];
                    continue;
                }

                if( !rootProjection || typeof rootProjection !== 'object' )
                {
                    rootProjection = {};
                }

                rootProjection[key.slice( 6 )] = propertyProjection[key];
                delete propertyProjection[key];
            }
        }

        return { rootProjection, propertyProjection };
    }
}
