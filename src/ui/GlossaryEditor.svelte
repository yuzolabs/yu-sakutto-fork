<script lang="ts">
  import type { GlossaryEntry } from '@sakutto/core/engine/types';
  import { parseGlossary, serializeGlossary } from '@sakutto/core/shared/glossary';
  import { t } from '@/shared/i18n';

  interface Props {
    entries: GlossaryEntry[];
    describedBy?: string;
    onChange: (entries: GlossaryEntry[]) => void;
  }

  let { entries, describedBy, onChange }: Props = $props();

  let text = $state('');
  let synced = $state('');

  $effect(() => {
    const next = serializeGlossary(entries);
    if (next !== synced) {
      text = next;
      synced = next;
    }
  });

  function commit() {
    const parsed = parseGlossary(text);
    synced = serializeGlossary(parsed);
    text = synced;
    onChange(parsed);
  }

  function importFile(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    void file.text().then((content) => {
      text = content;
      commit();
      input.value = '';
    });
  }

  function exportFile() {
    const blob = new Blob([serializeGlossary(parseGlossary(text))], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'sakutto-glossary.csv';
    link.click();
    URL.revokeObjectURL(url);
  }
</script>

<textarea
  rows="6"
  aria-label={t('glossaryHeading')}
  aria-describedby={describedBy}
  placeholder="source,target"
  bind:value={text}
  onblur={commit}
  spellcheck="false"></textarea>
<div class="row-actions">
  <label class="button secondary file">
    {t('glossaryImport')}
    <input type="file" accept=".csv,text/csv" onchange={importFile} />
  </label>
  <button class="button secondary" type="button" onclick={exportFile}>{t('glossaryExport')}</button>
</div>

<style>
  textarea {
    width: 100%;
    min-height: 112px;
    padding: 10px 12px;
    border: 1px solid var(--opt-control-border, var(--border));
    border-radius: 8px;
    background: transparent;
    color: var(--opt-text, var(--text));
    font: inherit;
    font-size: 13px;
    line-height: 1.5;
    resize: vertical;
    transition: border-color 0.12s;
  }

  textarea:focus-visible {
    border-color: var(--accent);
    outline: 2px solid color-mix(in srgb, var(--accent) 35%, transparent);
    outline-offset: 0;
  }

  .row-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 8px;
  }

  .file {
    position: relative;
    cursor: pointer;
  }

  .file:focus-within {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .file input {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
</style>
