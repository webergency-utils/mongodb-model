import { isDeepStrictEqual } from 'node:util';
import { Collection, Document } from 'mongodb';
import { isForeignObjectIdLike, isLibraryObjectId } from '../helpers/mongo.js';
import { resolveRedactFieldsSet } from '../events.js';
import
{
    ModelAuditAction,
    ModelAuditCallback,
    ModelAuditConfig,
    ModelAuditDiffChange,
    ModelRetryConfig,
    ModelRetryOptions
}
    from '../types/external.js';

const TRANSIENT_MONGO_ERROR_CODES = new Set(
    [
        6,      // HostUnreachable
        7,      // HostNotFound
        89,     // NetworkTimeout
        91,     // ShutdownInProgress
        112,    // WriteConflict
        189,    // PrimarySteppedDown
        262,    // ExceededTimeLimit
        9001,   // SocketException
        10107,  // NotWritablePrimary
        11600,  // InterruptedAtShutdown
        11602,  // InterruptedDueToReplStateChange
        13435,  // NotPrimaryNoSecondaryOk
        13436   // NotPrimaryOrSecondary
    ]);

const TRANSIENT_MONGO_ERROR_LABELS = new Set(
    [
        'TransientTransactionError',
        'UnknownTransactionCommitResult',
        'RetryableWriteError'
    ]);

const TRANSIENT_MONGO_ERROR_NAMES = new Set(
    [
        'MongoNetworkError',
        'MongoNetworkTimeoutError',
        'MongoServerSelectionError',
        'MongoWriteConcernError'
    ]);

export function isTransientMongoError( error: unknown ): boolean
{
    if( !error || typeof error !== 'object' ){ return false }

    const err = error as any;

    if( typeof err.hasErrorLabel === 'function' )
    {
        for( const label of TRANSIENT_MONGO_ERROR_LABELS )
        {
            if( err.hasErrorLabel( label )){ return true }
        }
    }

    if( Array.isArray( err.errorLabels ) && err.errorLabels.some(( l: unknown ) => typeof l === 'string' && TRANSIENT_MONGO_ERROR_LABELS.has( l )))
    {
        return true;
    }

    if( typeof err.code === 'number' && TRANSIENT_MONGO_ERROR_CODES.has( err.code )){ return true }

    if( typeof err.name === 'string' && TRANSIENT_MONGO_ERROR_NAMES.has( err.name )){ return true }

    if( typeof err.codeName === 'string' && /WriteConflict|TransientTransactionError|UnknownTransactionCommitResult|PrimarySteppedDown|NotWritablePrimary|InterruptedAtShutdown|InterruptedDueToReplStateChange|HostUnreachable|NetworkTimeout|SocketException|ExceededTimeLimit/i.test( err.codeName ))
    {
        return true;
    }

    if( typeof err.message === 'string' && /WriteConflict|TransientTransactionError|UnknownTransactionCommitResult|PrimarySteppedDown|NotWritablePrimary|ECONNRESET|ETIMEDOUT|socket hang up/i.test( err.message ))
    {
        return true;
    }

    return false;
}

export type ResolvedRetryConfig =
    {
        maxAttempts  : number
        baseDelayMs  : number
        maxDelayMs   : number
        jitter       : boolean
        shouldRetry? : ( error: unknown, attempt: number ) => boolean | Promise<boolean>
        onRetry?     : ( error: unknown, attempt: number, delayMs: number ) => void | Promise<void>
    };

export function resolveRetryConfig( config?: ModelRetryConfig, fallback?: ResolvedRetryConfig ): ResolvedRetryConfig | undefined
{
    if( config === false ){ return undefined }

    if( config === undefined ){ return fallback }

    const opts: ModelRetryOptions = config === true
        ? {}
        : ( typeof config === 'number' ? { maxAttempts : config } : config );

    return {
        maxAttempts : Math.max( 1, Math.floor( opts.maxAttempts ?? fallback?.maxAttempts ?? 3 )),
        baseDelayMs : Math.max( 0, opts.baseDelayMs ?? fallback?.baseDelayMs ?? 25 ),
        maxDelayMs  : Math.max( 0, opts.maxDelayMs ?? fallback?.maxDelayMs ?? 1000 ),
        jitter      : opts.jitter ?? fallback?.jitter ?? true,
        shouldRetry : opts.shouldRetry ?? fallback?.shouldRetry,
        onRetry     : opts.onRetry ?? fallback?.onRetry
    };
}

