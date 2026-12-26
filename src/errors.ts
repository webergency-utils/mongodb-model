export class ModelError extends Error
{
    readonly code : string;

    constructor( model: object, message: string, cause?: Error );
    constructor( code: string, model: object, message: string, cause?: Error );
    constructor( codeOrModel: string | object, modelOrMessage: object | string, messageOrCause?: string | Error, maybeCause?: Error )
    {
        const hasCode = typeof codeOrModel === 'string';
        const code = hasCode ? codeOrModel : 'MODEL_INTERNAL_ERROR';
        const model = ( hasCode ? modelOrMessage : codeOrModel ) as object;
        const message = ( hasCode ? messageOrCause : modelOrMessage ) as string;
        const cause = ( hasCode ? maybeCause : messageOrCause ) as Error | undefined;

        super( `[${code}] ${model.constructor.name}: ${message}`, { cause });

        this.code = code;

        Error.captureStackTrace( this, cause ? cause.constructor : this.constructor );
    }
}

export class ModelQueryError extends ModelError
{
    constructor( model: object, message: string, cause?: Error )
    {
        super( 'MODEL_QUERY_ERROR', model, message, cause );

        Error.captureStackTrace( this, cause ? cause.constructor : this.constructor );
    }
}

export class ModelConverterError extends ModelError
{
    constructor( model: object, conversion: string, id: unknown, cause?: Error )
    {
        super( 'MODEL_CONVERTER_ERROR', model, `${conversion} converter failed for ${String( id )}`, cause );

        Error.captureStackTrace( this, cause ? cause.constructor : this.constructor );
    }
}

export class ModelAccessDeniedError extends ModelError
{
    constructor( model: object, message: string = 'Access denied' )
    {
        super( 'MODEL_ACCESS_DENIED', model, message );

        Error.captureStackTrace( this, this.constructor );
    }
}

export type ModelValidationIssue =
    {
        message : string
        path?   : ReadonlyArray<string | number | symbol>
    };

export class ModelValidationError extends ModelError
{
    readonly issues : ReadonlyArray<ModelValidationIssue>;

    constructor( model: object, message: string, issues: ReadonlyArray<ModelValidationIssue> = [], cause?: Error )
    {
        super( 'MODEL_VALIDATION_ERROR', model, message, cause );

        this.issues = issues;

        Error.captureStackTrace( this, cause ? cause.constructor : this.constructor );
    }
}

export class ModelAccessConfigError extends ModelError
{
    constructor( model: object, message: string )
    {
        super( 'MODEL_ACCESS_CONFIG', model, message );

        Error.captureStackTrace( this, this.constructor );
    }
}

export class ModelVersionConflictError extends ModelError
{
    readonly id?              : unknown;
    readonly expectedVersion? : number;

    constructor( model: object, id?: unknown, expectedVersion?: number, message?: string )
    {
        super(
            'MODEL_VERSION_CONFLICT',
            model,
            message ?? `Version conflict${id !== undefined ? ` for ${String( id )}` : ''}${expectedVersion !== undefined ? ` (expected version ${expectedVersion})` : ''}`
        );

        this.id = id;
        this.expectedVersion = expectedVersion;

        Error.captureStackTrace( this, this.constructor );
    }
}

export class ModelIdCollisionError extends ModelError
{
    readonly id?      : unknown;
    readonly attempts : number;

    constructor( model: object, id: unknown, attempts: number, message?: string, cause?: Error )
    {
        super(
            'MODEL_ID_COLLISION',
            model,
            message ?? `ID collision after ${attempts} attempt${attempts === 1 ? '' : 's'}${id !== undefined ? ` (last candidate: ${String( id )})` : ''}`,
            cause
        );

        this.id = id;
        this.attempts = attempts;

        Error.captureStackTrace( this, cause ? cause.constructor : this.constructor );
    }
}

export type ModelCursorErrorReason =
    | 'INVALID_FORMAT'
    | 'INVALID_SIGNATURE'
    | 'SORT_MISMATCH'
    | 'INVALID_VALUE';

const STANDALONE_CURSOR_TARGET = Object.freeze({ constructor : { name : 'Cursor' } });

export class ModelCursorError extends ModelError
{
    readonly reason       : ModelCursorErrorReason;
    readonly cursor?      : string;
    readonly rawMessage   : string;
    readonly boundToModel : boolean;

    constructor( message: string, reason?: ModelCursorErrorReason, cursor?: string, cause?: Error );
    constructor( model: object, message: string, reason?: ModelCursorErrorReason, cursor?: string, cause?: Error );
    constructor(
        modelOrMessage: object | string,
        messageOrReason?: string | ModelCursorErrorReason,
        reasonOrCursor?: ModelCursorErrorReason | string,
        cursorOrCause?: string | Error,
        maybeCause?: Error
    )
    {
        const hasModel = typeof modelOrMessage === 'object' && modelOrMessage !== null;
        const target = hasModel ? modelOrMessage : STANDALONE_CURSOR_TARGET;
        const rawMessage = hasModel ? ( messageOrReason as string ) : modelOrMessage;
        const reason = ( hasModel ? ( reasonOrCursor as ModelCursorErrorReason | undefined ) : ( messageOrReason as ModelCursorErrorReason | undefined )) ?? 'INVALID_FORMAT';
        const cursor = hasModel
            ? ( typeof cursorOrCause === 'string' ? cursorOrCause : undefined )
            : ( typeof reasonOrCursor === 'string' ? reasonOrCursor : undefined );
        const cause = hasModel
            ? ( cursorOrCause instanceof Error ? cursorOrCause : maybeCause )
            : ( cursorOrCause instanceof Error ? cursorOrCause : undefined );

        super( 'MODEL_CURSOR_ERROR', target, rawMessage, cause );

        this.reason = reason;
        this.cursor = cursor;
        this.rawMessage = rawMessage;
        this.boundToModel = hasModel;

        Error.captureStackTrace( this, cause ? cause.constructor : this.constructor );
    }

    withModel( model: object ): ModelCursorError
    {
        if( this.boundToModel ){ return this }

        return new ModelCursorError( model, this.rawMessage, this.reason, this.cursor, this.cause instanceof Error ? this.cause : undefined );
    }
}

export type ModelMigrationErrorCode =
    | 'MODEL_MIGRATION_ERROR'
    | 'MODEL_MIGRATION_LOCKED'
    | 'MODEL_MIGRATION_CONFLICT';

export class ModelMigrationError extends ModelError
{
    readonly migrationId? : string;

    constructor( model: object, message: string, migrationId?: string, code: ModelMigrationErrorCode = 'MODEL_MIGRATION_ERROR', cause?: Error )
    {
        super( code, model, message, cause );

        this.migrationId = migrationId;

        Error.captureStackTrace( this, cause ? cause.constructor : this.constructor );
    }
}
