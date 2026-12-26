import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { Decimal128, ObjectId, UUID } from 'mongodb';
import
{
    AbstractModels,
    ModelCursorError,
    ModelVersionConflictError,
    createBlindIndexSmartFilter,
    createFieldCipher,
    createFieldEncryptionHooks,
    decryptDocumentFields,
    defineModel,
    definePropertyModel,
    type MongoPropertyDocument,
    type MongoRootDocument
}
from '../../index.js';
import { dropIntegrationDatabase, INTEGRATION_URI } from './helpers.js';

const DB = 'webergency_mongodb_model_modern';

type BsonItemDBE = MongoRootDocument &
{
    _id    : ObjectId
    name   : string
    uid    : UUID
    amount : Decimal128
    when   : Date
};

type ValidatedDocDBE = MongoRootDocument &
{
    _id   : ObjectId
    code  : string
    count : number
    kind  : 'alpha' | 'beta'
};

type PolyBaseDBE = MongoRootDocument &
{
    _id   : ObjectId
    kind  : 'article' | 'video'
    title : string
};

type PolyArticleDBE = PolyBaseDBE &
{
    kind  : 'article'
    words : number
};

type PolyVideoDBE = PolyBaseDBE &
{
    kind     : 'video'
    duration : number
};

type MetricDBE = MongoRootDocument &
{
    _id    : ObjectId
    status : 'open' | 'closed'
    score  : number
    meta   : { region : string }
};

type SecretDBE = MongoRootDocument &
{
    _id      : ObjectId
    label    : string
    ssn      : string
    ssnHash? : string
};

type SubItemDBE = MongoPropertyDocument &
{
    id       : ObjectId
    label    : string
    version? : number
    created? : Date
    updated? : Date
};

type ParentDBE = MongoRootDocument &
{
    _id      : ObjectId
    name     : string
    deleted? : boolean
    tenant   : string
    settings?: { theme : string, id? : string }
    nested   : { items : SubItemDBE[] }
};

type CursorDocDBE = MongoRootDocument &
{
    _id   : ObjectId
    rank  : number | null
    title : string
    flag? : boolean
};

class ModernTestModels extends AbstractModels
{
    bsonItems;
    validatedDocs;
    articles;
    videos;
    metrics;
    secrets;
    parents;
    nestedItems;
    settingsObj;
    cursorDocs;
    readonly cipherV1;
    readonly cipherV2;

