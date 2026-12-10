# URL Shortener API

**Built end to end by [AI Squad](https://github.com/roy-melamed/ai-squad), with a human product owner.**

A TypeScript and Fastify API for creating short links, redirecting visitors, managing links and reading aggregate analytics. PostgreSQL stores the links. Owners can also download QR codes.

[How the squad built it](https://github.com/roy-melamed/ai-squad/blob/main/projects/url-shortener.md) · [OpenAPI contract](tests/contract/openapi.json) · [Integration tests](tests/integration/link-creation-http.test.ts) · [Architecture](specs/url-shortener-api/design.md)

## From request to redirect

A verified owner sends a destination to `POST /v1/links` using a bearer credential. The API returns `201 Created` with a short URL. This example shows selected fields and uses a fictional host.

```json
{
  "slug": "r7Qk2Lm",
  "shortUrl": "https://short.example/r7Qk2Lm"
}
```

A visitor requests `GET /r7Qk2Lm`. The API returns a `302` redirect with the destination in `Location` and `Cache-Control: no-store`. The [creation transaction](src/links/postgres-create-store.ts) and [redirect service](src/redirect/service.ts) show both sides of the flow.

## Where humans and agents worked together

Roy Melamed set product goals, narrowed the MVP, reviewed acceptance evidence and authorized the private demo. Michael coordinated the work. Jim defined acceptance criteria. Dwight designed the system and reviewed changes. Ryan implemented the API and its tests. Pam independently verified the result.

One bug shows why the roles were separate. The [creation feature](https://github.com/roy-melamed/url-shortener-api/pull/30) passed component tests, but Pam found that the shipped HTTP entry points did not expose the route. The squad [fixed the wiring](https://github.com/roy-melamed/url-shortener-api/pull/31) and [documented the failure and correction](docs/http-runtime-composition.md).

The private demonstration ran on an ARM64 Oracle VM. Verification covered authentication, creation, redirects, missing links, restart persistence and local backup recovery. The AWS infrastructure in this repository describes a separate deployment option. Production release requires a separate human decision.

## Explore locally

Use a current Node.js 22 release with TypeScript stripping support, npm and Docker Compose. Start with the tests or inspect the [API schema](tests/contract/openapi.json). The [product brief](PRD.md) and [requirements](specs/url-shortener-api/requirements.md) describe the wider product scope.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

The [CI workflow](.github/workflows/ci.yml) shows the services and environment used for integration tests. Coverage thresholds for branches, functions, lines and statements in `src/auth` and `src/links` are 90%.

### Start the HTTP server

> [!WARNING]
> Run these commands only in a trusted, isolated development environment. The Compose stack publishes PostgreSQL and development tools on all host interfaces with development credentials, and the API listens on `0.0.0.0`. Using `localhost` in a request does not restrict the listeners. Keep this stack off shared and internet-accessible hosts.

```sh
cp .env.example .env
docker compose up -d
```

Configure your local PostgreSQL connection in `DATABASE_URL`. Set `PUBLIC_BASE_URL`, `JWT_PUBLIC_KEY_PEM`, `JWT_ISSUER`, `JWT_AUDIENCE` and `JWT_KEY_ID` for your own environment. The server validates the public verification key at startup. See [runtime configuration](docs/http-runtime-composition.md) and [bearer authentication](docs/bearer-api-key-auth.md). Keep credentials and local configuration out of Git.

```sh
npm run migrate
npm run dev
```

With the default port, check the running server from another terminal.

```sh
curl http://127.0.0.1:3000/healthz
curl http://127.0.0.1:3000/readyz
```

Creating a link requires a verified account and a valid credential. The private demo's credentials are never distributed with the repository. The default redirect status is fixed at `302` by AD-1 and AC-FR-4.1. Changing it requires a recorded human decision and the explicit configuration override.

## Code map

| Area | Start here |
| --- | --- |
| Accounts and API keys | [Authentication](src/auth/) |
| Creation and owner operations | [Links](src/links/) and [management](src/management/) |
| Redirects, QR codes and analytics | [Redirects](src/redirect/), [QR](src/qr/) and [analytics](src/analytics/) |
| Shared HTTP composition | [Runtime](src/platform/http-runtime.ts) |
| Database and infrastructure | [Migrations](migrations/) and [AWS CDK](infra/) |
| Contracts and verification | [Tests](tests/) and [CI](.github/workflows/ci.yml) |

Domain modules stay independent of cloud SDKs and Lambda adapters. The local Node server and Lambda HTTP entry point share the same application factory.
