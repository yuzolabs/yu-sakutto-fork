import { EngineError } from '@sakutto/core/engine/errors';
import type { OcrImagePayload } from '@/engine/offscreen/protocol';

export interface DecodedOcrImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export function decodeOcrImage(payload: OcrImagePayload): DecodedOcrImage {
  const expected = payload.width * payload.height * 4;
  // Native fast path only for the exact canonical length for `expected` bytes.
  // Anything else (unpadded, whitespace, wrong size) keeps the forgiving atob
  // semantics below, and a native throw or length mismatch falls through to it
  // so errors stay identical to the original path.
  if (
    typeof Uint8Array.fromBase64 === 'function' &&
    payload.data.length === Math.ceil(expected / 3) * 4
  ) {
    try {
      const decoded = Uint8Array.fromBase64(payload.data);
      if (decoded.byteLength === expected) {
        return {
          width: payload.width,
          height: payload.height,
          data: new Uint8ClampedArray(decoded.buffer, decoded.byteOffset, decoded.byteLength),
        };
      }
    } catch {
      // Fall through to the atob path for the original error.
    }
  }
  let binary: string;
  try {
    binary = atob(payload.data);
  } catch (error) {
    throw new EngineError('invalid-input', 'The OCR image is not valid base64.', {
      cause: error,
      retryable: false,
    });
  }
  if (binary.length !== expected) {
    throw new EngineError('invalid-input', 'The OCR image byte length does not match its size.', {
      retryable: false,
    });
  }
  const data = new Uint8ClampedArray(expected);
  for (let index = 0; index < expected; index++) data[index] = binary.charCodeAt(index);
  return { width: payload.width, height: payload.height, data };
}

export function encodeOcrImage(image: DecodedOcrImage): OcrImagePayload {
  if (typeof Uint8Array.prototype.toBase64 === 'function') {
    try {
      const bytes = new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength);
      return { width: image.width, height: image.height, data: bytes.toBase64() };
    } catch {
      // Fall through to the btoa path.
    }
  }
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < image.data.length; offset += chunk) {
    binary += String.fromCharCode(...image.data.subarray(offset, offset + chunk));
  }
  return { width: image.width, height: image.height, data: btoa(binary) };
}
