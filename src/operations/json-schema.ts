import { Document } from 'mongodb';
import
{
    ModelJsonSchemaConfig,
    ModelSchemaInput,
    ModelValidationAction,
    ModelValidationLevel
}
    from '../types/external.js';

const UNSUPPORTED_MONGO_JSON_SCHEMA_KEYS = new Set([ '$schema', '$id', '$comment', '$defs', 'definitions', 'default', 'examples', 'format', 'readOnly', 'writeOnly', 'deprecated' ]);

function resolveJsonPointerRef( rootDoc: Document, ref: string ): Document | undefined
{
    if( !ref.startsWith( '#/' )){ return undefined }

    const segments = ref.slice( 2 ).split( '/' ).map( s => s.replace( /~1/g, '/' ).replace( /~0/g, '~' ));
    let current: any = rootDoc;

    for( const seg of segments )
    {
        if( !current || typeof current !== 'object' || !( seg in current )){ return undefined }

        current = current[seg];
    }

    return current && typeof current === 'object' && !Array.isArray( current ) ? current : undefined;
}

function mapJsonSchemaTypeToBsonTypes( t: string ): string[]
{
    switch ( t )
    {
        case 'integer':
            return [ 'int', 'long' ];

        case 'boolean':
            return [ 'bool' ];

        case 'number':
            return [ 'double', 'int', 'long', 'decimal' ];

        default:
            return [ t ];
    }
}

function normalizeMongoJsonSchemaInternal( node: Document, rootDoc: Document, seenRefs: Set<string> ): Document
{
    if( !node || typeof node !== 'object' || Array.isArray( node )){ return node }

    if( typeof node.$ref === 'string' )
    {
        const ref = node.$ref;
        const { $ref: _ignoredRef, ...siblings } = node;

        if( seenRefs.has( ref ))
        {
            const fallback = Object.keys( siblings ).length > 0 ? siblings : { bsonType : 'object' };

            return normalizeMongoJsonSchemaInternal( fallback, rootDoc, seenRefs );
        }

        const resolved = resolveJsonPointerRef( rootDoc, ref );

        if( resolved )
        {
            const nextSeen = new Set( seenRefs );

            nextSeen.add( ref );

            return normalizeMongoJsonSchemaInternal({ ...resolved, ...siblings }, rootDoc, nextSeen );
        }

        return Object.keys( siblings ).length > 0
            ? normalizeMongoJsonSchemaInternal( siblings, rootDoc, seenRefs )
            : {};
    }

    const out: Record<string, any> = {};

    for( const [ key, val ] of Object.entries( node ))
    {
        if( UNSUPPORTED_MONGO_JSON_SCHEMA_KEYS.has( key )){ continue }

        if( key === 'propertyNames' || key === 'if' || key === 'then' || key === 'else' || key === 'contains' )
        {
            continue;
        }

        if( key === 'exclusiveMinimum' && typeof val === 'number' )
        {
            out.minimum = val;
            out.exclusiveMinimum = true;
            continue;
        }

        if( key === 'exclusiveMaximum' && typeof val === 'number' )
        {
            out.maximum = val;
            out.exclusiveMaximum = true;
            continue;
        }

        if( key === 'const' )
        {
            out.enum = [ val ];
            continue;
        }

        if( key === 'type' && val === 'integer' )
        {
            out.bsonType = [ 'int', 'long' ];
            continue;
        }

        if( key === 'type' && Array.isArray( val ) && val.includes( 'integer' ))
        {
            const bsonSet = new Set<string>();

            for( const item of val )
            {
                if( typeof item === 'string' )
                {
                    for( const mapped of mapJsonSchemaTypeToBsonTypes( item ))
                    {
                        bsonSet.add( mapped );
                    }
                }
            }

            out.bsonType = Array.from( bsonSet );
            continue;
        }

        if( key === 'properties' && val && typeof val === 'object' && !Array.isArray( val ))
        {
            const props: Record<string, Document> = {};

            for( const [ pKey, pVal ] of Object.entries( val as Record<string, Document> ))
            {
                props[pKey] = pVal && typeof pVal === 'object' ? normalizeMongoJsonSchemaInternal( pVal, rootDoc, seenRefs ) : pVal;
            }

            out.properties = props;
            continue;
        }

        if( key === 'patternProperties' && val && typeof val === 'object' && !Array.isArray( val ))
        {
            const props: Record<string, Document> = {};

            for( const [ pKey, pVal ] of Object.entries( val as Record<string, Document> ))
            {
                props[pKey] = pVal && typeof pVal === 'object' ? normalizeMongoJsonSchemaInternal( pVal, rootDoc, seenRefs ) : pVal;
            }

            out.patternProperties = props;
            continue;
        }

        if(( key === 'anyOf' || key === 'oneOf' || key === 'allOf' ) && Array.isArray( val ))
        {
            out[key] = val.map( item => item && typeof item === 'object' ? normalizeMongoJsonSchemaInternal( item, rootDoc, seenRefs ) : item );
            continue;
        }

        if(( key === 'items' || key === 'additionalProperties' || key === 'not' ) && val && typeof val === 'object' )
        {
            out[key] = Array.isArray( val )
                ? val.map( item => item && typeof item === 'object' ? normalizeMongoJsonSchemaInternal( item, rootDoc, seenRefs ) : item )
                : normalizeMongoJsonSchemaInternal( val, rootDoc, seenRefs );
            continue;
        }

        out[key] = val;
    }

    return out;
}

