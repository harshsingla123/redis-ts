/**
 * RESP (REdis Serialization Protocol): streaming parser and encoder.
 * Reference: https://redis.io/docs/latest/develop/reference/protocol-spec/
 */

// TODO: model the RESP types (simple string, error, integer, bulk string, null, array, ...).
export type RespValue = unknown;

/**
 * Streaming parser: TCP delivers arbitrary chunks, so a single frame may span
 * several chunks and one chunk may hold several frames.
 */
export class RespParser {
  /**
   * Appends a chunk and returns every frame that is now complete.
   */
  feed(_chunk: Buffer): RespValue[] {
    // TODO: buffer partial input, parse complete frames, keep the remainder.
    throw new Error('Not implemented');
  }
}

/**
 * Serialises a reply into RESP bytes.
 */
export function encode(_value: RespValue): Buffer {
  // TODO: encode each RESP type.
  throw new Error('Not implemented');
}
