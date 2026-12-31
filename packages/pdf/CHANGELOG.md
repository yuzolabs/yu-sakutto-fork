# @sakutto/pdf

## 1.15.2

No changes in this release.

## 1.15.1

### Patch Changes

- 5d39331: Preserve enclosing PDF frames so translated text can be fitted inside diagram boxes and bordered paragraphs.

## 1.15.0

### Patch Changes

- 26107a9: Bound headers above sparse table row-group columns using the repeated start of the adjacent detail column.
- fb3f182: Detect two-column gutters on staggered reference pages when references appear on one side or the trailing column is short.

## 1.14.2

No changes in this release.

## 1.14.1

### Patch Changes

- ada281f: Keep table body rows as table cells when no multi-cell table row anchors the table, so only rows below a real table row are peeled off as footnote prose.
- e754bed: Keep overlapping plot legends and axis labels out of recovered figure captions.

## 1.14.0

### Patch Changes

- 4fa4f72: Allow callers to retry small Japanese diagram labels with tighter line spacing and a smaller font inside the original text box.

## 1.13.0

- Initial version tracked by Changesets. Earlier releases are in the repository [CHANGELOG.md](../../CHANGELOG.md).
