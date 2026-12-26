import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { Binary, Decimal128, Long, ObjectId, UUID } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import
{
    AbstractModels,
    AccessControl,
    InMemoryExternalCacheStore,
    ModelAccessDeniedError,
    ModelCache,
    ModelError,
    ModelIdCollisionError,
    ModelValidationError,
    ModelVersionConflictError,
    PipelineBuilder,
    RedisCacheStore,
    addPrefixToFilter,
    addPrefixToUpdate,
    buildAtlasSearchStages,
    buildFacetStage,
    buildGroupByStages,
    buildVectorSearchStages,
    collectAddedFields,
    compileConverters,
    createBlindIndexSmartFilter,
    createFieldCipher,
    createFieldEncryptionHooks,
    createPartialUpdateValidator,
    createSchemaValidatorConfig,
    decryptDocumentFields,
    defineModel,
    definePropertyModel,
    encryptDocumentFields,
    encryptUpdateFields,
    extractTargetIdsFromFilter,
    generateCursorCondition,
    getActiveSession,
    getCursor,
    getUsedFields,
    mergeComputedProperties,
    mergeProperties,
    normalizeExistsOptions,
    normalizeFindMatch,
    normalizeMongoJsonSchema,
    optimizeMatch,
    redactSensitiveData,
    resolveCreateManyFromArgs,
    splitFilterToStages,
    subfilter,
    wrapPropertyJsonSchema
}
    from '../index.js';
import { startMigrationLockHeartbeat } from '../migrations.js';
import
{
    attachCursorToItem,
    createChangeStreamController,
    isCreateOptionsObject,
    isFindOptionsObject,
    mergeSortIntoInclusionProjection,
    resolveCreateFromArgs
}
    from '../operations.js';

class TestModels extends AbstractModels
{
    constructor( uri = 'mongodb://localhost/test-bugfixes-next', opts?: any )
    {
        super( uri, opts );
    }
}

function createFakeStream()
{
    const emitter = new EventEmitter();
    const queue: any[] = [];
    let waiter: ( ( r: IteratorResult<any> ) => void ) | null = null;
    let closed = false;

    const stream: any =
    {
        on( ev: string, fn: ( ...args: any[] ) => void )
        {
            emitter.on( ev, fn );

            return stream;
        },
        emitChange( ev: any )
        {
            if( waiter )
            {
                const w = waiter;
                waiter = null;
                w({ value : ev, done : false });
            }
            else
            {
                queue.push( ev );
            }

            emitter.emit( 'change', ev );
        },
        emitError( err: Error )
        {
            emitter.emit( 'error', err );
        },
        close : vi.fn( async() =>
        {
            closed = true;

            if( waiter )
            {
                const w = waiter;
                waiter = null;
                w({ value : undefined, done : true });
            }
        }),
        [Symbol.asyncIterator]()
        {
            return {
                next()
                {
                    if( queue.length > 0 )
                    {
                        return Promise.resolve({ value : queue.shift(), done : false });
                    }

                    if( closed )
                    {
                        return Promise.resolve({ value : undefined, done : true });
                    }

                    return new Promise<IteratorResult<any>>( r =>
                    {
                        waiter = r;
                    });
                }
            };
        }
    };

    return stream;
}

function makeCollectionMock( name: string, initialDocs: any[] = [], dbName = 'app' )
{
    const docs = [ ...initialDocs ];
    let activeStream = createFakeStream();

    const makeCursor = ( items: any[], explainDoc?: any ) => ({
        toArray : vi.fn().mockResolvedValue( items ),
        explain : vi.fn().mockResolvedValue( explainDoc ?? {
            queryPlanner   : { winningPlan : { stage : 'IXSCAN', indexName : 'idx_1' } },
            executionStats : { totalDocsExamined : items.length, totalKeysExamined : items.length, executionTimeMillis : 1, nReturned : items.length }
        }),
        close : vi.fn().mockResolvedValue( undefined ),
        async *[Symbol.asyncIterator]()
        {
            for( const item of items )
            {
                yield item;
            }
        }
    });

    const spies =
    {
        aggregate        : vi.fn().mockImplementation(() => makeCursor( docs )),
        insertOne        : vi.fn().mockImplementation( async( d: any ) =>
        {
            docs.push( d );

            return { acknowledged : true, insertedId : d._id };
        }),
        insertMany       : vi.fn().mockImplementation( async( arr: any[] ) =>
        {
            docs.push( ...arr );

            return { acknowledged : true };
        }),
        updateOne        : vi.fn().mockResolvedValue({ matchedCount : 1, modifiedCount : 1, upsertedCount : 0 }),
        updateMany       : vi.fn().mockResolvedValue({ matchedCount : 1, modifiedCount : 1 }),
        deleteOne        : vi.fn().mockResolvedValue({ deletedCount : 1 }),
        deleteMany       : vi.fn().mockResolvedValue({ deletedCount : 1 }),
        countDocuments   : vi.fn().mockResolvedValue( docs.length ),
        findOne          : vi.fn().mockImplementation( async() => docs[0] ?? null ),
        findOneAndUpdate : vi.fn().mockImplementation( async( _f: any, u: any ) =>
        {
            if( !docs[0] ){ return null }

            return { ...docs[0], ...( u?.$set ?? {}) };
        }),
        findOneAndDelete : vi.fn().mockImplementation( async() => docs.shift() ?? null ),
        bulkWrite        : vi.fn().mockResolvedValue({
            insertedCount : 1,
            matchedCount  : 1,
            modifiedCount : 1,
            deletedCount  : 0,
            upsertedCount : 0,
            upsertedIds   : {}
        }),
        watch : vi.fn().mockImplementation(() =>
        {
            activeStream = createFakeStream();

            return activeStream;
        })
    };

    const dbMock =
    {
        databaseName : dbName,
        command      : vi.fn().mockResolvedValue({ ok : 1 }),
        collection   : vi.fn().mockReturnValue({ insertOne : vi.fn().mockResolvedValue({ acknowledged : true }) }),
        watch        : spies.watch
    };

    return {
        docs,
        spies,
        dbMock,
        makeCursor,
        getStream  : () => activeStream,
        collection :
        {
            collectionName : name,
            dbName,
            s              : { db : dbMock },
            ...spies
        } as any
    };
}

