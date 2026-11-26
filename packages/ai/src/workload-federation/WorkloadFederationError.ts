export type WorkloadFederationErrorCode =
  /** No provider, domain or clientId. */
  | "CONFIG_MISSING"
  /** The subjectTokenProvider threw or returned an empty value. */
  | "PROVIDER_FAILED"
  /** Auth0 answered 401 invalid_client. The reason is only in the tenant logs. */
  | "INVALID_CLIENT"
  /** Auth0 answered 403 access_denied: no grant for the API, or the API is not registered. */
  | "ACCESS_DENIED"
  /** Auth0 could not be reached, timed out, or answered 5xx after the retry. */
  | "NETWORK"
  /** Auth0 answered 429 after the retry, or asked to wait longer than the SDK allows. */
  | "RATE_LIMITED"
  /** Anything else. */
  | "UNEXPECTED_RESPONSE";

/**
 * Raised for every Workload Federation failure. Branch on `code`, not on the message.
 *
 * The platform token is never part of the message or the cause.
 */
export class WorkloadFederationError extends Error {
  readonly code: WorkloadFederationErrorCode;
  readonly cause?: unknown;

  constructor(
    code: WorkloadFederationErrorCode,
    message: string,
    options: { cause?: unknown } = {},
  ) {
    super(message);
    this.name = WorkloadFederationError.name;
    this.code = code;
    if ("cause" in options) {
      this.cause = options.cause;
    }
  }
}
