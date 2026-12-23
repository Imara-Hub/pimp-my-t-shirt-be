import { DateTimeResolver, JSONObjectResolver } from 'graphql-scalars';

export const scalarResolvers = { DateTime: DateTimeResolver, JSONObject: JSONObjectResolver };
