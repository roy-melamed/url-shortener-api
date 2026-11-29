import type { FastifyInstance } from 'fastify';
import { isCanonicalUuid } from '../auth/api-keys.ts';
import type { BearerAuthentication } from '../auth/bearer-auth.ts';
import { AppError } from '../platform/errors.ts';
import { enforceRequestLimit } from '../platform/request-limit-hook.ts';
import type { InProcessRequestLimiter } from '../platform/request-limiter.ts';
import { type AnalyticsRead, parseAnalyticsRange } from './read.ts';
import { contractSchema, routeSchemas } from '../contracts/route-schemas.ts';

export function registerAnalyticsRoutes(
  app: FastifyInstance,
  analytics: AnalyticsRead,
  auth: BearerAuthentication,
  limiter: InProcessRequestLimiter,
): void {
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    '/v1/links/:id/analytics',
    {
      schema: contractSchema(routeSchemas.analytics),
      preHandler: [
        auth.authenticate,
        async (request, reply) => {
          enforceRequestLimit(request, reply, {
            limiter,
            principal: (req) => auth.principal(req).subject,
          });
        },
      ],
    },
    async (request, reply) => {
      if (!isCanonicalUuid(request.params.id))
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid analytics request.');
      const range = parseAnalyticsRange(request.query);
      return reply
        .header('Cache-Control', 'no-store')
        .send(await analytics.get(request.params.id, auth.principal(request).userId, range));
    },
  );
}
