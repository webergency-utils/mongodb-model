import { createHmac, timingSafeEqual } from 'node:crypto';
import { Decimal128, Document, Long, ObjectId, OnlyFieldsOfType, Sort, UUID, UpdateFilter } from 'mongodb';
import { deleteUndefinedProperties, objectGet } from './object.js';
import { ModelConverterError, ModelCursorError, ModelCursorErrorReason } from '../errors.js';
import { AbstractModelConverter } from '../types/index.js';

type Filter = Record<string, any>;
const SORT_DESC = new Set<unknown>([ -1, '-1', 'desc', 'descending' ]);
const BASE64_TOKEN_RE = /^[A-Za-z0-9+/_-]+=*$/;

export type CursorOptions =
    {
        secret?   : string | Buffer
        model?    : object
        nullSafe? : boolean
    };

export const toBase64 = ( str: string ) => Buffer.from( str, 'utf8' ).toString( 'base64url' );
export const fromBase64 = ( str: string ) => Buffer.from( str, 'base64url' ).toString( 'utf8' );

export function isPromiseLike<T = unknown>( value: unknown ): value is PromiseLike<T>
{
    return value instanceof Promise || ( typeof value === 'object' && value !== null && typeof ( value as { then? : unknown }).then === 'function' );
}

export function convert<DBE extends Document>( model: object, converter: AbstractModelConverter<DBE>, dbe: DBE, conversion: string | number | symbol )
{
    try
    {
        const res = converter( dbe );

        if( isPromiseLike( res ))
        {
            return Promise.resolve( res ).catch(( e: unknown ) =>
            {
                if( e instanceof ModelConverterError ){ throw e }

                throw new ModelConverterError( model, conversion.toString(), dbe._id ?? dbe.id, e as Error );
            });
        }

        return res;
    }
    catch( e )
    {
        if( e instanceof ModelConverterError ){ throw e }

        throw new ModelConverterError( model, conversion.toString(), dbe._id ?? dbe.id, e as Error );
    }
}

export function reverseSort( sort: Sort ): Sort
{
    const out: Record<string, 1 | -1> = {};

    for( const key in ( sort as Record<string, unknown> ))
    {
        if( Object.prototype.hasOwnProperty.call( sort, key ))
        {
            out[key] = SORT_DESC.has(( sort as Record<string, unknown> )[key]) ? 1 : -1;
        }
    }

    return out;
}

export function sortProjection( sort: Sort, id: string ): Record<string, 1>
{
    const out: Record<string, 1> = {};

    for( const key in ( sort as Record<string, unknown> ))
    {
        if( Object.prototype.hasOwnProperty.call( sort, key ))
        {
            out[key] = 1;
        }
    }

    out[id] = 1;

    return out;
}

export function isLibraryObjectId( value: unknown ): value is ObjectId
{
    return value instanceof ObjectId;
}

export function isForeignObjectIdLike( value: unknown ): boolean
{
    if( typeof value !== 'object' || value === null ){ return false }

    const candidate = value as { _bsontype? : string, constructor? : { name? : string }, toString? : () => string };

    if(( candidate.constructor === Object || candidate.constructor === undefined ) && candidate._bsontype === undefined )
    {
        return false;
    }

    if( Array.isArray( value ) || value instanceof Date || value instanceof RegExp || value instanceof ObjectId )
    {
        return false;
    }

    const hasShape = candidate._bsontype === 'ObjectId' || candidate.constructor?.name === 'ObjectId';

    if( !hasShape || typeof candidate.toString !== 'function' ){ return false }

    return ObjectId.isValid( candidate.toString());
}

export function coerceToLibraryObjectId( value: unknown ): unknown
{
    if( value instanceof ObjectId ){ return value }

    if( isForeignObjectIdLike( value )){ return new ObjectId(( value as { toString : () => string }).toString()) }

    return value;
}

export function isNonPlainOptimizerValue( value: unknown ): boolean
{
    if( value === null || typeof value !== 'object' ){ return false }

    if( value instanceof ObjectId || value instanceof Date || value instanceof RegExp || ArrayBuffer.isView( value ) || isForeignObjectIdLike( value ))
    {
        return true;
    }

    return typeof ( value as { _bsontype? : unknown })._bsontype === 'string';
}

