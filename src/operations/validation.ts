import { Document } from 'mongodb';
import { isUpdateOperator } from '../helpers/mongo.js';
import { objectSet } from '../helpers/object.js';
import { ModelValidationError, ModelValidationIssue } from '../errors.js';
import { extractSchemaJsonSchema } from './json-schema.js';
import
{
    ModelSchemaInput,
    ModelValidationContext,
    ModelValidationOperation,
    ModelValidatorConfig,
    ModelValidatorFn,
    ModelValidatorInput
}
    from '../types/external.js';

function isPerOperationValidatorMap( config: ModelValidatorConfig<any> ): config is { create? : ModelValidatorInput<any>, update? : ModelValidatorInput<any> }
{
    return typeof config === 'object'
        && config !== null
        && !( '~standard' in config )
        && !( 'safeParse' in config )
        && !( 'safeParseAsync' in config )
        && !( 'parse' in config )
        && ( 'create' in config || 'update' in config );
}

function extractIssuePathSegments( issue: ModelValidationIssue ): string[]
{
    const rawPath = ( issue as any )?.path;

    if( typeof rawPath === 'string' && rawPath.length > 0 )
    {
        return rawPath.split( '.' );
    }

    if( Array.isArray( rawPath ))
    {
        const segments: string[] = [];

        for( const item of rawPath )
        {
            if( typeof item === 'string' || typeof item === 'number' )
            {
                segments.push( String( item ));
            }
            else if( item && typeof item === 'object' && 'key' in item && ( typeof item.key === 'string' || typeof item.key === 'number' ))
            {
                segments.push( String( item.key ));
            }
        }

        return segments;
    }

    return [];
}

function expandDottedUpdatePatch( patch: Record<string, any> ): { expanded : Record<string, any>, hasDotted : boolean, patchKeys : string[] }
{
    const expanded: Record<string, any> = {};
    const patchKeys = Object.keys( patch );
    let hasDotted = false;

    for( const key of patchKeys )
    {
        if( key.includes( '.' ))
        {
            hasDotted = true;
            objectSet( expanded, key.split( '.' ), patch[key]);
        }
        else
        {
            expanded[key] = patch[key];
        }
    }

    return { expanded, hasDotted, patchKeys };
}

async function evaluateSchemaIssues(
    schema: ModelSchemaInput<any>,
    candidate: unknown
): Promise<{ ok : true, value : any } | { ok : false, issues : ReadonlyArray<ModelValidationIssue>, message : string, hasStructuredPaths : boolean }>
{
    try
    {
        if( '~standard' in schema )
        {
            const res = await schema['~standard'].validate( candidate );

            if( res.issues )
            {
                const hasPaths = res.issues.some( i => extractIssuePathSegments( i ).length > 0 );

                return {
                    ok                 : false,
                    issues             : res.issues,
                    message            : res.issues[0]?.message ?? 'Validation failed',
                    hasStructuredPaths : hasPaths
                };
            }

            return { ok : true, value : res.value };
        }

        if( 'safeParseAsync' in schema && typeof schema.safeParseAsync === 'function' )
        {
            const res = await schema.safeParseAsync( candidate );

            if( !res.success )
            {
                const issues = res.error?.issues ?? [];
                const hasPaths = issues.some( i => extractIssuePathSegments( i ).length > 0 );

                return {
                    ok                 : false,
                    issues,
                    message            : issues[0]?.message ?? res.error?.message ?? 'Validation failed',
                    hasStructuredPaths : hasPaths
                };
            }

            return { ok : true, value : res.data ?? candidate };
        }

        if( 'safeParse' in schema && typeof schema.safeParse === 'function' )
        {
            const res = schema.safeParse( candidate );

            if( !res.success )
            {
                const issues = res.error?.issues ?? [];
                const hasPaths = issues.some( i => extractIssuePathSegments( i ).length > 0 );

                return {
                    ok                 : false,
                    issues,
                    message            : issues[0]?.message ?? res.error?.message ?? 'Validation failed',
                    hasStructuredPaths : hasPaths
                };
            }

            return { ok : true, value : res.data ?? candidate };
        }

        if( 'parse' in schema && typeof schema.parse === 'function' )
        {
            const val = await schema.parse( candidate );

            return { ok : true, value : val };
        }

        return { ok : true, value : candidate };
    }
    catch( err: any )
    {
        const rawIssues: ModelValidationIssue[] = Array.isArray( err?.issues )
            ? err.issues
            : ( Array.isArray( err?.errors ) ? err.errors : []);
        const hasPaths = rawIssues.some( i => extractIssuePathSegments( i ).length > 0 );
        const message = rawIssues[0]?.message ?? err?.message ?? String( err );

        return {
            ok                 : false,
            issues             : rawIssues.length > 0 ? rawIssues : [{ message }],
            message,
            hasStructuredPaths : hasPaths
        };
    }
}

