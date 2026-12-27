import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../shared/config.js';
import { Errors } from '../../shared/errors.js';
import { computeWebhookSignature, processPaymentWebhook } from './payments.service.js';

export async function paymentsRoutes(fastify: FastifyInstance) {
  // Encapsulate raw body parser ONLY for the webhook endpoint so exact bytes are preserved
  await fastify.register(async (scoped) => {
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_req, body, done) => {
        done(null, body);
      },
    );

    scoped.post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['Payments'],
          summary: 'HMAC-SHA256 signed payment webhook (idempotent)',
          description:
            'Verifies X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")> on raw bytes before JSON parsing. Body: {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}.',
          headers: {
            type: 'object',
            properties: {
              'x-signature': { type: 'string', description: 't=<unix>,v1=<hex>' },
            },
          },
        },
      },
      async (request, reply) => {
        const rawBody = Buffer.isBuffer(request.body)
          ? request.body
          : Buffer.from(
              typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {}),
              'utf8',
            );

        const signatureHeader = request.headers['x-signature'] as string | undefined;
        const result = await processPaymentWebhook(rawBody, signatureHeader);
        return reply.status(200).send(result);
      },
    );
  });

  // Helper endpoint for the interactive Sandbox UI & simulator to sign test webhooks
  fastify.post(
    '/api/payments/dev-sign-and-send',
    {
      schema: {
        tags: ['Payments'],
        summary: 'Sign and process a payment.succeeded webhook (dev/eval sandbox only)',
      },
    },
    async (request, reply) => {
      if (!config.ENABLE_EVAL_HOOKS && config.NODE_ENV === 'production') {
        throw Errors.forbidden('Dev webhook helper is disabled');
      }
      const schema = z.object({
        order_id: z.string().uuid(),
        amount: z.number().positive(),
        event_id: z.string().min(1).optional(),
      });
      const body = schema.parse(request.body);
      const eventId = body.event_id ?? `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const payloadStr = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: {
          order_id: body.order_id,
          amount: body.amount,
        },
      });
      const rawBuf = Buffer.from(payloadStr, 'utf8');
      const sig = computeWebhookSignature(rawBuf);
      const result = await processPaymentWebhook(rawBuf, sig.header);
      return reply.status(200).send({
        ...result,
        x_signature: sig.header,
        event_id: eventId,
        payload: JSON.parse(payloadStr),
      });
    },
  );
}