export async function executeWithTransientRetry<T>(
    fn: ( attempt: number ) => Promise<T>,
    options?: ModelRetryConfig,
    fallback?: ResolvedRetryConfig
): Promise<T>
{
    const resolved = resolveRetryConfig( options ?? true, fallback );

    if( !resolved || resolved.maxAttempts <= 1 ){ return fn( 1 ) }

    for( let attempt = 1; attempt <= resolved.maxAttempts; attempt++ )
    {
        try
        {
            return await fn( attempt );
        }
        catch( error )
        {
            if( attempt >= resolved.maxAttempts ){ throw error }

            const retryable = resolved.shouldRetry
                ? await resolved.shouldRetry( error, attempt )
                : isTransientMongoError( error );

            if( !retryable ){ throw error }

            const expDelay = Math.min( resolved.maxDelayMs, resolved.baseDelayMs * Math.pow( 2, attempt - 1 ));
            const delayMs = resolved.jitter
                ? Math.floor( expDelay * ( 0.5 + ( Math.random() * 0.5 )))
                : expDelay;

            await resolved.onRetry?.( error, attempt, delayMs );

            if( delayMs > 0 )
            {
                await new Promise( resolve => setTimeout( resolve, delayMs ));
            }
        }
    }

    /* c8 ignore next */
    return fn( resolved.maxAttempts );
}

export type ResolvedAuditConfig<DBE extends Document = Document> =
    {
        collection?       : string | Collection<Document>
        onAudit?          : ModelAuditCallback<DBE>
        actions           : Set<ModelAuditAction>
        captureBefore     : boolean
        captureAfter      : boolean
        computeDiff       : boolean
        redactFields?     : Set<string>
        redactReplacement : string
    };

export function resolveAuditConfig<DBE extends Document = Document>(
    config?: ModelAuditConfig<DBE>,
    fallback?: ResolvedAuditConfig<DBE>
): ResolvedAuditConfig<DBE> | undefined
{
    if( config === false ){ return undefined }

    if( config === undefined ){ return fallback }

    const opts = ( config === true
        ? {}
        : ( typeof config === 'string'
            ? { collection : config }
            : ( typeof config === 'function' ? { onAudit : config } : config ))) as {
        enabled?           : boolean
        collection?        : string | Collection<Document>
        onAudit?           : ModelAuditCallback<DBE>
        actions?           : ModelAuditAction[]
        captureBefore?     : boolean
        captureAfter?      : boolean
        computeDiff?       : boolean
        redactFields?      : string[] | boolean
        redactReplacement? : string
    };

    if( opts.enabled === false ){ return undefined }

    const onAudit = opts.onAudit ?? fallback?.onAudit;

    return {
        collection        : opts.collection ?? fallback?.collection ?? ( onAudit ? undefined : 'audit_logs' ),
        onAudit,
        actions           : opts.actions ? new Set<ModelAuditAction>( opts.actions ) : ( fallback?.actions ?? new Set<ModelAuditAction>([ 'create', 'update', 'delete' ])),
        captureBefore     : opts.captureBefore ?? fallback?.captureBefore ?? true,
        captureAfter      : opts.captureAfter ?? fallback?.captureAfter ?? true,
        computeDiff       : opts.computeDiff ?? fallback?.computeDiff ?? true,
        redactFields      : opts.redactFields !== undefined ? resolveRedactFieldsSet( opts.redactFields ) : fallback?.redactFields,
        redactReplacement : opts.redactReplacement ?? fallback?.redactReplacement ?? '[REDACTED]'
    };
}

function areAuditValuesEqual( a: unknown, b: unknown ): boolean
{
    if( a === b ){ return true }

    if(( isLibraryObjectId( a ) || isForeignObjectIdLike( a )) && ( isLibraryObjectId( b ) || isForeignObjectIdLike( b )))
    {
        return String( a ) === String( b );
    }

    return isDeepStrictEqual( a, b );
}

export function computeAuditDiff(
    before: Record<string, any> | undefined,
    after: Record<string, any> | undefined,
    redactFields?: Set<string>
): Record<string, ModelAuditDiffChange> | undefined
{
    if( !before || !after || typeof before !== 'object' || typeof after !== 'object' ){ return undefined }

    const keys = new Set([ ...Object.keys( before ), ...Object.keys( after ) ]);
    const changes: Record<string, ModelAuditDiffChange> = {};

    for( const key of keys )
    {
        if( redactFields && ( redactFields.has( key ) || redactFields.has( key.toLowerCase()))){ continue }

        if( !areAuditValuesEqual( before[key], after[key]))
        {
            changes[key] =
            {
                before : before[key],
                after  : after[key]
            };
        }
    }

    return Object.keys( changes ).length > 0 ? changes : undefined;
}
