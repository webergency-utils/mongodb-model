import { randomUUID } from 'node:crypto';
import { ClientSession, Collection, Db, Document, MongoClient } from 'mongodb';
import { ModelMigrationError } from './errors.js';
import type
{
    ModelAppliedMigration,
    ModelMigrateOptions,
    ModelMigrateResult,
    ModelMigrationContext,
    ModelMigrationDefinition,
    ModelMigrationRecord,
    ModelMigrationStatusResult,
    ModelRollbackMigrationOptions,
    ModelRollbackMigrationResult
}
    from './types/external.js';

const MIGRATION_LOCK_ID = '__migration_lock__';
const DEFAULT_MIGRATIONS_COLLECTION = '_migrations';
const DEFAULT_LOCK_TTL_MS = 300_000;

type LockDocument =
    {
        _id        : string
        locked     : boolean
        owner      : string
        acquiredAt : Date
        expiresAt  : Date
    };

export type MigrationRunnerHost =
    {
        readonly models? : any
        readonly client  : MongoClient
        resolveMigrationDb( database?: string ): Db
        transaction<T>( fn: ( session: ClientSession ) => Promise<T> ): Promise<T>
    };

function resolveErrorTarget( host: MigrationRunnerHost | object ): object
{
    return ( host && typeof host === 'object' && 'models' in host && ( host as MigrationRunnerHost ).models )
        ? ( host as MigrationRunnerHost ).models
        : host;
}

function validateMigrationsList( host: object, migrations: ModelMigrationDefinition<any>[]): Map<string, ModelMigrationDefinition<any>>
{
    const target = resolveErrorTarget( host );
    const byId = new Map<string, ModelMigrationDefinition<any>>();

    for( let i = 0; i < migrations.length; i++ )
    {
        const m = migrations[i]!;

        if( !m || typeof m.id !== 'string' || m.id.trim().length === 0 )
        {
            throw new ModelMigrationError( target, `Invalid migration definition at index ${i}: non-empty string id is required` );
        }

        if( m.id === MIGRATION_LOCK_ID )
        {
            throw new ModelMigrationError( target, `Migration id "${MIGRATION_LOCK_ID}" is reserved`, m.id );
        }

        if( typeof m.up !== 'function' )
        {
            throw new ModelMigrationError( target, `Migration "${m.id}" is missing an up() handler`, m.id );
        }

        if( byId.has( m.id ))
        {
            throw new ModelMigrationError( target, `Duplicate migration id "${m.id}"`, m.id, 'MODEL_MIGRATION_CONFLICT' );
        }

        byId.set( m.id, m );
    }

    return byId;
}

async function loadAppliedRecords( stateCol: Collection<any> ): Promise<ModelMigrationRecord[]>
{
    const cursor = stateCol.find({ _id : { $ne : MIGRATION_LOCK_ID } });
    const sorted = typeof cursor.sort === 'function' ? cursor.sort({ appliedAt : 1, _id : 1 }) : cursor;
    const docs = await sorted.toArray();

    return docs.map(( doc: any ) => (
        {
            _id        : String( doc._id ),
            ...( doc.description !== undefined ? { description : String( doc.description ) } : {}),
            appliedAt  : doc.appliedAt instanceof Date ? doc.appliedAt : new Date( doc.appliedAt ?? 0 ),
            durationMs : typeof doc.durationMs === 'number' ? doc.durationMs : 0
        }));
}

async function acquireMigrationLock(
    host: object,
    stateCol: Collection<any>,
    owner: string,
    ttlMs: number
): Promise<void>
{
    const now = new Date();
    const expiresAt = new Date( now.getTime() + ttlMs );
    const filter =
    {
        _id : MIGRATION_LOCK_ID,
        $or :
        [
            { locked : { $ne : true } },
            { expiresAt : { $lte : now } }
        ]
    };
    const update =
    {
        $set :
        {
            locked     : true,
            owner,
            acquiredAt : now,
            expiresAt
        }
    };

    try
    {
        if( typeof stateCol.findOneAndUpdate === 'function' )
        {
            const res = await stateCol.findOneAndUpdate( filter, update, { upsert : true, returnDocument : 'after' });
            const doc = ( res && typeof res === 'object' && 'value' in res ? res.value : res ) as LockDocument | null;

            if( !doc || doc.owner !== owner )
            {
                throw new ModelMigrationError( host, 'Migration lock is currently held by another process', undefined, 'MODEL_MIGRATION_LOCKED' );
            }

            return;
        }

        const existing = await stateCol.findOne({ _id : MIGRATION_LOCK_ID }) as LockDocument | null;

        if( existing && existing.locked && existing.expiresAt instanceof Date && existing.expiresAt.getTime() > now.getTime())
        {
            throw new ModelMigrationError( host, 'Migration lock is currently held by another process', undefined, 'MODEL_MIGRATION_LOCKED' );
        }

        await stateCol.updateOne( filter, update, { upsert : true });
    }
    catch( err: any )
    {
        if( err instanceof ModelMigrationError ){ throw err }

        if( err?.code === 11000 )
        {
            throw new ModelMigrationError( host, 'Migration lock is currently held by another process', undefined, 'MODEL_MIGRATION_LOCKED', err instanceof Error ? err : undefined );
        }

        throw err;
    }
}

