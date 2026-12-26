import { EventEmitter } from 'node:events';
import { Binary, Decimal128, Long, ObjectId, UUID } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import
{
    AbstractModel,
    AbstractModels,
    AbstractPropertyModel,
    AccessControl,
    CLEAR_LOCAL_CACHE,
    ConverterRecipeError,
    GET_ANCESTORS,
    GET_PARENT,
    InMemoryExternalCacheStore,
    ModelAccessDeniedError,
    ModelCache,
    ModelCursorError,
    ModelVersionConflictError,
    PipelineBuilder,
    RedisCacheStore,
    addPrefixToFilter,
    addPrefixToPipeline,
    buildGroupByStages,
    compileConverters,
    compileOperationFilter,
    createFieldCipher,
    createPartialUpdateValidator,
    decryptDocumentFields,
    defineModel,
    definePropertyModel,
    dispatchObservabilityEvent,
    encryptDocumentFields,
    encryptUpdateFields,
    extractTargetIdsFromFilter,
    generateCursorCondition,
    getCursor,
    isExclusionProjection,
    isIdDuplicateKeyError,
    isNonPlainOptimizerValue,
    mergeProperties,
    normalizeMongoJsonSchema,
    objectSet,
    optimizeMatch,
    runMigrations,
    rollbackMigrations,
    subfilter,
    toUpdateOperations,
    wrapPropertyJsonSchema
}
    from '../index.js';
import { applyUpdateTimestamps } from '../operations.js';
import { ModelEventEmitter, resolveObservabilityOptions } from '../events.js';

class TestModels extends AbstractModels
{
    constructor( uri = 'mongodb://localhost/audit-bugfixes-' + Math.random().toString( 36 ).slice( 2 ), opts?: any )
    {
        super( uri, opts );
    }
}

function makeCursor<T>( docs: T[])
{
    return {
        sort : vi.fn().mockReturnThis(),
        toArray : vi.fn( async() => [ ...docs ]),
        async *[Symbol.asyncIterator]()
        {
            for( const d of docs ){ yield d }
        }
    };
}

function makeFakeStream()
{
    const emitter = new EventEmitter();

    return {
        on : ( ev: string, fn: ( ...args: any[]) => void ) => emitter.on( ev, fn ),
        emitChange : ( ev: any ) => emitter.emit( 'change', ev ),
        emitError : ( err: Error ) => emitter.emit( 'error', err ),
        close : vi.fn( async() => {})
    };
}

function makeCollection( name: string, dbName = 'testdb', initialDocs: any[] = [])
{
    const stream = makeFakeStream();
    const aggregate = vi.fn(() => makeCursor( initialDocs ));
    const findOne = vi.fn( async() => initialDocs[0] ?? null );
    const find = vi.fn(() => makeCursor( initialDocs ));
    const insertOne = vi.fn( async( doc: any ) => ({ insertedId : doc._id ?? new ObjectId() }));
    const insertMany = vi.fn( async( docs: any[]) => ({ insertedCount : docs.length, insertedIds : {} }));
    const updateOne = vi.fn( async() => ({ matchedCount : 1, modifiedCount : 1, upsertedCount : 0, upsertedId : null }));
    const updateMany = vi.fn( async() => ({ matchedCount : 1, modifiedCount : 1 }));
    const deleteOne = vi.fn( async() => ({ deletedCount : 1 }));
    const deleteMany = vi.fn( async() => ({ deletedCount : 1 }));
    const findOneAndUpdate = vi.fn( async() => initialDocs[0] ?? null );
    const findOneAndDelete = vi.fn( async() => initialDocs[0] ?? null );
    const bulkWrite = vi.fn( async() => ({ insertedCount : 0, matchedCount : 1, modifiedCount : 1, deletedCount : 0, upsertedCount : 0, upsertedIds : {} }));
    const countDocuments = vi.fn( async() => initialDocs.length );
    const listIndexes = vi.fn(() => makeCursor([]));
    const indexes = vi.fn( async() => [] as any[]);
    const createIndex = vi.fn( async() => 'idx' );
    const dropIndex = vi.fn( async() => ({}));
    const watch = vi.fn(() => stream );

    const collection: any = {
        collectionName : name,
        dbName,
        aggregate,
        findOne,
        find,
        insertOne,
        insertMany,
        updateOne,
        updateMany,
        deleteOne,
        deleteMany,
        findOneAndUpdate,
        findOneAndDelete,
        bulkWrite,
        countDocuments,
        listIndexes,
        indexes,
        createIndex,
        dropIndex,
        watch
    };

    return { collection, stream, spies : { aggregate, findOne, find, insertOne, insertMany, updateOne, updateMany, deleteOne, deleteMany, findOneAndUpdate, findOneAndDelete, bulkWrite, countDocuments, listIndexes, indexes, createIndex, dropIndex, watch } };
}

