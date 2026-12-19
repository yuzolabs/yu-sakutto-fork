import { afterEach, describe, expect, it } from 'vitest';
import { EngineError } from '@sakutto/core/engine/errors';
import { decodeOcrImage, encodeOcrImage } from '@/engine/ocr/codec';

const bytes = [0, 1, 2, 255, 10, 20, 30, 255];
const image = { width: 2, height: 1, data: new Uint8ClampedArray(bytes) };
// Canonical base64 for `bytes` (8 bytes -> 12 chars with one pad).
const canonical = 'AAEC/woUHv8=';

const proto = Uint8Array.prototype as unknown as Record<string, unknown>;
const ctor = Uint8Array as unknown as Record<string, unknown>;
const originalToBase64 = proto.toBase64;
const originalFromBase64 = ctor.fromBase64;

function restoreNative(): void {
  if (originalToBase64 === undefined) delete proto.toBase64;
  else proto.toBase64 = originalToBase64;
  if (originalFromBase64 === undefined) delete ctor.fromBase64;
  else ctor.fromBase64 = originalFromBase64;
}

function withoutNative(): void {
  delete proto.toBase64;
  delete ctor.fromBase64;
}

function installNativeEncode(): void {
  proto.toBase64 = function (this: Uint8Array<ArrayBufferLike>) {
    let binary = '';
    const chunk = 0x8000;
    for (let offset = 0; offset < this.length; offset += chunk) {
      binary += String.fromCharCode(...this.subarray(offset, offset + chunk));
    }
    return btoa(binary);
  };
}

// Mock native decoder returning a view over a larger padded buffer, so the
// clamped conversion must respect byteOffset/byteLength (and not copy).
function installNativeDecode(counter: { calls: number }): void {
  ctor.fromBase64 = (input: string) => {
    counter.calls++;
    const binary = atob(input);
    const padded = new Uint8Array(binary.length + 3);
    padded[0] = 99;
    padded[1] = 98;
    for (let index = 0; index < binary.length; index++) {
      padded[index + 2] = binary.charCodeAt(index);
    }
    padded[binary.length + 2] = 77;
    return padded.subarray(2, 2 + binary.length);
  };
}

function expectInvalidInput(fn: () => unknown, message: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe('invalid-input');
    expect((error as EngineError).retryable).toBe(false);
    expect((error as EngineError).message).toBe(message);
    return;
  }
  throw new Error('expected decodeOcrImage to throw');
}

afterEach(() => {
  restoreNative();
});

describe('OCR image codec native base64 fast paths', () => {
  it('encodes identically with mocked native toBase64 and with the btoa fallback', () => {
    withoutNative();
    const fallback = encodeOcrImage(image);
    expect(fallback).toEqual({ width: 2, height: 1, data: canonical });

    installNativeEncode();
    expect(encodeOcrImage(image)).toEqual(fallback);
  });

  it('encodes only a nonzero-offset subarray, identically in both modes', () => {
    const backing = new Uint8ClampedArray([9, 9, ...bytes, 7, 7]);
    const view = { width: 2, height: 1, data: backing.subarray(2, 2 + bytes.length) };

    withoutNative();
    const fallback = encodeOcrImage(view);
    expect(fallback.data).toBe(canonical);

    installNativeEncode();
    expect(encodeOcrImage(view)).toEqual(fallback);
  });

  it('falls back when native toBase64 throws', () => {
    proto.toBase64 = () => {
      throw new TypeError('mock native failure');
    };
    expect(encodeOcrImage(image).data).toBe(canonical);
  });

  it('decodes identically with mocked native fromBase64 and with the atob fallback', () => {
    const payload = { width: 2, height: 1, data: canonical };

    withoutNative();
    expect(decodeOcrImage(payload)).toEqual(image);

    const counter = { calls: 0 };
    installNativeDecode(counter);
    const decoded = decodeOcrImage(payload);
    expect(counter.calls).toBe(1);
    expect(decoded).toEqual(image);
    // The clamped result is a no-copy view over the native result's buffer.
    expect(decoded.data.buffer.byteLength).toBe(bytes.length + 3);
    expect(decoded.data.byteOffset).toBe(2);
  });

  it('falls back to atob when native fromBase64 throws or returns a wrong length', () => {
    const payload = { width: 2, height: 1, data: canonical };

    ctor.fromBase64 = () => {
      throw new SyntaxError('mock native failure');
    };
    expect(decodeOcrImage(payload)).toEqual(image);

    ctor.fromBase64 = () => new Uint8Array(1);
    expect(decodeOcrImage(payload)).toEqual(image);
  });

  it('keeps forgiving atob semantics for unpadded and whitespace input without calling native', () => {
    const counter = { calls: 0 };
    installNativeDecode(counter);

    // Unpadded: length differs from the canonical 12, so native must be skipped.
    expect(decodeOcrImage({ width: 2, height: 1, data: canonical.replace(/=+$/, '') })).toEqual(
      image,
    );
    expect(decodeOcrImage({ width: 2, height: 1, data: `${canonical}\n` })).toEqual(image);
    expect(counter.calls).toBe(0);
  });

  it('preserves the original errors for invalid characters and length mismatches in both modes', () => {
    const invalidChars = { width: 2, height: 1, data: 'AAEC/woUHv*=' };
    const wrongLength = { width: 2, height: 1, data: 'AAEC/woUHw==' };

    withoutNative();
    expectInvalidInput(() => decodeOcrImage(invalidChars), 'The OCR image is not valid base64.');
    expectInvalidInput(
      () => decodeOcrImage(wrongLength),
      'The OCR image byte length does not match its size.',
    );

    const counter = { calls: 0 };
    installNativeDecode(counter);
    expectInvalidInput(() => decodeOcrImage(invalidChars), 'The OCR image is not valid base64.');
    // Native returns a short view; the codec must fall through to the length error.
    expectInvalidInput(
      () => decodeOcrImage(wrongLength),
      'The OCR image byte length does not match its size.',
    );
  });
});
