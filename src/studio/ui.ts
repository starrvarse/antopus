// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * The parts of the Studio page added in 0.3.0: the Explore views (overview, graph, properties,
 * semantic search, key-value), the views list, EXPLAIN in the SQL console, and the key prompt
 * of an encrypted database. Plain CSS and JavaScript in strings, as the rest of the page: no
 * external assets, nothing fetched from anywhere but this server.
 *
 * The client code is written without backticks and without template placeholders (it is
 * placed inside the page's template string), and everything that came from the database is
 * put on the page with textContent or escapeHtml.
 */
import { SIGNATURE } from '../identity.js';

/** Flat line icons added for these views (24x24, stroke = currentColor), merged into the page's set */
export const EXTRA_ICON_PATHS: Record<string, string> = {
  grid: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
  graph: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="8" r="2.5"/><circle cx="9" cy="18" r="2.5"/><path d="M8.3 7l7.4.6M7 8.3l1.4 7.3M16.6 10l-5.9 6.2"/>',
  tag: '<path d="M3 12V4h8l9 9-8 8z"/><circle cx="7.5" cy="8" r="1.3"/>',
  sparkle: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  lock: '<rect x="4" y="10" width="16" height="11"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  plan: '<path d="M4 5h6M4 12h4M4 19h6M14 5h6M12 12h8M14 19h6M10 5v14"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  focus: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
};

export function studioExtraCss(): string {
  return String.raw`
    /* ---------- 0.3.0 views: flat, square, no shadows ---------- */
    .explore-nav .nav-item .row-count { font-size: 10.5px; }
    .panel-view { display: none; }
    .ov-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); border-top: 1px solid var(--border-subtle); border-left: 1px solid var(--border-subtle); margin-bottom: 16px; }
    @media (max-width: 1100px) { .ov-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
    .ov-tile { background: var(--bg-surface); padding: 10px 12px; border-right: 1px solid var(--border-subtle); border-bottom: 1px solid var(--border-subtle); min-width: 0; }
    .ov-tile .ov-num { font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.2; }
    .ov-tile .ov-label { font-size: 11px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .ov-cols { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 16px; align-items: start; }
    .ov-section { background: var(--bg-surface); border: 1px solid var(--border-subtle); margin-bottom: 16px; }
    .ov-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border-subtle); font-weight: 600; }
    .ov-section-head .panel-hint { font-weight: 400; }
    .ov-section table.data-grid { border: none; }
    .ov-file { display: grid; grid-template-columns: 120px 1fr; }
    .ov-file > div { padding: 6px 12px; border-bottom: 1px solid var(--border-subtle); min-width: 0; word-break: break-all; }
    .ov-file > div:nth-child(odd) { color: var(--text-muted); }
    .ov-file > div:nth-last-child(-n+2) { border-bottom: none; }
    .ov-file > div.sig-line { font-size: 11.5px; color: var(--text-muted); word-break: normal; }
    .link-cell { color: var(--primary); cursor: pointer; }
    .num-cell { text-align: right; font-variant-numeric: tabular-nums; }
    .bar { height: 6px; background: var(--badge-bg); position: relative; min-width: 60px; }
    .bar > span { position: absolute; left: 0; top: 0; bottom: 0; background: var(--primary); }
    .chip { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 8px; border: 1px solid var(--border-subtle); background: var(--bg-surface); color: var(--text-main); font-size: 12px; cursor: pointer; user-select: none; }
    .chip .swatch { width: 10px; height: 10px; flex-shrink: 0; }
    .chip .chip-count { color: var(--text-subtle); font-variant-numeric: tabular-nums; }
    .chip.off { color: var(--text-subtle); background: transparent; }
    .chip.off .swatch { opacity: 0.25; }
    .type-badge { display: inline-block; padding: 0 6px; height: 18px; line-height: 18px; font-size: 11px; background: var(--badge-bg); color: var(--badge-text); font-family: var(--mono); }
    .label-badge { display: inline-block; padding: 0 6px; height: 18px; line-height: 18px; font-size: 11px; color: #fff; font-weight: 600; }
    .view-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
    .view-bar .form-input { width: auto; height: var(--control-h); }
    .view-bar .grow { flex: 1; }

    /* Graph */
    .graph-layout { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 12px; height: calc(100vh - 150px); min-height: 420px; }
    .graph-stage { position: relative; background: var(--bg-surface); border: 1px solid var(--border-subtle); overflow: hidden; }
    .graph-stage svg { width: 100%; height: 100%; display: block; cursor: grab; }
    .graph-stage svg.panning { cursor: grabbing; }
    .graph-stage .g-edge { stroke: var(--border-strong); stroke-width: 1.2; }
    .graph-stage .g-edge-label { font-size: 9px; fill: var(--text-subtle); font-family: var(--mono); pointer-events: none; }
    .graph-stage .g-node { cursor: pointer; }
    .graph-stage .g-node circle { stroke: var(--bg-surface); stroke-width: 2; }
    .graph-stage .g-node.selected circle { stroke: var(--text-main); stroke-width: 3; }
    .graph-stage .g-node text { font-size: 11.5px; fill: var(--text-main); pointer-events: none; }
    .graph-stage .g-node .g-id { font-size: 9px; fill: #fff; font-weight: 600; }
    .graph-legend { position: absolute; left: 8px; top: 8px; display: flex; flex-wrap: wrap; gap: 4px; max-width: calc(100% - 16px); }
    .graph-status { position: absolute; left: 0; right: 0; bottom: 0; padding: 4px 8px; font-size: 11px; color: var(--text-subtle); background: var(--bg-surface); border-top: 1px solid var(--border-subtle); }
    .graph-side { background: var(--bg-surface); border: 1px solid var(--border-subtle); overflow: auto; }
    .graph-side .side-head { padding: 10px 12px; border-bottom: 1px solid var(--border-subtle); display: flex; align-items: center; gap: 8px; }
    .graph-side .side-body { padding: 8px 12px; }
    .prop-list { display: grid; grid-template-columns: minmax(70px, auto) 1fr; font-size: 12px; }
    .prop-list > div { padding: 4px 0; border-bottom: 1px solid var(--border-subtle); min-width: 0; word-break: break-word; }
    .prop-list > div:nth-child(odd) { color: var(--text-muted); padding-right: 10px; }
    .nb-item { display: flex; align-items: center; gap: 6px; padding: 4px 0; border-bottom: 1px solid var(--border-subtle); font-size: 12px; cursor: pointer; }
    .nb-item:hover { color: var(--primary); }
    .nb-item .edge-type { font-family: var(--mono); font-size: 10.5px; color: var(--text-subtle); white-space: nowrap; flex-shrink: 0; }
    .nb-item .label-badge { flex-shrink: 0; }
    .nb-item .nb-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    /* Properties */
    .props-layout { display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 12px; align-items: start; }
    .label-list { background: var(--bg-surface); border: 1px solid var(--border-subtle); }
    .label-list .nav-item { border-radius: 0; margin: 0; height: 32px; padding: 0 10px; border-bottom: 1px solid var(--border-subtle); }

    /* Semantic search */
    .hit { background: var(--bg-surface); border: 1px solid var(--border-subtle); padding: 10px 12px; margin-bottom: -1px; display: grid; grid-template-columns: minmax(0, 1fr) 120px; gap: 12px; }
    .hit-title { font-weight: 600; margin-bottom: 2px; }
    .hit-text { margin-bottom: 2px; }
    .hit-fields { font-size: 11.5px; color: var(--text-subtle); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hit-score .bar { width: 100%; }
    .hit-score { width: 120px; justify-self: end; text-align: right; font-size: 11px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
    .hit-score .bar { margin-top: 4px; }
    .empty-state { background: var(--bg-surface); border: 1px dashed var(--border-strong); padding: 20px; color: var(--text-muted); }
    .empty-state .panel-title { color: var(--text-main); margin-bottom: 8px; }

    /* Key-value */
    .kv-layout { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 12px; align-items: start; }
    .kv-layout tr.selected td { background: var(--primary-light); }
    .kv-layout .ov-section { overflow: hidden; min-width: 0; }
    .kv-table { table-layout: fixed; width: 100%; }
    .kv-table td { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .kv-key-head { flex: 1; min-width: 0; overflow-wrap: anywhere; font-family: var(--mono); font-size: 12px; }
    .kv-detail pre { white-space: pre-wrap; word-break: break-word; font-size: 12px; max-height: 50vh; overflow: auto; background: var(--bg-page); border: 1px solid var(--border-subtle); padding: 8px; }
    td.mono, .mono { font-family: var(--mono); font-size: 12px; }
    td.preview { color: var(--text-muted); max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    /* EXPLAIN */
    .plan-detail { font-family: var(--mono); font-size: 12px; white-space: pre; }
    .plan-scan { font-weight: 600; }

    @media (max-width: 900px) {
      .graph-layout, .kv-layout, .props-layout, .ov-cols { grid-template-columns: 1fr; }
      .graph-layout { height: auto; }
      .graph-stage { height: 60vh; }
    }
`;
}

type IconFn = (name: string) => string;

/** Sidebar group shown above Tables */
export function studioExtraSidebar(icon: IconFn): string {
  const item = (id: string, ic: string, text: string) =>
    `<div class="nav-item" id="nav-${id}" onclick="showPanel('${id}')">${icon(ic)}<span>${text}</span><span class="row-count" id="navcount-${id}"></span></div>`;
  return `
      <div class="menu-group-header"><span>Explore</span></div>
      <div class="explore-nav">
        ${item('overview', 'grid', 'Overview')}
        ${item('graph', 'graph', 'Graph')}
        ${item('properties', 'tag', 'Properties')}
        ${item('semantic', 'sparkle', 'Semantic search')}
        ${item('kv', 'key', 'Key-value')}
      </div>
      <div style="height: 14px;"></div>`;
}

/** Sidebar group listing the views (after Tables) */
export function studioViewsSidebar(): string {
  return `
      <div class="menu-group-header" style="margin-top: 14px;"><span>Views</span></div>
      <div id="sidebarViewsList"><div class="empty-hint">No views</div></div>`;
}

/** The content of each new view (inside .content-body) */
export function studioExtraHtml(icon: IconFn): string {
  return `
      <!-- Overview -->
      <div id="panel-overview" class="panel-view">
        <div id="overviewBody"></div>
      </div>

      <!-- Graph: records as nodes, relationships as lines -->
      <div id="panel-graph" class="panel-view">
        <div class="view-bar">
          <select class="form-input" id="graphLabel" onchange="loadGraph()"><option value="">All labels</option></select>
          <select class="form-input" id="graphLimit" onchange="loadGraph()">
            <option value="15">15 records</option><option value="30" selected>30 records</option><option value="60">60 records</option><option value="120">120 records</option>
          </select>
          <span class="grow"></span>
          <button class="btn" onclick="fitGraph()" title="Fit to screen">${icon('focus')}<span>Fit</span></button>
          <button class="icon-btn" onclick="loadGraph()" title="Reload">${icon('refresh')}</button>
        </div>
        <div class="graph-layout">
          <div class="graph-stage" id="graphStage">
            <svg id="graphSvg" xmlns="http://www.w3.org/2000/svg"></svg>
            <div class="graph-legend" id="graphLegend"></div>
            <div class="graph-status" id="graphStatus"></div>
          </div>
          <aside class="graph-side" id="graphSide"></aside>
        </div>
      </div>

      <!-- Properties: labels, their properties with types and counts, relationship kinds -->
      <div id="panel-properties" class="panel-view">
        <div class="props-layout">
          <div class="label-list" id="propLabels"></div>
          <div>
            <div class="ov-section">
              <div class="ov-section-head"><span id="propTitle">Properties</span><span class="panel-hint" id="propCount"></span></div>
              <table class="data-grid"><thead><tr><th>Property</th><th>Type</th><th class="num-cell">Records</th><th style="width: 160px;">Coverage</th><th style="width: 110px;"></th></tr></thead><tbody id="propBody"></tbody></table>
            </div>
            <div class="ov-section">
              <div class="ov-section-head"><span>Relationships</span></div>
              <table class="data-grid"><thead><tr><th>Type</th><th>From</th><th>To</th><th class="num-cell">Count</th></tr></thead><tbody id="relBody"></tbody></table>
            </div>
          </div>
        </div>
      </div>

      <!-- Semantic search over vector indexes (works offline with the built-in basic() embedder) -->
      <div id="panel-semantic" class="panel-view">
        <div class="view-bar">
          <select class="form-input" id="semIndex" style="max-width: 280px;"></select>
          <select class="form-input" id="semMode">
            <option value="hybrid">Hybrid</option><option value="semantic">Meaning</option><option value="text">Words</option>
          </select>
          <div class="search-box search-box-wide grow">
            <span class="search-icon">${icon('search')}</span>
            <input type="text" id="semQuery" autocomplete="off" spellcheck="false" placeholder="Describe what you are looking for" onkeydown="if (event.key === 'Enter') runSemantic()">
          </div>
          <button class="btn btn-primary" onclick="runSemantic()">${icon('sparkle')}<span>Search</span></button>
        </div>
        <div class="panel-hint" id="semMeta" style="margin-bottom: 8px;"></div>
        <div id="semResults"></div>
      </div>

      <!-- Key-value browser -->
      <div id="panel-kv" class="panel-view">
        <div class="view-bar">
          <select class="form-input" id="kvNs" onchange="loadKvKeys()"></select>
          <div class="search-box grow">
            <span class="search-icon">${icon('search')}</span>
            <input type="text" id="kvPrefix" autocomplete="off" spellcheck="false" placeholder="Key prefix" oninput="kvPrefixChanged()">
          </div>
          <button class="icon-btn" onclick="loadKvKeys()" title="Refresh">${icon('refresh')}</button>
        </div>
        <div class="kv-layout">
          <div class="ov-section" style="margin-bottom: 0;">
            <table class="data-grid kv-table"><thead><tr><th style="width: 32%;">Key</th><th style="width: 84px;">Type</th><th class="num-cell" style="width: 70px;">Size</th><th style="width: 150px;">Expires</th><th>Value</th></tr></thead><tbody id="kvBody"></tbody></table>
            <div class="panel-hint" id="kvMore" style="padding: 6px 12px;"></div>
          </div>
          <div class="ov-section kv-detail" id="kvDetail" style="margin-bottom: 0;"></div>
        </div>
      </div>

      <!-- A view: its definition and its rows -->
      <div id="panel-viewdef" class="panel-view">
        <div class="ov-section">
          <div class="ov-section-head"><span>Definition</span><span class="panel-hint">read-only</span></div>
          <pre class="code-editor" id="viewSql" style="height: auto; border: none; max-height: 160px;"></pre>
        </div>
        <div class="panel-hint" id="viewMeta" style="margin-bottom: 6px;"></div>
        <div class="table-container"><table class="data-grid" id="viewGrid"></table></div>
      </div>`;
}

/** The page's client code for the new views */
export function studioExtraScript(): string {
  return String.raw`
    // ---------- 0.3.0 views ----------
    const PANELS = ['overview', 'graph', 'properties', 'semantic', 'kv', 'viewdef'];
    const PANEL_TITLES = { overview: 'Overview', graph: 'Graph', properties: 'Properties', semantic: 'Semantic search', kv: 'Key-value' };
    const LABEL_COLORS = ['#2563eb', '#16a34a', '#d97706', '#9333ea', '#dc2626', '#0891b2', '#db2777', '#65a30d', '#7c3aed', '#ea580c', '#0d9488', '#4f46e5'];
    let currentPanel = null;
    let currentView = null;
    let viewsMeta = [];

    async function api(path, body) {
      const res = await fetch(path, body === undefined ? undefined : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      let data;
      try { data = await res.json(); } catch (e) { data = { error: res.statusText }; }
      if (!res.ok || (data && data.error)) throw new Error((data && data.error) || res.statusText);
      return data;
    }

    function hidePanels() {
      PANELS.forEach(p => { const el = document.getElementById('panel-' + p); if (el) el.style.display = 'none'; });
    }

    function renderExploreNav() {
      PANELS.forEach(p => {
        const el = document.getElementById('nav-' + p);
        if (el) el.classList.toggle('active', currentPanel === p);
      });
      renderSidebarViews();
    }

    function leavePanel() {
      currentPanel = null;
      currentView = null;
      hidePanels();
      renderExploreNav();
    }

    function showPanel(name, title) {
      currentPanel = name;
      currentBucket = null;
      currentIndex = null;
      document.querySelector('.segmented-tabs-bar').style.display = 'none';
      document.getElementById('recordsToolbar').style.display = 'none';
      document.getElementById('insertRowBtn').style.display = 'none';
      ['records', 'schema', 'sql', 'rls', 'metrics', 'storage', 'search'].forEach(v => {
        document.getElementById('view-' + v).style.display = 'none';
      });
      hidePanels();
      document.getElementById('panel-' + name).style.display = 'block';
      document.querySelector('.content-body').classList.remove('fill');
      document.getElementById('viewTitle').innerText = title || PANEL_TITLES[name] || name;
      renderExploreNav();
      renderSidebarTables();
      renderSidebarBuckets();
      renderSidebarIndexes();
      if (name === 'overview') loadOverview();
      else if (name === 'graph') loadGraph();
      else if (name === 'properties') loadProperties();
      else if (name === 'semantic') loadSemantic();
      else if (name === 'kv') loadKv();
    }

    function fmtNum(n) { return Number(n || 0).toLocaleString(); }
    function fmtBytes(n) {
      if (n === null || n === undefined) return '—';
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let i = 0; let v = n;
      while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
      return (i === 0 ? v : v.toFixed(1)) + ' ' + units[i];
    }
    function labelColor(label) {
      const all = graphState.labelOrder;
      let i = all.indexOf(label);
      if (i < 0) { all.push(label); i = all.length - 1; }
      return LABEL_COLORS[i % LABEL_COLORS.length];
    }

    // ---------- Overview ----------
    async function loadOverview() {
      const box = document.getElementById('overviewBody');
      let d;
      try { d = await api('/api/overview'); } catch (err) { box.innerHTML = ''; toast.error('Could not load the overview: ' + err.message); return; }
      const rows = d.tables.reduce((s, t) => s + t.rows, 0);
      const tile = (num, label) => '<div class="ov-tile"><div class="ov-num">' + escapeHtml(num) + '</div><div class="ov-label">' + escapeHtml(label) + '</div></div>';
      let html = '<div class="ov-grid">' +
        tile(fmtNum(d.tables.length), 'Tables') + tile(fmtNum(rows), 'Rows') + tile(fmtNum(d.views), 'Views') +
        tile(fmtNum(d.graph.records), 'Graph records') + tile(fmtNum(d.graph.labels.length), 'Labels') + tile(fmtNum(d.graph.relations), 'Relationships') +
        tile(fmtNum(d.kvKeys), 'Key-value keys') + tile(fmtNum(d.vectorIndexes), 'Vector indexes') + tile(fmtNum(d.searchIndexes), 'Search indexes') +
        tile(fmtNum(d.buckets), 'Buckets') + tile(fmtNum(d.policies), 'Policies') + tile(fmtBytes(d.fileBytes), 'File size') +
        '</div>';
      html += '<div class="ov-cols"><div>';
      html += '<div class="ov-section"><div class="ov-section-head"><span>Tables</span><span class="panel-hint">' + fmtNum(d.systemTables) + ' system tables not shown</span></div>' +
        '<table class="data-grid"><thead><tr><th>Name</th><th class="num-cell">Rows</th><th class="num-cell">Columns</th><th class="num-cell">Indexes</th></tr></thead><tbody>' +
        (d.tables.length ? d.tables.map(t => '<tr><td class="link-cell" data-table="' + escapeHtml(t.name) + '">' + escapeHtml(t.name) + '</td><td class="num-cell">' + fmtNum(t.rows) + '</td><td class="num-cell">' + t.columns + '</td><td class="num-cell">' + t.indexes + '</td></tr>').join('')
          : '<tr><td colspan="4" class="cell-empty">No tables</td></tr>') +
        '</tbody></table></div>';
      html += '</div><div>';
      html += '<div class="ov-section"><div class="ov-section-head"><span>Database</span></div><div class="ov-file">' +
        '<div>File</div><div class="mono"></div>' +
        '<div>Format</div><div>v' + escapeHtml(d.about.formatVersion) + (d.about.encrypted ? ', encrypted (AES-256-GCM)' : ', not encrypted') + '</div>' +
        '<div>Antopus</div><div>' + escapeHtml(d.about.version) + '</div>' +
        '<div>Signature</div><div class="sig-line"></div>' +
        '</div></div>';
      html += '<div class="ov-section"><div class="ov-section-head"><span>Graph labels</span></div>' +
        '<table class="data-grid"><tbody>' +
        (d.graph.labels.length ? d.graph.labels.map(l => '<tr><td><span class="label-badge" style="background:' + labelColor(l.label) + '">' + escapeHtml(l.label) + '</span></td><td class="num-cell">' + fmtNum(l.count) + '</td></tr>').join('')
          : '<tr><td class="cell-empty">No graph records</td></tr>') +
        '</tbody></table></div>';
      html += '</div></div>';
      box.innerHTML = html;
      box.querySelector('.ov-file .mono').textContent = d.about.path;
      box.querySelector('.ov-file .sig-line').textContent = d.about.signature;
      box.querySelectorAll('[data-table]').forEach(el => { el.onclick = () => { leavePanel(); selectTable(el.getAttribute('data-table')); }; });
      document.getElementById('navcount-kv').textContent = d.kvKeys ? fmtNum(d.kvKeys) : '';
      document.getElementById('navcount-graph').textContent = d.graph.records ? fmtNum(d.graph.records) : '';
    }

    // ---------- Views ----------
    async function fetchViews() {
      try { viewsMeta = (await api('/api/views')).views; } catch (err) { viewsMeta = []; }
      renderSidebarViews();
    }

    function renderSidebarViews() {
      const box = document.getElementById('sidebarViewsList');
      if (!box) return;
      box.innerHTML = '';
      if (!viewsMeta.length) { box.innerHTML = '<div class="empty-hint">No views</div>'; return; }
      viewsMeta.forEach(v => {
        const item = document.createElement('div');
        item.className = 'nav-item' + (currentPanel === 'viewdef' && currentView === v.name ? ' active' : '');
        item.innerHTML = ICONS.eye + '<span></span>';
        item.children[1].textContent = v.name;
        item.onclick = () => openView(v.name);
        box.appendChild(item);
      });
    }

    async function openView(name) {
      currentView = name;
      showPanel('viewdef', name);
      const v = viewsMeta.find(x => x.name === name);
      document.getElementById('viewSql').textContent = v ? v.sql : '';
      const grid = document.getElementById('viewGrid');
      const meta = document.getElementById('viewMeta');
      grid.innerHTML = '';
      try {
        const d = await api('/api/views/rows?name=' + encodeURIComponent(name) + '&limit=100');
        meta.textContent = d.rows.length + ' row(s)' + (d.rows.length === d.limit ? ' (first ' + d.limit + ')' : '');
        if (!d.rows.length) { grid.innerHTML = '<tbody><tr><td class="cell-empty">No rows</td></tr></tbody>'; return; }
        const cols = Object.keys(d.rows[0]);
        grid.innerHTML = '<thead><tr>' + cols.map(c => '<th>' + escapeHtml(c) + '</th>').join('') + '</tr></thead><tbody>' +
          d.rows.map(r => '<tr>' + cols.map(c => valueCell(r[c])).join('') + '</tr>').join('') + '</tbody>';
      } catch (err) {
        meta.textContent = '';
        toast.error('Could not read the view: ' + err.message);
      }
    }

    // ---------- EXPLAIN (SQL console) ----------
    async function explainSql() {
      const sql = document.getElementById('sqlInput').value;
      const meta = document.getElementById('sqlExecutionMeta');
      const errorBox = document.getElementById('sqlError');
      const table = document.getElementById('sqlResultGrid');
      errorBox.classList.remove('show');
      meta.innerText = 'Planning...';
      let d;
      try { d = await api('/api/explain', { sql }); } catch (err) {
        meta.innerText = 'EXPLAIN failed';
        errorBox.textContent = err.message;
        errorBox.classList.add('show');
        table.innerHTML = '<thead><tr><th>Plan</th></tr></thead><tbody><tr><td class="cell-empty">No plan</td></tr></tbody>';
        return;
      }
      meta.innerText = 'Plan: ' + d.plan.length + ' step(s) in ' + d.durationMs + ' ms (not run)';
      const depth = {};
      d.plan.forEach(p => { depth[p.id] = p.parent && depth[p.parent] !== undefined ? depth[p.parent] + 1 : 0; });
      table.innerHTML = '<thead><tr><th style="width: 40px;">#</th><th>Step</th><th>Table</th><th>Index</th><th>Join</th><th class="num-cell">Est. rows</th></tr></thead><tbody>' +
        d.plan.map(p => '<tr><td class="num-cell">' + p.id + '</td>' +
          '<td><span class="plan-detail">' + '  '.repeat(depth[p.id] || 0) + (depth[p.id] ? '└ ' : '') + '</span><span class="plan-scan">' + escapeHtml(p.scan || p.detail || '') + '</span> <span class="panel-hint">' + escapeHtml(p.scan ? p.detail || '' : '') + '</span></td>' +
          '<td class="mono">' + escapeHtml(p.table || '') + '</td><td class="mono">' + escapeHtml(p.index || '') + '</td><td>' + escapeHtml(p.join || '') + '</td>' +
          '<td class="num-cell">' + (p.estimatedRows === null || p.estimatedRows === undefined ? '—' : fmtNum(p.estimatedRows)) + '</td></tr>').join('') +
        '</tbody>';
    }

    // ---------- Graph ----------
    const graphState = { nodes: new Map(), edges: new Map(), hidden: new Set(), labelOrder: [], labels: [], selected: null, view: null, expanded: new Set() };

    function nodeCaption(r) {
      for (const k of ['name', 'title', 'label', 'sku', 'email', 'city', 'code']) {
        if (typeof r[k] === 'string' && r[k]) return r[k];
      }
      for (const k of Object.keys(r)) if (k[0] !== '$' && typeof r[k] === 'string' && r[k].length <= 40) return r[k];
      return r.$label + ' ' + r.$id;
    }

    async function loadGraph() {
      const labelSel = document.getElementById('graphLabel');
      try {
        const schema = await api('/api/graph/schema');
        graphState.labels = schema.labels;
        const keep = labelSel.value;
        labelSel.innerHTML = '<option value="">All labels</option>' + schema.labels.map(l => '<option value="' + escapeHtml(l.label) + '">' + escapeHtml(l.label) + ' (' + fmtNum(l.count) + ')</option>').join('');
        if (schema.labels.some(l => l.label === keep)) labelSel.value = keep;
        schema.labels.forEach(l => labelColor(l.label));
        const d = await api('/api/graph/view?limit=' + document.getElementById('graphLimit').value + (labelSel.value ? '&label=' + encodeURIComponent(labelSel.value) : ''));
        graphState.nodes = new Map();
        graphState.edges = new Map();
        graphState.expanded = new Set();
        d.nodes.forEach(n => graphState.nodes.set(n.$id, { rec: n, x: 0, y: 0, vx: 0, vy: 0, placed: false }));
        d.edges.forEach(e => graphState.edges.set(e.id, e));
        graphState.selected = null;
        layoutGraph(true);
        graphState.view = null;
        renderGraph();
        fitGraph();
        renderGraphSide();
        if (!d.nodes.length) document.getElementById('graphStatus').textContent = 'No graph records yet: db.graph.push(label, json) adds some';
      } catch (err) {
        toast.error('Could not load the graph: ' + err.message);
      }
    }

    function layoutGraph(fresh, pinned) {
      const nodes = [...graphState.nodes.values()];
      const n = nodes.length;
      if (!n) return;
      const unplaced = nodes.filter(p => !p.placed);
      unplaced.forEach((p, i) => {
        // New nodes start next to a placed neighbour, or on a circle
        let anchor = null;
        for (const e of graphState.edges.values()) {
          const other = e.from === p.rec.$id ? e.to : e.to === p.rec.$id ? e.from : null;
          const o = other !== null ? graphState.nodes.get(other) : null;
          if (o && o.placed) { anchor = o; break; }
        }
        const a = (i / Math.max(1, unplaced.length)) * Math.PI * 2;
        const r = anchor ? 50 : 22 * Math.sqrt(n);
        p.x = (anchor ? anchor.x : 0) + Math.cos(a) * r + (Math.random() - 0.5) * 10;
        p.y = (anchor ? anchor.y : 0) + Math.sin(a) * r + (Math.random() - 0.5) * 10;
        p.placed = true;
      });
      const edges = [...graphState.edges.values()].map(e => [graphState.nodes.get(e.from), graphState.nodes.get(e.to)]).filter(x => x[0] && x[1]);
      const iterations = fresh ? 320 : 160;
      for (let it = 0; it < iterations; it++) {
        const t = 1 - it / iterations;
        for (let i = 0; i < n; i++) {
          const a = nodes[i];
          for (let j = i + 1; j < n; j++) {
            const b = nodes[j];
            let dx = a.x - b.x, dy = a.y - b.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.25; }
            if (d2 > 90000) continue;
            const f = 1500 / d2;
            a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
          }
        }
        for (const [a, b] of edges) {
          const dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.sqrt(dx * dx + dy * dy) || 1;
          const f = (d - 70) * 0.06;
          const fx = dx / d * f, fy = dy / d * f;
          a.vx += fx; a.vy += fy; b.vx -= fx; b.vy -= fy;
        }
        for (const p of nodes) {
          p.vx -= p.x * 0.025; p.vy -= p.y * 0.025;
          const max = 30 * t + 1;
          const v = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
          if (v > max) { p.vx *= max / v; p.vy *= max / v; }
          if (!(pinned && pinned.has(p.rec.$id))) { p.x += p.vx; p.y += p.vy; }
          p.vx *= 0.5; p.vy *= 0.5;
        }
      }
    }

    const SVG_NS = 'http' + '://www.w3.org/2000/svg';
    function svgEl(tag, attrs) {
      const el = document.createElementNS(SVG_NS, tag);
      for (const k in attrs) el.setAttribute(k, attrs[k]);
      return el;
    }

    function renderGraph() {
      const svg = document.getElementById('graphSvg');
      svg.innerHTML = '';
      const visible = id => { const p = graphState.nodes.get(id); return p && !graphState.hidden.has(p.rec.$label); };
      const gEdges = svgEl('g', {});
      const gNodes = svgEl('g', {});
      const edgeList = [...graphState.edges.values()].filter(e => visible(e.from) && visible(e.to));
      const showEdgeLabels = edgeList.length <= 160;
      for (const e of edgeList) {
        const a = graphState.nodes.get(e.from), b = graphState.nodes.get(e.to);
        gEdges.appendChild(svgEl('line', { class: 'g-edge', x1: a.x, y1: a.y, x2: b.x, y2: b.y }));
        if (showEdgeLabels) {
          const t = svgEl('text', { class: 'g-edge-label', 'text-anchor': 'middle', 'data-x': (a.x + b.x) / 2, 'data-y': (a.y + b.y) / 2 });
          t.textContent = e.type;
          gEdges.appendChild(t);
        }
      }
      let shown = 0;
      for (const p of graphState.nodes.values()) {
        if (graphState.hidden.has(p.rec.$label)) continue;
        shown++;
        const g = svgEl('g', { class: 'g-node' + (graphState.selected === p.rec.$id ? ' selected' : ''), transform: 'translate(' + p.x + ',' + p.y + ')', 'data-x': p.x, 'data-y': p.y });
        g.appendChild(svgEl('circle', { r: graphState.expanded.has(p.rec.$id) ? 15 : 13, fill: labelColor(p.rec.$label) }));
        const idText = svgEl('text', { class: 'g-id', 'text-anchor': 'middle', y: 3 });
        idText.textContent = p.rec.$id;
        g.appendChild(idText);
        const cap = svgEl('text', { 'text-anchor': 'middle', y: 28 });
        const c = nodeCaption(p.rec);
        cap.textContent = c.length > 22 ? c.slice(0, 21) + '…' : c;
        g.appendChild(cap);
        g.addEventListener('click', ev => { ev.stopPropagation(); selectNode(p.rec.$id, true); });
        gNodes.appendChild(g);
      }
      svg.appendChild(gEdges);
      svg.appendChild(gNodes);
      applyView();
      renderLegend();
      document.getElementById('graphStatus').textContent = shown + ' records, ' + edgeList.length + ' relationships shown · click a record to open its neighbours · drag to move, wheel to zoom';
    }

    function renderLegend() {
      const box = document.getElementById('graphLegend');
      box.innerHTML = '';
      const counts = {};
      for (const p of graphState.nodes.values()) counts[p.rec.$label] = (counts[p.rec.$label] || 0) + 1;
      Object.keys(counts).sort().forEach(label => {
        const chip = document.createElement('span');
        chip.className = 'chip' + (graphState.hidden.has(label) ? ' off' : '');
        chip.title = graphState.hidden.has(label) ? 'Show ' + label : 'Hide ' + label;
        chip.innerHTML = '<span class="swatch"></span><span class="chip-name"></span><span class="chip-count"></span>';
        chip.querySelector('.swatch').style.background = labelColor(label);
        chip.querySelector('.chip-name').textContent = label;
        chip.querySelector('.chip-count').textContent = counts[label];
        chip.onclick = () => {
          if (graphState.hidden.has(label)) graphState.hidden.delete(label); else graphState.hidden.add(label);
          renderGraph();
        };
        box.appendChild(chip);
      });
    }

    function bounds() {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of graphState.nodes.values()) {
        if (graphState.hidden.has(p.rec.$label)) continue;
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
      if (x0 === Infinity) return { x: -200, y: -150, w: 400, h: 300 };
      return { x: x0 - 90, y: y0 - 70, w: x1 - x0 + 180, h: y1 - y0 + 190 };
    }

    function fitGraph() {
      const svg = document.getElementById('graphSvg');
      const b = bounds();
      const rect = svg.getBoundingClientRect();
      const aspect = rect.width && rect.height ? rect.width / rect.height : 1.6;
      let w = b.w, h = b.h;
      if (w / h > aspect) h = w / aspect; else w = h * aspect;
      graphState.view = { x: b.x + b.w / 2 - w / 2, y: b.y + b.h / 2 - h / 2, w, h };
      applyView();
    }

    function applyView() {
      const v = graphState.view;
      if (!v) return;
      const svg = document.getElementById('graphSvg');
      svg.setAttribute('viewBox', v.x + ' ' + v.y + ' ' + v.w + ' ' + v.h);
      // Records and texts keep their size on screen when the picture is zoomed out to fit
      const width = svg.getBoundingClientRect().width || 800;
      const k = Math.max(1, v.w / width);
      svg.querySelectorAll('[data-x]').forEach(el => {
        el.setAttribute('transform', 'translate(' + el.getAttribute('data-x') + ',' + el.getAttribute('data-y') + ') scale(' + k + ')' + (el.classList.contains('g-edge-label') ? ' translate(0,-3)' : ''));
      });
    }

    (function initGraphPanZoom() {
      const svg = document.getElementById('graphSvg');
      let drag = null;
      svg.addEventListener('mousedown', e => {
        if (!graphState.view) return;
        drag = { x: e.clientX, y: e.clientY, v: Object.assign({}, graphState.view) };
        svg.classList.add('panning');
      });
      window.addEventListener('mousemove', e => {
        if (!drag) return;
        const rect = svg.getBoundingClientRect();
        const k = drag.v.w / rect.width;
        graphState.view.x = drag.v.x - (e.clientX - drag.x) * k;
        graphState.view.y = drag.v.y - (e.clientY - drag.y) * k;
        applyView();
      });
      window.addEventListener('mouseup', () => { drag = null; svg.classList.remove('panning'); });
      svg.addEventListener('wheel', e => {
        if (!graphState.view) return;
        e.preventDefault();
        const rect = svg.getBoundingClientRect();
        const v = graphState.view;
        const k = e.deltaY > 0 ? 1.15 : 1 / 1.15;
        const mx = v.x + (e.clientX - rect.left) / rect.width * v.w;
        const my = v.y + (e.clientY - rect.top) / rect.height * v.h;
        v.x = mx - (mx - v.x) * k; v.y = my - (my - v.y) * k; v.w *= k; v.h *= k;
        applyView();
      }, { passive: false });
      svg.addEventListener('click', () => { graphState.selected = null; renderGraph(); renderGraphSide(); });
    })();

    async function selectNode(id, expand) {
      graphState.selected = id;
      if (expand && !graphState.expanded.has(id)) {
        try {
          const d = await api('/api/graph/node?id=' + encodeURIComponent(id) + '&limit=40');
          graphState.expanded.add(id);
          const pinned = new Set(graphState.nodes.keys());
          const p = graphState.nodes.get(id);
          if (p) p.rec = d.record; else graphState.nodes.set(id, { rec: d.record, x: 0, y: 0, vx: 0, vy: 0, placed: false });
          let added = 0;
          d.neighbours.forEach(n => {
            if (!graphState.nodes.has(n.record.$id)) { graphState.nodes.set(n.record.$id, { rec: n.record, x: 0, y: 0, vx: 0, vy: 0, placed: false }); added++; }
            graphState.edges.set(n.edge.id, n.edge);
          });
          if (added) layoutGraph(false, pinned);
          graphState.sideNeighbours = d.neighbours;
        } catch (err) {
          toast.error('Could not open record ' + id + ': ' + err.message);
        }
      }
      renderGraph();
      renderGraphSide();
    }

    function renderGraphSide() {
      const side = document.getElementById('graphSide');
      const id = graphState.selected;
      const p = id !== null ? graphState.nodes.get(id) : null;
      if (!p) {
        side.innerHTML = '<div class="side-head"><strong>Labels</strong></div><div class="side-body"></div>';
        const body = side.querySelector('.side-body');
        if (!graphState.labels.length) { body.innerHTML = '<div class="panel-hint">No graph records</div>'; return; }
        graphState.labels.forEach(l => {
          const row = document.createElement('div');
          row.className = 'nb-item';
          row.innerHTML = '<span class="label-badge"></span><span class="chip-count" style="margin-left:auto"></span>';
          row.children[0].textContent = l.label;
          row.children[0].style.background = labelColor(l.label);
          row.children[1].textContent = fmtNum(l.count);
          row.onclick = () => { document.getElementById('graphLabel').value = l.label; loadGraph(); };
          body.appendChild(row);
        });
        return;
      }
      const r = p.rec;
      side.innerHTML = '<div class="side-head"><span class="label-badge"></span><strong></strong></div><div class="side-body"><div class="prop-list"></div><div class="panel-title" style="margin: 12px 0 4px;">Related</div><div class="nb-list"></div></div>';
      side.querySelector('.label-badge').textContent = r.$label;
      side.querySelector('.label-badge').style.background = labelColor(r.$label);
      side.querySelector('strong').textContent = '#' + r.$id + '  ' + nodeCaption(r);
      const list = side.querySelector('.prop-list');
      Object.keys(r).filter(k => k[0] !== '$').forEach(k => {
        const a = document.createElement('div'); a.textContent = k;
        const b = document.createElement('div');
        const v = r[k];
        b.textContent = v === null ? 'null' : typeof v === 'object' ? (v.$vector ? 'vector (' + v.$vector + ')' : JSON.stringify(v)) : String(v);
        list.append(a, b);
      });
      ['$createdAt', '$updatedAt'].forEach(k => {
        if (!r[k]) return;
        const a = document.createElement('div'); a.textContent = k.slice(1);
        const b = document.createElement('div'); b.textContent = new Date(r[k]).toLocaleString();
        list.append(a, b);
      });
      const nb = side.querySelector('.nb-list');
      const rel = [...graphState.edges.values()].filter(e => e.from === r.$id || e.to === r.$id);
      if (!rel.length) nb.innerHTML = '<div class="panel-hint">None</div>';
      rel.forEach(e => {
        const otherId = e.from === r.$id ? e.to : e.from;
        const o = graphState.nodes.get(otherId);
        const row = document.createElement('div');
        row.className = 'nb-item';
        row.innerHTML = '<span class="edge-type"></span><span class="label-badge"></span><span class="nb-name"></span>';
        row.children[0].textContent = (e.from === r.$id ? '→ ' : '← ') + e.type;
        row.children[1].textContent = o ? o.rec.$label : '?';
        row.children[1].style.background = o ? labelColor(o.rec.$label) : '#888';
        row.children[2].textContent = o ? nodeCaption(o.rec) : '#' + otherId;
        row.onclick = () => selectNode(otherId, true);
        nb.appendChild(row);
      });
    }

    // ---------- Properties ----------
    let propLabel = null;
    async function loadProperties() {
      try {
        const schema = await api('/api/graph/schema');
        graphState.labels = schema.labels;
        const box = document.getElementById('propLabels');
        box.innerHTML = '';
        const all = document.createElement('div');
        all.className = 'nav-item' + (propLabel === null ? ' active' : '');
        all.innerHTML = ICONS.tag + '<span>All labels</span><span class="row-count"></span>';
        all.children[2].textContent = fmtNum(schema.labels.reduce((s, l) => s + l.count, 0));
        all.onclick = () => { propLabel = null; loadProperties(); };
        box.appendChild(all);
        schema.labels.forEach(l => {
          const item = document.createElement('div');
          item.className = 'nav-item' + (propLabel === l.label ? ' active' : '');
          item.innerHTML = '<span class="swatch" style="width:10px;height:10px;display:inline-block"></span><span></span><span class="row-count"></span>';
          item.children[0].style.background = labelColor(l.label);
          item.children[1].textContent = l.label;
          item.children[2].textContent = fmtNum(l.count);
          item.onclick = () => { propLabel = l.label; loadProperties(); };
          box.appendChild(item);
        });
        if (propLabel !== null && !schema.labels.some(l => l.label === propLabel)) propLabel = null;
        const d = await api('/api/graph/properties' + (propLabel ? '?label=' + encodeURIComponent(propLabel) : ''));
        const totals = {};
        schema.labels.forEach(l => { totals[l.label] = l.count; });
        document.getElementById('propTitle').textContent = propLabel ? 'Properties of ' + propLabel : 'Properties';
        document.getElementById('propCount').textContent = d.properties.length + ' properties';
        const body = document.getElementById('propBody');
        body.innerHTML = '';
        if (!d.properties.length) body.innerHTML = '<tr><td colspan="5" class="cell-empty">No properties</td></tr>';
        d.properties.forEach(p => {
          const pct = totals[p.label] ? Math.round(p.count / totals[p.label] * 100) : 0;
          const tr = document.createElement('tr');
          tr.innerHTML = '<td></td><td><span class="type-badge"></span></td><td class="num-cell"></td><td><div style="display:flex;align-items:center;gap:8px"><div class="bar" style="flex:1"><span></span></div><span class="panel-hint"></span></div></td><td></td>';
          const nameCell = tr.children[0];
          if (!propLabel) {
            const lb = document.createElement('span');
            lb.className = 'label-badge'; lb.style.background = labelColor(p.label); lb.style.marginRight = '6px';
            lb.textContent = p.label;
            nameCell.appendChild(lb);
          }
          nameCell.appendChild(document.createTextNode(p.name));
          tr.querySelector('.type-badge').textContent = p.type;
          tr.children[2].textContent = fmtNum(p.count);
          tr.querySelector('.bar span').style.width = pct + '%';
          tr.querySelector('.panel-hint').textContent = pct + '%';
          const isIndexed = d.indexed.some(x => x.name === p.name && (x.label === null || x.label === p.label));
          if (p.type === 'string' && isIndexed) {
            tr.children[4].innerHTML = '<span class="flag-yes" style="gap:4px;align-items:center">' + ICONS.sparkle + '<span>Indexed</span></span>';
          } else if (p.type === 'string') {
            const b = document.createElement('button');
            b.className = 'btn'; b.textContent = 'Index for search';
            b.onclick = () => indexProperty(p.label, p.name, b);
            tr.children[4].appendChild(b);
          }
          body.appendChild(tr);
        });
        const rel = document.getElementById('relBody');
        const rels = schema.relations.filter(r => !propLabel || r.from === propLabel || r.to === propLabel);
        rel.innerHTML = rels.length ? '' : '<tr><td colspan="4" class="cell-empty">No relationships</td></tr>';
        rels.forEach(r => {
          const tr = document.createElement('tr');
          tr.innerHTML = '<td class="mono"></td><td><span class="label-badge"></span></td><td><span class="label-badge"></span></td><td class="num-cell"></td>';
          tr.children[0].textContent = r.type;
          const a = tr.children[1].firstChild, b = tr.children[2].firstChild;
          a.textContent = r.from; a.style.background = labelColor(r.from);
          b.textContent = r.to; b.style.background = labelColor(r.to);
          tr.children[3].textContent = fmtNum(r.count);
          rel.appendChild(tr);
        });
      } catch (err) {
        toast.error('Could not load the properties: ' + err.message);
      }
    }

    async function indexProperty(label, name, button) {
      const ok = await confirmDialog({ title: 'Index for semantic search', message: 'Embed every {detail} value now and on every later change?', detail: label + '.' + name, confirmText: 'Index' });
      if (!ok) return;
      if (button) button.disabled = true;
      try {
        const r = await api('/api/graph/index-property', { name, label });
        toast.success(r.created ? 'Indexed ' + label + '.' + name : label + '.' + name + ' was already indexed');
        loadProperties();
      } catch (err) {
        toast.error('Could not index: ' + err.message);
      } finally {
        if (button) button.disabled = false;
      }
    }

    // ---------- Semantic search ----------
    let semIndexes = [];
    async function loadSemantic() {
      const sel = document.getElementById('semIndex');
      const meta = document.getElementById('semMeta');
      try {
        const st = await api('/api/ai/status');
        semIndexes = st.indexes;
        const keep = sel.value;
        sel.innerHTML = semIndexes.map(i => {
          const s = i.source;
          const name = s.kind === 'graph' ? (s.label ? s.label + '.' : '') + s.prop + ' (graph)' : s.table + '.' + s.field;
          return '<option value="' + escapeHtml(i.name) + '">' + escapeHtml(name) + ' · ' + fmtNum(i.vectors) + '</option>';
        }).join('');
        if (semIndexes.some(i => i.name === keep)) sel.value = keep;
        meta.textContent = 'Embedder: ' + st.embedder.model + (st.embedder.dims ? ' (' + st.embedder.dims + ' dims)' : '') + (st.pending ? ' · ' + st.pending + ' waiting to be embedded' : '');
        if (!semIndexes.length) {
          document.getElementById('semResults').innerHTML = '<div class="empty-state"><div class="panel-title">No vector index yet</div>' +
            '<div>Graph properties: Properties › Index for search. Model fields: mark them <code class="inline-code">embed</code> in the schema.</div></div>';
        } else if (!document.getElementById('semResults').children.length) {
          document.getElementById('semResults').innerHTML = '';
        }
      } catch (err) {
        toast.error('Could not load the vector indexes: ' + err.message);
      }
    }

    async function runSemantic() {
      const query = document.getElementById('semQuery').value.trim();
      const index = document.getElementById('semIndex').value;
      const box = document.getElementById('semResults');
      if (!query) return;
      if (!index) return toast.info('There is no vector index to search');
      try {
        const d = await api('/api/ai/search', { index, query, mode: document.getElementById('semMode').value, limit: 12 });
        document.getElementById('semMeta').textContent = d.hits.length + ' result(s) in ' + d.durationMs + ' ms · model ' + d.model;
        box.innerHTML = '';
        if (!d.hits.length) { box.innerHTML = '<div class="empty-state">Nothing matched</div>'; return; }
        const max = Math.max.apply(null, d.hits.map(h => h._score)) || 1;
        d.hits.forEach(h => {
          const el = document.createElement('div');
          el.className = 'hit';
          el.innerHTML = '<div style="min-width:0"><div class="hit-title"></div><div class="hit-text"></div><div class="hit-fields"></div></div><div class="hit-score"><span></span><div class="bar"><span></span></div></div>';
          const title = el.querySelector('.hit-title');
          if (d.kind === 'graph') {
            const lb = document.createElement('span');
            lb.className = 'label-badge'; lb.style.background = labelColor(h.$label); lb.style.marginRight = '6px';
            lb.textContent = h.$label;
            title.append(lb, document.createTextNode(nodeCaption(h)));
          } else {
            title.textContent = nodeCaption(Object.assign({ $label: d.table, $id: h.id }, h));
          }
          el.querySelector('.hit-text').textContent = h[d.field] === undefined || h[d.field] === null ? '' : String(h[d.field]);
          const skip = ['_score', d.field, 'createdAt', 'updatedAt'];
          const fields = Object.keys(h).filter(k => k[0] !== '$' && !skip.includes(k));
          el.querySelector('.hit-fields').textContent = fields.map(k => k + ': ' + (typeof h[k] === 'object' && h[k] !== null ? JSON.stringify(h[k]) : String(h[k]))).join('  ·  ');
          el.querySelector('.hit-score span').textContent = 'score ' + h._score;
          el.querySelector('.bar span').style.width = Math.max(4, Math.round(h._score / max * 100)) + '%';
          box.appendChild(el);
        });
      } catch (err) {
        toast.error('Search failed: ' + err.message);
      }
    }

    // ---------- Key-value ----------
    let kvSelected = null;
    let kvTimer = null;
    async function loadKv() {
      const sel = document.getElementById('kvNs');
      try {
        const d = await api('/api/kv/namespaces');
        const keep = sel.value;
        const names = d.namespaces.map(n => n.name);
        if (!names.includes('')) names.unshift('');
        sel.innerHTML = names.map(n => '<option value="' + escapeHtml(n) + '">' + (n ? 'Namespace: ' + escapeHtml(n) : 'Default namespace') + '</option>').join('');
        if (names.includes(keep)) sel.value = keep;
      } catch (err) {
        toast.error('Could not load the namespaces: ' + err.message);
      }
      await loadKvKeys();
    }

    function kvPrefixChanged() {
      clearTimeout(kvTimer);
      kvTimer = setTimeout(loadKvKeys, 250);
    }

    async function loadKvKeys() {
      const ns = document.getElementById('kvNs').value;
      const prefix = document.getElementById('kvPrefix').value;
      const body = document.getElementById('kvBody');
      try {
        const d = await api('/api/kv/keys?limit=200&ns=' + encodeURIComponent(ns) + '&prefix=' + encodeURIComponent(prefix));
        body.innerHTML = '';
        if (!d.keys.length) body.innerHTML = '<tr><td colspan="5" class="cell-empty">No keys</td></tr>';
        d.keys.forEach(k => {
          const tr = document.createElement('tr');
          tr.style.cursor = 'pointer';
          if (kvSelected && kvSelected.key === k.key && kvSelected.ns === ns) tr.className = 'selected';
          tr.innerHTML = '<td class="mono"></td><td><span class="type-badge"></span></td><td class="num-cell"></td><td></td><td class="preview mono"></td>';
          tr.children[0].textContent = k.key;
          tr.querySelector('.type-badge').textContent = k.type;
          tr.children[2].textContent = fmtBytes(k.bytes);
          tr.children[3].textContent = k.expiresAt ? new Date(k.expiresAt).toLocaleString() : '—';
          tr.children[4].textContent = k.preview;
          tr.onclick = () => openKvKey(ns, k.key);
          body.appendChild(tr);
        });
        document.getElementById('kvMore').textContent = d.more ? 'Showing the first ' + d.keys.length + ' keys; type a prefix to narrow' : d.keys.length + ' key(s)';
        if (!kvSelected) renderKvDetail(null);
      } catch (err) {
        toast.error('Could not list the keys: ' + err.message);
      }
    }

    async function openKvKey(ns, key) {
      try {
        const d = await api('/api/kv/get?ns=' + encodeURIComponent(ns) + '&key=' + encodeURIComponent(key));
        kvSelected = { ns, key };
        renderKvDetail(d);
        document.querySelectorAll('#kvBody tr').forEach(tr => tr.classList.toggle('selected', tr.children[0] && tr.children[0].textContent === key));
      } catch (err) {
        toast.error(err.message);
        loadKvKeys();
      }
    }

    function renderKvDetail(d) {
      const box = document.getElementById('kvDetail');
      if (!d) { box.innerHTML = '<div class="ov-section-head"><span>Value</span></div><div class="side-body panel-hint" style="padding: 12px;">Select a key</div>'; return; }
      box.innerHTML = '<div class="ov-section-head"><span class="kv-key-head"></span><button class="btn btn-danger">Delete</button></div>' +
        '<div style="padding: 10px 12px;"><div class="prop-list" style="margin-bottom: 10px;"><div>Type</div><div class="t"></div><div>Expires</div><div class="e"></div></div><pre></pre></div>';
      box.querySelector('.kv-key-head').textContent = d.key;
      box.querySelector('.t').textContent = d.type + (d.bytes ? ' (' + fmtBytes(d.bytes.length) + ')' : '');
      box.querySelector('.e').textContent = d.expiresAt ? new Date(d.expiresAt).toLocaleString() : 'never';
      box.querySelector('pre').textContent = d.bytes ? d.bytes.hex.replace(/(..)/g, '$1 ').trim() + (d.bytes.length > 256 ? ' …' : '') : JSON.stringify(d.value, null, 2);
      box.querySelector('button').onclick = () => deleteKvKey(d.namespace, d.key);
    }

    async function deleteKvKey(ns, key) {
      const ok = await confirmDialog({ title: 'Delete key', message: 'Delete {detail}? This cannot be undone.', detail: (ns ? ns + ' › ' : '') + key, confirmText: 'Delete', danger: true });
      if (!ok) return;
      try {
        const d = await api('/api/kv/delete', { ns, key });
        toast.success(d.deleted ? 'Deleted "' + key + '"' : '"' + key + '" was already gone');
        kvSelected = null;
        renderKvDetail(null);
        loadKvKeys();
      } catch (err) {
        toast.error('Could not delete: ' + err.message);
      }
    }
`;
}

/** The page of a locked (encrypted) database: asks for the key, sends it once, keeps nothing */
export function lockedPage(icon: IconFn = () => '', file = ''): string {
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const sig = esc(SIGNATURE);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Antopus Studio · locked</title>
  <style>
    :root { color-scheme: light dark; --bg: #f6f7f9; --surface: #fff; --border: #c9ced6; --text: #111827; --muted: #5b6472; --primary: #2563eb; --danger: #dc2626; --danger-bg: #fdf0f0; }
    @media (prefers-color-scheme: dark) { :root { --bg: #0b0e14; --surface: #11151d; --border: #333d4c; --text: #e6e9ee; --muted: #9aa3b1; --primary: #3b82f6; --danger: #f87171; --danger-bg: #2a1416; } }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); color: var(--text); min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; font-size: 13px; padding: 16px; }
    .card { width: 380px; max-width: 100%; background: var(--surface); border: 1px solid var(--border); padding: 22px; }
    .head { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
    .head .icon { width: 22px; height: 22px; color: var(--primary); }
    h1 { font-size: 15px; font-weight: 600; }
    .file { color: var(--muted); font-family: ui-monospace, Consolas, monospace; font-size: 12px; word-break: break-all; margin-bottom: 14px; }
    label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    input { width: 100%; height: 32px; padding: 0 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 13px; border-radius: 0; outline: none; }
    input:focus { border-color: var(--primary); }
    button { margin-top: 12px; width: 100%; height: 32px; border: 1px solid var(--primary); background: var(--primary); color: #fff; font-size: 13px; font-weight: 500; cursor: pointer; border-radius: 0; }
    button:disabled { opacity: 0.6; cursor: default; }
    .err { display: none; margin-top: 10px; padding: 6px 8px; border: 1px solid var(--danger); background: var(--danger-bg); color: var(--danger); font-size: 12px; }
    .note { margin-top: 12px; font-size: 11.5px; color: var(--muted); }
    footer { margin-top: 16px; font-size: 10.5px; color: var(--muted); }
  </style>
</head>
<body>
  <form class="card" id="unlockForm" autocomplete="off">
    <div class="head">${icon('lock')}<h1>Encrypted database</h1></div>
    <div class="file" id="lockedFile">${esc(file)}</div>
    <label for="keyInput">Key or passphrase</label>
    <input type="password" id="keyInput" autocomplete="off" spellcheck="false" autofocus>
    <button type="submit" id="unlockBtn">Unlock</button>
    <div class="err" id="unlockError" role="alert"></div>
    <div class="note">Sent once to this computer's Studio server; not saved in the browser.</div>
  </form>
  <footer>${sig}</footer>
  <script>
    // The key lives in the input only until it is sent; it is never put in storage, cookies or the URL
    const form = document.getElementById('unlockForm');
    const input = document.getElementById('keyInput');
    const btn = document.getElementById('unlockBtn');
    const err = document.getElementById('unlockError');
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const key = input.value;
      if (!key) return;
      input.value = '';
      btn.disabled = true;
      err.style.display = 'none';
      try {
        const res = await fetch('/api/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: key }), credentials: 'omit', cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || res.statusText);
        location.replace('/');
      } catch (e2) {
        err.textContent = e2.message;
        err.style.display = 'block';
        btn.disabled = false;
        input.focus();
      }
    });
  </script>
</body>
</html>`;
}
