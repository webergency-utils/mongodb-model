import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import
{
    AbstractModels,
    GET_CURSOR_SECRET,
    GET_OBSERVABILITY_OPTIONS,
    GET_OPTIMIZER_OPTIONS,
    GET_PARENT,
    HAS_OBSERVABILITY_LISTENERS,
    Model,
    ModelAccessDeniedError,
    ModelCache,
    ModelCacheInstance,
    ModelCursorError,
    ModelError,
    ModelExternalCacheStore,
    ModelMigrationDefinition,
    ModelMigrationError,
    ModelStandardSchemaV1,
    ModelValidationError,
    ObjectId,
    PropertyModel,
    REGISTER_MODEL,
    buildCacheKey,
    compileConverters,
    defineModel,
    definePropertyModel,
    extractSchemaJsonSchema,
    generateCursorCondition,
    getCursor,
    getMigrationStatus,
    mergeSortIntoInclusionProjection,
    normalizeMongoJsonSchema,
    resolveBSONObject,
    resolveDefaultCompressors,
    resolveModelJsonSchema,
    rollbackMigrations,
    runMigrations
}
    from '../index.js';

function createMockCollection( collectionName: string, initialDocs: any[] = [], dbOverrides?: Record<string, any> )
{
    const docs = [ ...initialDocs ];

    const makeCursor = ( items: any[]) => (
        {
            toArray : vi.fn().mockResolvedValue( items ),
            explain : vi.fn().mockResolvedValue({ stages : [] }),
            sort    : vi.fn().mockImplementation( function( this: any ){ return this }),
            async *[Symbol.asyncIterator]()
            {
                for( const item of items )
                {
                    yield item;
                }
            }
        });

    const db =
    {
        command          : vi.fn().mockResolvedValue({ ok : 1 }),
        createCollection : vi.fn().mockResolvedValue({ collectionName }),
        ...dbOverrides
    };

    const collection: any =
    {
        collectionName,
        dbName           : 'test_db',
        db,
        aggregate        : vi.fn().mockImplementation(() => makeCursor( docs )),
        find             : vi.fn().mockImplementation(() => makeCursor( docs )),
        findOne          : vi.fn().mockImplementation( async() => docs[0] ?? null ),
        findOneAndUpdate : vi.fn().mockImplementation( async() => docs[0] ?? null ),
        insertOne        : vi.fn().mockImplementation( async( doc: any ) =>
        {
            docs.push( doc );

            return { acknowledged : true, insertedId : doc._id };
        }),
        insertMany : vi.fn().mockImplementation( async( items: any[]) =>
        {
            docs.push( ...items );

            return { acknowledged : true };
        }),
        updateOne  : vi.fn().mockResolvedValue({ matchedCount : 1, modifiedCount : 1, upsertedCount : 0 }),
        updateMany : vi.fn().mockResolvedValue({ matchedCount : 2, modifiedCount : 2 }),
        deleteOne  : vi.fn().mockResolvedValue({ deletedCount : 1 }),
        deleteMany : vi.fn().mockResolvedValue({ deletedCount : 2 }),
        bulkWrite  : vi.fn().mockImplementation( async( ops: any[]) => (
            {
                insertedCount : 0,
                matchedCount  : ops.length,
                modifiedCount : ops.length,
                deletedCount  : 0,
                upsertedCount : 0,
                upsertedIds   : {}
            }))
    };

    return { collection, db, docs, makeCursor };
}

function createModelsStub( options?: { cursorSecret? : string | Buffer, parent? : any, clientDb? : any })
{
    const stub: any =
    {
        assertOpen                    : vi.fn(),
        trackOperation                : vi.fn().mockReturnValue(() => {}),
        [REGISTER_MODEL]              : vi.fn(),
        [GET_OPTIMIZER_OPTIONS]       : vi.fn().mockReturnValue({}),
        [GET_OBSERVABILITY_OPTIONS]   : vi.fn().mockReturnValue( undefined ),
        [HAS_OBSERVABILITY_LISTENERS] : vi.fn().mockReturnValue( false ),
        [GET_CURSOR_SECRET]           : vi.fn().mockReturnValue( options?.cursorSecret ),
        [GET_PARENT]                  : vi.fn().mockReturnValue( options?.parent ),
        client                        : options?.clientDb ? { db : vi.fn().mockReturnValue( options.clientDb ) } : undefined
    };

    return stub as AbstractModels;
}

function createInMemoryMigrationCollection()
{
    const store = new Map<string, Record<string, any>>();

    const matchesFilter = ( doc: Record<string, any> | undefined, filter: Record<string, any> ): boolean =>
    {
        if( !doc ){ return false }

        if( filter._id !== undefined )
        {
            if( typeof filter._id === 'object' && filter._id !== null && '$ne' in filter._id )
            {
                if( doc._id === filter._id.$ne ){ return false }
            }
            else if( doc._id !== filter._id )
            {
                return false;
            }
        }

        if( filter.owner !== undefined && doc.owner !== filter.owner ){ return false }

        if( Array.isArray( filter.$or ))
        {
            return filter.$or.some(( branch: Record<string, any> ) =>
            {
                if( branch.locked && '$ne' in branch.locked )
                {
                    return doc.locked !== branch.locked.$ne;
                }

                if( branch.expiresAt && '$lte' in branch.expiresAt )
                {
                    return doc.expiresAt instanceof Date && doc.expiresAt.getTime() <= branch.expiresAt.$lte.getTime();
                }

                return false;
            });
        }

        return true;
    };

    const col: any =
    {
        store,
        find : vi.fn().mockImplementation(( filter: Record<string, any> ) =>
        {
            const items = Array.from( store.values()).filter( d => matchesFilter( d, filter ));
            const cursor =
            {
                sort : vi.fn().mockImplementation(() => cursor ),
                toArray : vi.fn().mockResolvedValue( items )
            };

            return cursor;
        }),
        findOne : vi.fn().mockImplementation( async( filter: Record<string, any> ) =>
        {
            for( const doc of store.values())
            {
                if( matchesFilter( doc, filter )){ return doc }
            }

            return null;
        }),
        findOneAndUpdate : vi.fn().mockImplementation( async( filter: Record<string, any>, update: Record<string, any>, opts?: { upsert? : boolean }) =>
        {
            const existing = store.get( filter._id );

            if( existing )
            {
                if( !matchesFilter( existing, filter ))
                {
                    const dupErr: any = new Error( 'E11000 duplicate key error' );
                    dupErr.code = 11000;

                    throw dupErr;
                }

                const updated = { ...existing, ...( update.$set ?? {}) };
                store.set( filter._id, updated );

                return updated;
            }

            if( opts?.upsert )
            {
                const inserted = { _id : filter._id, ...( update.$set ?? {}) };
                store.set( filter._id, inserted );

                return inserted;
            }

            return null;
        }),
        updateOne : vi.fn().mockImplementation( async( filter: Record<string, any>, update: Record<string, any>, opts?: { upsert? : boolean }) =>
        {
            const existing = store.get( filter._id );

            if( existing && matchesFilter( existing, filter ))
            {
                store.set( filter._id, { ...existing, ...( update.$set ?? {}) });

                return { matchedCount : 1, modifiedCount : 1 };
            }

            if( !existing && opts?.upsert )
            {
                store.set( filter._id, { _id : filter._id, ...( update.$set ?? {}) });

                return { matchedCount : 0, modifiedCount : 0, upsertedCount : 1 };
            }

            if( existing && opts?.upsert )
            {
                const dupErr: any = new Error( 'E11000 duplicate key error' );
                dupErr.code = 11000;

                throw dupErr;
            }

            return { matchedCount : 0, modifiedCount : 0 };
        }),
        deleteOne : vi.fn().mockImplementation( async( filter: Record<string, any> ) =>
        {
            for( const [ key, doc ] of store.entries())
            {
                if( matchesFilter( doc, filter ))
                {
                    store.delete( key );

                    return { deletedCount : 1 };
                }
            }

            return { deletedCount : 0 };
        })
    };

    return col;
}

