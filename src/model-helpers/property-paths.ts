export type PropertyPathSegment =
    {
        path  : string
        array : boolean
    };

export function traversePathSegments( rootDoc: any, segments: ReadonlyArray<PropertyPathSegment> ): any[]
{
    let nodes: any[] = [ rootDoc ];

    for( const seg of segments )
    {
        const parts = seg.path.split( '.' ).filter( Boolean );
        const next: any[] = [];

        for( const node of nodes )
        {
            let cur: any = node;

            for( let p = 0; p < parts.length; p++ )
            {
                if( !cur || typeof cur !== 'object' )
                {
                    cur = undefined;
                    break;
                }

                cur = cur[parts[p]!];
            }

            if( seg.array )
            {
                if( Array.isArray( cur )){ next.push( ...cur ) }
            }
            else if( cur && typeof cur === 'object' )
            {
                next.push( cur );
            }
        }

        nodes = next;
    }

    return nodes;
}

export function collectParentSubdocIds(
    parent: any,
    paths: ReadonlyArray<PropertyPathSegment>,
    dtoID: ( id: any ) => any
): Set<string>
{
    const used = new Set<string>();

    if( !parent || typeof parent !== 'object' ){ return used }

    const leaf = paths[paths.length - 1];
    const parts = leaf ? leaf.path.split( '.' ).filter( Boolean ) : [];
    let container: any = parent;

    for( let i = 0; i < parts.length; i++ )
    {
        if( !container || typeof container !== 'object' )
        {
            container = undefined;
            break;
        }

        container = container[parts[i]!];
    }

    if( Array.isArray( container ))
    {
        for( const item of container )
        {
            if( item && typeof item === 'object' && item.id !== undefined )
            {
                used.add( String( dtoID( item.id )));
            }
        }
    }
    else if( container && typeof container === 'object' && container.id !== undefined )
    {
        used.add( String( dtoID( container.id )));
    }

    return used;
}
