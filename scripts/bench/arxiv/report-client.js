(() => {
  const get = (id) => document.getElementById(id);
  const { rows, symptoms, serve } = JSON.parse(get('data').textContent);
  const pageSize = 50;
  let offset = 0;
  let sort = 'id';
  let direction = 1;
  let target;

  function cell(row, value) {
    const td = row.insertCell();
    td.textContent = value ?? '';
    return td;
  }

  function pageEntries(records) {
    const groups = new Map();
    for (const item of records) {
      const key = `${item.id}/${item.page ?? ''}`;
      let group = groups.get(key);
      if (!group) {
        group = { ...item, items: [], counts: new Map() };
        groups.set(key, group);
      }
      group.items.push(item);
      group.counts.set(item.kind, (group.counts.get(item.kind) ?? 0) + (item.count || 1));
    }
    return [...groups.values()];
  }

  function showDetail(row, entry) {
    const summary = cell(row, '');
    const total = entry.items.reduce((sum, item) => sum + item.count, 0);
    if (total) {
      const heading = document.createElement('strong');
      heading.textContent = `延べ ${total.toLocaleString('ja-JP')} 件`;
      summary.append(heading);
    }
    const details = document.createElement('details');
    const heading = document.createElement('summary');
    heading.textContent = '検出の根拠';
    details.append(heading);
    for (const [kind, count] of entry.counts) {
      const line = document.createElement('div');
      const { label, unit } = symptoms[kind];
      line.textContent = `${label} ${count.toLocaleString('ja-JP')} ${unit}`;

      summary.append(line);
    }
    for (const item of entry.items) {
      const line = document.createElement('div');
      line.textContent = [item.kind, item.role, item.detail, item.snippet]
        .filter(Boolean)
        .join(' · ');
      details.append(line);
    }
    cell(row, '').append(details);
  }

  function render() {
    const subject = get('subject').value;
    const kind = get('kind').value;
    const query = get('query').value.trim().toLocaleLowerCase();
    const filtered = pageEntries(
      rows.filter(
        (row) =>
          (!subject || row.subject === subject) &&
          (!kind || row.kind === kind) &&
          (!query ||
            `${row.id} ${row.title ?? ''} ${row.snippet ?? ''} ${row.kind} ${symptoms[row.kind]?.label ?? ''} ${row.detail}`
              .toLocaleLowerCase()
              .includes(query)),
      ),
    );
    filtered.sort(
      (left, right) =>
        direction *
        (String(left[sort] ?? '').localeCompare(String(right[sort] ?? '')) ||
          left.id.localeCompare(right.id) ||
          (left.page ?? 0) - (right.page ?? 0)),
    );
    const body = get('detail').tBodies[0];
    body.replaceChildren();
    for (const entry of filtered.slice(offset, offset + pageSize)) {
      const row = body.insertRow();
      const label = entry.page ? `${entry.id} · p.${entry.page}` : entry.id;
      const first = cell(row, label);
      if (/^\d{4}\.\d{4,5}v[1-9]\d*$/u.test(entry.id)) {
        const link = document.createElement('a');
        link.href = `https://arxiv.org/pdf/${entry.id}${entry.page ? `#page=${entry.page}` : ''}`;
        link.textContent = entry.page ? `PDF の ${entry.page} ページ目を開く` : 'PDF を開く';
        link.title = entry.title ?? '';
        link.target = '_blank';
        link.rel = 'noopener';
        const nodes = [document.createTextNode(entry.id), document.createElement('br'), link];
        if (entry.exportedPdf?.before || entry.exportedPdf?.after) {
          nodes.push(document.createElement('br'));
          const pdfLinks = [
            entry.exportedPdf.before ? ['修正前PDF', entry.exportedPdf.before] : null,
            entry.exportedPdf.after ? ['修正後PDF', entry.exportedPdf.after] : null,
          ].filter(Boolean);
          pdfLinks.forEach(([text, href], idx) => {
            if (idx > 0) nodes.push(document.createTextNode(' · '));
            const pdfLink = document.createElement('a');
            pdfLink.href = href;
            pdfLink.textContent = text;
            pdfLink.target = '_blank';
            pdfLink.rel = 'noopener';
            nodes.push(pdfLink);
          });
        }
        first.replaceChildren(...nodes);
      }
      cell(row, entry.subject);
      showDetail(row, entry);
      const action = cell(row, '');
      if (entry.page) {
        const button = document.createElement('button');
        button.textContent = '再検査';
        button.addEventListener('click', () => openDialog(entry));
        action.append(button);
      }
    }
    get('previous').disabled = offset === 0;
    get('next').disabled = offset + pageSize >= filtered.length;
    get('range').textContent = filtered.length
      ? `${offset + 1}–${Math.min(offset + pageSize, filtered.length)} / ${filtered.length.toLocaleString('ja-JP')} 行（ページ単位、ページ不明は論文単位）`
      : '0 行';
  }

  function reset() {
    offset = 0;
    render();
  }

  function requestParams() {
    if (
      !target ||
      !get('version').checkValidity() ||
      !get('version').value ||
      !/^\d{4}\.\d{4,5}v[1-9]\d*$/u.test(target.id) ||
      !Number.isSafeInteger(target.page) ||
      target.page < 1
    )
      return null;
    return {
      version: `v${get('version').value.replace(/^v/u, '')}`,
      id: target.id,
      page: target.page,
      hash: /^[a-f0-9]{64}$/u.test(target.hash) ? target.hash : null,
      mode: get('mode').value,
    };
  }

  function showCommand() {
    const params = requestParams();
    if (!params) {
      get('command').textContent = '有効なリリースバージョンを入力してください。';
      return;
    }
    const flag = { layout: '', build: ' --build-extension', browser: ' --browser-repro' }[
      params.mode
    ];
    const checksum = params.hash ? ` --expect-pdf-sha256 ${params.hash}` : '';
    get('command').textContent =
      `pnpm bench:pdf:arxiv --sakutto-version ${params.version} --ids ${params.id} --page ${params.page}${checksum}${flag}`;
  }

  function openDialog(entry) {
    target = entry;
    get('target').textContent = `${entry.id} · p.${entry.page}`;
    if (!get('execute')?.disabled) {
      get('status').textContent = '';
      get('log').hidden = true;
    }
    showCommand();
    get('reproduce').showModal();
  }

  for (const id of ['subject', 'kind', 'query']) get(id).addEventListener('input', reset);
  for (const button of document.querySelectorAll('[data-sort]')) {
    button.addEventListener('click', () => {
      direction = sort === button.dataset.sort ? -direction : 1;
      sort = button.dataset.sort;
      reset();
    });
  }
  for (const button of document.querySelectorAll('[data-subject]')) {
    button.addEventListener('click', () => {
      get('subject').value = button.dataset.subject;
      get('kind').value = button.dataset.kind;
      get('query').value = '';
      reset();
      get('details').scrollIntoView();
    });
  }
  get('previous').addEventListener('click', () => {
    offset -= pageSize;
    render();
  });
  get('next').addEventListener('click', () => {
    offset += pageSize;
    render();
  });
  get('version').addEventListener('input', showCommand);
  get('mode').addEventListener('input', showCommand);
  get('copy').addEventListener('click', async () => {
    if (!requestParams()) return;
    try {
      await navigator.clipboard.writeText(get('command').textContent);
      get('status').textContent = 'コピーしました。';
    } catch {
      getSelection()?.selectAllChildren(get('command'));
      get('status').textContent = '選択したコマンドをコピーしてください。';
    }
  });

  async function request(path, options) {
    const response = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'X-Sakutto-Token': serve.token },
    });
    const json = await response.json();
    if (!response.ok) throw new Error(json.error);
    return json;
  }

  get('execute')?.addEventListener('click', async () => {
    const params = requestParams();
    if (!params) return;
    const execute = get('execute');
    execute.disabled = true;
    get('status').textContent = '再検査を準備しています…';
    get('log').hidden = false;
    get('log').textContent = '';
    try {
      const { job } = await request('/api/reproduce', {
        method: 'POST',
        body: JSON.stringify({ ...params, source: location.pathname }),
      });
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const state = await request(`/api/jobs/${job}`);
        get('log').textContent = state.log;
        if (state.active) continue;
        get('status').textContent = state.error ?? '再検査が完了しました。';
        if (state.report) {
          const link = document.createElement('a');
          link.href = state.report;
          link.textContent = ' 結果を開く';
          get('status').append(link);
        }
        break;
      }
    } catch (error) {
      get('status').textContent = error.message;
    } finally {
      execute.disabled = false;
    }
  });
  render();
})();