export function resolveBSONValue( value: any ): any
{
    if( typeof value !== 'object' || value === null ){ return value }

    if( value instanceof ObjectId || value instanceof Date || value instanceof RegExp || ArrayBuffer.isView( value )){ return value }

    if( Array.isArray( value ))
    {
        const len = value.length;
        let out: any[] | undefined;

        for( let i = 0; i < len; i++ )
        {
            const item = value[i];
            const resolvedItem = resolveBSONValue( item );

            if( resolvedItem !== item && !out )
            {
                out = value.slice( 0, i );
            }

            if( out )
            {
                out.push( resolvedItem );
            }
        }

        return out ?? value;
    }

    if( isForeignObjectIdLike( value ))
    {
        return new ObjectId(( value as { toString : () => string }).toString());
    }

    if( '$oid' in value || '$date' in value || '$numberDecimal' in value || '$numberLong' in value || '$uuid' in value || '$function' in value )
    {
        const keys = Object.keys( value );

        if( keys.length === 1 )
        {
            const k = keys[0];

            if( k === '$oid' ){ return new ObjectId( value.$oid as string ) }

            if( k === '$date' ){ return new Date( value.$date ) }

            if( k === '$numberDecimal' && typeof value.$numberDecimal === 'string' ){ return Decimal128.fromString( value.$numberDecimal ) }

            if( k === '$numberLong' && typeof value.$numberLong === 'string' ){ return Long.fromString( value.$numberLong ) }

            if( k === '$uuid' && typeof value.$uuid === 'string' ){ return new UUID( value.$uuid ) }

            if( k === '$function' )
            {
                if( typeof value.$function?.body === 'function' )
                {
                    return { $function : { ...value.$function, body : value.$function.body.toString() } };
                }

                return value;
            }
        }
    }

    let resolved: Record<string, any> | undefined;

    for( const key in value )
    {
        if( Object.prototype.hasOwnProperty.call( value, key ))
        {
            const propVal = value[key];
            const res = resolveBSONValue( propVal );

            if( res !== propVal )
            {
                if( !resolved )
                {
                    resolved = {};

                    for( const prevKey in value )
                    {
                        if( prevKey === key ){ break }

                        if( Object.prototype.hasOwnProperty.call( value, prevKey ))
                        {
                            resolved[prevKey] = value[prevKey];
                        }
                    }
                }

                resolved[key] = res;
            }
            else if( resolved )
            {
                resolved[key] = res;
            }
        }
    }

    return resolved ?? value;
}

export function resolveBSONObject( obj: Record<string, any> ): Record<string, any>
{
    return resolveBSONValue( obj );
}

export function bsonValue( value: any )
{
    if( value === null || typeof value !== 'object' ){ return value }

    if( value instanceof ObjectId ){ return { $oid : value.toHexString() } }

    if( value instanceof Date ){ return { $date : value.getTime() } }

    if( value instanceof UUID ){ return { $uuid : value.toString() } }

    if( typeof ( value as { _bsontype? : unknown })._bsontype === 'string' )
    {
        const bt = ( value as { _bsontype : string })._bsontype;

        if( bt === 'Decimal128' ){ return { $numberDecimal : String( value ) } }

        if( bt === 'Long' ){ return { $numberLong : String( value ) } }
    }

    if( isForeignObjectIdLike( value )){ return { $oid : ( value as { toString : () => string }).toString() } }

    return value;
}

export function isUpdateOperator( update: object ): boolean
{
    if( typeof update !== 'object' || update === null ){ return false }

    let hasKey = false;

    for( const key in update )
    {
        if( Object.prototype.hasOwnProperty.call( update, key ))
        {
            hasKey = true;

            if( !key.startsWith( '$' )){ return false }
        }
    }

    return hasKey || !hasOwnKeys( update );
}

export function toUpdateOperations<T>( update: Partial<T> | UpdateFilter<T> ): UpdateFilter<T>
{
    if( isUpdateOperator( update )){ return resolveBSONObject( update as Record<string, any> ) as UpdateFilter<T> }

    const $set = deleteUndefinedProperties( update ) as Partial<T>;
    const $unset: Record<string, 1> = {};
    let hasUnset = false;

    for( const key in ( update as Record<string, unknown> ))
    {
        if( Object.prototype.hasOwnProperty.call( update, key ) && ( update as Record<string, unknown> )[key] === undefined )
        {
            $unset[key] = 1;
            hasUnset = true;
        }
    }

    const result = hasUnset
        ? ( hasOwnKeys( $set ) ? { $unset : $unset as OnlyFieldsOfType<T, 1>, $set } : { $unset : $unset as OnlyFieldsOfType<T, 1> })
        : { $set };

    return resolveBSONObject( result ) as UpdateFilter<T>;
}