export function normalizeMongoJsonSchema( raw: Document ): Document
{
    if( !raw || typeof raw !== 'object' || Array.isArray( raw )){ return raw }

    return normalizeMongoJsonSchemaInternal( raw, raw, new Set<string>());
}

export function wrapPropertyJsonSchema(
    subSchema: Document,
    paths: ReadonlyArray<{ path : string, array : boolean }>
): Document
{
    if( !paths.length ){ return subSchema }

    let current: Document = subSchema;

    for( let i = paths.length - 1; i >= 0; i-- )
    {
        const seg = paths[i]!;
        const fieldSchema: Document = seg.array
            ? { bsonType : 'array', items : current }
            : current;
        const parts = seg.path.split( '.' ).filter( Boolean );
        let wrapped = fieldSchema;

        for( let j = parts.length - 1; j >= 0; j-- )
        {
            wrapped =
            {
                bsonType : 'object',
                properties :
                {
                    [parts[j]!] : wrapped
                }
            };
        }

        current = wrapped;
    }

    return current;
}

export type ResolvedModelJsonSchema =
    {
        jsonSchema       : Document
        validationLevel  : ModelValidationLevel
        validationAction : ModelValidationAction
    };

function isJsonSchemaWrapper( config: ModelJsonSchemaConfig ): config is { schema : Document, validationLevel? : ModelValidationLevel, validationAction? : ModelValidationAction }
{
    return Boolean(
        config
        && typeof config === 'object'
        && !Array.isArray( config )
        && 'schema' in config
        && config.schema
        && typeof config.schema === 'object'
        && !( 'bsonType' in config )
        && !( 'properties' in config )
    );
}

export function extractSchemaJsonSchema( schema?: ModelSchemaInput<any> ): Document | undefined
{
    if( !schema || typeof schema !== 'object' ){ return undefined }

    if( '~standard' in schema && schema['~standard']?.jsonSchema )
    {
        const js = schema['~standard'].jsonSchema;
        const generator = js.input ?? js.output;

        if( typeof generator === 'function' )
        {
            return normalizeMongoJsonSchema( generator({ target : 'draft-07' }));
        }
    }

    if( 'toJSONSchema' in schema && typeof schema.toJSONSchema === 'function' )
    {
        return normalizeMongoJsonSchema( schema.toJSONSchema({ target : 'draft-7' }));
    }

    return undefined;
}

export function resolveModelJsonSchema(
    jsonSchemaConfig?: ModelJsonSchemaConfig,
    schema?: ModelSchemaInput<any>,
    overrides?: { validationLevel? : ModelValidationLevel, validationAction? : ModelValidationAction }
): ResolvedModelJsonSchema | undefined
{
    let rawSchema: Document | undefined;
    let level: ModelValidationLevel = overrides?.validationLevel ?? 'strict';
    let action: ModelValidationAction = overrides?.validationAction ?? 'error';

    if( jsonSchemaConfig )
    {
        if( isJsonSchemaWrapper( jsonSchemaConfig ))
        {
            rawSchema = normalizeMongoJsonSchema( jsonSchemaConfig.schema );
            level = overrides?.validationLevel ?? jsonSchemaConfig.validationLevel ?? 'strict';
            action = overrides?.validationAction ?? jsonSchemaConfig.validationAction ?? 'error';
        }
        else
        {
            rawSchema = normalizeMongoJsonSchema( jsonSchemaConfig );
        }
    }
    else
    {
        rawSchema = extractSchemaJsonSchema( schema );
    }

    if( !rawSchema ){ return undefined }

    return {
        jsonSchema       : rawSchema,
        validationLevel  : level,
        validationAction : action
    };
}


