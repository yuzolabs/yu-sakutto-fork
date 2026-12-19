import { cp, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = join(import.meta.dirname, 'public');
await mkdir(join(publicDir, 'vendor'), { recursive: true });
await cp(
  dirname(fileURLToPath(import.meta.resolve('@sakutto/runtime-wllama/assets/wllama.js'))),
  join(publicDir, 'vendor', 'wllama'),
  { recursive: true },
);
// The OCR runtime (WarpOCR) is embedded in the JavaScript bundle; only the dictionary
// needs to be served from the app origin.
await mkdir(join(publicDir, 'ocr'), { recursive: true });
const dictionaryPath = import.meta.resolve('@sakutto/ocr/assets/pp-ocrv6-chars.txt');
await cp(fileURLToPath(dictionaryPath), join(publicDir, 'ocr', 'pp-ocrv6-chars.txt'));
