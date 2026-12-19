import { decodeCtcGreedy } from './ctc';
import { decodeDbProbabilityMap, orderQuad, type DbDecodeOptions } from './db';
import {
  cropForRecognition,
  DEFAULT_RECOGNITION_HEIGHT,
  DEFAULT_RECOGNITION_MAX_WIDTH,
  isVerticalQuad,
  PP_OCR_DET_NORMALIZATION,
  PP_OCR_REC_NORMALIZATION,
  preprocessDetection,
  preprocessRecognition,
  quadDimensions,
  type DetectionPreprocessOptions,
  type RecognitionPreprocessOptions,
} from './image';
import { groupReadingLines, type ReadingOrderOptions } from './order';
import type {
  CtcOutput,
  DetectedRegion,
  ImageDataLike,
  OcrRegion,
  OcrResult,
  OcrRunner,
  OcrTensor,
  OcrQuad,
} from './types';

export type OcrPhase =
  | 'preprocess-detection'
  | 'detect'
  | 'decode-boxes'
  | 'recognize'
  | 'decode-text'
  | 'reading-order';

export interface OcrPipelineConfig {
  readonly runner: OcrRunner;
  /** PP-OCR dictionary order; class 1 is dictionary[0], and class 0 is reserved for blank. */
  readonly dictionary: readonly string[];
  readonly useSpaceChar?: boolean;
  readonly detection?: Omit<DbDecodeOptions, 'transform' | 'originalWidth' | 'originalHeight'>;
  readonly detectionPreprocess?: DetectionPreprocessOptions;
  readonly recognitionPreprocess?: RecognitionPreprocessOptions;
  readonly readingOrder?: ReadingOrderOptions;
  /**
   * Awaited when the recognition loop has run for a full yield interval. ORT runs WASM on
   * the offscreen document's main thread (`proxy: false`), so a macrotask boundary — not
   * just a microtask await — is what lets that thread answer status/ping port messages
   * while a page is being read. Injectable so tests can observe it without depending on
   * timer scheduling.
   */
  readonly yieldBetweenRuns?: () => Promise<void>;
  /** Optional telemetry: phase durations in milliseconds. Default is a no-op. */
  readonly onPhase?: (phase: OcrPhase, ms: number) => void;
  /** Optional progressive UX hook: number of text boxes recognised so far. */
  readonly onRegions?: (count: number) => void;
}

const OCR_YIELD_INTERVAL_MS = 24;
const RECOGNITION_BATCH_SIZE = 8;
/** Keep the widest crop within 10% of the narrowest crop in one microbatch. */
const RECOGNITION_BATCH_MAX_WIDTH_RATIO = 1.1;

export function throwIfOcrAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason !== undefined) throw signal.reason;
  const error = new Error('OCR operation was aborted');
  error.name = 'AbortError';
  throw error;
}

/** A macrotask boundary; microtask awaits alone do not let extension port messages through. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface RecognitionWorkItem {
  readonly detection: DetectedRegion;
  readonly index: number;
  readonly width: number;
}

interface PreparedRecognition {
  readonly item: RecognitionWorkItem;
  readonly input: OcrTensor;
  readonly vertical: boolean;
}

function recognitionInputWidth(
  quad: OcrQuad,
  verticalRatio: number | undefined,
  options: RecognitionPreprocessOptions,
): number {
  const dimensions = quadDimensions(orderQuad(quad));
  if (
    !Number.isFinite(dimensions.width + dimensions.height) ||
    Math.min(dimensions.width, dimensions.height) <= 0
  ) {
    return 1;
  }
  const cropWidth = Math.max(1, Math.round(dimensions.width));
  const cropHeight = Math.max(1, Math.round(dimensions.height));
  const vertical = isVerticalQuad(quad, verticalRatio);
  const width = vertical ? cropHeight : cropWidth;
  const height = vertical ? cropWidth : cropHeight;
  const recognitionHeight = options.height ?? DEFAULT_RECOGNITION_HEIGHT;
  const maxWidth = options.maxWidth ?? DEFAULT_RECOGNITION_MAX_WIDTH;
  return Math.min(maxWidth, Math.max(1, Math.ceil((width * recognitionHeight) / height)));
}

/** Sort only for execution efficiency; results are written back to detection indexes. */
function planRecognitionBatches(items: readonly RecognitionWorkItem[]): RecognitionWorkItem[][] {
  const sorted = [...items].sort(
    (left, right) => left.width - right.width || left.index - right.index,
  );
  const batches: RecognitionWorkItem[][] = [];
  let batch: RecognitionWorkItem[] = [];
  let narrowestWidth = 0;
  const flush = (): void => {
    if (batch.length > 0) batches.push(batch);
    batch = [];
  };

  for (const item of sorted) {
    const tooWide = item.width > narrowestWidth * RECOGNITION_BATCH_MAX_WIDTH_RATIO;
    if (batch.length > 0 && (batch.length >= RECOGNITION_BATCH_SIZE || tooWide)) flush();
    if (batch.length === 0) narrowestWidth = item.width;
    batch.push(item);
  }
  flush();
  return batches;
}

