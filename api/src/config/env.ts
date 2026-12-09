import "dotenv/config";
import { z } from "zod";

const MAX_PG_BIGINT = 9223372036854775807n;

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url(),
  TEST_DATABASE_URL: z.url().optional(),
  JWT_SECRET: z.string().min(32),
  JWT_EXPIRES_IN: z.string().min(1).default("1h"),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60000),
  RATE_LIMIT_MAX_WRITE: z.coerce.number().int().min(1).default(120),
  MAX_AMOUNT_MINOR: z
    .string()
    .regex(/^[1-9]\d*$/)
    .refine((value) => BigInt(value) <= MAX_PG_BIGINT, {
      error: "MAX_AMOUNT_MINOR exceeds maximum supported bigint"
    })
    .default("10000000000000000"),
  CORS_ORIGIN: z.string().default("http://localhost:5173")
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(rawEnv: NodeJS.ProcessEnv): Env {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

export const env = parseEnv(process.env);
