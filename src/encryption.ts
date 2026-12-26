import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { Document, UpdateFilter } from 'mongodb';
import { objectGet, objectSet } from './helpers/object.js';
import { isUpdateOperator } from './helpers/bson.js';

const ENVELOPE_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type FieldCipherKeyInput = string | Buffer | Uint8Array;

export type FieldCipherConfig =
    {
        key            : FieldCipherKeyInput
        keyId?         : string
        previousKeys?  : Record<string, FieldCipherKeyInput>
        blindIndexKey? : FieldCipherKeyInput
        aad?           : string | Buffer
    };

export type BlindIndexOptions =
    {
        normalize? : boolean | (( value: string ) => string )
        length?    : number
        domain?    : string
    };

export type FieldEncryptionSpec =
    {
        field            : string
        blindIndexField? : string
        normalize?       : boolean | (( value: string ) => string )
        indexLength?     : number
    };

export type FieldEncryptionHooksConfig =
    {
        cipher : FieldCipher
        fields : ReadonlyArray<string | FieldEncryptionSpec>
    };

function deriveKey32( raw: FieldCipherKeyInput ): Buffer
{
    if( typeof raw === 'string' )
    {
        if( /^[0-9a-fA-F]{64}$/.test( raw ))
        {
            return Buffer.from( raw, 'hex' );
        }

        const asBase64 = Buffer.from( raw, 'base64' );

        if( asBase64.length === 32 && asBase64.toString( 'base64' ).replace( /=+$/, '' ) === raw.replace( /=+$/, '' ))
        {
            return asBase64;
        }

        return createHash( 'sha256' ).update( raw, 'utf8' ).digest();
    }

    const buf = Buffer.isBuffer( raw ) ? raw : Buffer.from( raw );

    if( buf.length === 32 ){ return Buffer.from( buf ) }

    return createHash( 'sha256' ).update( buf ).digest();
}

function defaultNormalize( val: string ): string
{
    return val.trim().toLowerCase();
}

export class FieldCipher
{
    readonly #activeKeyId : string;
    readonly #activeKey   : Buffer;
    readonly #keyRing     : Map<string, Buffer>;
    readonly #blindKey    : Buffer;
    readonly #defaultAad? : Buffer;

