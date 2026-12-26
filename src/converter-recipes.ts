import { Document } from 'mongodb';
import { AbstractModelConverters } from './types/external.js';
import
{
    CompileConverterContext,
    ConverterRecipe,
    ConverterRecipeMap,
    ConverterRecipeMetadata,
    CustomConverterRecipe,
    ExtendsConverterRecipe,
    OmitConverterRecipe,
    PickConverterRecipe,
    RawConverterRecipe,
    RenameConverterRecipe
}
    from './types/definition.js';
import { createDefaultConverters } from './default-converters.js';
import { objectGet, objectSet } from './helpers/object.js';

type CompiledConverter<DBE extends Document> = AbstractModelConverters<DBE>[string];

export class ConverterRecipeError extends Error
{
    constructor( message: string )
    {
        super( message );

        this.name = 'ConverterRecipeError';
    }
}

function isObjectRecipe<DBE extends Document>( recipe: ConverterRecipe<DBE> ): recipe is Exclude<ConverterRecipe<DBE>, 'auto'>
{
    return typeof recipe === 'object' && recipe !== null;
}

function isRawRecipe<DBE extends Document>( recipe: ConverterRecipe<DBE> ): recipe is RawConverterRecipe<DBE>
{
    return isObjectRecipe( recipe ) && 'converter' in recipe && typeof ( recipe as RawConverterRecipe<DBE> ).converter === 'function';
}

function isCustomRecipe<DBE extends Document>( recipe: ConverterRecipe<DBE> ): recipe is CustomConverterRecipe<DBE>
{
    return isObjectRecipe( recipe ) && 'custom' in recipe;
}

function isExtendsRecipe<DBE extends Document>( recipe: ConverterRecipe<DBE> ): recipe is ExtendsConverterRecipe
{
    return isObjectRecipe( recipe ) && 'extends' in recipe;
}

function isRenameRecipe<DBE extends Document>( recipe: ConverterRecipe<DBE> ): recipe is RenameConverterRecipe
{
    return isObjectRecipe( recipe ) && 'rename' in recipe;
}

function isPickRecipe<DBE extends Document>( recipe: ConverterRecipe<DBE> ): recipe is PickConverterRecipe<DBE>
{
    return isObjectRecipe( recipe ) && 'pick' in recipe;
}

function isOmitRecipe<DBE extends Document>( recipe: ConverterRecipe<DBE> ): recipe is OmitConverterRecipe<DBE>
{
    return isObjectRecipe( recipe ) && 'omit' in recipe;
}

function applyPick<DBE extends Document>( dbe: DBE, pick: readonly string[], ctx: CompileConverterContext ): Record<string, unknown>
{
    const result: Record<string, unknown> = {};

    for( const key of pick )
    {
        if( key === '_id' )
        {
            if( '_id' in dbe && ( dbe as { _id? : unknown })._id !== undefined )
            {
                result.id = ctx.dtoID(( dbe as unknown as { _id : unknown })._id );
            }

            continue;
        }

        if( key.includes( '.' ))
        {
            const nestedVal = objectGet( dbe as Record<string, unknown>, key.split( '.' ));

            if( nestedVal !== undefined )
            {
                objectSet( result, key.split( '.' ), nestedVal );
            }

            continue;
        }

        if( key in dbe )
        {
            const value = ( dbe as Record<string, unknown> )[key];

            result[key] = key === 'id' ? ctx.dtoID( value ) : value;
        }
    }

    if( !( 'id' in result ) && '_id' in dbe && ( dbe as { _id? : unknown })._id !== undefined )
    {
        result.id = ctx.dtoID(( dbe as unknown as { _id : unknown })._id );
    }

    return result;
}

function cloneAlongPath( root: Record<string, any>, parts: string[]): Record<string, any> | undefined
{
    let cur: Record<string, any> = root;

    for( let i = 0; i < parts.length - 1; i++ )
    {
        const p = parts[i]!;
        const next = cur[p];

        if( next && typeof next === 'object' && !Array.isArray( next ))
        {
            cur[p] = { ...next };
            cur = cur[p];
        }
        else
        {
            return undefined;
        }
    }

    return cur;
}

function applyOmit( value: Record<string, unknown>, omit: readonly string[]): Record<string, unknown>
{
    const result: Record<string, any> = { ...value };

    for( const key of omit )
    {
        if( key.includes( '.' ))
        {
            const parts = key.split( '.' );
            const parent = cloneAlongPath( result, parts );

            if( parent )
            {
                delete parent[parts[parts.length - 1]!];
            }
        }
        else
        {
            delete result[key];
        }
    }

    return result;
}

function applyOutputPick( value: Record<string, unknown>, pick: readonly string[]): Record<string, unknown>
{
    const picked: Record<string, unknown> = {};

    for( const key of pick )
    {
        if( key.includes( '.' ) && !( key in value ))
        {
            const parts = key.split( '.' );
            const nestedVal = objectGet( value, parts );

            if( nestedVal !== undefined )
            {
                objectSet( picked, parts, nestedVal );
            }
        }
        else if( key in value )
        {
            picked[key] = value[key];
        }
    }

    return picked;
}

