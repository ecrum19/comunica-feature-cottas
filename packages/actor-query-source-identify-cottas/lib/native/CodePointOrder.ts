/**
 * Compare two strings in Unicode code point order, which is the byte order of their UTF-8 encoding.
 *
 * JavaScript's `<` compares UTF-16 code units, which disagrees with code point order when a
 * surrogate pair (U+10000 and above) meets a character from U+E000–U+FFFF. Parquet statistics and
 * the row order of COTTAS files are both unsigned byte orders, so every comparison of stored values
 * goes through this function.
 */
export function compareCodePoints(left: string, right: string): number {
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
