export interface PendingAttempt {
  signature: string;
  key: string;
}

export function resolveAttemptKey(
  current: PendingAttempt | null,
  signature: string,
  generateKey: () => string = () => crypto.randomUUID()
): PendingAttempt {
  if (current && current.signature === signature) {
    return current;
  }
  return {
    signature,
    key: generateKey()
  };
}

export function isRetryableAttemptError(error: unknown): boolean {
  if (error instanceof TypeError) {
    return true;
  }
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") {
      return status === 409 || status >= 500;
    }
  }
  return false;
}
