import { MemoryStore, SubStore } from "../stores/index.js";
import {
  GetAccessTokenParams,
  SubjectTokenProvider,
  WorkloadFederationParams,
  WorkloadFederationToken,
} from "./types.js";
import { WorkloadFederationError } from "./WorkloadFederationError.js";

const CLIENT_ASSERTION_TYPE =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const MAX_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = 500;
const MAX_RETRY_AFTER_MS = 10_000;

/**
 * The outcome of one exchange attempt. `retryAfterMs` is set when the failure
 * is temporary and the attempt can be repeated after that wait.
 */
type AttemptResult =
  | { ok: true; token: WorkloadFederationToken }
  | { ok: false; error: WorkloadFederationError; retryAfterMs?: number };

/**
 * Exchanges a platform issued token (GitHub Actions, AWS, GCP, ...) for an Auth0 access token,
 * with no client secret.
 *
 * Create it once and share it. Tokens are cached in memory on the instance.
 *
 * @example
 * ```ts
 * const wf = new WorkloadFederation({
 *   subjectTokenProvider: ({ tokenAudience }) => getMyPlatformToken(tokenAudience),
 * });
 *
 * const { accessToken } = await wf.getAccessToken({ audience: "https://api.example.com" });
 * ```
 */
export class WorkloadFederation {
  private readonly subjectTokenProvider: SubjectTokenProvider;
  private readonly domain: string;
  private readonly clientId: string;
  private readonly expiryBufferMs: number;
  private readonly timeoutMs: number;
  private readonly httpClient: typeof fetch;
  private readonly usesBuiltInHttpClient: boolean;
  private readonly cache: SubStore<WorkloadFederationToken>;
  private readonly inFlight = new Map<
    string,
    Promise<WorkloadFederationToken>
  >();

  constructor(params: WorkloadFederationParams) {
    if (typeof params?.subjectTokenProvider !== "function") {
      throw new WorkloadFederationError(
        "CONFIG_MISSING",
        "subjectTokenProvider is required and must be a function.",
      );
    }

    // Never reads AUTH0_CLIENT_SECRET: this client has no secret.
    const domain = normalizeDomain(params.domain ?? process.env.AUTH0_DOMAIN);
    const clientId = (params.clientId ?? process.env.AUTH0_CLIENT_ID)?.trim();

    if (!domain) {
      throw new WorkloadFederationError(
        "CONFIG_MISSING",
        "The Auth0 domain is missing. Pass domain or set AUTH0_DOMAIN.",
      );
    }
    // The domain builds the token URL and the platform token's audience, so a scheme or a path
    // left in it fails later with an error that does not point at the domain.
    if (/[\s/\\?#@]/.test(domain)) {
      throw new TypeError(
        `domain must be a host name such as example.us.auth0.com, without a scheme or a path. Got ${JSON.stringify(domain)}.`,
      );
    }
    if (!clientId) {
      throw new WorkloadFederationError(
        "CONFIG_MISSING",
        "The Auth0 client ID is missing. Pass clientId or set AUTH0_CLIENT_ID.",
      );
    }

    const expiryBuffer = params.expiryBuffer ?? 60;
    const timeout = params.timeout ?? 5;

    if (!Number.isFinite(expiryBuffer) || expiryBuffer < 0) {
      throw new RangeError(
        "expiryBuffer must be a number of seconds, zero or more.",
      );
    }
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new RangeError("timeout must be a number of seconds above zero.");
    }

    this.subjectTokenProvider = params.subjectTokenProvider;
    this.domain = domain;
    this.clientId = clientId;
    this.expiryBufferMs = expiryBuffer * 1000;
    // AbortSignal.timeout takes whole milliseconds, and 2.01 * 1000 is 2009.9999999999998.
    this.timeoutMs = Math.ceil(timeout * 1000);
    this.httpClient =
      params.httpClient ?? ((input, init) => fetch(input, init));
    this.usesBuiltInHttpClient = !params.httpClient;
    this.cache = new SubStore<WorkloadFederationToken>(new MemoryStore(), {
      baseNamespace: [
        "AUTH0_AI_WORKLOAD_FEDERATION",
        this.domain,
        this.clientId,
      ],
    });
  }

  /**
   * The audience the platform token must be minted for.
   */
  private get tokenAudience() {
    return `https://${this.domain}/`;
  }

