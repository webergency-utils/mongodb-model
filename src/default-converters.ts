import { Document } from 'mongodb';
import { AbstractModelConverters } from './types/external.js';
import { CompileConverterContext } from './types/definition.js';

export function createDefaultConverters<DBE extends Document>(
    ctx: CompileConverterContext
): Pick<AbstractModelConverters<DBE>, 'dto' | 'dbe'>
{
    return {
        dto :
        {
            converter : ( dbe: DBE ) =>
            {
                if(( dbe as { _id? : unknown })._id !== undefined )
                {
                    const { _id, ...rest } = dbe as DBE & { _id : unknown };
                    ( rest as Record<string, unknown> ).id = ctx.dtoID( _id );

                    return rest;
                }

                const copy = { ...( dbe as Record<string, unknown> ) };

                if( copy.id !== undefined )
                {
                    copy.id = ctx.dtoID( copy.id );
                }

                return copy;
            }
        },
        dbe :
        {
            converter : ( dbe: DBE ) => dbe
        }
    };
}