async function releaseMigrationLock( stateCol: Collection<any>, owner: string ): Promise<void>
{
    await stateCol.deleteOne({ _id : MIGRATION_LOCK_ID, owner });
}

export function startMigrationLockHeartbeat(
    stateCol: Collection<any>,
    owner: string,
    ttlMs: number
): () => void
{
    if( ttlMs <= 0 ){ return () => {} }

    const intervalMs = Math.max( 20, Math.floor( ttlMs / 3 ));
    const timer = setInterval(() =>
    {
        const nextExpiry = new Date( Date.now() + ttlMs );

        void Promise.resolve(
            stateCol.updateOne(
                { _id : MIGRATION_LOCK_ID, owner, locked : true },
                { $set : { expiresAt : nextExpiry } }
            )
        ).catch(() => {});
    }, intervalMs );

    timer.unref?.();

    return () =>
    {
        clearInterval( timer );
    };
}

export async function getMigrationStatus(
    host: MigrationRunnerHost,
    migrations: ModelMigrationDefinition<any>[],
    options?: { database? : string, collection? : string }
): Promise<ModelMigrationStatusResult>
{
    const byId = validateMigrationsList( host, migrations );
    const db = host.resolveMigrationDb( options?.database );
    const stateCol = db.collection<Document & { _id : string }>( options?.collection ?? DEFAULT_MIGRATIONS_COLLECTION );
    const applied = await loadAppliedRecords( stateCol );
    const appliedIds = new Set( applied.map( r => r._id ));
    const pending: string[] = [];

    for( let i = 0; i < migrations.length; i++ )
    {
        const id = migrations[i]!.id;

        if( !appliedIds.has( id ))
        {
            pending.push( id );
        }
    }

    const unknownApplied = applied
        .filter( r => !byId.has( r._id ))
        .map( r => r._id );

    return {
        applied,
        pending,
        unknownApplied
    };
}

