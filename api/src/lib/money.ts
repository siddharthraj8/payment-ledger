import { z } from "zod";
import { env } from "../config/env.js";

const DEFAULT_MAX_AMOUNT_MINOR = BigInt(env.MAX_AMOUNT_MINOR);

export function createPositiveMinorAmountSchema(maxAmountMinor: bigint) {
  return z.unknown().transform((value, ctx): bigint => {
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value) || value <= 0) {
        ctx.addIssue({
          code: "custom",
          message: "Amount must be a positive integer"
        });
        return z.NEVER;
      }
      const parsed = BigInt(value);
      if (parsed > maxAmountMinor) {
        ctx.addIssue({
          code: "custom",
          message: "Amount exceeds maximum transaction limit"
        });
        return z.NEVER;
      }
      return parsed;
    }

    if (typeof value === "string") {
      if (!/^[1-9]\d*$/.test(value)) {
        ctx.addIssue({
          code: "custom",
          message: "Amount must be a positive integer"
        });
        return z.NEVER;
      }
      const parsed = BigInt(value);
      if (parsed > maxAmountMinor) {
        ctx.addIssue({
          code: "custom",
          message: "Amount exceeds maximum transaction limit"
        });
        return z.NEVER;
      }
      return parsed;
    }

    ctx.addIssue({
      code: "custom",
      message: "Amount must be a positive integer"
    });
    return z.NEVER;
  });
}

export const positiveMinorAmountSchema = createPositiveMinorAmountSchema(DEFAULT_MAX_AMOUNT_MINOR);