  private get tokenUrl() {
    return `https://${this.domain}/oauth/token`;
  }

  /**
   * Returns a cached access token for the audience, or exchanges a new platform token for one.
   *
   * Safe to call before every API call. Concurrent calls for the same audience share one exchange.
   *
   * @throws {WorkloadFederationError} When the exchange fails.
   */
  async getAccessToken({
    audience,
    forceRefresh = false,
  }: GetAccessTokenParams): Promise<WorkloadFederationToken> {
    if (typeof audience !== "string" || audience.trim() === "") {
      throw new TypeError("audience must be a non-empty string.");
    }
    audience = audience.trim();

    const pending = this.inFlight.get(audience);
    if (pending) {
      return pending;
    }

    if (!forceRefresh) {
      const cached = await this.cache.get([], audience);
      if (cached) {
        return cached;
      }
    }

    // Another caller may have started an exchange while the cache was read.
    return this.inFlight.get(audience) ?? this.startExchange(audience);
  }

  private startExchange(audience: string) {
    const exchange = this.exchange(audience).finally(() => {
      this.inFlight.delete(audience);
    });
    this.inFlight.set(audience, exchange);
    return exchange;
  }

  private async exchange(audience: string): Promise<WorkloadFederationToken> {
    for (let attempt = 1; ; attempt++) {
      const result = await this.attemptExchange(audience);

      if (result.ok) {
        const ttlMs =
          result.token.expiresAt * 1000 - this.expiryBufferMs - Date.now();
        if (ttlMs > 0) {
          await this.cache.put([], audience, result.token, {
            expiresIn: ttlMs,
          });
        }
        return result.token;
      }

      if (result.retryAfterMs === undefined || attempt === MAX_ATTEMPTS) {
        throw result.error;
      }

      await new Promise((resolve) => setTimeout(resolve, result.retryAfterMs));
    }
  }

  private async attemptExchange(audience: string): Promise<AttemptResult> {
    // Every attempt asks for a new platform token. It is never stored.
    const subjectToken = await this.getSubjectToken();
    const startedAt = Date.now();

    let status: number;
    let retryAfter: string | null;
    let text: string;

    // Called without the instance as `this`: a plain `fetch` passed as httpClient throws
    // "Illegal invocation" in browsers and Workers when `this` is another object.
    const send = this.httpClient;

    try {
      const res = await send(this.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: this.clientId,
          audience,
          client_assertion: subjectToken,
          client_assertion_type: CLIENT_ASSERTION_TYPE,
        }).toString(),
        // A followed 307 or 308 sends the body, and the platform token in it, to the new location.
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = res.status;
      retryAfter = res.headers.get("retry-after");
      text = await res.text();
    } catch (err) {
      return {
        ok: false,
        error: this.transportError(err),
        retryAfterMs: RETRY_BACKOFF_MS,
      };
    }

    const body = parseJson(text);
    const serverText = redact(describeServerError(body), subjectToken);

    if (status >= 200 && status < 300) {
      return this.parseTokenResponse(body, startedAt);
    }

    if (status === 401) {
      return {
        ok: false,
        error: new WorkloadFederationError(
          "INVALID_CLIENT",
          `Auth0 rejected the workload token (invalid_client). The reason is in your tenant logs. Look for log type "feccft" and read details.client_authentication_error. Check the issuer, the client's rules, and the token audience, which must be ${this.tokenAudience}.`,
        ),
      };
    }

    // Only access_denied means a missing grant or API. Any other 403, such as unauthorized_client
    // or one from a proxy, is UNEXPECTED_RESPONSE so the hint below does not point the wrong way.
    if (status === 403 && serverErrorCode(body) === "access_denied") {
      return {
        ok: false,
        error: new WorkloadFederationError(
          "ACCESS_DENIED",
          `Auth0 refused the token request (${serverText ?? "access_denied"}). Check that the client has a grant for the API and that the API identifier is registered.`,
        ),
      };
    }

