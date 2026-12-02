import { compareCodePoints, comparePrefix } from '../../lib/native/CodePointOrder';

/** A deterministic pseudo-random generator, so that failures reproduce. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/** Characters from the ranges where UTF-16 and code point order disagree, and plain ASCII. */
const RANGES: [number, number][] = [
  [ 0x20, 0x7E ],
  [ 0x80, 0x7FF ],
  [ 0xE000, 0xFFFF ],
  [ 0x10000, 0x10FFFF ],
];

describe('compareCodePoints', () => {
  it('orders random strings as their UTF-8 bytes are ordered', () => {
    const next = random(42);
    const character = (): string => {
      const [ low, high ] = RANGES[Math.floor(next() * RANGES.length)];
      return String.fromCodePoint(low + Math.floor(next() * (high - low + 1)));
    };
    const text = (): string => Array.from({ length: Math.floor(next() * 4) }, character).join('');
    for (let index = 0; index < 20_000; index++) {
      // A shared prefix makes the strings differ deeper in.
      const prefix = text();
      const left = prefix + text();
      const right = prefix + text();
      expect(Math.sign(compareCodePoints(left, right)))
        .toBe(Math.sign(Buffer.compare(Buffer.from(left), Buffer.from(right))));
    }
  });

  it('puts astral characters after the private use area, unlike JavaScript', () => {
    expect('\u{1F600}' < '').toBe(true);
    expect(compareCodePoints('\u{1F600}', '')).toBeGreaterThan(0);
    expect(compareCodePoints('a', 'ab')).toBeLessThan(0);
    expect(compareCodePoints('ab', 'ab')).toBe(0);
  });
});

describe('comparePrefix', () => {
  it('treats every string with the prefix as equal to it', () => {
    expect(comparePrefix('"hi"@en', '"hi"@')).toBe(0);
    expect(comparePrefix('"ha"', '"hi"@')).toBeLessThan(0);
    expect(comparePrefix('"hz"', '"hi"@')).toBeGreaterThan(0);
    expect(comparePrefix('"hi"', '"hi"@')).toBeLessThan(0);
  });
});