describe( 'Audit Bugfixes Regression Suite', () =>
{
    describe( 'Security: objectSet, AccessControl, FieldCipher', () =>
    {
        it( 'guards objectSet against prototype pollution', () =>
        {
            const target: Record<string, unknown> = {};

            expect(() => objectSet( target, [ '__proto__', 'polluted' ], true )).toThrow( /Unsafe path segment/ );
            expect(() => objectSet( target, [ 'a', 'constructor', 'prototype' ], true )).toThrow( /Unsafe path segment/ );
            expect(() => objectSet( target, [ 'prototype', 'x' ], true )).toThrow( /Unsafe path segment/ );
            expect(( {} as any ).polluted ).toBeUndefined();
        });

        it( 'denies AccessControl fallback when default policy resolves to undefined', async() =>
        {
            const ac = new AccessControl({
                model        : {},
                config       : { filters : { readOnly : () => ({ status : 'open' }) }, defaults : ({ operation }) => operation === 'read' ? 'readOnly' : undefined },
                invokeFilter : async() => ({})
            });

            ac.setFallbackOnUnknownPolicy(() => true );
            expect( await ac.resolveOrDeny({ operation : 'update', method : 'update', access : 'parentOnly' }))
                .toEqual({ denied : true });
        });

        it( 'prevents enc:v1: spoofing, omits nested blind indexes, and clears blind index on null/$unset', () =>
        {
            const cipher = createFieldCipher({
                key           : Buffer.alloc( 32, 1 ),
                keyId         : 'k1',
                blindIndexKey : Buffer.alloc( 32, 2 )
            });

            // Spoofed plaintext envelope is still encrypted (not skipped)
            const spoofed = 'enc:v1:fake:iv:tag:data';
            const encrypted = cipher.encrypt( spoofed, 'ssn' );

            expect( encrypted ).not.toBe( spoofed );
            expect( cipher.decrypt( encrypted, 'ssn' )).toBe( spoofed );

            // Malformed short envelope prefix also encrypted
            const shortSpoof = 'enc:v1:not-an-envelope';
            const encShort = cipher.encrypt( shortSpoof, 'ssn' );

            expect( encShort ).not.toBe( shortSpoof );
            expect( cipher.decrypt( encShort, 'ssn' )).toBe( shortSpoof );

            // Null value nulls top-level and nested blind indexes
            const nulled = encryptDocumentFields(
                { ssn : null, profile : { taxId : null } },
                cipher,
                [
                    { field : 'ssn', blindIndexField : 'ssnHash' },
                    { field : 'profile.taxId', blindIndexField : 'profile.taxIdHash' }
                ]
            );

            expect( nulled.ssnHash ).toBeNull();
            expect( nulled.profile.taxIdHash ).toBeNull();

            // Nested blind index omitted on decrypt; missing intermediate path doesn't crash
            const encNested = encryptDocumentFields(
                { profile : { taxId : '123-45' }, other : 1 },
                cipher,
                [
                    { field : 'profile.taxId', blindIndexField : 'profile.taxIdHash' },
                    { field : 'missing.field', blindIndexField : 'missing.fieldHash' }
                ]
            );

            expect( encNested.profile.taxIdHash ).toBeDefined();
            const decNested = decryptDocumentFields(
                encNested,
                cipher,
                [
                    { field : 'profile.taxId', blindIndexField : 'profile.taxIdHash' },
                    { field : 'missing.field', blindIndexField : 'missing.fieldHash' }
                ]
            );

            expect( decNested.profile.taxId ).toBe( '123-45' );
            expect( 'taxIdHash' in decNested.profile ).toBe( false );

            // $unset on encrypted field also unsets blindIndexField
            const unsetUpdate = encryptUpdateFields(
                { $unset : { ssn : '' } },
                cipher,
                [{ field : 'ssn', blindIndexField : 'ssnHash' }]
            ) as any;

            expect( unsetUpdate.$unset ).toEqual({ ssn : '', ssnHash : '' });
        });
    });

    describe( 'Cache, RedisCacheStore, and AbstractModels', () =>
    {
        it( 'RedisCacheStore.clear prefers SCAN (node-redis & ioredis), falls back to KEYS, and chunks DEL', async() =>
        {
            const manyKeys = Array.from({ length : 600 }, ( _, i ) => `mm:k:ns:item${i}` );
            const delCalls: any[] = [];
            const scanCalls: any[] = [];
            const keysSpy = vi.fn( async() => []);

            // node-redis style (has sMembers / mGet / pSetEx)
            const nodeRedisClient = {
                get      : vi.fn( async() => null ),
                set      : vi.fn( async() => 'OK' ),
                mGet     : vi.fn( async() => []),
                pSetEx   : vi.fn( async() => 'OK' ),
                sMembers : vi.fn( async() => []),
                del      : vi.fn( async( arg: any ) => { delCalls.push( arg ) }),
                keys     : keysSpy,
                scan     : vi.fn( async( ...args: any[]) =>
                {
                    scanCalls.push( args );

                    return { cursor : '0', keys : manyKeys };
                })
            };

            const nrStore = new RedisCacheStore( nodeRedisClient );

            await nrStore.clear( 'ns:' );
            expect( keysSpy ).not.toHaveBeenCalled();
            expect( scanCalls[0]).toEqual([ '0', { MATCH : 'mm:k:ns:*', COUNT : 100 } ]);
            expect( delCalls.length ).toBe( 2 );
            expect( delCalls[0]).toHaveLength( 500 );
            expect( delCalls[1]).toHaveLength( 100 );

            // ioredis style
            const ioScanCalls: any[] = [];
            const ioClient = {
                get  : vi.fn( async() => null ),
                set  : vi.fn( async() => 'OK' ),
                del  : vi.fn( async() => 1 ),
                scan : vi.fn( async( ...args: any[]) =>
                {
                    ioScanCalls.push( args );

                    return [ '0', [ 'mm:k:a' ] ];
                })
            };
            const ioStore = new RedisCacheStore( ioClient, { clientStyle : 'ioredis' });

            await ioStore.clear();
            expect( ioScanCalls[0]).toEqual([ '0', 'MATCH', 'mm:*', 'COUNT', 100 ]);

            // fallback to KEYS when scan is absent
            const keysOnlyDel = vi.fn( async() => 1 );
            const keysOnlyClient = {
                get  : vi.fn( async() => null ),
                set  : vi.fn( async() => 'OK' ),
                del  : keysOnlyDel,
                keys : vi.fn( async() => [ 'mm:k:x', 'mm:k:y' ])
            };
            const keysOnlyStore = new RedisCacheStore( keysOnlyClient );

            await keysOnlyStore.clear();
            expect( keysOnlyClient.keys ).toHaveBeenCalledWith( 'mm:*' );
            expect( keysOnlyDel ).toHaveBeenCalledWith( 'mm:k:x', 'mm:k:y' );
        });

        it( 'RedisCacheStore round-trips BSON, Date(NaN), RegExp, Map, Set, Buffer, Uint8Array, Binary, UUID, Decimal128, Long, undefined', async() =>
        {
            const data = new Map<string, string>();
            const client = {
                get : vi.fn( async( k: string ) => data.get( k ) ?? null ),
                set : vi.fn( async( k: string, v: string ) => { data.set( k, v ); return 'OK' }),
                del : vi.fn( async( k: string ) => { data.delete( k ); return 1 })
            };
            const store = new RedisCacheStore( client );
            const oid = new ObjectId();
            const uuid = new UUID();
            const dec = Decimal128.fromString( '12.34' );
            const lng = Long.fromString( '9007199254740993' );
            const bin = new Binary( Buffer.from( 'hi' ), 0 );
            const u8 = new Uint8Array([ 1, 2, 3 ]);
            const buf = Buffer.from( 'buf' );
            const validDate = new Date( '2026-01-01T00:00:00.000Z' );
            const badDate = new Date( NaN );

            await store.set( 'complex', {
                oid,
                uuid,
                dec,
                lng,
                bin,
                u8,
                buf,
                validDate,
                badDate,
                re  : /abc/gi,
                map : new Map([[ 'a', 1 ]]),
                set : new Set([ 'x', 'y' ])
            });
            const round = await store.get( 'complex' ) as any;

            expect( round.oid.toHexString()).toBe( oid.toHexString());
            expect( round.uuid.toString()).toBe( uuid.toString());
            expect( round.dec.toString()).toBe( '12.34' );
            expect( round.lng.toString()).toBe( '9007199254740993' );
            expect( Buffer.from( round.bin.buffer ).subarray( 0, 2 ).toString()).toBe( 'hi' );
            expect( Array.from( round.u8 )).toEqual([ 1, 2, 3 ]);
            expect( round.buf.toString()).toBe( 'buf' );
            expect( round.validDate.toISOString()).toBe( validDate.toISOString());
            expect( Number.isNaN( round.badDate.getTime())).toBe( true );
            expect( round.re ).toEqual( /abc/gi );
            expect( round.map ).toEqual( new Map([[ 'a', 1 ]]));
            expect( round.set ).toEqual( new Set([ 'x', 'y' ]));

            await store.set( 'undef', undefined );
            expect( await store.get( 'undef' )).toBeUndefined();
        });

        it( 'InMemoryExternalCacheStore.clear(prefix) & ModelCache generation, localOnly, namespace, maxTTL, singleflight stats', async() =>
        {
            const ext = new InMemoryExternalCacheStore();
            const cA = new ModelCache({ namespace : 'users', ttl : 10_000, maxTTL : 2_000, store : ext });
            const cB = new ModelCache({ namespace : 'jobs', ttl : 10_000, store : ext });

            await cA.setAsync( 'dto:u1', { id : 'u1' }, [ 'u1' ]);
            await cB.setAsync( 'dto:j1', { id : 'j1' }, [ 'j1' ]);

            // clearAsync on users must NOT wipe jobs
            await cA.clearAsync();
            expect( await cA.getAsync( 'dto:u1' )).toBeUndefined();
            expect( await cB.getAsync( 'dto:j1' )).toEqual({ id : 'j1' });

            // invalidateIdsLocal leaves L2 intact
            cB.invalidateIdsLocal([ 'j1' ]);
            expect( cB.get( 'dto:j1' )).toBeUndefined();
            expect( await cB.getAsync( 'dto:j1' )).toEqual({ id : 'j1' });

            // maxTTL caps L2 TTL passed to store.set
            const setSpy = vi.spyOn( ext, 'set' );

            await cA.setAsync( 'dto:u2', { id : 'u2' }, [ 'u2' ]);
            expect( setSpy ).toHaveBeenCalledWith( 'users:dto:u2', { id : 'u2' }, 2_000, [ 'users:u2' ]);

            // Mutable ids array copied inside #setLocal
            const ids = [ 'm1' ];

            cB.set( 'dto:m1', { id : 'm1' }, ids );
            ids.push( 'mutated' );
            expect( cB.invalidateIdsLocal([ 'm1' ])).toEqual([ 'dto:m1' ]);

            // Generation guard prevents stale getOrLoadAsync write-back after invalidation
            let resolveLoader!: ( v: any ) => void;
            const loadPromise = cA.getOrLoadAsync( 'dto:race', [ 'r1' ], () => new Promise( r => { resolveLoader = r } ));
            await new Promise( r => setTimeout( r, 5 ));
            // follower joins inflight load
            const followerPromise = cA.getOrLoadAsync( 'dto:race', [ 'r1' ], async() => ({ id : 'wrong' }));

            cA.invalidateIdsLocal([ 'r1' ]);
            resolveLoader({ id : 'stale' });
            await Promise.all([ loadPromise, followerPromise ]);
            expect( cA.get( 'dto:race' )).toBeUndefined();

            // delegate clearLocal fallback
            const delegate = {
                get           : () => undefined,
                set           : () => {},
                invalidateIds : () => [],
                clear         : vi.fn()
            };
            const delegCache = new ModelCache( delegate );

            delegCache.clearLocal();
            delegCache.invalidateIdsLocal([ 'x' ]);
            expect( delegate.clear ).toHaveBeenCalledTimes( 1 );

            // delegate with clearLocal method
            const delegateLocal = {
                get           : () => undefined,
                set           : () => {},
                invalidateIds : () => [],
                clear         : vi.fn(),
                clearLocal    : vi.fn()
            };
            const delegCacheLocal = new ModelCache( delegateLocal );

            delegCacheLocal.clearLocal();
            expect( delegateLocal.clearLocal ).toHaveBeenCalledTimes( 1 );
            expect( delegateLocal.clear ).not.toHaveBeenCalled();

            // extractTargetIdsFromFilter allowIdAlias=false ignores business `id` field on root `_id` models
            expect( extractTargetIdsFromFilter({ id : 'ext-1' }, '_id', String, false )).toEqual([]);
            expect( extractTargetIdsFromFilter({ id : 'ext-1', filter : { status : 'paid' } }, '_id', String, true )).toEqual([ 'ext-1' ]);
            expect( extractTargetIdsFromFilter({ id : 'ext-1', filter : { _id : 'real-1' } }, '_id', String, false )).toEqual([ 'real-1' ]);
        });

        it( 'AbstractModels.getModel, GET_PARENT db isolation, watch multi-discriminator/property, syncValidators, transaction abort & errors', async() =>
        {
            const models = new TestModels();

            expect( models.getModel( 'shutdown' )).toBeUndefined();
            expect( models.getModel( 'client' )).toBeUndefined();
            expect( models.getModel( 'constructor' )).toBeUndefined();
            expect( models.getModel( '__proto__' )).toBeUndefined();

            // dbName isolation for GET_PARENT / GET_ANCESTORS
            const db1Orders = makeCollection( 'orders', 'db1' );

            defineModel( models, db1Orders.collection, { name : 'Db1Orders' });
            expect( models[GET_PARENT]( 'orders', 'items', 'db2' )).toBeUndefined();
            expect( models[GET_ANCESTORS]( 'orders', 'items', 'db2' )).toEqual([]);
            expect( models[GET_PARENT]( 'orders', 'items', 'db1' )).toBeDefined();

            // Multi-discriminator watch + syncValidators without base root model
            const discModels = new TestModels();
            const mediaCol = makeCollection( 'media', 'db1' );
            const extStore = new InMemoryExternalCacheStore();

            const articles = defineModel( discModels, mediaCol.collection, {
                discriminator : { field : 'kind', value : 'article' },
                cache         : { store : extStore, namespace : 'articles' },
                jsonSchema    : { bsonType : 'object', properties : { body : { bsonType : 'string' } } }
            });
            const videos = defineModel( discModels, mediaCol.collection, {
                discriminator : { field : 'kind', value : 'video' },
                cache         : { store : extStore, namespace : 'videos' },
                jsonSchema    : { bsonType : 'object', properties : { duration : { bsonType : 'number' } } }
            });

            await articles.primeCache( 'a1', { id : 'a1' });
            await videos.primeCache( 'v1', { id : 'v1' });

            const events: any[] = [];
            const stream = discModels.watch({ onChange : ev => { events.push( ev ) } });

            mediaCol.stream.emitChange({ operationType : 'insert', documentKey : { _id : 'a2' }, fullDocument : { _id : 'a2', kind : 'article' } });
            mediaCol.stream.emitChange({ operationType : 'insert', documentKey : { _id : 'v2' }, fullDocument : { _id : 'v2', kind : 'video' } });
            await new Promise( r => setTimeout( r, 10 ));
            expect( events.length ).toBeGreaterThanOrEqual( 2 );

            // CLEAR_LOCAL_CACHE does NOT wipe L2 store
            articles[CLEAR_LOCAL_CACHE]();
            expect( await extStore.get( 'articles:dto:a1' )).toEqual({ id : 'a1' });
            await stream.close();

            const dbCmd = vi.fn( async() => ({ ok : 1 }));

            ( discModels.client as any ).db = () => ({ command : dbCmd, createCollection : vi.fn( async() => ({})) });
            const valRes = await discModels.syncValidators();

            expect( valRes ).toHaveLength( 1 );
            expect( valRes[0]!.jsonSchema?.oneOf ).toHaveLength( 2 );

            // Multi-PropertyModel syncValidators without root model
            const propHost = new TestModels();
            const propCol = makeCollection( 'docs', 'db1' );

            definePropertyModel( propHost, propCol.collection, {
                path       : 'items[]',
                jsonSchema : { bsonType : 'object', properties : { name : { bsonType : 'string' } } }
            });
            definePropertyModel( propHost, propCol.collection, {
                path       : 'notes[]',
                jsonSchema : { bsonType : 'object', properties : { text : { bsonType : 'string' } } }
            });
            ( propHost.client as any ).db = () => ({ command : dbCmd, createCollection : vi.fn( async() => ({})) });
            const propValRes = await propHost.syncValidators();

            expect( propValRes ).toHaveLength( 1 );
            expect( Object.keys( propValRes[0]!.jsonSchema?.properties ?? {})).toEqual([ 'items', 'notes' ]);

            // transaction() manual abort skips postCommitCallbacks; error runs all callbacks then rethrows
            let abortedFlag = false;
            const fakeSession: any = {
                inTransaction    : () => !abortedFlag,
                abortTransaction : vi.fn( async() => { abortedFlag = true }),
                withTransaction  : async( fn: any ) => fn( fakeSession ),
                endSession       : vi.fn( async() => {})
            };

            vi.spyOn( models.client, 'startSession' ).mockReturnValue( fakeSession );
            const postCb = vi.fn();
            const mCol = makeCollection( 'txitems', 'db1' );
            const txModel = defineModel( models, mCol.collection, {
                hooks : { beforeCreate : ctx => { ctx.afterCommit( postCb ) } }
            });

            await models.transaction( async( session ) =>
            {
                await txModel.create({ name : 'rolled' } as any );
                await session.abortTransaction();
            });
            expect( postCb ).not.toHaveBeenCalled();

            // Commit with throwing callback still runs second callback
            abortedFlag = false;
            const secondCb = vi.fn();
            const errModel = defineModel( models, makeCollection( 'txitems2', 'db1' ).collection, {
                hooks : {
                    beforeCreate : ctx =>
                    {
                        ctx.afterCommit(() => { throw new Error( 'cb1 failed' ) });
                        ctx.afterCommit( secondCb );
                    }
                }
            });

            await expect( models.transaction( async() =>
            {
                await errModel.create({ name : 'ok' } as any );
            })).rejects.toThrow( 'cb1 failed' );
            expect( secondCb ).toHaveBeenCalledTimes( 1 );
        });
    });

    describe( 'Migrations lock-before-read race', () =>
    {
        it( 'reloads applied migrations under lock so second concurrent runner skips already applied', async() =>
        {
            const appliedDocs: any[] = [];
            let lockDoc: any = null;
            let findCalls = 0;

            const stateCol: any = {
                find : vi.fn(() =>
                {
                    findCalls++;
                    const snapshot = [ ...appliedDocs ];

                    return {
                        sort    : () => ({ toArray : async() => snapshot }),
                        toArray : async() => snapshot
                    };
                }),
                findOneAndUpdate : vi.fn( async( _f: any, update: any ) =>
                {
                    // Simulate another process finishing m1 right before lock acquired on 2nd call
                    if( findCalls === 0 || ( lockDoc && lockDoc.locked ))
                    {
                        appliedDocs.push({ _id : 'm1', appliedAt : new Date(), durationMs : 1 });
                    }

                    lockDoc = { _id : '__migration_lock__', ...update.$set };

                    return lockDoc;
                }),
                updateOne : vi.fn( async( f: any, u: any ) =>
                {
                    if( f._id !== '__migration_lock__' )
                    {
                        appliedDocs.push({ _id : f._id, ...u.$set });
                    }
                }),
                deleteOne : vi.fn( async( f: any ) =>
                {
                    if( f._id === '__migration_lock__' )
                    {
                        lockDoc = null;
                    }
                    else
                    {
                        const idx = appliedDocs.findIndex( d => d._id === f._id );

                        if( idx !== -1 ){ appliedDocs.splice( idx, 1 ) }
                    }
                })
            };
            const host: any = {
                client             : {},
                resolveMigrationDb : () => ({ collection : () => stateCol }),
                transaction        : async( fn: any ) => fn({})
            };
            const upFn = vi.fn( async() => {});
            const downFn = vi.fn( async() => {});
            const migrations = [{ id : 'm1', up : upFn, down : downFn }];

            // Lock acquired BEFORE reading applied -> sees m1 already applied (added during lock acquisition)
            lockDoc = { locked : true };
            const res = await runMigrations( host, migrations );

            expect( res.applied ).toEqual([]);
            expect( res.skipped ).toEqual([ 'm1' ]);
            expect( upFn ).not.toHaveBeenCalled();

            // Rollback dryRun works lock-free; real rollback acquires lock before reading
            const dryRb = await rollbackMigrations( host, migrations, { dryRun : true });

            expect( dryRb.rolledBack ).toEqual([ 'm1' ]);
            lockDoc = null;
            const rb = await rollbackMigrations( host, migrations );

            expect( rb.rolledBack ).toEqual([ 'm1' ]);
            expect( downFn ).toHaveBeenCalledTimes( 1 );
        });
    });

    describe( 'Helpers: bson, mongo, prefix, search, pipeline-builder, converter-recipes, events', () =>
    {
        it( 'bson helpers preserve BSON types, omit empty $set, round-trip cursor BSON types, reject invalid $date / empty sort', () =>
        {
            const buf = Buffer.from( 'x' );
            const dec = Decimal128.fromString( '9.99' );
            const lng = Long.fromNumber( 42 );
            const uuid = new UUID();
            const bin = new Binary( buf, 0 );

            for( const v of [ buf, dec, lng, uuid, bin ])
            {
                expect( isNonPlainOptimizerValue( v )).toBe( true );
            }

            expect( toUpdateOperations({ note : undefined })).toEqual({ $unset : { note : 1 } });

            const decCursor = getCursor({ price : dec }, { price : 1 });

            expect( generateCursorCondition( `next:${decCursor}`, { price : 1 })).toEqual({ price : { $gt : { $numberDecimal : '9.99' } } });

            const lngCursor = getCursor({ seq : lng }, { seq : -1 });

            expect( generateCursorCondition( `next:${lngCursor}`, { seq : -1 })).toEqual({ seq : { $lt : { $numberLong : '42' } } });

            const uuidCursor = getCursor({ uid : uuid }, { uid : 1 });

            expect( generateCursorCondition( `next:${uuidCursor}`, { uid : 1 })).toEqual({ uid : { $gt : { $uuid : uuid.toString() } } });

            const badDateToken = Buffer.from( JSON.stringify([{ $date : 1e20 }]), 'utf8' ).toString( 'base64url' );

            expect(() => generateCursorCondition( badDateToken, { createdAt : 1 })).toThrow( ModelCursorError );

            const emptyToken = Buffer.from( '[]', 'utf8' ).toString( 'base64url' );

            expect(() => generateCursorCondition( emptyToken, {})).toThrow( ModelCursorError );
        });

        it( 'mongo helpers handle $expr, $or empty object, falsy mergeProperties, and multi-$elemMatch subfilter', () =>
        {
            expect( optimizeMatch({ $expr : { $and : [ false ] } })).toEqual({ $expr : { $and : [ false ] } });
            expect( optimizeMatch({ $or : [{}, { status : 'active' }] })).toEqual({});

            expect(() => mergeProperties( null as any )).toThrow( /Invalid input/ );
            expect( mergeProperties({ active : false }, { active : true })).toBe( false );
            expect( mergeProperties({ active : true }, { active : false })).toBe( false );
            expect( mergeProperties({ n : 0 }, { n : 1 })).toBe( false );
            expect( mergeProperties({ n : 1 }, { n : null })).toBe( false );

            const sub = subfilter(
                { 'apps.status' : { $in : [ 'new' ] }, 'apps.role' : { $in : [ 'dev' ] } },
                '',
                'apps',
                [{ path : 'apps', array : true }]
            );

            expect( sub ).toEqual({
                apps : { $elemMatch : { status : { $in : [ 'new' ] }, role : { $in : [ 'dev' ] } } }
            });

            // Conflict on same elemMatch key wraps with $and
            const subConflict = subfilter(
                { 'apps.status' : { $in : [ 'new' ] }, 'apps.status' : { $nin : [ 'bad' ] } } as any,
                '',
                'apps',
                [{ path : 'apps', array : true }]
            );

            expect( subConflict.apps ).toBeDefined();
        });

        it( 'prefix helpers preserve literal $-strings, handle $function with siblings, merge _root $or, recurse $facet, handle $densify & isExclusionProjection', () =>
        {
            expect( addPrefixToFilter({ price : '$100', tag : { $in : [ '$USD' ] } }, 'items' ))
                .toEqual({ 'items.price' : '$100', 'items.tag' : { $in : [ '$USD' ] } });

            const fnRes = addPrefixToFilter({ a : 1, $function : { lang : 'js', args : [ '$x' ], body : 'f' } }, 'items' );

            expect( fnRes ).toEqual({ 'items.a' : 1, $function : { lang : 'js', args : [ '$items.x' ], body : 'f' } });

            const rootOr = addPrefixToFilter({ _root : { $or : [{ org : 1 }] }, $or : [{ status : 'a' }] }, 'items' );

            expect( rootOr.$and ).toEqual([{ $or : [{ 'items.status' : 'a' }] }, { $or : [{ org : 1 }] }]);

            expect( addPrefixToFilter({ a : 1 }, '' )).toEqual({ a : 1 });

            const facetPipe = addPrefixToPipeline([{ $facet : { docs : [{ $match : { status : 'open' } }, { $limit : 5 }] } }], 'items' );

            expect( facetPipe ).toEqual([{ $facet : { docs : [{ $match : { 'items.status' : 'open' } }, { $limit : 5 }] } }]);

            const densifyPipe = addPrefixToPipeline([{ $densify : { field : 'ts', range : { step : 1, bounds : 'full' } } }], 'items' );

            expect( densifyPipe ).toEqual([{ $densify : { field : 'items.ts', range : { step : 1, bounds : 'full' } } }]);

            expect( isExclusionProjection({ _id : 0, title : 1 })).toBe( false );
            expect( isExclusionProjection({ _id : 0 })).toBe( true );
            expect( isExclusionProjection({ password : false })).toBe( true );
            expect(() => isExclusionProjection({ password : false, title : 1 })).toThrow( /exclusion and inclusion/ );
        });

        it( 'search.buildGroupByStages sanitizes dotted fields and pipeline-builder avoids path collisions', async() =>
        {
            const stages = buildGroupByStages({
                by    : [ 'address.country', 'address__country' ],
                count : true,
                sum   : 'order.total',
                avg   : [ 'order.score' ]
            });

            expect( stages[0].$group._id ).toEqual({ address__country_1 : '$address.country', address__country : '$address__country' });
            expect( stages[0].$group.sum_order__total ).toEqual({ $sum : '$order.total' });
            expect( stages[0].$group.avg_order__score ).toEqual({ $avg : '$order.score' });

            const pb = new PipelineBuilder();
            const pipe = await pb.pipeline({
                projection         : { profile : 1 },
                computedProperties : { fields : { 'profile.fullName' : { $concat : [ '$first', '$last' ] } }, pipeline : null }
            });
            const projStage = pipe.find( s => '$project' in s )!.$project;

            expect( projStage ).toEqual({ profile : 1 });
        });

        it( 'converter-recipes handles custom dto ordering/cycles, dotted omit/pick, computedProperties inherit, undefined rename id', () =>
        {
            const compiled = compileConverters<any>({
                summary : { extends : 'dto', pick : [ 'id', 'fullName', 'profile.name' ] },
                dto     : {
                    computedProperties : [ 'fullName' ],
                    custom             : dbe => ({ id : String( dbe._id ), fullName : `${dbe.first} ${dbe.last}`, profile : dbe.profile })
                },
                clean   : { omit : [ 'profile.secret' ] },
                renamed : { rename : { id : 'externalId', label : 'title' } },
                dedup   : { pick : [ 'profile.name', 'profile' ] }
            });

            // summary extends custom dto declared after it & inherits computedProperties & no stripping projection
            expect( compiled.summary.projection ).toBeUndefined();
            expect(( compiled.summary as any ).computedProperties ).toEqual([ 'fullName' ]);
            expect( compiled.summary.converter({ _id : '1', first : 'Ada', last : 'L', profile : { name : 'A', secret : 's' } }))
                .toEqual({ id : '1', fullName : 'Ada L', profile : { name : 'A' } });

            // dotted omit removes nested secret
            expect( compiled.clean.converter({ _id : '1', profile : { name : 'A', secret : 'top' } }))
                .toEqual({ id : '1', profile : { name : 'A' } });

            // rename does not convert undefined id into "undefined"
            expect( compiled.renamed.converter({ title : 'Hi' })).toEqual({ id : undefined, label : 'Hi' });

            // parent/child projection dedupe keeps ancestor
            expect( compiled.dedup.projection ).toEqual({ profile : 1 });

            // cycle through dto throws
            expect(() => compileConverters<any>({
                dto : { extends : 'a' },
                a   : { extends : 'dto' }
            })).toThrow( ConverterRecipeError );
        });

        it( 'events: guards throwing objLogger, respects enabled:false for slowQuery, applies category-before-specific filter', () =>
        {
            const badLogger = {
                info  : () => { throw new Error( 'log fail' ) },
                debug : () => { throw new Error( 'log fail' ) },
                warn  : () => { throw new Error( 'log fail' ) },
                error : () => { throw new Error( 'log fail' ) }
            };
            const obs = resolveObservabilityOptions({ enabled : true, slowQueryMs : 1, logger : badLogger, operations : { query : true, mutation : true, cache : true, error : true } });
            const emitter = new ModelEventEmitter();
            const host = {};

            expect(() => dispatchObservabilityEvent( 'query', { collection : 'c', operation : 'find', duration : 50 } as any, emitter, host, obs )).not.toThrow();
            expect(() => dispatchObservabilityEvent( 'mutation', { collection : 'c', operation : 'create', duration : 50 } as any, emitter, host, obs )).not.toThrow();
            expect(() => dispatchObservabilityEvent( 'cache', { collection : 'c', operation : 'hit', duration : 0 } as any, emitter, host, obs )).not.toThrow();
            expect(() => dispatchObservabilityEvent( 'error', { collection : 'c', operation : 'find', duration : 0, error : new Error( 'boom' ) } as any, emitter, host, obs )).not.toThrow();

            // enabled: false suppresses slowQuery even if parent models has slowQueryMs
            const slowSpy = vi.fn();

            emitter.on( 'slowQuery', slowSpy );
            dispatchObservabilityEvent(
                'query',
                { collection : 'c', operation : 'find', duration : 500 } as any,
                emitter,
                { [Symbol.for( 'mongodb-model:get-observability-options' )] : () => resolveObservabilityOptions({ enabled : true, slowQueryMs : 1 }) } as any,
                resolveObservabilityOptions( false )
            );
            expect( slowSpy ).not.toHaveBeenCalled();

            // category false + specific op true enables specific op
            const filter = compileOperationFilter({ query : false, get : true })!;

            expect( filter.queryOps.has( 'get' )).toBe( true );
            expect( filter.queryOps.has( 'list' )).toBe( false );
        });
    });

    describe( 'Operations, BaseModel, Model, PropertyModel', () =>
    {
        it( 'operations: partial validator undefined-as-unset, nested $push too_small, upsert timestamps $unset, Draft-04 schema, dotted wrap, isIdDuplicateKeyError', async() =>
        {
            const fakeZod: any = {
                toJSONSchema : () => ({
                    type       : 'object',
                    required   : [ 'title' ],
                    properties : { title : { type : 'string' }, meta : { type : 'object', properties : { tags : { type : 'array' } } } }
                }),
                partial  : () => fakeZod,
                safeParse : ( v: any ) =>
                {
                    if( v.meta?.tags && v.meta.tags.length < 2 )
                    {
                        return { success : false, error : { issues : [{ code : 'too_small', path : [ 'meta', 'tags' ], message : 'too short' }] } };
                    }

                    return { success : true, data : v };
                }
            };
            const pv = createPartialUpdateValidator( fakeZod );

            await expect( pv({ title : undefined }, { operation : 'update', isUpdateOperator : false })).rejects.toThrow( /Cannot unset required field "title"/ );
            // Nested $push too_small is ignored
            await expect( pv({ $push : { 'meta.tags' : 'one' } }, { operation : 'update', isUpdateOperator : true })).resolves.toBeDefined();

            const tsUpsert = applyUpdateTimestamps({ title : 'A', bio : undefined }, { createdAt : 'createdAt', updatedAt : 'updatedAt' }, new Date( 0 ), true ) as any;

            expect( tsUpsert.$unset ).toEqual({ bio : 1 });
            expect( tsUpsert.$set ).toEqual({ title : 'A', updatedAt : new Date( 0 ) });

            const norm = normalizeMongoJsonSchema({
                type             : 'object',
                propertyNames    : { pattern : '.*' },
                if               : {},
                then             : {},
                else             : {},
                contains         : {},
                properties       : {
                    score : { type : 'number', exclusiveMinimum : 0, exclusiveMaximum : 100 }
                }
            });

            expect( norm.propertyNames ).toBeUndefined();
            expect( norm.properties.score ).toEqual({ type : 'number', minimum : 0, exclusiveMinimum : true, maximum : 100, exclusiveMaximum : true });

            const wrapped = wrapPropertyJsonSchema(
                { bsonType : 'object', properties : { items : { bsonType : 'string' } } },
                [{ path : 'meta.items', array : true }]
            );

            expect( wrapped.properties.meta.properties.items.bsonType ).toBe( 'array' );

            expect( isIdDuplicateKeyError({ code : 11000, message : 'E11000 duplicate key error index: db.users.user_id_1 dup key' }, 'id' )).toBe( false );
            expect( isIdDuplicateKeyError({ code : 11000, message : 'E11000 duplicate key error index: db.users._id_ dup key' }, '_id' )).toBe( true );
        });

        it( 'AbstractModel: direct subclass without dbe converter, search omits _id sort, forEachBatch prev, duplicateIgnore scoped, upsert create access & $and _id', async() =>
        {
            const models = new TestModels();
            const col = makeCollection( 'posts', 'db1', [{ _id : 'p1', title : 'A', score : 10 }] );

            class MinimalModel extends AbstractModel<any, any, any>
            {
                constructor()
                {
                    super( models, col.collection, {
                        converters : { dto : { converter : ( d: any ) => ({ id : d._id, title : d.title }) } }
                    });
                }
            }

            const mm = new MinimalModel();

            expect( await mm.exists( 'p1' )).toBe( true );
            col.spies.aggregate.mockImplementationOnce(() => makeCursor([{ count : 1 }]));
            expect( await mm.count({})).toBe( 1 );

            // search() omits default { $sort: { _id: 1 } }
            col.spies.aggregate.mockClear();
            const searchRes = await mm.search({ text : { query : 'A', path : 'title' } }, { limit : 5 });

            expect( searchRes.length ).toBe( 1 );
            const searchPipe = col.spies.aggregate.mock.calls[0]![0] as any[];

            expect( searchPipe.some( s => '$sort' in s )).toBe( false );

            // forEachBatch backward uses prevCursor
            const c1 = getCursor({ _id : 'p2' }, { _id : 1 });
            const c2 = getCursor({ _id : 'p1' }, { _id : 1 });

            vi.spyOn( mm, 'list' )
                .mockResolvedValueOnce( Object.assign([{ id : 'p2', $cursor : c1 }], { items : [], cursors : { prev : c1, next : 'WRONG_NEXT' }, prevCursor : `prev:${c1}`, nextCursor : `next:WRONG_NEXT` }) as any )
                .mockResolvedValueOnce( Object.assign([], { items : [], cursors : {} }) as any );

            await mm.forEachBatch({ before : getCursor({ _id : 'p3' }, { _id : 1 }), batchSize : 1 }, async() => {});
            expect(( mm.list as any ).mock.calls[1][0].cursor ).toBe( `prev:${c1}` );

            // upsert enforces create access control
            const aclModels = new TestModels();
            const aclCol = makeCollection( 'aclposts', 'db1' );
            const aclModel = defineModel( aclModels, aclCol.collection, {
                access : {
                    filters  : { allow : () => ({}), deny : () => false },
                    defaults : ({ operation }) => operation === 'create' ? 'deny' : 'allow'
                }
            });

            await expect( aclModel.upsert({ slug : 'x' }, { slug : 'x' })).rejects.toThrow( ModelAccessDeniedError );
            await expect( aclModel.findOneAndUpdate({ slug : 'x' }, { slug : 'x' }, { upsert : true })).rejects.toThrow( ModelAccessDeniedError );
            await expect( aclModel.bulkWrite([{ upsert : { filter : { slug : 'x' }, update : { slug : 'x' } } }])).rejects.toThrow( ModelAccessDeniedError );

            // duplicateIgnore rejects missing keyValue
            const dupErr = Object.assign( new Error( 'E11000' ), { code : 11000 });

            aclCol.spies.insertOne.mockRejectedValueOnce( dupErr );
            await expect( aclModel.create({ title : 'dup' } as any, 'id1', { duplicateIgnore : true, access : 'allow' })).rejects.toThrow( 'E11000' );

            // upsert with only documentAfter: true reports upserted: true
            const upCol = makeCollection( 'upposts', 'db1' );
            const upModel = defineModel( aclModels, upCol.collection, {
                timestamps : true,
                softDelete : true
            });

            upCol.spies.findOne.mockResolvedValueOnce( null );
            upCol.spies.findOneAndUpdate.mockResolvedValueOnce({ _id : 'new1', title : 'New' });
            const upRes = await upModel.upsert({ _id : 'new1' }, { title : 'New' }, { documentAfter : true });

            expect( upRes.upserted ).toBe( true );
            expect( upRes.upsertedCount ).toBe( 1 );
        });

        it( 'AbstractModel: bulkWrite afterCommit once-only, isWrappedCreate, expectedVersion, softDelete deletedCount, backfill forwards options', async() =>
        {
            const models = new TestModels();
            const col = makeCollection( 'bw', 'db1' );
            const afterCommitSpy = vi.fn();
            const model = defineModel( models, col.collection, {
                softDelete : true,
                versioning : true,
                hooks      : { beforeCreate : ctx => { ctx.afterCommit( afterCommitSpy ) } }
            });

            // Document with `data` field is NOT misclassified as wrapped create
            col.spies.bulkWrite.mockResolvedValueOnce({ insertedCount : 2, matchedCount : 0, modifiedCount : 0, deletedCount : 0, upsertedCount : 0, upsertedIds : {} });
            await model.bulkWrite([
                { create : { title : 'Report', data : { count : 5 } } as any },
                { create : { title : 'NullData', data : null } as any }
            ]);
            expect( afterCommitSpy ).toHaveBeenCalledTimes( 2 );
            const insertedOps = col.spies.bulkWrite.mock.calls[0]![0] as any[];

            expect( insertedOps[0].insertOne.document.title ).toBe( 'Report' );
            expect( insertedOps[1].insertOne.document.title ).toBe( 'NullData' );

            // soft-delete counted in deletedCount
            col.spies.bulkWrite.mockResolvedValueOnce({ insertedCount : 0, matchedCount : 1, modifiedCount : 1, deletedCount : 0, upsertedCount : 0, upsertedIds : {} });
            const delRes = await model.bulkWrite([{ delete : { id : 'd1' } }]);

            expect( delRes.deletedCount ).toBe( 1 );

            // mixed versioned + unversioned bulkWrite catches conflict
            col.spies.bulkWrite.mockResolvedValueOnce({ insertedCount : 0, matchedCount : 1, modifiedCount : 1, deletedCount : 0, upsertedCount : 0, upsertedIds : {} });
            col.spies.findOne.mockResolvedValueOnce({ _id : 'v1', version : 5 });
            await expect( model.bulkWrite([
                { update : { id : 'v1', update : { a : 1 }, expectedVersion : 1 } },
                { update : { id : 'u1', update : { b : 2 } } }
            ])).rejects.toThrow( ModelVersionConflictError );

            // backfill forwards includeDeleted and collation
            const bwSpy = vi.spyOn( model, 'bulkWrite' ).mockResolvedValueOnce({ insertedCount : 0, matchedCount : 1, modifiedCount : 1, deletedCount : 0, upsertedCount : 0, insertedIds : [], upsertedIds : {} });

            vi.spyOn( model, 'forEachBatch' ).mockImplementationOnce( async( _opts: any, cb: any ) =>
            {
                await cb([{ _id : 'x1', title : 'old' }], { batchIndex : 0, processed : 1 });

                return { batches : 1, processed : 1 };
            });
            await model.backfill(() => ({ title : 'new' }), { includeDeleted : true, collation : 'cs' });
            expect( bwSpy.mock.calls[0]![1]).toMatchObject({ includeDeleted : true, collation : 'cs' });
        });

        it( 'AbstractModel: strict schema preserves system fields on create/update and syncIndexes compares partialFilterExpression', async() =>
        {
            const models = new TestModels();
            const col = makeCollection( 'strict', 'db1' );
            const strictSchema = {
                safeParse : ( v: any ) =>
                {
                    if( 'createdAt' in v || 'updatedAt' in v || '_id' in v || 'version' in v || 'deleted' in v )
                    {
                        return { success : false, error : { issues : [{ message : 'Unrecognized system key' }] } };
                    }

                    return { success : true, data : { title : v.title } };
                },
                partial : () => strictSchema
            };
            const m = defineModel( models, col.collection, {
                schema     : strictSchema as any,
                timestamps : true,
                softDelete : true,
                versioning : true,
                indexes    : [{ key : { title : 1 }, name : 'idx_title', partialFilterExpression : { deleted : false } }]
            });

            await m.create({ title : 'Hello' } as any );
            const inserted = col.spies.insertOne.mock.calls[0]![0] as any;

            expect( inserted.title ).toBe( 'Hello' );
            expect( inserted.createdAt ).toBeInstanceOf( Date );
            expect( inserted.version ).toBe( 1 );
            expect( inserted.deleted ).toBe( false );

            await m.update( 'id1', { title : 'World' } as any );
            const upd = col.spies.updateOne.mock.calls[0]![1] as any;

            expect( upd.$set.updatedAt ).toBeInstanceOf( Date );
            expect( upd.$inc.version ).toBe( 1 );

            // syncIndexes detects partialFilterExpression change and drops + recreates
            col.spies.indexes.mockResolvedValueOnce([{ name : 'idx_title', key : { title : 1 }, partialFilterExpression : { deleted : true } }]);
            const syncRes = await m.syncIndexes();

            expect( col.spies.dropIndex ).toHaveBeenCalledWith( 'idx_title' );
            expect( col.spies.createIndex ).toHaveBeenCalledTimes( 1 );
            expect( syncRes.dropped ).toEqual([ 'idx_title' ]);
        });

        it( 'AbstractPropertyModel: container inheritParent*, cache isolation, softDelete delete guard, single-object pipeline, _root:0, restore(activeId), 3-arg ObjectId upsert, bulkWrite ordered:false', async() =>
        {
            const models = new TestModels( undefined, { inheritParentAccess : true, inheritParentSoftDelete : true });
            const col = makeCollection( 'parents', 'db1' );
            let currentTenant = 't1';

            defineModel( models, col.collection, {
                softDelete : true,
                access     : {
                    filters  : { tenant : () => ({ tenantId : currentTenant }) },
                    defaults : { read : 'tenant', update : 'tenant', delete : 'tenant', create : 'tenant' }
                }
            });

            const items = definePropertyModel( models, col.collection, {
                path  : 'items[]',
                cache : true
            });

            // Cache isolated by inherited parent tenant filter
            col.spies.aggregate.mockImplementationOnce(() => makeCursor([{ id : 'i1', label : 'T1' }]));
            expect( await items.get( 'i1' )).toEqual({ id : 'i1', label : 'T1' });

            currentTenant = 't2';
            col.spies.aggregate.mockImplementationOnce(() => makeCursor([]));
            expect( await items.get( 'i1' )).toBeNull();

            // Single-object PropertyModel adds $exists/$ne:null & advances prefix & excludes _root:0
            const profile = definePropertyModel( models, col.collection, {
                path         : 'profile',
                smartFilters : { active : () => ({ filter : { active : true } }) }
            });

            col.spies.aggregate.mockClear();
            col.spies.aggregate.mockImplementationOnce(() => makeCursor([]));
            await profile.list({ smartFilter : { active : undefined }, projection : { _root : 0 } });
            const profPipe = col.spies.aggregate.mock.calls[0]![0] as any[];

            expect( JSON.stringify( profPipe )).toContain( '"$exists":true' );
            expect( JSON.stringify( profPipe )).toContain( '"profile.active":true' );
            expect( JSON.stringify( profPipe )).not.toContain( '$$ROOT' );

            // PropertyModel.restore(activeId) checks deleted-only filter even with no access filter
            const sdHost = new TestModels();
            const sdCol = makeCollection( 'sdparents', 'db1' );

            defineModel( sdHost, sdCol.collection, {});
            const sdItems = definePropertyModel( sdHost, sdCol.collection, {
                path       : 'items[]',
                softDelete : true
            });

            sdCol.spies.aggregate.mockImplementationOnce(() => makeCursor([]));
            expect( await sdItems.restore( 'active-id' )).toBe( false );
            expect( sdCol.spies.updateOne ).not.toHaveBeenCalled();

            // 3-arg PropertyModel.upsert with ObjectId parentID
            const parentOid = new ObjectId();

            sdCol.spies.aggregate
                .mockImplementationOnce(() => makeCursor([]))
                .mockImplementationOnce(() => makeCursor([{ _id : parentOid, items : [] }]));
            const upProp = await sdItems.upsert( parentOid, { sku : 'A' }, { $set : { 'meta.tag' : 'v1' }, $inc : { qty : 2 } });

            expect( upProp.upserted ).toBe( true );
            const pushedDoc = ( sdCol.spies.updateOne.mock.calls[0]![1] as any ).$push.items;

            expect( pushedDoc.meta ).toEqual({ tag : 'v1' });
            expect( pushedDoc.qty ).toBe( 2 );

            // PropertyModel.bulkWrite ordered:false single-op failure rejects and does NOT fire afterCreate hook
            const afterCreateSpy = vi.fn();
            const sdItemsHooked = definePropertyModel( sdHost, sdCol.collection, {
                path  : 'items[]',
                hooks : { afterCreate : afterCreateSpy }
            });

            sdCol.spies.aggregate.mockImplementationOnce(() => makeCursor([{ _id : parentOid, items : [] }]));
            sdCol.spies.updateOne.mockRejectedValueOnce( new Error( 'write failed' ));
            await expect( sdItemsHooked.bulkWrite([{ create : { parentID : parentOid, data : { sku : 'B' } as any } }], { ordered : false })).rejects.toThrow( 'write failed' );
            expect( afterCreateSpy ).not.toHaveBeenCalled();

            // PropertyModel.bulkWrite multi-op create partial failure excludes failed writeErrors[].index
            sdCol.spies.aggregate.mockImplementationOnce(() => makeCursor([{ _id : parentOid, items : [] }]));
            sdCol.spies.bulkWrite.mockRejectedValueOnce( Object.assign( new Error( 'partial' ), {
                result      : { modifiedCount : 2 },
                writeErrors : [{ index : 0 }]
            }));
            const bwPartialHooks: string[] = [];
            const bwPartialModel = definePropertyModel( sdHost, sdCol.collection, {
                path  : 'items[]',
                hooks : { afterCreate : ctx => { bwPartialHooks.push( String( ctx.id )) } }
            });

            await expect( bwPartialModel.bulkWrite([
                { create : { parentID : parentOid, id : 'c0', data : {} as any } },
                { create : { parentID : parentOid, id : 'c1', data : {} as any } },
                { create : { parentID : parentOid, id : 'c2', data : {} as any } }
            ], { ordered : false })).rejects.toThrow( 'partial' );
            expect( bwPartialHooks ).toEqual([]);
        });

        it( 'AbstractPropertyModel: #splitProjection handles { _root: 1, "_root.x": 1 } and dotted path traversal', async() =>
        {
            const models = new TestModels();
            const col = makeCollection( 'dotted', 'db1' );
            const prop = definePropertyModel( models, col.collection, { path : 'meta.items[]' });

            col.spies.aggregate.mockImplementationOnce(() => makeCursor([]));
            await expect( prop.list({ projection : { _root : 1, '_root.orgId' : 1 } as any })).resolves.toBeDefined();
        });

        it( 'Additional P0/P1 regressions: findOneAndUpdate before-upsert, findOneAndDelete audit, createMany explicit E11000, restore hook return, PropertyModel inheritParentSoftDelete & duplicateIgnore & parentCache upgrade', async() =>
        {
            // 1. AbstractModel findOneAndUpdate({ upsert: true, returnDocument: 'before' }) + findOneAndDelete documentBefore audit + restore hook return
            const host = new TestModels();
            const col = makeCollection( 'more', 'db1' );
            const audits: any[] = [];
            const m = defineModel( host, col.collection, {
                softDelete : true,
                versioning : true,
                audit      : { onAudit : e => { audits.push( e ) }, captureBefore : true, captureAfter : true }
            });

            col.spies.findOne.mockResolvedValueOnce( null );
            col.spies.findOneAndUpdate.mockResolvedValueOnce( null );
            expect( await m.findOneAndUpdate({ slug : 'new-s' }, { slug : 'new-s' }, { upsert : true, returnDocument : 'before' })).toBeNull();
            expect( audits.some( a => a.action === 'update' )).toBe( true );

            col.spies.findOneAndUpdate.mockResolvedValueOnce({ _id : 'd1', title : 'Bye' });
            await m.findOneAndDelete( 'd1' );
            expect( audits.some( a => a.action === 'delete' && a.before?._id === 'd1' )).toBe( true );

            // createMany explicit _id E11000 rethrows original error (not ModelIdCollisionError)
            const dupErr = Object.assign( new Error( 'E11000 explicit' ), { code : 11000, writeErrors : [{ index : 1 }] });

            col.spies.insertMany.mockRejectedValueOnce( dupErr );
            await expect( m.createMany([{ title : 'auto' }, { _id : 'dup', title : 'exp' }] as any )).rejects.toThrow( 'E11000 explicit' );

            // restore & restoreMany apply beforeUpdate return value
            const restoreHost = new TestModels();
            const rCol = makeCollection( 'restore', 'db1' );
            const rm = defineModel( restoreHost, rCol.collection, {
                softDelete : true,
                versioning : true,
                hooks      : { beforeUpdate : ctx => ({ $set : { ...( ctx.update as any ).$set, restoredBy : 'admin' } }) }
            });

            await rm.restore( 'r1' );
            expect(( rCol.spies.updateOne.mock.calls[0]![1] as any ).$set.restoredBy ).toBe( 'admin' );
            await rm.restoreMany([ 'r1', 'r2' ]);
            expect(( rCol.spies.updateMany.mock.calls[0]![1] as any ).$set.restoredBy ).toBe( 'admin' );

            // upsert with empty smartFilter pipeline still falls through to insert
            const sfCol = makeCollection( 'sfupsert', 'db1' );
            const sfModel = defineModel( restoreHost, sfCol.collection, {
                smartFilters : { byTag : () => ({ pipeline : [{ $match : { tag : 'x' } }] }) }
            });

            sfCol.spies.aggregate.mockImplementationOnce(() => makeCursor([]));
            sfCol.spies.updateOne.mockResolvedValueOnce({ matchedCount : 0, modifiedCount : 0, upsertedCount : 1, upsertedId : 'u99' });
            const sfUp = await sfModel.upsert({ filter : { email : 'new@x.com' }, smartFilter : { byTag : 'x' } }, { email : 'new@x.com' });

            expect( sfUp.upserted ).toBe( true );

            // 2. PropertyModel: inheritParentSoftDelete on delete when child has NO softDelete; duplicateIgnore; parentCache upgrade
            const pHost = new TestModels();
            const pCol = makeCollection( 'pdel', 'db1' );

            defineModel( pHost, pCol.collection, {
                softDelete : true,
                converters : {
                    dto : { projection : { name : 1 }, converter : ( d: any ) => ({ id : String( d._id ), name : d.name }) },
                    dbe : { converter : ( d: any ) => d }
                }
            });
            const pChild = definePropertyModel( pHost, pCol.collection, {
                path                    : 'items[]',
                inheritParentSoftDelete : true
            });

            pCol.spies.aggregate.mockImplementationOnce(() => makeCursor([]));
            expect( await pChild.delete( 'i1' )).toBe( false );
            const delPipe = pCol.spies.aggregate.mock.calls[0]![0] as any[];

            expect( JSON.stringify( delPipe )).toContain( '"deleted"' );

            // PropertyModel.create duplicateIgnore returns id without throwing
            const pOid = new ObjectId();

            pCol.spies.aggregate.mockImplementationOnce(() => makeCursor([{ _id : pOid, name : 'P', items : [] }]));
            pCol.spies.updateOne.mockRejectedValueOnce( Object.assign( new Error( 'E11000' ), { code : 11000 }));
            expect( await pChild.create( pOid, { label : 'dup' } as any, 'dup-id', { duplicateIgnore : true })).toBe( 'dup-id' );

            // bulkWrite upgrades parentCache from explicit-ID create (dto) to auto-ID create (dbe)
            pCol.spies.aggregate
                .mockImplementationOnce(() => makeCursor([{ _id : pOid, name : 'P' }]))
                .mockImplementationOnce(() => makeCursor([{ _id : pOid, name : 'P', items : [{ id : 'existing' }] }]));
            pCol.spies.bulkWrite.mockResolvedValueOnce({ insertedCount : 2, matchedCount : 2, modifiedCount : 2, deletedCount : 0, upsertedCount : 0, upsertedIds : {} });
            const upgraded = await pChild.bulkWrite([
                { create : { parentID : pOid, id : 'exp1', data : { label : 'E' } as any } },
                { create : { parentID : pOid, data : { label : 'A' } as any } }
            ]);

            expect( upgraded.insertedIds ).toHaveLength( 2 );
            expect( pCol.spies.aggregate ).toHaveBeenCalledTimes( 4 );
        });
    });

    it( 'list and stream preserve custom pipeline $sort without appending default _id sort', async() =>
    {
        const host = new TestModels();
        const col = makeCollection( 'custom_sort', 'testdb', [ { _id : new ObjectId(), name : 'Alpha', customRank : 10 } ] );
        const model = defineModel<any>( host, col.collection, {} );

        await model.list({ pipeline : [ { $sort : { customRank : -1 } } ] });
        const listPipeline = col.spies.aggregate.mock.calls[0]![0] as any[];
        const listSortStages = listPipeline.filter( s => '$sort' in s );

        expect( listSortStages ).toEqual([ { $sort : { customRank : -1 } } ]);

        col.spies.aggregate.mockClear();

        for await( const _item of model.stream({ pipeline : [ { $sort : { customRank : -1 } } ] }))
        {
            void _item;
        }

        const streamPipeline = col.spies.aggregate.mock.calls[0]![0] as any[];
        const streamSortStages = streamPipeline.filter( s => '$sort' in s );

        expect( streamSortStages ).toEqual([ { $sort : { customRank : -1 } } ]);
    });
});
