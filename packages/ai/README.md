# Auth0 AI SDK

`@auth0/ai` is an SDK for building secure AI-powered applications using [Auth0](https://www.auth0.ai/).

This SDK provides base abstractions for authentication and authorization in AI applications including a set of tools for implementing [asynchronous user authentication](https://demo.auth0.ai/docs/async-user-confirmation) using the [Client Initiated Backchannel Authentication (CIBA)](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html) protocol.

## Install

> [!WARNING]
> `@auth0/ai` is currently **under heavy development**. We strictly follow [Semantic Versioning (SemVer)](https://semver.org/), meaning all **breaking changes will only occur in major versions**. However, please note that during this early phase, **major versions may be released frequently** as the API evolves. We recommend locking versions when using this in production.

```
$ npm install @auth0/ai
```

## Workload Federation

> [!NOTE]
> Workload Federation is in Early Access. It must be enabled for your tenant before you can use it.

Workload Federation lets a workload, such as an AI agent running in GitHub Actions, AWS or Google Cloud, get an Auth0 access token without a client secret. The workload presents the token its platform already issues to it (the platform token), and Auth0 exchanges it for an access token. No user is involved.

`WorkloadFederation` does the exchange, caches the access token in memory and gets a new one when it is about to expire. You provide a function that returns the platform token.

```javascript
import { WorkloadFederation } from "@auth0/ai/WorkloadFederation";

// AUTH0_DOMAIN and AUTH0_CLIENT_ID are read from the environment when not passed.
const wf = new WorkloadFederation({
  // Return a platform token minted for `tokenAudience`. Sync or async.
  subjectTokenProvider: ({ tokenAudience }) => getMyPlatformToken(tokenAudience),
});

// Returns the cached access token, or exchanges a new platform token for one.
const { accessToken, expiresAt } = await wf.getAccessToken({
  audience: "https://api.example.com",
});

const res = await fetch("https://api.example.com/things", {
  headers: { Authorization: `Bearer ${accessToken}` },
});
```

Create one instance and share it, because the cache lives on the instance. You can call `getAccessToken` before every API call. Pass `forceRefresh: true` to skip the cache, for example after you change the client's rules.

| Option | Default | Description |
| --- | --- | --- |
| `subjectTokenProvider` | | Required. Returns the platform token. It receives `tokenAudience`, which is `https://<domain>/`, and is called once per exchange attempt. |
| `domain` | `AUTH0_DOMAIN` | Your Auth0 domain, or a custom domain, such as `example.us.auth0.com`. A leading `https://` and a trailing `/` are ignored. |
| `clientId` | `AUTH0_CLIENT_ID` | The client ID of the Workload Federation client. |
| `expiryBuffer` | `60` | Seconds before expiry at which a cached token is no longer returned. |
| `timeout` | `5` | Seconds before the token request to Auth0 is abandoned. It does not cover `subjectTokenProvider`. |
| `httpClient` | `fetch` | A `fetch` compatible function used for the token request. It must stop when the `signal` it receives aborts. |

`AUTH0_CLIENT_SECRET` is never read. A Workload Federation client has no secret.

### GitHub Actions

The job needs permission to request an OIDC token:

```yaml
permissions:
  id-token: write
```

```javascript
import * as core from "@actions/core";
import { WorkloadFederation } from "@auth0/ai/WorkloadFederation";

const wf = new WorkloadFederation({
  subjectTokenProvider: ({ tokenAudience }) => core.getIDToken(tokenAudience),
});
```

### Using it in a tool

No wrapper is needed, because no user is ever asked to approve anything. Create the instance once and call it inside the tool. The same call works with any framework.

```javascript
import { tool } from "ai";
import { z } from "zod";
import { WorkloadFederation } from "@auth0/ai/WorkloadFederation";

const wf = new WorkloadFederation({ subjectTokenProvider: myProvider });

export const listOrders = tool({
  description: "List the latest orders",
  parameters: z.object({}),
  execute: async () => {
    const { accessToken } = await wf.getAccessToken({
      audience: "https://orders.example.com",
    });
    const res = await fetch("https://orders.example.com/v1/orders", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    return res.json();
  },
});
```

### Tenant setup

The tenant must be set up before the SDK can get a token. The steps below use the Management API. The example trusts GitHub Actions jobs from repositories in the `acme` organization.

1. Register the platform as an issuer. Add a mapping for every claim your rules use, because a rule can only check a mapped claim. `sub` is mapped to `subject` by default. Mapped claims are written to your tenant logs on every successful exchange, so only map claims you want to see there.

   ```
   POST /api/v2/workload-identity-issuers
   {
     "display_name": "GitHub Actions",
     "issuer": "https://token.actions.githubusercontent.com",
     "jwks_uri": "https://token.actions.githubusercontent.com/.well-known/jwks",
     "mappings": [{ "source_claim": "repository", "target_claim": "repository" }]
   }
   ```

2. Create the client with the issuer ID from step 1 and at least one rule. A client with no rules is denied.

   ```
   POST /api/v2/clients
   {
     "name": "Orders Agent",
     "app_type": "non_interactive",
     "client_authentication_methods": {
       "workload_federation": {
         "issuer_id": "<issuer id>",
         "rules": [{ "claim": "repository", "pattern": "acme/*" }]
       }
     }
   }
   ```

3. Grant the client access to your API.

   ```
   POST /api/v2/client-grants
   {
     "client_id": "<client id>",
     "audience": "https://orders.example.com",
     "scope": ["read:orders"],
     "subject_type": "client"
   }
   ```

The Management API token needs the `create:workload_identity_issuers`, `create:clients`, `create:client_credentials` and `create:client_grants` scopes. `create:client_credentials` is required even though the client has no credentials, and changing the client's Workload Federation settings later needs `update:client_credentials`.

### Errors

Every failure throws a `WorkloadFederationError`. Check its `code`, not its message. The platform token is never included in an error.

```javascript
import { WorkloadFederationError } from "@auth0/ai/WorkloadFederation";

try {
  await wf.getAccessToken({ audience: "https://api.example.com" });
} catch (err) {
  if (err instanceof WorkloadFederationError && err.code === "INVALID_CLIENT") {
    // Check the tenant logs
  }
}
```

| Code | When | What to check |
| --- | --- | --- |
| `CONFIG_MISSING` | No provider, domain or client ID when the instance is created | Pass them, or set `AUTH0_DOMAIN` and `AUTH0_CLIENT_ID` |
| `PROVIDER_FAILED` | `subjectTokenProvider` threw or returned an empty value. Nothing is sent to Auth0. | The original error is in `cause` |
| `INVALID_CLIENT` | Auth0 rejected the platform token (401) | The tenant logs. See below. |
| `ACCESS_DENIED` | The client has no grant for the API, or the API is not registered (403 `access_denied`) | The client grant and the API identifier |
| `NETWORK` | Auth0 could not be reached, timed out or answered 5xx, after one retry | Your network and the Auth0 status page |
| `RATE_LIMITED` | Auth0 answered 429 after one retry, or asked to wait longer than 10 seconds | Reduce how often you call it |
| `UNEXPECTED_RESPONSE` | Any other response | The message holds the server's reason |

Auth0 gives the same 401 answer for every reason a platform token is refused, such as a wrong issuer, a bad signature, a wrong `aud`, an expired token or a rule that does not match. If Workload Federation is not enabled for your tenant, every request gets this 401 too, so check that first. The exact reason is written to your tenant logs, under log type `feccft` in `details.client_authentication_error`. If the reason is `'sub' claim does not equal 'client_id'`, Auth0 did not handle the request as Workload Federation. Check that it is enabled for your tenant and that `clientId` is your Workload Federation client. A 401 is not always a setup mistake. It can also happen while Auth0 cannot fetch the issuer's keys, so try again after a short wait before you change your setup.

A blank `audience`, a `domain` with another scheme or a path, a negative `expiryBuffer` or a `timeout` of zero or less throws a `TypeError` or `RangeError`.

### Good to know

- **Custom domains.** When `domain` is a custom domain, the platform token must be minted for `https://<custom domain>/`. A token minted for the tenant domain is rejected on a custom domain, and the reverse. Always use `tokenAudience` instead of hardcoding it.
- **Key ID.** Make sure the platform token carries a `kid`. Without one, Auth0 may not find the right key when the issuer publishes several keys.
- **Subject.** The platform token must carry its own `sub` claim, even when the issuer maps another claim to `subject`.
- **Lifetime.** An access token from Workload Federation lives at most one hour.
- **Same token.** Two exchanges in the same second can return the same access token, even with `forceRefresh`.
- **Timeouts.** Give your `subjectTokenProvider` its own timeout. While it runs, every call for the same audience waits for it, even with `forceRefresh`.

### Testing

`subjectTokenProvider` is a plain function and `httpClient` replaces the token request, so you can test without a platform or a tenant:

```javascript
import { WorkloadFederation } from "@auth0/ai/WorkloadFederation";

const wf = new WorkloadFederation({
  domain: "example.us.auth0.com",
  clientId: "test-client",
  subjectTokenProvider: () => "fake.platform.token",
  httpClient: async () =>
    new Response(
      JSON.stringify({ access_token: "test-access-token", token_type: "Bearer", expires_in: 3600 }),
      { status: 200 }
    ),
});

const { accessToken } = await wf.getAccessToken({ audience: "https://api.example.com" });
// accessToken === "test-access-token"
```

A real tenant rejects a fake platform token, so end-to-end tests need a real platform, for example a GitHub Actions job.

## Feedback

### Contributing

We appreciate feedback and contribution to this repo! Before you get started, please see the following:

- [Auth0's general contribution guidelines](https://github.com/auth0/open-source-template/blob/master/GENERAL-CONTRIBUTING.md)
- [Auth0's code of conduct guidelines](https://github.com/auth0/open-source-template/blob/master/CODE-OF-CONDUCT.md)

### Raise an issue

To provide feedback or report a bug, please [raise an issue on our issue tracker](https://github.com/auth0/auth0-ai-js/issues).

### Vulnerability Reporting

Please do not report security vulnerabilities on the public GitHub issue tracker. The [Responsible Disclosure Program](https://auth0.com/responsible-disclosure-policy) details the procedure for disclosing security issues.

---

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="https://cdn.auth0.com/website/sdks/logos/auth0_light_mode.png"   width="150">
    <source media="(prefers-color-scheme: dark)" srcset="https://cdn.auth0.com/website/sdks/logos/auth0_dark_mode.png" width="150">
    <img alt="Auth0 Logo" src="https://cdn.auth0.com/website/sdks/logos/auth0_light_mode.png" width="150">
  </picture>
</p>
<p align="center">Auth0 is an easy to implement, adaptable authentication and authorization platform. To learn more checkout <a href="https://auth0.com/why-auth0">Why Auth0?</a></p>
<p align="center">
This project is licensed under the Apache 2.0 license. See the <a href="/LICENSE"> LICENSE</a> file for more info.</p>