/** Concatenate same-height NCHW recognition inputs, right-padding shorter rows with zeros. */
function combineRecognitionInputs(inputs: readonly OcrTensor[]): OcrTensor {
  const first = inputs[0];
  if (!first) throw new RangeError('Cannot combine an empty recognition batch');
  const height = first.dims[2];
  let width = 0;
  for (const input of inputs) {
    if (input.dims[0] !== 1 || input.dims[1] !== 3 || input.dims[2] !== height) {
      throw new RangeError(
        'Recognition batch inputs must be single-item NCHW tensors of one height',
      );
    }
    width = Math.max(width, input.dims[3]);
  }
  const planeSize = height * width;
  const data = new Float32Array(inputs.length * planeSize * 3);

  inputs.forEach((input, batchIndex) => {
    const inputWidth = input.dims[3];
    const inputPlaneSize = height * inputWidth;
    const batchOffset = batchIndex * planeSize * 3;
    if (inputWidth === width) {
      data.set(input.data, batchOffset);
      return;
    }
    for (let channel = 0; channel < 3; channel += 1) {
      for (let y = 0; y < height; y += 1) {
        const sourceStart = channel * inputPlaneSize + y * inputWidth;
        const targetStart = batchOffset + channel * planeSize + y * width;
        data.set(input.data.subarray(sourceStart, sourceStart + inputWidth), targetStart);
      }
    }
  });
  return { data, dims: [inputs.length, 3, height, width] };
}

function sliceProbabilities(
  data: ArrayLike<number>,
  start: number,
  length: number,
): ArrayLike<number> {
  if (data instanceof Float32Array) return data.subarray(start, start + length);
  return Array.from({ length }, (_, index) => data[start + index] ?? Number.NaN);
}

function splitBatchedCtcOutput(output: CtcOutput, batchSize: number): CtcOutput[] {
  if (output.dims.length !== 3 || output.dims[0] !== batchSize) {
    throw new RangeError('Batched recognizer output must have shape [batch, time, classes]');
  }
  const timeSteps = output.dims[1];
  const classCount = output.dims[2];
  if (
    timeSteps === undefined ||
    classCount === undefined ||
    !Number.isSafeInteger(timeSteps) ||
    !Number.isSafeInteger(classCount) ||
    timeSteps <= 0 ||
    classCount <= 0
  ) {
    throw new RangeError('Batched recognizer output dimensions must be positive integers');
  }
  const rowLength = timeSteps * classCount;
  if (output.data.length !== rowLength * batchSize) {
    throw new RangeError('Batched recognizer data length does not match its dimensions');
  }
  return Array.from({ length: batchSize }, (_, batchIndex) => {
    const start = batchIndex * rowLength;
    return {
      data: sliceProbabilities(output.data, start, rowLength),
      dims: [timeSteps, classCount],
    };
  });
}

/** Pure orchestration around injected detection and recognition sessions. */
export class OcrPipeline {
  readonly #config: OcrPipelineConfig;

  constructor(config: OcrPipelineConfig) {
    this.#config = config;
  }

