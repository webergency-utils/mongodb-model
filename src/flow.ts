import { AsyncLocalStorage } from 'node:async_hooks';
import type { ClientSession } from 'mongodb';

export const TRANSACTION_SESSION_KEY = '__mongodb_model_session__';
export const TRANSACTION_POST_COMMIT_KEY = '__mongodb_model_tx_post_commit__';

type FlowEntry =
    {
        value  : unknown
        frozen : boolean
    };

type GlobalLiqdFlow =
    {
        started? : boolean
        get?     : ( key: string, fallback?: unknown ) => unknown
        set?     : ( key: string, value: unknown, freeze?: boolean ) => boolean
    };

const flowStorage = new AsyncLocalStorage<Record<string, FlowEntry>>();

function getGlobalLiqdFlow(): GlobalLiqdFlow | undefined
{
    return ( globalThis as { LIQDJS_FLOW? : GlobalLiqdFlow }).LIQDJS_FLOW;
}

export function flowSet( key: string, value: unknown, freeze: boolean = true ): boolean
{
    const store = flowStorage.getStore();

    if( store !== undefined )
    {
        if( !Object.prototype.hasOwnProperty.call( store, key ) || store[key]!.frozen === false )
        {
            if( value && typeof value === 'object' && freeze && !Object.isFrozen( value ))
            {
                Object.freeze( value );
            }

            store[key] = { value, frozen : Boolean( freeze ) };

            return true;
        }

        return false;
    }

    const legacyFlow = getGlobalLiqdFlow();

    if( legacyFlow?.started && typeof legacyFlow.set === 'function' )
    {
        return legacyFlow.set( key, value, freeze );
    }

    return false;
}

export function flowGet<T>( key: string, fallback?: T ): T
{
    const store = flowStorage.getStore();
    let value: unknown;

    if( store !== undefined && Object.prototype.hasOwnProperty.call( store, key ))
    {
        value = store[key]!.value;
    }
    else
    {
        const legacyFlow = getGlobalLiqdFlow();

        if( legacyFlow && typeof legacyFlow.get === 'function' )
        {
            value = legacyFlow.get( key );
        }
    }

    return ( value !== undefined ? value : fallback ) as T;
}

export function flowStart( callback: Function, scope: object = {}, freeze: boolean = true ): void
{
    const oldStore = flowStorage.getStore();

    flowStorage.run({}, () =>
    {
        if( oldStore )
        {
            for( const key of Object.keys( oldStore ))
            {
                const entry = oldStore[key]!;

                flowSet( key, entry.value, entry.frozen );
            }
        }

        for( const [ key, value ] of Object.entries( scope ))
        {
            flowSet( key, value, freeze );
        }

        callback();
    });
}

export function flowExecute<T>(
    callback: () => T | Promise<T>,
    scope: object = {},
    freeze: boolean | { exit? : boolean, freeze? : boolean } = true
): Promise<T>
{
    return new Promise<T>(( resolve, reject ) =>
    {
        let exit = false;
        let shouldFreeze = true;

        if( freeze && typeof freeze === 'object' )
        {
            exit = Boolean( freeze.exit );
            shouldFreeze = Object.prototype.hasOwnProperty.call( freeze, 'freeze' ) ? Boolean( freeze.freeze ) : true;
        }
        else
        {
            shouldFreeze = Boolean( freeze );
        }

        const run = () =>
        {
            try
            {
                const result = callback();

                if( result instanceof Promise )
                {
                    result.then( resolve ).catch( reject );
                }
                else
                {
                    resolve( result );
                }
            }
            catch( err )
            {
                reject( err );
            }
        };

        if( exit )
        {
            flowStorage.exit(() => flowStart( run, scope, shouldFreeze ));
        }
        else
        {
            flowStart( run, scope, shouldFreeze );
        }
    });
}

export function getActiveSession( explicitSession?: ClientSession ): ClientSession | undefined
{
    return explicitSession ?? flowGet<ClientSession | undefined>( TRANSACTION_SESSION_KEY );
}

export function registerTransactionPostCommit( callback: () => void | Promise<void> ): boolean
{
    const set = flowGet<Set<() => void | Promise<void>> | undefined>( TRANSACTION_POST_COMMIT_KEY );

    if( !set ){ return false }

    set.add( callback );

    return true;
}