    if (status === 429 || status >= 500) {
      const retryAfterMs = parseRetryAfter(retryAfter) ?? RETRY_BACKOFF_MS;

      // A long Retry-After is not waited for: RATE_LIMITED is raised right away, for a 5xx too.
      if (retryAfterMs > MAX_RETRY_AFTER_MS) {
        return {
          ok: false,
          error: new WorkloadFederationError(
            "RATE_LIMITED",
            `Auth0 asked to retry the token request after ${Math.ceil(retryAfterMs / 1000)}s (status ${status}), which is longer than the SDK waits.`,
          ),
        };
      }

      const error =
        status === 429
          ? new WorkloadFederationError(
              "RATE_LIMITED",
              "Auth0 rate limited the token request (429).",
            )
          : new WorkloadFederationError(
              "NETWORK",
              `Auth0 answered the token request with status ${status}.`,
            );
      return { ok: false, error, retryAfterMs };
    }

    return {
      ok: false,
      error: new WorkloadFederationError(
        "UNEXPECTED_RESPONSE",
        serverText
          ? `Auth0 answered the token request with status ${status} (${serverText}).`
          : `Auth0 answered the token request with status ${status}.`,
      ),
    };
  }

  private async getSubjectToken(): Promise<string> {
    let token: unknown;
    try {
      token = await this.subjectTokenProvider({
        tokenAudience: this.tokenAudience,
      });
    } catch (err) {
      throw new WorkloadFederationError(
        "PROVIDER_FAILED",
        `subjectTokenProvider failed: ${errorName(err)}.`,
        { cause: err },
      );
    }

    if (typeof token !== "string" || token.trim() === "") {
      throw new WorkloadFederationError(
        "PROVIDER_FAILED",
        "subjectTokenProvider must return a non-empty string.",
      );
    }

    return token;
  }

  private transportError(err: unknown) {
    const message =
      errorName(err) === "TimeoutError"
        ? `The token request to ${this.tokenUrl} timed out after ${this.timeoutMs / 1000}s.`
        : `The token request to ${this.tokenUrl} failed: ${errorName(err)}.`;

    // A custom client's error can echo the request form, which holds the platform token.
    return this.usesBuiltInHttpClient
      ? new WorkloadFederationError("NETWORK", message, { cause: err })
      : new WorkloadFederationError("NETWORK", message);
  }

  private parseTokenResponse(body: unknown, startedAt: number): AttemptResult {
    if (body === undefined) {
      return {
        ok: false,
        error: new WorkloadFederationError(
          "UNEXPECTED_RESPONSE",
          "The token response is not valid JSON.",
        ),
      };
    }

    const { access_token, token_type, expires_in } = body as Record<
      string,
      unknown
    >;

    if (
      typeof access_token !== "string" ||
      access_token === "" ||
      typeof expires_in !== "number" ||
      !Number.isFinite(expires_in) ||
      expires_in <= 0
    ) {
      return {
        ok: false,
        error: new WorkloadFederationError(
          "UNEXPECTED_RESPONSE",
          "The token response has no access_token or a valid expires_in.",
        ),
      };
    }

    return {
      ok: true,
      token: {
        accessToken: access_token,
        tokenType: typeof token_type === "string" ? token_type : "Bearer",
        expiresAt: Math.floor(startedAt / 1000) + expires_in,
      },
    };
  }
}

/**
 * The domain without surrounding whitespace, a leading `https://` or a trailing `/`,
 * which are common in environment variables and CI secrets.
 */
// Lowercased because host names are case-insensitive, but Auth0 compares the platform
// token's `aud` exactly, so `https://Example.auth0.com/` would be rejected.
function normalizeDomain(value: string | undefined) {
  return value
    ?.trim()
    .replace(/^https:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function parseJson(text: string): unknown {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `error: error_description` from an Auth0 error body, if it has either.
 */
function describeServerError(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const { error, error_description } = body as Record<string, unknown>;
  const parts = [error, error_description].filter(
    (part): part is string => typeof part === "string" && part !== "",
  );
  return parts.length > 0 ? parts.join(": ") : undefined;
}

/**
 * The `error` field of an Auth0 error body, if it has one.
 */
function serverErrorCode(body: unknown): unknown {
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>).error
    : undefined;
}

function redact(text: string | undefined, subjectToken: string) {
  return text?.split(subjectToken).join("[redacted]");
}

/**
 * Seconds or an HTTP date, as milliseconds to wait.
 */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function errorName(err: unknown) {
  return err instanceof Error ? err.name : typeof err;
}
