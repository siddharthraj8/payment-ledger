export const SUPPORTED_CURRENCIES = ["INR", "USD", "EUR"] as const;

export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

const CURRENCY_SYMBOLS: Record<string, string> = {
  INR: "₹",
  USD: "$",
  EUR: "€"
};

export function parseMajorToMinorString(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    return null;
  }
  const [wholePart = "0", fracPart = ""] = trimmed.split(".");
  const fracPadded = fracPart.padEnd(2, "0");
  const minor = BigInt(wholePart) * 100n + BigInt(fracPadded);
  if (minor <= 0n) {
    return null;
  }
  return minor.toString();
}

export function formatMinorAmount(minorStr: string, currency: string): string {
  const amount = BigInt(minorStr);
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = abs / 100n;
  const fraction = (abs % 100n).toString().padStart(2, "0");
  const formattedWhole = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const symbol = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  return `${negative ? "-" : ""}${symbol}${formattedWhole}.${fraction}`;
}

export function formatSignedMinorAmount(minorStr: string, currency: string): string {
  const amount = BigInt(minorStr);
  const formatted = formatMinorAmount(minorStr, currency);
  return amount > 0n ? `+${formatted}` : formatted;
}
