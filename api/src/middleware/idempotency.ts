import { createHash } from "node:crypto";
import type { Request, RequestHandler } from "express";
import type { ISql } from "postgres";
import { AppError } from "../lib/errors.js";
import { getAuthContext } from "./auth.js";

const DEFAULT_STALE_IN_PROGRESS_MS = 60_000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export interface IdempotentResponse<T extends object = object> {
  statusCode: number;
  body: T;
}

export interface IdempotencyOptions {
  staleInProgressMs?: number;
}

interface IdempotencyRecordRow {
  request_hash: string;
  status_code: number | null;
  response_body: unknown;
  is_stale: boolean;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const sortedEntries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([keyA], [keyB]) => (keyA < keyB ? -1 : keyA > keyB ? 1 : 0))
    .map(([key, entryValue]) => [key, canonicalizeValue(entryValue)] as const);
  return Object.fromEntries(sortedEntries);
}

export function hashIdempotencyRequest(req: Request): string {
  const rawBody: unknown = (req as { body?: unknown }).body ?? null;
  const payload = canonicalizeValue({
    method: req.method,
    path: `${req.baseUrl}${req.path}`,
    body: rawBody
  });
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function extractIdempotencyKey(req: Request): string {
  const rawHeader = req.headers["idempotency-key"];
  if (typeof rawHeader !== "string") {
    throw new AppError(
      400,
      "MISSING_IDEMPOTENCY_KEY",
      "Idempotency-Key header is required"
    );
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new AppError(
      400,
      "INVALID_IDEMPOTENCY_KEY",
      "Idempotency-Key header must be a non-empty string up to 255 characters"
    );
  }
  return trimmed;
}

export function withIdempotency(
  db: ISql,
  handler: (req: Request) => Promise<IdempotentResponse>,
  options: IdempotencyOptions = {}
): RequestHandler {
  const staleInProgressMs = options.staleInProgressMs ?? DEFAULT_STALE_IN_PROGRESS_MS;

  return async (req, res) => {
    const auth = getAuthContext(req);
    const key = extractIdempotencyKey(req);
    const requestHash = hashIdempotencyRequest(req);

    let claimedKey = false;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const [claimed] = await db<{ key: string }[]>`
        INSERT INTO idempotency_keys (user_id, key, request_hash)
        VALUES (${auth.userId}, ${key}, ${requestHash})
        ON CONFLICT (user_id, key) DO NOTHING
        RETURNING key
      `;
      if (claimed) {
        claimedKey = true;
        break;
      }

      const [existing] = await db<IdempotencyRecordRow[]>`
        SELECT
          request_hash,
          status_code,
          response_body,
          (status_code IS NULL AND created_at <= now() - (${staleInProgressMs}::bigint * interval '1 millisecond')) AS is_stale
        FROM idempotency_keys
        WHERE user_id = ${auth.userId} AND key = ${key}
      `;
      if (!existing) {
        continue;
      }
      if (existing.request_hash !== requestHash) {
        throw new AppError(
          422,
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency key reused with a different request"
        );
      }
      if (existing.status_code === null) {
        if (existing.is_stale) {
          const deleted = await db<{ key: string }[]>`
            DELETE FROM idempotency_keys
            WHERE user_id = ${auth.userId}
              AND key = ${key}
              AND status_code IS NULL
              AND created_at <= now() - (${staleInProgressMs}::bigint * interval '1 millisecond')
            RETURNING key
          `;
          if (deleted.length > 0) {
            continue;
          }
        }
        throw new AppError(
          409,
          "IDEMPOTENCY_IN_PROGRESS",
          "Request with this idempotency key is already in progress"
        );
      }

      res.status(existing.status_code).json(existing.response_body);
      return;
    }

    if (!claimedKey) {
      throw new AppError(
        409,
        "IDEMPOTENCY_IN_PROGRESS",
        "Request with this idempotency key is already in progress"
      );
    }

    let handlerSucceeded = false;

    try {
      const result = await handler(req);
      handlerSucceeded = true;
      await db`
        UPDATE idempotency_keys
        SET status_code = ${result.statusCode},
            response_body = ${db.json(result.body)}
        WHERE user_id = ${auth.userId} AND key = ${key}
      `;
      res.status(result.statusCode).json(result.body);
    } catch (error: unknown) {
      if (!handlerSucceeded) {
        await db`
          DELETE FROM idempotency_keys
          WHERE user_id = ${auth.userId}
            AND key = ${key}
            AND status_code IS NULL
        `.catch(() => undefined);
      }
      throw error;
    }
  };
}
