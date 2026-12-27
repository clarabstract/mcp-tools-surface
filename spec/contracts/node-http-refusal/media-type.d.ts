/**
 * The media type of a Content-Type header, lowercased and without its
 * parameters; null when there is none, or when it names a charset other than
 * UTF-8 (quoted or not, in any case).
 */
export declare function utf8MediaType(header: string | undefined): string | null;
/**
 * The first of `mediaTypes` (lowercase `type/subtype`, in the order the server
 * prefers them) that an Accept header lets the answer be, or null when it
 * rules them all out. For each, the most specific range that covers it
 * (`type/subtype`, then `type/*`, then `*\/*`; the first of equals) must have
 * a q above 0; a q that isn't a number counts as 0. No header, or an empty
 * one, lets the answer be the first.
 */
export declare function answerMediaType(header: string | undefined, mediaTypes: readonly string[]): string | null;
