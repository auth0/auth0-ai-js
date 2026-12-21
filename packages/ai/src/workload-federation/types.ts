/**
 * Returns the token the platform issued for this workload (GitHub Actions, AWS, GCP, ...).
 *
 * The platform token must be minted for `tokenAudience`, which is `https://<domain>/`.
 * It is called once per exchange attempt, so it should return a new token each time.
 */
export type SubjectTokenProvider = (params: {
  tokenAudience: string;
}) => string | Promise<string>;

export type WorkloadFederationParams = {
  /**
   * Returns the platform token. Sync or async.
   */
  subjectTokenProvider: SubjectTokenProvider;

  /**
   * The Auth0 domain, or a custom domain. Defaults to `AUTH0_DOMAIN`.
   */
  domain?: string;

  /**
   * The client ID of the Workload Federation client. Defaults to `AUTH0_CLIENT_ID`.
   */
  clientId?: string;

  /**
   * Seconds before expiry at which a cached token is no longer returned. Defaults to 60.
   */
  expiryBuffer?: number;

  /**
   * Seconds before a token request is abandoned. Defaults to 5.
   */
  timeout?: number;

  /**
   * A `fetch` compatible function used for the token request. Defaults to the global `fetch`.
   */
  httpClient?: typeof fetch;
};

export type GetAccessTokenParams = {
  /**
   * The identifier of the API the access token is for.
   */
  audience: string;

  /**
   * Skip the cached token and exchange again. Joins an exchange already in flight.
   */
  forceRefresh?: boolean;
};

export type WorkloadFederationToken = {
  accessToken: string;
  tokenType: string;
  /**
   * When the access token expires, in Unix seconds.
   */
  expiresAt: number;
};