function getJsonSchemaPropertyDef( jsonSchema: Document | undefined, dottedField: string ): { prop? : Document, required : boolean }
{
    if( !jsonSchema || typeof jsonSchema !== 'object' ){ return { required : false } }

    const parts = dottedField.split( '.' );
    let current: Document | undefined = jsonSchema;

    for( let i = 0; i < parts.length; i++ )
    {
        if( !current || typeof current !== 'object' ){ return { required : false } }

        const part = parts[i]!;
        const props = current.properties as Record<string, Document> | undefined;
        const reqList = Array.isArray( current.required ) ? current.required : [];
        const isReq = reqList.includes( part );
        const prop = props?.[part];

        if( i === parts.length - 1 )
        {
            return { prop, required : isReq };
        }

        current = prop?.items && typeof prop.items === 'object' && !Array.isArray( prop.items )
            ? prop.items
            : prop;
    }

    return { required : false };
}

function isDefinitelyNonNumericJsonSchemaProp( prop?: Document ): boolean
{
    if( !prop || typeof prop !== 'object' ){ return false }

    const t = prop.type ?? prop.bsonType;

    if( typeof t === 'string' )
    {
        return t === 'string' || t === 'boolean' || t === 'bool' || t === 'object' || t === 'array';
    }

    if( Array.isArray( t ) && t.length > 0 )
    {
        return !t.some( item => item === 'number' || item === 'integer' || item === 'int' || item === 'long' || item === 'double' || item === 'decimal' );
    }

    return false;
}

