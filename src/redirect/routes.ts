import type { FastifyInstance } from 'fastify';
import type { RedirectService } from './service.ts';

export function registerRedirectRoutes(app: FastifyInstance, redirect: RedirectService): void {
  app.addHook('onSend', async (request, reply) => {
    if (request.routeOptions.url === '/:slug') reply.header('Cache-Control', 'no-store');
  });
  app.get<{ Params: { slug: string } }>('/:slug', async (request, reply) => {
    const location = await redirect.resolve(
      request.params.slug,
      request.ip,
      request.headers.referer,
    );
    return reply.code(302).header('Location', location).send();
  });
}