describe( 'Verified Bug Fixes (C1-C7, H1-H9, M1-M6) & Phase 2-3 Roadmap Features', () =>
{
    describe( 'Critical Bug Fixes (C1 - C7) & Partial Schema Validation (Phase 2.1)', () =>
    {
        it( 'C1: does not misclassify domain payloads containing option-like keys (access, id, filter, sort, hard)', async() =>
        {
            // Arrange
            const models = new TestModels();
            const mock = makeCollectionMock( 'roles', []);
            const roles = defineModel<
                { _id : string, name : string, access : number, filter? : string, sort? : number, hard? : string },
                { id : string, name : string, access : number, filter? : string, sort? : number, hard? : string }
            >( models, mock.collection,
                {
                    converters :
                    {
                        from :
                        {
                            default : ( input: any ) => ({
                                name   : input.name,
                                access : input.access,
                                filter : input.filter,
                                sort   : input.sort,
                                hard   : input.hard
                            })
                        },
                        dto : { converter : d => ({ id : d._id, name : d.name, access : d.access, filter : d.filter, sort : d.sort, hard : d.hard }) }
                    }
                });

            // Act
            const parsedFrom = resolveCreateFromArgs(
                { default : () => ({}) },
                { name : 'editor', access : 3 } as any,
                undefined,
                undefined
            );
            const parsedManyFrom = resolveCreateManyFromArgs(
                { default : () => ({}) },
                [{ name : 'viewer', access : 1 }] as any,
                undefined,
                undefined
            );
            const findMatch = normalizeFindMatch({ name : 'editor', filter : 'custom-domain-val', sort : 42 } as any );
            const existsOpts = normalizeExistsOptions({ name : 'editor', access : 3, hard : 'domain' } as any, '_id', x => String( x ));

            await roles.createFrom({ name : 'admin', access : 7, filter : 'all', sort : 1, hard : 'none' }, 'role-1' );

            // Assert
            expect( parsedFrom.resolvedOptions ).toBeUndefined();
            expect( parsedManyFrom.resolvedOptions ).toBeUndefined();
            expect( findMatch.filter ).toEqual({ name : 'editor', filter : 'custom-domain-val', sort : 42 });
            expect( existsOpts.filter ).toEqual({ name : 'editor', access : 3, hard : 'domain' });
            expect( mock.spies.insertOne ).toHaveBeenCalledWith(
                expect.objectContaining({ _id : 'role-1', name : 'admin', access : 7, filter : 'all', sort : 1, hard : 'none' })
            );
        });

        it( 'C2 & Phase 2.1: auto-wires schema validation on create and validates partial & operator updates cleanly', async() =>
        {
            // Arrange
            const jsonSchemaDoc =
            {
                $schema : 'https://json-schema.org/draft/2020-12/schema',
                type    : 'object',
                required : [ 'title', 'views' ],
                properties :
                {
                    _id   : { type : 'string' },
                    title : { type : 'string', minLength : 2 },
                    views : { type : 'integer', minimum : 0 },
                    tags  : { type : 'array', items : { type : 'string' } },
                    meta  :
                    {
                        type       : 'object',
                        properties : { rating : { type : 'number', minimum : 1, maximum : 5 } }
                    }
                }
            };

            const fakeZodSchema =
            {
                toJSONSchema : () => jsonSchemaDoc,
                safeParse    : ( val: any ) =>
                {
                    if( !val || typeof val !== 'object' )
                    {
                        return { success : false, error : { issues : [{ message : 'Expected object', path : [] }] } };
                    }

                    const issues: Array<{ message : string, path : Array<string | number> }> = [];

                    if( typeof val.title !== 'string' || val.title.length < 2 )
                    {
                        issues.push({ message : 'Invalid title', path : [ 'title' ] });
                    }

                    if( typeof val.views !== 'number' || val.views < 0 )
                    {
                        issues.push({ message : 'Invalid views', path : [ 'views' ] });
                    }

                    if( val.tags !== undefined )
                    {
                        if( !Array.isArray( val.tags ))
                        {
                            issues.push({ message : 'Invalid tags', path : [ 'tags' ] });
                        }
                        else
                        {
                            val.tags.forEach(( t: any, idx: number ) =>
                            {
                                if( typeof t !== 'string' )
                                {
                                    issues.push({ message : 'Invalid tag item', path : [ 'tags', idx ] });
                                }
                            });
                        }
                    }

                    if( val.meta !== undefined )
                    {
                        if( typeof val.meta !== 'object' || val.meta === null )
                        {
                            issues.push({ message : 'Invalid meta', path : [ 'meta' ] });
                        }
                        else if( val.meta.rating !== undefined && ( typeof val.meta.rating !== 'number' || val.meta.rating < 1 || val.meta.rating > 5 ))
                        {
                            issues.push({ message : 'Invalid rating', path : [ 'meta', 'rating' ] });
                        }
                    }

                    if( issues.length > 0 )
                    {
                        return { success : false, error : { issues } };
                    }

                    return { success : true, data : val };
                }
            };

            const models = new TestModels();
            const mock = makeCollectionMock( 'articles', [{ _id : 'a1', title : 'Hello', views : 10 }]);
            const articles = defineModel( models, mock.collection,
                {
                    schema : fakeZodSchema as any
                });

            // Act & Assert: create rejects invalid data automatically without validate: true
            await expect( articles.create({ title : 'X', views : 0 } as any )).rejects.toThrow( ModelValidationError );

            const createdId = await articles.create({ title : 'Valid Title', views : 1 } as any, 'a2' );
            expect( createdId ).toBe( 'a2' );

            // Partial plain update & operator updates ($set, $inc, $push, dotted paths, $unset optional) succeed
            await expect( articles.update( 'a1', { title : 'Updated Title' } as any )).resolves.toMatchObject({ matchedCount : 1 });
            await expect( articles.update( 'a1', {
                $set         : { 'meta.rating' : 4 },
                $setOnInsert : { title : 'Inserted' },
                $inc         : { views : 5 },
                $push        : { tags : { $each : [ 'ts', 'mongo' ] } },
                $unset       : { tags : '' }
            } as any )).resolves.toMatchObject({ matchedCount : 1 });

            // Invalid partial update types, invalid $inc string, invalid $push item, and $unset required field fail
            await expect( articles.update( 'a1', { title : 'A' } as any )).rejects.toThrow( ModelValidationError );
            await expect( articles.update( 'a1', { 'meta.rating' : 99 } as any )).rejects.toThrow( ModelValidationError );
            await expect( articles.update( 'a1', { $inc : { views : 'bad' } } as any )).rejects.toThrow( ModelValidationError );
            await expect( articles.update( 'a1', { $push : { tags : 123 } } as any )).rejects.toThrow( ModelValidationError );
            await expect( articles.update( 'a1', { $unset : { title : 1 } } as any )).rejects.toThrow( ModelValidationError );

            // Direct helper coverage for createSchemaValidatorConfig & createPartialUpdateValidator
            const partialValidator = createPartialUpdateValidator( fakeZodSchema as any );
            expect( partialValidator ).toBeTypeOf( 'function' );
            expect( createSchemaValidatorConfig( undefined )).toBeUndefined();
        });

        it( 'C3: resolves $defs/$ref & integer arrays in normalizeMongoJsonSchema and wraps PropertyModel validators safely', async() =>
        {
            // Arrange
            const rawWithDefs =
            {
                $schema : 'https://json-schema.org/draft/2020-12/schema',
                $defs   :
                {
                    Address :
                    {
                        type       : 'object',
                        properties :
                        {
                            zip  : { type : [ 'integer', 'null' ] },
                            self : { $ref : '#/$defs/Address' }
                        }
                    }
                },
                type       : 'object',
                properties :
                {
                    home : { $ref : '#/$defs/Address' }
                }
            };

            const normalized = normalizeMongoJsonSchema( rawWithDefs );

            expect( normalized.$defs ).toBeUndefined();
            expect( normalized.properties.home.properties.zip.bsonType ).toEqual([ 'int', 'long', 'null' ]);

            const wrappedProp = wrapPropertyJsonSchema(
                { bsonType : 'object', required : [ 'text' ], properties : { text : { bsonType : 'string' } } },
                [{ path : 'comments', array : true }]
            );

            expect( wrappedProp ).toEqual({
                bsonType   : 'object',
                properties :
                {
                    comments :
                    {
                        bsonType : 'array',
                        items    :
                        {
                            bsonType   : 'object',
                            required   : [ 'text' ],
                            properties : { text : { bsonType : 'string' } }
                        }
                    }
                }
            });

            // Root syncValidator({ includeSiblingModels: true }) merges PropertyModel sub-schemas
            const models = new TestModels();
            const mock = makeCollectionMock( 'posts', []);

            const posts = defineModel<{ _id : string, title : string }, { id : string, title : string }>( models, mock.collection,
                {
                    jsonSchema : { bsonType : 'object', properties : { title : { bsonType : 'string' } } }
                });

            const comments = definePropertyModel<
                { _id : string, title : string, comments? : Array<{ id : string, body : string }> },
                { id : string, body : string },
                { id : string, body : string }
            >( models, mock.collection,
                {
                    path       : 'comments[]',
                    jsonSchema : { bsonType : 'object', properties : { body : { bsonType : 'string' } } }
                });

            // Act
            const propSync = await comments.syncValidator({ dryRun : true });
            const rootMergedSync = await posts.syncValidator({ dryRun : true, includeSiblingModels : true });

            // Assert
            expect( propSync.jsonSchema?.properties?.comments?.items?.properties?.body ).toEqual({ bsonType : 'string' });
            expect( rootMergedSync.jsonSchema?.properties?.title ).toEqual({ bsonType : 'string' });
            expect( rootMergedSync.jsonSchema?.properties?.comments?.items?.properties?.body ).toEqual({ bsonType : 'string' });
        });

        it( 'C4: distinguishes missing docs from version conflicts, checks partial batches, honors initialVersion: 0, and guards PropertyModel atomically', async() =>
        {
            // Arrange
            const models = new TestModels();
            const mock = makeCollectionMock( 'docs', [{ _id : 'd1', title : 'V0', rev : 0 }]);
            const docsModel = defineModel<
                { _id : string, title : string, rev? : number, items? : Array<{ id : string, label : string, version? : number }> },
                { id : string, title : string, rev? : number }
            >( models, mock.collection,
                {
                    versioning : { field : 'rev', initialVersion : 0 }
                });

            const itemsModel = definePropertyModel<
                { _id : string, title : string, items? : Array<{ id : string, label : string, version? : number }> },
                { id : string, label : string, version? : number },
                { id : string, label : string, version? : number }
            >( models, mock.collection,
                {
                    path       : 'items[]',
                    versioning : true
                });

            // 1. Missing doc on Model.update with expectedVersion returns matchedCount: 0 instead of throwing
            mock.spies.updateOne.mockResolvedValueOnce({ matchedCount : 0, modifiedCount : 0 });
            mock.spies.findOne.mockResolvedValueOnce( null );
            const missingRes = await docsModel.update( 'missing-id', { title : 'Nope' }, { expectedVersion : 0 });
            expect( missingRes.matchedCount ).toBe( 0 );

            // 2. Existing doc at different version throws ModelVersionConflictError
            mock.spies.updateOne.mockResolvedValueOnce({ matchedCount : 0, modifiedCount : 0 });
            mock.spies.findOne.mockResolvedValueOnce({ _id : 'd1', rev : 3 });
            await expect( docsModel.update( 'd1', { title : 'Stale' }, { expectedVersion : 0 })).rejects.toThrow( ModelVersionConflictError );

            // 3. Partial-batch conflict in Model.updateMany([d1, d2]) throws ModelVersionConflictError
            mock.spies.updateMany.mockResolvedValueOnce({ matchedCount : 1, modifiedCount : 1 });
            mock.spies.countDocuments.mockResolvedValueOnce( 2 );
            await expect( docsModel.updateMany([ 'd1', 'd2' ], { title : 'Batch' }, { expectedVersion : 0 }))
                .rejects.toThrow( ModelVersionConflictError );

            // 4. Upsert with initialVersion: 0 does not emit $inc: { rev: 1 } on newly inserted doc
            mock.spies.updateOne.mockResolvedValueOnce({ matchedCount : 0, modifiedCount : 0, upsertedCount : 1, upsertedId : 'd-new' });
            await docsModel.upsert({ _id : 'd-new' }, { title : 'ZeroRev' }, { id : 'd-new' });
            const upsertUpdateArg = mock.spies.updateOne.mock.calls.at( -1 )?.[1];
            expect( upsertUpdateArg?.$setOnInsert?.rev ).toBe( 0 );

            // 5. Secondary unique index E11000 is NOT misclassified as ModelVersionConflictError
            const emailDupErr = Object.assign( new Error( 'E11000 duplicate email' ), { code : 11000, keyPattern : { email : 1 } });
            mock.spies.findOneAndUpdate.mockRejectedValueOnce( emailDupErr );
            await expect( docsModel.findOneAndUpdate( 'd1', { title : 'Dup' }, { expectedVersion : 0 }))
                .rejects.toThrow( 'E11000 duplicate email' );

            // 6. PropertyModel missing subdoc returns 0 / null, while version mismatch throws ModelVersionConflictError and passes arrayFilters version guard
            mock.docs[0] = { _id : 'd1', title : 'V0', items : [{ id : 'i1', label : 'One', version : 1 }, { id : 'i2', label : 'Two', version : 2 }] };
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([]));
            const propMissing = await itemsModel.update( 'nonexistent-item', { label : 'X' }, { expectedVersion : 1 });
            expect( propMissing.matchedRootCount ).toBe( 0 );

            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 'i1' }]));
            await itemsModel.update( 'i1', { label : 'Updated' }, { expectedVersion : 1 });
            const propOpts = mock.spies.updateOne.mock.calls.at( -1 )?.[2];
            expect( propOpts?.arrayFilters ).toEqual([{ 'entry.id' : 'i1', 'entry.version' : 1 }]);

            // Partial batch conflict on PropertyModel.updateMany(['i1', 'i2']) where i2 is at version 2
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 'i1' }]));
            await expect( itemsModel.updateMany([ 'i1', 'i2' ], { label : 'Batch' }, { expectedVersion : 1 }))
                .rejects.toThrow( ModelVersionConflictError );
        });

        it( 'C5 & C6: converts ObjectId parentID in PropertyModel.upsert, supports multi-level paths, and orders nested subfilter stages accurately', async() =>
        {
            // Arrange
            const parentOid = new ObjectId();
            const models = new TestModels();
            const mock = makeCollectionMock( 'courses', [
                {
                    _id      : parentOid,
                    sections : [{ id : 'sec-1', items : [{ id : 'itm-1', code : 'A1' }] }]
                }
            ]);

            defineModel<
                { _id : ObjectId, sections : any[] },
                { id : string, sections : any[] }
            >( models, mock.collection,
                {
                    dbeID : id => new ObjectId( String( id )),
                    dtoID : id => String( id )
                });

            const topSections = definePropertyModel<
                { _id : ObjectId, sections : Array<{ id : string, items : any[] }> },
                { id : string, items : any[] },
                { id : string, items : any[] }
            >( models, mock.collection, { path : 'sections[]' });

            const nestedItems = definePropertyModel<
                { _id : ObjectId, sections : Array<{ id : string, items : Array<{ id : string, code : string }> }> },
                { id : string, code : string },
                { id : string, code : string }
            >( models, mock.collection, { path : 'sections[].items[]' });

            // Act 1: Upsert on depth-1 PropertyModel converts hex string parentID -> ObjectId in _root._id filter
            let capturedTopPipeline: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                capturedTopPipeline = p;

                return mock.makeCursor([{ id : 'sec-1' }]);
            });
            await topSections.upsert( parentOid.toHexString(), { id : 'sec-1' }, { $set : { items : [] } });

            expect( capturedTopPipeline[0]?.$match?._id ).toBeInstanceOf( ObjectId );

            // Act 2: Upsert on depth-2 PropertyModel scopes by _root.sections.id instead of _root._id
            let capturedNestedPipeline: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                capturedNestedPipeline = p;

                return mock.makeCursor([{ id : 'itm-1' }]);
            });
            await nestedItems.upsert( 'sec-1', { code : 'A1' }, { $set : { code : 'A2' } });

            expect( JSON.stringify( capturedNestedPipeline )).toContain( '"sections.id":"sec-1"' );

            // Act 3 (C6): splitFilterToStages places breaking $ne after inner unwind and respects dot boundaries
            const stages = splitFilterToStages(
                {
                    itemsCount                     : { $ne : 0 },
                    'sections.items.deleted'       : { $ne : true },
                    'sections.items.code'          : 'A1'
                },
                [{ path : 'sections', array : true }, { path : 'items', array : true }]
            );

            // Stage 0 has root itemsCount.$ne AND positive pre-filter sections.items.code, NOT sections.items.deleted.$ne!
            expect( stages[0] ).toMatchObject({ itemsCount : { $ne : 0 } });
            expect( JSON.stringify( stages[0] ?? {})).not.toContain( 'deleted' );
            expect( stages[2] ).toMatchObject({ 'sections.items.deleted' : { $ne : true } });
        });

        it( 'C7: reuses active session in nested transactions and runs afterCommit hooks outside retry only after outer commit', async() =>
        {
            // Arrange
            const models = new TestModels();
            const sessionsStarted: any[] = [];
            const commitEvents: string[] = [];

            const fakeSession =
            {
                withTransaction : vi.fn( async( fn: () => Promise<void> ) =>
                {
                    await fn();
                }),
                endSession : vi.fn().mockResolvedValue( undefined )
            };

            ( models as any ).client.startSession = vi.fn(() =>
            {
                sessionsStarted.push( fakeSession );

                return fakeSession;
            });

            const mock = makeCollectionMock( 'tx_items', []);
            const txItems = defineModel<{ _id : string, name : string }, { id : string, name : string }>( models, mock.collection,
                {
                    hooks :
                    {
                        afterCreate : ctx =>
                        {
                            ctx.afterCommit(() =>
                            {
                                commitEvents.push( `committed:${ctx.id}` );
                            });
                        }
                    }
                });

            // Act
            await models.transaction( async( outerSession ) =>
            {
                await txItems.create({ name : 'Outer' }, 'o1' );

                await models.transaction( async( innerSession ) =>
                {
                    expect( innerSession ).toBe( outerSession );
                    expect( getActiveSession()).toBe( outerSession );
                    await txItems.create({ name : 'Inner' }, 'i1' );
                    expect( commitEvents ).toEqual([]);
                });

                expect( commitEvents ).toEqual([]);
            });

            // Assert: only 1 session created and afterCommit fired only after outer transaction completed
            expect( sessionsStarted ).toHaveLength( 1 );
            expect( commitEvents ).toEqual([ 'committed:o1', 'committed:i1' ]);
        });
    });

    describe( 'High & Medium Bug Fixes (H1 - H9, M1 - M6)', () =>
    {
        it( 'H1 & H2: supports exclusion + computed projections, boolean projections, sort-field preservation, and null-safe cursors', async() =>
        {
            // Arrange
            const models = new TestModels( 'mongodb://localhost/test-h1-h2', { cursorSecret : 'sec-1' });
            const mock = makeCollectionMock( 'items', [
                { _id : '2', title : 'Beta', secret : 'hidden', publishedAt : new Date( '2026-01-02T00:00:00Z' ) },
                { _id : '1', title : 'Alpha', secret : 'hidden', publishedAt : null }
            ]);

            const items = defineModel<
                { _id : string, title : string, secret? : string, publishedAt : Date | null },
                { id : string, title : string, publishedAt : Date | null }
            >( models, mock.collection,
                {
                    cursorNullSafe     : true,
                    computedProperties :
                    {
                        upper : () => ({ fields : { upper : { $toUpper : '$title' } } })
                    },
                    converters :
                    {
                        dto :
                        {
                            computedProperties : [ 'upper' ],
                            converter          : d => ({ id : d._id, title : d.title, publishedAt : d.publishedAt })
                        }
                    }
                });

            // Act 1 (H1): exclusion projection + computedProperties does not mix 0 and 1 in $project
            let capturedPipeline: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                capturedPipeline = p;

                return mock.makeCursor([{ _id : '2', title : 'Beta', publishedAt : null }]);
            });
            await items.list({ projection : { secret : 0 } });

            const projectStage = capturedPipeline.find( s => s.$project );
            expect( projectStage?.$project ).toEqual({ secret : 0 });

            // Act 2 (H1): explicit inclusion projection merges sort field so cursor generation has publishedAt
            let capturedSortProj: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                capturedSortProj = p;

                return mock.makeCursor([
                    { _id : '2', title : 'Beta', publishedAt : new Date( '2026-01-02T00:00:00Z' ) },
                    { _id : '1', title : 'Alpha', publishedAt : null }
                ]);
            });
            const page = await items.list({ projection : { title : 1 }, sort : { publishedAt : -1, _id : -1 }, limit : 1 });

            const proj2 = capturedSortProj.find( s => s.$project )?.$project;
            expect( proj2 ).toMatchObject({ title : 1, publishedAt : 1 });
            expect( page.nextCursor ).toBeDefined();

            // Act 3 (H2): null-safe cursor condition from non-null date descending includes null branch; from null advances by tie-breaker
            const nonNullCursor = getCursor({ _id : '2', publishedAt : new Date( '2026-01-02T00:00:00Z' ) }, { publishedAt : -1, _id : -1 }, { secret : 'sec-1' });
            const condFromDate = generateCursorCondition( `next:${nonNullCursor}`, { publishedAt : -1, _id : -1 }, { secret : 'sec-1', nullSafe : true });
            expect( JSON.stringify( condFromDate )).toContain( '"publishedAt":null' );

            const nullCursor = getCursor({ _id : '2', publishedAt : null }, { publishedAt : -1, _id : -1 }, { secret : 'sec-1' });
            const condFromNull = generateCursorCondition( `next:${nullCursor}`, { publishedAt : -1, _id : -1 }, { secret : 'sec-1', nullSafe : true });
            expect( JSON.stringify( condFromNull )).toContain( '"_id":{"$lt":"2"}' );

            // PropertyModel exclusion projection preserves subdoc fields instead of replacing with { id: 1 }
            const propItems = definePropertyModel<
                { _id : string, sub : Array<{ id : string, title : string, secret? : string }> },
                { id : string, title : string, secret? : string },
                { id : string, title : string }
            >( models, mock.collection, { path : 'sub[]' });

            let propPipe: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                propPipe = p;

                return mock.makeCursor([{ id : 's1', title : 'Sub' }]);
            });
            await propItems.list({ projection : { secret : 0 } });
            expect( propPipe.some( s => Array.isArray( s.$unset ) && s.$unset.includes( 'secret' ))).toBe( true );
        });

        it( 'H3: hydrates relations in stream(), coerces reverse ObjectId foreignField, falls back when DTO omits FK, and isolates caller access policies', async() =>
        {
            // Arrange
            const postOid = new ObjectId();
            const models = new TestModels();
            const postMock = makeCollectionMock( 'posts_rel', [{ _id : postOid, title : 'Hello' }]);
            const commentMock = makeCollectionMock( 'comments_rel', [{ _id : new ObjectId(), postId : postOid, body : 'Nice' }]);

            const comments = defineModel<
                { _id : ObjectId, postId : ObjectId, body : string },
                { id : string, body : string }
            >( models, commentMock.collection,
                {
                    access :
                    {
                        filters  : { public : () => ({}) },
                        defaults : { read : 'public' }
                    },
                    converters :
                    {
                        // Notice DTO intentionally omits postId!
                        summary : { pick : [ 'body' ] },
                        dto     : { converter : d => ({ id : String( d._id ), body : d.body }) }
                    }
                });

            const posts = defineModel<
                { _id : ObjectId, title : string },
                { id : string, title : string, comments? : any[] }
            >( models, postMock.collection,
                {
                    access :
                    {
                        filters  : { 'post-custom-policy' : () => ({}) },
                        defaults : { read : 'post-custom-policy' }
                    },
                    relations :
                    {
                        comments :
                        {
                            model        : () => comments,
                            localField   : 'id',
                            foreignField : 'postId',
                            type         : 'many'
                        }
                    }
                });

            // Act: stream with populate + caller-specific access policy 'post-custom-policy' + narrow 'summary' converter
            const streamed: any[] = [];

            for await ( const item of posts.stream({
                access   : 'post-custom-policy',
                populate : [{ path : 'comments', as : 'summary' }]
            }))
            {
                streamed.push( item );
            }

            // Assert
            expect( streamed ).toHaveLength( 1 );
            expect( streamed[0].comments ).toEqual([{ id : expect.any( String ), body : 'Nice' }]);
        });

        it( 'H4, H5, H6, H7, H8 & H9: covers watch error/queue/prefix filtering, BSON/cyclic cache clone, explain access, $switch/$rename prefixing, collation writes, and partial createMany retry', async() =>
        {
            // H4: ChangeStreamController rejects pending next() on error and bounds queue size
            const ctrl = createChangeStreamController<any>( async() => {}, 2 );
            ctrl.emitChange( 1 );
            ctrl.emitChange( 2 );
            ctrl.emitChange( 3 );
            expect( await ctrl.stream[Symbol.asyncIterator]().next()).toEqual({ value : 2, done : false });
            expect( await ctrl.stream[Symbol.asyncIterator]().next()).toEqual({ value : 3, done : false });

            const pendingNext = ctrl.stream[Symbol.asyncIterator]().next();
            ctrl.emitError( new Error( 'stream broke' ));
            await expect( pendingNext ).rejects.toThrow( 'stream broke' );

            // H5: ModelCache clones cyclic graphs + BSON/binary types, and extractTargetIdsFromFilter rejects regex in $in
            const cache = new ModelCache({ ttl : 5000 });
            const cyclic: any =
            {
                buf : Buffer.from( 'abc' ),
                u8  : new Uint8Array([ 1, 2 ]),
                map : new Map([[ 'k', 1 ]]),
                set : new Set([ 'v' ]),
                uid : new UUID(),
                dec : Decimal128.fromString( '12.34' ),
                lng : Long.fromNumber( 99 ),
                bin : new Binary( Buffer.from( 'xy' ))
            };
            cyclic.self = cyclic;
            cache.set( 'dto:c1', cyclic, [ 'c1' ]);
            const gotCyclic: any = cache.get( 'dto:c1' );
            expect( gotCyclic ).not.toBe( cyclic );
            expect( gotCyclic.self ).toBe( gotCyclic );
            expect( Buffer.isBuffer( gotCyclic.buf )).toBe( true );
            expect( gotCyclic.dec.toString()).toBe( '12.34' );
            expect( extractTargetIdsFromFilter({ _id : { $in : [ /abc/ ] } }, '_id', x => String( x ))).toEqual([]);

            // H6 & H8: explain() enforces access control, and writes forward collation
            const models = new TestModels();
            const mock = makeCollectionMock( 'sec_col', [{ _id : 's1', name : 'A' }]);
            const secModel = defineModel<{ _id : string, name : string }, { id : string, name : string }>( models, mock.collection,
                {
                    collation : 'fr',
                    access    : { filters : { deny : () => false, allow : () => ({}) }, defaults : { read : 'allow', update : 'allow' } }
                });

            await expect( secModel.explain({ access : 'deny' })).rejects.toThrow( ModelAccessDeniedError );
            await secModel.update( 's1', { name : 'a' });
            expect( mock.spies.updateOne.mock.calls.at( -1 )?.[2] ).toMatchObject({ collation : { locale : 'fr' } });

            // H7: addPrefixToFilter ($switch without default & $dateToString) + addPrefixToUpdate ($rename target)
            const prefFilter = addPrefixToFilter(
                {
                    $expr :
                    {
                        $eq :
                        [
                            { $dateToString : { format : '%Y', date : '$createdAt' } },
                            { $switch : { branches : [{ case : { $gt : [ '$score', 5 ] }, then : '$label' }] } }
                        ]
                    }
                },
                'items'
            );
            expect( JSON.stringify( prefFilter )).toContain( '$items.createdAt' );
            expect( JSON.stringify( prefFilter )).toContain( '$items.label' );

            const prefUpdate = addPrefixToUpdate({ $rename : { oldName : 'newName' } } as any, 'items.$[el0]' );
            expect( prefUpdate ).toEqual({ $rename : { 'items.$[el0].oldName' : 'items.$[el0].newName' } });

            // H9: Model.createMany retries ONLY uninserted tail items on partial batch E11000
            let seq = 0;
            const idSeq = [ 'id-ok', 'id-dup', 'id-fresh' ];
            const retryMock = makeCollectionMock( 'batch_retry', []);
            const retryModel = defineModel<{ _id : string, n : number }, { id : string, n : number }>( models, retryMock.collection,
                {
                    id    : () => idSeq[seq++] ?? `id-${seq}`,
                    dbeID : x => String( x ),
                    dtoID : x => String( x )
                });

            retryMock.spies.insertMany
                .mockRejectedValueOnce( Object.assign( new Error( 'E11000 _id dup' ), {
                    code         : 11000,
                    keyPattern   : { _id : 1 },
                    insertedDocs : [{ _id : 'id-ok', n : 1 }]
                }))
                .mockResolvedValueOnce({ acknowledged : true });

            const batchIds = await retryModel.createMany([{ n : 1 }, { n : 2 }]);
            expect( batchIds ).toEqual([ 'id-ok', 'id-fresh' ]);
            expect( retryMock.spies.insertMany ).toHaveBeenCalledTimes( 2 );
            expect( retryMock.spies.insertMany.mock.calls[1]?.[0] ).toHaveLength( 1 );
        });

        it( 'M1, M2, M3, M5 & M6: covers ref-counted client pool, multi-DB registry, access: false bypass, nested converter recipes, distinct BSON dedup, circular redaction, and migration lock heartbeat', async() =>
        {
            // M1: Ref-counted MongoClient across two AbstractModels instances on same URI
            const m1 = new TestModels( 'mongodb://localhost/shared-ref-test' );
            const m2 = new TestModels( 'mongodb://localhost/shared-ref-test' );
            const m3 = new TestModels( 'mongodb://localhost/shared-ref-test', { maxPoolSize : 25 });
            expect(( m1 as any ).client ).toBe(( m2 as any ).client );
            expect(( m1 as any ).client ).not.toBe(( m3 as any ).client );

            const closeSpy = vi.spyOn(( m1 as any ).client, 'close' ).mockResolvedValue( undefined );
            await m1.shutdown();
            expect( closeSpy ).not.toHaveBeenCalled();
            await m2.shutdown();
            expect( closeSpy ).toHaveBeenCalledTimes( 1 );
            vi.spyOn(( m3 as any ).client, 'close' ).mockResolvedValue( undefined );
            await m3.shutdown();

            // M2 & M3: Multi-DB registration + access: false explicit bypass
            const host = new TestModels();
            const dbA = makeCollectionMock( 'users', [{ _id : 'u1', name : 'TenantA', role : 'user' }], 'tenant_a' );
            const dbB = makeCollectionMock( 'users', [{ _id : 'u1', name : 'TenantB', role : 'admin' }], 'tenant_b' );

            const usersA = defineModel<{ _id : string, name : string, role : string }, { id : string, name : string }>( host, dbA.collection,
                {
                    cache  : true,
                    access : { filters : { denyAll : () => false }, defaults : { read : 'denyAll', update : 'denyAll' } }
                });
            const usersB = defineModel<{ _id : string, name : string, role : string }, { id : string, name : string }>( host, dbB.collection,
                {
                    cache : true
                });

            expect( host.getCollectionModels( 'users', 'tenant_a' )?.size ).toBe( 1 );
            expect( host.getCollectionModels( 'users', 'tenant_b' )?.size ).toBe( 1 );

            // Default access denies, access: false bypasses cleanly!
            expect( await usersA.list()).toHaveLength( 0 );
            expect( await usersA.list({ access : false })).toHaveLength( 1 );
            await usersB.primeCache( 'u1', { id : 'u1', name : 'TenantB' });
            await usersA.update( 'u1', { name : 'ChangedA' }, { access : false });
            // Tenant B's cache was NOT evicted by Tenant A's mutation!
            expect( usersB.cacheStats().size ).toBe( 1 );

            // M5: Nested dotted paths in compileConverters, BSON distinct deduplication, and circular/TypedArray redactSensitiveData
            const compiled = compileConverters<any, any>(
                {
                    dto  : { rename : { id : '_id', displayName : 'profile.name' } },
                    sub  : { pick : [ 'profile.name' ] },
                    card : { extends : 'dto', pick : [ 'displayName' ] }
                },
                { dtoID : x => String( x ) }
            );
            expect( compiled.dto.projection ).toEqual({ _id : 1, 'profile.name' : 1 });
            expect( compiled.sub.projection ).toEqual({ 'profile.name' : 1 });
            expect( compiled.card.projection ).toEqual({ _id : 1, 'profile.name' : 1 });
            const dtoOut = await compiled.dto.converter({ _id : '1', profile : { name : 'Ada', secret : 'x' } });
            expect( dtoOut ).toEqual({ id : '1', displayName : 'Ada' });
            const subOut = await compiled.sub.converter({ _id : '1', profile : { name : 'Ada', secret : 'x' } });
            expect( subOut ).toEqual({ id : '1', profile : { name : 'Ada' } });

            const oidSame = new ObjectId();
            dbB.spies.aggregate.mockImplementationOnce(() => dbB.makeCursor([
                { _id : new ObjectId( oidSame.toHexString()) },
                { _id : new ObjectId( oidSame.toHexString()) }
            ]));
            const distinctIds = await usersB.distinct( '_id' as any );
            expect( distinctIds ).toHaveLength( 1 );

            const cycSecret: any = { password : '123', raw : Buffer.from( 'keep' ) };
            cycSecret.loop = cycSecret;
            const redacted = redactSensitiveData( cycSecret, [ 'password' ]);
            expect( redacted.password ).toBe( '[REDACTED]' );
            expect( Buffer.isBuffer( redacted.raw )).toBe( true );
            expect( redacted.loop ).toBe( redacted );

            // M6: Migration lock heartbeat renews lease and stops cleanly
            const lockUpdateOne = vi.fn().mockResolvedValue({ matchedCount : 1 });
            const stopHb = startMigrationLockHeartbeat({ updateOne : lockUpdateOne } as any, 'owner-1', 60 );
            await new Promise( r => setTimeout( r, 35 ));
            stopHb();
            expect( lockUpdateOne ).toHaveBeenCalled();
        });
    });

    describe( 'Phase 2.2 - PropertyModel Inherited Parent Soft-Delete & Access', () =>
    {
        it( 'enforces ancestor softDelete and access filters on PropertyModel reads and writes when inheritParentSoftDelete & inheritParentAccess are enabled', async() =>
        {
            // Arrange
            const models = new TestModels();
            const mock = makeCollectionMock( 'projects', [
                {
                    _id      : 'proj-1',
                    tenantId : 't-1',
                    deleted  : false,
                    tasks    : [{ id : 'task-1', title : 'Ship v1' }]
                }
            ]);

            defineModel<
                { _id : string, tenantId : string, deleted? : boolean, tasks? : Array<{ id : string, title : string }> },
                { id : string, tenantId : string }
            >( models, mock.collection,
                {
                    softDelete : true,
                    access     :
                    {
                        filters :
                        {
                            tenantScope : () => ({ tenantId : 't-1' }),
                            denyParent  : () => false
                        },
                        defaults : { read : 'tenantScope', create : 'tenantScope', update : 'tenantScope', delete : 'tenantScope' }
                    }
                });

            const tasks = definePropertyModel<
                { _id : string, tenantId : string, deleted? : boolean, tasks? : Array<{ id : string, title : string }> },
                { id : string, title : string },
                { id : string, title : string }
            >( models, mock.collection,
                {
                    path                    : 'tasks[]',
                    inheritParentSoftDelete : true,
                    inheritParentAccess     : true,
                    access                  :
                    {
                        filters  : { childOnlyPolicy : () => ({}) },
                        defaults : { read : 'childOnlyPolicy' }
                    }
                });

            // Act 1: list() includes parent's tenantId: 't-1' AND deleted: { $in: [null, false] } even when child uses 'childOnlyPolicy'
            let capturedListPipeline: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                capturedListPipeline = p;

                return mock.makeCursor([{ id : 'task-1', title : 'Ship v1' }]);
            });
            await tasks.list();

            const firstMatchStr = JSON.stringify( capturedListPipeline[0] );
            expect( firstMatchStr ).toContain( '"tenantId":"t-1"' );
            expect( firstMatchStr ).toContain( '"deleted"' );

            // Act 2: Passing parent-denied policy 'denyParent' blocks PropertyModel reads, updates, deletes, and creates
            expect( await tasks.list({ access : 'denyParent' })).toHaveLength( 0 );
            expect(( await tasks.update( 'task-1', { title : 'Blocked' }, { access : 'denyParent' })).matchedRootCount ).toBe( 0 );
            expect( await tasks.delete( 'task-1', { access : 'denyParent' })).toBe( false );
            await expect( tasks.create( 'proj-1', { title : 'Blocked' }, 'task-2', { access : 'denyParent' }))
                .rejects.toThrow( ModelAccessDeniedError );

            // Act 3: Passing access: false explicitly bypasses inherited parent access
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 'task-1', title : 'Ship v1' }]));
            const bypassed = await tasks.list({ access : false });
            expect( bypassed ).toHaveLength( 1 );
        });
    });

    describe( 'Phase 3.1 - Single-Collection Polymorphism / Discriminators', () =>
    {
        it( 'registers multiple discriminator models on one collection, stamps discriminator on writes, and scopes reads/mutations/watch', async() =>
        {
            // Arrange
            const models = new TestModels();
            const mock = makeCollectionMock( 'content', []);

            const articles = defineModel<
                { _id : string, kind : 'article', title : string, wordCount : number },
                { id : string, title : string, wordCount : number }
            >( models, mock.collection,
                {
                    name          : 'articles',
                    discriminator : { field : 'kind', value : 'article' }
                });

            const videos = defineModel<
                { _id : string, kind : 'video', title : string, durationSec : number },
                { id : string, title : string, durationSec : number }
            >( models, mock.collection,
                {
                    name          : 'videos',
                    discriminator : { field : 'kind', value : 'video' }
                });

            // Named lookup works for both models sharing 'content'
            expect( models.getModel( 'articles' )).toBe( articles );
            expect( models.getModel( 'videos' )).toBe( videos );

            // Act 1: create stamps kind automatically
            await articles.create({ title : 'Deep Dive', wordCount : 1500 } as any, 'art-1' );
            expect( mock.spies.insertOne ).toHaveBeenLastCalledWith(
                expect.objectContaining({ _id : 'art-1', kind : 'article', title : 'Deep Dive', wordCount : 1500 })
            );

            await videos.createMany([{ title : 'Clip', durationSec : 90 } as any ], [ 'vid-1' ]);
            expect( mock.spies.insertMany ).toHaveBeenLastCalledWith(
                [ expect.objectContaining({ _id : 'vid-1', kind : 'video', title : 'Clip', durationSec : 90 }) ]
            );

            // Act 2: list, update, and delete automatically scope by { kind: 'article' }
            let listPipe: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                listPipe = p;

                return mock.makeCursor([]);
            });
            await articles.list();
            expect( JSON.stringify( listPipe[0] )).toContain( '"kind":"article"' );

            await articles.update( 'art-1', { wordCount : 2000 });
            expect( mock.spies.updateOne.mock.calls.at( -1 )?.[0] ).toEqual({ $and : [{ _id : 'art-1' }, { kind : 'article' }] });

            await videos.delete( 'vid-1' );
            expect( mock.spies.deleteOne.mock.calls.at( -1 )?.[0] ).toEqual({ $and : [{ _id : 'vid-1' }, { kind : 'video' }] });

            // Act 3: watch ignores events belonging to another discriminator value
            const seenEvents: any[] = [];
            const watcher = articles.watch({ onChange : ev => { seenEvents.push( ev ) } });
            mock.getStream().emitChange({ operationType : 'insert', documentKey : { _id : 'vid-1' }, fullDocument : { _id : 'vid-1', kind : 'video', title : 'Clip' } });
            mock.getStream().emitChange({ operationType : 'insert', documentKey : { _id : 'art-2' }, fullDocument : { _id : 'art-2', kind : 'article', title : 'News', wordCount : 500 } });
            await new Promise( r => setTimeout( r, 15 ));
            await watcher.close();

            expect( seenEvents ).toHaveLength( 1 );
            expect( seenEvents[0]?.id ).toBe( 'art-2' );
        });
    });

    describe( 'Phase 3.2 & 3.3 - Atlas Search, Vector Search, Faceted Search & Declarative GroupBy', () =>
    {
        it( 'builds Stage-0 $search and $vectorSearch pipelines and attaches score/highlight/pagination metadata onto DTOs', async() =>
        {
            // Arrange
            const models = new TestModels();
            const mock = makeCollectionMock( 'catalog', []);
            const catalog = defineModel<
                { _id : string, title : string, status : string, embedding? : number[] },
                { id : string, title : string }
            >( models, mock.collection,
                {
                    softDelete : true,
                    access     :
                    {
                        filters  : { pub : () => ({ status : 'active' }) },
                        defaults : { read : 'pub' }
                    },
                    converters :
                    {
                        dto : { pick : [ 'title' ] }
                    }
                });

            // Direct unit checks on search stage builders (phrase, autocomplete, custom operator, compound)
            expect( buildAtlasSearchStages({
                phrase                 : { query : 'hello world', path : 'title', slop : 0 },
                highlight              : { path : 'title' },
                includeScore           : true,
                includeHighlights      : true,
                includePaginationToken : true
            }).stage.$search ).toMatchObject({
                phrase    : { query : 'hello world', path : 'title', slop : 0 },
                highlight : { path : 'title' }
            });
            expect( buildAtlasSearchStages({
                autocomplete       : { query : 'hel', path : 'title', fuzzy : { maxEdits : 1 } },
                searchAfter        : 'tok1',
                count              : { type : 'lowerBound' },
                scoreDetails       : true,
                returnStoredSource : true
            }).stage.$search ).toMatchObject({
                autocomplete : { query : 'hel', path : 'title', fuzzy : { maxEdits : 1 } },
                searchAfter  : 'tok1'
            });
            expect( buildAtlasSearchStages({ operator : { queryString : { query : 'title:foo', defaultPath : 'title' } } }).stage.$search.queryString ).toBeDefined();
            expect( buildAtlasSearchStages({ compound : { must : [{ text : { query : 'Sample', path : 'title' } }] } }).stage.$search.compound ).toBeDefined();

            // Act 1: model.search() executes Stage-0 $search and preserves searchScore & searchHighlights on picked DTO
            let capturedSearchPipe: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                capturedSearchPipe = p;

                return mock.makeCursor([
                    {
                        _id                 : 'c1',
                        title               : 'Vector Databases',
                        searchScore         : 4.25,
                        searchHighlights    : [{ path : 'title', texts : [{ value : 'Vector', type : 'hit' }] }],
                        searchSequenceToken : 'tok-next'
                    }
                ]);
            });

            const searchResults = await catalog.search({
                index                  : 'catalog_search',
                text                   : { query : 'vector', path : [ 'title' ] },
                includeScore           : true,
                includeHighlights      : true,
                includePaginationToken : true
            });

            expect( Object.keys( capturedSearchPipe[0] )).toEqual([ '$search' ]);
            expect( searchResults[0] ).toMatchObject({
                id                  : 'c1',
                title               : 'Vector Databases',
                searchScore         : 4.25,
                searchSequenceToken : 'tok-next'
            });

            // Act 2: model.vectorSearch() merges access + softDelete filter into Stage-0 $vectorSearch.filter
            let capturedVecPipe: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                capturedVecPipe = p;

                return mock.makeCursor([
                    { _id : 'c1', title : 'Vector Databases', vectorScore : 0.98 }
                ]);
            });

            const vecResults = await catalog.vectorSearch({
                index        : 'vec_idx',
                path         : 'embedding',
                queryVector  : [ 0.12, -0.34, 0.56 ],
                limit        : 5,
                filter       : { category : 'ai' } as any,
                includeScore : true
            });

            expect( Object.keys( capturedVecPipe[0] )).toEqual([ '$vectorSearch' ]);
            expect( JSON.stringify( capturedVecPipe[0].$vectorSearch.filter )).toContain( '"status":"active"' );
            expect( JSON.stringify( capturedVecPipe[0].$vectorSearch.filter )).toContain( '"category":"ai"' );
            expect( vecResults[0] ).toMatchObject({ id : 'c1', title : 'Vector Databases', vectorScore : 0.98 });
        });

        it( 'executes typed multi-slice facet() and declarative groupBy() aggregations', async() =>
        {
            // Arrange
            const models = new TestModels();
            const mock = makeCollectionMock( 'jobs_analytics', []);
            const jobs = defineModel<
                { _id : string, title : string, status : string, dept : string, salary : number },
                { id : string, title : string, status : string }
            >( models, mock.collection,
                {
                    converters :
                    {
                        card : { pick : [ 'title' ] }
                    }
                });

            // Direct unit checks on buildFacetStage & buildGroupByStages
            const facetStage = buildFacetStage({
                raw        : [{ $limit : 2 }],
                byStatus   : { sortByCount : '$status', limit : 5 },
                salaryBand : { bucket : { groupBy : 'salary', boundaries : [ 0, 100, 200 ], default : '200+', output : { count : { $sum : 1 } } } },
                autoBand   : { bucketAuto : { groupBy : 'salary', buckets : 3 } },
                deptGroup  : { group : { _id : '$dept', total : { $sum : 1 } } },
                total      : { count : 'n' }
            });
            expect( Object.keys( facetStage.stage.$facet )).toEqual([ 'raw', 'byStatus', 'salaryBand', 'autoBand', 'deptGroup', 'total' ]);

            const groupStages = buildGroupByStages({
                by     : [ 'dept', 'status' ],
                count  : 'headcount',
                sum    : { payroll : 'salary', rows : 1 },
                avg    : { avgSalary : 'salary' },
                min    : { minSalary : 'salary' },
                max    : { maxSalary : 'salary' },
                first  : { sampleTitle : 'title' },
                last   : { latestTitle : 'title' },
                having : { headcount : { $gte : 2 } },
                sort   : { headcount : -1 },
                skip   : 1,
                limit  : 10
            });
            expect( groupStages[0].$group._id ).toEqual({ dept : '$dept', status : '$status' });
            expect( groupStages.some( s => s.$match )).toBe( true );

            // Act 1: model.facet() converts DTO slices and unwraps { count: true }
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([
                {
                    items    : [{ _id : 'j1', title : 'Staff Eng', status : 'open' }],
                    byStatus : [{ _id : 'open', count : 1 }],
                    total    : [{ count : 1 }]
                }
            ]));

            const faceted = await jobs.facet({
                items    : { limit : 10, as : 'card' },
                byStatus : { sortByCount : 'status' },
                total    : { count : true }
            });

            expect( faceted.items ).toEqual([{ id : 'j1', title : 'Staff Eng' }]);
            expect( faceted.byStatus ).toEqual([{ _id : 'open', count : 1 }]);
            expect( faceted.total ).toEqual([{ count : 1 }]);

            // Act 2: model.groupBy()
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([
                { _id : 'eng', count : 4, avgSalary : 180000 }
            ]));

            const grouped = await jobs.groupBy({
                by    : 'dept',
                count : true,
                avg   : { avgSalary : 'salary' }
            });

            expect( grouped ).toEqual([{ _id : 'eng', count : 4, avgSalary : 180000 }]);
        });
    });

    describe( 'Phase 3.4 - Distributed RedisCacheStore, Singleflight Stampede Protection & ChangeStream Invalidation', () =>
    {
        it( 'operates RedisCacheStore (pipelined & fallback), singleflight getOrLoadAsync, InMemoryExternalCacheStore, and enableChangeStreamInvalidation()', async() =>
        {
            // Arrange: mock ioredis-like client
            const kv = new Map<string, string>();
            const sets = new Map<string, Set<string>>();

            const makePipeline = () =>
            {
                const cmds: Array<() => any> = [];
                const pipe =
                {
                    set( k: string, v: string )
                    {
                        cmds.push(() => { kv.set( k, v ); return 'OK' });

                        return pipe;
                    },
                    sadd( k: string, ...members: string[] )
                    {
                        cmds.push(() =>
                        {
                            const s = sets.get( k ) ?? new Set<string>();
                            members.forEach( m => s.add( m ));
                            sets.set( k, s );

                            return members.length;
                        });

                        return pipe;
                    },
                    pexpire()
                    {
                        cmds.push(() => 1 );

                        return pipe;
                    },
                    smembers( k: string )
                    {
                        cmds.push(() => Array.from( sets.get( k ) ?? []));

                        return pipe;
                    },
                    del( ...keys: string[] )
                    {
                        cmds.push(() =>
                        {
                            keys.forEach( k => { kv.delete( k ); sets.delete( k ) });

                            return keys.length;
                        });

                        return pipe;
                    },
                    async exec()
                    {
                        return cmds.map( fn => [ null, fn() ] as [ null, unknown ]);
                    }
                };

                return pipe;
            };

            const redisMock =
            {
                get      : vi.fn( async( k: string ) => kv.get( k ) ?? null ),
                mget     : vi.fn( async( ...keys: string[] ) => keys.map( k => kv.get( k ) ?? null )),
                set      : vi.fn( async( k: string, v: string ) => { kv.set( k, v ); return 'OK' }),
                del      : vi.fn( async( ...keys: string[] ) => { keys.forEach( k => { kv.delete( k ); sets.delete( k ) }); return keys.length }),
                sadd     : vi.fn( async( k: string, ...m: string[] ) => { const s = sets.get( k ) ?? new Set(); m.forEach( x => s.add( x )); sets.set( k, s ); return m.length }),
                smembers : vi.fn( async( k: string ) => Array.from( sets.get( k ) ?? [])),
                pexpire  : vi.fn( async() => 1 ),
                pipeline : vi.fn(() => makePipeline()),
                scan     : vi.fn( async( _cursor: string, _m: string, pattern: string ) =>
                {
                    const prefix = pattern.replace( /\*$/, '' );
                    const matched = [ ...kv.keys(), ...sets.keys() ].filter( k => k.startsWith( prefix ));

                    return [ '0', matched ] as [ string, string[] ];
                })
            };

            const store = new RedisCacheStore( redisMock, { prefix : 'test_app' });
            const oid = new ObjectId();
            const now = new Date( '2026-05-01T12:00:00.000Z' );

            // Act 1: set, get (preserving Date & ObjectId!), setMany, getMany, invalidateIds, clear
            await store.set( 'dto:1', { id : '1', oid, createdAt : now }, 10_000, [ '1' ]);
            const loadedOne: any = await store.get( 'dto:1' );
            expect( loadedOne.oid ).toBeInstanceOf( ObjectId );
            expect( loadedOne.createdAt ).toEqual( now );

            await store.setMany([
                { key : 'dto:2', value : { id : '2' }, ttl : 10_000, ids : [ '2' ] },
                { key : 'dto:3', value : { id : '3' }, ttl : 10_000, ids : [ '3' ] }
            ]);
            const batchLoaded = await store.getMany([ 'dto:2', 'dto:missing', 'dto:3' ]);
            expect( batchLoaded ).toEqual([{ id : '2' }, undefined, { id : '3' }]);

            const evictedKeys = await store.invalidateIds([ '2' ]);
            expect( evictedKeys ).toContain( 'dto:2' );
            expect( await store.get( 'dto:2' )).toBeUndefined();

            await store.clear();
            expect( await store.get( 'dto:3' )).toBeUndefined();

            // Act 2: Singleflight stampede coalescing on ModelCache.getOrLoadAsync + InMemoryExternalCacheStore
            const memStore = new InMemoryExternalCacheStore();
            const l1Cache = new ModelCache({ ttl : 10_000, namespace : 'tenant1', singleflight : true, store : memStore });
            let loaderCalls = 0;

            const [ r1, r2, r3 ] = await Promise.all([
                l1Cache.getOrLoadAsync( 'dto:hot', [ 'hot' ], async() =>
                {
                    loaderCalls++;
                    await new Promise( r => setTimeout( r, 20 ));

                    return { id : 'hot', value : 42 };
                }),
                l1Cache.getOrLoadAsync( 'dto:hot', [ 'hot' ], async() =>
                {
                    loaderCalls++;

                    return { id : 'hot', value : 99 };
                }),
                l1Cache.getOrLoadAsync( 'dto:hot', [ 'hot' ], async() =>
                {
                    loaderCalls++;

                    return { id : 'hot', value : 100 };
                })
            ]);

            expect( loaderCalls ).toBe( 1 );
            expect( r1 ).toEqual({ id : 'hot', value : 42 });
            expect( r2 ).toEqual({ id : 'hot', value : 42 });
            expect( r3 ).toEqual({ id : 'hot', value : 42 });

            // Act 3: Cross-node local L1 eviction via models.enableChangeStreamInvalidation()
            const models = new TestModels();
            const mock = makeCollectionMock( 'live_items', [{ _id : 'x1', name : 'Cached' }]);
            ( models as any ).client.db = vi.fn().mockReturnValue( mock.dbMock );

            const liveItems = defineModel<{ _id : string, name : string }, { id : string, name : string }>( models, mock.collection,
                {
                    cache : { ttl : 60_000, store : memStore }
                });

            await liveItems.primeCache( 'x1', { id : 'x1', name : 'Cached' });
            expect( liveItems.cacheStats().size ).toBe( 1 );

            const stream = models.enableChangeStreamInvalidation();
            mock.getStream().emitChange({
                operationType : 'update',
                ns            : { db : 'app', coll : 'live_items' },
                documentKey   : { _id : 'x1' }
            });
            await new Promise( r => setTimeout( r, 15 ));

            expect( liveItems.cacheStats().size ).toBe( 0 );
            await stream.close();
            await models.shutdown();
        });
    });

    describe( 'Phase 3.5 - Application-Layer Field-Level Encryption & Blind Indexes', () =>
    {
        it( 'encrypts/decrypts fields with AES-256-GCM AAD, rotates keys cleanly, computes HMAC blind indexes, and wires model hooks end-to-end', async() =>
        {
            // Arrange
            const keyV1 = Buffer.alloc( 32, 0x11 );
            const keyV2 = Buffer.alloc( 32, 0x22 );
            const blindIndexKey = Buffer.alloc( 32, 0x33 );

            const cipherV1 = createFieldCipher({ key : keyV1.toString( 'hex' ), keyId : 'v1', blindIndexKey });
            const cipherV2 = createFieldCipher({ key : keyV2.toString( 'base64' ), keyId : 'v2', previousKeys : { v1 : keyV1 }, blindIndexKey });

            // Validation guards on bad keyId
            expect(() => createFieldCipher({ key : 'passphrase-derived', keyId : 'bad:id' })).toThrow( /keyId/ );

            // Act 1: Encrypt under v1, decrypt & rotate under v2, reject AAD mismatch and tampering
            const tokenV1 = cipherV1.encrypt({ ssn : '123-45-6789' }, 'users.identity' );
            expect( cipherV2.isEncrypted( tokenV1 )).toBe( true );
            expect( cipherV2.needsRotation( tokenV1 )).toBe( true );
            expect( cipherV2.decrypt( tokenV1, 'users.identity' )).toEqual({ ssn : '123-45-6789' });

            // Wrong AAD path fails authentication!
            expect(() => cipherV2.decrypt( tokenV1, 'users.wrongPath' )).toThrow();

            const tokenV2 = cipherV2.reencrypt( tokenV1, 'users.identity' );
            expect( cipherV2.needsRotation( tokenV2 )).toBe( false );
            expect( cipherV2.decrypt( tokenV2, 'users.identity' )).toEqual({ ssn : '123-45-6789' });

            // Document & update operator helpers
            const fieldSpecs = [{ field : 'email', blindIndexField : 'emailHash' }, 'profile.taxId' ] as const;
            const plainDoc: Record<string, any> = { email : 'Ada@Example.com', profile : { taxId : 'TX-99' } };
            const encDoc = encryptDocumentFields( plainDoc, cipherV2, fieldSpecs );
            expect( encDoc.email ).not.toBe( 'Ada@Example.com' );
            expect( typeof encDoc.emailHash ).toBe( 'string' );
            expect( decryptDocumentFields( encDoc, cipherV2, fieldSpecs )).toEqual( plainDoc );

            const encUpdate: any = encryptUpdateFields(
                { $set : { 'profile.taxId' : 'TX-100' }, $setOnInsert : { email : 'new@example.com' } },
                cipherV2,
                [ 'email', 'profile.taxId' ]
            );
            expect( cipherV2.isEncrypted( encUpdate.$set['profile.taxId'] )).toBe( true );
            expect( cipherV2.isEncrypted( encUpdate.$setOnInsert.email )).toBe( true );

            // Act 2: End-to-end model hooks + blind-index smartFilter
            const patientFieldSpecs = [{ field : 'email', blindIndexField : 'emailHash' }, 'ssn' ] as const;
            const encHooks = createFieldEncryptionHooks<{ _id : string, email : string, emailHash? : string, ssn : string }>({
                cipher : cipherV2,
                fields : patientFieldSpecs
            });

            const models = new TestModels();
            const mock = makeCollectionMock( 'patients', []);
            const patients = defineModel<
                { _id : string, email : string, emailHash? : string, ssn : string },
                { id : string, email : string, ssn : string },
                { byEmail : ( email: string | string[] ) => any }
            >( models, mock.collection,
                {
                    hooks        : encHooks,
                    smartFilters :
                    {
                        byEmail : createBlindIndexSmartFilter( cipherV2, 'emailHash', {
                            domain : 'email'
                        })
                    },
                    converters :
                    {
                        dto :
                        {
                            converter : dbe =>
                            {
                                const dec = decryptDocumentFields( dbe, cipherV2, patientFieldSpecs );

                                return { id : dec._id, email : dec.email, ssn : dec.ssn };
                            }
                        }
                    }
                });

            await patients.create({ email : 'Patient@Clinic.org', ssn : '999-00-1111' }, 'pat-1' );
            const storedInMongo = mock.docs[0];

            // Stored document in MongoDB has encrypted ciphertext and deterministic blind index!
            expect( storedInMongo.email ).not.toContain( 'Patient' );
            expect( storedInMongo.ssn ).not.toContain( '999' );
            expect( storedInMongo.emailHash ).toBe( cipherV2.blindIndex( 'patient@clinic.org', { domain : 'email' }));

            // Querying via smartFilter uses blind index equality and returns decrypted DTO!
            let capturedSmartPipe: any[] = [];
            mock.spies.aggregate.mockImplementationOnce(( p: any[] ) =>
            {
                capturedSmartPipe = p;

                return mock.makeCursor([ storedInMongo ]);
            });

            const found = await patients.list({ smartFilter : { byEmail : 'PATIENT@clinic.org' } });
            expect( JSON.stringify( capturedSmartPipe )).toContain( storedInMongo.emailHash );
            expect( found[0] ).toEqual({ id : 'pat-1', email : 'Patient@Clinic.org', ssn : '999-00-1111' });
        });

        it( 'covers encryption edge cases: default AAD, Uint8Array keys, nested blind indexes, malformed envelopes, and array smartFilter', () =>
        {
            const cipher = createFieldCipher({
                key  : new Uint8Array([ 1, 2, 3, 4, 5 ]),
                aad  : Buffer.from( 'default-aad' )
            });

            expect( cipher.activeKeyId ).toBe( 'k1' );
            expect( cipher.decrypt( 'plain-passthrough' )).toBe( 'plain-passthrough' );
            expect(() => cipher.decrypt( 'enc:v1:bad' )).toThrow( /Malformed/ );
            expect(() => cipher.decrypt( 'enc:v1:unknownKey:a:b:c' )).toThrow( /Unknown encryption keyId/ );
            expect(() => cipher.decrypt( 'enc:v1:k1:a:b:c' )).toThrow( /Invalid encrypted field IV/ );

            const encVal = cipher.encrypt({ ok : true });
            expect( cipher.reencrypt( encVal )).toBe( encVal );
            expect( cipher.decrypt( encVal )).toEqual({ ok : true });

            // blindIndex options: normalize=false, custom fn, truncation length, null/undefined
            expect( cipher.blindIndex( null )).toHaveLength( 64 );
            expect( cipher.blindIndex( 'ABC', { normalize : false })).not.toBe( cipher.blindIndex( 'abc', { normalize : false }));
            expect( cipher.blindIndex( ' hello ', { normalize : s => s.trim(), length : 16 })).toHaveLength( 16 );

            // Nested blindIndexField + omitBlindIndexes=false + non-object inputs + plain update
            expect( encryptDocumentFields( null as any, cipher, [ 'a' ])).toBeNull();
            expect( decryptDocumentFields( null as any, cipher, [ 'a' ])).toBeNull();
            expect( encryptUpdateFields( null as any, cipher, [ 'a' ])).toBeNull();

            const nestedSpecs = [{ field : 'user.ssn', blindIndexField : 'meta.ssnHash', indexLength : 24 }] as const;
            const nestedEncrypted = encryptDocumentFields({ user : { ssn : '111' }, meta : { tag : 'v' }, nil : null }, cipher, [ ...nestedSpecs, 'nil' ]);
            expect( nestedEncrypted.meta.ssnHash ).toHaveLength( 24 );
            const nestedDecKeep = decryptDocumentFields( nestedEncrypted, cipher, nestedSpecs, false );
            expect( nestedDecKeep.user.ssn ).toBe( '111' );
            expect( nestedDecKeep.meta.ssnHash ).toHaveLength( 24 );

            const plainUpd: any = encryptUpdateFields({ 'user.ssn' : '222' }, cipher, nestedSpecs );
            expect( cipher.isEncrypted( plainUpd['user.ssn'] )).toBe( true );

            const hooks = createFieldEncryptionHooks({ cipher, fields : [ 'ssn' ] });
            expect( hooks.beforeCreate({})).toBeUndefined();
            expect( hooks.beforeUpdate({})).toBeUndefined();

            const byHash = createBlindIndexSmartFilter( cipher, 'ssnHash' );
            expect( byHash([ 'a', 'b' ]).filter.ssnHash.$in ).toHaveLength( 2 );
        });
    });

    describe( 'Exhaustive Branch Coverage for Cache, Search, Helpers, Validation, Access & Registry', () =>
    {
        it( 'covers InMemoryExternalCacheStore eviction/TTL, node-redis RedisCacheStore variants, and ModelCache non-singleflight & delegate paths', async() =>
        {
            // 1. InMemoryExternalCacheStore: prefix, maxSize eviction, overwrite, TTL expiry, setMany, getMany, delete, invalidateIds, clear
            const mem = new InMemoryExternalCacheStore({ prefix : 'ns:', maxSize : 2, defaultTTL : 15 });
            await mem.set( 'k1', { a : 1 }, 500, [ 'id1' ]);
            await mem.set( 'k1', { a : 2 }, 500, [ 'id1' ]);
            await mem.set( 'k2', { b : 2 }, 500, [ 'id2' ]);
            await mem.set( 'k3', { c : 3 }, 500, [ 'id3' ]);
            expect( mem.size ).toBe( 2 );
            expect( await mem.get( 'k1' )).toBeUndefined();

            await mem.set( 'exp', { z : 1 }, 5, [ 'idExp' ]);
            await new Promise( r => setTimeout( r, 12 ));
            expect( await mem.get( 'exp' )).toBeUndefined();

            await mem.setMany([
                { key : 'm1', value : 10, ids : [ 'idM1' ] },
                { key : 'm2', value : 20, ids : [ 'idM2' ] }
            ], 500 );
            expect( await mem.getMany([ 'm1', 'm2' ])).toEqual([ 10, 20 ]);
            expect( await mem.invalidateIds([ 'idM1', 'unknown' ])).toEqual([ 'm1' ]);
            await mem.delete([ 'm2', 'missing' ]);
            await mem.delete( 'm2' );
            await mem.clear();
            expect( mem.size ).toBe( 0 );

            // 2. node-redis style client (mGet, pSetEx, sAdd, sMembers, pExpire, keys, array del) + fallback client without mGet/mget
            const kv = new Map<string, string>();
            const tags = new Map<string, Set<string>>();
            const nodeRedis =
            {
                get      : vi.fn( async( k: string ) => kv.get( k ) ?? null ),
                mGet     : vi.fn( async( keys: string[] ) => keys.map( k => kv.get( k ) ?? null )),
                set      : vi.fn( async( k: string, v: string ) => { kv.set( k, v ); return 'OK' }),
                pSetEx   : vi.fn( async( k: string, _ms: number, v: string ) => { kv.set( k, v ); return 'OK' }),
                del      : vi.fn( async( keys: string | string[] ) =>
                {
                    const arr = Array.isArray( keys ) ? keys : [ keys ];
                    arr.forEach( k => { kv.delete( k ); tags.delete( k ) });

                    return arr.length;
                }),
                sAdd     : vi.fn( async( k: string, members: string | string[] ) =>
                {
                    const s = tags.get( k ) ?? new Set<string>();
                    ( Array.isArray( members ) ? members : [ members ]).forEach( m => s.add( m ));
                    tags.set( k, s );
                }),
                sMembers : vi.fn( async( k: string ) => Array.from( tags.get( k ) ?? [])),
                pExpire  : vi.fn( async() => 1 ),
                keys     : vi.fn( async( p: string ) => [ ...kv.keys(), ...tags.keys() ].filter( k => k.startsWith( p.replace( /\*$/, '' ))))
            };

            const nrStore = new RedisCacheStore( nodeRedis as any, { clientStyle : 'node-redis', defaultTTL : 0 });
            await nrStore.set( 'a', { x : 1 }, 0, [ '1' ]);
            await nrStore.set( 'b', { x : 2 }, 1000, [ '2' ]);
            expect( await nrStore.getMany([])).toEqual([]);
            expect( await nrStore.getMany([ 'a', 'b' ])).toEqual([{ x : 1 }, { x : 2 }]);
            expect( await nrStore.invalidateIds([])).toEqual([]);
            await nrStore.delete( 'a' );
            await nrStore.clear();
            expect( await nrStore.get( 'b' )).toBeUndefined();

            // Minimal Redis client (psetex, no mGet/mget, no sMembers/smembers)
            const minimalRedis =
            {
                get    : vi.fn( async( k: string ) => kv.get( k ) ?? null ),
                set    : vi.fn( async( k: string, v: string ) => { kv.set( k, v ); return 'OK' }),
                psetex : vi.fn( async( k: string, _ms: number, v: string ) => { kv.set( k, v ); return 'OK' }),
                del    : vi.fn( async( ...keys: string[] ) => keys.forEach( k => kv.delete( k )))
            };
            const minStore = new RedisCacheStore( minimalRedis as any, { clientStyle : 'ioredis' });
            await minStore.set( 'c', { y : 3 }, 500, [ '3' ]);
            expect( await minStore.getMany([ 'c' ])).toEqual([{ y : 3 }]);
            await minStore.invalidateIds([ '3' ]);

            // 3. ModelCache: namespace getter, singleflight: false, clearLocal, clearAsync without store, custom prototype clone, extractTargetIdsFromFilter branches
            class CustomDto
            {
                label: string;
                constructor( label: string ){ this.label = label }
            }

            const ext = new InMemoryExternalCacheStore();
            const nsCache = new ModelCache({ namespace : 'appA', singleflight : false, store : ext, sliding : true, maxTTL : 5000, maxSize : 3 });
            expect( nsCache.namespace ).toBe( 'appA' );

            const loaded = await nsCache.getOrLoadAsync( 'dto:1', [ '1' ], async() => new CustomDto( 'hello' ));
            expect( loaded ).toBeInstanceOf( CustomDto );
            nsCache.clearLocal();
            const fromL2 = await nsCache.getAsync<CustomDto>( 'dto:1', [ '1' ]);
            expect( fromL2 ).toBeInstanceOf( CustomDto );
            nsCache.clear();

            const localOnly = new ModelCache({ ttl : 1000 });
            localOnly.set( 'dto:x', { v : 1 }, [ 'x' ]);
            await localOnly.clearAsync();
            expect( localOnly.stats().size ).toBe( 0 );

            const oidHex = new ObjectId().toHexString();
            expect( extractTargetIdsFromFilter({ filter : { id : { $eq : { $oid : oidHex } } } }, '_id', String )).toEqual([ oidHex ]);
            expect( extractTargetIdsFromFilter({ $or : [{ _id : '1' }, { _id : '2' }] }, '_id', String )).toEqual([ '1', '2' ]);
        });

        it( 'covers search/groupBy/facet variations, PropertyModel search/vectorSearch/facet/groupBy, and mongo/prefix helper stages', async() =>
        {
            // PipelineBuilder rejects simultaneous search + vectorSearch
            const pb = new PipelineBuilder();
            await expect( pb.pipeline({
                search       : { text : { query : 'hi', path : 'title' } },
                vectorSearch : { index : 'v', path : 'emb', queryVector : [ 0.1 ], limit : 2 }
            })).rejects.toThrow( /Cannot combine search/ );

            // buildFacetStage full options & buildGroupByStages string/array accumulators + default count sort
            const fBuilt = buildFacetStage({
                filtered :
                {
                    filter     : { active : true },
                    sort       : { score : -1 },
                    skip       : 2,
                    limit      : 5,
                    projection : { title : 1 },
                    pipeline   : [{ $addFields : { flag : true } }]
                }
            });
            expect( fBuilt.stage.$facet.filtered ).toHaveLength( 6 );

            const gBuilt = buildGroupByStages({
                by    : 'category',
                count : true,
                sum   : 'price',
                avg   : [ 'price', 'tax' ]
            });
            expect( gBuilt.some( s => s.$sort )).toBe( true );

            // PropertyModel search, vectorSearch, facet, groupBy & multi-level create
            const models = new TestModels();
            const mock = makeCollectionMock( 'orgs', [
                {
                    _id   : 'org-1',
                    teams : [{ id : 'team-1', members : [{ id : 'm-1', name : 'Alice', role : 'eng' }] }]
                }
            ]);

            defineModel<{ _id : string, teams : any[] }, { id : string }>( models, mock.collection, {});
            const members = definePropertyModel<
                { _id : string, teams : Array<{ id : string, members : Array<{ id : string, name : string, role : string }> }> },
                { id : string, name : string, role : string },
                { id : string, name : string, role : string }
            >( models, mock.collection, { path : 'teams[].members[]' });

            await members.create( 'team-1', { name : 'Bob', role : 'pm' }, 'm-2' );
            expect( mock.spies.updateOne ).toHaveBeenCalled();

            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 'm-1', name : 'Alice', role : 'eng', searchScore : 1.5 }]));
            const pSearch = await members.search({ text : { query : 'Alice', path : 'teams.members.name' }, includeScore : true });
            expect( pSearch[0] ).toMatchObject({ id : 'm-1', searchScore : 1.5 });

            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 'm-1', name : 'Alice', role : 'eng', vectorScore : 0.9 }]));
            const pVec = await members.vectorSearch({ index : 'v', path : 'teams.members.emb', queryVector : [ 0.5 ], limit : 3, includeScore : true });
            expect( pVec[0] ).toMatchObject({ id : 'm-1', vectorScore : 0.9 });

            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ roles : [{ _id : 'eng', count : 1 }] }]));
            const pFacet = await members.facet({ roles : { sortByCount : 'role' } });
            expect( pFacet.roles ).toEqual([{ _id : 'eng', count : 1 }]);

            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ role : 'eng', count : 1 }]));
            const pGroup = await members.groupBy({ by : 'role', count : true });
            expect( pGroup ).toEqual([{ role : 'eng', count : 1 }]);

            // collectAddedFields, getUsedFields, mergeComputedProperties, mergeProperties
            expect( collectAddedFields([
                { $lookup : { from : 'other', as : 'joined' } },
                { $facet : { f1 : [], f2 : [] } },
                { $search : { text : { query : 'a', path : 'b' } } },
                { $unset : [] }
            ])).toEqual( expect.arrayContaining([ 'joined', 'f1', 'f2' ]));

            const usedInfo = getUsedFields([
                { $sortByCount : '$status' },
                { $facet : { sub : [{ $match : { category : 'books' } }] } },
                { $search : { text : { query : 'a', path : 'b' } } }
            ]);
            expect( usedInfo.used ).toEqual( expect.arrayContaining([ 'status', 'category' ]));

            expect( mergeComputedProperties({ a : { fields : {}, pipeline : [] } })).toEqual({});
            expect( mergeProperties({ a : { $gt : 1 } }, { a : new Date( 0 ) })).toMatchObject({ a : { $gt : 1, $eq : new Date( 0 ) } });
            expect( mergeProperties({ a : 1 }, { a : 2 })).toBe( false );
        });

        it( 'covers Standard Schema v1, safeParseAsync, parse-only schemas, AccessControl async defaults/legacy hasPolicy, bulkWrite partial retry, and syncValidators', async() =>
        {
            // 1. Standard Schema v1 + JSON Schema generator + $min/$max/$mul non-numeric check
            const stdSchema =
            {
                '~standard' :
                {
                    version    : 1 as const,
                    vendor     : 'custom',
                    jsonSchema :
                    {
                        input : () => ({
                            type       : 'object',
                            required   : [ 'name' ],
                            properties : { name : { type : 'string' }, score : { type : 'number' } }
                        })
                    },
                    validate : async( val: any ) =>
                    {
                        const issues: any[] = [];

                        if( !val || typeof val.name !== 'string' || val.name.length === 0 )
                        {
                            issues.push({ message : 'Bad name', path : [{ key : 'name' }] });
                        }

                        if( val?.score !== undefined && typeof val.score !== 'number' )
                        {
                            issues.push({ message : 'Bad score', path : 'score' });
                        }

                        return issues.length > 0 ? { issues } : { value : val };
                    }
                }
            };

            const asyncSafeSchema =
            {
                safeParseAsync : async( val: any ) => ( typeof val?.count === 'number'
                    ? { success : true, data : val }
                    : { success : false, error : { issues : [{ message : 'Bad count', path : [ 'count' ] }] } })
            };

            const parseOnlySchema =
            {
                parse : ( val: any ) =>
                {
                    if( !val?.req ){ throw new Error( 'Missing req' ) }

                    return val;
                }
            };

            const updStd = createPartialUpdateValidator( stdSchema as any );
            await expect( updStd({ $mul : { name : 2 } }, { operation : 'update', isUpdateOperator : true })).rejects.toThrow( /non-numeric/ );
            await expect( updStd({ $min : { score : 'nope' } }, { operation : 'update', isUpdateOperator : true })).rejects.toThrow( /Bad score/ );
            await expect( updStd({ $max : { score : 10 } }, { operation : 'update', isUpdateOperator : true })).resolves.toMatchObject({ $max : { score : 10 } });

            const updAsync = createPartialUpdateValidator( asyncSafeSchema as any );
            await expect( updAsync({ count : 'bad' }, { operation : 'update', isUpdateOperator : false })).rejects.toThrow( /Bad count/ );

            const updParse = createPartialUpdateValidator( parseOnlySchema as any );
            await expect( updParse({ other : 1 }, { operation : 'update', isUpdateOperator : false })).resolves.toEqual({ other : 1 });

            // 2. AccessControl: async defaults function + legacy filterOverridden hasPolicy
            const ac = new AccessControl({
                model            : {},
                filterOverridden : true,
                config           : { defaults : async({ operation }) => ( operation === 'read' ? 'dyn' : undefined ) },
                invokeFilter     : async name => ( name === 'dyn' ? { active : true } : false )
            });
            expect( ac.hasPolicy( 'anything' )).toBe( true );
            expect( await ac.resolveOrDeny({ operation : 'read', method : 'list' })).toEqual({ denied : false, filter : { active : true } });
            expect( await ac.resolveOrDeny({ operation : 'delete', method : 'delete' })).toEqual({ denied : true });

            // 3. Model.bulkWrite partial auto-ID collision retry & models.syncValidators + watch + off
            const models = new TestModels();
            const listener = vi.fn();
            models.on( 'mutation', listener );
            models.off( 'mutation', listener );

            let bwSeq = 0;
            const bwIds = [ 'bw-1', 'bw-dup', 'bw-fresh' ];
            const mock = makeCollectionMock( 'bw_col', []);
            const bwModel = defineModel<{ _id : string, name : string, score? : number }, { id : string, name : string }>( models, mock.collection,
                {
                    schema : stdSchema as any,
                    id     : () => bwIds[bwSeq++] ?? `bw-${bwSeq}`,
                    dbeID  : x => String( x ),
                    dtoID  : x => String( x )
                });

            mock.spies.bulkWrite
                .mockRejectedValueOnce( Object.assign( new Error( 'E11000 bulk dup' ), {
                    code        : 11000,
                    keyPattern  : { _id : 1 },
                    writeErrors : [{ index : 1, code : 11000 }],
                    result      : { insertedCount : 1, matchedCount : 0, modifiedCount : 0, deletedCount : 0, upsertedCount : 0, upsertedIds : {} }
                }))
                .mockResolvedValueOnce({
                    insertedCount : 1,
                    matchedCount  : 0,
                    modifiedCount : 0,
                    deletedCount  : 0,
                    upsertedCount : 0,
                    upsertedIds   : {}
                });

            const bwRes = await bwModel.bulkWrite([
                { create : { data : { name : 'First' } } },
                { create : { data : { name : 'Second' } } }
            ]);
            expect( bwRes.insertedCount ).toBe( 2 );
            expect( bwRes.insertedIds ).toEqual([ 'bw-1', 'bw-fresh' ]);

            const valResults = await models.syncValidators({ dryRun : true });
            expect( valResults ).toHaveLength( 1 );
            expect( valResults[0]?.jsonSchema?.properties?.name ).toBeDefined();

            const s1 = models.enableChangeStreamInvalidation();
            const s2 = models.enableChangeStreamInvalidation();
            expect( s2 ).toBe( s1 );
            await s1.close();
        });

        it( 'covers option disambiguation predicates, _root sort-projection merging, $cursor setter, inherited access fallbacks, and container watch/multi-DB helpers', async() =>
        {
            // 1. isCreateOptionsObject & isFindOptionsObject exhaustive branches
            expect( isCreateOptionsObject( null )).toBe( false );
            expect( isCreateOptionsObject({})).toBe( false );
            expect( isCreateOptionsObject({ duplicateIgnore : 'yes' })).toBe( false );
            expect( isCreateOptionsObject({ maxRetries : '3' })).toBe( false );
            expect( isCreateOptionsObject({ verifyUniqueness : 1 })).toBe( false );
            expect( isCreateOptionsObject({ access : 123 })).toBe( false );
            expect( isCreateOptionsObject({ traceID : 123 })).toBe( false );
            expect( isCreateOptionsObject({ context : [] })).toBe( false );
            expect( isCreateOptionsObject({ session : { $eq : 1 } })).toBe( false );
            expect( isCreateOptionsObject({ duplicateIgnore : true, maxRetries : 2, verifyUniqueness : false, access : false, traceID : 't1', context : { a : 1 }, session : {} })).toBe( true );

            expect( isFindOptionsObject( null )).toBe( false );
            expect( isFindOptionsObject({ cursor : 123 })).toBe( false );
            expect( isFindOptionsObject({ cursorNullSafe : 'yes' })).toBe( false );
            expect( isFindOptionsObject({ includeDeleted : 1 })).toBe( false );
            expect( isFindOptionsObject({ maxTimeMS : Infinity })).toBe( false );
            expect( isFindOptionsObject({ access : 99 })).toBe( false );
            expect( isFindOptionsObject({ filter : { $eq : 'x' } })).toBe( false );
            expect( isFindOptionsObject({ smartFilter : { $gt : 1 } })).toBe( false );
            expect( isFindOptionsObject({ collation : 123 })).toBe( false );
            expect( isFindOptionsObject({ populate : 123 })).toBe( false );
            expect( isFindOptionsObject({ hint : { $bad : 1 } })).toBe( false );
            expect( isFindOptionsObject({ readPreference : { $bad : 1 } })).toBe( false );
            expect( isFindOptionsObject({
                filter         : { status : 'ok' },
                smartFilter    : { q : 'hi' },
                populate       : { path : 'author' },
                cursor         : 'next:abc',
                cursorNullSafe : true,
                includeDeleted : false,
                access         : 'open',
                traceID        : 'tr',
                context        : { k : 'v' },
                session        : {},
                collation      : { locale : 'en' },
                maxTimeMS      : 500,
                hint           : { status : 1 },
                readPreference : 'secondaryPreferred'
            })).toBe( true );

            const mergedFind = normalizeFindMatch(
                { filter : { a : 1 }, context : { x : 1 }, collation : 'en', maxTimeMS : 100, hint : 'idx', readPreference : 'primary', populate : 'rel', cursorNullSafe : true },
                { context : { y : 2 } }
            );
            expect( mergedFind.context ).toEqual({ x : 1, y : 2 });

            // 2. mergeSortIntoInclusionProjection (_root branches & mixed projection catch) + attachCursorToItem getter/setter
            expect( mergeSortIntoInclusionProjection({ title : 1 }, { '_root.createdAt' : -1, _id : 1 })).toEqual({ title : 1, _root : { createdAt : 1 } });
            expect( mergeSortIntoInclusionProjection({ title : 1, _root : { orgId : 1 } }, { '_root.createdAt' : -1 })).toEqual({ title : 1, _root : { orgId : 1, createdAt : 1 } });
            expect( mergeSortIntoInclusionProjection({ title : 1, _root : 1 }, { '_root.createdAt' : -1 })).toEqual({ title : 1, _root : 1 });
            expect( mergeSortIntoInclusionProjection({ a : 1, b : 0 }, { c : 1 })).toEqual({ a : 1, b : 0 });

            const dtoItem: any = attachCursorToItem({ id : '1' }, { _id : '1', score : 5 }, { score : -1, _id : 1 }, 'sec', true );
            expect( typeof dtoItem.$cursor ).toBe( 'string' );
            dtoItem.$cursor = 'override';
            expect( dtoItem.$cursor ).toBe( 'override' );

            // 3. AccessControl fallback branches: filter result, false result, and undefined default
            const acFilterFallback = new AccessControl({
                model  : {},
                config : { filters : { defPol : () => ({ org : 'o1' }) }, defaults : { read : 'defPol' } },
                invokeFilter : async() => ({})
            });
            acFilterFallback.setFallbackOnUnknownPolicy(() => true );
            expect( await acFilterFallback.resolveOrDeny({ operation : 'read', method : 'list', access : 'parentOnly' }))
                .toEqual({ denied : false, filter : { org : 'o1' } });

            const acDenyFallback = new AccessControl({
                model  : {},
                config : { filters : { denyDef : () => false }, defaults : { read : 'denyDef' } },
                invokeFilter : async() => ({})
            });
            acDenyFallback.setFallbackOnUnknownPolicy(() => true );
            expect( await acDenyFallback.resolveOrDeny({ operation : 'read', method : 'list', access : 'parentOnly' }))
                .toEqual({ denied : true });

            // 4. Container getCollectionModels merged lookup, watch forwarding, and getMany queryExecutionOptions
            const host = new TestModels();
            const mA = makeCollectionMock( 'events', [{ _id : 'e1', name : 'Ev1' }], 'db1' );
            const mB = makeCollectionMock( 'events', [{ _id : 'e2', name : 'Ev2' }], 'db2' );
            const evA = defineModel<{ _id : string, name : string }, { id : string, name : string }>( host, mA.collection, {});
            defineModel<{ _id : string, name : string }, { id : string, name : string }>( host, mB.collection, {});

            expect( host.getCollectionModels( 'events' )?.size ).toBe( 2 );

            const gotMany = await evA.getMany([ 'e1' ], { collation : 'en', maxTimeMS : 200, hint : 'idx_1', readPreference : 'primary' });
            expect( gotMany ).toHaveLength( 1 );

            const watchChanges: any[] = [];
            const watchErrors: Error[] = [];
            const containerStream = host.watch({
                onChange : ev => { watchChanges.push( ev ) },
                onError  : err => { watchErrors.push( err ) }
            });
            mA.getStream().emitChange({ operationType : 'insert', documentKey : { _id : 'e3' }, fullDocument : { _id : 'e3', name : 'Ev3' } });
            mA.getStream().emitError( new Error( 'watch-err' ));
            await new Promise( r => setTimeout( r, 15 ));
            await containerStream.close();

            expect( watchChanges ).toHaveLength( 1 );
            expect( watchErrors ).toHaveLength( 1 );
        });

        it( 'covers PropertyModel versioning conflicts, single-object subdocs, softDelete/restoreMany, and auto-ID collision exhaustion', async() =>
        {
            const models = new TestModels();
            const errorListener = vi.fn();
            const mutationListener = vi.fn();
            models.on( 'error', errorListener );
            models.on( 'mutation', mutationListener );

            // 1. PropertyModel (leaf array) with versioning + softDelete + cache + auto-ID retry/exhaustion
            let propIdSeq = 0;
            const propIds = [ 'dup-1', 'ok-2', 'dup-a', 'dup-b', 'dup-c' ];
            const mock = makeCollectionMock( 'projects', [
                {
                    _id      : 'p1',
                    settings : { id : 's1', theme : 'dark', version : 1 },
                    tasks    : [
                        { id : 't1', title : 'Task 1', version : 2, deletedAt : null },
                        { id : 't-del', title : 'Deleted Task', version : 1, deletedAt : new Date() }
                    ]
                }
            ]);

            defineModel<{ _id : string, settings? : any, tasks : any[] }, { id : string }>( models, mock.collection, {});

            const tasks = definePropertyModel<
                { _id : string, settings? : any, tasks : Array<{ id : string, title : string, version? : number, deletedAt? : Date | null }> },
                { id : string, title : string, version? : number, deletedAt? : Date | null },
                { id : string, title : string, version? : number }
            >( models, mock.collection,
                {
                    path       : 'tasks[]',
                    versioning : true,
                    softDelete : { field : 'deletedAt' },
                    cache      : true,
                    id         : () => propIds[propIdSeq++] ?? `gen-${propIdSeq}`
                });

            // Auto-ID collision retry on E11000 id duplicate, then exhausting retries -> ModelIdCollisionError
            mock.spies.updateOne
                .mockRejectedValueOnce( Object.assign( new Error( 'E11000 id dup' ), { code : 11000, keyPattern : { 'tasks.id' : 1 } }))
                .mockResolvedValueOnce({ matchedCount : 1, modifiedCount : 1 });
            const retriedPropId = await tasks.create( 'p1', { title : 'Retried' }, undefined, { maxRetries : 2, verifyUniqueness : false });
            expect( retriedPropId ).toBe( 'ok-2' );

            mock.spies.updateOne.mockRejectedValue( Object.assign( new Error( 'E11000 id dup always' ), { code : 11000, keyPattern : { id : 1 } }));
            await expect( tasks.create( 'p1', { title : 'Exhausted' }, undefined, { maxRetries : 1, verifyUniqueness : false }))
                .rejects.toThrow( ModelIdCollisionError );
            mock.spies.updateOne.mockReset();

            // Version conflict branch 1: matchedIds=['t1'], updateOne matchedCount === 0 while subdoc exists (#subdocExistsWithoutVersion -> true)
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 't1' }]));
            mock.spies.updateOne.mockResolvedValueOnce({ matchedCount : 0, modifiedCount : 0 });
            await expect( tasks.update( 't1', { title : 'Stale' }, { expectedVersion : 1 }))
                .rejects.toThrow( ModelVersionConflictError );

            // Version conflict branch 2: matchedIds=['t1'], isLeafArray && matchedCount > 0 && modifiedCount === 0 -> throws ModelVersionConflictError
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 't1' }]));
            mock.spies.updateOne.mockResolvedValueOnce({ matchedCount : 1, modifiedCount : 0 });
            await expect( tasks.update( 't1', { title : 'ArrayFilterMiss' }, { expectedVersion : 1 }))
                .rejects.toThrow( ModelVersionConflictError );

            // #subdocExistsWithoutVersion skips soft-deleted subdoc -> returns matchedRootCount: 0 without throwing conflict
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([]));
            const softSkipped = await tasks.update( 't-del', { title : 'Gone' }, { expectedVersion : 99 });
            expect( softSkipped.matchedRootCount ).toBe( 0 );

            // PropertyModel softDelete: deleteMany with matching IDs, deleteMany with empty matched IDs, and restoreMany
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 't1' }]));
            mock.spies.updateMany.mockResolvedValueOnce({ matchedCount : 1, modifiedCount : 1 });
            expect( await tasks.deleteMany([ 't1' ])).toBe( 1 );

            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([]));
            expect( await tasks.deleteMany([ 'missing-id' ])).toBe( 0 );

            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 't-del' }]));
            mock.spies.updateMany.mockResolvedValueOnce({ matchedCount : 1, modifiedCount : 1 });
            expect( await tasks.restoreMany([ 't-del' ])).toBe( 1 );

            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([]));
            expect( await tasks.restoreMany([ 'none' ])).toBe( 0 );

            // 2. Single-object (non-array) PropertyModel: create ($set), versioned update (!isLeafArray), delete ($unset), restore without softDelete, syncValidator without schema
            const settings = definePropertyModel<
                { _id : string, settings? : { id : string, theme : string, version? : number }, tasks : any[] },
                { id : string, theme : string, version? : number },
                { id : string, theme : string, version? : number }
            >( models, mock.collection,
                {
                    path       : 'settings',
                    versioning : true
                });

            expect( await settings.restore( 's1' )).toBe( false );
            expect( await settings.restoreMany([ 's1' ])).toBe( 0 );
            const drySync = await settings.syncValidator({ dryRun : true });
            expect( drySync.applied ).toBe( false );
            expect( drySync.jsonSchema ).toBeUndefined();

            mock.spies.updateOne.mockResolvedValue({ matchedCount : 1, modifiedCount : 1 });
            await settings.create( 'p1', { theme : 'light' }, 's1' );
            mock.spies.aggregate.mockImplementationOnce(() => mock.makeCursor([{ id : 's1' }]));
            await settings.update( 's1', { theme : 'solarized' }, { expectedVersion : 1 });
            const singleMatch = mock.spies.updateOne.mock.calls.at( -1 )?.[0];
            expect( singleMatch ).toMatchObject({ 'settings.id' : 's1', 'settings.version' : 1 });
            await settings.delete( 's1' );

            // 3. Model upsert initialVersion with extra $inc field, createMany collision exhaustion, and bulkWrite upsertedIds + collision exhaustion
            let mSeq = 0;
            const mMock = makeCollectionMock( 'counters', []);
            const counters = defineModel<{ _id : string, views : number, title? : string, version? : number }, { id : string, views : number }>(
                models,
                mMock.collection,
                {
                    versioning : { field : 'version', initialVersion : 0 },
                    id         : () => `cid-${++mSeq}`,
                    dbeID      : x => String( x ),
                    dtoID      : x => String( x )
                }
            );

            mMock.spies.findOne.mockResolvedValueOnce( null );
            mMock.spies.updateOne.mockResolvedValueOnce({ matchedCount : 0, modifiedCount : 0, upsertedCount : 1, upsertedId : 'c1' });
            await counters.upsert( 'c1', { $inc : { views : 3 }, $set : { title : 'First' } } as any );
            const upsertOps = mMock.spies.updateOne.mock.calls.at( -1 )?.[1] as any;
            expect( upsertOps.$inc ).toEqual({ views : 3 });
            expect( upsertOps.$setOnInsert ).toMatchObject({ version : 0 });

            mMock.spies.insertMany.mockRejectedValue( Object.assign( new Error( 'E11000 _id dup' ), { code : 11000, keyPattern : { _id : 1 } }));
            await expect( counters.createMany([{ views : 1 }], { maxRetries : 1, verifyUniqueness : false }))
                .rejects.toThrow( ModelIdCollisionError );
            mMock.spies.insertMany.mockReset();

            mMock.spies.bulkWrite
                .mockRejectedValueOnce( Object.assign( new Error( 'E11000 bulk dup' ), {
                    code        : 11000,
                    keyPattern  : { _id : 1 },
                    writeErrors : [{ err : { index : 1 } }],
                    result      : { insertedCount : 0, matchedCount : 0, modifiedCount : 0, deletedCount : 0, upsertedCount : 1, upsertedIds : { 0 : 'u-0' } }
                }))
                .mockResolvedValueOnce({
                    insertedCount : 1,
                    matchedCount  : 0,
                    modifiedCount : 0,
                    deletedCount  : 0,
                    upsertedCount : 1,
                    upsertedIds   : { 1 : 'u-2' }
                });
            const bwAccum = await counters.bulkWrite([
                { update : { match : 'u-0', update : { views : 1 }, upsert : true } },
                { create : { data : { views : 2 } } },
                { update : { match : 'u-2', update : { views : 3 }, upsert : true } }
            ], { maxRetries : 2, verifyUniqueness : false });
            expect( bwAccum.upsertedIds ).toEqual({ 0 : 'u-0', 2 : 'u-2' });

            mMock.spies.bulkWrite.mockRejectedValue( Object.assign( new Error( 'E11000 bulk dup always' ), {
                code        : 11000,
                keyPattern  : { _id : 1 },
                writeErrors : [{ index : 0 }]
            }));
            await expect( counters.bulkWrite([{ create : { data : { views : 9 } } }], { maxRetries : 1, verifyUniqueness : false }))
                .rejects.toThrow( ModelIdCollisionError );

            expect( errorListener ).toHaveBeenCalled();
            expect( mutationListener ).toHaveBeenCalled();
        });

        it( 'covers optimizeMatch/subfilter/getUsedFields edge cases, AsyncIterable PropertyModel.watch, and backward stream populate & observability query contexts', async() =>
        {
            // 1. optimizeMatch & cleanFilterForOptimizer edge branches
            expect( optimizeMatch( undefined as any )).toBeUndefined();
            expect( optimizeMatch({ onlyUndef : undefined })).toEqual({});
            expect( optimizeMatch({ a : 1, b : undefined, c : 2 })).toMatchObject({ a : 1, c : 2 });
            expect( optimizeMatch({ a : 1, $and : [], tail : 3 })).toMatchObject({ a : 1, tail : 3 });
            expect( optimizeMatch({ a : 1, $or : [{ x : 1, y : undefined }], tail : 2 })).toBeDefined();
            expect( optimizeMatch({ a : 1, nested : { x : undefined }, keep : { k : 1, drop : undefined }, after : 4 }))
                .toMatchObject({ a : 1, keep : { k : 1 }, after : 4 });
            expect( optimizeMatch({ $expr : undefined, a : 1 })).toMatchObject({ a : 1 });

            // 2. subfilter / splitFilterToStages: $or preservation, $nin / $not.$in -> $elemMatch, leaf $in, nested breaking operator
            const paths = [
                { path : 'sections', array : true },
                { path : 'items', array : true }
            ];
            const stages = splitFilterToStages({
                $or                    : [{ orgId : 'o1' }, { orgId : 'o2' }],
                $and                   : [{ status : 'active' }],
                'sections.items.tag'   : { $in : [ 'featured' ] },
                'sections.items.block' : { $not : { $in : [ 'banned' ] } },
                'sections.meta'        : { nested : { $ne : 'skip' } }
            } as any, paths );
            expect( stages ).toHaveLength( 3 );
            expect( stages[0] ).toMatchObject({ orgId : { $in : [ 'o1', 'o2' ] } });
            expect( subfilter({ $or : [{ orgId : 'o1' }, { orgId : 'o2' }] }, '', 'sections', paths ))
                .toEqual({ $or : [{ orgId : 'o1' }, { orgId : 'o2' }] });
            expect( subfilter({ a : 1 }, 'sections', 'sections', paths )).toEqual({ a : 1 });

            // 3. collectAddedFields & getUsedFields edge branches ($addFields unknown, $group without _id, $match unknown, $replaceWith, unsupported stage throws)
            expect( collectAddedFields([
                { $project : { keep : 1 } },
                { $unset : 'keep' },
                { $addFields : { computedX : 1 } }
            ])).toContain( 'computedX' );
            expect(() => collectAddedFields([{ $totallyUnsupported : {} }])).toThrow( /Unsupported pipeline stage/ );

            const used = getUsedFields([
                { $match : { $text : { $search : 'hello' }, category : 'tech' } },
                { $group : { sumVal : { $sum : '$amount' } } },
                { $replaceWith : { renamed : '$sumVal', $literalKeep : 1 } }
            ]);
            expect( used.used ).toEqual( expect.arrayContaining([ 'category', 'amount' ]));
            expect( used.ignored ).toContain( 'renamed' );
            expect(() => getUsedFields([{ $totallyUnsupported : {} }])).toThrow( /Unsupported pipeline stage/ );

            // 4. PropertyModel.watch() with AsyncIterable-only rawWatch + updateDescription prefix filtering + error forwarding
            const models = new TestModels();
            const queryEvents: any[] = [];
            const errEvents: any[] = [];
            models.on( 'query', ev => { queryEvents.push( ev ) });
            models.on( 'error', ev => { errEvents.push( ev ) });

            const authorMock = makeCollectionMock( 'authors', [{ _id : 'u1', name : 'Ada' }, { _id : 'u2', name : 'Grace' }]);
            const postMock = makeCollectionMock( 'posts_obs', [
                { _id : 'p1', authorId : 'u1', comments : [{ id : 'c1', body : 'Hi' }] },
                { _id : 'p2', authorId : 'u2', comments : [] }
            ]);

            // Override watch on postMock to return an AsyncIterable WITHOUT .on()!
            let closeSpy = 0;
            ( postMock.collection as any ).watch = () => (
                {
                    close                  : async() => { closeSpy++ },
                    [Symbol.asyncIterator] : async function* ()
                    {
                        // Non-matching prefix update -> filtered out!
                        yield {
                            operationType     : 'update',
                            documentKey       : { _id : 'p1' },
                            updateDescription : { updatedFields : { title : 'Other' }, removedFields : [ 'summary' ], truncatedArrays : [{ field : 'tags' }] }
                        };
                        // Matching prefix update -> emitted!
                        yield {
                            operationType     : 'update',
                            documentKey       : { _id : 'p1' },
                            updateDescription : { updatedFields : { 'comments.0.body' : 'Edited' } }
                        };
                        throw 'raw-iterable-boom';
                    }
                });

            const authors = defineModel<{ _id : string, name : string }, { id : string, name : string }>( models, authorMock.collection, {});
            const posts = defineModel<
                { _id : string, authorId : string, comments : any[] },
                { id : string, authorId : string, author? : any },
                {
                    smartFilters       : { byAuthor : ( a: string ) => any }
                    computedProperties : { extra : () => any }
                }
            >( models, postMock.collection,
                {
                    relations          : { author : { model : () => authors, localField : 'authorId', type : 'one' } },
                    smartFilters       : { byAuthor : ( a: string ) => ({ filter : { authorId : a } }) },
                    computedProperties : { extra : () => ({ fields : { extra : 1 }, pipeline : [{ $addFields : { extra : true } }] }) }
                });
            const comments = definePropertyModel<
                { _id : string, authorId : string, comments : Array<{ id : string, body : string }> },
                { id : string, body : string },
                { id : string, body : string }
            >( models, postMock.collection, { path : 'comments[]', cache : true });

            const propChanges: any[] = [];
            const propWatchErrs: Error[] = [];
            const cStream = comments.watch({
                onChange : ev => { propChanges.push( ev ) },
                onError  : err => { propWatchErrs.push( err ) }
            });
            await new Promise( r => setTimeout( r, 20 ));
            await cStream.close();
            expect( propChanges ).toHaveLength( 1 );
            expect( propWatchErrs[0]?.message ).toBe( 'raw-iterable-boom' );
            expect( closeSpy ).toBe( 1 );

            // 5. Backward prev cursor stream() with populate + observability query contexts + list/stream invalid cursor error events
            const prevToken = getCursor({ _id : 'p3' }, { _id : 1 });
            const streamedPrev: any[] = [];
            for await ( const item of posts.stream({ cursor : `prev:${prevToken}`, populate : 'author', computedProperties : [ 'extra' ], limit : 2, skip : 0, access : false } as any ))
            {
                streamedPrev.push( item );
            }
            expect( streamedPrev ).toHaveLength( 2 );
            expect( streamedPrev[0]?.author ).toEqual({ id : 'u2', name : 'Grace' });

            await posts.list({
                filter             : { authorId : 'u1' },
                smartFilter        : { byAuthor : 'u1' },
                computedProperties : { extra : undefined } as any,
                limit              : 5,
                skip               : 0,
                access             : false
            });

            await expect( posts.list({
                cursor             : '!!!invalid-cursor!!!',
                filter             : { authorId : 'u1' },
                smartFilter        : { byAuthor : 'u1' },
                computedProperties : { extra : undefined } as any,
                limit              : 5,
                skip               : 1,
                access             : false
            })).rejects.toThrow();

            await expect(( async() =>
            {
                for await ( const _ of posts.stream({ cursor : '!!!invalid-cursor!!!', computedProperties : [ 'extra' ], limit : 2 } as any ))
                {
                    // consume
                }
            })()).rejects.toThrow();

            expect( queryEvents.length ).toBeGreaterThanOrEqual( 2 );
            expect( errEvents.length ).toBeGreaterThanOrEqual( 2 );

            // 6. Search/VectorSearch/Facet/GroupBy custom branches + ConverterRecipes async extends & error guards + subfilter afterLastArrayStage
            const atlasCustom = buildAtlasSearchStages({
                operator               : { near : { path : 'rating', origin : 5, pivot : 1 } },
                includeScore           : 'myScore',
                includeHighlights      : 'myHl',
                includePaginationToken : 'myTok'
            });
            expect( atlasCustom.metaAddFields?.$addFields ).toMatchObject({
                myScore : { $meta : 'searchScore' },
                myHl    : { $meta : 'searchHighlights' },
                myTok   : { $meta : 'searchSequenceToken' }
            });
            const atlasBool = buildAtlasSearchStages({
                text                   : { query : 'q', path : 'p' },
                includeHighlights      : true,
                includePaginationToken : true
            });
            expect( atlasBool.metaAddFields?.$addFields ).toMatchObject({
                searchHighlights    : { $meta : 'searchHighlights' },
                searchSequenceToken : { $meta : 'searchSequenceToken' }
            });

            const vecExact = buildVectorSearchStages(
                { index : 'v', path : 'emb', queryVector : [ 1 ], limit : 2, exact : true, filter : { a : 1 }, includeScore : 'vScore' },
                { b : 2 }
            );
            expect( vecExact.stage.$vectorSearch.exact ).toBe( true );
            expect( vecExact.stage.$vectorSearch.filter ).toEqual({ $and : [{ a : 1 }, { b : 2 }] });
            expect( vecExact.metaAddFields?.$addFields ).toEqual({ vScore : { $meta : 'vectorSearchScore' } });

            const vecPreOnly = buildVectorSearchStages(
                { index : 'v', path : 'emb', queryVector : [ 1 ], limit : 2 },
                { b : 2 }
            );
            expect( vecPreOnly.stage.$vectorSearch.filter ).toEqual({ b : 2 });

            const facetCustom = buildFacetStage({
                rawArr     : [{ $limit : 1 }],
                autoBucket : {
                    bucketAuto : { groupBy : '$price', buckets : 4 },
                    group      : { _id : null },
                    count      : 'totalRows',
                    as         : 'summary'
                },
                plainCount : { count : true }
            });
            expect( facetCustom.conversions ).toEqual({ autoBucket : 'summary' });
            expect( facetCustom.stage.$facet.rawArr ).toHaveLength( 1 );

            const grpMulti = buildGroupByStages({
                by     : [ 'org', 'role' ],
                count  : 'totalCount',
                sum    : { qty : 1, rev : '$price' },
                min    : 'score',
                max    : [ 'score' ],
                first  : 'name',
                last   : { lastRole : 'role' },
                having : { totalCount : { $gt : 0 } },
                sort   : { org : 1 },
                skip   : 1,
                limit  : 5
            });
            expect( grpMulti.length ).toBe( 6 );
            const grpCountStr = buildGroupByStages({ by : 'org', count : 'totalCount' });
            expect( grpCountStr.at( -1 )).toEqual({ $sort : { totalCount : -1 } });
            const grpNoCount = buildGroupByStages({ by : 'org' });
            expect( grpNoCount ).toHaveLength( 2 );

            const encCipher = createFieldCipher({ key : Buffer.alloc( 32, 7 ) });
            const encHooksLocal = createFieldEncryptionHooks({ cipher : encCipher, fields : [{ field : 'a.b', blindIndexField : 'uninit.hash' }] });
            const encUpdRes = encHooksLocal.beforeUpdate({ update : { a : { b : 'secret' } } }) as any;
            expect( encCipher.isEncrypted( encUpdRes.a.b )).toBe( true );
            expect( encUpdRes.uninit.hash ).toHaveLength( 64 );

            const noopStop = startMigrationLockHeartbeat( postMock.collection, 'owner-0', 0 );
            noopStop();

            const discHost = new TestModels();
            const discMock = makeCollectionMock( 'disc_only', []);
            defineModel( discHost, discMock.collection, { discriminator : { field : 'kind', value : 'A' } });
            expect( await discHost.syncValidators({ dryRun : true })).toEqual([]);

            const compiledRecipes = compileConverters<{ _id : string, name : string, secret : string }>(
                {
                    asyncBase : { converter : async dbe => ({ id : dbe._id, name : dbe.name, secret : dbe.secret }) },
                    child     : { extends : 'asyncBase', pick : [ 'id', 'name', 'secret' ], omit : [ 'secret' ] },
                    fromDto   : { extends : 'dto', pick : [ 'id', 'name' ] }
                },
                { dtoID : String }
            );
            expect( compiledRecipes.fromDto?.projection ).toEqual({ _id : 1, id : 1, name : 1 });
            expect( await compiledRecipes.child?.converter({ _id : 'r1', name : 'Rec', secret : 'shh' }))
                .toEqual({ id : 'r1', name : 'Rec' });
            expect(() => compileConverters({ broken : { extends : 'missingParent' } }, { dtoID : String })).toThrow( /unknown converter/ );
            expect(() => compileConverters({ invalidShape : {} as any }, { dtoID : String })).toThrow( /Unsupported converter recipe/ );

            expect( subfilter(
                { 'sections.meta.tag' : { $in : [ 'x' ] } },
                'sections',
                'sections.meta',
                [{ path : 'sections', array : true }, { path : 'meta', array : false }]
            )).toEqual({ 'sections.meta.tag' : { $in : [ 'x' ] } });
        });
    });
});
