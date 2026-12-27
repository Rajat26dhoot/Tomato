import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { logger } from './logger.js';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  badRequest: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(400, code, message, details),
  unauthorized: (message = 'Authentication required', code = 'UNAUTHORIZED', details?: Record<string, unknown>) =>
    new AppError(401, code, message, details),
  forbidden: (message = 'Insufficient permissions', code = 'FORBIDDEN', details?: Record<string, unknown>) =>
    new AppError(403, code, message, details),
  notFound: (resource: string, id?: string) =>
    new AppError(404, 'NOT_FOUND', id ? `${resource} '${id}' not found` : `${resource} not found`),
  conflict: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(409, code, message, details),
  tooManyRequests: (message = 'Rate limit exceeded', details?: Record<string, unknown>) =>
    new AppError(429, 'RATE_LIMIT_EXCEEDED', message, details),
  internal: (message = 'Internal server error', details?: Record<string, unknown>) =>
    new AppError(500, 'INTERNAL_ERROR', message, details),
};

export function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
) {
  return reply.status(statusCode).send({
    error: {
      code,
      message,
      details,
    },
  });
}

export function unifiedErrorHandler(
  err: FastifyError | AppError | ZodError | Error,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (err instanceof AppError) {
    return sendError(reply, err.statusCode, err.code, err.message, err.details);
  }

  if (err instanceof ZodError) {
    return sendError(reply, 400, 'VALIDATION_ERROR', 'Request validation failed', {
      issues: err.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
        code: i.code,
      })),
    });
  }

  const fastifyErr = err as FastifyError & { code?: string; statusCode?: number };

  if (fastifyErr.code === 'FST_JWT_NO_AUTHORIZATION_IN_HEADER' || fastifyErr.code?.startsWith('FST_JWT_')) {
    return sendError(reply, 401, 'INVALID_TOKEN', fastifyErr.message || 'Invalid or missing token');
  }

  if (fastifyErr.code === '22P02') {
    return sendError(reply, 400, 'INVALID_IDENTIFIER', 'Invalid UUID or input syntax');
  }

  if (fastifyErr.code === '23505') {
    return sendError(reply, 409, 'UNIQUE_CONSTRAINT_VIOLATION', 'Resource conflict detected');
  }

  if (fastifyErr.code === '23514') {
    return sendError(reply, 409, 'CHECK_CONSTRAINT_VIOLATION', 'Database invariant violation');
  }

  if (fastifyErr.validation) {
    return sendError(reply, 400, 'VALIDATION_ERROR', fastifyErr.message, {
      validation: fastifyErr.validation,
    });
  }

  if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
    return sendError(reply, fastifyErr.statusCode, fastifyErr.code || 'REQUEST_ERROR', fastifyErr.message);
  }

  logger.error({ err, reqId: request.id, url: request.url }, 'Unhandled error');
  return sendError(reply, 500, 'INTERNAL_ERROR', 'An unexpected internal error occurred');
}
