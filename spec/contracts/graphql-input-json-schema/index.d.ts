import { type GraphQLField, type GraphQLInputType } from 'graphql';
export type JsonSchema = {
    [key: string]: unknown;
};
export interface Options {
    /** JSON Schema for custom scalars (and overrides for built-in ones), by scalar name. */
    scalars?: Record<string, JsonSchema>;
}
/** Thrown for an input type that contains itself, which can't be written out in full. */
export declare class RecursiveInputTypeError extends Error {
    /** The input types entered, outermost first, ending with the one that repeats. */
    readonly path: string[];
    constructor(path: string[]);
}
/** The JSON Schema (2020-12) of a field's arguments: an object that takes exactly those arguments. */
export declare function describeArguments(field: Pick<GraphQLField<unknown, unknown>, 'args'>, options?: Options): JsonSchema;
/** The JSON Schema (2020-12) of one input type, written out in full. */
export declare function describeInputType(type: GraphQLInputType, options?: Options): JsonSchema;
