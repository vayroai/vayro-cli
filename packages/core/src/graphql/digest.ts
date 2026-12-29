import { canonicalJson } from "../canonical";
import type { GraphqlPlan } from "../importers/assisted/graphql";

const primes = (count: number): number[] => {
  const found: number[] = [];
  for (let n = 2; found.length < count; n++) if (found.every((p) => n % p)) found.push(n);
  return found;
};
/** The first 32 bits of the fraction, which is how SHA-256 defines its constants. */
const fraction = (n: number) => ((n - Math.floor(n)) * 2 ** 32) | 0;
const K = primes(64).map((p) => fraction(Math.cbrt(p)));
const START = primes(8).map((p) => fraction(Math.sqrt(p)));

/**
 * SHA-256 without `await`. `validateConfig` is synchronous wherever it runs, and
 * WebCrypto is not. The tests compare it with WebCrypto.
 */
export function sha256HexSync(input: string): string {
  const text = new TextEncoder().encode(input);
  const bytes = new Uint8Array(((text.length + 72) >> 6) << 6);
  bytes.set(text);
  bytes[text.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(bytes.length - 8, Math.floor(text.length / 2 ** 29));
  view.setUint32(bytes.length - 4, (text.length << 3) >>> 0);

  const rotate = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  const state = [...START];
  const w = new Int32Array(64);
  for (let at = 0; at < bytes.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(at + i * 4);
    for (let i = 16; i < 64; i++) {
      const [x, y] = [w[i - 15], w[i - 2]];
      w[i] = w[i - 16] + (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3)) + w[i - 7] + (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [a, b, c, d, e, f, g, h] = [(t1 + t2) | 0, a, b, c, (d + t1) | 0, e, f, g];
    }
    [a, b, c, d, e, f, g, h].forEach((value, i) => { state[i] = (state[i] + value) | 0; });
  }
  return state.map((word) => (word >>> 0).toString(16).padStart(8, "0")).join("");
}

/**
 * Identifies one query for one endpoint: everything the API receives and
 * everything a client is told about it. The rest of a plan is either fixed or
 * follows from the query, and `verifyPlan` checks it.
 */
export function selectionDigest(endpoint: string, plan: GraphqlPlan): string {
  const { id, name, title, description, operationName, query, variablesSchema } = plan;
  // Through JSON first, so absent and undefined fields hash the same.
  return sha256HexSync(canonicalJson(JSON.parse(JSON.stringify({
    kind: "graphql_selection/1", endpoint, id, name, title, description, operationName, query, variablesSchema,
  }))));
}
