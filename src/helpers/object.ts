import { ObjectId } from 'mongodb';
import { objectStringify } from '@webergency-utils/object-hash';
import { createHash } from 'node:crypto';
import { flowGet } from '../flow.js';
import { isForeignObjectIdLike, isLibraryObjectId } from './mongo.js';

function isObjectId( value: unknown ): boolean
{
    return isLibraryObjectId( value ) || isForeignObjectIdLike( value );
}

export function i18n( i18n: { [key: string] : string } | string ): string
{
    if( typeof i18n === 'string' ){ return i18n }

    const locales: Set<string> | undefined = flowGet( 'locales' );

    if( locales )
    {
        for( const locale of locales )
        {
            if( Object.prototype.hasOwnProperty.call( i18n, locale )){ return i18n[locale]! }
        }
    }

    if( i18n.en ){ return i18n.en }

    for( const key in i18n )
    {
        if( Object.prototype.hasOwnProperty.call( i18n, key )){ return i18n[key]! }
    }

    return undefined as unknown as string;
}

export function multiI18n( i18n: { [key: string] : string } | string ): { [key: string] : string }
{
    const locales: Set<string> | undefined = flowGet( 'locales' );
    const result: { [key: string] : string } = {};

    if( !locales ){ return result }

    let fallback: string | undefined;

    for( const locale of locales )
    {
        if( typeof i18n === 'string' )
        {
            result[locale] = i18n;
        }
        else if( Object.prototype.hasOwnProperty.call( i18n, locale ))
        {
            result[locale] = i18n[locale]!;
        }
        else
        {
            fallback ??= i18n.en ?? i18n[Object.keys( i18n )[0]]!;
            result[locale] = fallback;
        }
    }

    return result;
}

export function deleteNullishProperties<T, R = T>( obj: T ): R
{
    if( typeof obj !== 'object' ){ throw new Error( 'Unsupported type ' + typeof obj ) }

    if( obj === null || obj === undefined || obj instanceof Date || obj instanceof RegExp || isObjectId( obj ))
    {
        return obj as unknown as R;
    }

    if( Array.isArray( obj ))
    {
        const out: unknown[] = [];

        for( let i = 0; i < obj.length; i++ )
        {
            const value = obj[i];

            if( value !== null && value !== undefined )
            {
                out.push( typeof value === 'object' ? deleteNullishProperties( value ) : value );
            }
        }

        return out as R;
    }

    const result: Record<string, unknown> = {};
    const record = obj as Record<string, unknown>;

    for( const key in record )
    {
        if( Object.prototype.hasOwnProperty.call( record, key ))
        {
            const value = record[key];

            if( value !== null && value !== undefined )
            {
                result[key] = typeof value === 'object' ? deleteNullishProperties( value ) : value;
            }
        }
    }

    return result as R;
}

export function deleteUndefinedProperties<T, R = T>( obj: T ): R
{
    if( typeof obj !== 'object' ){ throw new Error( 'Unsupported type ' + typeof obj ) }

    if( obj === null || obj instanceof Date || obj instanceof RegExp || isObjectId( obj ))
    {
        return obj as unknown as R;
    }

    if( Array.isArray( obj ))
    {
        const out: unknown[] = [];

        for( let i = 0; i < obj.length; i++ )
        {
            const value = obj[i];

            if( value !== undefined )
            {
                out.push( typeof value === 'object' ? deleteUndefinedProperties( value ) : value );
            }
        }

        return out as R;
    }

    const result: Record<string, unknown> = {};
    const record = obj as Record<string, unknown>;

    for( const key in record )
    {
        if( Object.prototype.hasOwnProperty.call( record, key ))
        {
            const value = record[key];

            if( value !== undefined )
            {
                result[key] = typeof value === 'object' ? deleteUndefinedProperties( value ) : value;
            }
        }
    }

    return result as R;
}

const stringifyObjectId = ( item: any ) => isObjectId( item ) ? JSON.stringify( item.toString()) : undefined;

export function objectHash( obj: any, options: { sort? : boolean, alg? : 'plain' | 'sha1' | 'sha256' | 'cyrb64' } = {})
{
    const value = objectStringify( obj,
        {
            sortArrays                : options.sort,
            ignoreUndefinedProperties : true,
            stringify                 : stringifyObjectId
        });

    return options.alg !== 'plain' ? createHash( options.alg ?? 'sha1' ).update( value ).digest( 'hex' ) : value;
}

export function objectHashID( obj: any, options: { sort? : boolean, alg? : 'sha1' | 'sha256' } = {})
{
    return new ObjectId( objectHash( obj, options ).substring( 0, 24 ));
}

const UNSAFE_PATH_KEYS = new Set([ '__proto__', 'constructor', 'prototype' ]);

export function objectSet( obj: Record<string, unknown>, path: string[], value: unknown )
{
    const len = path.length;

    if( !len ){ throw new Error( 'Path is empty' ) }

    let current: Record<string, unknown> = obj;

    for( let i = 0; i < len - 1; i++ )
    {
        const key = path[i]!;

        if( UNSAFE_PATH_KEYS.has( key )){ throw new Error( `Unsafe path segment "${key}"` ) }

        if( !Object.prototype.hasOwnProperty.call( current, key ) || !current[key] || typeof current[key] !== 'object' )
        {
            current[key] = {};
        }

        current = current[key] as Record<string, unknown>;
    }

    const lastKey = path[len - 1]!;

    if( UNSAFE_PATH_KEYS.has( lastKey )){ throw new Error( `Unsafe path segment "${lastKey}"` ) }

    current[lastKey] = value;

    return obj;
}

export function objectGet( obj: Record<string, unknown>, path: string[]): any
{
    const len = path.length;

    if( !len ){ throw new Error( 'Path is empty' ) }

    let current: any = obj;

    for( let i = 0; i < len; i++ )
    {
        if( !current ){ return undefined }

        current = current[path[i]];
    }

    return current;
}

function objectFlattenRecursive( value: any, result: Record<string, unknown>, prefix: string )
{
    if(
        typeof value !== 'object' ||
        value === null ||
        value instanceof Date ||
        value instanceof RegExp ||
        isObjectId( value )
    )
    {
        result[prefix] = value;
    }
    else if( Array.isArray( value ))
    {
        for( let i = 0; i < value.length; i++ )
        {
            objectFlattenRecursive( value[i], result, prefix ? `${prefix}.${i}` : `${i}` );
        }
    }
    else
    {
        for( const key in value )
        {
            if( Object.prototype.hasOwnProperty.call( value, key ))
            {
                objectFlattenRecursive( value[key], result, prefix ? `${prefix}.${key}` : key );
            }
        }
    }
}

export function objectFlatten( obj: Record<string, unknown> ): Record<string, unknown>
{
    const result: Record<string, unknown> = {};

    for( const key in obj )
    {
        if( Object.prototype.hasOwnProperty.call( obj, key ))
        {
            objectFlattenRecursive( obj[key], result, key );
        }
    }

    return result;
}
