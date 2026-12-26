import { Filter } from 'mongodb';
import { ModelAccessConfigError, ModelAccessDeniedError } from './errors.js';
import { resolveBSONObject } from './helpers/mongo.js';
import
{
    AccessFilterFn,
    AccessFilterResult,
    AccessResolveContext,
    ModelAccessConfig
}
    from './types/external.js';

export type AccessControlOptions<DBE> =
    {
        model             : object
        config?           : ModelAccessConfig<DBE>
        filterOverridden? : boolean
        invokeFilter      : AccessFilterFn<DBE>
    };

const ALLOW_ACCESS = Object.freeze({ denied : false as const });
const DENY_ACCESS = Object.freeze({ denied : true as const });

export class AccessControl<DBE>
{
    #model                    : object;
    #config?                  : ModelAccessConfig<DBE>;
    #filterOverridden         : boolean;
    #invokeFilter             : AccessFilterFn<DBE>;
    #active                   : boolean;
    #legacyMode               : boolean;
    #fallbackOnUnknownPolicy? : ( policyName: string ) => boolean;
    #ancestorDeniedCheck?     : ( ctx: AccessResolveContext ) => Promise<boolean>;

    constructor( options: AccessControlOptions<DBE> )
    {
        this.#model = options.model;
        this.#config = options.config;
        this.#filterOverridden = options.filterOverridden ?? false;
        this.#invokeFilter = options.invokeFilter;

        const hasFilters = Boolean( this.#config?.filters && Object.keys( this.#config.filters ).length > 0 );
        const hasDefaults = this.#config?.defaults !== undefined;

        this.#active = this.#filterOverridden || hasDefaults || hasFilters;
        this.#legacyMode = this.#filterOverridden && !hasDefaults && !hasFilters;
    }

    hasPolicy( name: string ): boolean
    {
        const filters = this.#config?.filters;

        if( filters !== undefined )
        {
            return name in filters;
        }

        return this.#filterOverridden;
    }

    setFallbackOnUnknownPolicy( fn: ( policyName: string ) => boolean ): void
    {
        this.#fallbackOnUnknownPolicy = fn;
    }

    setAncestorDeniedCheck( fn: ( ctx: AccessResolveContext ) => Promise<boolean> ): void
    {
        this.#ancestorDeniedCheck = fn;
    }

    async #resolveName( ctx: AccessResolveContext ): Promise<string | undefined>
    {
        if( typeof ctx.access === 'string' && ctx.access !== '' ){ return ctx.access }

        const defaults = this.#config?.defaults;

        if( typeof defaults === 'function' )
        {
            const name = await defaults({ operation : ctx.operation, method : ctx.method });

            if( name !== undefined && name !== '' ){ return name }
        }
        else if( defaults )
        {
            const name = defaults[ctx.operation];

            if( name !== undefined && name !== '' ){ return name }
        }

        if( this.#legacyMode ){ return 'default' }

        return undefined;
    }

    async #invoke( name: string ): Promise<AccessFilterResult<DBE>>
    {
        const filters = this.#config?.filters;

        if( filters !== undefined )
        {
            if( !( name in filters ))
            {
                throw new ModelAccessConfigError( this.#model, `Unknown access policy "${name}"` );
            }

            return filters[name]( name );
        }

        return this.#invokeFilter( name );
    }

    async resolve( ctx: AccessResolveContext ): Promise<Filter<DBE> | undefined>
    {
        const result = await this.resolveOrDeny( ctx );

        if( result.denied ){ throw new ModelAccessDeniedError( this.#model ) }

        return result.filter;
    }

    async resolveOrDeny( ctx: AccessResolveContext ): Promise<{ denied : true } | { denied : false, filter? : Filter<DBE> }>
    {
        if( ctx.access === false ){ return ALLOW_ACCESS }

        if( this.#ancestorDeniedCheck && await this.#ancestorDeniedCheck( ctx ))
        {
            return DENY_ACCESS;
        }

        if( !this.#active ){ return ALLOW_ACCESS }

        if(
            typeof ctx.access === 'string'
            && ctx.access !== ''
            && this.#config?.filters !== undefined
            && !( ctx.access in this.#config.filters )
            && this.#fallbackOnUnknownPolicy?.( ctx.access )
        )
        {
            const defaultName = await this.#resolveName({ operation : ctx.operation, method : ctx.method });

            if( !defaultName ){ return DENY_ACCESS }

            const fallbackResult = await this.#invoke( defaultName );

            if( fallbackResult === false ){ return DENY_ACCESS }

            if( !fallbackResult ){ return ALLOW_ACCESS }

            return { denied : false, filter : resolveBSONObject( fallbackResult as Record<string, any> ) as Filter<DBE> };
        }

        const name = await this.#resolveName( ctx );

        if( !name ){ return DENY_ACCESS }

        const result = await this.#invoke( name );

        if( result === false ){ return DENY_ACCESS }

        if( !result ){ return ALLOW_ACCESS }

        return { denied : false, filter : resolveBSONObject( result as Record<string, any> ) as Filter<DBE> };
    }

    async match( base: Filter<DBE>, ctx: AccessResolveContext ): Promise<Filter<DBE> | null>
    {
        const access = await this.resolveOrDeny( ctx );

        if( access.denied ){ return null }

        if( !access.filter ){ return base }

        return { $and : [ base, access.filter ] } as Filter<DBE>;
    }
}