describe( 'Roadmap Features Suite', () =>
{
    beforeEach(() =>
    {
        vi.clearAllMocks();
    });

    describe( '1. Batched L2 Cache Operations (getMany / setMany)', () =>
    {
        it( 'should handle empty arrays and local L1 getMany / setMany operations', async() =>
        {
            // Arrange
            const cache = new ModelCache({ ttl : 5000 });

            // Act
            cache.setMany([]);
            await expect( cache.setManyAsync([{ key : 'dto:0', value : { id : '0', name : 'Z' }, ids : [ '0' ] }])).resolves.toBeUndefined();
            const emptySync = cache.getMany([]);
            cache.setMany([
                { key : 'dto:1', value : { id : '1', name : 'A' }, ids : [ '1' ] },
                { key : 'dto:2', value : { id : '2', name : 'B' }, ids : [ '2' ] }
            ]);
            const found = cache.getMany<{ id : string, name : string }>([ 'dto:1', 'dto:missing', 'dto:2' ]);

            // Assert
            expect( emptySync ).toEqual([]);
            expect( found ).toEqual([
                { id : '1', name : 'A' },
                undefined,
                { id : '2', name : 'B' }
            ]);
            expect( cache.stats().hits ).toBe( 2 );
            expect( cache.stats().misses ).toBe( 1 );

            const fireBatchStore: ModelExternalCacheStore =
            {
                get     : vi.fn(),
                set     : vi.fn(),
                setMany : vi.fn().mockResolvedValue( undefined )
            };
            const fireSingleStore: ModelExternalCacheStore =
            {
                get : vi.fn(),
                set : vi.fn().mockResolvedValue( undefined )
            };
            const fireBatchCache = new ModelCache({ store : fireBatchStore, clone : false });
            const fireSingleCache = new ModelCache({ store : fireSingleStore, clone : false });

            fireBatchCache.setMany([{ key : 'fb:1', value : 1 }]);
            fireSingleCache.setMany([{ key : 'fs:1', value : 1 }, { key : 'fs:2', value : 2 }]);

            expect( fireBatchStore.setMany ).toHaveBeenCalledTimes( 1 );
            expect( fireSingleStore.set ).toHaveBeenCalledTimes( 2 );
        });

        it( 'should support custom ModelCacheInstance delegates with and without getMany / setMany', () =>
        {
            // Arrange
            const backingWithBatch = new Map<string, unknown>();
            const batchDelegate: ModelCacheInstance =
            {
                get           : vi.fn(( k: string ) => backingWithBatch.get( k )),
                getMany       : vi.fn(( keys: string[]) => keys.map( k => backingWithBatch.get( k ))),
                set           : vi.fn(( k: string, v: unknown ) => { backingWithBatch.set( k, v ) }),
                setMany       : vi.fn(( entries ) => { entries.forEach( e => backingWithBatch.set( e.key, e.value )) }),
                invalidateIds : vi.fn(() => []),
                clear         : vi.fn()
            };
            const singleBacking = new Map<string, unknown>();
            const singleDelegate: ModelCacheInstance =
            {
                get           : vi.fn(( k: string ) => singleBacking.get( k )),
                set           : vi.fn(( k: string, v: unknown ) => { singleBacking.set( k, v ) }),
                invalidateIds : vi.fn(() => []),
                clear         : vi.fn()
            };
            const cacheA = new ModelCache( batchDelegate );
            const cacheB = new ModelCache( singleDelegate );

            // Act
            cacheA.setMany([{ key : 'k1', value : { v : 1 } }, { key : 'k2', value : { v : 2 } }]);
            const resA = cacheA.getMany([ 'k1', 'k3' ]);
            cacheB.setMany([{ key : 'k1', value : { v : 10 } }]);
            const resB = cacheB.getMany([ 'k1', 'k2' ]);

            // Assert
            expect( batchDelegate.setMany ).toHaveBeenCalledTimes( 1 );
            expect( batchDelegate.getMany ).toHaveBeenCalledTimes( 1 );
            expect( resA ).toEqual([{ v : 1 }, undefined ]);
            expect( singleDelegate.set ).toHaveBeenCalledTimes( 1 );
            expect( singleDelegate.get ).toHaveBeenCalledTimes( 2 );
            expect( resB ).toEqual([{ v : 10 }, undefined ]);
        });

        it( 'should support store.getMany returning Array, Map, or Record and store.setMany', async() =>
        {
            // Arrange
            const arrayStore: ModelExternalCacheStore =
            {
                get     : vi.fn(),
                getMany : vi.fn().mockResolvedValue([{ id : '1' }, undefined ]),
                set     : vi.fn(),
                setMany : vi.fn().mockResolvedValue( undefined )
            };
            const mapStore: ModelExternalCacheStore =
            {
                get     : vi.fn(),
                getMany : vi.fn().mockResolvedValue( new Map([[ 'k2', { id : '2' } ]])),
                set     : vi.fn()
            };
            const recordStore: ModelExternalCacheStore =
            {
                get     : vi.fn(),
                getMany : vi.fn().mockResolvedValue({ k1 : { id : '10' } }),
                set     : vi.fn()
            };
            const cacheArr = new ModelCache({ store : arrayStore, ttl : 10_000 });
            const cacheMap = new ModelCache({ store : mapStore, ttl : 10_000 });
            const cacheRec = new ModelCache({ store : recordStore, ttl : 10_000 });

            // Act
            const emptyAsync = await cacheArr.getManyAsync([]);
            await cacheArr.setManyAsync([]);
            await cacheArr.setManyAsync([
                { key : 'pre', value : { id : 'pre' }, ids : [ 'pre' ] }
            ]);
            const arrRes = await cacheArr.getManyAsync([
                { key : 'pre', ids : [ 'pre' ] },
                { key : 'k1', ids : [ '1' ] },
                { key : 'k2', ids : [ '2' ] }
            ]);
            const mapRes = await cacheMap.getManyAsync([ 'k1', 'k2' ]);
            const recRes = await cacheRec.getManyAsync([ 'k1', 'k2' ]);

            // Assert
            expect( emptyAsync ).toEqual([]);
            expect( arrayStore.setMany ).toHaveBeenCalledTimes( 1 );
            expect( arrayStore.getMany ).toHaveBeenCalledWith([ 'k1', 'k2' ]);
            expect( arrRes ).toEqual([{ id : 'pre' }, { id : '1' }, undefined ]);
            expect( mapRes ).toEqual([ undefined, { id : '2' }]);
            expect( recRes ).toEqual([{ id : '10' }, undefined ]);
        });

        it( 'should fall back to Promise.all when L2 store only implements single-key get / set', async() =>
        {
            // Arrange
            const remote = new Map<string, unknown>([[ 'dto:a', { id : 'a', v : 1 } ]]);
            const store: ModelExternalCacheStore =
            {
                get : vi.fn( async( key: string ) => remote.get( key )),
                set : vi.fn( async( key: string, val: unknown ) => { remote.set( key, val ) })
            };
            const cache = new ModelCache({ store, ttl : 5000 });

            // Act
            await cache.setManyAsync([
                { key : 'dto:b', value : { id : 'b', v : 2 }, ids : [ 'b' ] },
                { key : 'dto:c', value : { id : 'c', v : 3 }, ids : [ 'c' ] }
            ]);
            cache.clear();
            remote.set( 'dto:a', { id : 'a', v : 1 });
            remote.set( 'dto:b', { id : 'b', v : 2 });
            const values = await cache.getManyAsync([
                { key : 'dto:a', ids : [ 'a' ] },
                { key : 'dto:b', ids : [ 'b' ] },
                { key : 'dto:z', ids : [ 'z' ] }
            ]);

            // Assert
            expect( store.set ).toHaveBeenCalledTimes( 2 );
            expect( store.get ).toHaveBeenCalledTimes( 3 );
            expect( values ).toEqual([
                { id : 'a', v : 1 },
                { id : 'b', v : 2 },
                undefined
            ]);
        });

        it( 'should batch L2 getMany and setMany calls in AbstractBaseModel.getMany and emit cache events in order', async() =>
        {
            // Arrange
            const l2Data = new Map<string, unknown>([[ buildCacheKey( 'dto', 'u1' ), { id : 'u1', name : 'Alice' } ]]);
            const store: ModelExternalCacheStore =
            {
                get     : vi.fn(),
                getMany : vi.fn( async( keys: string[]) => keys.map( k => l2Data.get( k ))),
                set     : vi.fn(),
                setMany : vi.fn( async( entries ) =>
                {
                    for( const entry of entries )
                    {
                        l2Data.set( entry.key, entry.value );
                    }
                })
            };
            const { collection } = createMockCollection( 'users', [
                { _id : 'u2', name : 'Bob' },
                { _id : 'u3', name : 'Carol' }
            ]);
            const models = createModelsStub();
            const users = defineModel<{ _id : string, name : string }, { id : string, name : string }>(
                models,
                collection,
                {
                    cache : { store, ttl : 30_000 }
                });
            const cacheEvents: Array<{ op : string, id? : string }> = [];

            users.on( 'cache', ev =>
            {
                cacheEvents.push({ op : ev.operation, id : String( ev.ids?.[0] ?? '' ) });
            });

            // Act
            const result = await users.getMany([ 'u1', 'u2', 'u3' ]);

            // Assert
            expect( result ).toEqual([
                { id : 'u1', name : 'Alice' },
                { id : 'u2', name : 'Bob' },
                { id : 'u3', name : 'Carol' }
            ]);
            expect( store.getMany ).toHaveBeenCalledTimes( 1 );
            expect( store.setMany ).toHaveBeenCalledTimes( 1 );
            expect( store.get ).not.toHaveBeenCalled();
            expect( store.set ).not.toHaveBeenCalled();
            expect( cacheEvents ).toEqual([
                { op : 'hit', id : 'u1' },
                { op : 'miss', id : 'u2' },
                { op : 'miss', id : 'u3' },
                { op : 'set', id : 'u2' },
                { op : 'set', id : 'u3' }
            ]);
        });
    });

    describe( '2. Auto-Derived MongoDB Projections & Sort Merging', () =>
    {
        it( 'should auto-derive inclusion projections for pick, rename, and extends recipes with projection: false opt-out', () =>
        {
            // Arrange
            type Doc =
                {
                    _id       : ObjectId
                    firstName : string
                    email     : string
                    secret    : string
                    createdAt : Date
                };

            // Act
            const compiled = compileConverters<Doc>(
                {
                    card        : { pick : [ 'firstName', 'email' ] },
                    cardNoProj  : { pick : [ 'firstName' ], projection : false },
                    cardCustom  : { pick : [ 'firstName' ], projection : { firstName : 1, createdAt : 1 } },
                    renamed     : { rename : { name : 'firstName', contact : 'email' }, pick : [ 'name' ] },
                    renamedAll  : { rename : { name : 'firstName', contact : 'email' } },
                    extended    : { extends : 'card', omit : [ 'email' ] },
                    extendedOff : { extends : 'card', projection : false }
                },
                { dtoID : id => String( id ) }
            );

            // Assert
            expect( compiled.card.projection ).toEqual({ firstName : 1, email : 1 });
            expect( compiled.cardNoProj.projection ).toBeUndefined();
            expect( compiled.cardCustom.projection ).toEqual({ firstName : 1, createdAt : 1 });
            expect( compiled.renamed.projection ).toEqual({ firstName : 1 });
            expect( compiled.renamedAll.projection ).toEqual({ firstName : 1, email : 1 });
            expect( compiled.extended.projection ).toEqual({ firstName : 1, email : 1 });
            expect( compiled.extendedOff.projection ).toBeUndefined();
        });

        it( 'should merge sort keys into inclusion projections safely without path collisions or touching exclusion projections', () =>
        {
            // Arrange & Act
            const basicMerge = mergeSortIntoInclusionProjection({ name : 1 }, { createdAt : -1, _id : 1 });
            const nestedOverlapChild = mergeSortIntoInclusionProjection({ profile : 1 }, { 'profile.score' : -1 });
            const nestedOverlapParent = mergeSortIntoInclusionProjection({ 'profile.name' : 1 }, { profile : 1 });
            const rootFieldMerge = mergeSortIntoInclusionProjection({ title : 1, _root : { orgId : 1 } }, { '_root.createdAt' : -1, score : -1 });
            const rootFullIncluded = mergeSortIntoInclusionProjection({ title : 1, _root : 1 }, { '_root.createdAt' : -1 });
            const idOnlyExclusion = mergeSortIntoInclusionProjection({ _id : 0 }, { createdAt : -1 });
            const exclusionProj = mergeSortIntoInclusionProjection({ secret : 0 }, { createdAt : -1 });

            // Assert
            expect( basicMerge ).toEqual({ name : 1, createdAt : 1 });
            expect( nestedOverlapChild ).toEqual({ profile : 1 });
            expect( nestedOverlapParent ).toEqual({ 'profile.name' : 1 });
            expect( rootFieldMerge ).toEqual({ title : 1, _root : { orgId : 1, createdAt : 1 }, score : 1 });
            expect( rootFullIncluded ).toEqual({ title : 1, _root : 1 });
            expect( idOnlyExclusion ).toEqual({ _id : 0 });
            expect( exclusionProj ).toEqual({ secret : 0 });
        });

        it( 'should inject auto-derived projection + sort field into list, stream, and find pipelines', async() =>
        {
            // Arrange
            type ArticleDBE = { _id : string, title : string, body : string, publishedAt : number };
            const { collection } = createMockCollection( 'articles', [
                { _id : 'a1', title : 'Hello', publishedAt : 100 }
            ]);
            const articles = defineModel<ArticleDBE, { id : string, title : string, body : string, publishedAt : number }>(
                createModelsStub(),
                collection,
                {
                    converters :
                    {
                        summary : { pick : [ 'title' ] }
                    }
                });

            // Act
            const page = await articles.list({ sort : { publishedAt : -1 } }, 'summary' );
            const streamed: Array<{ id : string, title : string }> = [];

            for await ( const item of articles.stream({ sort : { publishedAt : -1 } }, 'summary' ))
            {
                streamed.push( item );
            }

            const found = await articles.find({ filter : { title : 'Hello' } }, 'summary', { publishedAt : -1 });

            // Assert
            expect( page[0]).toEqual({ id : 'a1', title : 'Hello' });
            expect( page[0]?.$cursor ).toBeDefined();
            expect( streamed ).toEqual([{ id : 'a1', title : 'Hello' }]);
            expect( found ).toEqual({ id : 'a1', title : 'Hello' });

            const listPipeline = collection.aggregate.mock.calls[0]?.[0] as any[];
            const projectStage = listPipeline.find( s => '$project' in s );

            expect( projectStage ).toEqual({ $project : { title : 1, publishedAt : 1 } });
        });
    });

    describe( '3. Single-Roundtrip AbstractPropertyModel.bulkWrite', () =>
    {
        it( 'should return zeroed result on empty operations without querying MongoDB', async() =>
        {
            // Arrange
            const { collection } = createMockCollection( 'posts' );
            const comments = definePropertyModel<{ _id : string, comments : Array<{ id : string, text : string }> }, { id : string, text : string }>(
                createModelsStub(),
                collection,
                {
                    path : 'comments[]'
                });

            // Act
            const res = await comments.bulkWrite([]);

            // Assert
            expect( res ).toEqual({
                insertedCount : 0,
                matchedCount  : 0,
                modifiedCount : 0,
                deletedCount  : 0,
                upsertedCount : 0,
                insertedIds   : [],
                upsertedIds   : {}
            });
            expect( collection.bulkWrite ).not.toHaveBeenCalled();
        });

        it( 'should batch multiple create, update, updateMany (IDs), delete, and deleteMany (IDs) segments into single collection.bulkWrite round-trips', async() =>
        {
            // Arrange
            type RootDoc = { _id : string, comments : Array<{ id : string, text : string }> };
            type SubDoc = { id : string, text : string };
            const parentModelMock =
            {
                get   : vi.fn().mockResolvedValue({ id : 'p1', comments : [{ id : 'existing', text : 'old' }] }),
                dbeID : ( id: string ) => id
            };
            const { collection } = createMockCollection( 'posts' );
            const comments = definePropertyModel<RootDoc, SubDoc>(
                createModelsStub({ parent : parentModelMock }),
                collection,
                {
                    path : 'comments[]',
                    id   : { strategy : 'nanoid', length : 8 }
                });

            // Act
            const createRes = await comments.bulkWrite([
                { create : { parentID : 'p1', data : { text : 'first' } } },
                { create : { parentID : 'p1', data : { text : 'second' }, id : 'c-explicit' } }
            ]);
            const updateRes = await comments.bulkWrite([
                { update : { id : 'c1', update : { text : 'u1' } } },
                { update : { id : 'c2', update : { text : 'u2' } } },
                { updateMany : { filter : [ 'c3', 'c4' ], update : { text : 'u-many' } } }
            ]);
            const deleteRes = await comments.bulkWrite([
                { delete : { id : 'c1', hard : true } },
                { deleteMany : { filter : [ 'c2', 'c3' ], hard : true } }
            ]);

            // Assert
            expect( parentModelMock.get ).toHaveBeenCalledTimes( 1 );
            expect( createRes.insertedCount ).toBe( 2 );
            expect( createRes.insertedIds ).toHaveLength( 2 );
            expect( createRes.insertedIds[1]).toBe( 'c-explicit' );

            expect( updateRes.matchedCount ).toBe( 3 );
            expect( updateRes.modifiedCount ).toBe( 3 );
            expect( deleteRes.deletedCount ).toBe( 2 );
            expect( collection.bulkWrite ).toHaveBeenCalledTimes( 3 );
        });

        it( 'should continue processing remaining operations when ordered: false and aggregate errors at the end', async() =>
        {
            // Arrange
            type RootDoc = { _id : string, comments : Array<{ id : string, text : string }> };
            type SubDoc = { id : string, text : string };
            const { collection } = createMockCollection( 'posts' );
            const comments = definePropertyModel<RootDoc, SubDoc>(
                createModelsStub(),
                collection,
                {
                    path     : 'comments[]',
                    validate : ( data: any ) =>
                    {
                        if( data?.text === 'BAD' ){ return false }

                        return true;
                    }
                });

            // Act & Assert
            await expect( comments.bulkWrite(
                [
                    { update : { id : 'c1', update : { text : 'OK-1' } } },
                    { update : { id : 'c2', update : { text : 'BAD' } } },
                    { update : { id : 'c3', update : { text : 'OK-2' } } }
                ],
                { ordered : false }
            )).rejects.toBeInstanceOf( ModelValidationError );

            // The two valid updates were still flushed via collection.bulkWrite
            expect( collection.bulkWrite ).toHaveBeenCalledTimes( 1 );
            expect( collection.bulkWrite.mock.calls[0]?.[0]).toHaveLength( 2 );
        });

        it( 'should handle non-batchable operations, access/versioning fallbacks, onAfterCommit callbacks, and partial driver bulkWrite errors', async() =>
        {
            // Arrange
            type RootDoc = { _id : string, comments : Array<{ id : string, text : string, v? : number, deleted? : boolean }> };
            type SubDoc = { id : string, text : string, v? : number, deleted? : boolean };
            const afterCommitLog: string[] = [];
            const parentModelMock =
            {
                get   : vi.fn().mockResolvedValue({ id : 'p1', comments : [] }),
                dbeID : ( id: string ) => id
            };
            const { collection } = createMockCollection( 'posts', [{ id : 'c1', text : 'existing', v : 1 }]);
            const comments = definePropertyModel<RootDoc, SubDoc>(
                createModelsStub({ parent : parentModelMock }),
                collection,
                {
                    path       : 'comments[]',
                    cache      : true,
                    versioning : { field : 'v' },
                    softDelete : true,
                    access     :
                    {
                        filters :
                        {
                            denyAll  : () => false,
                            subMatch : () => ({ text : 'existing' } as any )
                        }
                    },
                    hooks :
                    {
                        beforeUpdate : ( ctx ) =>
                        {
                            ctx.afterCommit(() => { afterCommitLog.push( `committed:${String( ctx.id ?? 'many' )}` ) });

                            return ctx.update;
                        }
                    }
                });

            vi.spyOn( comments, 'updateOne' ).mockResolvedValue({ matchedCount : 1, modifiedCount : 1 } as any );
            vi.spyOn( comments, 'updateMany' ).mockResolvedValue({ matchedCount : 2, modifiedCount : 2, matchedRootCount : 2, modifiedRootCount : 2 } as any );
            vi.spyOn( comments, 'upsert' ).mockResolvedValue({ matchedCount : 0, modifiedCount : 0, upsertedCount : 1, upsertedId : 'up-1' } as any );
            vi.spyOn( comments, 'findOneAndDelete' ).mockResolvedValue({ id : 'c1', text : 'existing' } as any );
            vi.spyOn( comments, 'delete' ).mockResolvedValue( true );
            vi.spyOn( comments, 'deleteMany' ).mockResolvedValue( 2 );

            // Act 1: Filter-based operations, expectedVersion fallbacks, upsert variants, and onAfterCommit
            const mixedRes = await comments.bulkWrite([
                { update : { id : 'c1', update : { text : 'batched' } } },
                { update : { id : 'c1', update : { text : 'ver' }, expectedVersion : 1 } },
                { updateMany : { filter : [ 'c1', 'c2' ], update : { text : 'ver-many' }, expectedVersion : 1 } },
                { updateOne : { filter : { text : 'existing' }, update : { text : 'one' } } },
                { updateMany : { filter : { text : 'existing' }, update : { text : 'many-filter' } } },
                { upsert : { parentID : 'p1', filter : { text : 'new' }, update : { text : 'new' } } },
                { upsert : { filter : { text : 'new2' }, update : { text : 'new2' } } },
                { deleteOne : { filter : { text : 'one' }, hard : true } },
                { deleteMany : { filter : { text : 'many-filter' }, hard : true } }
            ]);

            // Act 2: Subdocument access filter fallbacks & access denied branches
            const subAccessRes = await comments.bulkWrite(
                [
                    { delete : { id : 'c1', hard : true } },
                    { deleteMany : { filter : [ 'c2', 'c3' ], hard : true } }
                ],
                { access : 'subMatch' }
            );
            const deniedSkipRes = await comments.bulkWrite(
                [
                    { update : { id : 'c1', update : { text : 'no' } } },
                    { updateMany : { filter : [ 'c1' ], update : { text : 'no' } } },
                    { delete : { id : 'c1' } },
                    { deleteMany : { filter : [ 'c1' ] } }
                ],
                { access : 'denyAll' }
            );

            await expect( comments.bulkWrite(
                [{ create : { parentID : 'p1', data : { text : 'blocked' } } }],
                { access : 'denyAll' }
            )).rejects.toBeInstanceOf( ModelAccessDeniedError );

            // Act 3: Driver bulkWrite failure under ordered: false across create, update, and delete segments -> aggregates multiple errors
            const fastComments = definePropertyModel<RootDoc, SubDoc>(
                createModelsStub({ parent : parentModelMock }),
                collection,
                {
                    path  : 'comments[]',
                    cache : true,
                    hooks :
                    {
                        beforeUpdate : ( ctx ) =>
                        {
                            ctx.afterCommit(() => { afterCommitLog.push( `committed:${String( ctx.id ?? 'many' )}` ) });

                            return ctx.update;
                        }
                    }
                });

            await fastComments.bulkWrite([
                { update : { id : 'c1', update : { text : 'ok-hook-1' } } },
                { update : { id : 'c2', update : { text : 'ok-hook-2' } } }
            ]);
            const mkBulkDriverErr = ( partial: Record<string, number> ) =>
                Object.assign( new Error( 'driver partial write error' ), { result : partial });

            collection.bulkWrite
                .mockRejectedValueOnce( mkBulkDriverErr({ modifiedCount : 1 }))
                .mockRejectedValueOnce( mkBulkDriverErr({ matchedCount : 1, modifiedCount : 1 }))
                .mockRejectedValueOnce( mkBulkDriverErr({ modifiedCount : 1 }));

            await expect( fastComments.bulkWrite(
                [
                    { create : { parentID : 'p1', data : { text : 'c-ok' }, id : 'created-1' } },
                    { create : { parentID : 'p1', data : { text : 'c-fail' }, id : 'created-2' } },
                    { update : { id : 'u-1', update : { text : 'u1' } } },
                    { update : { id : 'u-2', update : { text : 'u2' } } },
                    { delete : { id : 'd-1', hard : true } },
                    { delete : { id : 'd-2', hard : true } }
                ],
                { ordered : false }
            )).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelError
                && err.code === 'MODEL_BULK_WRITE_ERROR'
                && Array.isArray( err.errors )
                && err.errors.length === 3
            );

            // Assert
            expect( mixedRes.upsertedCount ).toBe( 2 );
            expect( Object.keys( mixedRes.upsertedIds )).toHaveLength( 2 );
            expect( mixedRes.deletedCount ).toBe( 3 );
            expect( afterCommitLog ).toContain( 'committed:c1' );
            expect( subAccessRes.deletedCount ).toBe( 3 );
            expect( deniedSkipRes.matchedCount ).toBe( 0 );
            expect( deniedSkipRes.deletedCount ).toBe( 0 );
        });
    });

    describe( '4. Schema-First Type Inference & $jsonSchema Sync', () =>
    {
        it( 'should infer DBE, DTO, and converter recipe types directly from Standard Schema v1 and validate writes', async() =>
        {
            // Arrange
            type UserEntity =
                {
                    _id       : ObjectId
                    email     : string
                    age       : number
                    secretPin : string
                    joinedAt  : Date
                };

            const userSchema: ModelStandardSchemaV1<UserEntity, UserEntity> =
            {
                '~standard' :
                {
                    version  : 1,
                    vendor   : 'test-std',
                    validate : ( value: unknown ) =>
                    {
                        const obj = value as Record<string, any>;

                        if( typeof obj?.age === 'number' && obj.age < 0 )
                        {
                            return { issues : [{ message : 'age must be non-negative', path : [ 'age' ] }] };
                        }

                        return { value : obj as UserEntity };
                    },
                    jsonSchema :
                    {
                        input : () => (
                            {
                                $schema    : 'http://json-schema.org/draft-07/schema#',
                                type       : 'object',
                                required   : [ 'email', 'age' ],
                                properties :
                                {
                                    email : { type : 'string', format : 'email' },
                                    age   : { type : 'integer', minimum : 0 },
                                    role  : { const : 'member' }
                                }
                            })
                    }
                }
            };

            const { collection, db } = createMockCollection( 'users', [
                {
                    _id       : new ObjectId( '507f1f77bcf86cd799439011' ),
                    email     : 'dev@webergency.com',
                    age       : 31,
                    secretPin : '9999',
                    joinedAt  : new Date( '2026-01-01T00:00:00Z' )
                }
            ]);
            const users = defineModel(
                createModelsStub(),
                collection,
                {
                    schema     : userSchema,
                    id         : 'objectId',
                    converters :
                    {
                        publicCard : { pick : [ 'email', 'age' ] },
                        safeView   : { omit : [ 'secretPin' ] },
                        aliased    : { rename : { yearsOld : 'age', contactEmail : 'email' }, pick : [ 'yearsOld', 'contactEmail' ] }
                    }
                });

            // Act
            const dto = await users.get( '507f1f77bcf86cd799439011' );
            const card = await users.get( '507f1f77bcf86cd799439011', 'publicCard' );
            const safe = await users.get( '507f1f77bcf86cd799439011', 'safeView' );
            const aliased = await users.get( '507f1f77bcf86cd799439011', 'aliased' );
            const syncRes = await users.syncValidator();

            // Assert (Compile-Time Type Inference)
            expectTypeOf( dto ).toEqualTypeOf<{ id : string, email : string, age : number, secretPin : string, joinedAt : Date } | null>();
            expectTypeOf( card ).toEqualTypeOf<{ id : string, email : string, age : number } | null>();
            expectTypeOf( safe ).toEqualTypeOf<{ id : string, email : string, age : number, joinedAt : Date } | null>();
            expectTypeOf( aliased ).toEqualTypeOf<{ yearsOld : number, contactEmail : string } | null>();

            // Assert (Runtime Values)
            expect( dto?.id ).toBe( '507f1f77bcf86cd799439011' );
            expect( card ).toEqual({ id : '507f1f77bcf86cd799439011', email : 'dev@webergency.com', age : 31 });
            expect( safe ).not.toHaveProperty( 'secretPin' );
            expect( aliased ).toEqual({ yearsOld : 31, contactEmail : 'dev@webergency.com' });

            await expect( users.create({
                email     : 'bad@webergency.com',
                age       : -5,
                secretPin : '0000',
                joinedAt  : new Date()
            })).rejects.toBeInstanceOf( ModelValidationError );

            expect( syncRes ).toEqual({
                collection       : 'users',
                applied          : true,
                created          : false,
                dryRun           : false,
                validationLevel  : 'strict',
                validationAction : 'error',
                jsonSchema       :
                {
                    type       : 'object',
                    required   : [ 'email', 'age' ],
                    properties :
                    {
                        email : { type : 'string' },
                        age   : { bsonType : [ 'int', 'long' ], minimum : 0 },
                        role  : { enum : [ 'member' ] }
                    }
                }
            });
            expect( db.command ).toHaveBeenCalledTimes( 1 );
        });

        it( 'should support schema-first Model / PropertyModel / definePropertyModel and syncValidator NamespaceNotFound fallback + dryRun', async() =>
        {
            // Arrange
            type TagSubdoc = { id : string, label : string, weight : number };
            const tagSchema =
            {
                safeParse : ( data: any ) =>
                    typeof data?.weight === 'number' && data.weight < 0
                        ? { success : false as const, error : { issues : [{ message : 'negative weight', path : [ 'weight' ] }] } }
                        : { success : true as const, data : data as TagSubdoc },
                toJSONSchema : () => ({
                    $id                  : 'tag',
                    $defs                : { ignored : true },
                    type                 : 'object',
                    patternProperties    : { '^x_' : { type : 'integer', default : 0 } },
                    anyOf                : [{ const : 'a' }],
                    items                : [{ type : 'integer' }],
                    additionalProperties : { format : 'uuid', type : 'string' },
                    not                  : { const : 'forbidden' }
                })
            };

            const TagsPropertyModel = PropertyModel(
                {
                    path       : 'tags[]',
                    schema     : tagSchema,
                    jsonSchema :
                    {
                        schema           : tagSchema.toJSONSchema(),
                        validationLevel  : 'moderate',
                        validationAction : 'warn'
                    }
                });

            const notFoundErr: any = new Error( 'ns not found' );
            notFoundErr.code = 26;
            const { collection, db } = createMockCollection( 'items', [],
                {
                    command : vi.fn().mockRejectedValueOnce( notFoundErr )
                });
            const tags = new TagsPropertyModel( createModelsStub(), collection );
            const directTags = definePropertyModel( createModelsStub(), collection, { path : 'tags[]', schema : tagSchema });

            const NoSchemaModel = Model<{ _id : string, name : string }, { id : string, name : string }>({});
            const plain = new NoSchemaModel( createModelsStub(), collection );
            const noDbCol: any = { collectionName : 'orphan' };
            const orphan = new TagsPropertyModel( createModelsStub(), noDbCol );

            // Act
            const dryRes = await tags.syncValidator({ dryRun : true });
            const createdRes = await tags.syncValidator();
            const noSchemaRes = await plain.syncValidator();

            // Assert
            expect( directTags ).toBeDefined();
            expect( dryRes.dryRun ).toBe( true );
            expect( dryRes.applied ).toBe( false );
            expect( dryRes.validationLevel ).toBe( 'moderate' );
            expect( dryRes.validationAction ).toBe( 'warn' );

            expect( createdRes.applied ).toBe( true );
            expect( createdRes.created ).toBe( true );
            expect( db.createCollection ).toHaveBeenCalledTimes( 1 );

            expect( noSchemaRes.applied ).toBe( false );
            await expect( orphan.syncValidator()).rejects.toThrow( 'Cannot resolve MongoDB Db instance' );

            expect( extractSchemaJsonSchema( tagSchema )).toEqual( normalizeMongoJsonSchema( tagSchema.toJSONSchema()));
            expect( extractSchemaJsonSchema( undefined )).toBeUndefined();
            expect( extractSchemaJsonSchema({ safeParse : ( v: unknown ) => ({ success : true, data : v }) })).toBeUndefined();
            expect( extractSchemaJsonSchema({
                '~standard' :
                {
                    version    : 1,
                    vendor     : 'out-only',
                    validate   : ( v: unknown ) => ({ value : v }),
                    jsonSchema :
                    {
                        output : () => ({
                            oneOf : [{ const : 1 }, 'raw' as any ],
                            allOf : [{ type : 'integer' }]
                        })
                    }
                }
            })).toEqual({
                oneOf : [{ enum : [ 1 ] }, 'raw' ],
                allOf : [{ bsonType : [ 'int', 'long' ] }]
            });
            expect( resolveModelJsonSchema({ schema : { type : 'object' } })).toEqual({
                jsonSchema       : { type : 'object' },
                validationLevel  : 'strict',
                validationAction : 'error'
            });
            expect( resolveModelJsonSchema({ type : 'object', const : 1 })).toEqual({
                jsonSchema       : { type : 'object', enum : [ 1 ] },
                validationLevel  : 'strict',
                validationAction : 'error'
            });
            expect( PropertyModel({ path : 'tags[]', schema : tagSchema })).toBeTypeOf( 'function' );
        });
    });

    describe( '5. Typed Cursor Validation & Tamper Protection (ModelCursorError & cursorSecret)', () =>
    {
        it( 'should throw typed ModelCursorError for malformed cursors, sort mismatches, and NoSQL operator injection payloads', () =>
        {
            // Arrange
            const toB64 = ( val: unknown ) => Buffer.from( JSON.stringify( val ), 'utf8' ).toString( 'base64url' );

            // Act & Assert
            expect(() => generateCursorCondition( '', { _id : 1 })).toThrowError( ModelCursorError );

            try
            {
                generateCursorCondition( 'next:', { _id : 1 });
            }
            catch( err: any )
            {
                expect( err ).toBeInstanceOf( ModelCursorError );
                expect( err.reason ).toBe( 'INVALID_FORMAT' );
            }

            try
            {
                generateCursorCondition( `next:${toB64({ notAnArray : true })}`, { _id : 1 });
            }
            catch( err: any )
            {
                expect( err.reason ).toBe( 'INVALID_FORMAT' );
            }

            try
            {
                generateCursorCondition( `next:${toB64([ 'only-one' ])}`, { score : -1, _id : 1 });
            }
            catch( err: any )
            {
                expect( err.reason ).toBe( 'SORT_MISMATCH' );
            }

            try
            {
                generateCursorCondition( `next:${toB64([{ $ne : null }])}`, { _id : 1 });
            }
            catch( err: any )
            {
                expect( err ).toBeInstanceOf( ModelCursorError );
                expect( err.code ).toBe( 'MODEL_CURSOR_ERROR' );
                expect( err.reason ).toBe( 'INVALID_VALUE' );
            }

            try
            {
                generateCursorCondition( `next:${toB64([{ $oid : 'invalid-oid' }])}`, { _id : 1 });
            }
            catch( err: any )
            {
                expect( err.reason ).toBe( 'INVALID_VALUE' );
            }

            // Valid BSON extended JSON scalar wrappers should pass cleanly
            const validCond = generateCursorCondition(
                `next:${toB64([{ $date : 1700000000000 }, { $oid : '507f1f77bcf86cd799439011' }, { $date : '2026-01-01T00:00:00.000Z' }, true, null ])}`,
                { createdAt : -1, _id : 1, updatedAt : 1, active : -1, deletedAt : 1 }
            );

            expect( validCond ).toHaveProperty( '$or' );

            // Additional encoding, JSON parse, multi-key, and binary BSON helper edge branches
            expect(() => generateCursorCondition( 'next:@@@invalid@@@', { _id : 1 })).toThrowError( ModelCursorError );
            expect(() => generateCursorCondition( 'next:a.b.c', { _id : 1 }, { secret : 'k' })).toThrowError( ModelCursorError );
            expect(() => generateCursorCondition( 'next:@@@.@@@', { _id : 1 }, { secret : 'k' })).toThrowError( ModelCursorError );
            expect(() => generateCursorCondition( `next:${Buffer.from( '{not-json', 'utf8' ).toString( 'base64url' )}`, { _id : 1 })).toThrowError( ModelCursorError );
            expect(() => generateCursorCondition( `next:${toB64([[ 'nested-arr' ]])}`, { _id : 1 })).toThrowError( ModelCursorError );
            expect(() => generateCursorCondition( `next:${toB64([{ a : 1, b : 2 }])}`, { _id : 1 })).toThrowError( ModelCursorError );

            const standaloneErr = new ModelCursorError( 'bad token', 'INVALID_FORMAT', 'tok' );
            const boundOnce = standaloneErr.withModel({ constructor : { name : 'TestModel' } });
            const defaultCursorErr = new ModelCursorError( 'minimal' );
            const rootCause = new Error( 'json-err' );
            const modelBoundWithDirectCause = new ModelCursorError({ constructor : { name : 'M' } }, 'bad', undefined, rootCause as any );
            const standaloneWithCause = new ModelCursorError( 'bad', 'INVALID_FORMAT', 'tok', rootCause );
            const reboundWithCause = standaloneWithCause.withModel({ constructor : { name : 'M' } });

            expect( boundOnce.withModel({ constructor : { name : 'OtherModel' } })).toBe( boundOnce );
            expect( defaultCursorErr.reason ).toBe( 'INVALID_FORMAT' );
            expect( modelBoundWithDirectCause.cause ).toBe( rootCause );
            expect( reboundWithCause.cause ).toBe( rootCause );

            const bin = new Uint8Array([ 1, 2, 3 ]);
            const resolvedBin = resolveBSONObject({ payload : bin, oid : { $oid : '507f1f77bcf86cd799439011' } });

            expect( resolvedBin.payload ).toBe( bin );
            expect( resolvedBin.oid ).toBeInstanceOf( ObjectId );
        });

        it( 'should sign and verify cursors with HMAC-SHA256 cursorSecret across Model and PropertyModel (including inheritance)', async() =>
        {
            // Arrange
            const secret = Buffer.from( 'top-secret-hmac-key-2026', 'utf8' );
            const { collection : usersCol } = createMockCollection( 'users', [
                { _id : 'u1', score : 50 },
                { _id : 'u2', score : 40 }
            ]);
            const { collection : postsCol } = createMockCollection( 'posts', [
                { id : 'c1', rating : 10 },
                { id : 'c2', rating : 5 }
            ]);

            const UsersModel = Model<{ _id : string, score : number }, { id : string, score : number }>({});
            const CommentsModel = PropertyModel<
                { _id : string, comments : Array<{ id : string, rating : number }> },
                { id : string, rating : number }
            >({ path : 'comments[]' });

            const models = createModelsStub({ cursorSecret : secret });
            const users = new UsersModel( models, usersCol );
            const comments = new CommentsModel( models, postsCol );

            // Act
            const page1 = await users.list({ sort : { score : -1 }, limit : 2 });
            const nextToken = page1.nextCursor!;
            const prevToken = page1.prevCursor!;
            const page2 = await users.list({ sort : { score : -1 }, cursor : nextToken });
            const pageBack = await users.list({ sort : { score : -1 }, cursor : prevToken });

            const subPage1 = await comments.list({ sort : { rating : -1 }, limit : 2 });
            const subPage2 = await comments.list({ sort : { rating : -1 }, cursor : subPage1.nextCursor });

            // Assert
            expect( nextToken ).toMatch( /^next:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/ );
            expect( page1[0]?.$cursor ).toMatch( /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/ );
            expect( page2 ).toHaveLength( 2 );
            expect( pageBack ).toHaveLength( 2 );
            expect( subPage2 ).toHaveLength( 2 );

            // Tampered signature must fail with INVALID_SIGNATURE bound to the model
            const tampered = `${nextToken.slice( 0, -2 )}aa`;

            await expect( users.list({ sort : { score : -1 }, cursor : tampered })).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelCursorError
                && err.reason === 'INVALID_SIGNATURE'
                && err.boundToModel === true
                && err.message.includes( 'ModelBase' )
            );

            // Replaying a signed cursor under a different sort order must fail signature verification
            await expect( users.list({ sort : { score : 1 }, cursor : nextToken })).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelCursorError && err.reason === 'INVALID_SIGNATURE'
            );

            // Unsigned cursor when cursorSecret is active must fail with INVALID_SIGNATURE
            const unsigned = `next:${getCursor({ _id : 'u1', score : 50 }, { score : -1, _id : 1 })}`;

            await expect( comments.list({ sort : { rating : -1 }, cursor : unsigned })).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelCursorError && err.reason === 'INVALID_SIGNATURE'
            );

            // stream() and find() also rebind ModelCursorError to the model instance
            await expect(( async() =>
            {
                for await ( const _item of users.stream({ sort : { score : -1 }, cursor : tampered }))
                {
                    void _item;
                }
            })()).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelCursorError && err.boundToModel === true
            );

            await expect( users.find({ cursor : tampered } as any, 'dto', { score : -1 })).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelCursorError && err.boundToModel === true
            );
        });
    });

    describe( '6. Versioned Migration Runner (migrate / rollbackMigration / migrationStatus)', () =>
    {
        it( 'should execute pending migrations, support dryRun / steps / to / transactional, and rollback cleanly', async() =>
        {
            // Arrange
            const stateCol = createInMemoryMigrationCollection();
            const executed: string[] = [];
            const fakeSession = { id : 'tx-session' } as any;

            const hostModels = { customTag : 'MyAppModels' };
            const host: any =
            {
                models             : hostModels,
                client             : {},
                resolveMigrationDb : vi.fn().mockReturnValue({ collection : vi.fn().mockReturnValue( stateCol ) }),
                transaction        : vi.fn( async( fn: ( s: any ) => Promise<any> ) => fn( fakeSession ))
            };

            const migrations: ModelMigrationDefinition<typeof hostModels>[] =
            [
                {
                    id          : '001_init',
                    description : 'Initialize users',
                    up          : async( ctx ) =>
                    {
                        expect( ctx.models ).toBe( hostModels );
                        executed.push( 'up:001' );
                    },
                    down : async() =>
                    {
                        executed.push( 'down:001' );
                    }
                },
                {
                    id            : '002_add_roles',
                    transactional : true,
                    up            : async( ctx ) =>
                    {
                        expect( ctx.session ).toBe( fakeSession );
                        executed.push( 'up:002' );
                    },
                    down : async( ctx ) =>
                    {
                        expect( ctx.session ).toBe( fakeSession );
                        executed.push( 'down:002' );
                    }
                },
                {
                    id   : '003_seed_flags',
                    up   : async() => { executed.push( 'up:003' ) },
                    down : async() => { executed.push( 'down:003' ) }
                }
            ];

            // Act 1: dryRun
            const dry = await runMigrations( host, migrations, { dryRun : true });
            // Act 2: steps: 1
            const step1 = await runMigrations( host, migrations, { steps : 1 });
            // Act 3: to: '002_add_roles'
            const to2 = await runMigrations( host, migrations, { to : '002_add_roles' });
            // Act 4: remaining
            const rest = await runMigrations( host, migrations );
            // Act 5: status
            const statusAfterAll = await getMigrationStatus( host, migrations );
            // Act 6: rollback dryRun & rollback 1 step & rollback to '001_init' & rollback all ('')
            const rbDry = await rollbackMigrations( host, migrations, { dryRun : true, steps : 2 });
            const rbOne = await rollbackMigrations( host, migrations );
            const rbTo1 = await rollbackMigrations( host, migrations, { to : '001_init' });
            const rbAll = await rollbackMigrations( host, migrations, { to : '' });

            // Assert
            expect( dry ).toMatchObject({ applied : [], pending : [ '001_init', '002_add_roles', '003_seed_flags' ], dryRun : true });
            expect( step1.applied.map( a => a.id )).toEqual([ '001_init' ]);
            expect( step1.pending ).toEqual([ '002_add_roles', '003_seed_flags' ]);
            expect( to2.applied.map( a => a.id )).toEqual([ '002_add_roles' ]);
            expect( to2.skipped ).toEqual([ '001_init' ]);
            expect( rest.applied.map( a => a.id )).toEqual([ '003_seed_flags' ]);
            expect( statusAfterAll.pending ).toEqual([]);
            expect( statusAfterAll.applied ).toHaveLength( 3 );
            expect( host.transaction ).toHaveBeenCalledTimes( 2 );

            expect( rbDry.rolledBack ).toEqual([ '003_seed_flags', '002_add_roles' ]);
            expect( rbOne.rolledBack ).toEqual([ '003_seed_flags' ]);
            expect( rbTo1.rolledBack ).toEqual([ '002_add_roles' ]);
            expect( rbAll.rolledBack ).toEqual([ '001_init' ]);
            expect( rbAll.remaining ).toEqual([]);
            expect( executed ).toEqual([
                'up:001',
                'up:002',
                'up:003',
                'down:003',
                'down:002',
                'down:001'
            ]);
        });

        it( 'should enforce distributed lease locking, take over expired locks, and reject invalid migration definitions', async() =>
        {
            // Arrange
            const stateCol = createInMemoryMigrationCollection();
            stateCol.store.set( '__migration_lock__',
                {
                    _id        : '__migration_lock__',
                    locked     : true,
                    owner      : 'worker-a',
                    acquiredAt : new Date(),
                    expiresAt  : new Date( Date.now() + 60_000 )
                });

            const host: any =
            {
                client             : {},
                resolveMigrationDb : () => ({ collection : () => stateCol }),
                transaction        : async( fn: any ) => fn({})
            };

            const validMigrations: ModelMigrationDefinition[] =
            [
                { id : '001_only_up', up : async() => {} }
            ];

            // Act & Assert: Active lock blocks concurrent runner
            await expect( runMigrations( host, validMigrations, { owner : 'worker-b' })).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelMigrationError && err.code === 'MODEL_MIGRATION_LOCKED'
            );

            // Expire lock -> worker-b takes over cleanly
            stateCol.store.set( '__migration_lock__',
                {
                    _id        : '__migration_lock__',
                    locked     : true,
                    owner      : 'worker-a',
                    acquiredAt : new Date( Date.now() - 120_000 ),
                    expiresAt  : new Date( Date.now() - 1_000 )
                });

            const takenOver = await runMigrations( host, validMigrations, { owner : 'worker-b' });

            expect( takenOver.applied.map( a => a.id )).toEqual([ '001_only_up' ]);

            // Rollback without down() throws ModelMigrationError
            await expect( rollbackMigrations( host, validMigrations )).rejects.toThrow( 'does not define a down() handler' );

            // Duplicate IDs throw MODEL_MIGRATION_CONFLICT
            await expect( getMigrationStatus( host, [
                { id : 'dup', up : async() => {} },
                { id : 'dup', up : async() => {} }
            ])).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelMigrationError && err.code === 'MODEL_MIGRATION_CONFLICT'
            );

            // Reserved lock ID, empty ID, unknown target, negative steps
            await expect( getMigrationStatus( host, [{ id : '__migration_lock__', up : async() => {} }])).rejects.toThrow( 'reserved' );
            await expect( getMigrationStatus( host, [{ id : '   ', up : async() => {} }])).rejects.toThrow( 'non-empty string id' );
            await expect( getMigrationStatus( host, [{ id : 'bad_up', up : null as any }])).rejects.toThrow( 'missing an up() handler' );
            await expect( runMigrations( host, validMigrations, { to : 'nonexistent' })).rejects.toThrow( 'does not exist' );
            await expect( runMigrations( host, validMigrations, { steps : -1 })).rejects.toThrow( 'non-negative integer' );
            await expect( rollbackMigrations( host, validMigrations, { to : 'nonexistent' })).rejects.toThrow( 'does not exist' );
            await expect( rollbackMigrations( host, validMigrations, { steps : -2 })).rejects.toThrow( 'non-negative integer' );

            // Already-applied no-op run & empty rollback no-op
            const noopRun = await runMigrations( host, validMigrations );
            const emptyCol = createInMemoryMigrationCollection();
            const emptyHost: any = { ...host, resolveMigrationDb : () => ({ collection : () => emptyCol }) };
            const noopRollback = await rollbackMigrations( emptyHost, [{ id : '001', up : async() => {}, down : async() => {} }]);

            expect( noopRun.applied ).toEqual([]);
            expect( noopRollback.rolledBack ).toEqual([]);

            // Unknown applied migration reporting & rollback guard
            stateCol.store.set( '999_foreign', { _id : '999_foreign', appliedAt : new Date( Date.now() + 5_000 ) });
            const statusWithForeign = await getMigrationStatus( host, validMigrations );

            expect( statusWithForeign.unknownApplied ).toContain( '999_foreign' );
            await expect( rollbackMigrations( host, validMigrations, { steps : 1 })).rejects.toThrow( 'unknown applied migration' );

            // Fallback lock path when collection lacks findOneAndUpdate + up/down failure wrapping + lock release failure
            const noFindOneAndUpdateCol = createInMemoryMigrationCollection();
            delete noFindOneAndUpdateCol.findOneAndUpdate;
            const fallbackHost: any = { ...host, resolveMigrationDb : () => ({ collection : () => noFindOneAndUpdateCol }) };

            await expect( runMigrations( fallbackHost, [
                {
                    id : 'fail_up',
                    up : async() => { throw new Error( 'boom-up' ) }
                }
            ])).rejects.toThrow( 'Migration "fail_up" failed: boom-up' );

            await runMigrations( fallbackHost, [
                {
                    id   : 'ok_then_fail_down',
                    up   : async() => {},
                    down : async() => { throw new Error( 'boom-down' ) }
                }
            ]);

            await expect( rollbackMigrations( fallbackHost, [
                {
                    id   : 'ok_then_fail_down',
                    up   : async() => {},
                    down : async() => { throw new Error( 'boom-down' ) }
                }
            ])).rejects.toThrow( 'Rollback of migration "ok_then_fail_down" failed: boom-down' );

            // Lock contention via fallback findOne + duplicate key 11000
            noFindOneAndUpdateCol.store.set( '__migration_lock__',
                {
                    _id        : '__migration_lock__',
                    locked     : true,
                    owner      : 'other',
                    acquiredAt : new Date(),
                    expiresAt  : new Date( Date.now() + 60_000 )
                });

            await expect( runMigrations( fallbackHost, [{ id : 'blocked', up : async() => {} }])).rejects.toSatisfy(( err: any ) =>
                err instanceof ModelMigrationError && err.code === 'MODEL_MIGRATION_LOCKED'
            );

            noFindOneAndUpdateCol.store.clear();
            noFindOneAndUpdateCol.deleteOne.mockRejectedValueOnce( new Error( 'release-failed' ));

            await expect( runMigrations( fallbackHost, [{ id : 'rel_err', up : async() => {} }])).rejects.toThrow( 'release-failed' );

            noFindOneAndUpdateCol.store.delete( '__migration_lock__' );
            noFindOneAndUpdateCol.deleteOne
                .mockResolvedValueOnce({ deletedCount : 1 })
                .mockRejectedValueOnce( new Error( 'rb-release-failed' ));

            await expect( rollbackMigrations( fallbackHost, [{ id : 'rel_err', up : async() => {}, down : async() => {} }])).rejects.toThrow( 'rb-release-failed' );

            noFindOneAndUpdateCol.updateOne.mockRejectedValueOnce( new Error( 'unexpected-db-err' ));
            noFindOneAndUpdateCol.store.clear();

            await expect( runMigrations( fallbackHost, [{ id : 'db_err', up : async() => {} }])).rejects.toThrow( 'unexpected-db-err' );
        });

        it( 'should wire registerMigrations, migrate, rollbackMigration, migrationStatus, and syncValidators on AbstractModels', async() =>
        {
            // Arrange
            const stateCol = createInMemoryMigrationCollection();
            const sharedDb =
            {
                collection       : vi.fn().mockReturnValue( stateCol ),
                command          : vi.fn().mockResolvedValue({ ok : 1 }),
                createCollection : vi.fn().mockResolvedValue({})
            };

            const RootModel = Model<{ _id : string, name : string }, { id : string, name : string }>(
                {
                    jsonSchema : { bsonType : 'object', required : [ 'name' ] }
                });
            const SubModel = PropertyModel<{ _id : string, items : Array<{ id : string }> }, { id : string }>(
                {
                    path : 'items[]'
                });

            class AppModels extends AbstractModels
            {
                users : InstanceType<typeof RootModel>;
                items : InstanceType<typeof SubModel>;

                constructor()
                {
                    super( 'mongodb://127.0.0.1:27017/roadmap_unit_db',
                        {
                            cursorSecret : 'container-secret',
                            migrations   :
                            [
                                {
                                    id   : '20261031_01',
                                    up   : async() => {},
                                    down : async() => {}
                                }
                            ]
                        });

                    vi.spyOn( this.client, 'db' ).mockReturnValue( sharedDb as any );
                    const col = createMockCollection( 'users', [], sharedDb ).collection;

                    this.users = new RootModel( this, col );
                    this.items = new SubModel( this, col );
                }
            }

            const app = new AppModels();
            app.registerMigrations([
                {
                    id   : '20261031_02',
                    up   : async() => {},
                    down : async() => {}
                }
            ]);

            // Act
            const validatorResults = await app.syncValidators();
            const migRes = await app.migrate();
            const status = await app.migrationStatus();
            const rbRes = await app.rollbackMigration({ steps : 1 });

            // Assert
            expect( app[GET_CURSOR_SECRET]()).toBe( 'container-secret' );
            expect( validatorResults ).toHaveLength( 1 );
            expect( validatorResults[0]?.applied ).toBe( true );
            expect( migRes.applied.map( m => m.id )).toEqual([ '20261031_01', '20261031_02' ]);
            expect( status.applied ).toHaveLength( 2 );
            expect( rbRes.rolledBack ).toEqual([ '20261031_02' ]);

            // Explicit migration list arguments & configured migrationsCollection / migrationsDatabase fallback
            class CustomMigModels extends AbstractModels
            {
                constructor()
                {
                    super( 'mongodb://127.0.0.1:27017/roadmap_unit_db',
                        {
                            migrationsCollection : '_custom_mig',
                            migrationsDatabase   : 'custom_mig_db'
                        });

                    vi.spyOn( this.client, 'db' ).mockReturnValue( sharedDb as any );
                }
            }

            const customApp = new CustomMigModels();
            const inlineList: ModelMigrationDefinition<CustomMigModels>[] =
            [
                { id : 'inline_01', up : async() => {}, down : async() => {} }
            ];

            const inlineMig = await customApp.migrate( inlineList );
            const inlineStatus = await customApp.migrationStatus( inlineList );
            const inlineRb = await customApp.rollbackMigration( inlineList, { steps : 1 });

            expect( inlineMig.applied.map( m => m.id )).toEqual([ 'inline_01' ]);
            expect( inlineStatus.pending ).toEqual([]);
            expect( inlineRb.rolledBack ).toEqual([ 'inline_01' ]);

            await customApp.shutdown();
            await app.shutdown();
        });
    });

    describe( '7. Optional snappy Wire Compression Fallback', () =>
    {
        it( 'should select snappy when native module resolves and fall back to zlib when unavailable', () =>
        {
            // Arrange
            const okProbe = vi.fn().mockReturnValue( '/path/to/snappy/index.js' );
            const missingProbe = vi.fn().mockImplementation(() =>
            {
                throw new Error( 'Cannot find module \'snappy\'' );
            });

            // Act
            const withSnappy = resolveDefaultCompressors( okProbe );
            const withoutSnappy = resolveDefaultCompressors( missingProbe );
            const cachedDefault = resolveDefaultCompressors();

            // Assert
            expect( withSnappy ).toEqual([ 'snappy' ]);
            expect( withoutSnappy ).toEqual([ 'zlib' ]);
            expect( cachedDefault ).toEqual([ 'snappy' ]);
            expect( ModelError ).toBeDefined();
        });
    });
});
