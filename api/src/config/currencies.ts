export const SUPPORTED_CURRENCIES = ["INR", "USD", "EUR"] as const;

export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];
