// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

/**
 * An internal ID in its wire form: 26 lowercase Crockford base32
 * characters (`0-9` and `a-z` without `i`, `l`, `o` and `u`), the
 * first of them `0` to `7`. Only the form is checked, never what it
 * decodes to.
 */
export type WireId = string;

/**
 * The header a request names its tenant in, on every surface. Header
 * names are case-insensitive.
 *
 * Only the header's name: `TokenCheck` reads it and picks the tenant.
 *
 * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
 */
export declare const TENANT_HEADER: 'Tenant-Id';

/**
 * What the Auth0 mapping's claims are called after the namespace. A
 * claim's full name is the namespace followed directly by one of
 * these, compared exactly, case included. With the namespace
 * `https://example.org/`, the user is in
 * `https://example.org/user_id`.
 *
 * `Auth0CallerClaims` gives each claim's shape.
 *
 * Only the names: whatever writes the claims gives their values, and
 * `TokenCheck` reads them.
 *
 * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
 * @spec(partly: "framework-runtime:requirements.memberships.named-groups")
 */
export declare const AUTH0_CLAIM_SUFFIXES: {
  readonly userId: 'user_id';
  readonly tenants: 'tenants';
  readonly defaultTenant: 'default_tenant';
  readonly tenantNames: 'tenant_names';
};

/**
 * The claims the Auth0 mapping reads the caller from, for whatever
 * writes them into an access token. `Namespace` is the same string as
 * the `namespace` in the service's settings (see
 * `Auth0ClaimsMapping`).
 *
 * The values are JSON, as shown: the tenants claim is an object and
 * not a string holding one. For the namespace `https://example.org/`:
 *
 * ```json
 * {
 *   "https://example.org/user_id": "01jdq8m2k4t9v6x3c5b7n0p2r4",
 *   "https://example.org/tenants": {
 *     "01jdq8m2k4t9v6x3c5b7n0p2r5": ["EDITOR", "VIEWER"],
 *     "01jdq8m2k4t9v6x3c5b7n0p2r6": []
 *   },
 *   "https://example.org/default_tenant":
 *     "01jdq8m2k4t9v6x3c5b7n0p2r5",
 *   "https://example.org/tenant_names": {
 *     "01jdq8m2k4t9v6x3c5b7n0p2r5": "Film club",
 *     "01jdq8m2k4t9v6x3c5b7n0p2r6": "Book swap"
 *   }
 * }
 * ```
 *
 * - For a user without an internal ID, write none of the claims. The
 *   type covers only a user who has one. The provider's own subject
 *   is never a substitute.
 * - Always write the tenants claim. For a user in no tenant it is
 *   `{}`.
 * - For a user with no default tenant, leave the default claim out.
 *   `null` and the empty string count as a default that isn't listed.
 * - The names claim is optional, and so is each name in it. It gives
 *   the names people know their tenants by, for tenants the tenants
 *   claim lists.
 * - Together the claims take at most 4096 bytes: the length in UTF-8
 *   of one JSON object holding them and nothing else, with no spaces
 *   between its parts. When they would be longer, leave the whole
 *   names claim out. For a user whose other claims are longer by
 *   themselves, fail the login with a message that says so, and never
 *   shorten the list of tenants.
 *   This keeps the signed token within the 8192 characters that
 *   `TokenCheck` accepts, as long as Auth0's own claims stay ordinary
 *   in size.
 *
 * The type checks the claims' names only when `Namespace` is a
 * literal. With a plain `string` it accepts an object that lacks
 * them, so build the names from `AUTH0_CLAIM_SUFFIXES`.
 *
 * Nothing a user or a client can set may decide any of these values,
 * with one exception: the names in the names claim, which people may
 * choose. A name is only text to show, as `TenantNames` says. It
 * never decides who the caller is, which tenants they belong to or
 * what they may do. Which tenant a name is given for is not theirs to
 * set. Nothing else may write a claim in the namespace.
 *
 * The mapping reads one claim besides these: the standard `scope`, a
 * string of scope names separated by spaces. Auth0 writes it, from
 * what the client asked for, so it isn't namespaced. It says what the
 * client may do on the user's behalf and nothing about what the user
 * may do: it only ever gives scopes, never a user, a role or a
 * tenant. A service's admin scope decides which of the roles listed
 * for the user count there, and adds none. Whoever sets Auth0 up must
 * see to it that a client gets a scope only if it was granted that
 * scope on this API, the admin scope above all, and that the user's
 * consent is skipped only for clients the service's owner controls.
 * No other claim of Auth0's says anything about the caller: `sub`,
 * `permissions`, `roles`, `groups` and `org_id` are never read as a
 * user, a role, a scope or a tenant.
 *
 * Leaves to `TokenCheck` reading the claims and picking the tenant,
 * and to its callers dropping the roles that don't count. Who gets
 * which values, the owner of the membership service included, is up
 * to whatever writes the claims.
 *
 * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
 * @spec(partly: "framework-runtime:requirements.memberships.named-groups")
 * @spec(partly: "framework-runtime:requirements.memberships.owner-reaches-membership-service")
 */
