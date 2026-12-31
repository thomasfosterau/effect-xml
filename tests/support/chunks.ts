/**
 * Splitting test input into chunks, for checking that chunk boundaries never
 * change the output.
 */

/** `s` in pieces of `size` characters (the last may be shorter); none for `""`. */
export const splitEvery = (text: string, size: number): ReadonlyArray<string> =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, index) =>
    text.slice(index * size, index * size + size),
  );

/** `bytes` in pieces of `size` bytes (the last may be shorter); none when empty. */
export const splitBytes = (bytes: Uint8Array, size: number): ReadonlyArray<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
    bytes.subarray(index * size, index * size + size),
  );

/** The bytes of `parts`, in order, as one array. */
export const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  parts.reduce((offset, part) => {
    out.set(part, offset);
    return offset + part.length;
  }, 0);
  return out;
};
