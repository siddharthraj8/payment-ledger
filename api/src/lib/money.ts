import { z } from "zod";

const MAX_PG_BIGINT = 9223372036854775807n;

export const positiveMinorAmountSchema = z
  .unknown()
  .transform((value, ctx): bigint => {
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value) || value <= 0) {
        ctx.addIssue({
          code: "custom",
          message: "Amount must be a positive integer"
        });
        return z.NEVER;
      }
      return BigInt(value);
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
      if (parsed > MAX_PG_BIGINT) {
        ctx.addIssue({
          code: "custom",
          message: "Amount exceeds maximum supported integer"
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