    constructor( uri: string, dbName: string )
    {
        super( uri,
        {
            cursorSecret : 'integration-cursor-hmac-secret-123456',
            migrations   :
            [
                {
                    id          : '001-seed-marker',
                    description : 'Create marker doc',
                    up          : async( ctx ) =>
                    {
                        await ctx.db.collection( 'migration_markers' ).insertOne({ _id : 'm1' as any, applied : true });
                    },
                    down : async( ctx ) =>
                    {
                        await ctx.db.collection( 'migration_markers' ).deleteOne({ _id : 'm1' as any });
                    }
                },
                {
                    id          : '002-second-marker',
                    description : 'Create second marker doc',
                    up          : async( ctx ) =>
                    {
                        await ctx.db.collection( 'migration_markers' ).insertOne({ _id : 'm2' as any, applied : true });
                    },
                    down : async( ctx ) =>
                    {
                        await ctx.db.collection( 'migration_markers' ).deleteOne({ _id : 'm2' as any });
                    }
                }
            ]
        });

        const db = this.client.db( dbName );
        const keyV1 = Buffer.alloc( 32, 1 );
        const keyV2 = Buffer.alloc( 32, 2 );
        const blindKey = Buffer.alloc( 32, 9 );

        this.cipherV1 = createFieldCipher({ key : keyV1, keyId : 'v1', blindIndexKey : blindKey });
        this.cipherV2 = createFieldCipher({ key : keyV2, keyId : 'v2', previousKeys : { v1 : keyV1 }, blindIndexKey : blindKey });

        this.bsonItems = defineModel<BsonItemDBE, { id : string, name : string, uid : UUID, amount : Decimal128, when : Date }>(
            this,
            db.collection<BsonItemDBE>( 'bson_items' ),
            {
                cache : { ttl : 60_000, clone : true }
            }
        );

        this.validatedDocs = defineModel<ValidatedDocDBE>(
            this,
            db.collection<ValidatedDocDBE>( 'validated_docs' ),
            {
                jsonSchema :
                {
                    $schema    : 'http://json-schema.org/draft-07/schema#',
                    type       : 'object',
                    required   : [ 'code', 'count', 'kind' ],
                    $defs      : { kindEnum : { enum : [ 'alpha', 'beta' ] } },
                    properties :
                    {
                        code  : { bsonType : 'string', const : 'FIXED' },
                        count : { type : 'integer', exclusiveMinimum : 0 },
                        kind  : { $ref : '#/$defs/kindEnum' }
                    }
                }
            }
        );

        const polyCol = db.collection<PolyBaseDBE>( 'poly_items' );

        this.articles = defineModel<PolyArticleDBE>(
            this,
            polyCol as any,
            {
                discriminator : 'article'
            }
        );

        this.videos = defineModel<PolyVideoDBE>(
            this,
            polyCol as any,
            {
                discriminator : { field : 'kind', value : 'video' }
            }
        );

        this.metrics = defineModel<MetricDBE>(
            this,
            db.collection<MetricDBE>( 'metrics' ),
            {
                converters :
                {
                    summary : { pick : [ 'status', 'score' ] }
                }
            }
        );

        const encHooks = createFieldEncryptionHooks<SecretDBE>(
        {
            cipher : this.cipherV2,
            fields : [ { field : 'ssn', blindIndexField : 'ssnHash', blindIndexDomain : 'ssn' } ]
        });

        this.secrets = defineModel<SecretDBE>(
            this,
            db.collection<SecretDBE>( 'secrets' ),
            {
                hooks        : encHooks,
                smartFilters :
                {
                    bySsn : createBlindIndexSmartFilter( this.cipherV2, 'ssnHash', { domain : 'ssn' })
                }
            }
        );

        const parentsCol = db.collection<ParentDBE>( 'parents' );

        this.parents = defineModel<ParentDBE>(
            this,
            parentsCol,
            {
                softDelete : true,
                access     :
                {
                    filters :
                    {
                        tenantA : async() => ({ tenant : 'a' }),
                        all     : async() => ({})
                    },
                    defaults : ({ operation }) => operation === 'read' ? 'tenantA' : 'all'
                }
            }
        );

        this.nestedItems = definePropertyModel<ParentDBE, SubItemDBE>(
            this,
            parentsCol,
            {
                path                    : 'nested.items[]',
                timestamps              : { createdAt : 'created', updatedAt : 'updated' },
                versioning              : { field : 'version', initialVersion : 1 },
                inheritParentSoftDelete : true,
                inheritParentAccess     : true
            }
        );

        this.settingsObj = definePropertyModel<ParentDBE, { id : string, theme : string }>(
            this,
            parentsCol,
            {
                path : 'settings'
            }
        );

        this.cursorDocs = defineModel<CursorDocDBE>(
            this,
            db.collection<CursorDocDBE>( 'cursor_docs' ),
            {
                cursorNullSafe : true
            }
        );
    }
}

