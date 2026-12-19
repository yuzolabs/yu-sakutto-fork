// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { paintTableBackground, rasterizeTableBackground } from '@/pdf/table-background';

describe('translated table backgrounds', () => {
  it('clips the PDF fill and rule to the cover and exports them at the canvas scale', () => {
    const cover = document.createElement('div');
    const background = document.createElement('div');
    paintTableBackground(
      cover,
      background,
      [
        { box: { x: 50, y: 190, width: 100, height: 10 }, color: 'rgb(224 238 240)', kind: 'fill' },
        { box: { x: 50, y: 199.75, width: 100, height: 0.5 }, color: 'rgb(0 0 0)', kind: 'rule' },
      ],
      { x: 120, y: 394, width: 80, height: 22 },
      2,
      10,
    );
    expect(cover.style.backgroundImage).toBe('');
    expect(background.style.backgroundImage.indexOf('rgb(0 0 0)')).toBe(16);
    expect(background.style.backgroundImage).toContain('rgb(224 238 240)');

    const context = { fillStyle: '', fillRect: vi.fn() };
    rasterizeTableBackground(context as unknown as CanvasRenderingContext2D, cover, 2);
    expect(context.fillRect.mock.calls).toEqual([
      [0, 0, 160, 12],
      [0, 11, 160, 2],
    ]);
    expect(context.fillStyle).toBe('rgb(0 0 0)');
  });
});