  async run(image: ImageDataLike, signal?: AbortSignal): Promise<OcrResult> {
    throwIfOcrAborted(signal);
    const yieldBetweenRuns = this.#config.yieldBetweenRuns ?? yieldToEventLoop;
    const phaseStart = performance.now();
    let lastYieldAt = phaseStart;
    const mark = (phase: OcrPhase, since: number = phaseStart): void => {
      this.#config.onPhase?.(phase, performance.now() - since);
    };
    const yieldIfDue = async (): Promise<void> => {
      throwIfOcrAborted(signal);
      if (performance.now() - lastYieldAt < OCR_YIELD_INTERVAL_MS) return;
      await yieldBetweenRuns();
      lastYieldAt = performance.now();
      throwIfOcrAborted(signal);
    };
    const detectionInput = preprocessDetection(
      image,
      this.#config.detectionPreprocess ?? PP_OCR_DET_NORMALIZATION,
    );
    mark('preprocess-detection');
    throwIfOcrAborted(signal);
    const detectStart = performance.now();
    const probabilityMap = await this.#config.runner.detect(detectionInput.tensor, signal);
    mark('detect', detectStart);
    throwIfOcrAborted(signal);
    const boxesStart = performance.now();
    const detections = decodeDbProbabilityMap(probabilityMap, {
      ...this.#config.detection,
      transform: detectionInput.transform,
    });
    mark('decode-boxes', boxesStart);
    const recognizeStart = performance.now();

    const preprocessOptions: RecognitionPreprocessOptions =
      this.#config.recognitionPreprocess ?? PP_OCR_REC_NORMALIZATION;
    const workItems = detections.map((detection, index) => ({
      detection,
      index,
      width: recognitionInputWidth(
        detection.quad,
        this.#config.detection?.verticalRatio,
        preprocessOptions,
      ),
    }));
    const batches = planRecognitionBatches(workItems);
    const regions: OcrRegion[] = [];
    let completed = 0;
    let batchingEnabled = true;

    const recognizeSequentially = async (
      prepared: readonly PreparedRecognition[],
    ): Promise<CtcOutput[]> => {
      const outputs: CtcOutput[] = [];
      for (const recognition of prepared) {
        await yieldIfDue();
        const output = await this.#config.runner.recognize(recognition.input, signal);
        throwIfOcrAborted(signal);
        outputs.push(output);
      }
      return outputs;
    };

    const recognizePrepared = async (
      prepared: readonly PreparedRecognition[],
    ): Promise<CtcOutput[]> => {
      if (prepared.length === 1 || !batchingEnabled) return recognizeSequentially(prepared);
      try {
        const output = await this.#config.runner.recognize(
          combineRecognitionInputs(prepared.map((recognition) => recognition.input)),
          signal,
        );
        throwIfOcrAborted(signal);
        return splitBatchedCtcOutput(output, prepared.length);
      } catch (error) {
        throwIfOcrAborted(signal);
        if (error instanceof Error && error.name === 'AbortError') throw error;
        // A custom or future runtime may accept only a single-item batch. Drop back to the
        // exact previous execution path instead of changing recognition output or failing the page.
        batchingEnabled = false;
        return recognizeSequentially(prepared);
      }
    };

    for (const batch of batches) {
      const prepared: PreparedRecognition[] = [];
      for (const item of batch) {
        // Preprocessing many boxes can itself exceed a frame. The time-based guard keeps the
        // host responsive without paying a 4 ms browser timer clamp for every box.
        await yieldIfDue();
        const crop = cropForRecognition(
          image,
          item.detection.quad,
          this.#config.detection?.verticalRatio,
        );
        const input = preprocessRecognition(crop.image, preprocessOptions);
        throwIfOcrAborted(signal);
        prepared.push({ item, input, vertical: crop.vertical });
      }
      await yieldIfDue();
      const outputs = await recognizePrepared(prepared);
      if (outputs.length !== prepared.length) {
        throw new RangeError('Recognizer returned a result count that does not match its batch');
      }
      for (const [outputIndex, output] of outputs.entries()) {
        throwIfOcrAborted(signal);
        const recognition = prepared[outputIndex];
        if (!recognition) throw new RangeError('Recognizer returned an unexpected batch row');
        const decoded = decodeCtcGreedy(output, this.#config.dictionary, {
          useSpaceChar: this.#config.useSpaceChar ?? false,
        });
        regions[recognition.item.index] = {
          ...recognition.item.detection,
          vertical: recognition.vertical,
          text: decoded.text,
          recognitionConfidence: decoded.confidence,
          symbolScores: decoded.symbolScores,
        };
        completed += 1;
        this.#config.onRegions?.(completed);
      }
    }
    mark('recognize', recognizeStart);
    const decodeStart = performance.now();

    throwIfOcrAborted(signal);
    mark('decode-text', decodeStart);
    const orderStart = performance.now();
    const lines = groupReadingLines(regions, this.#config.readingOrder);
    mark('reading-order', orderStart);
    const lineTexts = lines.map((line) => {
      const separator = line.orientation === 'horizontal' ? ' ' : '';
      return line.items
        .map((region) => region.text)
        .filter((text) => text.length > 0)
        .join(separator);
    });
    return {
      regions: lines.flatMap((line) => line.items),
      lines,
      text: lineTexts.filter((text) => text.length > 0).join('\n'),
    };
  }
}

export function runOcrPipeline(
  image: ImageDataLike,
  config: OcrPipelineConfig,
  signal?: AbortSignal,
): Promise<OcrResult> {
  return new OcrPipeline(config).run(image, signal);
}