describe( 'modern features & mongodb@8 (real MongoDB)', () =>
{
    let models: ModernTestModels;

    beforeAll( async() =>
    {
        await dropIntegrationDatabase( DB );
        models = new ModernTestModels( INTEGRATION_URI!, DB );
    });

    afterAll( async() =>
    {
        if( models )
        {
            await models.shutdown();
        }

        await dropIntegrationDatabase( DB );
    });

    test( 'BSON v8 UUID, Decimal128, Date, ObjectId round-trip cleanly through L1 cache', async() =>
    {
        const uid = new UUID();
        const amount = Decimal128.fromString( '123.45' );
        const when = new Date( '2026-01-15T10:00:00.000Z' );

        const id = await models.bsonItems.create({ name : 'invoice-1', uid, amount, when });

        const miss = await models.bsonItems.get( id );
        const hit = await models.bsonItems.get( id );

        expect( miss?.uid ).toBeInstanceOf( UUID );
        expect( miss?.uid.toString() ).toBe( uid.toString() );
        expect( hit?.uid ).toBeInstanceOf( UUID );
        expect( hit?.uid.toString() ).toBe( uid.toString() );
        expect( hit?.amount ).toBeInstanceOf( Decimal128 );
        expect( hit?.amount.toString() ).toBe( '123.45' );
        expect( hit?.when ).toBeInstanceOf( Date );
        expect( hit?.when.toISOString() ).toBe( when.toISOString() );

        const stats = models.bsonItems.cacheStats();

        expect( stats.hits ).toBeGreaterThanOrEqual( 1 );

        await models.bsonItems.update( id, { name : 'invoice-1-updated' });
        const afterUpdate = await models.bsonItems.get( id );

        expect( afterUpdate?.name ).toBe( 'invoice-1-updated' );
        expect( afterUpdate?.uid ).toBeInstanceOf( UUID );
    });

    test( 'syncValidator creates missing collection and collMods existing collection with normalized Draft-04 rules', async() =>
    {
        const createRes = await models.validatedDocs.syncValidator();

        expect( createRes.applied ).toBe( true );
        expect( createRes.created ).toBe( true );

        const col = models.validatedDocs.collection;

        await expect( col.insertOne({ _id : new ObjectId(), code : 'FIXED', count : 5, kind : 'alpha' })).resolves.toBeTruthy();
        await expect( col.insertOne({ _id : new ObjectId(), code : 'WRONG', count : 5, kind : 'alpha' })).rejects.toThrow();
        await expect( col.insertOne({ _id : new ObjectId(), code : 'FIXED', count : 0, kind : 'alpha' })).rejects.toThrow();
        await expect( col.insertOne({ _id : new ObjectId(), code : 'FIXED', count : 5, kind : 'gamma' as any })).rejects.toThrow();

        const modRes = await models.validatedDocs.syncValidator({ validationAction : 'warn' });

        expect( modRes.applied ).toBe( true );
        expect( modRes.created ).toBe( false );
        expect( modRes.validationAction ).toBe( 'warn' );
    });

    test( 'migrations run, stay idempotent, take over expired leases, and roll back cleanly', async() =>
    {
        const db = ( models as any ).client.db( DB );

        // Plant an expired lock to confirm lease takeover works against real MongoDB
        await db.collection( '_migrations' ).insertOne(
        {
            _id        : '__migration_lock__' as any,
            locked     : true,
            owner      : 'dead-worker',
            acquiredAt : new Date( Date.now() - 600_000 ),
            expiresAt  : new Date( Date.now() - 10_000 )
        });

        const firstRun = await models.migrate();

        expect( firstRun.applied.map( m => m.id ) ).toEqual([ '001-seed-marker', '002-second-marker' ]);

        const secondRun = await models.migrate();

        expect( secondRun.applied ).toEqual([]);

        const status = await models.migrationStatus();

        expect( status.pending ).toEqual([]);
        expect( status.applied.map( m => m._id ) ).toEqual([ '001-seed-marker', '002-second-marker' ]);

        const markersBefore = await db.collection( 'migration_markers' ).countDocuments();

        expect( markersBefore ).toBe( 2 );

        const rollback = await models.rollbackMigration({ steps : 1 });

        expect( rollback.rolledBack ).toEqual([ '002-second-marker' ]);
        expect( await db.collection( 'migration_markers' ).countDocuments() ).toBe( 1 );
    });

    test( 'discriminators isolate reads/writes across a shared collection while checking uniqueness globally', async() =>
    {
        const sharedId = new ObjectId();
        const artId = await models.articles.create({ title : 'Post 1', words : 1200 } as any, sharedId.toString());
        const vidId = await models.videos.create({ title : 'Clip 1', duration : 90 } as any );

        expect( artId ).toBe( sharedId.toString() );
        expect( await models.articles.count([]) ).toBe( 1 );
        expect( await models.videos.count([]) ).toBe( 1 );

        const artList = await models.articles.list({ sort : { title : 1 } });

        expect( artList.items.map( a => a.title ) ).toEqual([ 'Post 1' ]);

        const vidUpdate = await models.videos.update( artId, { title : 'Hijack' });

        expect( vidUpdate ).toEqual({ matchedCount : 0, modifiedCount : 0 });

        const generated = await models.videos.generateId({ verifyUniqueness : true });

        expect( typeof generated ).toBe( 'string' );
        expect( generated ).not.toBe( vidId );
    });

    test( 'facet and groupBy execute real aggregation pipelines with DTO conversion and having clauses', async() =>
    {
        await models.metrics.createMany(
        [
            { status : 'open', score : 10, meta : { region : 'eu' } },
            { status : 'open', score : 30, meta : { region : 'eu' } },
            { status : 'open', score : 20, meta : { region : 'us' } },
            { status : 'closed', score : 50, meta : { region : 'eu' } }
        ]);

        const faceted = await models.metrics.facet(
        {
            items    : { filter : { status : 'open' }, sort : { score : -1 }, limit : 2, as : 'summary' },
            byStatus : { sortByCount : 'status' },
            total    : { count : true }
        });

        expect( faceted.total ).toEqual([{ count : 4 }]);
        expect( faceted.items ).toHaveLength( 2 );
        expect( faceted.items[0] ).toMatchObject({ status : 'open', score : 30 });
        expect( faceted.byStatus.some( b => b._id === 'open' && b.count === 3 ) ).toBe( true );

        const grouped = await models.metrics.groupBy(
        {
            by     : [ 'meta.region', 'status' ],
            count  : true,
            sum    : { totalScore : 'score' },
            avg    : { avgScore : 'score' },
            having : { count : { $gte : 2 } },
            sort   : { count : -1 },
            limit  : 5
        });

        expect( grouped ).toHaveLength( 1 );
        expect( grouped[0] ).toMatchObject({ count : 2, totalScore : 40, avgScore : 20 });
    });

    test( 'field encryption stores AES-GCM envelopes, supports blind index queries, decrypts, and rotates v1 -> v2', async() =>
    {
        const id = await models.secrets.create({ label : 'alice', ssn : '123-45-6789' });

        const raw = await models.secrets.collection.findOne({ _id : models.secrets.dbeID( id ) });

        expect( raw?.ssn.startsWith( 'enc:v1:v2:' ) ).toBe( true );
        expect( raw?.ssnHash ).toBeTruthy();

        const found = await models.secrets.find({ smartFilter : { bySsn : '123-45-6789' } });

        expect( found ).toBeTruthy();
        const decrypted = decryptDocumentFields( found as any, models.cipherV2, [ 'ssn' ]);

        expect( decrypted.ssn ).toBe( '123-45-6789' );

        const legacyEnc = models.cipherV1.encrypt( '999-88-7777', 'ssn' );

        expect( models.cipherV2.needsRotation( legacyEnc ) ).toBe( true );
        const rotated = models.cipherV2.reencrypt( legacyEnc, 'ssn' );

        expect( rotated.startsWith( 'enc:v1:v2:' ) ).toBe( true );
        expect( models.cipherV2.decrypt( rotated, 'ssn' ) ).toBe( '999-88-7777' );
    });

    test( 'PropertyModel handles dotted nested arrays, single-object paths, parent inheritance, bulkWrite, upsert, and versioning', async() =>
    {
        const parentA = await models.parents.create({ name : 'Alpha', tenant : 'a', nested : { items : [] } });
        const parentB = await models.parents.create({ name : 'Beta', tenant : 'b', nested : { items : [] } });

        const itemA1 = await models.nestedItems.create( parentA, { label : 'one' });
        await expect( models.nestedItems.create( parentB, { label : 'blocked' }) ).rejects.toThrow();
        const itemB1 = await models.nestedItems.create( parentB, { label : 'hidden' }, undefined, { access : false });

        // inheritParentAccess filters out tenant 'b'
        const visible = await models.nestedItems.list({ sort : { label : 1 } });

        expect( visible.items.map( i => i.label ) ).toEqual([ 'one' ]);
        expect( await models.nestedItems.get( itemB1 ) ).toBeNull();

        // bulkWrite batching: create + update
        const bulkRes = await models.nestedItems.bulkWrite(
        [
            { create : { parentID : parentA, data : { label : 'two' } } },
            { update : { id : itemA1, update : { label : 'one-v2' } } }
        ]);

        expect( bulkRes.insertedCount ).toBe( 1 );
        expect( bulkRes.modifiedCount ).toBeGreaterThanOrEqual( 1 );

        // Versioning conflict check
        const fetchedA1 = await models.nestedItems.get( itemA1, { access : false });

        expect( fetchedA1?.version ).toBe( 2 );
        await expect(
            models.nestedItems.update( itemA1, { label : 'stale' }, { expectedVersion : 1, access : false })
        ).rejects.toBeInstanceOf( ModelVersionConflictError );

        // Upsert with timestamps & versioning
        const upsertRes = await models.nestedItems.upsert(
            parentA,
            { label : 'three' },
            { $set : { label : 'three' } },
            { access : false }
        );

        expect( upsertRes.upserted ).toBe( true );
        const three = await models.nestedItems.find({ filter : { label : 'three' }, access : false });

        expect( three?.created ).toBeInstanceOf( Date );
        expect( three?.version ).toBe( 1 );

        // inheritParentSoftDelete hides children when parent is soft-deleted
        await models.parents.delete( parentA );
        expect( await models.nestedItems.list({ access : false }).then( p => p.items.length ) ).toBe( 1 );
        await models.parents.restore( parentA );
        expect( await models.nestedItems.list({ access : false }).then( p => p.items.length ) ).toBe( 4 );

        // Single-object PropertyModel path
        await models.settingsObj.create( parentA, { theme : 'dark' });
        const settings = await models.parents.collection.findOne({ _id : models.parents.dbeID( parentA ) });

        expect( settings?.settings?.theme ).toBe( 'dark' );
    });

    test( 'signed HMAC cursors reject tampering, and forEachBatch + backfill operate cleanly', async() =>
    {
        await models.cursorDocs.createMany(
        [
            { rank : 1, title : 'A' },
            { rank : 2, title : 'B' },
            { rank : null, title : 'C' },
            { rank : 4, title : 'D' }
        ]);

        const page1 = await models.cursorDocs.list({ sort : { rank : 1, _id : 1 }, limit : 2 });

        expect( page1.items ).toHaveLength( 2 );
        expect( page1.nextCursor ).toBeTruthy();

        const tampered = page1.nextCursor!.slice( 0, -2 ) + ( page1.nextCursor!.endsWith( 'aa' ) ? 'bb' : 'aa' );

        await expect(
            models.cursorDocs.list({ sort : { rank : 1, _id : 1 }, limit : 2, cursor : tampered })
        ).rejects.toBeInstanceOf( ModelCursorError );

        const batchedTitles: string[] = [];

        await models.cursorDocs.forEachBatch({ batchSize : 2, sort : { title : 1, _id : 1 } }, async( batch ) =>
        {
            for( const item of batch )
            {
                batchedTitles.push( item.title );
            }
        });

        expect( batchedTitles ).toEqual([ 'A', 'B', 'C', 'D' ]);

        const backfillRes = await models.cursorDocs.backfill(
            async( doc ) => doc.flag ? null : { flag : true },
            { batchSize : 2 }
        );

        expect( backfillRes.scanned ).toBe( 4 );
        expect( backfillRes.modified ).toBe( 4 );
    });
});