export async function runMigrations(
    host: MigrationRunnerHost,
    migrations: ModelMigrationDefinition<any>[],
    options: ModelMigrateOptions = {}
): Promise<ModelMigrateResult>
{
    const start = Date.now();
    const target = resolveErrorTarget( host );
    const byId = validateMigrationsList( host, migrations );
    const dryRun = Boolean( options.dryRun );

    if( options.to !== undefined && !byId.has( options.to ))
    {
        throw new ModelMigrationError( target, `Target migration "${options.to}" does not exist`, options.to );
    }

    if( options.steps !== undefined && ( !Number.isInteger( options.steps ) || options.steps < 0 ))
    {
        throw new ModelMigrationError( target, 'Migration steps must be a non-negative integer' );
    }

    const db = host.resolveMigrationDb( options.database );
    const stateCol = db.collection<Document & { _id : string }>( options.collection ?? DEFAULT_MIGRATIONS_COLLECTION );
    const computePlan = async() =>
    {
        const appliedRecords = await loadAppliedRecords( stateCol );
        const appliedSet = new Set( appliedRecords.map( r => r._id ));
        const skipped: string[] = [];
        const candidates: ModelMigrationDefinition<any>[] = [];

        for( let i = 0; i < migrations.length; i++ )
        {
            const m = migrations[i]!;

            if( appliedSet.has( m.id ))
            {
                skipped.push( m.id );
            }
            else
            {
                candidates.push( m );
            }

            if( options.to !== undefined && m.id === options.to ){ break }
        }

        const toExecute = options.steps !== undefined ? candidates.slice( 0, options.steps ) : candidates;
        const remainingPending = candidates.slice( toExecute.length ).map( m => m.id );

        return { skipped, toExecute, remainingPending };
    };

    if( dryRun )
    {
        const plan = await computePlan();

        return {
            applied    : [],
            pending    : plan.toExecute.map( m => m.id ),
            skipped    : plan.skipped,
            dryRun     : true,
            durationMs : Date.now() - start
        };
    }

    const owner = options.owner ?? randomUUID();
    const lockTTL = options.lockTTL ?? DEFAULT_LOCK_TTL_MS;

    await acquireMigrationLock( target, stateCol, owner, lockTTL );
    const stopHeartbeat = startMigrationLockHeartbeat( stateCol, owner, lockTTL );

    const applied: ModelAppliedMigration[] = [];
    let skipped: string[];
    let remainingPending: string[];
    let primaryError: unknown;
    let lockReleaseError: unknown;

    try
    {
        const plan = await computePlan();

        skipped = plan.skipped;
        remainingPending = plan.remainingPending;
        const toExecute = plan.toExecute;

        for( let i = 0; i < toExecute.length; i++ )
        {
            const m = toExecute[i]!;
            const stepStart = Date.now();
            const useTx = m.transactional ?? options.transactional ?? false;
            let appliedMeta: ModelAppliedMigration | undefined;

            try
            {
                if( useTx )
                {
                    await host.transaction( async( session ) =>
                    {
                        const ctx: ModelMigrationContext =
                        {
                            models : target,
                            db,
                            client : host.client,
                            session,
                            dryRun : false
                        };

                        await m.up( ctx );

                        const appliedAt = new Date();
                        const durationMs = Date.now() - stepStart;
                        const record: ModelMigrationRecord =
                        {
                            _id : m.id,
                            ...( m.description !== undefined ? { description : m.description } : {}),
                            appliedAt,
                            durationMs
                        };

                        await stateCol.updateOne({ _id : m.id }, { $set : record }, { upsert : true, session });
                        appliedMeta =
                        {
                            id : m.id,
                            ...( m.description !== undefined ? { description : m.description } : {}),
                            appliedAt,
                            durationMs
                        };
                    });
                }
                else
                {
                    const ctx: ModelMigrationContext =
                    {
                        models : target,
                        db,
                        client : host.client,
                        dryRun : false
                    };

                    await m.up( ctx );
                }
            }
            catch( err: any )
            {
                if( err instanceof ModelMigrationError ){ throw err }

                throw new ModelMigrationError(
                    target,
                    `Migration "${m.id}" failed: ${err?.message ?? String( err )}`,
                    m.id,
                    'MODEL_MIGRATION_ERROR',
                    err instanceof Error ? err : undefined
                );
            }

            if( !useTx )
            {
                const appliedAt = new Date();
                const durationMs = Date.now() - stepStart;
                const record: ModelMigrationRecord =
                {
                    _id : m.id,
                    ...( m.description !== undefined ? { description : m.description } : {}),
                    appliedAt,
                    durationMs
                };

                await stateCol.updateOne({ _id : m.id }, { $set : record }, { upsert : true });
                appliedMeta =
                {
                    id : m.id,
                    ...( m.description !== undefined ? { description : m.description } : {}),
                    appliedAt,
                    durationMs
                };
            }

            if( appliedMeta )
            {
                applied.push( appliedMeta );
            }
        }
    }
    catch( err )
    {
        primaryError = err;
        throw err;
    }
    finally
    {
        stopHeartbeat();

        try
        {
            await releaseMigrationLock( stateCol, owner );
        }
        catch( releaseErr )
        {
            if( !primaryError )
            {
                lockReleaseError = releaseErr;
            }
        }
    }

    if( lockReleaseError ){ throw lockReleaseError }

    return {
        applied,
        pending    : remainingPending,
        skipped,
        dryRun     : false,
        durationMs : Date.now() - start
    };
}