export function createPartialUpdateValidator( schema: ModelSchemaInput<any> ): ModelValidatorFn<any>
{
    let cachedJsonSchema: Document | undefined | null = null;
    const getJsonSchema = (): Document | undefined =>
    {
        if( cachedJsonSchema === null )
        {
            cachedJsonSchema = extractSchemaJsonSchema( schema );
        }

        return cachedJsonSchema;
    };

    const validatePartialPatch = async(
        patch: Record<string, any>,
        options?: { elementOnlyForArrays? : boolean, arrayPushPaths? : string[] }
    ): Promise<Record<string, any>> =>
    {
        if( !patch || typeof patch !== 'object' || Array.isArray( patch )){ return patch }

        const { expanded, hasDotted, patchKeys } = expandDottedUpdatePatch( patch );

        if( patchKeys.length === 0 ){ return patch }

        // Guard against setting required fields to undefined (which becomes $unset)
        if( !options?.elementOnlyForArrays )
        {
            const undefFields = patchKeys.filter( k => patch[k] === undefined );

            if( undefFields.length > 0 )
            {
                const js = getJsonSchema();

                for( const field of undefFields )
                {
                    const { required } = getJsonSchemaPropertyDef( js, field );

                    if( required )
                    {
                        const message = `Cannot unset required field "${field}"`;

                        throw Object.assign( new Error( message ), { issues : [{ message, path : field.split( '.' ) }] });
                    }

                    const single = expandDottedUpdatePatch({ [field] : undefined });
                    const check = await evaluateSchemaIssues( schema, single.expanded );

                    if( !check.ok && check.hasStructuredPaths )
                    {
                        const matching = check.issues.filter( issue =>
                            extractIssuePathSegments( issue ).join( '.' ) === field
                        );

                        if( matching.length > 0 )
                        {
                            throw Object.assign(
                                new Error( matching[0]?.message ?? `Cannot unset required field "${field}"` ),
                                { issues : matching }
                            );
                        }
                    }
                }
            }
        }

        const partialMethod = typeof ( schema as any ).partial === 'function' ? ( schema as any ).partial : undefined;
        const targetSchema: ModelSchemaInput<any> = partialMethod && !hasDotted
            ? partialMethod.call( schema )
            : schema;
        const usedPartialMethod = targetSchema !== schema;
        const outcome = await evaluateSchemaIssues( targetSchema, expanded );

        if( outcome.ok )
        {
            if( usedPartialMethod && !hasDotted && outcome.value && typeof outcome.value === 'object' )
            {
                return outcome.value;
            }

            return patch;
        }

        if( usedPartialMethod && !options?.elementOnlyForArrays )
        {
            throw Object.assign( new Error( outcome.message ), { issues : outcome.issues });
        }

        if( !outcome.hasStructuredPaths )
        {
            // parse()-only schema without path-level issues cannot distinguish omitted fields from invalid fields on partial updates
            return patch;
        }

        const relevantIssues = outcome.issues.filter( issue =>
        {
            const segs = extractIssuePathSegments( issue );

            if( segs.length === 0 ){ return false }

            const issuePath = segs.join( '.' );

            if( options?.elementOnlyForArrays && ( issue as any ).code === 'too_small' && ( options.arrayPushPaths ? options.arrayPushPaths.includes( issuePath ) : segs.length >= 1 ))
            {
                return false;
            }

            return patchKeys.some( k => issuePath === k || issuePath.startsWith( `${k}.` ));
        });

        if( relevantIssues.length > 0 )
        {
            throw Object.assign(
                new Error( relevantIssues[0]?.message ?? outcome.message ),
                { issues : relevantIssues }
            );
        }

        return patch;
    };

    return async( data: any, context: ModelValidationContext ) =>
    {
        if( !data || typeof data !== 'object' ){ return data }

        if( !context.isUpdateOperator )
        {
            return validatePartialPatch( data );
        }

        const nextData: Record<string, any> = { ...data };

        if( data.$set && typeof data.$set === 'object' && !Array.isArray( data.$set ))
        {
            nextData.$set = await validatePartialPatch( data.$set );
        }

        if( data.$setOnInsert && typeof data.$setOnInsert === 'object' && !Array.isArray( data.$setOnInsert ))
        {
            nextData.$setOnInsert = await validatePartialPatch( data.$setOnInsert );
        }

        for( const numOp of [ '$inc', '$mul' ] as const )
        {
            const opSpec = data[numOp];

            if( opSpec && typeof opSpec === 'object' && !Array.isArray( opSpec ))
            {
                const js = getJsonSchema();

                for( const [ field, amount ] of Object.entries( opSpec ))
                {
                    if( typeof amount !== 'number' || !Number.isFinite( amount ))
                    {
                        const message = `Update operator ${numOp} on "${field}" requires a finite number`;

                        throw Object.assign( new Error( message ), { issues : [{ message, path : field.split( '.' ) }] });
                    }

                    const { prop } = getJsonSchemaPropertyDef( js, field );

                    if( isDefinitelyNonNumericJsonSchemaProp( prop ))
                    {
                        const message = `Update operator ${numOp} cannot be applied to non-numeric field "${field}"`;

                        throw Object.assign( new Error( message ), { issues : [{ message, path : field.split( '.' ) }] });
                    }
                }
            }
        }

        for( const cmpOp of [ '$min', '$max' ] as const )
        {
            if( data[cmpOp] && typeof data[cmpOp] === 'object' && !Array.isArray( data[cmpOp]))
            {
                nextData[cmpOp] = await validatePartialPatch( data[cmpOp]);
            }
        }

        for( const arrOp of [ '$push', '$addToSet' ] as const )
        {
            const opSpec = data[arrOp];

            if( opSpec && typeof opSpec === 'object' && !Array.isArray( opSpec ))
            {
                const arrayPatch: Record<string, any> = {};

                for( const [ field, rawVal ] of Object.entries( opSpec ))
                {
                    const items = rawVal && typeof rawVal === 'object' && !Array.isArray( rawVal ) && '$each' in rawVal && Array.isArray(( rawVal as any ).$each )
                        ? ( rawVal as any ).$each
                        : [ rawVal ];

                    arrayPatch[field] = items;
                }

                await validatePartialPatch( arrayPatch, { elementOnlyForArrays : true, arrayPushPaths : Object.keys( arrayPatch ) });
            }
        }

        if( data.$unset && typeof data.$unset === 'object' && !Array.isArray( data.$unset ))
        {
            const js = getJsonSchema();

            for( const field of Object.keys( data.$unset ))
            {
                const { required } = getJsonSchemaPropertyDef( js, field );

                if( required )
                {
                    const message = `Cannot $unset required field "${field}"`;

                    throw Object.assign( new Error( message ), { issues : [{ message, path : field.split( '.' ) }] });
                }

                const { expanded } = expandDottedUpdatePatch({ [field] : undefined });
                const outcome = await evaluateSchemaIssues( schema, expanded );

                if( !outcome.ok && outcome.hasStructuredPaths )
                {
                    const matching = outcome.issues.filter( issue =>
                    {
                        const segs = extractIssuePathSegments( issue );

                        return segs.join( '.' ) === field;
                    });

                    if( matching.length > 0 )
                    {
                        throw Object.assign(
                            new Error( `Cannot $unset required field "${field}": ${matching[0]?.message ?? outcome.message}` ),
                            { issues : matching }
                        );
                    }
                }
            }
        }

        return nextData;
    };
}

