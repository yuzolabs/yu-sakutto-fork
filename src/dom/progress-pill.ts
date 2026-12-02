export const PILL_DELAY_MS = 500;

export const PILL_SETTLE_MS = 1_800;

export type PageProgressSurface = 'bar' | 'pill';

export type ProgressPillState =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'delaying'; readonly showAtMs: number }
  | { readonly kind: 'translating' }
  | { readonly kind: 'settling'; readonly hideAtMs: number; readonly rateText: string }
  | { readonly kind: 'fault'; readonly faultText: string };

export const INITIAL_PROGRESS_PILL_STATE: ProgressPillState = { kind: 'hidden' };

export interface ProgressPillInput {
  readonly active: boolean;
  readonly nowMs: number;
  readonly pending: number;
  readonly progressText: string;
  readonly rateText: string | null;
  readonly faultText: string | null;
}

export function stepProgressPill(
  state: ProgressPillState,
  input: ProgressPillInput,
): ProgressPillState {
  if (!input.active) return INITIAL_PROGRESS_PILL_STATE;
  if (input.pending === 0 && input.faultText !== null) {
    return { kind: 'fault', faultText: input.faultText };
  }

  if (input.pending > 0) {
    switch (state.kind) {
      case 'hidden':
        return { kind: 'delaying', showAtMs: input.nowMs + PILL_DELAY_MS };
      case 'delaying':
        return input.nowMs >= state.showAtMs ? { kind: 'translating' } : state;
      case 'translating':
      case 'settling':
      case 'fault':
        return { kind: 'translating' };
      default: {
        const _exhaustive: never = state;
        return _exhaustive;
      }
    }
  }

  switch (state.kind) {
    case 'hidden':
    case 'delaying':
    case 'fault':
      return INITIAL_PROGRESS_PILL_STATE;
    case 'translating':
      return input.rateText !== null
        ? {
            kind: 'settling',
            hideAtMs: input.nowMs + PILL_SETTLE_MS,
            rateText: input.rateText,
          }
        : INITIAL_PROGRESS_PILL_STATE;
    case 'settling':
      return input.nowMs >= state.hideAtMs
        ? INITIAL_PROGRESS_PILL_STATE
        : {
            kind: 'settling',
            hideAtMs: state.hideAtMs,
            rateText: input.rateText ?? state.rateText,
          };
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function progressPillText(
  state: ProgressPillState,
  input: Pick<ProgressPillInput, 'progressText' | 'rateText'>,
): string | null {
  switch (state.kind) {
    case 'hidden':
    case 'delaying':
      return null;
    case 'translating':
      return input.rateText !== null && input.rateText.length > 0
        ? `${input.progressText} · ${input.rateText}`
        : input.progressText;
    case 'settling':
      return state.rateText;
    case 'fault':
      return state.faultText;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function progressPillWakeDelayMs(state: ProgressPillState, nowMs: number): number | null {
  switch (state.kind) {
    case 'delaying':
      return Math.max(0, state.showAtMs - nowMs);
    case 'settling':
      return Math.max(0, state.hideAtMs - nowMs);
    case 'hidden':
    case 'translating':
    case 'fault':
      return null;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}
