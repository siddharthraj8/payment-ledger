import type { SupportedCurrency } from "../lib/money.ts";

export type UserRole = "user" | "admin";
export type TransactionType = "deposit" | "withdrawal" | "transfer" | "reversal";

export interface UserDto {
  id: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

export interface AuthResponse {
  user: UserDto;
  token: string;
}

export interface AccountDto {
  id: string;
  userId: string | null;
  name: string;
  kind: "wallet" | "system";
  currency: SupportedCurrency;
  balanceMinor: string;
  createdAt: string;
}

export interface PostedTransactionDto {
  id: string;
  type: TransactionType;
  description: string | null;
  reversesId: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface PostedEntryDto {
  id: string;
  transactionId: string;
  accountId: string;
  amountMinor: string;
  createdAt: string;
}

export interface WalletTxResponse {
  transaction: PostedTransactionDto;
  entries: PostedEntryDto[];
  balanceMinor: string;
}

export interface ReversalResponse {
  transaction: PostedTransactionDto;
  entries: PostedEntryDto[];
}

export interface HistoryItemDto {
  entryId: string;
  transactionId: string;
  type: TransactionType;
  amountMinor: string;
  description: string | null;
  reversesId: string | null;
  createdAt: string;
}

export interface HistoryResponse {
  items: HistoryItemDto[];
  nextCursor: string | null;
}

interface ApiErrorPayload {
  error?: {
    code?: string;
    message?: string;
    requestId?: string;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;

  constructor(status: number, code: string, message: string, requestId: string | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

const rawBaseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "";
const API_BASE_URL = rawBaseUrl.replace(/\/+$/, "");

async function requestJson<T>(
  path: string,
  options: {
    method: "GET" | "POST";
    token?: string;
    idempotencyKey?: string;
    body?: unknown;
  }
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.idempotencyKey) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });

  let parsedBody: unknown;
  try {
    parsedBody = await response.json();
  } catch {
    parsedBody = null;
  }

  if (!response.ok) {
    const payload = (parsedBody ?? {}) as ApiErrorPayload;
    throw new ApiError(
      response.status,
      payload.error?.code ?? "HTTP_ERROR",
      payload.error?.message ?? `Request failed with status ${String(response.status)}`,
      payload.error?.requestId ?? null
    );
  }

  return parsedBody as T;
}

export const apiClient = {
  register(email: string, password: string): Promise<AuthResponse> {
    return requestJson<AuthResponse>("/auth/register", {
      method: "POST",
      body: { email, password }
    });
  },

  login(email: string, password: string): Promise<AuthResponse> {
    return requestJson<AuthResponse>("/auth/login", {
      method: "POST",
      body: { email, password }
    });
  },

  createAccount(
    token: string,
    input: { name: string; currency: SupportedCurrency }
  ): Promise<{ account: AccountDto }> {
    return requestJson<{ account: AccountDto }>("/accounts", {
      method: "POST",
      token,
      body: input
    });
  },

  listAccounts(token: string): Promise<{ accounts: AccountDto[] }> {
    return requestJson<{ accounts: AccountDto[] }>("/accounts", {
      method: "GET",
      token
    });
  },

  getAccount(token: string, accountId: string): Promise<{ account: AccountDto }> {
    return requestJson<{ account: AccountDto }>(`/accounts/${accountId}`, {
      method: "GET",
      token
    });
  },

  deposit(
    token: string,
    idempotencyKey: string,
    input: { accountId: string; amountMinor: string; description?: string }
  ): Promise<WalletTxResponse> {
    return requestJson<WalletTxResponse>("/deposits", {
      method: "POST",
      token,
      idempotencyKey,
      body: input
    });
  },

  withdraw(
    token: string,
    idempotencyKey: string,
    input: { accountId: string; amountMinor: string; description?: string }
  ): Promise<WalletTxResponse> {
    return requestJson<WalletTxResponse>("/withdrawals", {
      method: "POST",
      token,
      idempotencyKey,
      body: input
    });
  },

  transfer(
    token: string,
    idempotencyKey: string,
    input: {
      fromAccountId: string;
      toAccountId: string;
      amountMinor: string;
      description?: string;
    }
  ): Promise<WalletTxResponse> {
    return requestJson<WalletTxResponse>("/transfers", {
      method: "POST",
      token,
      idempotencyKey,
      body: input
    });
  },

  reverseTransaction(
    token: string,
    idempotencyKey: string,
    transactionId: string,
    description?: string
  ): Promise<ReversalResponse> {
    return requestJson<ReversalResponse>(`/transactions/${transactionId}/reverse`, {
      method: "POST",
      token,
      idempotencyKey,
      body: description ? { description } : {}
    });
  },

  listAccountTransactions(
    token: string,
    accountId: string,
    params: {
      cursor?: string;
      limit?: number;
      type?: TransactionType;
      from?: string;
      to?: string;
    } = {}
  ): Promise<HistoryResponse> {
    const query = new URLSearchParams();
    if (params.cursor) {
      query.set("cursor", params.cursor);
    }
    if (params.limit !== undefined) {
      query.set("limit", String(params.limit));
    }
    if (params.type) {
      query.set("type", params.type);
    }
    if (params.from) {
      query.set("from", params.from);
    }
    if (params.to) {
      query.set("to", params.to);
    }
    const suffix = query.toString();
    const path = suffix
      ? `/accounts/${accountId}/transactions?${suffix}`
      : `/accounts/${accountId}/transactions`;
    return requestJson<HistoryResponse>(path, {
      method: "GET",
      token
    });
  }
};