export type Auth0CallerClaims<Namespace extends string> = {
  /** The internal user ID. */
  readonly [Name in `${Namespace}user_id`]: WireId;
} & {
  /**
   * Every tenant the user belongs to, each with the names of the
   * roles they hold there. An empty list is a member with no role.
   */
  readonly [Name in `${Namespace}tenants`]: {
    readonly [tenantId: WireId]: readonly string[];
  };
} & {
  /** One of the tenants listed, to use when a request names none. */
  readonly [Name in `${Namespace}default_tenant`]?: WireId;
} & {
  /**
   * What people call each tenant. `TokenCheck` says which names it
   * passes on. It ignores the rest.
   */
  readonly [Name in `${Namespace}tenant_names`]?: {
    readonly [tenantId: WireId]: string;
  };
};

/**
 * Tenants' names, by tenant ID: text a person may have chosen, to
 * show as plain text and for nothing else. A tenant without a name
 * isn't in it: show its ID instead. Two tenants may have the same
 * name, and a name may look like another tenant's ID, so where a
 * person picks a tenant, show its ID beside its name. Keep a name's
 * writing direction from reordering the text around it, as HTML's
 * `bdi` element does. Never decide anything by a name, and never pick
 * a tenant by one.
 *
 * A chat model may be given a name in one place only: an MCP tool's
 * tenant argument, as the label of the ID it belongs to, encoded as
 * data. The ID stays the value. A name never goes in a tool's
 * description or result, the server's instructions or anywhere else
 * such a surface writes. Even there, leave out a name that breaks
 * this rule, and give the ID alone. As the token gives it, the name:
 *
 * - is unchanged by Unicode normalisation (NFC), so the label is the
 *   name as written;
 * - is 1 to 40 code points;
 * - holds only letters (the general category L), marks (Mn and Mc),
 *   decimal digits (Nd), the space U+0020, and `-`, `'` and `.`
 *   (U+002D, U+0027 and U+002E);
 * - has each mark directly after a letter or another mark;
 * - has no code point that Unicode has ignored by default
 *   (Default_Ignorable_Code_Point), such as the blank letters U+115F,
 *   U+1160, U+3164 and U+FFA0 and the variation selectors; and
 * - has no space at either end.
 *
 * A surface's own test is never looser than this. `TokenCheck`
 * doesn't apply the rule: it also passes on names that break it,
 * which are for people alone.
 */
export type TenantNames = {
  readonly [tenantId: WireId]: string | undefined;
};

/** Reads Auth0's tokens, as `Auth0CallerClaims` says. */
export interface Auth0ClaimsMapping {
  readonly provider: 'auth0';
  /**
   * What the names of the caller's claims start with: an absolute
   * http or https URL in its normalised form, with no query or
   * fragment, ending in `/`. Its host can't be `auth0.com`,
   * `webtask.io`, `webtask.run` or a subdomain of one, which Auth0
   * keeps for itself. Nothing is ever fetched from it.
   */
  readonly namespace: string;
}

/**
 * An issuer whose tokens are accepted, that publishes its keys and
 * says in each token who the caller is.
 */
