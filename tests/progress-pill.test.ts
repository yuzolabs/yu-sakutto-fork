import { describe, expect, it } from 'vitest';
import {
  INITIAL_PROGRESS_PILL_STATE,
  PILL_DELAY_MS,
  PILL_SETTLE_MS,
  progressPillText,
  progressPillWakeDelayMs,
  stepProgressPill,
  type ProgressPillInput,
} from '@/dom/progress-pill';

function makeInput(overrides: Partial<ProgressPillInput> = {}): ProgressPillInput {
  return {
    active: true,
    nowMs: 1_000,
    pending: 0,
    progressText: 'Translating 1 / 4',
    rateText: '18.2 tok/s',
    faultText: null,
    ...overrides,
  };
}

describe('progress pill state machine', () => {
  it('stays hidden when a run completes before the 500ms delay', () => {
    const delayed = stepProgressPill(
      INITIAL_PROGRESS_PILL_STATE,
      makeInput({ nowMs: 1_000, pending: 2 }),
    );
    expect(delayed).toEqual({ kind: 'delaying', showAtMs: 1_000 + PILL_DELAY_MS });
    expect(progressPillText(delayed, makeInput())).toBeNull();
    expect(progressPillWakeDelayMs(delayed, 1_200)).toBe(300);

    const stillDelayed = stepProgressPill(delayed, makeInput({ nowMs: 1_499, pending: 1 }));
    expect(stillDelayed).toEqual(delayed);

    const finishedFast = stepProgressPill(stillDelayed, makeInput({ nowMs: 1_499, pending: 0 }));
    expect(finishedFast).toEqual({ kind: 'hidden' });
    expect(progressPillText(finishedFast, makeInput())).toBeNull();
    expect(progressPillWakeDelayMs(finishedFast, 1_499)).toBeNull();
  });

  it('shows translating after 500ms, settles with rateText for 1800ms, then hides', () => {
    const s1 = stepProgressPill(
      INITIAL_PROGRESS_PILL_STATE,
      makeInput({ nowMs: 1_000, pending: 3 }),
    );
    const s2 = stepProgressPill(
      s1,
      makeInput({
        nowMs: 1_500,
        pending: 2,
        progressText: 'Translating 1 / 3',
        rateText: '12.0 tok/s',
      }),
    );
    expect(s2).toEqual({ kind: 'translating' });
    expect(
      progressPillText(s2, { progressText: 'Translating 1 / 3', rateText: '12.0 tok/s' }),
    ).toBe('Translating 1 / 3 · 12.0 tok/s');
    expect(progressPillText(s2, { progressText: 'Translating 1 / 3', rateText: null })).toBe(
      'Translating 1 / 3',
    );
    expect(progressPillText(s2, { progressText: 'Translating 1 / 3', rateText: '' })).toBe(
      'Translating 1 / 3',
    );
    expect(progressPillWakeDelayMs(s2, 1_500)).toBeNull();

    const s3 = stepProgressPill(
      s2,
      makeInput({ nowMs: 2_000, pending: 0, rateText: '24.5 tok/s' }),
    );
    expect(s3).toEqual({
      kind: 'settling',
      hideAtMs: 2_000 + PILL_SETTLE_MS,
      rateText: '24.5 tok/s',
    });
    expect(progressPillText(s3, makeInput({ progressText: 'ignored', rateText: 'ignored' }))).toBe(
      '24.5 tok/s',
    );
    expect(progressPillWakeDelayMs(s3, 2_500)).toBe(1_300);

    const s4 = stepProgressPill(s3, makeInput({ nowMs: 3_799, pending: 0, rateText: null }));
    expect(s4).toEqual({
      kind: 'settling',
      hideAtMs: 2_000 + PILL_SETTLE_MS,
      rateText: '24.5 tok/s',
    });

    const s4Updated = stepProgressPill(
      s4,
      makeInput({ nowMs: 3_799, pending: 0, rateText: '25.0 tok/s' }),
    );
    expect(s4Updated).toEqual({
      kind: 'settling',
      hideAtMs: 2_000 + PILL_SETTLE_MS,
      rateText: '25.0 tok/s',
    });

    const s5 = stepProgressPill(s4Updated, makeInput({ nowMs: 3_800, pending: 0 }));
    expect(s5).toEqual({ kind: 'hidden' });
    expect(progressPillWakeDelayMs({ kind: 'delaying', showAtMs: 500 }, 800)).toBe(0);
  });

  it('hides immediately when a slow run completes with rateText: null', () => {
    const translating = stepProgressPill(
      { kind: 'delaying', showAtMs: 1_500 },
      makeInput({ nowMs: 1_500, pending: 1 }),
    );
    expect(translating).toEqual({ kind: 'translating' });

    const done = stepProgressPill(
      translating,
      makeInput({ nowMs: 2_000, pending: 0, rateText: null }),
    );
    expect(done).toEqual({ kind: 'hidden' });
  });

  it('goes straight to translating when new work arrives during settling or fault', () => {
    const settling = {
      kind: 'settling' as const,
      hideAtMs: 3_800,
      rateText: '20.0 tok/s',
    };
    expect(stepProgressPill(settling, makeInput({ nowMs: 2_200, pending: 1 }))).toEqual({
      kind: 'translating',
    });

    const fault = { kind: 'fault' as const, faultText: '2 blocks skipped' };
    expect(stepProgressPill(fault, makeInput({ nowMs: 2_200, pending: 1 }))).toEqual({
      kind: 'translating',
    });
  });

  it('enters and clears fault state when pending reaches zero', () => {
    const fault = stepProgressPill(
      { kind: 'translating' },
      makeInput({ nowMs: 2_000, pending: 0, faultText: 'Engine unavailable' }),
    );
    expect(fault).toEqual({ kind: 'fault', faultText: 'Engine unavailable' });
    expect(progressPillText(fault, makeInput())).toBe('Engine unavailable');
    expect(progressPillWakeDelayMs(fault, 2_000)).toBeNull();

    const cleared = stepProgressPill(
      fault,
      makeInput({ nowMs: 2_100, pending: 0, faultText: null }),
    );
    expect(cleared).toEqual({ kind: 'hidden' });
  });

  it('resets any state back to hidden when active is false', () => {
    for (const state of [
      INITIAL_PROGRESS_PILL_STATE,
      { kind: 'delaying' as const, showAtMs: 1_500 },
      { kind: 'translating' as const },
      { kind: 'settling' as const, hideAtMs: 3_800, rateText: '20.0 tok/s' },
      { kind: 'fault' as const, faultText: 'Error' },
    ]) {
      expect(stepProgressPill(state, makeInput({ active: false, pending: 2 }))).toEqual({
        kind: 'hidden',
      });
    }
  });
});