function deriveInclusionProjection( keys: readonly string[]): Document | undefined
{
    if( keys.length === 0 ){ return undefined }

    const projection: Record<string, 1> = {};
    const accepted: string[] = [];

    for( let i = 0; i < keys.length; i++ )
    {
        const key = keys[i]!;

        if( key.length === 0 ){ continue }

        if( accepted.some( ek => ek === key || ek.startsWith( `${key}.` ) || key.startsWith( `${ek}.` )))
        {
            // Keep the shorter ancestor path if a child was added earlier
            const childrenToDrop = accepted.filter( ek => ek.startsWith( `${key}.` ));

            if( childrenToDrop.length > 0 )
            {
                for( const c of childrenToDrop )
                {
                    delete projection[c];
                    const idx = accepted.indexOf( c );

                    if( idx !== -1 ){ accepted.splice( idx, 1 ) }
                }

                projection[key] = 1;
                accepted.push( key );
            }

            continue;
        }

        projection[key] = 1;
        accepted.push( key );
    }

    return accepted.length > 0 ? projection : undefined;
}

function attachMetadata<DBE extends Document>(
    compiled: CompiledConverter<DBE>,
    recipe: ConverterRecipeMetadata
): CompiledConverter<DBE>
{
    if( recipe.projection === false )
    {
        delete compiled.projection;
    }
    else if( recipe.projection !== undefined )
    {
        compiled.projection = recipe.projection;
    }

    if( recipe.computedProperties !== undefined )
    {
        ( compiled as { computedProperties? : unknown }).computedProperties = recipe.computedProperties;
    }

    return compiled;
}

function compileRename<DBE extends Document>(
    recipe: RenameConverterRecipe,
    ctx: CompileConverterContext
): CompiledConverter<DBE>
{
    const pickSet = recipe.pick ? new Set( recipe.pick ) : undefined;
    const entries = Object.entries( recipe.rename )
        .filter(([ outField ]) => !pickSet || pickSet.has( outField ))
        .map(([ outField, sourceField ]) => (
            {
                outField,
                sourceField : sourceField as string,
                sourcePath  : ( sourceField as string ).includes( '.' ) ? ( sourceField as string ).split( '.' ) : undefined,
                isRootId    : sourceField === '_id',
                convertId   : sourceField === '_id' || outField === 'id'
            }));
    const projection = deriveInclusionProjection( entries.map( e => e.sourceField ));

    return {
        ...( projection ? { projection } : {}),
        converter : ( dbe: DBE ) =>
        {
            const result: Record<string, unknown> = {};

            for( let i = 0; i < entries.length; i++ )
            {
                const entry = entries[i]!;
                const source = entry.isRootId
                    ? ( dbe as unknown as { _id? : unknown })._id
                    : ( entry.sourcePath
                        ? objectGet( dbe as Record<string, unknown>, entry.sourcePath )
                        : ( dbe as Record<string, unknown> )[entry.sourceField]);

                result[entry.outField] = entry.convertId && source !== undefined ? ctx.dtoID( source ) : source;
            }

            return result;
        }
    };
}

function compileRecipeBody<DBE extends Document>(
    name: string,
    recipe: ConverterRecipe<DBE>,
    compiled: Record<string, CompiledConverter<DBE>>,
    ctx: CompileConverterContext,
    isDefaultConverter: Set<string>
): CompiledConverter<DBE>
{
    if( recipe === 'auto' ){ return createDefaultConverters<DBE>( ctx ).dto }

    if( isRawRecipe( recipe )){ return { converter : recipe.converter } }

    if( isCustomRecipe( recipe )){ return { converter : recipe.custom } }

    if( isExtendsRecipe( recipe ))
    {
        const parentName = recipe.extends;
        const parent = compiled[parentName];

        if( !parent )
        {
            throw new ConverterRecipeError( `Converter recipe "${name}" extends unknown converter "${parentName}"` );
        }

        const applyTransforms = ( raw: Record<string, unknown> ) =>
        {
            let value = raw;

            if( recipe.pick )
            {
                value = applyOutputPick( value, recipe.pick );
            }

            if( recipe.omit )
            {
                value = applyOmit( value, recipe.omit );
            }

            return value;
        };

        const derivedFromDefaultPick = !parent.projection && isDefaultConverter.has( parentName ) && recipe.pick
            ? deriveInclusionProjection([ '_id', 'id', ...recipe.pick.filter( k => k !== 'id' ) ])
            : undefined;
        const effectiveProjection = parent.projection ?? derivedFromDefaultPick;
        const parentComputed = ( parent as { computedProperties? : CompiledConverter<DBE>['computedProperties'] }).computedProperties;

        return {
            ...( effectiveProjection ? { projection : effectiveProjection } : {}),
            ...( parentComputed !== undefined ? { computedProperties : parentComputed } : {}),
            converter : ( dbe: DBE ) =>
            {
                const parentResult = parent.converter( dbe );

                if( parentResult instanceof Promise || ( typeof parentResult === 'object' && parentResult !== null && typeof ( parentResult as PromiseLike<unknown> ).then === 'function' ))
                {
                    return ( parentResult as Promise<Record<string, unknown>> ).then( applyTransforms );
                }

                return applyTransforms( parentResult as Record<string, unknown> );
            }
        };
    }

    if( isRenameRecipe( recipe )){ return compileRename( recipe, ctx ) }

    if( isPickRecipe( recipe ))
    {
        const projection = deriveInclusionProjection( recipe.pick as readonly string[]);

        return {
            ...( projection ? { projection } : {}),
            converter : ( dbe: DBE ) => applyPick( dbe, recipe.pick as readonly string[], ctx )
        };
    }

    if( isOmitRecipe( recipe ))
    {
        const defaults = createDefaultConverters<DBE>( ctx ).dto;
        const omitKeys = recipe.omit as readonly string[];

        return {
            converter : ( dbe: DBE ) => applyOmit( defaults.converter( dbe ) as Record<string, unknown>, omitKeys )
        };
    }

    throw new ConverterRecipeError( `Unsupported converter recipe for "${name}"` );
}

