const INTERESTING_LOG = /ggml_webgpu:|using device WebGPU|offloaded \d+\/\d+ layers to GPU/iu;
const EXCERPT_HEAD = 8;
const EXCERPT_TAIL = 8;

/** Lines from llama.cpp that explain why WebGPU did or did not take the model. */
export function gpuFailureExcerpt(lines: readonly string[]): string | null {
  const interesting = lines.filter((line) => INTERESTING_LOG.test(line));
  if (interesting.length === 0) return null;
  if (interesting.length <= EXCERPT_HEAD + EXCERPT_TAIL) return interesting.join('\n');
  const head = interesting.slice(0, EXCERPT_HEAD);
  const tail = interesting.slice(-EXCERPT_TAIL);
  return [...head, '...', ...tail].join('\n');
}
