import type {
  ApiClient,
  ApiClientOptions,
  IndexedTokenStore,
  OnBehalfOfTokenResult,
  ScopeMatching as CoreScopeMatching,
  TokenSet,
  TokenStore,
} from '@auth0/auth0-api-js';

/**
 * How a cached On Behalf Of token is matched against a request. Same type as the
 * core package uses; `'non_strict'` requires an {@link IndexedTokenStore}.
 */
export type ScopeMatching = CoreScopeMatching;

/**
 * Organization enforcement applied when an access token is verified. Derived from
 * the core client options so the two cannot drift apart.
 *
 * - `'allow'`: no organization check.
 * - `'required'`: the token must carry an `org_id` claim, and when
 *   {@link McpClientOptions.organizationId} is set the claim must be in that list.
 */
export type OrganizationPolicy = NonNullable<ApiClientOptions['organizationPolicy']>;

/**
 * The identity of the caller, resolved from a verified access token.
 * It holds no credential and is safe to log.
 */
export interface Principal {
  /** The `sub` claim: the user or client the token was issued for. Never blank. */
  readonly sub: string;
  /** Token expiry as epoch seconds (the `exp` claim). */
  readonly expiresAt: number;
  /** Scopes parsed from the space-delimited `scope` claim. Empty when the claim is absent. */
  readonly scopes: readonly string[];
  /**
   * RBAC permissions from the `permissions` claim. `null` when the claim is absent,
   * meaning permissions are unknown. An empty array means the caller has none.
   */
  readonly permissions: readonly string[] | null;
  /**
   * The OAuth client the token was issued to. Taken from the `azp` claim (what
   * Auth0 access tokens carry), falling back to `client_id`. `null` when neither is present,
   * unless {@link McpClientOptions.requireClientId} is set, in which case such a token is
   * rejected before a principal is built.
   */
  readonly clientId: string | null;
  /** The `org_id` claim. `null` when the token was not issued in an organization context. */
  readonly orgId: string | null;
}

/** Options for exchanging the caller's token for a token to a downstream API. */
export interface OnBehalfOfOptions {
  /** Identifier of the downstream API the new token is for. */
  audience: string;
  /**
   * Space-separated scopes to request. Optional. When you leave it out, the exchange asks
   * for no scope, and Auth0 issues a token with no scope (the response has no `scope` field;
   * unlike a client credentials request, the exchange does not fall back to the scopes of the
   * client grant). Nothing is checked against the grant, so a downstream API that requires a
   * scope refuses that token: pass the scopes your tool needs. When you pass it, the call
   * fails with `DownscopedTokenError` unless every requested scope was granted.
   */
  scope?: string;
}

/** Options for obtaining a token for the server itself, with no caller involved. */
export interface ClientCredentialsOptions {
  /** Identifier of the API the token is for. */
  audience: string;
  /**
   * Space-separated scopes to request. Optional. When you leave it out, the grant asks for no
   * particular scope and the authorization server issues whatever it grants by default for
   * this client and audience. Nothing is then checked against the grant; read `grantedScopes`
   * on the result if the tool depends on a scope. When you pass it, the call fails with a
   * generic server error (its `cause` is a `DownscopedTokenError`) unless every
   * requested scope was granted.
   */
  scope?: string;
}

/** Options for obtaining a token for a third-party service through a connection (Token Vault). */
export interface TokenForConnectionOptions {
  /** Name of the connection that holds the caller's linked account. */
  connection: string;
  /** Optional hint that selects among several linked accounts. */
  loginHint?: string;
}

/**
 * Result of a client credentials grant: the core token set plus the normalized
 * list of scopes that were granted.
 */
export interface ClientCredentialsTokenResult extends TokenSet {
  /**
   * The granted scopes, deduplicated and sorted. When the server returned no
   * `scope` field this holds the normalized requested scopes (RFC 6749 section
   * 5.1). An empty `scope` string means nothing was granted and this is empty.
   */
  grantedScopes: string[];
}

/** Result of a connection token request. Tracks the core client's return type. */
export type ConnectionTokenResult = Awaited<ReturnType<ApiClient['getAccessTokenForConnection']>>;

/**
 * A client bound to a single verified request. Tool code receives this instead of
 * the shared client so it always acts for the caller who made the request.
 *
 * The verified access token is closed over by the implementation and is never
 * exposed through this interface, so tool code cannot forward or log it by accident.
 * On the MCP SDK adapter `ctx.http.authInfo.token` is intentionally an empty string, so tools
 * call downstream APIs through this client. The SDK still exposes the original request,
 * including the Authorization header, as `ctx.http.req`; tool code must not log or
 * forward it.
 *
 * Every method rejects a token that is already expired or expires within 5 seconds, so tool
 * code never receives one it cannot use. All three token methods are cached through the
 * `tokenStore` option, and without a store each call makes one token request. Client
 * credentials and connection tokens are not cached when the client was built with your own
 * `apiClient`. The cache is automatic for both, and each can be switched off for the whole client with `cacheClientCredentials` and `cacheConnectionTokens`: there is no per-call option.
 */
export interface RequestScopedMcpClient {
  /** Exchanges the caller's token for a token to a downstream API. */
  getTokenOnBehalfOf(options: OnBehalfOfOptions): Promise<OnBehalfOfTokenResult>;
  /** Obtains a token for this server using its own client credentials. Cached in `tokenStore`, shared by all callers. */
  getClientCredentialsToken(options: ClientCredentialsOptions): Promise<ClientCredentialsTokenResult>;
  /** Obtains a token for a third-party service linked to the caller through a connection. Cached in `tokenStore`, per caller. */
  getTokenForConnection(options: TokenForConnectionOptions): Promise<ConnectionTokenResult>;
  /** Returns the identity of the caller this client is bound to. */
  getPrincipal(): Principal;
}

