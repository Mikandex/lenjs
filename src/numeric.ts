import { Decimal } from 'decimal.js';
export function decimalCompare(left: unknown, right: unknown): number | null {
  if (left === null || right === null) return null;
  return new Decimal(String(left)).comparedTo(new Decimal(String(right)));
}
export function decimalSort(
  value: unknown,
  digits: unknown,
  places: unknown,
): string | null {
  if (value === null) return null;
  const decimal = new Decimal(String(value)),
    precision = Number(digits),
    scale = Number(places);
  const absolute = decimal
    .abs()
    .toFixed(scale)
    .replace('.', '')
    .padStart(precision, '0');
  return decimal.isNegative() && !decimal.isZero()
    ? '0' + absolute.replace(/\d/g, (digit) => String(9 - Number(digit)))
    : '1' + absolute;
}