function computeCursorSignature( payload: string, sort: Sort, secret: string | Buffer ): string
{
    const keys = Object.keys( sort );
    const parts = new Array<string>( keys.length );

    for( let i = 0; i < keys.length; i++ )
    {
        const key = keys[i]!;

        parts[i] = `${key}:${SORT_DESC.has(( sort as Record<string, unknown> )[key]) ? -1 : 1}`;
    }

    return createHmac( 'sha256', secret )
        .update( `${parts.join( ',' )}|${payload}` )
        .digest( 'base64url' );
}

function isValidCursorValue( val: unknown ): boolean
{
    if( val === null || typeof val === 'string' || typeof val === 'boolean' ){ return true }

    if( typeof val === 'number' ){ return Number.isFinite( val ) }

    if( typeof val !== 'object' || Array.isArray( val )){ return false }

    const keys = Object.keys( val as Record<string, unknown> );

    if( keys.length !== 1 ){ return false }

    const key = keys[0];

    if( key === '$oid' )
    {
        const oid = ( val as { $oid : unknown }).$oid;

        return typeof oid === 'string' && ObjectId.isValid( oid );
    }

    if( key === '$date' )
    {
        const dt = ( val as { $date : unknown }).$date;

        return ( typeof dt === 'number' && Number.isFinite( dt ) && Math.abs( dt ) <= 8.64e15 )
            || ( typeof dt === 'string' && !Number.isNaN( Date.parse( dt )));
    }

    if( key === '$numberDecimal' )
    {
        const dec = ( val as { $numberDecimal : unknown }).$numberDecimal;

        if( typeof dec !== 'string' ){ return false }

        try
        {
            Decimal128.fromString( dec );

            return true;
        }
        catch
        {
            return false;
        }
    }

    if( key === '$numberLong' )
    {
        const lng = ( val as { $numberLong : unknown }).$numberLong;

        return typeof lng === 'string' && /^-?\d+$/.test( lng );
    }

    if( key === '$uuid' )
    {
        const uuid = ( val as { $uuid : unknown }).$uuid;

        return typeof uuid === 'string' && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test( uuid );
    }

    return false;
}

export function getCursor( dbe: Document, sort: Sort, options?: CursorOptions ): string
{
    const keys = Object.keys( sort );
    const len = keys.length;
    let payload: string;

    if( len === 1 )
    {
        const key = keys[0];
        const raw = key.includes( '.' ) ? objectGet( dbe, key.split( '.' )) : dbe[key];

        payload = toBase64( JSON.stringify([ bsonValue( raw ) ]));
    }
    else
    {
        const values = new Array( len );

        for( let i = 0; i < len; i++ )
        {
            const key = keys[i];
            const raw = key.includes( '.' ) ? objectGet( dbe, key.split( '.' )) : dbe[key];

            values[i] = bsonValue( raw );
        }

        payload = toBase64( JSON.stringify( values ));
    }

    if( options?.secret !== undefined )
    {
        return `${payload}.${computeCursorSignature( payload, sort, options.secret )}`;
    }

    return payload;
}

