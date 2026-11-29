import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isCanonicalUuid } from '../auth/api-keys.ts';
import type { BearerAuthentication } from '../auth/bearer-auth.ts';
import { AppError } from '../platform/errors.ts';
import { enforceRequestLimit } from '../platform/request-limit-hook.ts';
import type { InProcessRequestLimiter } from '../platform/request-limiter.ts';
import type { LinkManagement } from './service.ts';
import { contractSchema, routeSchemas } from '../contracts/route-schemas.ts';

const destination = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        value === value.trim() &&
        Array.from(value).every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127) &&
        /^https?:\/\//i.test(value) &&
        ['http:', 'https:'].includes(url.protocol) &&
        !!url.hostname
      );
    } catch {
      return false;
    }
  });
const patch = z.object({ destinationUrl: destination }).strict();
const disable = z.object({ disabled: z.boolean() }).strict();
const invalid = () => new AppError(400, 'VALIDATION_ERROR', 'Invalid link management request.');

export function registerLinkManagement(
  app: FastifyInstance,
  service: LinkManagement,
  auth: BearerAuthentication,
  limiter: InProcessRequestLimiter,
): void {
  const preHandler = [
    auth.authenticate,
    async (request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
      enforceRequestLimit(request, reply, {
        limiter,
        principal: (req) => auth.principal(req).subject,
      });
    },
  ];
  app.get<{ Querystring: Record<string, unknown> }>(
    '/v1/links',
    { preHandler, schema: contractSchema(routeSchemas.linkList) },
    async (request) => service.list(auth.principal(request).userId, request.query),
  );
  const id = (request: { params: { id: string } }) => {
    if (!isCanonicalUuid(request.params.id)) throw invalid();
    return request.params.id;
  };
  app.get<{ Params: { id: string } }>(
    '/v1/links/:id',
    { preHandler, schema: contractSchema(routeSchemas.linkGet) },
    async (request) => service.get(id(request), auth.principal(request).userId),
  );
  app.patch<{ Params: { id: string } }>(
    '/v1/links/:id',
    { preHandler, bodyLimit: 16_384, schema: contractSchema(routeSchemas.linkPatch) },
    async (request) => {
      const parsed = patch.safeParse(request.body);
      if (!parsed.success) throw invalid();
      return service.edit(id(request), auth.principal(request).userId, parsed.data.destinationUrl);
    },
  );
  app.put<{ Params: { id: string } }>(
    '/v1/links/:id/disabled',
    { preHandler, bodyLimit: 16_384, schema: contractSchema(routeSchemas.linkDisable) },
    async (request, reply) => {
      const parsed = disable.safeParse(request.body);
      if (!parsed.success) throw invalid();
      await service.setDisabled(id(request), auth.principal(request).userId, parsed.data.disabled);
      return reply.code(204).send();
    },
  );
  app.delete<{ Params: { id: string } }>(
    '/v1/links/:id',
    { preHandler, schema: contractSchema(routeSchemas.linkDelete) },
    async (request, reply) => {
      await service.delete(id(request), auth.principal(request).userId);
      return reply.code(204).send();
    },
  );
}