export async function rollbackMigrations(
    host: MigrationRunnerHost,
    migrations: ModelMigrationDefinition<any>[],
    options: ModelRollbackMigrationOptions = {}
): Promise<ModelRollbackMigrationResult>
{
    const start = Date.now();
    const target = resolveErrorTarget( host );
    const byId = validateMigrationsList( host, migrations );
    const dryRun = Boolean( options.dryRun );

    if( options.to !== undefined && options.to !== '' && !byId.has( options.to ))
    {
        throw new ModelMigrationError( target, `Target migration "${options.to}" does not exist`, options.to );
    }

    if( options.steps !== undefined && ( !Number.isInteger( options.steps ) || options.steps < 0 ))
    {
        throw new ModelMigrationError( target, 'Rollback steps must be a non-negative integer' );
    }

    const db = host.resolveMigrationDb( options.database );
    const stateCol = db.collection<Document & { _id : string }>( options.collection ?? DEFAULT_MIGRATIONS_COLLECTION );
    const orderIndex = new Map<string, number>();

    for( let i = 0; i < migrations.length; i++ )
    {
        orderIndex.set( migrations[i]!.id, i );
    }

    const computeRollbackPlan = async() =>
    {
        const appliedRecords = await loadAppliedRecords( stateCol );
        const orderedApplied = [ ...appliedRecords ].sort(( a, b ) =>
        {
            const idxA = orderIndex.get( a._id );
            const idxB = orderIndex.get( b._id );

            if( idxA !== undefined && idxB !== undefined ){ return idxB - idxA }

            return b.appliedAt.getTime() - a.appliedAt.getTime();
        });

        let targets: ModelMigrationRecord[];

        if( options.to !== undefined )
        {
            if( options.to === '' )
            {
                targets = orderedApplied;
            }
            else
            {
                const targetIdx = orderIndex.get( options.to )!;

                targets = orderedApplied.filter( r =>
                {
                    const rIdx = orderIndex.get( r._id );

                    return rIdx === undefined || rIdx > targetIdx;
                });
            }
        }
        else
        {
            const steps = options.steps ?? 1;

            targets = orderedApplied.slice( 0, steps );
        }

        const resolvedTargets: ModelMigrationDefinition<any>[] = [];

        for( let i = 0; i < targets.length; i++ )
        {
            const rec = targets[i]!;
            const def = byId.get( rec._id );

            if( !def )
            {
                throw new ModelMigrationError( target, `Cannot rollback unknown applied migration "${rec._id}"`, rec._id );
            }

            if( typeof def.down !== 'function' )
            {
                throw new ModelMigrationError( target, `Migration "${def.id}" does not define a down() handler`, def.id );
            }

            resolvedTargets.push( def );
        }

        const targetIdSet = new Set( resolvedTargets.map( m => m.id ));
        const remaining = appliedRecords
            .filter( r => !targetIdSet.has( r._id ))
            .map( r => r._id );

        return { resolvedTargets, remaining };
    };

    if( dryRun )
    {
        const plan = await computeRollbackPlan();

        return {
            rolledBack : plan.resolvedTargets.map( m => m.id ),
            remaining  : plan.remaining,
            dryRun     : true,
            durationMs : Date.now() - start
        };
    }

    const owner = options.owner ?? randomUUID();
    const lockTTL = options.lockTTL ?? DEFAULT_LOCK_TTL_MS;

    await acquireMigrationLock( target, stateCol, owner, lockTTL );
    const stopHeartbeat = startMigrationLockHeartbeat( stateCol, owner, lockTTL );

    const rolledBack: string[] = [];
    let remaining: string[];
    let primaryError: unknown;
    let lockReleaseError: unknown;

    try
    {
        const plan = await computeRollbackPlan();

        remaining = plan.remaining;
        const resolvedTargets = plan.resolvedTargets;

        for( let i = 0; i < resolvedTargets.length; i++ )
        {
            const m = resolvedTargets[i]!;
            const useTx = m.transactional ?? options.transactional ?? false;

            try
            {
                if( useTx )
                {
                    await host.transaction( async( session ) =>
                    {
                        const ctx: ModelMigrationContext =
                        {
                            models : target,
                            db,
                            client : host.client,
                            session,
                            dryRun : false
                        };

                        await m.down!( ctx );
                        await stateCol.deleteOne({ _id : m.id }, { session });
                    });
                }
                else
                {
                    const ctx: ModelMigrationContext =
                    {
                        models : target,
                        db,
                        client : host.client,
                        dryRun : false
                    };

                    await m.down!( ctx );
                }
            }
            catch( err: any )
            {
                if( err instanceof ModelMigrationError ){ throw err }

                throw new ModelMigrationError(
                    target,
                    `Rollback of migration "${m.id}" failed: ${err?.message ?? String( err )}`,
                    m.id,
                    'MODEL_MIGRATION_ERROR',
                    err instanceof Error ? err : undefined
                );
            }

            if( !useTx )
            {
                await stateCol.deleteOne({ _id : m.id });
            }

            rolledBack.push( m.id );
        }
    }
    catch( err )
    {
        primaryError = err;
        throw err;
    }
    finally
    {
        stopHeartbeat();

        try
        {
            await releaseMigrationLock( stateCol, owner );
        }
        catch( releaseErr )
        {
            if( !primaryError )
            {
                lockReleaseError = releaseErr;
            }
        }
    }

    if( lockReleaseError ){ throw lockReleaseError }

    return {
        rolledBack,
        remaining,
        dryRun     : false,
        durationMs : Date.now() - start
    };
}
