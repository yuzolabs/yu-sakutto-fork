// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://github.com/example/repo/blob/main/priming.cfg"}
import { beforeEach, expect, it } from 'vitest';
import { listTranslatableBlocks } from '@/dom/blocks';
import { applyTranslation, paintPlain, restoreSegment } from '@/dom/render';
import { buildSegment } from '@/dom/segment';
import { PageSession, preferencesFor } from '@/dom/session';
import { createDefaultSettings } from '@/shared/settings';
import { flowLabels } from './support/page-flow';

const file = '/example/repo/blob/main/priming.cfg';

beforeEach(() => {
  history.replaceState(null, '', file);
  document.body.innerHTML = `
    <main>
      <p id="description">Repository description</p>
      <div>
        <textarea readonly>G90     ; absolute positioning</textarea>
        <div class="react-file-line" data-testid="code-cell" inert id="command">CHIP_PURGE</div>
        <div class="react-file-line" data-testid="code-cell" inert id="inline">G90     <span class="pl-c" id="inline-comment"><span class="pl-c">;</span> absolute positioning  </span></div>
        <div class="react-file-line" data-testid="code-cell" inert id="block-row"><span class="pl-c" id="block-comment">/** Block comment */</span></div>
        <div class="react-file-line" data-testid="code-cell" inert><span class="pl-c">#####</span></div>
      </div>
      <textarea id="draft">A new issue draft</textarea>
      <p id="other"><span class="pl-c">Regular page copy</span></p>
    </main>
  `;
});

it('collects GitHub comment spans once and keeps page prose in the normal flow', () => {
  const blocks = listTranslatableBlocks(document);
  expect(blocks.map((block) => block.id)).toEqual([
    'description',
    'inline-comment',
    'block-row',
    'other',
  ]);
  expect(blocks.map((block) => buildSegment(block)?.source)).toEqual([
    'Repository description',
    '<i1>;</i1> absolute positioning',
    '<i1>/** Block comment */</i1>',
    '<i1>Regular page copy</i1>',
  ]);
});

it('applies the preset when the layout walker descends through a container with its own text', () => {
  const container = document.querySelector('#command')!.parentElement!;
  container.style.display = 'flex';
  container.prepend('File contents');

  const blocks = listTranslatableBlocks(document);
  expect(blocks.map((block) => block.id)).toContain('inline-comment');
  expect(blocks.map((block) => block.id)).not.toContain('command');
});

it('keeps commands, delimiters and whitespace through partial paint, final paint and restore', () => {
  const inline = document.querySelector('#inline')!;
  const block = document.querySelector('#block-comment')!;
  const inlineModel = buildSegment(document.querySelector('#inline-comment')!)!;
  const blockModel = buildSegment(block)!;
  const beforeInline = inline.innerHTML;
  const beforeBlock = block.innerHTML;
  const inlineCreated: Text[] = [];
  const blockCreated: Text[] = [];

  paintPlain(inlineModel, '; 絶対  ', inlineCreated);
  expect(inline.textContent).toBe('G90     ; 絶対  ');
  applyTranslation(inlineModel, '<i1>;</i1> 絶対 位置指定  ', inlineCreated);
  applyTranslation(blockModel, '/** ブロックコメント */', blockCreated);
  expect(inline.textContent).toBe('G90     ; 絶対 位置指定  ');
  expect(block.textContent).toBe('/** ブロックコメント */');
  expect(document.querySelector('#command')?.textContent).toBe('CHIP_PURGE');
  expect(document.querySelector('textarea')?.value).toBe('G90     ; absolute positioning');
  expect(document.querySelector<HTMLTextAreaElement>('#draft')?.value).toBe('A new issue draft');

  restoreSegment(inlineModel, inlineCreated);
  restoreSegment(blockModel, blockCreated);
  expect(inline.innerHTML).toBe(beforeInline);
  expect(block.innerHTML).toBe(beforeBlock);
});

it('uses the regular page rules outside file-view URLs', () => {
  history.replaceState(null, '', '/example/repo/issues/1');
  const blocks = listTranslatableBlocks(document);
  expect(blocks.some((block) => block.id === 'command')).toBe(true);
  expect(buildSegment(document.querySelector('#inline-comment')!)?.source).toContain(';');
});

