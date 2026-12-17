import { groupDuplicatesByMd5, buildResolutionPlan } from '/dist/dedupe.js';
import { RcloneCommandBuilder } from '/dist/rclone.js';

const state = {
  items: [],
  filtered: [],
  selectedPaths: new Set(),
  shelf: 'all',
  vfolder: '',
  search: '',
  sortBy: localStorage.getItem('vaultr.sortBy') || 'added_at_desc',
  inspecting: null,
  imgRotation: 0,
};

const SHELVES = [
  { id: 'all', label: '📂 All Files' },
  { id: 'new-24h', label: '✨ New (24h)' },
  { id: 'downloads-24h', label: '📥 Downloads (24h)' },
  { id: 'duplicates', label: '👯 Duplicate MD5s' },
  { id: 'remotes', label: '☁️ Remote / Mounts' },
  { id: 'docs', label: '📚 Books & Docs' },
  { id: 'media', label: '🎵 Audio & Media' },
];

const $ = (id) => document.getElementById(id);

function logEvent(stage, message) {
  const el = $('log-entries');
  const ts = new Date().toLocaleTimeString();
  const row = document.createElement('div');
  row.textContent = `[${ts}] [${stage}] ${message}`;
  el.prepend(row);
}

function isWithin24h(iso) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) && Date.now() - t <= 86400000;
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

async function checkHealth() {
  const pill = $('health-pill');
  try {
    const res = await fetch('/health');
    const data = await res.json();
    pill.textContent = `● Online (${data.item_count} items)`;
    pill.className = 'pill pill-ok';
  } catch (err) {
    pill.textContent = '● Offline';
    pill.className = 'pill pill-warn';
    logEvent('health', `Bridge unreachable: ${err.message}`);
  }
}

