export const formatter = new Intl.DateTimeFormat( 'en-US', { hour : 'numeric', minute : 'numeric', second : 'numeric', fractionalSecondDigits : 3, hour12 : false });

export class Benchmark
{
    start = new Date();
    last = Date.now();
    name : string;

    constructor( name: string )
    {
        this.name = name;
    }

    elapsed()
    {
        return Date.now() - this.start.getTime();
    }

    step( label: string )
    {
        const now = Date.now();
        const step = now - this.last;

        this.last = now;

        console.log( `[BMARK:${formatter.format( new Date())}] ${this.name} step ${label} in ${step}ms)` );
    }

    get startTime()
    {
        return formatter.format( this.start );
    }

    get time()
    {
        return formatter.format( new Date());
    }

    end()
    {
        console.log( `[BMARK:${formatter.format( new Date())}] ${this.name} ended in ${this.elapsed()}ms)` );
    }
}