export interface TrustedIssuer {
  /**
   * The exact `iss` of its tokens, compared as written, trailing
   * slash and case included. An https URL, or in development and test
   * mode also an http URL whose host is a loopback IP address
   * (`127.0.0.0/8` or `[::1]`, and not the name `localhost`).
   */
  readonly issuer: string;
  /**
   * Where it publishes its signing keys as a JWK Set. On the issuer's
   * own origin (scheme, host and port), with no credentials in it,
   * and under the same rule for https as `issuer`.
   */
  readonly keysUrl: string;
  /** How its tokens say who the caller is. */
  readonly claims: Auth0ClaimsMapping;
}

/** The public half of a P-256 key, as a JWK. */
export interface P256PublicKey {
  readonly kty: 'EC';
  readonly crv: 'P-256';
  /** The point's coordinates, in base64url: 32 bytes each. */
  readonly x: string;
  readonly y: string;
}

/**
 * An issuer whose tokens are accepted, and whose every token counts
 * as the same caller, whatever else it says. It is for a program that
 * signs its own calls to this one service, such as a script that runs
 * with nobody present. Whoever holds the private key is this caller,
 * so list it only in the settings of the service it calls. Its tokens
 * last minutes at most, as `maxTokenSeconds` and `TokenCheck` say.
 */
export interface FixedCallerIssuer {
  /**
   * The exact `iss` of its tokens, under the same rules as a
   * `TrustedIssuer`'s. Nothing is ever fetched from it.
   */
  readonly issuer: string;
  /**
   * The one key its tokens are checked against. Other members of the
   * JWK are ignored, except `d`: a private key is refused. A token
   * check copies the key and the `caller` when it is made, and a
   * later change to the settings changes neither. So to change the
   * key, make a new check from the changed settings: the old key
   * works for as long as any service process still runs a check made
   * with it. For both keys to work meanwhile, list the new one as
   * another issuer, under an `issuer` of its own. No two issuers have
   * the same key.
   */
  readonly publicKey: P256PublicKey;
  /**
   * Who each of its tokens speaks for. The IDs take the same form as
   * in a claim. `roles` and `scopes` are lists of strings. Unlike in
   * a token, anything else there is refused when the check is set up.
   * One listed twice is given once in the result, and an empty list
   * grants nothing.
   *
   * The service then uses both just as it does a token's. So the
   * scopes have to hold the ones the calls need, and the service's
   * admin scope too, unless every role is CHAT or one that the schema
   * marks for chat.
   *
   * The user needn't be a person. Give a program a `userId` of its
   * own, so that what it did is told apart from what a person did.
   */
  readonly caller: Caller;
  /**
   * The longest a token may last, from its `iat` to its `exp`, in
   * whole seconds from 1 to 300. Default: 60.
   */
  readonly maxTokenSeconds?: number;
  /**
   * The last day its tokens are accepted, as `YYYY-MM-DD`, a real
   * date. The day ends at midnight UTC. From then on every one of its
   * tokens is refused, one that hasn't expired included. A day that
   * has passed is no reason to refuse the settings: the service still
   * starts, and only this issuer's tokens stop working. Default: it
   * has no end.
   */
  readonly lastDay?: string;
}

