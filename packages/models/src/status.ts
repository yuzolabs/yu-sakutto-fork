import type { ModelId } from './catalog';

export type ModelState =
  'absent' | 'partial' | 'downloading' | 'verifying' | 'ready' | 'loading' | 'loaded' | 'error';

export interface ModelStatus {
  id: ModelId;
  state: ModelState;
  received: number;
  total: number;
  progress: number;
  error?: string;
}