export function createSchemaValidatorConfig<DBE extends Document = Document>( schema?: ModelSchemaInput<any> ): ModelValidatorConfig<DBE> | undefined
{
    if( !schema ){ return undefined }

    return {
        create : schema,
        update : createPartialUpdateValidator( schema )
    };
}

function validateNumericOperatorFields( model: object, data: Record<string, any> ): void
{
    for( const numOp of [ '$inc', '$mul' ] as const )
    {
        const opSpec = data[numOp];

        if( opSpec && typeof opSpec === 'object' && !Array.isArray( opSpec ))
        {
            for( const [ field, amount ] of Object.entries( opSpec ))
            {
                if( typeof amount !== 'number' || !Number.isFinite( amount ))
                {
                    const message = `Update operator ${numOp} on "${field}" requires a finite number`;

                    throw new ModelValidationError( model, message, [{ message, path : field.split( '.' ) }]);
                }
            }
        }
    }
}

async function runSingleValidator(
    model: object,
    validator: ModelValidatorInput<any>,
    data: any,
    context: ModelValidationContext
): Promise<any>
{
    try
    {
        if( typeof validator === 'function' )
        {
            const res = await validator( data, context );

            if( res === false ){ throw new ModelValidationError( model, 'Validation failed' ) }

            return res && typeof res === 'object' ? res : data;
        }

        const isSchemaTargetOperator = context.isUpdateOperator && data && typeof data === 'object';

        if( isSchemaTargetOperator )
        {
            validateNumericOperatorFields( model, data );
        }

        const target = isSchemaTargetOperator ? data.$set : data;

        if( isSchemaTargetOperator && ( target === undefined || typeof target !== 'object' || target === null ))
        {
            return data;
        }

        let validatedTarget = target;

        if( '~standard' in validator )
        {
            const res = await validator['~standard'].validate( target );

            if( res.issues )
            {
                throw new ModelValidationError( model, res.issues[0]?.message ?? 'Validation failed', res.issues );
            }

            validatedTarget = res.value;
        }
        else if( 'safeParseAsync' in validator && typeof validator.safeParseAsync === 'function' )
        {
            const res = await validator.safeParseAsync( target );

            if( !res.success )
            {
                const issues = res.error?.issues ?? [];

                throw new ModelValidationError( model, issues[0]?.message ?? res.error?.message ?? 'Validation failed', issues );
            }

            validatedTarget = res.data ?? target;
        }
        else if( 'safeParse' in validator && typeof validator.safeParse === 'function' )
        {
            const res = validator.safeParse( target );

            if( !res.success )
            {
                const issues = res.error?.issues ?? [];

                throw new ModelValidationError( model, issues[0]?.message ?? res.error?.message ?? 'Validation failed', issues );
            }

            validatedTarget = res.data ?? target;
        }
        else if( 'parse' in validator && typeof validator.parse === 'function' )
        {
            validatedTarget = await validator.parse( target );
        }

        return isSchemaTargetOperator ? { ...data, $set : validatedTarget } : validatedTarget;
    }
    catch( err: any )
    {
        if( err instanceof ModelValidationError ){ throw err }

        const rawIssues = Array.isArray( err?.issues ) ? err.issues : ( Array.isArray( err?.errors ) ? err.errors : []);
        const message = rawIssues[0]?.message ?? err?.message ?? String( err );
        const issues = rawIssues.length > 0 ? rawIssues : [{ message }];

        throw new ModelValidationError( model, message, issues, err instanceof Error ? err : undefined );
    }
}

export async function executeModelValidator<T>(
    model: object,
    validatorConfig: ModelValidatorConfig<any> | undefined,
    methodValidator: ModelValidatorFn<any> | undefined,
    data: T,
    operation: ModelValidationOperation
): Promise<T>
{
    if( !validatorConfig && !methodValidator ){ return data }

    const isCreate = operation === 'create' || operation === 'createMany';
    const isOp = !isCreate && typeof data === 'object' && data !== null && isUpdateOperator( data as object );
    const context: ModelValidationContext = { operation, isUpdateOperator : isOp };
    const configValidator = validatorConfig
        ? ( isPerOperationValidatorMap( validatorConfig )
            ? ( isCreate ? validatorConfig.create : validatorConfig.update )
            : validatorConfig )
        : undefined;

    let current: any = data;

    if( configValidator )
    {
        current = await runSingleValidator( model, configValidator, current, context );
    }

    if( methodValidator )
    {
        current = await runSingleValidator( model, methodValidator, current, context );
    }

    return current as T;
}
