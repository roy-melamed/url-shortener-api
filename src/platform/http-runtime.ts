import { createPrivateKey, createPublicKey } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.ts';
import { ApiKeys } from '../auth/api-keys.ts';
import { BearerAuthentication } from '../auth/bearer-auth.ts';
import { ArgonPasswords, JoseAccessTokens, JoseAccessTokenVerifier } from '../auth/crypto.ts';
import { PasswordAccounts } from '../auth/accounts.ts';
import { PostgresAccountStore } from '../auth/postgres-store.ts';
import {
  SmtpVerificationMailer,
  boundedMailTransport,
  type AbortableMailTransport,
} from './verification-mail.ts';
import { PostgresApiKeyStore } from '../auth/postgres-api-key-store.ts';
import { LinkCreation } from '../links/create.ts';
import { PostgresLinkCreationStore } from '../links/postgres-create-store.ts';
import { LinkManagement } from '../management/service.ts';
import { AnalyticsRead } from '../analytics/read.ts';
import { PostgresRedirectStore, RedirectService } from '../redirect/service.ts';
import { PostgresQrLinkStore, QrService } from '../qr/service.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createPool } from './db.ts';
import { processRequestLimiter } from './process-request-limiter.ts';
import { DatabaseReadiness } from './readiness.ts';
import type { LocalMetricReporter } from './local-metrics.ts';
import type { LocalTracing } from './local-tracing.ts';

/** Shared composition root for local and Lambda entrypoints.
 * The default remains verifier-only. Account signing and mail require explicit
 * caller-supplied dependencies; no fallback keys or provider discovery.
 */
export interface RuntimeAccountOptions {
  privateKeyPem: string;
  mailTransport: AbortableMailTransport;
  mailTimeoutMs: number;
  mailFrom: string;
  verificationEndpoint: string;
  emailTokenTtlMs: number;
  refreshTokenTtlMs: number;
}

export function buildRuntimeApp(
  environment: NodeJS.ProcessEnv = process.env,
  instrument?: (app: FastifyInstance) => void,
  accountOptions?: RuntimeAccountOptions,
  metrics?: LocalMetricReporter,
  tracing?: LocalTracing,
) {
  const config = loadConfig(environment);
  let verifier: JoseAccessTokenVerifier;
  let origin: string;
  try {
    for (const name of [
      'PUBLIC_BASE_URL',
      'JWT_PUBLIC_KEY_PEM',
      'JWT_ISSUER',
      'JWT_AUDIENCE',
      'JWT_KEY_ID',
    ]) {
      if (typeof environment[name] !== 'string' || !environment[name]!.trim()) throw new Error();
    }
    // Do not accidentally accept a private PEM and derive its public half.
    if (environment.JWT_PUBLIC_KEY_PEM!.includes('PRIVATE KEY')) throw new Error();
    verifier = new JoseAccessTokenVerifier({
      publicKey: createPublicKey(environment.JWT_PUBLIC_KEY_PEM!),
      issuer: environment.JWT_ISSUER!,
      audience: environment.JWT_AUDIENCE!,
      kid: environment.JWT_KEY_ID!,
    });
    const url = new URL(environment.PUBLIC_BASE_URL!);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error();
    origin = url.origin;
  } catch {
    throw new ConfigError(
      'Invalid HTTP runtime configuration: require PUBLIC_BASE_URL and JWT_PUBLIC_KEY_PEM/JWT_ISSUER/JWT_AUDIENCE/JWT_KEY_ID.',
    );
  }
  let accountDependencies: { tokens: JoseAccessTokens; mailer: SmtpVerificationMailer } | undefined;
  if (accountOptions !== undefined) {
    try {
      if (!accountOptions || typeof accountOptions.mailTransport?.sendMail !== 'function')
        throw new Error();
      const privateKey = createPrivateKey(accountOptions.privateKeyPem);
      const publicKey = createPublicKey(environment.JWT_PUBLIC_KEY_PEM!);
      if (!createPublicKey(privateKey).equals(publicKey)) throw new Error();
      if ((privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error();
      const endpoint = new URL(accountOptions.verificationEndpoint);
      if (endpoint.origin !== origin) throw new Error();
      const mailer = new SmtpVerificationMailer(
        boundedMailTransport(accountOptions.mailTransport, accountOptions.mailTimeoutMs),
        accountOptions.mailFrom,
        accountOptions.verificationEndpoint,
      );
      for (const ttl of [accountOptions.emailTokenTtlMs, accountOptions.refreshTokenTtlMs]) {
        if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 365 * 86_400_000) throw new Error();
      }
      const tokens = new JoseAccessTokens({
        privateKey,
        publicKey,
        issuer: environment.JWT_ISSUER!,
        audience: environment.JWT_AUDIENCE!,
        kid: environment.JWT_KEY_ID!,
      });
      accountDependencies = { tokens, mailer };
    } catch {
      throw new ConfigError('Invalid explicit password-account configuration.');
    }
  }
  // pg.Pool is lazy: boot/health/anonymous401 open no database connection.
  const pool = createPool(config);
  const readiness = new DatabaseReadiness(pool);
  const apiKeys = new ApiKeys(new PostgresApiKeyStore(pool));
  const authentication = new BearerAuthentication({ apiKeys, accessTokens: verifier });
  const links = new LinkCreation({
    store: new PostgresLinkCreationStore(pool),
    publicBaseUrl: origin,
  });
  const app = buildApp({
    config,
    metrics,
    tracing,
    readiness: () => readiness.check(),
    accounts: accountDependencies
      ? new PasswordAccounts({
          store: new PostgresAccountStore(pool),
          passwords: new ArgonPasswords(),
          accessTokens: accountDependencies.tokens,
          mailer: accountDependencies.mailer,
          emailTokenTtlMs: accountOptions!.emailTokenTtlMs,
          refreshTokenTtlMs: accountOptions!.refreshTokenTtlMs,
        })
      : undefined,
    bearerAuth: { authentication, apiKeys },
    links,
    management: new LinkManagement(pool, origin),
    analytics: new AnalyticsRead(pool),
    redirect: new RedirectService({
      store: new PostgresRedirectStore(pool),
      onEmissionFailure: () => app.log.warn('Redirect click emission unavailable.'),
    }),
    qr: new QrService(new PostgresQrLinkStore(pool), origin),
    requestLimiter: processRequestLimiter,
    instrument,
  });
  pool.on('error', () => {
    app.log.error('Database connection unavailable.');
  });
  app.addHook('onClose', async () => {
    await pool.end();
  });
  return { app, config };
}
