/** Matches a code point from U+D800 on: a surrogate, or a character from U+E000 up, astral ones included. */
const HIGH_CODE_POINT = /[\u{D800}-\u{10FFFF}]/u;

/**
 * Compare two strings in Unicode code point order, which is the byte order of their UTF-8 encoding.
 *
 * JavaScript's `<` compares UTF-16 code units, which disagrees with code point order when a
 * surrogate pair (U+10000 and above) meets a character from U+E000–U+FFFF. Parquet statistics and
 * the row order of COTTAS files are both unsigned byte orders, so every comparison of stored values
 * goes through this function.
 *
 * The two orders differ only between two code units from U+D800 up, so when either string has none,
 * the native comparison is exact, and about four times faster than comparing unit by unit.
 */
export function compareCodePoints(left: string, right: string): number {
  if (!HIGH_CODE_POINT.test(left) || !HIGH_CODE_POINT.test(right)) {
    return left < right ? -1 : (left === right ? 0 : 1);
  }
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    // Code units, not code points: surrogates are remapped below, which is cheaper than decoding.
    // eslint-disable-next-line unicorn/prefer-code-point -- see above
    let a = left.charCodeAt(index);
    // eslint-disable-next-line unicorn/prefer-code-point -- see above
    let b = right.charCodeAt(index);
    if (a !== b) {
      // Only units from U+D800 upwards need remapping: surrogates move above U+FFFF, and the
      // private use and specials block moves down into the gap they leave.
      if (a >= 0xD800 && b >= 0xD800) {
        a += a < 0xE000 ? 0x2000 : -0x800;
        b += b < 0xE000 ? 0x2000 : -0x800;
      }
      return a - b;
    }
  }
  return left.length - right.length;
}

/**
 * Compare `value` with every string that starts with `prefix`, as a group.
 *
 * Returns a negative number if `value` sorts before all of them, a positive one if after all of
 * them, and zero if it is one of them. The strings sharing a prefix are contiguous in any
 * lexicographic order, so this finds their range by binary search.
 */
export function comparePrefix(value: string, prefix: string): number {
  return value.startsWith(prefix) ? 0 : compareCodePoints(value, prefix);
}
