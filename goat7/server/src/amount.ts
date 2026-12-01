export type AmountResult =
  | { ok: true; canonical: string; minor: number }
  | { ok: false; error: string };

const CANONICAL = /^\d{1,15}(\.\d{1,2})?$/;
const MAX_MINOR = 999_999_999_999_00;

const EXPONENTS: Record<string, number> = {
  VES: 2,
  ARS: 2,
  COP: 2,
  USD: 2,
  EUR: 2,
};

export function exponentOf(currency: string): number {
  return EXPONENTS[currency.toUpperCase()] ?? 2;
}

export function parseAmount(raw: string, currency = "VES"): AmountResult {
  const text = String(raw).trim();
  if (!CANONICAL.test(text)) {
    return { ok: false, error: "monto invalido: usa punto decimal, hasta 2 decimales" };
  }
  const exponent = exponentOf(currency);
  const [integerPart = "0", fractionPart = ""] = text.split(".");
  const fraction = fractionPart.padEnd(exponent, "0").slice(0, exponent);
  const minorBig = BigInt(integerPart) * 10n ** BigInt(exponent) + BigInt(fraction || "0");
  if (minorBig > BigInt(MAX_MINOR)) {
    return { ok: false, error: "monto demasiado grande" };
  }
  return {
    ok: true,
    canonical: `${BigInt(integerPart).toString()}.${fraction}`,
    minor: Number(minorBig),
  };
}

export function formatMinor(minor: number, currency = "VES"): string {
  const exponent = exponentOf(currency);
  const negative = minor < 0;
  const abs = Math.abs(Math.trunc(minor));
  const base = 10 ** exponent;
  const integer = Math.floor(abs / base);
  const fraction = String(abs % base).padStart(exponent, "0");
  return `${negative ? "-" : ""}${integer}.${fraction}`;
}

export function displayMinor(minor: number, currency = "VES"): string {
  const [integer = "0", fraction = "00"] = formatMinor(minor, currency).split(".");
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${grouped},${fraction}`;
}
