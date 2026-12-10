import { afterEach, beforeEach, describe, expect, it, Mock, vi } from "vitest";

import {
  WorkloadFederation,
  WorkloadFederationError,
  WorkloadFederationParams,
} from "../src/workload-federation";

const DOMAIN = "example.us.auth0.com";
const CLIENT_ID = "wf-client";
const AUDIENCE = "https://api.example.com";
const PLATFORM_TOKEN = "eyJhbGciOiJSUzI1NiJ9.platform-token.signature";

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function tokenResponse(accessToken = "access-token", expiresIn = 3600) {
  return jsonResponse(200, {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
  });
}

/**
 * A promise the test settles by hand, to keep a token request running while other calls come in.
 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

async function getError(
  promise: Promise<unknown>,
): Promise<WorkloadFederationError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(WorkloadFederationError);
    return err as WorkloadFederationError;
  }
  throw new Error("Expected the promise to reject");
}

describe("WorkloadFederation", () => {
  let provider: Mock;
  let httpClient: Mock;

  const create = (params: Partial<WorkloadFederationParams> = {}) =>
    new WorkloadFederation({
      subjectTokenProvider: provider,
      domain: DOMAIN,
      clientId: CLIENT_ID,
      httpClient,
      ...params,
    });

  const sentForm = (call = 0) =>
    new URLSearchParams(httpClient.mock.calls[call][1].body as string);

  beforeEach(() => {
    provider = vi.fn().mockResolvedValue(PLATFORM_TOKEN);
    httpClient = vi.fn().mockImplementation(async () => tokenResponse());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("constructor", () => {
    it("throws CONFIG_MISSING without a provider", () => {
      expect(() => create({ subjectTokenProvider: undefined as any })).toThrow(
        expect.objectContaining({ code: "CONFIG_MISSING" }),
      );
    });

    it("throws CONFIG_MISSING without a domain", () => {
      vi.stubEnv("AUTH0_DOMAIN", "");
      expect(() => create({ domain: undefined })).toThrow(
        expect.objectContaining({
          code: "CONFIG_MISSING",
          message: expect.stringContaining("AUTH0_DOMAIN"),
        }),
      );
    });

    it("throws CONFIG_MISSING without a client ID", () => {
      vi.stubEnv("AUTH0_CLIENT_ID", "");
      expect(() => create({ clientId: undefined })).toThrow(
        expect.objectContaining({
          code: "CONFIG_MISSING",
          message: expect.stringContaining("AUTH0_CLIENT_ID"),
        }),
      );
    });

    it("reads the domain and client ID from the environment", async () => {
      vi.stubEnv("AUTH0_DOMAIN", "env.auth0.com");
      vi.stubEnv("AUTH0_CLIENT_ID", "env-client");
      const wf = create({ domain: undefined, clientId: undefined });

      await wf.getAccessToken({ audience: AUDIENCE });

      expect(httpClient.mock.calls[0][0]).toBe(
        "https://env.auth0.com/oauth/token",
      );
      expect(sentForm().get("client_id")).toBe("env-client");
    });

    it.each([
      ["https://example.us.auth0.com"],
      ["HTTPS://example.us.auth0.com"],
      ["example.us.auth0.com/"],
      [" example.us.auth0.com\n"],
      ["https://example.us.auth0.com/ "],
      ["Example.US.Auth0.com"],
      ["HTTPS://EXAMPLE.US.AUTH0.COM/"],
    ])("accepts the domain %j and uses the bare host", async (domain) => {
      await create({ domain }).getAccessToken({ audience: AUDIENCE });

      expect(httpClient.mock.calls[0][0]).toBe(`https://${DOMAIN}/oauth/token`);
      expect(provider).toHaveBeenCalledWith({
        tokenAudience: `https://${DOMAIN}/`,
      });
    });

    it("cleans up AUTH0_DOMAIN and AUTH0_CLIENT_ID from the environment", async () => {
      vi.stubEnv("AUTH0_DOMAIN", `https://${DOMAIN}/\n`);
      vi.stubEnv("AUTH0_CLIENT_ID", ` ${CLIENT_ID}\n`);

      await create({ domain: undefined, clientId: undefined }).getAccessToken({
        audience: AUDIENCE,
      });

      expect(httpClient.mock.calls[0][0]).toBe(`https://${DOMAIN}/oauth/token`);
      expect(sentForm().get("client_id")).toBe(CLIENT_ID);
    });

    it.each([
      ["http://example.us.auth0.com"],
      ["example.us.auth0.com/oauth/token"],
      ["example .us.auth0.com"],
      ["user@example.us.auth0.com"],
    ])("throws a TypeError naming domain for %j", (domain) => {
      expect(() => create({ domain })).toThrow(
        expect.objectContaining({
          name: "TypeError",
          message: expect.stringContaining("domain must be a host name"),
        }),
      );
    });

    it("throws CONFIG_MISSING for a blank domain or client ID", () => {
      expect(() => create({ domain: "  " })).toThrow(
        expect.objectContaining({ code: "CONFIG_MISSING" }),
      );
      expect(() => create({ clientId: "\n" })).toThrow(
        expect.objectContaining({ code: "CONFIG_MISSING" }),
      );
    });

    it("never sends AUTH0_CLIENT_SECRET", async () => {
      vi.stubEnv("AUTH0_CLIENT_SECRET", "should-not-be-sent");

      await create().getAccessToken({ audience: AUDIENCE });

      expect(sentForm().has("client_secret")).toBe(false);
      expect(httpClient.mock.calls[0][1].body).not.toContain(
        "should-not-be-sent",
      );
    });

    it("rejects a negative expiryBuffer and a timeout of zero", () => {
      expect(() => create({ expiryBuffer: -1 })).toThrow(RangeError);
      expect(() => create({ timeout: 0 })).toThrow(RangeError);
    });
  });

  describe("getAccessToken", () => {
    it("exchanges the platform token and returns the access token", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

      const token = await create().getAccessToken({ audience: AUDIENCE });

      expect(token).toEqual({
        accessToken: "access-token",
        tokenType: "Bearer",
        expiresAt: Date.parse("2026-01-01T00:00:00Z") / 1000 + 3600,
      });
      expect(provider).toHaveBeenCalledWith({
        tokenAudience: `https://${DOMAIN}/`,
      });

      const [url, init] = httpClient.mock.calls[0];
      expect(url).toBe(`https://${DOMAIN}/oauth/token`);
      expect(init.method).toBe("POST");
      expect(init.headers["Content-Type"]).toBe(
        "application/x-www-form-urlencoded",
      );
      expect(sentForm().toString()).toBe(
        new URLSearchParams({
          grant_type: "client_credentials",
          client_id: CLIENT_ID,
          audience: AUDIENCE,
          client_assertion: PLATFORM_TOKEN,
          client_assertion_type:
            "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        }).toString(),
      );
    });

    it("accepts a sync provider", async () => {
      const token = await create({
        subjectTokenProvider: () => PLATFORM_TOKEN,
      }).getAccessToken({
        audience: AUDIENCE,
      });
      expect(token.accessToken).toBe("access-token");
    });

    it("throws a TypeError for a blank audience without calling the provider", async () => {
      await expect(create().getAccessToken({ audience: "  " })).rejects.toThrow(
        TypeError,
      );
      expect(provider).not.toHaveBeenCalled();
    });

    it("returns the cached token without calling the provider", async () => {
      const wf = create();

      const first = await wf.getAccessToken({ audience: AUDIENCE });
      const second = await wf.getAccessToken({ audience: AUDIENCE });

      expect(second).toEqual(first);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it("caches each audience separately", async () => {
      const wf = create();

      await wf.getAccessToken({ audience: AUDIENCE });
      await wf.getAccessToken({ audience: "https://other.example.com" });

      expect(httpClient).toHaveBeenCalledTimes(2);
    });

    it("exchanges again once the token is inside the expiry buffer", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const wf = create();

      await wf.getAccessToken({ audience: AUDIENCE });
      vi.setSystemTime(Date.now() + (3600 - 60) * 1000 - 1);
      await wf.getAccessToken({ audience: AUDIENCE });
      expect(httpClient).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 1);
      await wf.getAccessToken({ audience: AUDIENCE });
      expect(httpClient).toHaveBeenCalledTimes(2);
    });

    it("does not cache a token that lives no longer than the expiry buffer", async () => {
      httpClient.mockImplementation(async () => tokenResponse("short", 60));
      const wf = create();

      await wf.getAccessToken({ audience: AUDIENCE });
      await wf.getAccessToken({ audience: AUDIENCE });

      expect(httpClient).toHaveBeenCalledTimes(2);
    });

    it("skips the cache with forceRefresh", async () => {
      const wf = create();

      await wf.getAccessToken({ audience: AUDIENCE });
      await wf.getAccessToken({ audience: AUDIENCE, forceRefresh: true });

      expect(provider).toHaveBeenCalledTimes(2);
      expect(httpClient).toHaveBeenCalledTimes(2);
    });

    it("shares one exchange between concurrent callers", async () => {
      const wf = create();

      const tokens = await Promise.all(
        Array.from({ length: 5 }, () =>
          wf.getAccessToken({ audience: AUDIENCE }),
        ),
      );

      expect(new Set(tokens.map((t) => t.accessToken)).size).toBe(1);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it("joins an exchange in flight on forceRefresh", async () => {
      const wf = create();

      await Promise.all([
        wf.getAccessToken({ audience: AUDIENCE }),
        wf.getAccessToken({ audience: AUDIENCE, forceRefresh: true }),
      ]);

      expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it("joins a request that is already running on forceRefresh", async () => {
      const response = deferred<Response>();
      httpClient.mockImplementationOnce(() => response.promise);
      const wf = create();

      const first = wf.getAccessToken({ audience: AUDIENCE });
      await vi.waitFor(() => expect(httpClient).toHaveBeenCalledTimes(1));
      const second = wf.getAccessToken({
        audience: AUDIENCE,
        forceRefresh: true,
      });
      response.resolve(tokenResponse("shared-token"));

      expect((await first).accessToken).toBe("shared-token");
      expect((await second).accessToken).toBe("shared-token");
      expect(httpClient).toHaveBeenCalledTimes(1);
      expect(provider).toHaveBeenCalledTimes(1);
    });

    it("gives a call that arrives during a forceRefresh the new token, not the cached one", async () => {
      const wf = create();
      httpClient.mockImplementationOnce(async () => tokenResponse("old-token"));
      await wf.getAccessToken({ audience: AUDIENCE });

      const response = deferred<Response>();
      httpClient.mockImplementationOnce(() => response.promise);
      const refresh = wf.getAccessToken({
        audience: AUDIENCE,
        forceRefresh: true,
      });
      await vi.waitFor(() => expect(httpClient).toHaveBeenCalledTimes(2));

      // old-token is still cached and valid here.
      const during = wf.getAccessToken({ audience: AUDIENCE });
      response.resolve(tokenResponse("new-token"));

      expect((await refresh).accessToken).toBe("new-token");
      expect((await during).accessToken).toBe("new-token");
      expect(httpClient).toHaveBeenCalledTimes(2);
    });

    it("keeps concurrent calls for different audiences apart", async () => {
      httpClient.mockImplementation(async (_url: string, init: RequestInit) =>
        tokenResponse(
          `token-for-${new URLSearchParams(init.body as string).get("audience")}`,
        ),
      );
      const wf = create();

      const [orders, payments] = await Promise.all([
        wf.getAccessToken({ audience: "https://orders.example.com" }),
        wf.getAccessToken({ audience: "https://payments.example.com" }),
      ]);

      expect(orders.accessToken).toBe("token-for-https://orders.example.com");
      expect(payments.accessToken).toBe(
        "token-for-https://payments.example.com",
      );
      expect(httpClient).toHaveBeenCalledTimes(2);
    });

    it("does not cache a failure", async () => {
      httpClient.mockResolvedValueOnce(
        jsonResponse(401, { error: "invalid_client" }),
      );
      const wf = create();

      await getError(wf.getAccessToken({ audience: AUDIENCE }));
      const token = await wf.getAccessToken({ audience: AUDIENCE });

      expect(token.accessToken).toBe("access-token");
      expect(httpClient).toHaveBeenCalledTimes(2);
    });
  });

  describe("errors", () => {
    it("throws PROVIDER_FAILED with the cause when the provider throws", async () => {
      const cause = new Error("no OIDC token here");
      provider.mockRejectedValue(cause);

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("PROVIDER_FAILED");
      expect(err.cause).toBe(cause);
      expect(httpClient).not.toHaveBeenCalled();
    });

    it.each([[""], ["   "], [undefined], [42]])(
      "throws PROVIDER_FAILED when the provider returns %j",
      async (value) => {
        provider.mockResolvedValue(value);

        const err = await getError(
          create().getAccessToken({ audience: AUDIENCE }),
        );

        expect(err.code).toBe("PROVIDER_FAILED");
        expect(httpClient).not.toHaveBeenCalled();
      },
    );

    it("throws INVALID_CLIENT on 401 without retrying", async () => {
      httpClient.mockResolvedValue(
        jsonResponse(401, {
          error: "invalid_client",
          error_description: "Unauthorized",
        }),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("INVALID_CLIENT");
      expect(err.message).toContain("feccft");
      expect(err.message).toContain(`https://${DOMAIN}/`);
      expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it("throws ACCESS_DENIED on 403 with the server text, without retrying", async () => {
      httpClient.mockResolvedValue(
        jsonResponse(403, {
          error: "access_denied",
          error_description: "Service not enabled within domain",
        }),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("ACCESS_DENIED");
      expect(err.message).toContain(
        "access_denied: Service not enabled within domain",
      );
      expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        "unauthorized_client",
        jsonResponse(403, {
          error: "unauthorized_client",
          error_description: "Grant type 'client_credentials' not allowed for the client.",
        }),
        "status 403 (unauthorized_client: Grant type 'client_credentials' not allowed for the client.)",
      ],
      ["no body", new Response("", { status: 403 }), "status 403."],
      [
        "an HTML body",
        new Response("<html><body>Forbidden</body></html>", {
          status: 403,
          headers: { "Content-Type": "text/html" },
        }),
        "status 403.",
      ],
      [
        "a non-string error",
        jsonResponse(403, { error: ["access_denied"] }),
        "status 403.",
      ],
    ])(
      "throws UNEXPECTED_RESPONSE on a 403 with %s, without retrying",
      async (_, response, text) => {
        httpClient.mockResolvedValue(response);

        const err = await getError(
          create().getAccessToken({ audience: AUDIENCE }),
        );

        expect(err.code).toBe("UNEXPECTED_RESPONSE");
        expect(err.message).toContain(text);
        expect(httpClient).toHaveBeenCalledTimes(1);
      },
    );

    it("retries a 429 once, asking the provider again, then throws RATE_LIMITED", async () => {
      httpClient.mockImplementation(async () =>
        jsonResponse(
          429,
          { error: "too_many_requests" },
          { "Retry-After": "0" },
        ),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("RATE_LIMITED");
      expect(httpClient).toHaveBeenCalledTimes(2);
      expect(provider).toHaveBeenCalledTimes(2);
    });

    it("succeeds when the retry succeeds", async () => {
      httpClient.mockResolvedValueOnce(
        jsonResponse(503, {}, { "Retry-After": "0" }),
      );

      const token = await create().getAccessToken({ audience: AUDIENCE });

      expect(token.accessToken).toBe("access-token");
      expect(httpClient).toHaveBeenCalledTimes(2);
    });

    it("throws RATE_LIMITED right away when Retry-After is above 10 seconds", async () => {
      httpClient.mockResolvedValue(
        jsonResponse(429, {}, { "Retry-After": "11" }),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("RATE_LIMITED");
      expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it("throws RATE_LIMITED right away when a 5xx asks to wait more than 10 seconds", async () => {
      httpClient.mockResolvedValue(
        jsonResponse(503, {}, { "Retry-After": "30" }),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("RATE_LIMITED");
      expect(err.message).toContain("after 30s (status 503)");
      expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it("waits 0.5 seconds before retrying when there is no Retry-After", async () => {
      httpClient.mockImplementation(async () => jsonResponse(500, {}));
      const startedAt = Date.now();

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("NETWORK");
      expect(err.message).toContain("status 500");
      expect(httpClient).toHaveBeenCalledTimes(2);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(450);
    });

    it("throws NETWORK with the cause when the built-in fetch fails", async () => {
      const cause = new TypeError("fetch failed");
      const fetchMock = vi.fn().mockRejectedValue(cause);
      vi.stubGlobal("fetch", fetchMock);

      const err = await getError(
        create({ httpClient: undefined }).getAccessToken({
          audience: AUDIENCE,
        }),
      );

      expect(err.code).toBe("NETWORK");
      expect(err.cause).toBe(cause);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("throws NETWORK without the cause when a custom httpClient fails", async () => {
      httpClient.mockRejectedValue(
        new Error(`request failed: client_assertion=${PLATFORM_TOKEN}`),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("NETWORK");
      expect(err.cause).toBeUndefined();
      expect(err.message).not.toContain(PLATFORM_TOKEN);
    });

    it("throws NETWORK when the request times out", async () => {
      httpClient.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal!.addEventListener("abort", () =>
              reject(init.signal!.reason),
            );
          }),
      );

      const err = await getError(
        create({ timeout: 0.05 }).getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("NETWORK");
      expect(err.message).toContain("timed out after 0.05s");
      expect(httpClient).toHaveBeenCalledTimes(2);
    });

    it("never follows a redirect, so the platform token is not sent elsewhere", async () => {
      await create().getAccessToken({ audience: AUDIENCE });

      expect(httpClient.mock.calls[0][1].redirect).toBe("error");
    });

    it("calls httpClient without the instance as `this`, like a plain fetch needs", async () => {
      // The browser and Workers fetch throws "Illegal invocation" when `this` is another object.
      const strictFetch = vi.fn(function (this: unknown) {
        if (this !== undefined && this !== globalThis) {
          throw new TypeError("Illegal invocation");
        }
        return Promise.resolve(tokenResponse());
      });

      const token = await create({
        httpClient: strictFetch as unknown as typeof fetch,
      }).getAccessToken({ audience: AUDIENCE });

      expect(token.accessToken).toBe("access-token");
      expect(strictFetch).toHaveBeenCalledTimes(1);
    });

    it("accepts a timeout that is not a whole number of milliseconds", async () => {
      // 2.01 * 1000 is 2009.9999999999998, which AbortSignal.timeout refuses.
      const token = await create({ timeout: 2.01 }).getAccessToken({
        audience: AUDIENCE,
      });

      expect(token.accessToken).toBe("access-token");
      expect(httpClient).toHaveBeenCalledTimes(1);
      expect(httpClient.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    });

    it("throws UNEXPECTED_RESPONSE on another status, with the server text", async () => {
      httpClient.mockResolvedValue(
        jsonResponse(400, {
          error: "invalid_request",
          error_description: "Missing audience",
        }),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("UNEXPECTED_RESPONSE");
      expect(err.message).toContain(
        "status 400 (invalid_request: Missing audience)",
      );
      expect(httpClient).toHaveBeenCalledTimes(1);
    });

    it("throws UNEXPECTED_RESPONSE when the token response is not JSON", async () => {
      httpClient.mockResolvedValue(
        new Response("<html>proxy error</html>", { status: 200 }),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("UNEXPECTED_RESPONSE");
      expect(err.message).toContain("not valid JSON");
    });

    it.each([
      [{ token_type: "Bearer", expires_in: 3600 }],
      [{ access_token: "t" }],
      [{ access_token: "t", expires_in: 0 }],
      [{ access_token: "t", expires_in: "3600" }],
    ])("throws UNEXPECTED_RESPONSE for the token response %j", async (body) => {
      httpClient.mockResolvedValue(jsonResponse(200, body));

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.code).toBe("UNEXPECTED_RESPONSE");
    });

    it("redacts the platform token if Auth0 echoes it back", async () => {
      httpClient.mockResolvedValue(
        jsonResponse(400, {
          error: "invalid_request",
          error_description: `Bad assertion ${PLATFORM_TOKEN}`,
        }),
      );

      const err = await getError(
        create().getAccessToken({ audience: AUDIENCE }),
      );

      expect(err.message).toContain("Bad assertion [redacted]");
      expect(err.message).not.toContain(PLATFORM_TOKEN);
    });
  });
});
