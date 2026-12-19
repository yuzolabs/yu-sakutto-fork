import { createTranslator } from '@sakutto/core';
import {
  AssetManager,
  createModelManager,
  DEFAULT_MODEL_ID,
  OCR_TIER_CATALOG,
} from '@sakutto/models';
import { openOpfsModelStore } from '@sakutto/models/browser';
import { createWebOcr } from '@sakutto/ocr/web';
import { createWllamaRuntime } from '@sakutto/runtime-wllama';
import './style.css';

function element<T extends HTMLElement>(selector: string): T {
  const target = document.querySelector<T>(selector);
  if (!target) throw new Error(`Missing example element: ${selector}`);
  return target;
}

const translationStatus = element('#translation-status');
const ocrStatus = element('#ocr-status');
const canvas = element<HTMLCanvasElement>('#preview');
const context = canvas.getContext('2d', { willReadFrequently: true });
if (!context) throw new Error('Could not open the sample canvas');

context.fillStyle = 'white';
context.fillRect(0, 0, canvas.width, canvas.height);
context.font = 'bold 35px sans-serif';
context.fillStyle = 'black';
context.fillText('LOCAL DOCUMENT', 24, 45);
context.font = '26px sans-serif';
context.fillText('The text stays on this device.', 24, 88);

const store = await openOpfsModelStore('sakutto-web-example');
const models = createModelManager({ store });
const ocrModels = new AssetManager({ store, bundles: OCR_TIER_CATALOG });
let translationRuntime: Awaited<ReturnType<typeof createWllamaRuntime>> | undefined;
let ocr: Awaited<ReturnType<typeof createWebOcr>> | undefined;

function progress(received: number, total: number): string {
  return `${(received / 2 ** 20).toFixed(1)} / ${(total / 2 ** 20).toFixed(1)} MiB`;
}

function action(selector: string, status: HTMLElement, run: () => Promise<void>) {
  const button = element<HTMLButtonElement>(selector);
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await run();
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      button.disabled = false;
    }
  });
}

action('#download-model', translationStatus, async () => {
  if (!element<HTMLInputElement>('#license').checked) {
    throw new Error('Accept the PLaMo Community License before downloading.');
  }
  await models.download(DEFAULT_MODEL_ID, {
    acceptLicense: 'plamo-community',
    onProgress: ({ received, total }) => {
      translationStatus.textContent = `Downloading model: ${progress(received, total)}`;
    },
  });
  translationStatus.textContent = 'Verified model ready.';
});

action('#translate', translationStatus, async () => {
  translationStatus.textContent = 'Opening the local translation model…';
  const start = performance.now();
  translationRuntime ??= await createWllamaRuntime(await models.open());
  const translator = createTranslator({ runtime: translationRuntime });
  const text = element<HTMLTextAreaElement>('#text').value;
  const output = element<HTMLOutputElement>('#translation');
  output.value = '';
  for await (const chunk of translator.translate([{ id: 'sample', text }], {
    src: 'ja',
    tgt: 'en',
  })) {
    if (chunk.error === true) throw new Error('Translation failed.');
    if (chunk.final !== undefined) output.value = chunk.final;
    else if (chunk.restart) output.value = chunk.textDelta;
    else output.value += chunk.textDelta;
  }
  translationStatus.textContent = `Translated locally via ${translationRuntime.backend} in ${Math.round(performance.now() - start)} ms.`;
});

action('#download-ocr', ocrStatus, async () => {
  await ocrModels.download('standard', {
    signal: new AbortController().signal,
    onProgress: ({ received, total }) => {
      ocrStatus.textContent = `Downloading OCR model: ${progress(received, total)}`;
    },
  });
  ocrStatus.textContent = 'Verified OCR models ready.';
});

action('#recognize', ocrStatus, async () => {
  const start = performance.now();
  ocrStatus.textContent = 'Recognizing locally…';
  if (!ocr) {
    const response = await fetch('/ocr/pp-ocrv6-chars.txt');
    if (!response.ok) throw new Error('Could not read the packaged OCR dictionary.');
    ocr = await createWebOcr({ assets: ocrModels, dictionary: await response.text() });
  }
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  element<HTMLOutputElement>('#recognition').value = (await ocr.recognize(pixels)).text;
  ocrStatus.textContent = `Recognized locally in ${Math.round(performance.now() - start)} ms.`;
});

element<HTMLInputElement>('#image').addEventListener('change', async (event) => {
  const file = (event.currentTarget as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file);
    try {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      context.drawImage(bitmap, 0, 0);
    } finally {
      bitmap.close();
    }
  } catch {
    ocrStatus.textContent = 'Could not read that image.';
  }
});
