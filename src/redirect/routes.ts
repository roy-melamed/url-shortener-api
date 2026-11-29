import type { FastifyInstance } from 'fastify';
import type { RedirectService } from './service.ts';
import { recordRedirect } from './diagnostics.ts';
import { contractSchema, routeSchemas } from '../contracts/route-schemas.ts';

export function registerRedirectRoutes(app: FastifyInstance, redirect: RedirectService): void {
  app.addHook('onSend', async (request, reply) => {
    if (request.routeOptions.url === '/:slug') reply.header('Cache-Control', 'no-store');
  });
  app.get<{ Params: { slug: string } }>(
    '/:slug',
    { schema: contractSchema(routeSchemas.redirect) },
    async (request, reply) => {
      const location = await redirect.resolve(
        request.params.slug,
        request.ip,
        request.headers.referer,
        (observation) => {
          recordRedirect(request, observation);
          redirect.metrics.record(observation);
        },
      );
      return reply.code(302).header('Location', location).send();
    },
  );
}