/** What `createTokenCheck` takes. All but the test hooks is JSON. */
export interface TokenCheckSettings {
  /**
   * The service's one audience, a non-empty string. A token's `aud`
   * must be it, or a list that contains it, compared as written.
   */
  readonly audience: string;
  /** At least one, and none listed twice. */
  readonly trustedIssuers: readonly TrustedIssuer[];
  /**
   * Issuers trusted besides those, each with the one caller all its
   * tokens count as. None has the `issuer` of another here or in
   * `trustedIssuers`. The list an entry is in says which kind it is:
   * one here that has a `keysUrl` or `claims`, or one there that has
   * a `publicKey` or a `caller`, is refused. Default: none.
   */
  readonly fixedCallerIssuers?: readonly FixedCallerIssuer[];
  /**
   * Exactly `development` or `test` names that mode. Anything else,
   * another case or no value included, is production. The environment
   * is never read for it.
   */
  readonly mode?: string;
  /**
   * The time in milliseconds since the epoch, for tests. Default: the
   * system clock.
   */
  readonly now?: () => number;
  /**
   * The elapsed time in milliseconds since any fixed moment, for
   * tests. It never goes back. Default: `now` when that is given,
   * which then mustn't go back either, or else a clock that setting
   * the system clock doesn't change.
   */
  readonly elapsed?: () => number;
  /**
   * Fetches the issuers' keys, for tests. Default: the global
   * `fetch`.
   */
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * Sets up the token check for one service. Fetches nothing: an
 * issuer's keys are first fetched for the first token that names the
 * issuer, and a `FixedCallerIssuer`'s never are.
 *
 * @throws {TypeError} When the settings break a rule that
 * `TokenCheckSettings`, `TrustedIssuer`, `FixedCallerIssuer` or
 * `Auth0ClaimsMapping` gives, such as no audience, no issuer, an http
 * issuer in production mode, keys on another origin than the
 * issuer's, a namespace of Auth0's own, a `publicKey` that isn't a
 * point on P-256 or holds a private key, or a fixed caller whose user
 * or tenant isn't an ID or whose roles or scopes aren't a list of
 * strings, a `maxTokenSeconds` over 300, a `lastDay` that isn't a
 * date, or one key given to two issuers. They are checked when this
 * runs, types included, because they may come from JSON. The message
 * never repeats anything from `publicKey`.
 *
 * Only sets the check up: `TokenCheck` says what it does, and what it
 * leaves to its callers. Which services get a `FixedCallerIssuer`,
 * and with which caller, is up to whoever writes the settings. So is
 * making each program's key pair, and keeping the private half on the
 * machine that signs.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
 * @spec(partly: "framework-runtime:requirements.memberships.owner-reaches-membership-service")
 * @spec(partly: "framework-runtime:requirements.deploy.script-keys")
 */
export declare function createTokenCheck(
  settings: TokenCheckSettings,
): TokenCheck;

/**
 * All the token check reads of a request. A WHATWG `Headers` fits.
 * `get` takes a name in any case and gives `null` for a header that
 * isn't there, and the values joined with `, ` for one sent twice.
 */
export interface RequestHeaders {
  get(name: string): string | null;
}

/** Who a request speaks for, in the one tenant it runs in. */
export interface Caller {
  /** The internal user ID, never the provider's own subject. */
  readonly userId: WireId;
  readonly tenantId: WireId;
  /**
   * `roles` holds the role names the token lists for the caller's
   * tenant. An entry that isn't a string is left out: it is never
   * converted to a string, and never a reason to refuse the token or
   * the call. Every entry that is a string is passed on unchanged,
   * whether or not a service declares it, and whether or not the
   * scopes hold the service's admin scope. When the token gives the
   * roles as anything but a list, `roles` is an empty list. An empty
   * list grants nothing.
   *
   * So this is what the token lists, not yet what the caller may use.
   * Nothing is decided by it, or shown as the caller's roles, before
   * the drops that `TokenCheck` leaves to its callers.
   *
   * The names are in the token's order, and one listed twice, written
   * exactly the same, is given once.
   */
  readonly roles: readonly string[];
  /**
   * Every scope the token grants, as written, in the token's order,
   * without repeats. None is implied by another. Always a list, and
   * empty when the token grants none.
   */
  readonly scopes: readonly string[];
}

/** A request that may run, as this caller. */
export interface Authenticated {
  readonly ok: true;
  readonly caller: Caller;
  /**
   * Every tenant the token lists, the caller's own included, in the
   * token's order and each once. Only their IDs, never the roles held
   * there. The list is frozen.
   *
   * For showing the tenants or choosing one. An operation runs in
   * `caller.tenantId` and no other. To run one elsewhere, get the
   * caller there from `authenticateInTenant`, which gives the roles
   * held in that tenant.
   */
  readonly tenants: readonly WireId[];
  /**
   * The names the token gives for tenants in `tenants`, as
   * `TokenCheck` says. A tenant without one isn't in it, and it is
   * left out when no tenant has one. The object is frozen.
   */
  readonly tenantNames?: TenantNames;
}

/**
 * A request that may not run until it names its tenant. Tell it by
 * its `outcome`, never by its `message`.
 *
 * The token and its user have passed every check here, and only the
 * tenant is missing. So a surface whose requests can name a tenant
 * outside the headers, as an MCP tool call does in an argument, may
 * read on. It can offer `tenants` as the choices, labelled as
 * `TenantNames` allows, and is given the caller from
 * `authenticateInTenant` once a tenant is named. Until then no
 * operation runs, and one that names no tenant is answered as bad
 * input. Any other surface answers bad input at once, and runs no
 * operation. Only one that serves a page a person uses, such as the
 * admin page, may give `tenants` and `tenantNames` with that answer,
 * beside `message` and never in it, so that the person can choose one
 * and ask again with the header. Where a chat model could read the
 * answer, no name goes in it.
 */
export interface TenantNotNamed {
  readonly ok: false;
  /**
   * - `tenantNotNamed`: the token is valid, but the request names no
   *   tenant, the token marks no default, and it lists several, or
   *   lists one after another was left out for being listed twice in
   *   different case.
   */
  readonly outcome: 'tenantNotNamed';
  /** As for `Refused`. */
  readonly message: string;
  /**
   * The tenants to choose from: every one the token lists, as in
   * `Authenticated`.
   *
   * Only tenants that count as listed, so it may hold just one. It is
   * for whoever made the request to choose from: never pick one for
   * them, even when there is only one.
   */
  readonly tenants: readonly WireId[];
  /** As in `Authenticated`. */
  readonly tenantNames?: TenantNames;
}

/**
 * A request that may not run, for any other reason. It says nothing
 * of the tenants the token lists, or of their names.
 */
export interface Refused {
  readonly ok: false;
  /**
   * - `unauthenticated`: there is no valid token, or it has no user.
   * - `notAllowed`: the token is valid, but lists no tenant, or not
   *   the one asked for, or marks a default it doesn't list.
   * - `badInput`: the token is valid, but the request names its
   *   tenant badly.
   */
  readonly outcome: 'unauthenticated' | 'notAllowed' | 'badInput';
  /**
   * A sentence that is safe to send to the caller. It repeats nothing
   * from the token or the request. The wording may change.
   */
  readonly message: string;
}

/** What a token check found. */
export type AuthenticateResult =
  | Authenticated
  | TenantNotNamed
  | Refused;

/**
 * One service's token check. Both checks read only the
 * `Authorization` and `Tenant-Id` headers, through `get`, so they can
 * run before any of a request's body is read. Both are safe to call
 * concurrently, and neither remembers a caller between calls.
 *
 * **Which tokens are valid.** The token comes as `Bearer <token>` in
 * the `Authorization` header, the scheme in any case, and is one
 * signed JWT in compact form of at most 8192 characters. All of this
 * holds, or the result is `unauthenticated`:
 *
 * - `iss` is a trusted issuer of either kind, exactly as written.
 *   Only that issuer's own key or keys are tried.
 * - The signature is by a key that issuer publishes, named by the
 *   token's `kid`, using RS256, PS256, ES256, EdDSA or Ed25519. RSA
 *   keys have at least 2048 bits. For a `FixedCallerIssuer` it is by
 *   its `publicKey`, using ES256 and no other algorithm, and a `kid`
 *   is neither needed nor read. For either kind, keys, or addresses
 *   of keys, in the token itself are ignored.
 * - `aud` is the service's audience, or a list that contains it. For
 *   a `FixedCallerIssuer` it is the audience itself, never a list.
 * - `exp` and `iat` are there, and `exp` is in the future. `exp` is
 *   at most 24 hours and 5 minutes ahead, and at most that long after
 *   `iat`. The 5 minutes are for clocks that disagree.
 * - `nbf`, when it's there, isn't in the future.
 *
 * For a `FixedCallerIssuer`, these take the place of the last two:
 *
 * - `exp` and `iat` are there, and `exp` is after `iat`, by at most
 *   the issuer's `maxTokenSeconds`.
 * - `exp` is less than 60 seconds in the past, and `iat` at most 60
 *   seconds in the future, for clocks that disagree. `nbf`, when it's
 *   there, is at most 60 seconds in the future too.
 * - The issuer's `lastDay`, if it has one, isn't over. This has no
 *   leeway.
 *
 * **Who the caller is.** For a valid token of a `FixedCallerIssuer`,
 * its `caller`, always. Nothing else in the token is read, not even a
 * user, a tenant, a role or a scope. The token counts as listing one
 * tenant, the caller's own, with no name and no default marked, and
 * the request's tenant is picked from that as each check says. So a
 * request that names another tenant is `notAllowed`.
 *
 * For any other issuer, it is read from a valid token's claims, in
 * this order. The first that applies is the result:
 *
 * 1. The user claim is missing or isn't an ID: `unauthenticated`.
 * 2. No tenant is listed: `notAllowed`. A tenants claim that isn't a
 *    JSON object, or that has any key that isn't an ID, lists none.
 *    When two keys are the same ID in different case, neither counts,
 *    and the token doesn't list that tenant.
 *    What is left is then never taken as the only tenant: a request
 *    that names none runs in the default, or is `tenantNotNamed` if
 *    the token marks none.
 *    If nothing is left, no tenant is listed, so it's `notAllowed`.
 * 3. The default claim is there and isn't a listed tenant:
 *    `notAllowed`.
 * 4. Otherwise the request's tenant is picked, as each check says.
 *
 * An ID, in a claim or in a request, is a `WireId` once its letters
 * `A` to `Z` are made lowercase. That is done before it is compared,
 * looked up or handed on, so every ID in a result is a `WireId`. No
 * other character is changed or read as another.
 *
 * Only a request that passes 1 to 3 can be told the tenants its token
 * lists, and only by `Authenticated` and `TenantNotNamed`. Both
 * lists leave out a tenant listed twice in different case.
 *
 * Roles that aren't a list count as none for that tenant, and an
 * entry in the list that isn't a string is dropped. A `scope` claim
 * that is missing or isn't a string grants no scope. None of these
 * makes a token invalid.
 *
 * **What the tenants are called.** In a token of at most 8192
 * characters, the names claim changes nothing above, whatever it
 * holds: it never makes a token invalid, and never changes the
 * outcome, the caller or the tenants listed. A names claim that is
 * missing, isn't a JSON object, or takes more than 4096 bytes in
 * UTF-8 as JSON with no spaces between its parts, gives no names. In
 * any other, an entry is ignored by itself, and the others still
 * count, when:
 *
 * - its key isn't an ID, or isn't a listed tenant;
 * - another key is the same ID in different case, and then neither
 *   counts;
 * - its value isn't a string of at most 64 characters, as
 *   JavaScript's `length` counts them;
 * - it has nothing that shows: no letter, number, punctuation mark or
 *   symbol (the Unicode general categories L, N, P and S), where the
 *   blank ones U+115F, U+1160, U+2800, U+3164 and U+FFA0 don't
 *   count; or
 * - it has a control character, a line or paragraph separator or an
 *   unpaired surrogate (Cc, Zl, Zp and Cs), or a character that only
 *   sets the writing direction (U+061C, U+200E, U+200F, U+202A to
 *   U+202E and U+2066 to U+2069).
 *
 * Every other name is passed on as written, even one that a chat
 * model mustn't be given, as `TenantNames` says. Names are never
 * compared with anything, and nothing is looked up by one.
 *
 * **When keys are fetched.** An issuer's keys are fetched at most
 * once every 30 seconds, for whatever reason and whether or not it
 * worked, and calls that need the same fetch share it. They are
 * fetched when there are none yet, when they are 5 minutes old, and
 * when a token names a key that isn't among them. If that fetch
 * fails, the last keys keep working until they are 10 minutes old,
 * and no longer. So a withdrawn key stops working within 10 minutes,
 * whether or not the issuer can be reached. A fetch doesn't follow
 * redirects, and fails after 5 seconds, on any status but 200, on
 * more than 256 KiB, and on anything but a JWK Set. A token that is
 * refused whatever the keys are, for its issuer, its algorithm or a
 * missing `kid`, causes no fetch. Neither does any token of a
 * `FixedCallerIssuer`, so whether one is good can always be told.
 *
 * The 30 seconds are elapsed time, which setting the system clock
 * doesn't change. A key's age counts from when its fetch began, and
 * is the elapsed time or the time the system clock shows, whichever
 * is longer. So setting the clock back never makes a key last longer
 * or causes a fetch, and time the machine spent suspended counts.
 * Setting it forward can make keys too old early. Until the 30
 * seconds allow another fetch, a call that needs them then throws
 * `IssuerKeysUnavailableError`. A token's own times are judged by the
 * system clock alone.
 *
 * Leaves to its callers: answering in each surface's own form,
 * reading no body before the result is an `Authenticated`, or a
 * `TenantNotNamed` where that type allows it, dropping the roles the
 * schema doesn't declare, dropping all but CHAT and the roles the
 * schema marks for chat when `scopes` lacks the service's admin
 * scope, checking that the caller has the scope and role an operation
 * needs, showing the ID of a tenant that has no name, and keeping
 * from a chat model the names that `TenantNames` says it mustn't get.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * @spec(partly: "framework-runtime:requirements.auth.caller-from-token")
 * @spec(partly: "framework-runtime:requirements.auth.refused-before-body")
 * @spec(partly: "framework-runtime:requirements.auth.scope-by-effect")
 * @spec(partly: "framework-runtime:requirements.memberships.named-groups")
 * @spec(partly: "framework-runtime:requirements.memberships.owner-reaches-membership-service")
 * @spec(partly: "framework-runtime:requirements.deploy.script-keys")
 */
export interface TokenCheck {
  /**
   * The caller a request's headers speak for. The tenant is the one
   * the `Tenant-Id` header names, or else the token's default, or
   * else the only one the token lists, unless another was left out
   * for being listed twice in different case.
   *
   * A header whose value isn't an ID, an empty one or one sent twice
   * included, is `badInput`. A tenant the token doesn't list is
   * `notAllowed`. When no tenant is named and none can be picked as
   * above, the result is `tenantNotNamed`.
   *
   * @throws {IssuerKeysUnavailableError} (by rejecting) When it can't
   * tell whether the token is good.
   */
  authenticate(headers: RequestHeaders): Promise<AuthenticateResult>;
  /**
   * The same check, for a request that names its tenant outside the
   * headers, such as in an MCP tool call's argument. The caller is in
   * `tenantId`, which takes the same form as the header's value.
   *
   * A `tenantId` or a `Tenant-Id` header in the wrong form is
   * `badInput`, and so is a header that names another tenant than
   * `tenantId`. A tenant the token doesn't list is `notAllowed`. The
   * result is never `tenantNotNamed`.
   *
   * It is for whoever holds the request's headers. Code that only
   * learns which tenant is named, such as a surface, never gets the
   * headers or this check. It gets a function, made for the one
   * request, that takes `tenantId` and nothing else, gives back the
   * caller or the refusal and nothing else of the result, and stops
   * working when the request ends. Making it is the caller's job.
   *
   * @throws {IssuerKeysUnavailableError} (by rejecting) When it can't
   * tell whether the token is good.
   */
  authenticateInTenant(
    headers: RequestHeaders,
    tenantId: string,
  ): Promise<AuthenticateResult>;
  /**
   * The `issuer` of each of the settings' `trustedIssuers`, in their
   * order: where a person or a client can get a token. Those of
   * `fixedCallerIssuers` aren't in it, because nobody can sign in
   * there.
   */
  readonly trustedIssuers: readonly string[];
}

/**
 * The service can't tell whether a token is good. The caller may
 * retry and shouldn't log in again, so it's an internal error and
 * never `unauthenticated`. The token names a trusted issuer, and one
 * of these holds:
 *
 * - The issuer's keys can't be fetched, and there are none less than
 *   10 minutes old.
 * - The token names a key that isn't among the last ones fetched, and
 *   they can't be fetched again now: the issuer can't be reached, or
 *   the last fetch was under 30 seconds ago, so the key may be new.
 *
 * A key that is missing from keys fetched for that very call is not
 * new, and the token is refused as `unauthenticated`.
 *
 * The message names the issuer's key address and nothing from the
 * token.
 *
 * Leaves to the surfaces answering it as an internal error, in their
 * own form.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 */
export declare class IssuerKeysUnavailableError extends Error {
  readonly name: 'IssuerKeysUnavailableError';
}

/** Where `callerOrRefusal` logs. */
export interface FailureLogger {
  error(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

/** A check that failed, already logged. Answer an internal error. */
export interface CheckFailed {
  readonly ok: false;
  readonly outcome: 'internal';
}

/**
 * Runs one check and gives its result, with a check that throws
 * turned into `internal`. Never rejects because the check did.
 *
 * A caller or a refusal comes back as it is and isn't logged: an
 * `Authenticated`, a `TenantNotNamed` or a `Refused` with every field
 * its type requires, and with a list wherever the type has one.
 * `tenantNames` is optional and isn't looked at. A check
 * that throws, or gives something that is neither, is logged with
 * `context` among the details: at `error`, except
 * `IssuerKeysUnavailableError`, which anyone can cause with a forged
 * token. That one is logged at `warn`, at most once every 30 seconds
 * in the process, and each such line's details have a `suppressed`
 * count of the ones left out since the line before.
 * No token is ever logged: anything in the form of a signed JWT, and
 * the value after the word `Bearer`, is taken out of all the text in
 * the line, `context` and the names of its fields included. White
 * space, quotes, `:`, `=`, `+` and percent-encoded characters may
 * stand between `Bearer` and its value, and the value ends at white
 * space, a quote or a comma.
 * Where the name of a field in `context` ends in `Bearer`, in any
 * case, and the field holds text, that text counts as following the
 * word.
 * In `context`, strings, numbers, bigints, booleans, `null`,
 * `undefined`, arrays and plain objects are logged, at most five
 * levels deep, and an error by its name, message, stack and causes.
 * Anything else, such as a `Headers` or a `URL`, is logged only as
 * its `typeof`. Other secrets, such as a cookie, aren't recognised:
 * keep them out of `context`.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 */
export declare function callerOrRefusal(
  check: () => Promise<AuthenticateResult>,
  logger: FailureLogger,
  context?: Record<string, unknown>,
): Promise<AuthenticateResult | CheckFailed>;

/** What `startLocalIssuer` takes. */
export interface LocalIssuerOptions {
  /** Has to be exactly `development` or `test`. */
  readonly mode: string;
  /** The port to listen on. Default: any free one. */
  readonly port?: number;
}

/** What a token from the local issuer says. */
export interface LocalTokenRequest {
  readonly audience: string | readonly string[];
  readonly userId: WireId;
  /** Each tenant's role names. */
  readonly tenants: {
    readonly [tenantId: WireId]: readonly string[];
  };
  /** Default: the token marks none. */
  readonly defaultTenant?: WireId;
  /** Tenants' names. Default: the token has no names claim. */
  readonly tenantNames?: { readonly [tenantId: WireId]: string };
  /** Default: none. */
  readonly scopes?: readonly string[];
  /** Seconds until it expires, or negative if past. Default: 300. */
  readonly expiresIn?: number;
  /**
   * Claims to add or replace by their full names, applied last, for
   * making a token that should be refused. `undefined` leaves the
   * claim out. Default: none.
   */
  readonly claims?: Readonly<Record<string, unknown>>;
}

/** A running local issuer. */
export interface LocalIssuer {
  /**
   * Its entry for a token check's `trustedIssuers`. The token check
   * accepts it only in development and test mode, since it is http.
   * Its `claims` is the Auth0 mapping, with a namespace of its own.
   */
  readonly trustedIssuer: TrustedIssuer;
  /**
   * A token signed with the current key, which carries `iat` as well
   * as `exp`. Its claims go unchecked.
   */
  issueToken(request: LocalTokenRequest): Promise<string>;
  /**
   * Makes a new key, publishes it and signs with it from then on. The
   * old key stays published unless `retire` is true. Default: false.
   */
  rotateKey(options?: { readonly retire?: boolean }): Promise<void>;
  /** Stops listening. */
  close(): Promise<void>;
}

/**
 * Starts a token issuer for development and tests, which publishes
 * its keys over http on `127.0.0.1` as a real issuer does over https.
 * It makes its signing key afresh each time it starts, with a new key
 * ID, and never stores it. A token check that has already fetched its
 * keys may accept its tokens for up to 10 minutes after it closes or
 * restarts, and no longer. The environment is never read.
 *
 * Imported from `jwt-tenant-auth/local-issuer`, and so are
 * `LocalIssuer`, `LocalIssuerOptions` and `LocalTokenRequest`.
 * Everything else is imported from `jwt-tenant-auth`, which never
 * loads this.
 *
 * @throws {Error} (by rejecting) When `mode` isn't exactly
 * `development` or `test`, or the port can't be listened on.
 *
 * Only the issuer: `createTokenCheck` is what refuses it in
 * production mode.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 */
export declare function startLocalIssuer(
  options: LocalIssuerOptions,
): Promise<LocalIssuer>;
