/**
 * Reed–Solomon over GF(256), as the pictures use it (M12): the field of QR codes (primitive
 * polynomial x^8 + x^4 + x^3 + x^2 + 1, 0x11D, generator α = 2) and a generator polynomial whose
 * roots are α^0 … α^(paritySize − 1). Codewords are systematic: the data bytes, then the parity.
 * Byte i of an n-byte codeword is the coefficient of x^(n−1−i).
 *
 * A codeword with `paritySize` parity bytes is corrected when at most ⌊paritySize / 2⌋ of its bytes
 * are wrong (errors at unknown places; no erasures). Anything more is refused, not guessed: the
 * decoder returns null unless it found exactly as many errors as its locator's degree, and the
 * corrected word checks out.
 *
 * Part of the picture format, which is frozen: changing any of this strands every picture made.
 */

const PRIMITIVE = 0x11d;

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= PRIMITIVE;
  }
  // Doubled, so a product's exponent needs no reduction modulo 255.
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255] ?? 0;
}

const exp = (i: number): number => EXP[i] ?? 0;
const log = (x: number): number => LOG[x] ?? 0;

function mul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : exp(log(a) + log(b));
}

function div(a: number, b: number): number {
  if (b === 0) throw new RangeError('division by zero in GF(256)');
  return a === 0 ? 0 : exp(log(a) + 255 - log(b));
}

/** α^power, for any whole power (negative too). */
function alphaPow(power: number): number {
  return exp(((power % 255) + 255) % 255);
}

// Polynomials below are arrays of coefficients, lowest power first, unless named otherwise.

/** p(x) at `x`. */
function evaluate(p: readonly number[], x: number): number {
  let y = 0;
  for (let i = p.length - 1; i >= 0; i--) y = mul(y, x) ^ (p[i] ?? 0);
  return y;
}

/** The generator ∏ (x − α^i) for i < paritySize, highest power first (a leading 1). */
function generator(paritySize: number): Uint8Array {
  let g = [1];
  for (let i = 0; i < paritySize; i++) {
    const next = new Array<number>(g.length + 1).fill(0);
    const root = alphaPow(i);
    for (let j = 0; j < g.length; j++) {
      const c = g[j] ?? 0;
      next[j] = (next[j] ?? 0) ^ c;
      next[j + 1] = (next[j + 1] ?? 0) ^ mul(c, root);
    }
    g = next;
  }
  return Uint8Array.from(g);
}

const generators = new Map<number, Uint8Array>();

function checkSizes(length: number, paritySize: number): void {
  if (!Number.isInteger(paritySize) || paritySize < 2) {
    throw new RangeError('paritySize must be a whole number from 2');
  }
  if (length > 255) throw new RangeError('a codeword holds at most 255 bytes');
}

/** `data` followed by `paritySize` parity bytes. */
export function rsEncode(data: Uint8Array, paritySize: number): Uint8Array {
  checkSizes(data.length + paritySize, paritySize);
  let g = generators.get(paritySize);
  if (!g) {
    g = generator(paritySize);
    generators.set(paritySize, g);
  }
  // Synthetic division of data·x^paritySize by g; the remainder is the parity.
  const out = new Uint8Array(data.length + paritySize);
  out.set(data);
  for (let i = 0; i < data.length; i++) {
    const c = out[i] ?? 0;
    if (c === 0) continue;
    for (let j = 1; j < g.length; j++) out[i + j] = (out[i + j] ?? 0) ^ mul(g[j] ?? 0, c);
  }
  out.set(data);
  return out;
}

/** S_j = c(α^j) for j < paritySize; all zero exactly when `word` is a codeword. */
function syndromes(word: Uint8Array, paritySize: number): number[] {
  const n = word.length;
  const s: number[] = [];
  for (let j = 0; j < paritySize; j++) {
    const x = alphaPow(j);
    let y = 0;
    for (let i = 0; i < n; i++) y = mul(y, x) ^ (word[i] ?? 0); // Horner, highest power first
    s.push(y);
  }
  return s;
}

/** Berlekamp–Massey: the shortest error locator Λ(x) (Λ(0) = 1) that generates the syndromes. */
function errorLocator(s: readonly number[]): number[] {
  let c = [1];
  let b = [1];
  let length = 0;
  let shift = 1;
  let last = 1;
  for (let n = 0; n < s.length; n++) {
    let d = s[n] ?? 0;
    for (let i = 1; i <= length; i++) d ^= mul(c[i] ?? 0, s[n - i] ?? 0);
    if (d === 0) {
      shift++;
      continue;
    }
    const scale = div(d, last);
    const next = c.slice();
    for (let i = 0; i < b.length; i++) {
      next[i + shift] = (next[i + shift] ?? 0) ^ mul(scale, b[i] ?? 0);
    }
    if (2 * length <= n) {
      b = c;
      length = n + 1 - length;
      last = d;
      shift = 1;
    } else {
      shift++;
    }
    c = next;
  }
  // Trailing zeros past the locator's degree carry nothing.
  while (c.length > 1 && c[c.length - 1] === 0) c.pop();
  return c.length - 1 === length ? c : [];
}

/**
 * The codeword nearest `word`, or null when more than ⌊paritySize / 2⌋ bytes are wrong (as far as
 * any decoder can tell). Returns a corrected copy; `word` isn't changed.
 */
export function rsDecode(word: Uint8Array, paritySize: number): Uint8Array | null {
  checkSizes(word.length, paritySize);
  if (word.length <= paritySize) throw new RangeError('a codeword needs data bytes');
  const n = word.length;
  const s = syndromes(word, paritySize);
  if (s.every((v) => v === 0)) return word.slice();

  const locator = errorLocator(s);
  const errors = locator.length - 1;
  if (errors < 1 || errors > paritySize / 2) return null;

  // Chien search: an error at byte i has the locator X = α^(n−1−i), a root of Λ at X⁻¹.
  const positions: number[] = [];
  for (let i = 0; i < n; i++) {
    if (evaluate(locator, alphaPow(-(n - 1 - i))) === 0) positions.push(i);
  }
  if (positions.length !== errors) return null;

  // Forney, for roots from α^0: Y = X · Ω(X⁻¹) / Λ'(X⁻¹), with Ω = S·Λ mod x^paritySize.
  const omega = new Array<number>(paritySize).fill(0);
  for (let i = 0; i < paritySize; i++) {
    for (let j = 0; j <= i && j < locator.length; j++) {
      omega[i] = (omega[i] ?? 0) ^ mul(s[i - j] ?? 0, locator[j] ?? 0);
    }
  }
  // The formal derivative: in characteristic 2 only odd powers survive.
  const derivative = locator.slice(1).map((c, i) => (i % 2 === 0 ? c : 0));

  const out = word.slice();
  for (const i of positions) {
    const x = alphaPow(n - 1 - i);
    const xInverse = alphaPow(-(n - 1 - i));
    const denominator = evaluate(derivative, xInverse);
    if (denominator === 0) return null;
    const magnitude = mul(x, div(evaluate(omega, xInverse), denominator));
    if (magnitude === 0) return null;
    out[i] = (out[i] ?? 0) ^ magnitude;
  }
  return syndromes(out, paritySize).every((v) => v === 0) ? out : null;
}