/** Everything a tool handler needs to know about the request it is serving. */
export interface RequestContext {
  /** The authenticated caller. */
  readonly principal: Principal;
  /** A client bound to this caller's verified token. */
  readonly mcpClient: RequestScopedMcpClient;
}

/** Options for creating an MCP client. */
export interface McpClientOptions {
  /** The Auth0 tenant domain, for example `example.auth0.com`. */
  domain: string;
  /** Identifier of this MCP server as an API. Access tokens must be issued for it. */
  audience: string;
  /** Client id of the application used for token exchanges. */
  clientId?: string;
  /** Client secret of the application used for token exchanges. */
  clientSecret?: string;
  /**
   * Cache for On Behalf Of, client credentials and Token Vault tokens. Omit it to request a
   * token on every call. The two last kinds are cached automatically whenever a store is set,
   * under their own key prefixes, unless you turn a kind off with `cacheClientCredentials` or
   * `cacheConnectionTokens`, and not when you pass your own `apiClient`. Token Vault
   * entries are your users' provider tokens and client credentials entries are this server's
   * own token, so wrap a shared store with `createEncryptedTokenStore`. Must be an
   * {@link IndexedTokenStore} when `scopeMatching` is `'non_strict'`: `createMcpClient`
   * throws `InvalidConfigurationError` at construction otherwise. That check is skipped
   * when you pass your own `apiClient`, because its matching mode cannot be read; the
   * core client then throws on the first token request.
   */
  tokenStore?: TokenStore | IndexedTokenStore;
  /**
   * Whether client credentials tokens are cached in `tokenStore`. Set it to `false` to keep
   * this server's own token out of the store. Has no effect without a `tokenStore`.
   * @defaultValue `true`
   */
  cacheClientCredentials?: boolean;
  /**
   * Whether Token Vault (connection) tokens are cached in `tokenStore`. Set it to `false` to
   * keep your users' provider tokens out of the store. Has no effect without a `tokenStore`.
   * @defaultValue `true`
   */
  cacheConnectionTokens?: boolean;
  /**
   * How a cached token is matched against a request. `'non_strict'` needs an
   * indexed `tokenStore`; see {@link McpClientOptions.tokenStore}.
   * @defaultValue `'strict'`
   */
  scopeMatching?: ScopeMatching;
  /**
   * Reject an access token that carries neither an `azp` nor a `client_id` claim, with
   * `UnauthenticatedError` (401). Auth0 access tokens carry `azp`, so this only matters for
   * tokens that come from elsewhere. It is off by default because a token without any client
   * identity is valid for some machine callers; with it off, `Principal.clientId` is `null`
   * for such a token. It is a setting of this package, not of the core client, so it can be
   * combined with `apiClient`.
   * @defaultValue `false`
   */
  requireClientId?: boolean;
  /**
   * Organization enforcement applied at ingress.
   * @defaultValue `'allow'`
   */
  organizationPolicy?: OrganizationPolicy;
  /**
   * Organization ids accepted when `organizationPolicy` is `'required'`. These are
   * `org_...` identifiers, not organization names. Setting it with any other
   * policy (including the default) makes the core client throw
   * `InvalidConfigurationError` when it is created.
   */
  organizationId?: string | string[];
  /**
   * DPoP settings forwarded to the core client. Configure this to accept
   * DPoP-bound access tokens at ingress.
   */
  dpop?: ApiClientOptions['dpop'];
  /**
   * Upper limit, in milliseconds, for each outbound HTTP request the core client makes:
   * the token exchange, discovery and JWKS fetches. The limit covers the response body
   * as well as the headers. A request that exceeds it is aborted. A stalled token exchange
   * fails as a server error (the handler answers 500), never as an authentication
   * challenge; nothing is cached, concurrent callers that shared the exchange all fail, and
   * the next call starts a new one. A stalled discovery or JWKS fetch surfaces from core as
   * a token verification failure, so at ingress it currently answers 401 `invalid_token`,
   * not 500. A JWKS fetch also stops after 5 seconds at most, because the JWT library caps
   * it there, so a value above `5000` does not lengthen it (a smaller value shortens it).
   * Must be a finite number greater than 0 and at most 2147483647, otherwise
   * `createMcpClient` throws `InvalidConfigurationError`.
   * @defaultValue `10000`
   */
  requestTimeoutMs?: number;
  /**
   * The identity this client reports to Auth0 in the `Auth0-Client` header of its token,
   * discovery and JWKS requests: the package name and version. The header carries no tenant, token or user data.
   * It is on by default. Leave this unset unless you need to opt out with
   * `{ enabled: false }`, which sends no header, or to report your own `{ name, version }`.
   * Combining it with `apiClient` makes `createMcpClient` throw `InvalidConfigurationError`:
   * set it on the client you pass in.
   * @defaultValue `{ name: '@auth0/ai-mcp', version: <installed version> }` (`@auth0/ai-fastmcp`
   * for clients that package creates)
   */
  telemetry?: ApiClientOptions['telemetry'];
  /**
   * A pre-built core client, used as is. Combining it with `clientId`, `clientSecret`,
   * `scopeMatching`, `organizationPolicy`, `organizationId`, `dpop`, `requestTimeoutMs` or `telemetry` makes
   * `createMcpClient` throw `InvalidConfigurationError`, so no setting is silently
   * ignored: configure those on the client you pass in. `tokenStore` is still honoured
   * for On Behalf Of because it is supplied per call. Client credentials and Token Vault tokens
   * are then not cached, because their keys need the client id, which this package cannot read
   * from the client you pass in. The client is not exposed on the returned
   * `McpClient`.
   */
  apiClient?: ApiClient;
}
