import { Document } from 'mongodb';
import { ModelConverterError, ModelError } from './errors.js';
import { convert } from './helpers/mongo.js';
import { AbstractConverterOptions, AbstractModelConverters } from './types/index.js';

export class ConverterManager<DBE extends Document>
{
    #model      : object;
    #converters : AbstractModelConverters<DBE>;
    #onError?   : ( error: unknown, operation?: string ) => void;

    constructor( model: object, converters: AbstractModelConverters<DBE>, onError?: ( error: unknown, operation?: string ) => void )
    {
        this.#model = model;
        this.#converters = converters;
        this.#onError = onError;
    }

    get converters()
    {
        return this.#converters;
    }

    options<K extends keyof AbstractModelConverters<DBE>>( conversion: K ): AbstractConverterOptions<DBE>
    {
        return this.#converters[conversion];
    }

    convert( dbe: DBE, conversion: string | number | symbol )
    {
        try
        {
            const res = convert( this.#model, this.#converters[conversion as keyof AbstractModelConverters<DBE>].converter, dbe, conversion );

            if( res instanceof Promise || ( typeof res === 'object' && res !== null && typeof ( res as PromiseLike<unknown> ).then === 'function' ))
            {
                return ( res as Promise<unknown> ).catch(( e: unknown ) =>
                {
                    this.#onError?.( e, `convert:${String( conversion )}` );

                    throw e;
                });
            }

            return res;
        }
        catch( e )
        {
            this.#onError?.( e, `convert:${String( conversion )}` );

            throw e;
        }
    }

    async convertMany( documents: Array<DBE | null>, conversion: string | number | symbol )
    {
        const len = documents.length;
        const results = new Array( len );
        let hasPromise = false;

        for( let i = 0; i < len; i++ )
        {
            const dbe = documents[i];

            if( !dbe )
            {
                results[i] = null;
                continue;
            }

            const res = this.convert( dbe, conversion );
            results[i] = res;

            if( res instanceof Promise || ( typeof res === 'object' && res !== null && typeof ( res as PromiseLike<unknown> ).then === 'function' ))
            {
                hasPromise = true;
            }
        }

        return hasPromise ? Promise.all( results ) : results;
    }

    async convertFrom( data: unknown, fromKey?: string ): Promise<Omit<DBE, '_id'> & { _id? : DBE['_id'], id? : any }>
    {
        const fromMap = this.#converters.from;

        if( !fromMap || typeof fromMap !== 'object' ){ throw new ModelError( 'MODEL_CONFIG_ERROR', this.#model, 'Converter fromKey not found' ) }

        let resolvedKey = fromKey;

        if( !resolvedKey )
        {
            const keys = Object.keys( fromMap );

            if( 'default' in fromMap )
            {
                resolvedKey = 'default';
            }
            else if( keys.length === 1 )
            {
                resolvedKey = keys[0];
            }
        }

        const fn = resolvedKey ? fromMap[resolvedKey] : undefined;

        if( typeof fn !== 'function' ){ throw new ModelError( 'MODEL_CONFIG_ERROR', this.#model, `Converter fromKey "${String( resolvedKey ?? 'default' )}" not found` ) }

        try
        {
            return await fn( data ) as Omit<DBE, '_id'> & { _id? : DBE['_id'], id? : any };
        }
        catch( e )
        {
            throw new ModelConverterError( this.#model, `from:${resolvedKey}`, ( data as any )?.id ?? ( data as any )?._id, e as Error );
        }
    }
}