function recordingSession(requests: string[], failOn?: string, batches?: string[][]): PageSession {
  const rule = { host: 'github.com', auto: 'ask' } as const;
  return new PageSession(document, {
    engine: {
      async *translate(segments) {
        // Parallel requests can interleave their replies after the first yield.
        const batch = segments.map((segment) => segment.text);
        batches?.push(batch);
        requests.push(...batch);
        for (const segment of segments) {
          if (segment.text === failOn) throw new Error('Translation failed');
          const marker = segment.text.match(/^[#;] /u)?.[0] ?? '';
          yield { id: segment.id, final: marker + '翻訳結果', engine: 'plamo' };
        }
      },
    },
    labels: flowLabels,
    preferences: preferencesFor(createDefaultSettings('ja'), rule, rule.host),
    scheduleFrame: (callback) => callback(),
  });
}

it.each(['docs/guide.txt?plain=1#L1', 'notes.TEXT', 'LICENSE', 'COPYING', 'NOTICE', 'AUTHORS'])(
  'translates the plain file body in %s with comment-only mode enabled',
  async (path) => {
    history.replaceState(null, '', `/example/repo/blob/main/${path}`);
    const text = 'Please read these instructions carefully.';
    document.body.innerHTML = `<div class="react-file-line react-code-text" id="LC1">${text}</div>`;
    const requests: string[] = [];
    const session = recordingSession(requests);
    try {
      await session.translate();
      await session.whenIdle();
      expect(requests).toEqual([text]);
      expect(document.getElementById('LC1')?.textContent).toBe('翻訳結果');
    } finally {
      session.dispose();
    }
  },
);

it('translates only the explanatory comment in a Python file', () => {
  history.replaceState(null, '', '/example/repo/blob/main/docs.txt/LICENSE.py?name=notes.txt');
  document.body.innerHTML = `
    <div class="react-file-line react-code-text" id="LC1">message = "Hello world"</div>
    <div class="react-file-line react-code-text" id="LC2">show(message) <span class="pl-c"># Show the greeting</span></div>
  `;
  expect(listTranslatableBlocks(document).map((block) => buildSegment(block)?.source)).toEqual([
    '# Show the greeting',
  ]);
});

it.each(['Makefile', 'data.unknown'])('protects %s even without highlighting', (name) => {
  history.replaceState(null, '', `/example/repo/blob/main/${name}`);
  document.body.innerHTML = '<div class="react-file-line react-code-text" id="LC1">run check</div>';
  expect(listTranslatableBlocks(document)).toEqual([]);
  expect(buildSegment(document.getElementById('LC1')!)).toBeNull();
});

it('keeps a wrapped explanation together without packing across gaps in the file', async () => {
  const groups = [
    ['# Start the panel', '# before connecting the cable.'],
    ['# The green indicator shows', '# whether both devices', '# are ready for use.'],
    ['# Allow extra time', '# when the room is cold.'],
    ['# Close the cover carefully.'],
  ];
  const separators = ['', 'panel_mode: off', '# speed: slow', ''];
  const rows = groups.flatMap((lines, i) => [...lines, separators[i]!]);
  document.body.innerHTML = rows
    .map((text, i) => {
      const content = text.startsWith('#') ? `<span class="pl-c">${text}</span>` : text;
      return `<div class="react-file-line react-code-text" id="LC${i + 1}">${content}</div>`;
    })
    .join('');
  const original = document.body.innerHTML;
  const batches: string[][] = [];
  const session = recordingSession([], undefined, batches);
  try {
    await session.translate();
    await session.whenIdle();
    expect(batches).toEqual(groups);
    expect(document.querySelector('#LC7')?.textContent).toBe('panel_mode: off');
    expect(document.querySelector('#LC10')?.textContent).toBe('# speed: slow');
    session.restore();
    expect(document.body.innerHTML).toBe(original);
  } finally {
    session.dispose();
  }
});

it('follows adjacent virtual rows but never crosses an unmounted line', async () => {
  const lines = [
    [1, '# The blue indicator starts'],
    [2, '# flashing.'],
    [4, '# Keep the panel dry'],
    [5, '# during the entire test.'],
  ] as const;
  document.body.innerHTML = `<div class="react-code-lines">${lines
    .map(
      ([
        n,
        text,
      ]) => `<div class="react-code-text react-code-line-contents virtual" data-key="${n - 1}">
        <div><div id="LC${n}" data-line-number="${n}" class="react-file-line html-div" data-testid="code-cell" inert><span class="pl-c">${text}</span></div></div>
      </div>`,
    )
    .join('')}</div>`;
  const batches: string[][] = [];
  const session = recordingSession([], undefined, batches);
  try {
    await session.translate();
    await session.whenIdle();
    expect(batches).toEqual([
      [lines[0][1], lines[1][1]],
      [lines[2][1], lines[3][1]],
    ]);
  } finally {
    session.dispose();
  }
});

it('keeps indentation outside the request and stops at missing rows and inline code', async () => {
  document.body.innerHTML = `
    <div class="react-file-line react-code-text" id="LC1">  <span class="pl-c"># Use a soft cloth</span></div>
    <div class="react-file-line react-code-text" id="LC2">  <span class="pl-c"># to clean the cover.</span></div>
    <div class="react-file-line react-code-text" id="LC5"><span class="pl-c"># Allow enough time.</span></div>
    <div class="react-file-line react-code-text" id="LC6">power: off <span class="pl-c"># Turn off the panel.</span></div>
    <div class="react-file-line react-code-text" id="LC7"><span class="pl-c"># Wait a minute.</span></div>
  `;
  const batches: string[][] = [];
  const session = recordingSession([], undefined, batches);
  try {
    await session.translate();
    await session.whenIdle();
    expect(batches).toEqual([
      ['# Use a soft cloth', '# to clean the cover.'],
      ['# Allow enough time.'],
      ['# Turn off the panel.'],
      ['# Wait a minute.'],
    ]);
    expect(document.querySelector('#LC1')?.textContent).toBe('  # 翻訳結果');
    expect(document.querySelector('#LC6')?.textContent).toBe('power: off # 翻訳結果');
  } finally {
    session.dispose();
  }
});

it('uses ordinary page segments for consecutive comments without including adjacent code', async () => {
  const lines = [
    '# The status light stays on while the controller is',
    '# reconnecting.',
    '# If the connection times out, check the cable.',
  ];
  document.body.innerHTML = `
    <div class="react-code-lines">
      ${lines.map((line, i) => `<div class="react-file-line react-code-text" id="LC${i + 1}"><span class="pl-c">${line}</span></div>`).join('')}
      <div class="react-file-line react-code-text" id="LC4"><span class="pl-c"># mode: quiet</span></div>
      <div class="react-file-line react-code-text" id="LC5">PANEL_ON <span class="pl-c">; Show the status light</span></div>
    </div>
  `;
  const rows = [...document.querySelectorAll('.react-file-line')];
  const blocks = listTranslatableBlocks(document);
  for (const row of rows.slice(0, 3)) {
    expect(blocks.includes(row)).toBe(true);
    expect(buildSegment(row)?.source).toBe(buildSegment(row, false)?.source);
  }
  expect(buildSegment(rows[3]!)).toBeNull();
  expect(buildSegment(rows[4]!)).toBeNull();
  const requests: string[] = [];
  const batches: string[][] = [];
  const session = recordingSession(requests, undefined, batches);
  try {
    await session.translate();
    await session.whenIdle();
    expect(requests).toEqual([...lines, '; Show the status light']);
    expect(batches).toEqual([lines, ['; Show the status light']]);
    expect(rows[3]!.textContent).toBe('# mode: quiet');
    expect(rows[4]!.textContent).toBe('PANEL_ON ; 翻訳結果');
    expect(session.state()).toMatchObject({ pending: 0, skipped: 0 });
  } finally {
    session.dispose();
  }
});

it('rechecks the row before translating and never treats adjacent code as part of a comment', () => {
  const row = document.querySelector('#block-row')!;
  const comment = document.querySelector('#block-comment')!;
  expect(buildSegment(row)?.source).toBe(buildSegment(row, false)?.source);
  row.prepend('RUN_NOW ');
  expect(buildSegment(row)).toBeNull();
  expect(listTranslatableBlocks(document)).toContain(comment);
  expect(buildSegment(comment)?.source).toBe('/** Block comment */');
  comment.className = 'unknown';
  expect(buildSegment(comment)).toBeNull();
  expect(buildSegment(row)).toBeNull();
});

it('does not infer a continuation across code, a disabled setting or a finished sentence', () => {
  const row = document.querySelector('#block-row')!;
  const previous = row.previousElementSibling!;
  row.querySelector('.pl-c')!.textContent = '# reconnecting.';
  expect(buildSegment(row)).toBeNull();
  previous.innerHTML = '<span class="pl-c"># mode: normal operation</span>';
  expect(buildSegment(row)).toBeNull();
  previous.innerHTML = '<span class="pl-c"># Check the panel.</span>';
  expect(buildSegment(row)).toBeNull();
});

it('counts a failed explanation but not a protected setting or a URL-only comment', async () => {
  document.body.innerHTML = `
    <div class="react-code-lines">
      <div class="react-file-line" data-testid="code-cell"><span class="pl-c"># panel_mode: quiet</span></div>
      <div class="react-file-line" data-testid="code-cell"><span class="pl-c"># https://example.org/guide</span></div>
      <div class="react-file-line" data-testid="code-cell"><span class="pl-c"># Keep the panel dry</span></div>
    </div>
  `;
  const requests: string[] = [];
  const session = recordingSession(requests, '# Keep the panel dry');
  try {
    await session.translate();
    await session.whenIdle();
    expect(new Set(requests)).toEqual(new Set(['# Keep the panel dry']));
    expect(session.state()).toMatchObject({ pending: 0, skipped: 1 });
    expect(document.documentElement.dataset.sakuttoState).toBe('partial');
  } finally {
    session.dispose();
  }
});

it('keeps unrecognized file markup out of page translation even when both classes change', async () => {
  document.body.innerHTML = `
    <nav><p>Repository navigation</p></nav>
    <main>
      <div class="new-lines">
        <div class="new-row" data-testid="code-cell" id="LC1">SET_PANEL_MODE MODE=normal <span class="pl-c"># Unknown comment</span></div>
        <div class="new-row">RUN_PANEL_CHECK <span class="pl-c"># Unverified row</span></div>
        <div class="new-row">SET_PANEL_COLOR COLOR=green</div>
        <p class="new-row">RESET_PANEL</p>
      </div>
    </main>
  `;
  const lines = document.querySelector('.new-lines')!;
  const original = lines.innerHTML;
  const requests: string[] = [];
  const session = recordingSession(requests);
  try {
    await session.translate();
    await session.whenIdle();
    expect(requests).toEqual(['Repository navigation']);
    expect(lines.innerHTML).toBe(original);
    expect(buildSegment(lines.children[1]!)).toBeNull();
    expect(buildSegment(lines.children[1]!, false)?.source).toContain('RUN_PANEL_CHECK');
  } finally {
    session.dispose();
  }
});

it('translates a Markdown preview while protecting raw source on the same file URL', () => {
  history.replaceState(null, '', '/example/repo/blob/main/guide.md');
  document.body.innerHTML = `
    <main>
      <article class="markdown-body"><div>Preview text</div><pre><code>RAW_EXAMPLE</code></pre></article>
      <div class="unknown-viewer"><div>RAW_SOURCE</div></div>
    </main>
  `;
  expect(listTranslatableBlocks(document).map((block) => buildSegment(block)?.source)).toEqual([
    'Preview text',
  ]);
});

it.each(['cfg', 'ini'])('protects multiword keys and split comment tokens in .%s', async (ext) => {
  history.replaceState(null, '', `/example/repo/blob/main/file.${ext}`);
  document.body.innerHTML = `
    <div class="react-file-line" data-testid="code-cell">  <span class="pl-c">; Window Title: Quiet startup mode</span></div>
    <div class="react-file-line" data-testid="code-cell"><span class="pl-c"># User Name: Administrator</span></div>
    <div class="react-file-line" data-testid="code-cell"><span class="pl-c">#</span><span class="pl-c">mode: Quiet startup mode</span></div>
    <div class="react-file-line" data-testid="code-cell">;<span class="pl-c">User Name: Administrator</span></div>
    <div class="react-file-line" data-testid="code-cell"><span class="pl-c"># title: Short</span><span class="pl-c"> greeting message</span></div>
    <div class="react-file-line" data-testid="code-cell">mode: quiet <span class="pl-c">; Keep the panel cool</span></div>
  `;
  const rows = [...document.querySelectorAll('.react-file-line')].slice(0, -1);
  const before = rows.map((row) => row.innerHTML);
  const requests: string[] = [];
  const session = recordingSession(requests);
  try {
    await session.translate();
    await session.whenIdle();
    expect(requests).toEqual(['; Keep the panel cool']);
    expect(rows.map((row) => row.innerHTML)).toEqual(before);
  } finally {
    session.dispose();
  }
});

it.each([
  ['standalone', '', 'replace'],
  ['inline', 'value = 1 ', 'replace'],
  ['bilingual', '', 'bilingual'],
] as const)(
  'discards a pending %s translation if the token becomes code',
  async (_, prefix, display) => {
    history.replaceState(null, '', '/example/repo/blob/main/test.py');
    document.body.innerHTML = `<div class="react-file-line" data-testid="code-cell">${prefix}<span class="pl-c"># Show the panel</span></div>`;
    const row = document.querySelector('.react-file-line')!;
    const token = row.querySelector('span')!;
    const requests: string[] = [];
    const rule = { host: 'github.com', auto: 'ask', display } as const;
    const session = new PageSession(document, {
      engine: {
        async *translate(segments) {
          for (const segment of segments) {
            requests.push(segment.text);
            token.className = 'pl-s';
            yield { id: segment.id, textDelta: '途中の訳', engine: 'plamo' };
            yield { id: segment.id, final: '翻訳結果', engine: 'plamo' };
          }
        },
      },
      labels: flowLabels,
      preferences: preferencesFor(createDefaultSettings('ja'), rule, rule.host),
      scheduleFrame: (callback) => callback(),
    });
    try {
      await session.translate();
      await session.whenIdle();
      expect(requests).toEqual(['# Show the panel']);
      expect(row.textContent).toBe(prefix + '# Show the panel');
      expect(row.querySelector('sakutto-line')).toBeNull();
      expect(document.querySelector('[data-sakutto-pending]')).toBeNull();
      expect(session.state().pending).toBe(0);
    } finally {
      session.dispose();
    }
  },
);

it.each(['cfg', 'ini'])('distinguishes explanatory labels from disabled settings in .%s', (ext) => {
  history.replaceState(null, '', `/example/repo/blob/main/file.${ext}`);
  const comment = document.querySelector('#block-comment')!;
  for (const prose of [
    'note: keep the panel dry',
    'Tip: leave room for ventilation',
    'WARNING: Check the cover',
  ]) {
    comment.textContent = '# ' + prose;
    expect(buildSegment(comment)?.source).toBe(comment.textContent);
  }
  for (const setting of [
    '# Note: 10',
    '; note: false',
    '# RetryLimit: 4',
    '# MODE: Quiet mode',
    '# description: leave room for ventilation',
    ';;window title: Quiet startup mode',
    '# User\tName : Local account',
    '; title[en]: Warm welcome',
    '# note = keep the panel dry',
    '; [spare panel] ; optional section',
  ]) {
    comment.textContent = setting;
    expect(buildSegment(comment), setting).toBeNull();
  }
  const inline = document.querySelector('#inline-comment')!;
  inline.textContent = '; speed: change this gradually';
  expect(buildSegment(inline)?.source).toBe('; speed: change this gradually');
});

it.each([
  ['py', '# type: ignore', '# print("keep this unchanged")', '# return False', '# if active:'],
  ['cpp', '// int count;', '// setMode("quiet running")', '// clang-format off'],
  ['go', '//go:build linux || windows', '//go:linkname local remote', '// debug'],
  [
    'ts',
    '// eslint-disable-next-line no-console',
    ' * @param name Display name',
    '// const enabled = true',
  ],
  ['rb', '# frozen_string_literal: true', '# -*- coding: utf-8 -*-', '# require "my module"'],
  [
    'cfg',
    '; G1 X100 Y200 F3000',
    '# SET_PANEL NAME=main',
    '# PANEL_MODE',
    '# G1 X20 ; move to origin',
  ],
  ['sh', '#!/usr/bin/env bash', '# git status', '# echo "hello world"'],
])('leaves directives, disabled code and ambiguous comments in .%s alone', (ext, ...comments) => {
  history.replaceState(null, '', `/example/repo/blob/main/file.${ext}`);
  const comment = document.querySelector('#block-comment')!;
  for (const text of comments) {
    comment.textContent = text;
    expect(buildSegment(comment), text).toBeNull();
  }
});

it.each([
  ['# Enable heating', 'Enable heating'],
  ['// Keep the panel dry.', 'Keep the panel dry.'],
  ['/* Check the cover (before use) */', 'Check the cover (before use)'],
  [' * Leave enough space', 'Leave enough space'],
  ['// Vérifier le capot', 'Vérifier le capot'],
  ['// 确认盖子已经关闭', '确认盖子已经关闭'],
])('recognizes explanatory text in %s', (text, expected) => {
  history.replaceState(null, '', '/example/repo/blob/main/file.ts');
  const comment = document.querySelector('#block-comment')!;
  comment.textContent = text;
  expect(buildSegment(comment)?.source).toBe(text.trim());
  expect(buildSegment(comment)?.source).toContain(expected);
});

it.each(['cfg', 'ini'])('keeps quoted options in explanatory comments in .%s', (ext) => {
  history.replaceState(null, '', `/example/repo/blob/main/file.${ext}`);
  const comment = document.querySelector('#block-comment')!;
  for (const prose of [
    'AX42 with "4 port adapter" and "Fast mode (A/B)".',
    'RX12 with “Low power” or “High speed”.',
    'BX7 with "4 port adapter".',
  ]) {
    comment.textContent = '# ' + prose;
    expect(buildSegment(comment)?.source, prose).toBe('# ' + prose);
  }
  for (const line of [
    '# mode: "Low power"',
    '; mode = "Fast mode"',
    '# M117 "Ready to start"',
    '# "Low power"',
  ]) {
    comment.textContent = line;
    expect(buildSegment(comment), line).toBeNull();
  }
});

it.each(['cfg', 'ini'])('translates introductions ending in a colon in .%s', (ext) => {
  history.replaceState(null, '', `/example/repo/blob/main/file.${ext}`);
  const comment = document.querySelector('#block-comment')!;
  for (const prose of ['Some panels need an extra cable:', 'Alternatively, use these settings:']) {
    comment.textContent = '## ' + prose;
    expect(buildSegment(comment)?.source).toBe(comment.textContent);
  }
  for (const setting of ['# cable_mode:', '; panel: quiet mode', '## port:']) {
    comment.textContent = setting;
    expect(buildSegment(comment), setting).toBeNull();
  }
});

it('keeps commented-out block headers ending in a colon intact', () => {
  history.replaceState(null, '', '/example/repo/blob/main/file.py');
  const comment = document.querySelector('#block-comment')!;
  for (const line of ['# if ready and enabled:', '# for item in items:', '# async with lock:']) {
    comment.textContent = line;
    expect(buildSegment(comment), line).toBeNull();
  }
});

it('skips an ambiguous comment without counting a translation failure', async () => {
  document.body.innerHTML = `
    <div class="react-file-line" data-testid="code-cell"><span class="pl-c"># Enable heating</span></div>
    <div class="react-file-line" data-testid="code-cell"><span class="pl-c" id="ambiguous"># Standby</span></div>
  `;
  const requests: string[] = [];
  const session = recordingSession(requests);
  const comment = document.getElementById('ambiguous')!;
  try {
    await session.translate();
    await session.whenIdle();
    expect(requests).toEqual(['# Enable heating']);
    expect(session.state()).toMatchObject({ pending: 0, skipped: 0 });
    expect(comment.textContent).toBe('# Standby');
  } finally {
    session.dispose();
  }
});

it('switches an active file between comment-only and regular page translation', async () => {
  const requests: string[] = [];
  const settings = createDefaultSettings('ja');
  const rule = { host: 'github.com', auto: 'ask' } as const;
  const preferences = preferencesFor(settings, rule, rule.host);
  const session = new PageSession(document, {
    engine: {
      async *translate(segments) {
        for (const segment of segments) {
          requests.push(segment.text);
          const final =
            segment.text === '<b>;</b> absolute positioning'
              ? '<b>;</b> 翻訳結果'
              : segment.text.startsWith('<i1>')
                ? '<i1>翻訳結果</i1>'
                : '翻訳結果';
          yield { id: segment.id, final, engine: 'plamo' };
        }
      },
    },
    labels: flowLabels,
    preferences,
    scheduleFrame: (callback) => callback(),
  });

  try {
    await session.translate();
    await session.whenIdle();
    expect(requests.toSorted()).toEqual(
      [
        'Repository description',
        '<b>;</b> absolute positioning',
        '/** Block comment */',
        'Regular page copy',
      ].toSorted(),
    );
    expect(document.querySelector('#inline')?.textContent).toBe('G90     ; 翻訳結果');
    expect(document.querySelector('#command')?.textContent).toBe('CHIP_PURGE');

    requests.length = 0;
    session.setPreferences(
      preferencesFor({ ...settings, githubCodeCommentsOnly: false }, rule, rule.host),
    );
    await session.whenIdle();
    expect(requests).toContain('CHIP_PURGE');
    expect(requests.some((request) => request.includes('G90'))).toBe(true);
    expect(document.querySelector('#command')?.textContent).toBe('翻訳結果');

    requests.length = 0;
    session.setPreferences(preferences);
    await session.whenIdle();
    expect(requests).toContain('<b>;</b> absolute positioning');
    expect(
      requests.some((request) => request.includes('G90') || request.includes('CHIP_PURGE')),
    ).toBe(false);
    expect(document.querySelector('#inline')?.textContent).toBe('G90     ; 翻訳結果');
    expect(document.querySelector('#command')?.textContent).toBe('CHIP_PURGE');
  } finally {
    session.dispose();
  }
});

it.each([
  ['cfg', '# Prime the chamber gently', '#heater_limit: 34', '#[auxiliary_heater primary]'],
  ['ini', '; Tip: leave room for ventilation', '; RetryLimit = 4', ';[backup_mode]'],
])(
  'sends only prose from a %s file, even when code row identification is incomplete',
  async (extension, prose, assignment, section) => {
    history.replaceState(null, '', `/example/repo/blob/main/sample.${extension}`);
    document.body.innerHTML = `
    <main>
      <p>Repository information</p>
      <div class="react-code-file-contents">
        <div class="react-code-lines">
          <div data-testid="code-cell" class="react-file-line"><span class="pl-c" id="prose"></span></div>
          <div data-testid="code-cell" class="react-file-line"><span class="pl-c" id="assignment"></span></div>
          <div id="LC3" class="react-file-line react-code-text"><span class="pl-c" id="section"></span></div>
          <div id="LC4" class="react-file-line react-code-text"><span class="pl-c"># Keep the panel dry</span></div>
          <div class="different-markup" id="unknown">RUN_PRIVATE_SETTING <span class="pl-c"># Unknown comment</span></div>
          <div class="react-file-line" id="unconfirmed"><span class="pl-c"># Unconfirmed row</span></div>
          <div data-testid="code-cell" class="react-file-line" id="unknown-token"><span class="unfamiliar-token"># Unknown token</span></div>
        </div>
      </div>
    </main>
  `;
    document.querySelector('#prose')!.textContent = prose;
    document.querySelector('#assignment')!.textContent = assignment;
    document.querySelector('#section')!.textContent = section;

    const protectedElements = [
      'assignment',
      'section',
      'unknown',
      'unconfirmed',
      'unknown-token',
    ].map((id) => document.getElementById(id)!);
    const original = protectedElements.map((element) => element.innerHTML);
    const requests: string[] = [];
    const session = recordingSession(requests);

    try {
      await session.translate();
      await session.whenIdle();
      expect(requests.toSorted()).toEqual(
        ['Repository information', prose, '# Keep the panel dry'].toSorted(),
      );
      expect(protectedElements.map((element) => element.innerHTML)).toEqual(original);
      expect(session.state()).toMatchObject({ pending: 0, skipped: 0 });
      expect(document.documentElement.dataset.sakuttoState).toBe('translated');
      expect(document.querySelector('#prose')?.textContent).toBe(`${prose.slice(0, 2)}翻訳結果`);
    } finally {
      session.dispose();
    }
  },
);
