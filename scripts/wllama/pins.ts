export const WLLAMA_REPOSITORY = 'https://github.com/ngxson/wllama.git';
export const WLLAMA_COMMIT = 'd275dac17bc7f190161deb24fd834ce03342e2bc';
export const LLAMA_CPP_COMMIT = '5aeac37a35b44fde4bdffaec9159f2fcb253b622';

export const EMSDK_TAG = '4.0.20';
/** Registry digest of each `emscripten/emsdk` tag CI may pull. Update with `EMSDK_TAG`. */
export const EMSDK_DIGESTS: Readonly<Record<string, string>> = {
  '4.0.20': 'sha256:460fff8f8ac87e11b16447fbd66538a686eafa0e4fb977aa0989ed19fe2079f7',
  '4.0.20-arm64': 'sha256:9bcd8da83ba146da138119daa6a8a5ced30d99610a3cc8755c183f5b929c4af5',
};
export const DAWN_TAG = 'v20260317.182325';