    constructor( config: FieldCipherConfig )
    {
        this.#activeKeyId = config.keyId ?? 'k1';

        if( this.#activeKeyId.includes( ':' ) || this.#activeKeyId.length === 0 )
        {
            throw new Error( 'FieldCipher keyId must be a non-empty string without ":"' );
        }

        this.#activeKey = deriveKey32( config.key );
        this.#keyRing = new Map<string, Buffer>([[ this.#activeKeyId, this.#activeKey ]]);

        if( config.previousKeys )
        {
            for( const [ id, rawKey ] of Object.entries( config.previousKeys ))
            {
                if( !this.#keyRing.has( id ))
                {
                    this.#keyRing.set( id, deriveKey32( rawKey ));
                }
            }
        }

        this.#blindKey = config.blindIndexKey !== undefined
            ? deriveKey32( config.blindIndexKey )
            : createHmac( 'sha256', this.#activeKey ).update( 'mongodb-model:blind-index:v1' ).digest();

        if( config.aad !== undefined )
        {
            this.#defaultAad = typeof config.aad === 'string' ? Buffer.from( config.aad, 'utf8' ) : Buffer.from( config.aad );
        }
    }

    get activeKeyId(): string
    {
        return this.#activeKeyId;
    }

    isEncrypted( value: unknown ): value is string
    {
        return typeof value === 'string' && value.startsWith( ENVELOPE_PREFIX );
    }

    needsRotation( value: unknown ): boolean
    {
        if( !this.isEncrypted( value )){ return false }

        const rest = value.slice( ENVELOPE_PREFIX.length );
        const colonIdx = rest.indexOf( ':' );

        if( colonIdx <= 0 ){ return false }

        return rest.slice( 0, colonIdx ) !== this.#activeKeyId;
    }

    #isValidEnvelope( value: unknown ): value is string
    {
        if( !this.isEncrypted( value )){ return false }

        const parts = value.slice( ENVELOPE_PREFIX.length ).split( ':' );

        if( parts.length !== 4 ){ return false }

        const [ keyId, ivB64, tagB64 ] = parts as [ string, string, string, string ];

        if( !this.#keyRing.has( keyId )){ return false }

        const iv = Buffer.from( ivB64, 'base64url' );
        const tag = Buffer.from( tagB64, 'base64url' );

        return iv.length === IV_BYTES && tag.length === TAG_BYTES;
    }

    encrypt( value: unknown, aad?: string | Buffer ): string
    {
        if( this.#isValidEnvelope( value )){ return value }

        const iv = randomBytes( IV_BYTES );
        const cipher = createCipheriv( 'aes-256-gcm', this.#activeKey, iv );
        const aadBuf = aad !== undefined
            ? ( typeof aad === 'string' ? Buffer.from( aad, 'utf8' ) : Buffer.from( aad ))
            : this.#defaultAad;

        if( aadBuf )
        {
            cipher.setAAD( aadBuf );
        }

        const serialized = JSON.stringify( value );
        const ciphertext = Buffer.concat([ cipher.update( serialized, 'utf8' ), cipher.final() ]);
        const tag = cipher.getAuthTag();

        return `${ENVELOPE_PREFIX}${this.#activeKeyId}:${iv.toString( 'base64url' )}:${tag.toString( 'base64url' )}:${ciphertext.toString( 'base64url' )}`;
    }

    decrypt<T = unknown>( envelope: unknown, aad?: string | Buffer ): T
    {
        if( !this.isEncrypted( envelope ))
        {
            return envelope as T;
        }

        const parts = envelope.slice( ENVELOPE_PREFIX.length ).split( ':' );

        if( parts.length !== 4 )
        {
            throw new Error( 'Malformed encrypted field envelope' );
        }

        const [ keyId, ivB64, tagB64, dataB64 ] = parts as [ string, string, string, string ];
        const key = this.#keyRing.get( keyId );

        if( !key )
        {
            throw new Error( `Unknown encryption keyId "${keyId}"` );
        }

        const iv = Buffer.from( ivB64, 'base64url' );
        const tag = Buffer.from( tagB64, 'base64url' );
        const ciphertext = Buffer.from( dataB64, 'base64url' );

        if( iv.length !== IV_BYTES || tag.length !== TAG_BYTES )
        {
            throw new Error( 'Invalid encrypted field IV or auth tag length' );
        }

        const decipher = createDecipheriv( 'aes-256-gcm', key, iv );
        const aadBuf = aad !== undefined
            ? ( typeof aad === 'string' ? Buffer.from( aad, 'utf8' ) : Buffer.from( aad ))
            : this.#defaultAad;

        if( aadBuf )
        {
            decipher.setAAD( aadBuf );
        }

        decipher.setAuthTag( tag );

        const plaintext = Buffer.concat([ decipher.update( ciphertext ), decipher.final() ]).toString( 'utf8' );

        return JSON.parse( plaintext ) as T;
    }

    reencrypt( envelope: string, aad?: string | Buffer ): string
    {
        if( !this.needsRotation( envelope )){ return envelope }

        const plain = this.decrypt( envelope, aad );

        return this.encrypt( plain, aad );
    }

    blindIndex( value: unknown, options?: BlindIndexOptions ): string
    {
        const raw = value === null || value === undefined ? '' : String( value );
        const normOpt = options?.normalize ?? true;
        const normalized = normOpt === false
            ? raw
            : ( typeof normOpt === 'function' ? normOpt( raw ) : defaultNormalize( raw ));
        const domainPrefix = options?.domain ? `${options.domain}:` : '';
        const digest = createHmac( 'sha256', this.#blindKey )
            .update( `${domainPrefix}${normalized}`, 'utf8' )
            .digest( 'hex' );
        const len = options?.length;

        return len && len > 0 && len < digest.length ? digest.slice( 0, len ) : digest;
    }
}

export function createFieldCipher( config: FieldCipherConfig ): FieldCipher
{
    return new FieldCipher( config );
}

function normalizeSpecs( fields: ReadonlyArray<string | FieldEncryptionSpec> ): FieldEncryptionSpec[]
{
    return fields.map( item => typeof item === 'string' ? { field : item } : item );
}

function cloneNestedPath( root: Record<string, any>, parts: string[]): void
{
    let cur = root;

    for( let i = 0; i < parts.length - 1; i++ )
    {
        const p = parts[i]!;

        if( cur[p] && typeof cur[p] === 'object' && !Array.isArray( cur[p]))
        {
            cur[p] = { ...cur[p] };
            cur = cur[p];
        }
        else
        {
            return;
        }
    }
}

export function encryptDocumentFields<T extends Record<string, any>>(
    doc: T,
    cipher: FieldCipher,
    fields: ReadonlyArray<string | FieldEncryptionSpec>
): T
{
    if( !doc || typeof doc !== 'object' ){ return doc }

    const specs = normalizeSpecs( fields );
    const clone: Record<string, any> = { ...doc };

    for( const spec of specs )
    {
        const hasDirectKey = Object.prototype.hasOwnProperty.call( clone, spec.field );
        const pathParts = spec.field.split( '.' );
        const val = hasDirectKey ? clone[spec.field] : ( pathParts.length > 1 ? objectGet( clone, pathParts ) : clone[spec.field]);

        if( val === undefined ){ continue }

        if( val === null )
        {
            if( spec.blindIndexField )
            {
                const idxParts = spec.blindIndexField.split( '.' );

                if( hasDirectKey || idxParts.length === 1 )
                {
                    clone[spec.blindIndexField] = null;
                }
                else
                {
                    cloneNestedPath( clone, idxParts );
                    objectSet( clone, idxParts, null );
                }
            }

            continue;
        }

        if( spec.blindIndexField && !cipher.isEncrypted( val ))
        {
            const idxHash = cipher.blindIndex( val,
                {
                    normalize : spec.normalize,
                    length    : spec.indexLength,
                    domain    : spec.field
                });
            const idxParts = spec.blindIndexField.split( '.' );

            if( hasDirectKey || idxParts.length === 1 )
            {
                clone[spec.blindIndexField] = idxHash;
            }
            else
            {
                cloneNestedPath( clone, idxParts );
                objectSet( clone, idxParts, idxHash );
            }
        }

        const encrypted = cipher.encrypt( val, spec.field );

        if( hasDirectKey || pathParts.length === 1 )
        {
            clone[spec.field] = encrypted;
        }
        else
        {
            cloneNestedPath( clone, pathParts );
            objectSet( clone, pathParts, encrypted );
        }
    }

    return clone as T;
}

export function decryptDocumentFields<T extends Record<string, any>>(
    doc: T,
    cipher: FieldCipher,
    fields: ReadonlyArray<string | FieldEncryptionSpec>,
    omitBlindIndexes: boolean = true
): T
{
    if( !doc || typeof doc !== 'object' ){ return doc }

    const specs = normalizeSpecs( fields );
    const clone: Record<string, any> = { ...doc };

    for( const spec of specs )
    {
        const hasDirectKey = Object.prototype.hasOwnProperty.call( clone, spec.field );
        const pathParts = spec.field.split( '.' );
        const val = hasDirectKey ? clone[spec.field] : ( pathParts.length > 1 ? objectGet( clone, pathParts ) : clone[spec.field]);

        if( cipher.isEncrypted( val ))
        {
            const decrypted = cipher.decrypt( val, spec.field );

            if( hasDirectKey || pathParts.length === 1 )
            {
                clone[spec.field] = decrypted;
            }
            else
            {
                cloneNestedPath( clone, pathParts );
                objectSet( clone, pathParts, decrypted );
            }
        }

        if( omitBlindIndexes && spec.blindIndexField )
        {
            if( Object.prototype.hasOwnProperty.call( clone, spec.blindIndexField ))
            {
                delete clone[spec.blindIndexField];
            }
            else if( spec.blindIndexField.includes( '.' ))
            {
                const idxParts = spec.blindIndexField.split( '.' );

                cloneNestedPath( clone, idxParts );
                let cur: Record<string, any> | undefined = clone;

                for( let i = 0; i < idxParts.length - 1; i++ )
                {
                    const next: unknown = cur?.[idxParts[i]!];

                    if( !next || typeof next !== 'object' || Array.isArray( next ))
                    {
                        cur = undefined;
                        break;
                    }

                    cur = next;
                }

                if( cur && Object.prototype.hasOwnProperty.call( cur, idxParts[idxParts.length - 1]! ))
                {
                    delete cur[idxParts[idxParts.length - 1]!];
                }
            }
        }
    }

    return clone as T;
}

export function encryptUpdateFields<T extends Document>(
    update: Partial<T> | UpdateFilter<T>,
    cipher: FieldCipher,
    fields: ReadonlyArray<string | FieldEncryptionSpec>
): Partial<T> | UpdateFilter<T>
{
    if( !update || typeof update !== 'object' ){ return update }

    if( !isUpdateOperator( update as object ))
    {
        return encryptDocumentFields( update as Record<string, any>, cipher, fields ) as Partial<T>;
    }

    const opUpdate = { ...( update as Record<string, any> ) };

    if( opUpdate.$set && typeof opUpdate.$set === 'object' )
    {
        opUpdate.$set = encryptDocumentFields( opUpdate.$set, cipher, fields );
    }

    if( opUpdate.$setOnInsert && typeof opUpdate.$setOnInsert === 'object' )
    {
        opUpdate.$setOnInsert = encryptDocumentFields( opUpdate.$setOnInsert, cipher, fields );
    }

    if( opUpdate.$unset && typeof opUpdate.$unset === 'object' )
    {
        const specs = normalizeSpecs( fields );
        let unsetCopy: Record<string, any> | undefined;

        for( const spec of specs )
        {
            if( spec.blindIndexField && Object.prototype.hasOwnProperty.call( opUpdate.$unset, spec.field ))
            {
                const target = unsetCopy ?? ( unsetCopy = { ...opUpdate.$unset });

                target[spec.blindIndexField] = '';
            }
        }

        if( unsetCopy )
        {
            opUpdate.$unset = unsetCopy;
        }
    }

    return opUpdate as UpdateFilter<T>;
}

export function createFieldEncryptionHooks<DBE extends Document>( config: FieldEncryptionHooksConfig )
{
    const specs = normalizeSpecs( config.fields );

    return {
        beforeCreate : ( ctx: { data? : Partial<DBE> }) =>
        {
            if( !ctx.data ){ return undefined }

            return encryptDocumentFields( ctx.data as Record<string, any>, config.cipher, specs ) as Partial<DBE>;
        },
        beforeUpdate : ( ctx: { update? : Document }) =>
        {
            if( !ctx.update ){ return undefined }

            return encryptUpdateFields( ctx.update, config.cipher, specs ) as Document;
        }
    };
}

export function createBlindIndexSmartFilter(
    cipher: FieldCipher,
    blindIndexField: string,
    options?: BlindIndexOptions
): ( value: string | string[]) => { filter : Document }
{
    return ( value: string | string[]) =>
    {
        if( Array.isArray( value ))
        {
            return {
                filter :
                {
                    [blindIndexField] : { $in : value.map( v => cipher.blindIndex( v, options )) }
                }
            };
        }

        return {
            filter :
            {
                [blindIndexField] : cipher.blindIndex( value, options )
            }
        };
    };
}
