# @sakutto/pdf

Pure PDF layout and text fitting helpers extracted from Sakutto's PDF reader.

This package is part of [Sakutto](../../README.md). It turns extracted text pieces into reading
lines, groups them into layout blocks for a page, and fits translated text into the box the source
occupied. Use it when you already extract text and figure geometry from a PDF and want Sakutto's
layout rules without a PDF viewer or renderer. It has no runtime dependencies and does not open
or render PDFs, download anything, or depend on a PDF viewer.

## Install

```sh
npm install @sakutto/pdf
```

pnpm and yarn:

```sh
pnpm add @sakutto/pdf
yarn add @sakutto/pdf
```

The package is ESM-only.

## Usage

`TextPiece` and `Box` are plain objects: coordinates are in PDF page points with the origin at
the top left. Pass extracted pieces to `groupLines`, lay the lines out with `layoutPage`, then
fit translated text with `fitText`.

```ts
import { fitText, groupLines, layoutPage } from '@sakutto/pdf';

// pieces and figureBoxes come from your PDF extractor; context measures the target font.
const lines = groupLines(pieces);
const page = layoutPage(lines, { images: figureBoxes }, { width: 612, height: 792 });
const block = page.blocks[0];

if (block) {
  const result = fitText(
    {
      box: block.box,
      growBudget: 24,
      fontSize: block.fontSize,
      lineHeight: block.lineHeight,
      width: block.room.width,
      role: block.role,
      measure: (text, fontSize) => {
        context.font = `${fontSize}px sans-serif`;
        return context.measureText(text).width;
      },
    },
    '翻訳したテキスト',
    'ja',
  );

  console.log(result.lines);
}
```

`layoutPage` returns translated `blocks` plus `skipped` blocks such as equations, code, and
running headers. `fitText` returns `fits: true` with wrapped lines, or `fits: false` when even
the smallest allowed size overflows; the caller decides whether to clip or show the full text.

## License

MIT. See [LICENSE](LICENSE).