export function generateCursorCondition( cursor: string, sort: Sort, options?: CursorOptions ): Filter
{
    const makeErr = ( message: string, reason: ModelCursorErrorReason, cause?: Error ) =>
        options?.model
            ? new ModelCursorError( options.model, message, reason, typeof cursor === 'string' ? cursor : undefined, cause )
            : new ModelCursorError( message, reason, typeof cursor === 'string' ? cursor : undefined, cause );

    if( typeof cursor !== 'string' || cursor.length === 0 )
    {
        throw makeErr( 'Invalid cursor format', 'INVALID_FORMAT' );
    }

    const direction = cursor.startsWith( 'prev:' ) ? 'prev' : cursor.startsWith( 'next:' ) ? 'next' : undefined;
    const rawToken = cursor.substring( direction ? direction.length + 1 : 0 );

    if( rawToken.length === 0 )
    {
        throw makeErr( 'Invalid cursor format', 'INVALID_FORMAT' );
    }

    let payload = rawToken;

    if( options?.secret !== undefined )
    {
        const dotIdx = rawToken.indexOf( '.' );

        if( dotIdx <= 0 || dotIdx === rawToken.length - 1 || rawToken.indexOf( '.', dotIdx + 1 ) !== -1 )
        {
            throw makeErr( 'Missing or malformed cursor signature', 'INVALID_SIGNATURE' );
        }

        payload = rawToken.slice( 0, dotIdx );
        const sig = rawToken.slice( dotIdx + 1 );

        if( !BASE64_TOKEN_RE.test( payload ) || !BASE64_TOKEN_RE.test( sig ))
        {
            throw makeErr( 'Malformed cursor signature encoding', 'INVALID_SIGNATURE' );
        }

        const expectedSig = computeCursorSignature( payload, sort, options.secret );
        const sigBuf = Buffer.from( sig, 'utf8' );
        const expBuf = Buffer.from( expectedSig, 'utf8' );

        if( sigBuf.length !== expBuf.length || !timingSafeEqual( sigBuf, expBuf ))
        {
            throw makeErr( 'Invalid cursor signature', 'INVALID_SIGNATURE' );
        }
    }
    else if( !BASE64_TOKEN_RE.test( payload ))
    {
        throw makeErr( 'Invalid cursor encoding', 'INVALID_FORMAT' );
    }

    let values: unknown;

    try
    {
        values = JSON.parse( fromBase64( payload ));
    }
    catch( err )
    {
        throw makeErr( 'Malformed cursor payload', 'INVALID_FORMAT', err instanceof Error ? err : undefined );
    }

    if( !Array.isArray( values ))
    {
        throw makeErr( 'Cursor payload must be an array', 'INVALID_FORMAT' );
    }

    const properties = Object.keys( sort );

    if( properties.length === 0 )
    {
        throw makeErr( 'Sort specification must not be empty', 'SORT_MISMATCH' );
    }

    if( properties.length !== values.length )
    {
        throw makeErr( 'Cursor does not match sort properties', 'SORT_MISMATCH' );
    }

    for( let i = 0; i < values.length; i++ )
    {
        if( !isValidCursorValue( values[i]))
        {
            throw makeErr( `Invalid cursor value at index ${i}`, 'INVALID_VALUE' );
        }
    }

    const directions = Object.values( sort ).map( value => ( direction === 'prev' ? -1 : 1 ) * ( SORT_DESC.has( value ) ? -1 : 1 ));
    const buildComparisonClause = ( prop: string, val: unknown, dir: number, inclusive: boolean ): Filter =>
    {
        if( val === null )
        {
            if( dir === 1 )
            {
                return inclusive ? {} : { [prop] : { $ne : null } };
            }

            return inclusive ? { [prop] : { $eq : null } } : { [prop] : { $in : [] } };
        }

        const op = ( dir === 1 ? '$gt' : '$lt' ) + ( inclusive ? 'e' : '' );

        if( options?.nullSafe && dir === -1 && prop !== '_id' && prop !== 'id' )
        {
            return { $or : [{ [prop] : { [op] : val } }, { [prop] : null }] };
        }

        return { [prop] : { [op] : val } };
    };

    if( properties.length === 1 )
    {
        return buildComparisonClause( properties[0]!, values[0], directions[0]!, !direction );
    }

    const filter: Filter[] = [];

    for( let i = 0; i < properties.length; i++ )
    {
        const condition: Filter = {};
        let extraOr: Filter[] | undefined;

        for( let j = 0; j <= i; j++ )
        {
            const prop = properties[j]!;

            if( j < i )
            {
                condition[prop] = { $eq : values[j] };
            }
            else
            {
                const cmp = buildComparisonClause( prop, values[j], directions[j]!, j === properties.length - 1 && !direction );

                if( '$or' in cmp && Array.isArray( cmp.$or ))
                {
                    extraOr = cmp.$or;
                }
                else if( Object.prototype.hasOwnProperty.call( cmp, prop ))
                {
                    condition[prop] = cmp[prop];
                }
            }
        }

        if( extraOr )
        {
            for( const branch of extraOr )
            {
                filter.push({ ...condition, ...branch });
            }
        }
        else
        {
            filter.push( condition );
        }
    }

    return { $or : filter };
}

export function hasOwnKeys( obj: object ): boolean
{
    for( const key in obj )
    {
        if( Object.prototype.hasOwnProperty.call( obj, key )){ return true }
    }

    return false;
}

export const isSet = ( value: any ): boolean =>
    value !== undefined
    && value !== null
    && ( Array.isArray( value ) ? value.length > 0 : ( typeof value === 'object' ? hasOwnKeys( value ) : true ));
export const Arr = ( value: any ): any[] => Array.isArray( value ) ? value : [ value ];