async function loadIndex(refresh = false) {
  const params = new URLSearchParams({ sort: state.sortBy, limit: '500' });
  if (refresh) params.set('refresh', '1');
  if (state.search) params.set('q', state.search);

  const res = await fetch(`/api/index?${params.toString()}`);
  const data = await res.json();
  state.items = data.items || [];

  const warnEl = $('warning-banner');
  if (data.warnings && data.warnings.length > 0) {
    warnEl.textContent = `⚠️ ${data.warnings.join(' | ')}`;
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  logEvent('index', `Loaded ${state.items.length} items (source: ${data.source})`);
  renderShelves();
  applyFiltersAndRender();
}

function renderShelves() {
  const nav = $('shelves-list');
  nav.innerHTML = '';
  for (const s of SHELVES) {
    const btn = document.createElement('button');
    btn.className = `shelf-btn ${state.shelf === s.id && !state.vfolder ? 'active' : ''}`;
    btn.textContent = s.label;
    btn.onclick = () => {
      state.shelf = s.id;
      state.vfolder = '';
      renderShelves();
      applyFiltersAndRender();
    };
    nav.appendChild(btn);
  }

  const vfNav = $('vfolders-list');
  vfNav.innerHTML = '';
  const folders = new Set();
  state.items.forEach((it) => (it.virtual_folders || []).forEach((f) => folders.add(f)));
  if (folders.size === 0) {
    vfNav.innerHTML = '<span class="muted-text">No virtual folders yet</span>';
    return;
  }
  for (const f of [...folders].sort()) {
    const btn = document.createElement('button');
    btn.className = `shelf-btn ${state.vfolder === f ? 'active' : ''}`;
    btn.textContent = `📁 ${f}`;
    btn.onclick = () => {
      state.vfolder = f;
      renderShelves();
      applyFiltersAndRender();
    };
    vfNav.appendChild(btn);
  }
}

function applyFiltersAndRender() {
  const dupGroups = groupDuplicatesByMd5(state.items);
  const dupMd5s = new Set(dupGroups.map((g) => g.md5));

  state.filtered = state.items.filter((it) => {
    if (state.vfolder && !(it.virtual_folders || []).includes(state.vfolder)) return false;
    if (state.shelf === 'new-24h' && !isWithin24h(it.added_at)) return false;
    if (state.shelf === 'downloads-24h' && !(isWithin24h(it.added_at) && it.ingest_source === 'download')) return false;
    if (state.shelf === 'duplicates' && !dupMd5s.has((it.md5 || '').toLowerCase())) return false;
    if (state.shelf === 'remotes' && it.remote === 'local') return false;
    if (state.shelf === 'docs' && !/\.(epub|pdf|md|txt|cbz)$/i.test(it.path)) return false;
    if (state.shelf === 'media' && !/\.(mp3|flac|m4a|mp4|mkv|png|jpg|webp)$/i.test(it.path)) return false;
    return true;
  });

  $('browse-count').textContent = `${state.filtered.length} of ${state.items.length} items`;
  const list = $('file-list');
  list.innerHTML = '';

  if (state.filtered.length === 0) {
    list.innerHTML = '<div class="muted-text">No matching files in this shelf.</div>';
    return;
  }

  for (const item of state.filtered.slice(0, 200)) {
    const row = document.createElement('div');
    row.className = 'file-row';

    const main = document.createElement('div');
    main.className = 'file-main';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.selectedPaths.has(item.path);
    cb.onchange = () => {
      if (cb.checked) state.selectedPaths.add(item.path);
      else state.selectedPaths.delete(item.path);
    };

    const info = document.createElement('div');
    info.innerHTML = `
      <div class="file-title">${item.title || item.path}</div>
      <div class="file-meta">${item.real_path || item.path} • ${formatBytes(item.size)} • ${item.remote}</div>
    `;

    main.append(cb, info);

    const badges = document.createElement('div');
    badges.className = 'file-badges';
    if (isWithin24h(item.added_at)) {
      const b = document.createElement('span');
      b.className = 'pill pill-new';
      b.textContent = 'NEW';
      badges.appendChild(b);
    }
    if (item.ingest_source === 'download' && isWithin24h(item.added_at)) {
      const b = document.createElement('span');
      b.className = 'pill pill-dl';
      b.textContent = 'DOWNLOAD';
      badges.appendChild(b);
    }
    (item.tags || []).slice(0, 3).forEach((t) => {
      const b = document.createElement('span');
      b.className = 'pill pill-tag';
      b.textContent = `#${t}`;
      badges.appendChild(b);
    });

    const btnOpen = document.createElement('button');
    btnOpen.className = 'plump-btn-sm btn-accent';
    btnOpen.textContent = '👁 Open';
    btnOpen.onclick = () => openPreview(item);

    const btnInspect = document.createElement('button');
    btnInspect.className = 'plump-btn-sm btn-lavender';
    btnInspect.textContent = '🏷️ Sidecar';
    btnInspect.onclick = () => openSidecarInspector(item);

    badges.append(btnOpen, btnInspect);
    row.append(main, badges);
    list.appendChild(row);
  }
}

async function openPreview(item) {
  $('preview-title').textContent = item.title || item.path;
  $('preview-body').innerHTML = '<div class="muted-text">Loading preview...</div>';
  $('btn-rotate-img').classList.add('hidden');
  $('btn-stream-link').classList.add('hidden');
  $('preview-modal').classList.remove('hidden');
  state.imgRotation = 0;

  try {
    const res = await fetch(`/api/file/preview?path=${encodeURIComponent(item.path)}`);
    const data = await res.json();
    if (!res.ok) {
      $('preview-body').textContent = data.error || 'Preview unavailable';
      return;
    }
    if (data.kind === 'text') {
      const numbered = data.content
        .split(/\r?\n/)
        .map((line, idx) => `${String(idx + 1).padStart(4, ' ')} | ${line}`)
        .join('\n');
      const pre = document.createElement('pre');
      pre.className = 'line-code';
      pre.textContent = numbered;
      $('preview-body').innerHTML = '';
      $('preview-body').appendChild(pre);
    } else if (data.kind === 'image') {
      const img = document.createElement('img');
      img.className = 'preview-img';
      img.src = data.streamUrl;
      $('preview-body').innerHTML = '';
      $('preview-body').appendChild(img);
      $('btn-rotate-img').classList.remove('hidden');
      $('btn-rotate-img').onclick = () => {
        state.imgRotation = (state.imgRotation + 90) % 360;
        img.style.transform = `rotate(${state.imgRotation}deg)`;
      };
    } else {
      $('btn-stream-link').href = data.streamUrl;
      $('btn-stream-link').classList.remove('hidden');
      $('preview-body').innerHTML = `
        <p>Ready for HTTP Range streaming:</p>
        <code>${location.origin}${data.streamUrl}</code>
      `;
    }
  } catch (err) {
    $('preview-body').textContent = `Preview error: ${err.message}`;
  }
}

function openSidecarInspector(item) {
  state.inspecting = item;
  document.querySelector('[data-tab="sidecar"]').click();
  $('sidecar-empty').classList.add('hidden');
  $('sidecar-form').classList.remove('hidden');
  $('sc-path').value = item.sidecarPath || item.path;
  $('sc-tags').value = (item.tags || []).join(', ');
  $('sc-vfolders').value = (item.virtual_folders || []).join(', ');
  $('sc-notes').value = item.notes || '';
}

async function runDedupeScan() {
  const res = await fetch('/api/dedupe/plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: state.items }),
  });
  const plan = await res.json();
  const sum = $('dedupe-summary');
  sum.textContent = `Found ${plan.totalClusters} duplicate MD5 clusters • Reclaimable: ${formatBytes(plan.reclaimableBytes)} (Dry-Run Quarantine Only)`;
  sum.classList.remove('hidden');

  const box = $('dedupe-results');
  box.innerHTML = '';
  for (const c of plan.clusters) {
    const card = document.createElement('div');
    card.className = 'file-row';
    card.innerHTML = `
      <div>
        <div class="file-title">MD5: ${c.md5}</div>
        <div class="file-meta">Keeper: <strong>${c.keeper.remote}:${c.keeper.path}</strong></div>
        <div class="file-meta">Quarantine (${c.duplicates.length}): ${c.duplicates.map((d) => d.path).join(', ')}</div>
      </div>
      <span class="pill pill-warn">Dry-Run ${formatBytes(c.reclaimableBytes)}</span>
    `;
    box.appendChild(card);
  }
  logEvent('dedupe', `Scanned ${plan.totalClusters} MD5 clusters`);
}