function extendsParent( recipe: ConverterRecipe<Document> ): string | undefined
{
    if( isExtendsRecipe( recipe )){ return recipe.extends }

    return undefined;
}

function topoSortRecipes<DBE extends Document>( recipes: ConverterRecipeMap<DBE> ): string[]
{
    const names = Object.keys( recipes );
    const indegree: Record<string, number> = {};
    const dependents: Record<string, string[]> = {};

    for( const name of names )
    {
        indegree[name] = 0;
        dependents[name] = [];
    }

    for( const name of names )
    {
        const parent = extendsParent( recipes[name] as ConverterRecipe<Document> );

        if( !parent ){ continue }

        if(( parent === 'dto' || parent === 'dbe' ) && !( parent in recipes )){ continue }

        if( !( parent in recipes ))
        {
            throw new ConverterRecipeError( `Converter recipe "${name}" extends unknown converter "${parent}"` );
        }

        indegree[name]! += 1;
        dependents[parent]!.push( name );
    }

    const queue = names.filter( name => indegree[name] === 0 );
    const ordered: string[] = [];

    while( queue.length > 0 )
    {
        const name = queue.shift()!;
        ordered.push( name );

        for( const child of dependents[name] ?? [])
        {
            indegree[child]! -= 1;

            if( indegree[child] === 0 )
            {
                queue.push( child );
            }
        }
    }

    if( ordered.length !== names.length )
    {
        const remaining = names.filter( name => !ordered.includes( name ));
        const cycle: string[] = [];
        let current = remaining[0]!;

        while( !cycle.includes( current ))
        {
            cycle.push( current );
            current = extendsParent( recipes[current] as ConverterRecipe<Document> ) ?? current;
        }

        const start = cycle.indexOf( current );
        const path = [ ...cycle.slice( start ), current ];

        throw new ConverterRecipeError( `Circular converter recipe: ${path.join( ' -> ' )}` );
    }

    return ordered;
}

export function compileConverters<DBE extends Document>(
    recipes: ConverterRecipeMap<DBE> | undefined,
    ctx: CompileConverterContext = { dtoID : ( id ) => String( id ) }
): AbstractModelConverters<DBE>
{
    const defaults = createDefaultConverters<DBE>( ctx );
    const compiled: Record<string, CompiledConverter<DBE>> =
    {
        dto : defaults.dto,
        dbe : defaults.dbe
    };

    const isDefaultConverter = new Set<string>([ 'dto', 'dbe' ]);

    if( !recipes ){ return compiled as AbstractModelConverters<DBE> }

    for( const name of topoSortRecipes( recipes ))
    {
        const recipe = recipes[name]!;

        if( name === 'from' && typeof recipe === 'object' && recipe !== null && !isRawRecipe( recipe as ConverterRecipe<DBE> ) && !isCustomRecipe( recipe as ConverterRecipe<DBE> ) && !isExtendsRecipe( recipe as ConverterRecipe<DBE> ) && !isRenameRecipe( recipe as ConverterRecipe<DBE> ) && !isPickRecipe( recipe as ConverterRecipe<DBE> ) && !isOmitRecipe( recipe as ConverterRecipe<DBE> ))
        {
            ( compiled as unknown as AbstractModelConverters<DBE> ).from = recipe as AbstractModelConverters<DBE>['from'];
            continue;
        }

        if( recipe === 'auto' && ( name === 'dto' || name === 'dbe' ))
        {
            compiled[name] = defaults[name as 'dto' | 'dbe'];
            isDefaultConverter.add( name );
            continue;
        }

        let body = compileRecipeBody( name, recipe as ConverterRecipe<DBE>, compiled, ctx, isDefaultConverter );

        if( isObjectRecipe( recipe as ConverterRecipe<DBE> ))
        {
            body = attachMetadata( body, recipe as ConverterRecipeMetadata );
        }

        compiled[name] = body;
        isDefaultConverter.delete( name );
    }

    return compiled as AbstractModelConverters<DBE>;
}
