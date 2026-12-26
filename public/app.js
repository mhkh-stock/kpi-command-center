// KPI Command Center frontend — vanilla JS, no dependencies.
// All server data is rendered with textContent/createElement only
// (dataset and KPI names are user input; never innerHTML them).
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const state = { datasets: [], kpisByDataset: new Map(), columnsByDataset: new Map() };

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function showNotice(msg) {
    const n = $('notice'); n.textContent = msg; n.hidden = !msg;
    if (msg) setTimeout(() => { n.hidden = true; }, 6000);
  }
  function showError(msg) {
    const e = $('error'); e.textContent = msg || ''; e.hidden = !msg;
  }
  async function api(path, options = {}) {
    const { headers, ...rest } = options;
    const res = await fetch(path, {
      ...rest,
      headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
    if (!res.ok) {
      const detail = body && Array.isArray(body.errors) && body.errors.length
        ? ' ' + body.errors.join(' ')
        : '';
      throw new Error(((body && body.error) || `Request failed (${res.status}).`) + detail);
    }
    return body;
  }
  const fmtNum = (v) => {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    if (Math.abs(n) >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (Number.isInteger(n)) return String(n);
    return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  };
  const fmtValue = (v, unit) => {
    if (v === null || v === undefined) return '—';
    if (unit === 'ratio') return (Number(v) * 100).toFixed(2) + '%';
    return fmtNum(v) + (unit ? ' ' + unit : '');
  };
  const fmtDate = (iso) => (iso ? String(iso).slice(0, 16).replace('T', ' ') : '—');

  // ---------------------------------------------------------- tabs
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      ['dashboard', 'datasets', 'kpis', 'history'].forEach((v) => {
        $('view-' + v).hidden = v !== tab.dataset.view;
      });
      showError('');
      if (tab.dataset.view === 'history') loadRuns().catch((e) => showError(e.message));
      if (tab.dataset.view === 'kpis') loadKpiList().catch((e) => showError(e.message));
    });
  });

  // ------------------------------------------------------- datasets
  function datasetLabel(d) {
    return `${d.name}${d.is_sample ? ' (SAMPLE)' : ''} — ${fmtNum(d.row_count)} rows`;
  }
  function fillDatasetSelect(select, keepValue = true) {
    const prev = keepValue ? select.value : '';
    select.replaceChildren();
    for (const d of state.datasets) {
      const opt = el('option', datasetLabel(d));
      opt.value = String(d.id);
      select.appendChild(opt);
    }
    if (prev && state.datasets.some((d) => String(d.id) === prev)) select.value = prev;
  }
  async function loadDatasets() {
    const { datasets } = await api('/api/datasets');
    state.datasets = datasets;
    ['dash-dataset', 'kpi-dataset', 'kpi-list-dataset', 'hist-dataset']
      .forEach((id) => fillDatasetSelect($(id)));
    renderDatasetList();
    await refreshKpiFormColumns();
  }
  function renderDatasetList() {
    const wrap = $('dataset-list');
    wrap.replaceChildren();
    if (!state.datasets.length) {
      wrap.appendChild(el('p', 'No datasets yet. Upload a CSV above.', 'muted'));
      return;
    }
    const table = el('table');
    const head = el('tr');
    ['Name', 'Rows', 'Columns', 'Created', ''].forEach((h, i) => {
      head.appendChild(el('th', h, i === 1 || i === 2 ? 'num' : ''));
    });
    table.appendChild(head);
    for (const d of state.datasets) {
      const tr = el('tr');
      const nameCell = el('td');
      nameCell.appendChild(el('span', d.name + ' '));
      if (d.is_sample) nameCell.appendChild(el('span', 'SAMPLE', 'badge'));
      tr.appendChild(nameCell);
      tr.appendChild(el('td', fmtNum(d.row_count), 'num'));
      tr.appendChild(el('td', fmtNum(d.column_count), 'num'));
      tr.appendChild(el('td', fmtDate(d.created_at)));
      const actions = el('td', null, 'row-actions');
      const profileBtn = el('button', 'Profile', 'ghost');
      profileBtn.type = 'button';
      profileBtn.addEventListener('click', () => showProfile(d).catch((e) => showError(e.message)));
      const delBtn = el('button', 'Delete (admin)', 'danger');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => adminDelete(
        `/api/datasets/${d.id}`, `dataset "${d.name}"`).catch((e) => showError(e.message)));
      actions.append(profileBtn, document.createTextNode(' '), delBtn);
      tr.appendChild(actions);
      table.appendChild(tr);
    }
    wrap.appendChild(table);
  }
  async function showProfile(d) {
    const { dataset } = await api(`/api/datasets/${d.id}/profile`);
    state.columnsByDataset.set(d.id, dataset.columns || []);
    $('profile-card').hidden = false;
    $('profile-title').textContent =
      `Column profile — ${dataset.name}${dataset.is_sample ? ' (SAMPLE)' : ''}`;
    const wrap = $('profile-table');
    wrap.replaceChildren();
    const table = el('table');
    const head = el('tr');
    ['Column', 'Type', 'Nulls', 'Distinct', 'Min', 'Max', 'Sample values']
      .forEach((h) => head.appendChild(el('th', h)));
    table.appendChild(head);
    for (const c of dataset.columns || []) {
      const tr = el('tr');
      tr.appendChild(el('td', c.name));
      tr.appendChild(el('td', c.inferred_type));
      tr.appendChild(el('td', fmtNum(c.null_count), 'num'));
      tr.appendChild(el('td', fmtNum(c.distinct_count), 'num'));
      tr.appendChild(el('td', c.min_value ?? '—'));
      tr.appendChild(el('td', c.max_value ?? '—'));
      tr.appendChild(el('td', (c.sample_values || []).join(', ')));
      table.appendChild(tr);
    }
    wrap.appendChild(table);
    $('profile-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  async function adminDelete(path, label) {
    const code = window.prompt(
      `Admin code required to delete ${label}. It is sent once and never stored.`);
    if (code === null) return;
    await api(path, { method: 'DELETE', headers: { 'x-admin-code': code } });
    showNotice(`Deleted ${label}.`);
    await loadDatasets();
  }

  const MAX_CSV_BYTES = 5 * 1024 * 1024; // mirrors the server cap
  $('up-file').addEventListener('change', async () => {
    const file = $('up-file').files[0];
    if (!file) return;
    if (file.size > MAX_CSV_BYTES) {
      showError(`That file is ${(file.size / 1048576).toFixed(1)} MB; the cap is 5 MB per dataset.`);
      $('up-file').value = '';
      return;
    }
    $('up-csv').value = await file.text();
    if (!$('up-name').value.trim()) {
      $('up-name').value = file.name.replace(/\.csv$/i, '').slice(0, 120);
    }
  });
  $('up-submit').addEventListener('click', async () => {
    showError('');
    if (new Blob([$('up-csv').value]).size > MAX_CSV_BYTES) {
      showError('That CSV is over the 5 MB per-dataset cap.');
      return;
    }
    try {
      const { dataset } = await api('/api/datasets', {
        method: 'POST',
        body: JSON.stringify({ name: $('up-name').value.trim(), csv: $('up-csv').value }),
      });
      showNotice(`Dataset "${dataset.name}" uploaded: ${fmtNum(dataset.row_count)} rows, ${fmtNum(dataset.column_count)} columns.`);
      $('up-csv').value = ''; $('up-file').value = '';
      await loadDatasets();
      $('dash-dataset').value = String(dataset.id);
      $('kpi-dataset').value = String(dataset.id);
      await refreshKpiFormColumns();
    } catch (e) { showError(e.message); }
  });

  // ---------------------------------------------------- KPI form/list
  async function columnsFor(datasetId) {
    if (!datasetId) return [];
    if (!state.columnsByDataset.has(datasetId)) {
      const { dataset } = await api(`/api/datasets/${datasetId}/profile`);
      state.columnsByDataset.set(datasetId, dataset.columns || []);
    }
    return state.columnsByDataset.get(datasetId);
  }
  function fillColumnSelect(select, columns, { optional = false, types = null } = {}) {
    const prev = select.value;
    select.replaceChildren();
    if (optional) {
      const none = el('option', '(none)'); none.value = '';
      select.appendChild(none);
    }
    for (const c of columns) {
      if (types && !types.includes(c.inferred_type)) continue;
      const opt = el('option', `${c.name} (${c.inferred_type})`);
      opt.value = c.name;
      select.appendChild(opt);
    }
    if ([...select.options].some((o) => o.value === prev)) select.value = prev;
  }
  async function refreshKpiFormColumns() {
    const id = Number($('kpi-dataset').value) || null;
    const columns = await columnsFor(id);
    fillColumnSelect($('kpi-measure'), columns, { types: ['number', 'integer'] });
    fillColumnSelect($('kpi-denominator'), columns, { types: ['number', 'integer'] });
    fillColumnSelect($('kpi-date'), columns, { optional: true, types: ['date'] });
    fillColumnSelect($('kpi-dimension'), columns,
      { optional: true, types: ['text', 'boolean'] });
  }
  $('kpi-dataset').addEventListener('change', () =>
    refreshKpiFormColumns().catch((e) => showError(e.message)));
  $('kpi-agg').addEventListener('change', () => {
    $('kpi-den-wrap').hidden = $('kpi-agg').value !== 'ratio';
    $('kpi-measure').disabled = $('kpi-agg').value === 'count';
  });

  $('kpi-submit').addEventListener('click', async () => {
    showError('');
    const agg = $('kpi-agg').value;
    const targetRaw = $('kpi-target').value.trim();
    const body = {
      dataset_id: Number($('kpi-dataset').value),
      name: $('kpi-name').value.trim(),
      description: $('kpi-desc').value.trim(),
      aggregation: agg,
      measure_column: agg === 'count' ? null : ($('kpi-measure').value || null),
      ratio_denominator_column: agg === 'ratio' ? ($('kpi-denominator').value || null) : null,
      date_column: $('kpi-date').value || null,
      dimension_column: $('kpi-dimension').value || null,
      grain: $('kpi-grain').value,
      target_value: targetRaw === '' ? null : Number(targetRaw),
      unit: $('kpi-unit').value.trim(),
      owner: $('kpi-owner').value.trim(),
    };
    try {
      const { kpi } = await api('/api/kpis', { method: 'POST', body: JSON.stringify(body) });
      showNotice(`KPI "${kpi.name}" saved to the governed catalogue.`);
      $('kpi-name').value = ''; $('kpi-desc').value = '';
      $('kpi-list-dataset').value = String(body.dataset_id);
      await loadKpiList();
    } catch (e) { showError(e.message); }
  });

  function formulaText(k) {
    if (k.aggregation === 'count') return 'count(rows)';
    if (k.aggregation === 'ratio') return `${k.measure_column} ÷ ${k.ratio_denominator_column}`;
    return `${k.aggregation}(${k.measure_column})`;
  }
  async function loadKpiList() {
    const id = $('kpi-list-dataset').value;
    const wrap = $('kpi-list');
    wrap.replaceChildren();
    if (!id) { wrap.appendChild(el('p', 'No dataset selected.', 'muted')); return; }
    const { kpis } = await api(`/api/kpis?dataset_id=${encodeURIComponent(id)}`);
    state.kpisByDataset.set(Number(id), kpis);
    if (!kpis.length) {
      wrap.appendChild(el('p', 'No KPIs defined for this dataset yet.', 'muted'));
      return;
    }
    const table = el('table');
    const head = el('tr');
    ['KPI', 'Formula', 'Date', 'Breakdown', 'Target', 'Owner', '']
      .forEach((h) => head.appendChild(el('th', h)));
    table.appendChild(head);
    for (const k of kpis) {
      const tr = el('tr');
      const nameCell = el('td');
      nameCell.appendChild(el('strong', k.name));
      if (k.description) nameCell.appendChild(el('div', k.description, 'muted'));
      tr.appendChild(nameCell);
      tr.appendChild(el('td', formulaText(k)));
      tr.appendChild(el('td', k.date_column || '—'));
      tr.appendChild(el('td', k.dimension_column || '—'));
      tr.appendChild(el('td', k.target_value === null ? '—' : fmtValue(k.target_value, k.unit), 'num'));
      tr.appendChild(el('td', k.owner || '—'));
      const actions = el('td', null, 'row-actions');
      const delBtn = el('button', 'Delete (admin)', 'danger');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        await adminDelete(`/api/kpis/${k.id}`, `KPI "${k.name}"`);
        await loadKpiList();
      });
      actions.appendChild(delBtn);
      tr.appendChild(actions);
      table.appendChild(tr);
    }
    wrap.appendChild(table);
  }
  $('kpi-list-dataset').addEventListener('change', () =>
    loadKpiList().catch((e) => showError(e.message)));

  // ------------------------------------------------------- dashboard
  function seriesTable(title, rows, unit) {
    const card = el('div', null, 'card');
    card.appendChild(el('h2', title));
    if (!rows.length) {
      card.appendChild(el('p', 'No buckets for this period.', 'muted'));
      return card;
    }
    const max = Math.max(...rows.map((r) => Math.abs(Number(r.value) || 0)), 0);
    const table = el('table');
    const head = el('tr');
    head.appendChild(el('th', 'Bucket'));
    head.appendChild(el('th', 'Value', 'num'));
    head.appendChild(el('th', ''));
    head.appendChild(el('th', 'Rows', 'num'));
    table.appendChild(head);
    for (const r of rows) {
      const tr = el('tr');
      tr.appendChild(el('td', r.bucket));
      tr.appendChild(el('td', fmtValue(r.value, unit), 'num'));
      const barCell = el('td');
      const wrap = el('div', null, 'bar-wrap');
      const bar = el('div', null, 'bar');
      bar.style.width = max > 0 && r.value !== null
        ? Math.max(1, Math.round((Math.abs(Number(r.value)) / max) * 100)) + '%'
        : '0%';
      wrap.appendChild(bar);
      barCell.appendChild(wrap);
      tr.appendChild(barCell);
      tr.appendChild(el('td', fmtNum(r.rows), 'num'));
      table.appendChild(tr);
    }
    card.appendChild(table);
    return card;
  }

  $('dash-run').addEventListener('click', async () => {
    showError('');
    const datasetId = Number($('dash-dataset').value);
    if (!datasetId) { showError('No dataset available yet.'); return; }
    try {
      const { kpis } = await api(`/api/kpis?dataset_id=${datasetId}`);
      if (!kpis.length) {
        showError('This dataset has no KPI definitions yet — add one in KPI Definitions.');
        return;
      }
      const body = {
        dataset_id: datasetId,
        kpi_ids: kpis.map((k) => k.id),
        from: $('dash-from').value || null,
        to: $('dash-to').value || null,
        grain: $('dash-grain').value,
      };
      const result = await api('/api/compute', { method: 'POST', body: JSON.stringify(body) });
      const byId = new Map(kpis.map((k) => [k.id, k]));
      const dataset = state.datasets.find((d) => d.id === datasetId);
      $('dash-meta').textContent =
        `Run #${result.run_id} · ${dataset ? dataset.name : 'dataset ' + datasetId}` +
        `${result.is_sample ? ' (SAMPLE data)' : ''} · grain ${result.grain}` +
        `${result.period.from || result.period.to
          ? ` · ${result.period.from || '…'} → ${result.period.to || '…'}`
          : ' · full period'}`;
      const exportLink = $('dash-export');
      exportLink.href = `/api/export?run_id=${result.run_id}&format=csv`;
      exportLink.hidden = false;

      const cards = $('dash-cards');
      cards.replaceChildren();
      const detail = $('dash-detail');
      detail.replaceChildren();
      for (const r of result.results) {
        const kpi = byId.get(r.kpi_id) || {};
        const card = el('div', null, 'kpi-card');
        card.appendChild(el('h3', r.name || kpi.name || `KPI ${r.kpi_id}`));
        card.appendChild(el('div', fmtValue(r.total, kpi.unit), 'kpi-value'));
        const sub = el('div', null, 'kpi-sub');
        if (r.target_value !== null && r.target_value !== undefined) {
          sub.appendChild(el('span',
            `Target ${fmtValue(r.target_value, kpi.unit)}` +
            (r.ratio_to_target !== null ? ` · ${(r.ratio_to_target * 100).toFixed(1)}% of target ` : ' ')));
          if (['green', 'amber', 'red'].includes(r.rag)) {
            sub.appendChild(el('span', r.rag.toUpperCase(), 'rag rag-' + r.rag));
          }
        } else {
          sub.textContent = formulaText(kpi);
        }
        card.appendChild(sub);
        if (r.diagnostics && (r.diagnostics.skipped_measure || r.diagnostics.skipped_date)) {
          card.appendChild(el('div',
            `Skipped: ${fmtNum(r.diagnostics.skipped_measure)} non-numeric, ` +
            `${fmtNum(r.diagnostics.skipped_date)} bad dates`, 'kpi-sub'));
        }
        cards.appendChild(card);
        if (r.series && r.series.length) {
          detail.appendChild(seriesTable(
            `${r.name} — trend (${r.grain})`, r.series, kpi.unit));
        }
        if (r.breakdown && r.breakdown.length) {
          detail.appendChild(seriesTable(
            `${r.name} — breakdown by ${kpi.dimension_column || 'dimension'}`,
            r.breakdown, kpi.unit));
        }
      }
      showNotice(`Computed ${result.results.length} KPI(s). Run #${result.run_id} logged in History.`);
    } catch (e) { showError(e.message); }
  });

  // --------------------------------------------------------- history
  async function loadRuns() {
    const id = $('hist-dataset').value;
    const wrap = $('run-list');
    wrap.replaceChildren();
    if (!id) { wrap.appendChild(el('p', 'No dataset selected.', 'muted')); return; }
    const { runs } = await api(`/api/runs?dataset_id=${encodeURIComponent(id)}`);
    if (!runs.length) {
      wrap.appendChild(el('p', 'No compute runs yet for this dataset.', 'muted'));
      return;
    }
    const table = el('table');
    const head = el('tr');
    ['Run', 'Period', 'Grain', 'Computed at', 'Export']
      .forEach((h) => head.appendChild(el('th', h)));
    table.appendChild(head);
    for (const run of runs) {
      const tr = el('tr');
      tr.appendChild(el('td', '#' + run.id));
      tr.appendChild(el('td',
        run.period_from || run.period_to
          ? `${run.period_from || '…'} → ${run.period_to || '…'}`
          : 'full period'));
      tr.appendChild(el('td', run.grain));
      tr.appendChild(el('td', fmtDate(run.created_at)));
      const cell = el('td');
      const link = el('a', 'CSV');
      link.href = `/api/export?run_id=${run.id}&format=csv`;
      cell.appendChild(link);
      tr.appendChild(cell);
      table.appendChild(tr);
    }
    wrap.appendChild(table);
  }
  $('hist-dataset').addEventListener('change', () =>
    loadRuns().catch((e) => showError(e.message)));

  // ------------------------------------------------------------ boot
  (async () => {
    try {
      const health = await api('/health');
      $('health').textContent =
        `v${health.version} · database: ${health.database}` +
        (health.database === 'memory' ? ' (local SAMPLE mode)' : '');
    } catch {
      $('health').textContent = 'Service unavailable';
    }
    try {
      await loadDatasets();
      // First paint: compute the SAMPLE workspace so value is visible
      // before any upload (only when a dataset with KPIs exists).
      if (state.datasets.length) $('dash-run').click();
    } catch (e) { showError(e.message); }
  })();
})();
