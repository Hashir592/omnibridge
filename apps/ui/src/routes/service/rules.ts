/** Excluded SKUs as text, one on each line (CS-5). The limits are the server's. */
export const MAX_SKUS = 500;
const MAX_LENGTH = 100;

export function readSkus(text: string): { skus: string[]; error: string | undefined } {
  const skus = [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    ),
  ];
  const long = skus.find((s) => s.length > MAX_LENGTH);
  if (long !== undefined)
    return {
      skus,
      error: `A SKU has at most ${String(MAX_LENGTH)} characters. This one is longer: ${long.slice(0, 30)}…`,
    };
  if (skus.length > MAX_SKUS)
    return {
      skus,
      error: `At most ${String(MAX_SKUS)} SKUs. This list has ${String(skus.length)}.`,
    };
  return { skus, error: undefined };
}
