import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate, requireRoles } from '../auth/auth.service.js';
import { askSupportAgent } from './support.service.js';

const askSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

export async function supportRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/api/support/ask',
    {
      preHandler: [authenticate, requireRoles('customer', 'admin')],
      schema: {
        tags: ['AI Support'],
        summary: 'Grounded AI support assistant with strict DB/Redis tool-calling and ops delay classification',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          required: ['order_id', 'question'],
          properties: {
            order_id: { type: 'string', format: 'uuid' },
            question: { type: 'string', minLength: 1, maxLength: 1000 },
          },
        },
      },
    },
    async (request) => {
      const body = askSchema.parse(request.body);
      return askSupportAgent(body.order_id, body.question, request.user);
    },
  );
}