async function loadExtensions() {
  try {
    const res = await fetch('/api/extensions');
    const data = await res.json();
    const grid = $('extensions-list');
    grid.innerHTML = '';
    const list = Array.isArray(data.extensions) ? data.extensions : [];
    for (const ext of list) {
      const card = document.createElement('div');
      card.className = 'file-row';
      card.innerHTML = `
        <div>
          <div class="file-title">${ext.name || ext.id}</div>
          <div class="file-meta">${ext.description || ''}</div>
        </div>
        <span class="pill pill-tag">${ext.version || 'v1'}</span>
      `;
      grid.appendChild(card);
    }
  } catch (err) {
    logEvent('extensions', `Failed to load extensions: ${err.message}`);
  }
}

function wireEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
    };
  });

  $('sort-select').value = state.sortBy;
  $('sort-select').onchange = (e) => {
    state.sortBy = e.target.value;
    localStorage.setItem('vaultr.sortBy', state.sortBy);
    loadIndex(false);
  };

  $('search-input').oninput = (e) => {
    state.search = e.target.value;
    loadIndex(false);
  };

  $('btn-refresh').onclick = () => loadIndex(true);
  $('btn-scan-missing').onclick = scanMissingSidecars;
  $('btn-generate-live').onclick = generateMissingSidecars;

  $('settings-form').onsubmit = async (e) => {
    e.preventDefault();
    const cfg = {
      kittlib_root: $('cfg-kittlib_root').value.trim(),
      sidecar_zip_path: $('cfg-sidecar_zip_path').value.trim(),
      loose_sidecar_dir: $('cfg-loose_sidecar_dir').value.trim(),
      staging_dir: $('cfg-staging_dir').value.trim(),
      overwrite_existing_yaml: $('cfg-overwrite_existing_yaml').checked,
      preserve_alternate_formats: $('cfg-preserve_alternate_formats').checked,
      showAdvancedStubs: $('cfg-showAdvancedStubs').checked,
    };
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: cfg }),
    });
    const data = await res.json();
    applyConfigToUI(data.config, data.status);
    logEvent('config', `Saved settings & reloaded index (${data.item_count} items)`);
    checkHealth();
    loadIndex(true);
  };

  $('btn-reset-config').onclick = async () => {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    const data = await res.json();
    applyConfigToUI(data.config, data.status);
    logEvent('config', 'Reset settings to defaults');
    checkHealth();
    loadIndex(true);
  };
  $('btn-run-dedupe').onclick = runDedupeScan;
  $('btn-close-modal').onclick = () => $('preview-modal').classList.add('hidden');
  $('btn-clear-logs').onclick = () => ($('log-entries').innerHTML = '');

  $('btn-sdr-sync').onclick = async () => {
    logEvent('sdr', 'Running live vaultr_sdr_sync.py...');
    const res = await fetch('/api/sync/sdr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false }),
    });
    const data = await res.json();
    logEvent('sdr', `Exit ${data.exitCode}: ${(data.stdout || data.stderr || '').slice(0, 140)}`);
    loadIndex(true);
  };

  $('sidecar-form').onsubmit = async (e) => {
    e.preventDefault();
    if (!state.inspecting) return;
    const tags = $('sc-tags').value.split(',').map((s) => s.trim()).filter(Boolean);
    const virtual_folders = $('sc-vfolders').value.split(',').map((s) => s.trim()).filter(Boolean);
    const notes = $('sc-notes').value;
    const res = await fetch('/api/sidecar/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sidecarPath: state.inspecting.sidecarPath, tags, virtual_folders, notes }),
    });
    const data = await res.json();
    if (res.ok) {
      logEvent('sidecar', `Updated ${state.inspecting.sidecarPath}`);
      loadIndex(true);
    } else {
      logEvent('sidecar', `Error: ${data.error}`);
    }
  };

  $('btn-batch-vfolder').onclick = async () => {
    const folder = $('batch-vfolder-input').value.trim();
    if (!folder || state.selectedPaths.size === 0) return;
    for (const path of state.selectedPaths) {
      const item = state.items.find((i) => i.path === path);
      if (!item || !item.sidecarPath) continue;
      const vfolders = Array.from(new Set([...(item.virtual_folders || []), folder]));
      await fetch('/api/sidecar/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sidecarPath: item.sidecarPath, virtual_folders: vfolders }),
      });
    }
    $('batch-vfolder-input').value = '';
    logEvent('vfolder', `Assigned ${state.selectedPaths.size} items to "${folder}"`);
    loadIndex(true);
  };

  $('btn-rc-build').onclick = async () => {
    const payload = {
      action: $('rc-action').value,
      remote: $('rc-remote').value,
      path: $('rc-path').value,
      dest: $('rc-dest').value,
      dryRun: $('rc-dryrun').checked,
      execute: false,
    };
    const res = await fetch('/api/rclone/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    $('rc-output').textContent = data.command || JSON.stringify(data, null, 2);
  };

  $('btn-rc-exec').onclick = async () => {
    const payload = {
      action: $('rc-action').value,
      remote: $('rc-remote').value,
      path: $('rc-path').value,
      dest: $('rc-dest').value,
      dryRun: $('rc-dryrun').checked,
      execute: true,
    };
    const res = await fetch('/api/rclone/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    $('rc-output').textContent = `$ ${data.command}\n\n${data.stdout || ''}${data.stderr || ''}`;
  };

  $('btn-copy-adb').onclick = () => {
    navigator.clipboard?.writeText('adb reverse tcp:8766 tcp:8766');
    logEvent('adb', 'Copied adb reverse command');
  };
}

// Boot
wireEvents();
checkHealth();
loadIndex(false);
loadConfig();
loadExtensions();

async function loadConfig() {
  try {
    const res = await fetch('/api/config');
    const data = await res.json();
    applyConfigToUI(data.config || {}, data.status || {});
  } catch (err) {
    logEvent('config', `Failed to load config: ${err.message}`);
  }
}

function applyConfigToUI(cfg, status) {
  $('cfg-kittlib_root').value = cfg.kittlib_root || '';
  $('cfg-sidecar_zip_path').value = cfg.sidecar_zip_path || '';
  $('cfg-loose_sidecar_dir').value = cfg.loose_sidecar_dir || '';
  $('cfg-staging_dir').value = cfg.staging_dir || '';
  $('cfg-overwrite_existing_yaml').checked = Boolean(cfg.overwrite_existing_yaml);
  $('cfg-preserve_alternate_formats').checked = cfg.preserve_alternate_formats !== false;
  $('cfg-showAdvancedStubs').checked = Boolean(cfg.showAdvancedStubs);

  const setPill = (id, info, labelPrefix = '') => {
    const el = $(id);
    if (!el || !info) return;
    if (!info.configured) {
      el.textContent = `${labelPrefix}Not set`;
      el.className = 'pill pill-tag';
    } else if (info.exists) {
      el.textContent = `${labelPrefix}● Found`;
      el.className = 'pill pill-ok';
    } else {
      el.textContent = `${labelPrefix}● Missing / Unmounted`;
      el.className = 'pill pill-warn';
    }
  };
  setPill('st-kittlib_root', status.kittlib_root);
  setPill('st-kittlib_epub', status.kittlib_epub, 'epub: ');
  setPill('st-kittlib_md', status.kittlib_md, 'md: ');
  setPill('st-sidecar_zip_path', status.sidecar_zip_path);
  setPill('st-loose_sidecar_dir', status.loose_sidecar_dir);
  setPill('st-staging_dir', status.staging_dir);

  const showStubs = Boolean(cfg.showAdvancedStubs);
  document.querySelectorAll('[data-stub="true"]').forEach((el) => {
    el.classList.toggle('hidden', !showStubs);
  });
}

async function scanMissingSidecars() {
  const res = await fetch('/api/sidecar/scan');
  const data = await res.json();
  const sum = $('gen-summary');
  sum.textContent = `Scanned ${data.total_sources} source files • ${data.existing_count} already indexed • ${data.missing_count} missing sidecars`;
  sum.classList.remove('hidden');

  const emptyEl = $('gen-empty');
  const box = $('gen-results');
  box.innerHTML = '';

  if (data.missing_count === 0) {
    emptyEl.classList.remove('hidden');
    const kstat = data.status?.kittlib_root;
    emptyEl.innerHTML = !kstat?.exists
      ? `<div><div class="file-title">Source drive not mounted: <code>${kstat?.path || 'Z:\\kittlib'}</code></div><div class="file-meta">Mount the drive or update <code>kittlib_root</code> in Settings.</div></div><button class="plump-btn-sm btn-accent" onclick="document.querySelector('[data-tab=settings]').click()">⚙️ Open Settings</button>`
      : `<div><div class="file-title">All caught up!</div><div class="file-meta">0 missing sidecars found in configured source folders.</div></div>`;
    return;
  }

  emptyEl.classList.add('hidden');
  for (const m of data.missing) {
    const row = document.createElement('div');
    row.className = 'file-row';
    row.innerHTML = `<div><div class="file-title">${m.relPath}</div><div class="file-meta">Target: ${m.arcname} • ${formatBytes(m.size)}</div></div><span class="pill pill-warn">Missing Sidecar</span>`;
    box.appendChild(row);
  }
  logEvent('generator', `Scan found ${data.missing_count} missing sidecars`);
}

async function generateMissingSidecars() {
  logEvent('generator', 'Generating missing sidecars live...');
  const res = await fetch('/api/sidecar/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const data = await res.json();
  const sum = $('gen-summary');
  const d = data.commit_diff;
  const diffTxt = d ? ` | Diff: ${d.before_count}→${d.after_count} (+${d.added} ~${d.modified} -${d.removed})` : '';
  sum.textContent = `Created: ${data.created} • Updated: ${data.updated} • Skipped: ${data.skipped} • Errors: ${data.errors} → ${data.target}${diffTxt}`;
  sum.classList.remove('hidden');
  $('gen-empty').classList.add('hidden');

  const box = $('gen-results');
  box.innerHTML = '';
  for (const entry of data.logs || []) {
    const row = document.createElement('div');
    row.className = 'file-row';
    row.innerHTML = `<div><div class="file-title">${entry.file}</div><div class="file-meta">→ ${entry.target}</div></div><span class="pill ${entry.status === 'created' ? 'pill-ok' : 'pill-warn'}">${entry.status}</span>`;
    box.appendChild(row);
  }
  logEvent('generator', `Generated ${data.created} sidecars (skipped ${data.skipped})`);
  checkHealth();
  loadIndex(true);
}
