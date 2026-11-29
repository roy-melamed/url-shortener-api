import type { FastifyInstance } from 'fastify';
import { isCanonicalUuid } from '../auth/api-keys.ts';
import type { BearerAuthentication } from '../auth/bearer-auth.ts';
import { AppError } from '../platform/errors.ts';
import { enforceRequestLimit } from '../platform/request-limit-hook.ts';
import type { InProcessRequestLimiter } from '../platform/request-limiter.ts';
import type { QrService } from './service.ts';
import { contractSchema, routeSchemas } from '../contracts/route-schemas.ts';

export function registerQrRoutes(
  app: FastifyInstance,
  qr: QrService,
  auth: BearerAuthentication,
  limiter: InProcessRequestLimiter,
): void {
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    '/v1/links/:id/qr',
    {
      schema: contractSchema(routeSchemas.qr),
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
      const { id } = request.params;
      const query = request.query;
      if (
        !isCanonicalUuid(id) ||
        Object.keys(query).some((key) => key !== 'format') ||
        (query.format !== undefined && query.format !== 'png' && query.format !== 'svg')
      )
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid QR request.');
      const format = (query.format ?? 'png') as 'png' | 'svg';
      const image = await qr.generate(id, auth.principal(request).userId, format);
      return reply
        .header('Cache-Control', 'no-store')
        .header('Content-Disposition', `attachment; filename="qr.${format}"`)
        .type(format === 'png' ? 'image/png' : 'image/svg+xml')
        .send(image);
    },
  );
}
