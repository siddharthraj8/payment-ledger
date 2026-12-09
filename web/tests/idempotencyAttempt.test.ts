import { describe, expect, it } from "vitest";
import { isRetryableAttemptError, resolveAttemptKey } from "../src/lib/idempotencyAttempt.ts";

describe("idempotency attempt key lifecycle", () => {
  it("creates a fresh key per new attempt and reuses it on retry of the same attempt", () => {
    let counter = 0;
    const nextKey = () => {
      counter += 1;
      return `key-${String(counter)}`;
    };

    const firstAttempt = resolveAttemptKey(null, "transfer:a->b:1000", nextKey);
    expect(firstAttempt.key).toBe("key-1");

    const retrySameAttempt = resolveAttemptKey(firstAttempt, "transfer:a->b:1000", nextKey);
    expect(retrySameAttempt.key).toBe("key-1");

    const editedFormAttempt = resolveAttemptKey(firstAttempt, "transfer:a->b:2000", nextKey);
    expect(editedFormAttempt.key).toBe("key-2");

    const afterSuccessAttempt = resolveAttemptKey(null, "transfer:a->b:1000", nextKey);
    expect(afterSuccessAttempt.key).toBe("key-3");
  });

  it("treats network errors, 409, and 5xx as retryable while 400 and 422 clear the key", () => {
    expect(isRetryableAttemptError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isRetryableAttemptError({ status: 409 })).toBe(true);
    expect(isRetryableAttemptError({ status: 500 })).toBe(true);
    expect(isRetryableAttemptError({ status: 503 })).toBe(true);
    expect(isRetryableAttemptError({ status: 400 })).toBe(false);
    expect(isRetryableAttemptError({ status: 422 })).toBe(false);
  });
});
