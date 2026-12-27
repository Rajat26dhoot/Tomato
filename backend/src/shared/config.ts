import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ path: process.env.DOTENV_PATH || '../.env' });
dotenv.config();

const boolFromEnv = (defaultVal: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined) return defaultVal;
      return v === 'true' || v === '1' || v.toLowerCase() === 'yes';
    });

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().default('postgresql://tomato:tomato@localhost:5432/tomato'),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  JWT_SECRET: z.string().default('tomato_super_secret_jwt_key_change_in_production_2026'),
  PAYMENT_WEBHOOK_SECRET: z.string().default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_HOOKS: boolFromEnv(true),
  OFFER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  RIDER_OFFLINE_MS: z.coerce.number().int().positive().default(60_000),
  SWEEPER_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  PG_LOCATION_SYNC_INTERVAL_SEC: z.coerce.number().int().positive().default(30),
  DISPATCH_RADII_KM: z
    .string()
    .default('3,6,12')
    .transform((s) =>
      s
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  BATCH_RESTAURANT_RADIUS_KM: z.coerce.number().positive().default(1.2),
  BATCH_MAX_DETOUR_KM: z.coerce.number().positive().default(2.0),

  // Gemini AI Support (free-tier Flash model; falls back to deterministic engine if empty)
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
});

export type AppConfig = z.infer<typeof configSchema>;

export const config: AppConfig = configSchema.parse(process.env);
