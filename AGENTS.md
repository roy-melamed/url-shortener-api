# Rules for changing this project

These rules are for whoever changes this code, person or agent.

## The project

A URL shortener: a local demo page that keeps links in memory, and a separate TypeScript and Fastify API that stores them in PostgreSQL.

## Read first

1. [README](README.md)
2. [Naming & Identifier Policy](docs/naming-and-identifier-policy.md)
3. [Requirements](specs/url-shortener-api/requirements.md) and [design](specs/url-shortener-api/design.md)

## Rules

- Only change what the ticket asks for.
- Keep secrets out of code, logs and tickets.
- Never deploy, run a migration on a real database or change existing cloud resources without a person's explicit approval.
- Never expose the demo to the internet.
- Follow [docs/naming-and-identifier-policy.md](docs/naming-and-identifier-policy.md). Never weaken its checker, and never rename existing resources to satisfy it.

The naming policy still lists duties under the first squad's role names: Michael, Jim, Dwight, Ryan and Pam. Those duties now fall to whoever makes or reviews a change.

## Checks

```sh
npm run typecheck
npm run lint
npm test
npm run check:naming
```
