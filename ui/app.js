'use strict';

const { invoke } = window.__TAURI__.core;

const state = {
  programs: [],
  view: 'all',
  hideComponents: true,
  sort: { key: 'name', dir: 1 },
  search: '',
  selectedId: null,
  icons: new Map(),
  /** id -> Footprint (real disk usage incl. data folders), or null if it couldn't be measured */
  footprints: new Map(),
  fpGen: 0,
  loadGen: 0,
  discovering: false,
  allUsers: false,
  /** drive: "" or "C:"; user: "" (everyone), an account name, or SHARED (machine-wide only) */
  filter: { drive: '', user: '' },
  elevated: false,
  safeMode: false,
  busy: false,
  loading: true,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtSize(b) {
  if (b == null) return '';
  if (b < 1024) return `${b} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = b / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Dates follow the interface language, not just the system locale ("2026-02-20" style per lang). */
const LOCALE = { en: 'en-US', zh: 'zh-CN' };

function fmtDate(d) {
  if (!d) return '';
  const dt = new Date(`${d}T00:00:00`);
  return isNaN(dt) ? d : dt.toLocaleDateString(LOCALE[lang] || undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

const daysAgo = (d) => (d ? (Date.now() - new Date(`${d}T00:00:00`).getTime()) / 86400000 : Infinity);

// ---------------------------------------------------------------------------------------------
// Data

// ---------------------------------------------------------------------------------------------
// Drive and user filters

const SHARED = '__shared';

/** Drive a program is installed on ("C:"), from its folder, icon or uninstaller path. */
function programDrive(p) {
  for (const s of [p.installLocation, p.iconPath, p.uninstallString]) {
    const m = String(s || '').replace(/^"/, '').match(/^([A-Za-z]):\\/);
    if (m) return `${m[1].toUpperCase()}:`;
  }
  return '';
}

/** Per-user programs list their accounts; machine-wide and found-on-drive ones are shared. */
const isShared = (p) => !(p.users && p.users.length);

function passesFilters(p) {
  const { drive, user } = state.filter;
  if (drive && programDrive(p) !== drive) return false;
  if (user === SHARED) return isShared(p);
  // An account can use its own installs plus everything shared.
  if (user && !isShared(p) && !p.users.includes(user)) return false;
  return true;
}

/** Fills the drive and user dropdowns from the programs that are actually listed. */
function renderFilters() {
  const drives = [...new Set(state.programs.map(programDrive).filter(Boolean))].sort();
  const users = [...new Set(state.programs.flatMap((p) => p.users || []))].sort((a, b) => a.localeCompare(b));
  if (state.filter.drive && !drives.includes(state.filter.drive)) state.filter.drive = '';
  if (state.filter.user && state.filter.user !== SHARED && !users.includes(state.filter.user)) state.filter.user = '';
  const opt = (value, label, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;
  $('#filter-drive').innerHTML = opt('', t('filter.allDrives'), !state.filter.drive)
    + drives.map((d) => opt(d, t('filter.drive', { drive: d }), state.filter.drive === d)).join('');
  $('#filter-user').innerHTML = opt('', t('filter.allUsers'), !state.filter.user)
    + users.map((u) => opt(u, u, state.filter.user === u)).join('')
    + opt(SHARED, t('filter.shared'), state.filter.user === SHARED);
  $('#filter-drive').classList.toggle('active', !!state.filter.drive);
  $('#filter-user').classList.toggle('active', !!state.filter.user);
}

/** Real size (install + data folders) once measured, otherwise the installer's estimate. */
const sizeOf = (p) => state.footprints.get(p.id)?.totalBytes || p.sizeBytes;

/** Windows' own parts: hidden system components and the Store apps Windows ships with. */
const MICROSOFT = /^microsoft( corporation)?$|^microsoft windows$/i;
const isWindowsComponent = (p) => p.systemComponent || (p.kind === 'store' && MICROSOFT.test((p.publisher || '').trim()));

const VIEWS = {
  all: (p) => !(state.hideComponents && isWindowsComponent(p)),
  apps: (p) => p.kind === 'win32' && !p.systemComponent,
  store: (p) => p.kind === 'store',
  found: (p) => p.kind === 'portable',
  recent: (p) => !p.systemComponent && daysAgo(p.installDate) <= 30,
  large: (p) => !p.systemComponent && (sizeOf(p) ?? 0) > 0,
  system: (p) => p.kind === 'win32' && p.systemComponent,
  storage: () => false, // the Storage tool replaces the program list
};

const VIEW_SORT = { recent: { key: 'date', dir: -1 }, large: { key: 'size', dir: -1 } };

function visiblePrograms() {
  const q = state.search.trim().toLowerCase();
  const { key, dir } = state.sort;
  const val = {
    name: (p) => p.name.toLowerCase(),
    publisher: (p) => (p.publisher || '￿').toLowerCase(),
    size: (p) => sizeOf(p) ?? -1,
    date: (p) => p.installDate || '',
    version: (p) => p.version || '',
  }[key];
  return state.programs
    .filter(VIEWS[state.view])
    .filter(passesFilters)
    .filter((p) => !q || p.name.toLowerCase().includes(q) || (p.publisher || '').toLowerCase().includes(q))
    .sort((a, b) => {
      const x = val(a), y = val(b);
      const c = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return c * dir || a.name.localeCompare(b.name);
    });
}

async function loadPrograms() {
  const gen = ++state.loadGen;
  state.loading = true;
  renderList();
  try {
    // Desktop programs come straight from the registry (milliseconds); Store apps and programs
    // found on the drives join as they arrive.
    state.programs = await invoke('list_programs', { includeStore: false, allUsers: state.allUsers });
  } catch (e) {
    toast(t('toast.readFailed', { error: e }), 'error');
  }
  state.loading = false;
  if (state.selectedId && !state.programs.some((p) => p.id === state.selectedId) && !state.selectedId.startsWith('dir:')) state.selectedId = null;
  renderAll();
  loadIcons();
  computeFootprints();
  loadStoreApps(gen);
  discoverPrograms(gen);
}

/** Adds Microsoft Store apps (listing them takes PowerShell a second or two). */
async function loadStoreApps(gen) {
  let store = [];
  try {
    store = await invoke('list_store_programs');
  } catch { /* the rest of the list still works */ }
  if (gen !== state.loadGen) return;
  addPrograms(store);
}

/** Merges newly found programs into the list and refreshes what depends on it. */
function addPrograms(more) {
  const ids = new Set(state.programs.map((p) => p.id));
  state.programs.push(...more.filter((p) => !ids.has(p.id)));
  renderAll();
  loadIcons();
  computeFootprints();
}

/** Adds programs found on the drives that Windows doesn't list (portable apps, copied games…). */
async function discoverPrograms(gen) {
  state.discovering = true;
  renderCounts();
  if (state.view === 'found') renderList();
  let found = [];
  try {
    found = await invoke('discover_programs');
  } catch (e) {
    toast(t('toast.driveSearchFailed', { error: e }), 'error');
  }
  if (gen !== state.loadGen) return; // a newer refresh replaced the list meanwhile
  state.discovering = false;
  addPrograms(found);
  if (state.selectedId && !state.programs.some((p) => p.id === state.selectedId)) state.selectedId = null;
}

// Real disk usage is measured in the background, a batch of programs at a time (in parallel on
// the backend), visible ones first. Sizes come from the startup drive scan when it's done.
const fpPending = new Set();
const FP_BATCH = 8;

async function fetchFootprints(batch) {
  batch = batch.filter((p) => !state.footprints.has(p.id) && !fpPending.has(p.id));
  if (!batch.length) return;
  batch.forEach((p) => fpPending.add(p.id));
  let results = [];
  try {
    results = await invoke('program_footprints', { programs: batch });
  } catch { /* each one falls back to the installer's estimate */ }
  const byId = new Map(results.map((fp) => [fp.id, fp]));
  for (const p of batch) {
    state.footprints.set(p.id, byId.get(p.id) || null);
    fpPending.delete(p.id);
    const cell = $(`#rows .row[data-id="${CSS.escape(p.id)}"] .size`);
    if (cell) cell.innerHTML = sizeCell(p);
  }
  renderStatus();
  if (batch.some((p) => p.id === state.selectedId)) renderDetails();
  if (sortsBySize() && batch.some((p) => visiblePrograms().some((x) => x.id === p.id))) scheduleResort();
}

/** One program, ahead of the queue (e.g. the one just selected). */
const fetchFootprint = (p) => fetchFootprints([p]);

// When the list is ordered by size, keep that order right while real sizes stream in.
const sortsBySize = () => state.sort.key === 'size' || state.view === 'large';
let resortTimer = null;

function scheduleResort() {
  const viewDone = !visiblePrograms().some((x) => !x.systemComponent && !state.footprints.has(x.id));
  if (viewDone) {
    // Every program in this view has its real size: put them in final order now.
    clearTimeout(resortTimer);
    resortTimer = null;
    resortList();
  } else if (!resortTimer) {
    // Still measuring: re-sort at most every 1.5 s so rows don't jump on every update.
    resortTimer = setTimeout(() => {
      resortTimer = null;
      if (sortsBySize()) resortList();
    }, 1500);
  }
}

/** Re-renders the list in sort order, keeping the scroll position (selection is kept by id). */
function resortList() {
  const rows = $('#rows');
  const top = rows.scrollTop;
  renderList();
  rows.scrollTop = top;
}

async function computeFootprints() {
  const gen = ++state.fpGen;
  while (gen === state.fpGen) {
    const seen = new Set();
    const next = visiblePrograms().concat(state.programs)
      .filter((p) => !p.systemComponent && !state.footprints.has(p.id) && !fpPending.has(p.id) && !seen.has(p.id) && seen.add(p.id))
      .slice(0, FP_BATCH);
    if (!next.length) break;
    await fetchFootprints(next);
  }
  if (gen === state.fpGen) {
    renderCounts();
    if (sortsBySize()) resortList();
  }
}

const SPINNER = '<i class="mini-spin" aria-hidden="true"></i>';

function sizeCell(p) {
  const fp = state.footprints.get(p.id);
  if (fp && fp.totalBytes > 0) return fmtSize(fp.totalBytes);
  const estimate = p.sizeBytes == null ? '' : fmtSize(p.sizeBytes);
  // Measured nothing on disk (trust the installer), or never measured (system components).
  if (state.footprints.has(p.id) || p.systemComponent) return estimate;
  return `<span class="measuring" title="${esc(t('size.measuring.title'))}">${SPINNER}<span class="est">${estimate}</span></span>`;
}

function renderStatus() {
  if (state.loading) return;
  const list = visiblePrograms();
  const total = list.reduce((s, p) => s + (sizeOf(p) || 0), 0);
  const measuring = state.programs.some((p) => !p.systemComponent && !state.footprints.has(p.id));
  const count = tn('status.programs', list.length);
  $('#statusbar').innerHTML = `${count}${total ? t('status.total', { size: fmtSize(total) }) : ''}${
    measuring ? t('status.measuring', { spinner: SPINNER }) : ''}`;
}

async function loadIcons() {
  const pending = [...new Set(state.programs.map((p) => p.iconPath).filter(Boolean))].filter((p) => !state.icons.has(p));
  // Visible programs first so the screen fills in quickly.
  const visible = new Set(visiblePrograms().map((p) => p.iconPath));
  pending.sort((a, b) => visible.has(b) - visible.has(a));
  for (let i = 0; i < pending.length; i += 24) {
    const chunk = pending.slice(i, i + 24);
    let res = {};
    try { res = await invoke('get_icons', { paths: chunk }); } catch { /* keep letter avatars */ }
    chunk.forEach((p) => state.icons.set(p, res[p] || null));
    paintIcons();
  }
}

function iconHtml(p, large = false) {
  const src = p.iconPath && state.icons.get(p.iconPath);
  const cls = `ico${large ? ' lg' : ''}`;
  if (src) return `<span class="${cls}" data-icon-for="${esc(p.id)}"><img src="${src}" alt="" draggable="false"></span>`;
  const letter = (p.name.match(/[A-Za-z0-9]/) || ['?'])[0].toUpperCase();
  return `<span class="${cls} letter" data-icon-for="${esc(p.id)}">${esc(letter)}</span>`;
}

function paintIcons() {
  const byId = new Map(state.programs.map((p) => [p.id, p]));
  $$('[data-icon-for].letter').forEach((el) => {
    const p = byId.get(el.dataset.iconFor);
    const src = p && p.iconPath && state.icons.get(p.iconPath);
    if (src) {
      el.classList.remove('letter');
      el.innerHTML = `<img src="${src}" alt="" draggable="false">`;
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Rendering

function renderAll() {
  renderFilters();
  renderCounts();
  renderList();
  renderDetails();
}

function renderCounts() {
  for (const [view, fn] of Object.entries(VIEWS)) {
    const el = $(`[data-count="${view}"]`);
    if (el) el.textContent = state.loading || (view === 'found' && state.discovering) ? '…' : state.programs.filter((p) => fn(p) && passesFilters(p)).length;
  }
}

function renderList() {
  $$('#list-head button').forEach((b) => {
    b.classList.toggle('sorted', b.dataset.sort === state.sort.key);
    b.classList.toggle('desc', b.dataset.sort === state.sort.key && state.sort.dir < 0);
  });
  const rows = $('#rows');
  if (state.loading) {
    rows.innerHTML = Array.from({ length: 10 }, (_, i) =>
      `<div class="skeleton"><i></i><i style="width:${30 + ((i * 37) % 30)}%"></i></div>`).join('');
    $('#statusbar').textContent = t('status.reading');
    return;
  }
  const list = visiblePrograms();
  if (!list.length && state.view === 'found' && state.discovering) {
    rows.innerHTML = `<div class="empty"><div class="spinner" style="margin:0 auto 12px"></div>${t('list.searching')}</div>`;
  } else if (!list.length) {
    const filtered = state.filter.drive || state.filter.user;
    rows.innerHTML = `<div class="empty"><strong>${state.search || filtered ? t('list.noMatches') : t('list.nothing')}</strong>${
      state.search ? t('list.noMatchFor', { query: esc(state.search) })
        : filtered ? t('list.noFilterMatch')
          : t('list.empty')}</div>`;
  } else {
    rows.innerHTML = list.map((p) => `
      <div class="row${p.id === state.selectedId ? ' sel' : ''}" data-id="${esc(p.id)}">
        <div class="name">${iconHtml(p)}<span>${esc(p.name)}</span>${rowTag(p)}</div>
        <div class="pub">${esc(p.publisher || '')}</div>
        <div class="size">${sizeCell(p)}</div>
        <div class="date">${esc(fmtDate(p.installDate))}</div>
        <div class="ver">${esc(p.version || '')}</div>
      </div>`).join('');
  }
  renderStatus();
}

const driveOf = (p) => (p.installLocation || '').slice(0, 2).toUpperCase();
const isLeftover = (p) => p.kind === 'portable' && /leftover/i.test(p.arch || '');
/** A portable app that is a single .exe file rather than a folder. */
const isSingleFile = (p) => p.kind === 'portable' && /\.exe$/i.test(p.installLocation || '');

function rowTag(p) {
  if (p.kind === 'win32' && p.scope === 'user') {
    // In all-users mode, name the account(s) instead of a generic USER tag.
    if (state.allUsers && p.users && p.users.length) {
      const label = p.users.length > 1 ? t('tag.users', { count: p.users.length }) : p.users[0];
      return `<em class="tag" title="${esc(t('tag.users.title', { users: p.users.join(', ') }))}">${esc(label)}</em>`;
    }
    return `<em class="tag" title="${esc(t('tag.user.title'))}">${esc(t('tag.user'))}</em>`;
  }
  if (p.kind !== 'portable') return '';
  const steam = isSteam(p) ? `<em class="tag" title="${esc(t('tag.steam.title'))}">${esc(t('tag.steam'))}</em>` : '';
  const leftover = isLeftover(p) ? `<em class="tag tag-warn" title="${esc(t('tag.leftover.title'))}">${esc(t('tag.leftover'))}</em>` : '';
  const exe = isSingleFile(p) ? `<em class="tag" title="${esc(t('tag.exe.title'))}">${esc(t('tag.exe'))}</em>` : '';
  return `<em class="tag" title="${esc(t('tag.drive.title', { drive: driveOf(p) }))}">${esc(driveOf(p))}</em>${steam}${exe}${leftover}`;
}

function selected() {
  return state.programs.find((p) => p.id === state.selectedId) || null;
}

function select(id, scroll = false) {
  state.selectedId = id;
  $$('#rows .row').forEach((r) => r.classList.toggle('sel', r.dataset.id === id));
  if (scroll) $(`#rows .row[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  renderDetails();
  const p = selected();
  if (p) fetchFootprint(p); // jump the queue for the program being looked at
}

/** "C:\Users\me\AppData\Roaming\Foo" -> "~\AppData\Roaming\Foo" */
function shortPath(path) {
  const m = path.match(/^[A-Za-z]:\\Users\\[^\\]+(\\.*)$/);
  return m ? `~${m[1]}` : path;
}

function usageHtml(p) {
  const fp = state.footprints.get(p.id);
  if (!fp || !fp.folders.length) return '';
  const total = fp.totalBytes || 1;
  const rows = fp.folders.map((f) => `
    <a class="usage-row" data-act="open-path" data-path="${esc(f.path)}" title="${esc(f.path)}">
      <span class="dot ${f.confidence === 'high' ? f.kind : 'maybe'}"></span>
      <span class="usage-path"><bdi>${esc(shortPath(f.path))}</bdi></span>
      <span class="usage-size">${fmtSize(f.sizeBytes)}</span>
    </a>`).join('');
  return `
    <div class="d-section">${esc(t('d.usage'))}</div>
    <div class="usage">
      <div class="usage-bar">
        <span class="program" style="width:${(fp.programBytes / total) * 100}%"></span>
        <span class="data" style="width:${(fp.dataBytes / total) * 100}%"></span>
      </div>
      <div class="usage-legend">
        <span><i class="dot program"></i>${esc(t('d.usage.program', { size: fmtSize(fp.programBytes) || '0 B' }))}</span>
        <span><i class="dot data"></i>${esc(t('d.usage.data', { size: fmtSize(fp.dataBytes) || '0 B' }))}</span>
      </div>
      ${rows}
      ${fp.uncertainBytes ? `<p class="usage-note"><i class="dot maybe"></i>${esc(t('d.usage.uncertain', { size: fmtSize(fp.uncertainBytes) }))}</p>` : ''}
    </div>`;
}

/**
 * The backend puts a fixed English label in `arch` for programs it finds on disk ("Steam library",
 * "Leftover folder", …) and those labels are also what the UI matches on, so they stay in English
 * on the wire and are translated for display only.
 */
const ARCH_LABELS = {
  'Portable app': 'arch.portableApp',
  'Leftover folder': 'arch.leftoverFolder',
  'Leftover': 'arch.leftover',
  'leftover': 'arch.leftover',
  'Ren\'Py game': 'arch.renpyGame',
  'Steam library': 'arch.steamLibrary',
};

/** "Steam library · leftover" -> translated text; unknown parts pass through unchanged. */
function archLabel(arch) {
  if (!arch) return '';
  return arch
    .split(' · ')
    .map((part) => (ARCH_LABELS[part] ? t(ARCH_LABELS[part]) : part))
    .join(' · ');
}

/** True if the program sits in a Steam library (the backend's own marker). */
const isSteam = (p) => (p.arch || '').startsWith('Steam library');

function renderDetails() {
  const el = $('#details');
  if (state.view === 'storage') return renderStorageDetails(el);
  const p = selected();
  if (!p) {
    el.className = 'details blank';
    el.innerHTML = `<div><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M8 14h8"/></svg>
      <div>${esc(t('list.selectPrompt'))}</div></div>`;
    return;
  }
  el.className = 'details';
  const portable = p.kind === 'portable';
  const arch = archLabel(p.arch);
  const type = p.kind === 'store' ? t('type.store')
    : portable ? t(arch ? 'type.portable.arch' : 'type.portable', { arch })
    : t(p.productCode ? (arch ? 'type.msi.arch' : 'type.msi') : (arch ? 'type.desktop.arch' : 'type.desktop'), { arch });
  // A program found on disk may still ship its own uninstaller; then it gets both buttons.
  const actions = portable && !p.uninstallString
    ? `<button class="btn danger" data-act="force" ${state.busy ? 'disabled' : ''} title="${esc(t('act.forcePortable.title'))}">
        <svg viewBox="0 0 24 24"><path d="M13 3L5 13h6l-1 8 8-10h-6z"/></svg>${esc(t('act.force'))}</button>
      <button class="btn ghost" data-act="open-folder">
        <svg viewBox="0 0 24 24"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>${esc(t('act.openFolder'))}</button>`
    : `<button class="btn primary" data-act="uninstall" ${state.busy ? 'disabled' : ''}>
        <svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>${esc(t('act.uninstall'))}</button>
      <button class="btn danger-ghost" data-act="force" ${state.busy ? 'disabled' : ''} title="${esc(t('act.force.title'))}">
        <svg viewBox="0 0 24 24"><path d="M13 3L5 13h6l-1 8 8-10h-6z"/></svg>${esc(t('act.force'))}</button>`;
  const steam = isSteam(p);
  const note = portable && isLeftover(p)
    ? `<div class="note">${esc(t(steam ? 'note.leftover.steam' : 'note.leftover', { drive: driveOf(p) }))}</div>`
    : portable && isSingleFile(p)
    ? `<div class="note">${esc(t('note.singleExe'))}</div>`
    : portable && p.uninstallString
    ? `<div class="note">${esc(t('note.portableHasUninstaller', { drive: driveOf(p) }))}</div>`
    : portable
    ? `<div class="note">${esc(t('note.portableNoUninstaller', { drive: driveOf(p) }))}${steam ? esc(t('note.portableSteam')) : ''}</div>`
    : p.kind === 'win32' && !p.uninstallString && !p.productCode ? `<div class="note">${esc(t('note.noUninstaller'))}</div>` : '';
  const prop = (label, value, cls = '') => (value ? `<dt>${esc(label)}</dt><dd class="${cls}">${value}</dd>` : '');
  const cmd = p.uninstallString || (p.productCode ? `msiexec /x ${p.productCode}` : '');
  const fp = state.footprints.get(p.id);
  const size = !state.footprints.has(p.id) ? `<span class="measuring">${SPINNER}${esc(t('d.measuring'))}</span>` : fmtSize(sizeOf(p));
  el.innerHTML = `
    <div class="d-head">${iconHtml(p, true)}<div><h2>${esc(p.name)}</h2><p>${esc(p.publisher || t('d.unknownPublisher'))}</p></div></div>
    <div class="d-actions">${actions}</div>
    <dl class="d-props">
      ${prop(t('d.version'), esc(p.version))}
      ${prop(t('d.size'), size)}
      ${prop(t('d.reported'), fp && fp.totalBytes > 0 && p.sizeBytes != null ? `<span class="muted" title="${esc(t('d.reported.title'))}">${esc(t('d.reported.value', { size: fmtSize(p.sizeBytes) }))}</span>` : '')}
      ${prop(t('d.installed'), esc(fmtDate(p.installDate)))}
      ${prop(t('d.type'), esc(type))}
      ${portable ? '' : prop(t('d.scope'), esc(p.scope === 'user' ? t('d.scope.user') : t('d.scope.machine')))}
      ${p.users && p.users.length ? prop(t('d.account'), esc(p.users.join(', '))) : ''}
      ${prop(t('d.location'), p.installLocation ? `<a data-act="open-folder">${esc(p.installLocation)}</a>` : '')}
      ${prop(t('d.registry'), p.registryKey ? `<a data-act="open-reg">${esc(p.registryKey)}</a>` : '')}
      ${prop(t('d.package'), esc(p.packageFullName), 'mono')}
      ${prop(t('d.uninstaller'), esc(cmd), 'mono')}
    </dl>
    ${note}
    ${usageHtml(p)}
  `;
}

function renderAdmin() {
  const el = $('#admin');
  if (state.safeMode) {
    el.className = 'admin safe';
    el.innerHTML = `<strong>${esc(t('admin.safe.title'))}</strong>${esc(t('admin.safe.body'))}
      <button class="btn ghost small" id="btn-normal">${esc(t('admin.safe.btn'))}</button>`;
    $('#btn-normal').addEventListener('click', restartNormal);
  } else if (state.elevated) {
    el.className = 'admin yes';
    el.textContent = t('admin.yes');
  } else {
    el.className = 'admin no';
    el.innerHTML = `<strong>${esc(t('admin.limited.title'))}</strong>${esc(t('admin.limited.body'))}
      <button class="btn ghost small" id="btn-elevate">${esc(t('admin.limited.btn'))}</button>`;
  }
}

async function restartNormal() {
  const r = await dialog({
    title: t('dlg.restartNormal.title'),
    body: t('dlg.restartNormal.body'),
    actions: [{ label: t('dlg.notNow') }, { label: t('dlg.restartNow'), cls: 'danger', value: 'go' }],
    focus: 0,
  });
  if (r.value === 'go') invoke('restart_normal').catch((e) => toast(String(e), 'error'));
}

/** Offers to restart into Safe Mode, where self-protection is off and Force Removal works. */
async function offerSafeMode(name) {
  const r = await dialog({
    title: t('safe.title', { name }),
    body: t('safe.body', { name: esc(name) }),
    actions: [{ label: t('dlg.cancel') }, { label: t('safe.go'), cls: 'danger', value: 'go' }],
    focus: 0,
  });
  if (r.value === 'go') invoke('restart_into_safe_mode').catch((e) => toast(String(e), 'error'));
}

// ---------------------------------------------------------------------------------------------
// Modals, progress & toasts

let modalResolve = null;
let modalCancelValue = null;

function openModal(html, { wide = false, cancelValue = null } = {}) {
  const ov = $('#overlay');
  ov.innerHTML = `<div class="modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
  ov.hidden = false;
  modalCancelValue = cancelValue;
  return new Promise((resolve) => { modalResolve = resolve; });
}

function closeModal(value) {
  const ov = $('#overlay');
  ov.hidden = true;
  ov.innerHTML = '';
  const r = modalResolve;
  modalResolve = null;
  if (r) r(value);
}

/** Simple dialog. `actions` are [{label, value, cls}]; the last one is the default button. */
function dialog({ title, subtitle = '', body = '', actions, checks = [], focus = actions.length - 1 }) {
  const checksHtml = checks.map((c) => `
    <label class="check"><input type="checkbox" data-check="${c.id}" ${c.checked ? 'checked' : ''}>
      <span>${esc(c.label)}${c.hint ? `<small>${esc(c.hint)}</small>` : ''}</span></label>`).join('');
  const html = `
    <div class="modal-head"><h3>${esc(title)}</h3>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div>
    <div class="modal-body">${body}${checksHtml}</div>
    <div class="modal-foot"><span class="spacer"></span>${actions.map((a, i) =>
      `<button class="btn ${a.cls || 'ghost'}" data-value="${i}">${esc(a.label)}</button>`).join('')}</div>`;
  const p = openModal(html, { cancelValue: -1 });
  $$('#overlay [data-value]').forEach((b) => b.addEventListener('click', () => {
    const values = Object.fromEntries($$('#overlay [data-check]').map((c) => [c.dataset.check, c.checked]));
    closeModal({ index: Number(b.dataset.value), values });
  }));
  $(`#overlay .modal-foot [data-value="${focus}"]`)?.focus();
  return p.then((r) => (r === -1 || r == null ? { index: -1, values: {} } : { ...r, value: actions[r.index]?.value }));
}

function showProgress(title, text = '', stop = null) {
  openModal(`<div class="progress"><div class="spinner"></div><h3>${esc(title)}</h3>${text ? `<p>${esc(text)}</p>` : ''}
    ${stop ? `<button class="btn ghost small" id="btn-stop" style="margin-top:8px">${esc(stop.label)}</button>` : ''}</div>`);
  if (stop) $('#btn-stop').addEventListener('click', (e) => { e.target.disabled = true; stop.onClick(); });
}

function hideProgress() {
  if (!$('#overlay').hidden) closeModal(null);
}

function toast(msg, type = '') {
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), type === 'error' ? 7000 : 4200);
}

// ---------------------------------------------------------------------------------------------
// Uninstall flows

function setBusy(b) {
  state.busy = b;
  renderDetails();
}

async function uninstall(p) {
  if (state.busy) return;
  if (p.kind === 'portable' && !p.uninstallString) return forceRemove(p);
  if (!(await stubbornGate(p))) return;
  const isStore = p.kind === 'store';
  const r = await dialog({
    title: t('un.title', { name: p.name }),
    subtitle: isStore ? t('un.portableData') : t('un.subtitle'),
    checks: [
      ...(isStore ? [] : [{ id: 'quiet', label: t('un.quiet'), hint: t('un.quiet.hint'), checked: false }]),
      { id: 'scan', label: t('un.scan'), hint: t('un.scan.hint'), checked: true },
    ],
    actions: [{ label: t('dlg.cancel') }, { label: t('un.go'), cls: 'primary', value: 'go' }],
  });
  if (r.value !== 'go') return;

  setBusy(true);
  try {
    showProgress(t('un.progress.title', { name: p.name }), isStore ? t('un.progress.store') : t('un.progress'),
      isStore ? null : { label: t('un.stopWaiting'), onClick: () => invoke('stop_waiting') });
    let outcome;
    try {
      outcome = await invoke('run_uninstaller', { program: p, quiet: !!r.values.quiet });
    } catch (e) {
      hideProgress();
      const f = await dialog({
        title: t('un.failed.title'),
        body: t('un.failed.body', { error: esc(e) }),
        actions: [{ label: t('dlg.close') }, { label: t('act.force'), cls: 'danger', value: 'force' }],
      });
      if (f.value === 'force') await forceRemove(p, true);
      return;
    }
    hideProgress();

    if (outcome.stillInstalled) {
      const f = await dialog({
        title: t('un.still.title', { name: p.name }),
        body: t('un.still.body', { message: esc(outcome.message) }),
        actions: [{ label: t('dlg.close') }, { label: t('un.still.scan'), value: 'scan' }, { label: t('act.force'), cls: 'danger', value: 'force' }],
      });
      if (f.value === 'force') await forceRemove(p, true);
      else if (f.value === 'scan') await scanAndClean(p, false);
      return;
    }
    toast(outcome.message, 'success');
    if (r.values.scan) await scanAndClean(p, false);
  } finally {
    setBusy(false);
    await loadPrograms();
  }
}

/**
 * Self-protected security products (antivirus like 360) block normal uninstalls on purpose.
 * Rather than fight that, show the vendor's official remover and the Safe Mode route. Returns
 * true to carry on with the normal uninstall anyway, false to stop here.
 */
async function stubbornGate(p) {
  let info;
  try { info = await invoke('check_stubborn', { program: p }); } catch { return true; }
  if (!info) return true;
  // In Safe Mode self-protection isn't loaded, so removal works: let it through with a note.
  if (state.safeMode) {
    const r = await dialog({
      title: t('stub.safeMode.title', { name: p.name }),
      body: t('stub.safeMode.body', { name: esc(p.name), vendor: esc(p.vendor || p.name) }),
      actions: [{ label: t('dlg.cancel') }, { label: t('stub.safeMode.continue'), cls: 'danger', value: 'go' }],
    });
    return r.value === 'go';
  }
  const actions = [{ label: t('dlg.cancel') }];
  if (info.removerUrl) actions.push({ label: t('stub.openTool', { vendor: info.vendor }), value: 'remover' });
  actions.push({ label: t('safe.go'), value: 'safe' });
  actions.push({ label: t('stub.tryAnyway'), cls: 'danger', value: 'go' });
  const r = await dialog({
    title: t('stub.title', { name: p.name }),
    body: t('stub.body', { note: esc(info.note) }),
    actions,
  });
  if (r.value === 'remover') {
    invoke('open_url', { url: info.removerUrl }).catch((e) => toast(String(e), 'error'));
    return false;
  }
  if (r.value === 'safe') {
    offerSafeMode(p.name);
    return false;
  }
  return r.value === 'go';
}

async function forceRemove(p, skipConfirm = false) {
  if (state.busy && !skipConfirm) return;
  if (!skipConfirm && p.kind !== 'portable' && !(await stubbornGate(p))) return;
  if (!skipConfirm && p.kind === 'portable') {
    const r = await dialog({
      title: t('force.title', { name: p.name }),
      body: t('force.portable.body', { path: esc(p.installLocation) }),
      actions: [{ label: t('dlg.cancel') }, { label: t('force.scan'), cls: 'danger', value: 'go' }],
    });
    if (r.value !== 'go') return;
  } else if (!skipConfirm) {
    const r = await dialog({
      title: t('force.title', { name: p.name }),
      body: t('force.body'),
      actions: [{ label: t('dlg.cancel') }, { label: t('force.scan'), cls: 'danger', value: 'go' }],
    });
    if (r.value !== 'go') return;
  }
  setBusy(true);
  try {
    showProgress(t('force.preparing'), t('force.preparing.body'));
    const actions = await invoke('prepare_force_removal', { program: p }).catch(() => []);
    if (actions.length) toast(actions.slice(0, 3).join(' · ') + (actions.length > 3 ? t('force.more', { count: actions.length - 3 }) : ''));
    await scanAndClean(p, true);
  } finally {
    setBusy(false);
    await loadPrograms();
  }
}

async function scanAndClean(p, force) {
  showProgress(t('scan.title'), t('scan.body'));
  let items;
  try {
    items = await invoke('scan_leftovers', { program: p, force });
  } catch (e) {
    hideProgress();
    toast(t('scan.failed', { error: e }), 'error');
    return;
  }
  hideProgress();
  if (!items.length) {
    await dialog({
      title: t('scan.none.title'),
      body: t('scan.none.body', { name: esc(p.name) }),
      actions: [{ label: t('dlg.done'), cls: 'primary' }],
    });
    return;
  }
  const choice = await leftoversDialog(p, items, force);
  if (!choice || !choice.items.length) return;

  showProgress(t('clean.title'), tn('clean.body', choice.items.length));
  let report;
  try {
    report = await invoke('delete_leftovers', { items: choice.items, recycle: choice.recycle, programName: p.name });
  } catch (e) {
    hideProgress();
    toast(t('clean.failed', { error: e }), 'error');
    return;
  }
  hideProgress();
  await showReport(report, choice.items, choice.recycle);
}

// ---------------------------------------------------------------------------------------------
// Leftover review

const KIND_ICONS = {
  folder: '<svg viewBox="0 0 24 24"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
  shortcut: '<svg viewBox="0 0 24 24"><rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="M10 14l5-5M10 9h5v5"/></svg>',
  regkey: '<svg viewBox="0 0 24 24"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></svg>',
  regvalue: '<svg viewBox="0 0 24 24"><path d="M5 6h14M5 12h14M5 18h9"/></svg>',
  service: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M4.2 6.5l2.6 1.5M17.2 16l2.6 1.5M4.2 17.5l2.6-1.5M17.2 8l2.6-1.5"/></svg>',
  task: '<svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>',
};

const GROUPS = [
  { key: 'lo.group.files', kinds: ['folder', 'file'] },
  { key: 'lo.group.shortcuts', kinds: ['shortcut'] },
  { key: 'lo.group.registry', kinds: ['regkey', 'regvalue'] },
  { key: 'lo.group.services', kinds: ['service', 'task'] },
];

/** Leftover kinds that can be opened for a look before deciding, with the button's tooltip key. */
const OPENABLE = {
  folder: 'lo.open.folder',
  file: 'lo.open.file',
  shortcut: 'lo.open.shortcut',
  task: 'lo.open.task',
  regkey: 'lo.open.reg',
  regvalue: 'lo.open.reg',
};
const ICON_OPEN = '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-8.5 8.5"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>';

const BADGE = { high: 'lo.badge.high', medium: 'lo.badge.medium', low: 'lo.badge.low' };
const BADGE_TIP = {
  high: 'lo.badge.high.tip',
  medium: 'lo.badge.medium.tip',
  low: 'lo.badge.low.tip',
};

function displayPath(it) {
  if (it.kind === 'regvalue') return `${it.path}  →  ${it.valueName}`;
  if (it.kind === 'task') return t('lo.task', { name: it.name });
  if (it.kind === 'service') return t('lo.service', { name: it.name, path: it.path });
  return it.path;
}

/** One review row per item, except many values under the same key collapse into one row. */
function reviewRows(list) {
  const rows = [];
  const buckets = new Map();
  for (const it of list) {
    if (it.kind !== 'regvalue') { rows.push([it]); continue; }
    const k = `${it.path}|${it.reason}|${it.confidence}`;
    if (!buckets.has(k)) { buckets.set(k, []); rows.push(buckets.get(k)); }
    buckets.get(k).push(it);
  }
  return rows.flatMap((r) => (r.length > 3 ? [r] : r.map((it) => [it])));
}

function leftoversDialog(p, items, force) {
  const checked = new Set(items.filter((i) => i.confidence === 'high').map((i) => i.id));
  const totalSize = items.reduce((s, i) => s + (i.sizeBytes || 0), 0);
  const rows = [];

  const groupsHtml = GROUPS.map((g, gi) => {
    const list = items.filter((i) => g.kinds.includes(i.kind));
    if (!list.length) return '';
    return `<section class="lo-group" data-group="${gi}">
      <h4><input type="checkbox" data-group-check="${gi}">${esc(t(g.key))} <span>${list.length}</span></h4>
      ${reviewRows(list).map((row) => {
        const it = row[0];
        const label = row.length > 1 ? `${it.path}  →  ${t('lo.values', { count: row.length })}` : displayPath(it);
        const tip = row.length > 1 ? row.map((r) => r.valueName).slice(0, 40).join('\n') + (row.length > 40 ? '\n…' : '') : label;
        rows.push(row);
        return `
        <label class="lo-item" title="${esc(tip)}">
          <input type="checkbox" data-row="${rows.length - 1}">
          ${KIND_ICONS[it.kind] || ''}
          <span class="lo-path"><bdi>${esc(label)}</bdi></span>
          <span class="lo-size">${it.sizeBytes ? fmtSize(it.sizeBytes) : ''}</span>
          <span class="badge ${it.confidence}" title="${esc(t(BADGE_TIP[it.confidence]))}">${esc(t(BADGE[it.confidence]))}</span>
          ${OPENABLE[it.kind] ? `<button class="icon-btn lo-open" data-open-row="${rows.length - 1}" title="${esc(t(OPENABLE[it.kind]))}">${ICON_OPEN}</button>` : '<span></span>'}
          <span class="lo-reason">${esc(it.reason)}</span>
        </label>`;
      }).join('')}
    </section>`;
  }).join('');

  const html = `
    <div class="modal-head">
      <h3>${esc(t(force ? 'lo.title.force' : 'lo.title.leftovers'))} · ${esc(p.name)}</h3>
      <p>${esc(tn('lo.found', items.length, { taking: totalSize ? t('lo.taking', { size: fmtSize(totalSize) }) : '' }))}</p>
    </div>
    <div class="lo-tools">
      ${esc(t('lo.select'))}
      <button class="chip" data-select="high">${esc(t('lo.select.safe'))}</button>
      <button class="chip" data-select="all">${esc(t('lo.select.all'))}</button>
      <button class="chip" data-select="none">${esc(t('lo.select.none'))}</button>
      <span class="legend"><span class="badge high">${esc(t('lo.badge.high'))}</span><span class="badge medium">${esc(t('lo.badge.medium'))}</span><span class="badge low">${esc(t('lo.badge.low'))}</span></span>
    </div>
    <div class="lo-body">${groupsHtml}</div>
    <div class="modal-foot">
      <label class="check" style="padding:0"><input type="checkbox" id="lo-recycle" checked><span>${esc(t('lo.recycle'))}</span></label>
      <span class="spacer"></span>
      <span class="lo-summary" id="lo-summary"></span>
      <button class="btn ghost" data-lo="cancel">${esc(t('dlg.cancel'))}</button>
      <button class="btn danger" data-lo="remove">${esc(t('lo.remove'))}</button>
    </div>`;
  const promise = openModal(html, { wide: true, cancelValue: null });

  const ov = $('#overlay');
  const sync = () => {
    GROUPS.forEach((g, gi) => {
      const box = $(`[data-group-check="${gi}"]`, ov);
      if (!box) return;
      const ids = items.filter((i) => g.kinds.includes(i.kind)).map((i) => i.id);
      const n = ids.filter((id) => checked.has(id)).length;
      box.checked = n === ids.length;
      box.indeterminate = n > 0 && n < ids.length;
    });
    $$('[data-row]', ov).forEach((c) => {
      const row = rows[Number(c.dataset.row)];
      const n = row.filter((it) => checked.has(it.id)).length;
      c.checked = n === row.length;
      c.indeterminate = n > 0 && n < row.length;
    });
    const sel = items.filter((i) => checked.has(i.id));
    const size = sel.reduce((s, i) => s + (i.sizeBytes || 0), 0);
    $('#lo-summary', ov).textContent = size ? t('lo.selected.size', { count: sel.length, size: fmtSize(size) }) : t('lo.selected', { count: sel.length });
    $('[data-lo="remove"]', ov).disabled = sel.length === 0;
  };

  $('.modal', ov).addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.row != null) rows[Number(t.dataset.row)].forEach((it) => (t.checked ? checked.add(it.id) : checked.delete(it.id)));
    if (t.dataset.groupCheck != null) {
      const g = GROUPS[Number(t.dataset.groupCheck)];
      items.filter((i) => g.kinds.includes(i.kind)).forEach((i) => (t.checked ? checked.add(i.id) : checked.delete(i.id)));
    }
    sync();
  });
  // Open a leftover to check it, without toggling its checkbox (the button sits inside the label).
  $('.lo-body', ov).addEventListener('click', (e) => {
    const b = e.target.closest('[data-open-row]');
    if (!b) return;
    e.preventDefault();
    const it = rows[Number(b.dataset.openRow)][0];
    if (it.kind === 'regkey' || it.kind === 'regvalue') showRegistryKey(it.path, it.valueName);
    else invoke('open_path', { path: it.path }).catch((err) => toast(String(err), 'error'));
  });
  $$('[data-select]', ov).forEach((b) => b.addEventListener('click', () => {
    checked.clear();
    items.forEach((i) => {
      if (b.dataset.select === 'all' || (b.dataset.select === 'high' && i.confidence === 'high')) checked.add(i.id);
    });
    sync();
  }));
  $('[data-lo="cancel"]', ov).addEventListener('click', () => closeModal(null));
  $('[data-lo="remove"]', ov).addEventListener('click', () => {
    const recycle = $('#lo-recycle', ov).checked;
    closeModal({ items: items.filter((it) => checked.has(it.id)), recycle });
  });
  sync();
  return promise;
}

async function showReport(report, items, recycle) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const ok = report.results.filter((r) => r.ok);
  const failed = report.results.filter((r) => !r.ok);
  const pending = report.results.filter((r) => r.pendingReboot);
  const failList = failed.map((r) => {
    const it = byId.get(r.id);
    return `<div><code>${esc(it ? displayPath(it) : r.id)}</code><br>${esc(r.message || t('rep.failDefault'))}</div>`;
  }).join('');
  const body = `
    <div class="stat-row">
      <div class="stat"><b>${ok.length}</b><span>${esc(t('rep.removed'))}</span></div>
      <div class="stat"><b>${fmtSize(report.freedBytes) || '0 B'}</b><span>${esc(t(recycle ? 'rep.recycled' : 'rep.freed'))}</span></div>
      <div class="stat"><b>${failed.length}</b><span>${esc(t('rep.failed'))}</span></div>
    </div>
    ${pending.length ? `<p>${esc(tn('rep.pending', pending.length))}</p>` : ''}
    ${report.closedProcesses.length ? `<p>${esc(tn('rep.closed', report.closedProcesses.length))}</p>` : ''}
    ${report.sessionId ? `<p>${t('rep.backedUp')}</p>` : ''}
    ${failed.length ? `<div class="result-list">${failList}</div>` : ''}
    ${failed.length && !state.elevated ? `<p style="margin-top:12px">${esc(t('rep.adminHint'))}</p>` : ''}`;
  const actions = [];
  if (report.sessionId) actions.push({ label: t('rep.undo'), value: 'undo' });
  actions.push({ label: t('dlg.done'), cls: 'primary', value: 'done' });
  const r = await dialog({ title: t(failed.length ? 'rep.title.errors' : 'rep.title.ok'), body, actions });
  if (r.value === 'undo') await restoreSession(report.sessionId);
}

// ---------------------------------------------------------------------------------------------
// Backups & rollback

function sessionSummary(s) {
  const parts = [];
  if (s.registryCount) parts.push(tn('bk.registry', s.registryCount));
  if (s.taskCount) parts.push(tn('bk.task', s.taskCount));
  if (s.fileCount) parts.push(tn('bk.file', s.fileCount));
  return parts.join(' · ') || t('bk.nothing');
}

function backupsModal(sessions) {
  const list = sessions.length
    ? sessions.map((s, i) => `
      <div class="bk">
        <div class="bk-main">
          <div class="bk-title"><strong>${esc(s.program)}</strong>${s.restoredAt ? `<span class="badge high" title="${esc(t('bk.restored.title', { date: s.restoredAt }))}">${esc(t('bk.restored'))}</span>` : ''}</div>
          <div class="bk-meta">${esc(s.createdAt)} · ${esc(sessionSummary(s))}</div>
          <ul class="bk-preview">${s.preview.map((x) => `<li title="${esc(x)}"><bdi>${esc(x)}</bdi></li>`).join('')}</ul>
        </div>
        <div class="bk-actions">
          <button class="btn primary small" data-bk="restore" data-i="${i}">${esc(t('bk.restore'))}</button>
          <button class="btn ghost small" data-bk="open" data-i="${i}">${esc(t('bk.folder'))}</button>
          <button class="btn ghost small" data-bk="delete" data-i="${i}">${esc(t('bk.delete'))}</button>
        </div>
      </div>`).join('')
    : `<div class="empty" style="padding:40px 10px"><strong>${esc(t('bk.empty.title'))}</strong>${esc(t('bk.empty.body'))}</div>`;
  const promise = openModal(`
    <div class="modal-head"><h3>${esc(t('bk.title'))}</h3>
      <p>${esc(t('bk.subtitle'))}</p></div>
    <div class="modal-body bk-list">${list}</div>
    <div class="modal-foot"><span class="spacer"></span><button class="btn primary" data-bk="close">${esc(t('dlg.done'))}</button></div>`, { wide: false, cancelValue: null });
  const ov = $('#overlay');
  $('.modal', ov).classList.add('mid');
  $$('[data-bk]', ov).forEach((b) => b.addEventListener('click', () => {
    const s = sessions[Number(b.dataset.i)];
    if (b.dataset.bk === 'open') {
      invoke('open_path', { path: s.path }).catch((e) => toast(String(e), 'error'));
      return;
    }
    closeModal(b.dataset.bk === 'close' ? null : { type: b.dataset.bk, session: s });
  }));
  return promise;
}

async function showBackups() {
  for (;;) {
    let sessions = [];
    try { sessions = await invoke('list_backups'); } catch (e) { toast(String(e), 'error'); return; }
    const action = await backupsModal(sessions);
    if (!action) return;
    if (action.type === 'restore') {
      await restoreSession(action.session.id, action.session);
    } else if (action.type === 'delete') {
      const r = await dialog({
        title: t('bk.delete.title'),
        body: t('bk.delete.body', { program: esc(action.session.program), date: esc(action.session.createdAt) }),
        actions: [{ label: t('dlg.cancel') }, { label: t('bk.delete.go'), cls: 'danger', value: 'go' }],
      });
      if (r.value === 'go') await invoke('delete_backup', { id: action.session.id }).catch((e) => toast(String(e), 'error'));
    }
  }
}

async function restoreSession(id, session = null) {
  if (!session) {
    session = (await invoke('list_backups').catch(() => [])).find((s) => s.id === id);
    if (!session) { toast(t('bk.gone'), 'error'); return; }
  }
  const again = session.restoredAt ? t('bk.alreadyRestored', { date: esc(session.restoredAt) }) : '';
  const r = await dialog({
    title: t('bk.restore.title', { program: session.program }),
    body: t('bk.restore.body', { date: esc(session.createdAt), summary: esc(sessionSummary(session)), again })
      + (state.elevated ? '' : t('bk.restore.admin')),
    actions: [{ label: t('dlg.cancel') }, { label: t('bk.restore.go'), cls: 'primary', value: 'go' }],
  });
  if (r.value !== 'go') return;
  showProgress(t('bk.restoring'), t('bk.restoring.body'));
  let report;
  try {
    report = await invoke('restore_backup', { id });
  } catch (e) {
    hideProgress();
    toast(t('bk.restoreFailed', { error: e }), 'error');
    return;
  }
  hideProgress();
  await dialog({
    title: t(report.failed.length ? 'bk.restored.title2' : 'bk.restored.title3'),
    body: `<div class="stat-row"><div class="stat"><b>${report.restored}</b><span>${esc(t('bk.restored.count'))}</span></div><div class="stat"><b>${report.failed.length}</b><span>${esc(t('bk.restored.failed'))}</span></div></div>
      ${report.failed.length ? `<div class="result-list">${report.failed.map((f) => `<div><code>${esc(f)}</code></div>`).join('')}</div>` : ''}
      <p style="margin-top:12px">${esc(t('bk.restored.note'))}</p>`,
    actions: [{ label: t('dlg.done'), cls: 'primary' }],
  });
  loadPrograms();
}

// ---------------------------------------------------------------------------------------------
// Storage analyzer

/**
 * mode: "browse" (a folder and what's in it), "largest" (biggest subfolders on the drive) or
 * "search" (matches across every scanned drive).
 */
const storage = {
  drives: null, scanning: null, summary: null, path: null, entries: [], top: [], timer: null,
  mode: 'browse', query: '', kind: 'all', results: null, autoScan: false, searchSeq: 0,
};

const ICON_FOLDER = '<svg viewBox="0 0 24 24"><path d="M3.5 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
const ICON_FILE = '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
const ICON_TRASH = '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
const ICON_UNLOCK = '<svg viewBox="0 0 24 24"><rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7a4 4 0 0 1 7.6-1.7"/></svg>';
const ICON_BOLT = '<svg viewBox="0 0 24 24"><path d="M13 3L5 13h6l-1 8 8-10h-6z"/></svg>';

/** Shows the Storage view instead of the program list. */
function applyViewMode() {
  const isStorage = state.view === 'storage';
  $('.toolbar').hidden = isStorage;
  $('#list').hidden = isStorage;
  $('#statusbar').hidden = isStorage;
  $('#storage').hidden = !isStorage;
  if (isStorage) showStorage();
  renderDetails();
}

/**
 * Startup: read every drive's file table in the background (administrator only; seconds per
 * drive). Program sizes and the Storage view both use the result.
 */
async function autoScanDrives() {
  if (!state.elevated) return;
  storage.autoScan = true;
  const poll = setInterval(refreshDrives, 1000);
  refreshDrives();
  try {
    await invoke('storage_scan_all');
  } catch { /* drives that can't be read fast just stay unscanned */ }
  clearInterval(poll);
  storage.autoScan = false;
  await refreshDrives();
  // Open the system drive's results if the Storage view is waiting for something to show.
  if (!storage.summary && storage.drives?.length) {
    const first = storage.drives.find((d) => d.state === 'done');
    if (first) await openDrive(first.root, false);
  }
}

async function refreshDrives() {
  storage.drives = await invoke('storage_drives').catch(() => storage.drives || []);
  if (state.view === 'storage') renderStorage();
}

async function showStorage() {
  if (!storage.drives) await refreshDrives();
  if (!storage.summary && !storage.scanning) {
    const done = (storage.drives || []).find((d) => d.state === 'done');
    if (done) await openDrive(done.root, false);
  }
  renderStorage();
}

/** Shows a drive: instantly from an earlier scan, otherwise scans it now. */
async function openDrive(root, rescan) {
  const cached = rescan ? null : await invoke('storage_summary', { root }).catch(() => null);
  if (!cached) return startStorageScan(root);
  storage.summary = cached;
  storage.mode = storage.query ? 'search' : 'browse';
  storage.top = await invoke('storage_top_files', { root, limit: 40 }).catch(() => []);
  await loadStorageFolder(root);
  renderDetails();
}

function driveCard(d) {
  const used = d.totalBytes - d.freeBytes;
  const pct = d.totalBytes ? Math.round((used / d.totalBytes) * 100) : 0;
  const active = storage.summary && storage.summary.root === d.root;
  const status = d.state === 'scanning' ? `<span class="st-drive-state">${SPINNER}${esc(t('st.scanning.state'))}</span>`
    : d.state === 'done' ? `<span class="st-drive-state ok">${esc(t('st.scanned'))}</span>` : '';
  return `<button class="st-drive${active ? ' active' : ''}" data-drive="${esc(d.root)}" ${storage.scanning || d.state === 'scanning' ? 'disabled' : ''}>
    <span class="st-drive-name">${esc(d.root.replace('\\', ''))}</span>
    <span class="st-drive-bar"><i style="width:${pct}%"></i></span>
    <span class="st-drive-meta">${esc(t('st.usedOf', { used: fmtSize(used), total: fmtSize(d.totalBytes), free: fmtSize(d.freeBytes) }))} ${status}</span>
  </button>`;
}

/** One row of a folder listing or of a flat result list (which also shows each item's path). */
function storageRow(e, i, total, withPath, showPct = true) {
  const pct = total ? (e.sizeBytes / total) * 100 : 0;
  return `
    <div class="st-row${e.kind === 'dir' ? ' dir' : ''}${withPath ? ' flat' : ''}" data-i="${i}" title="${esc(e.kind === 'other' ? e.name : e.path)}">
      <span class="st-ico">${e.kind === 'dir' ? ICON_FOLDER : ICON_FILE}</span>
      <span class="st-name">${esc(e.name)}${withPath ? `<small><bdi>${esc(e.path.slice(0, Math.max(0, e.path.length - e.name.length - 1)))}</bdi></small>` : ''}</span>
      <span class="st-bar"><i style="width:${Math.max(0.5, Math.min(100, pct))}%"></i></span>
      <span class="st-size">${fmtSize(e.sizeBytes) || '0 B'}</span>
      <span class="st-pct">${total && showPct ? `${pct.toFixed(1)}%` : ''}</span>
      <span class="st-actions">${e.kind === 'other' ? '' : `
        <button class="icon-btn" data-st="open" data-i="${i}" title="${esc(t('st.showInExplorer'))}">${ICON_FOLDER}</button>
        <button class="icon-btn danger" data-st="recycle" data-i="${i}" title="${esc(t('st.toRecycle'))}">${ICON_TRASH}</button>`}
      </span>
    </div>`;
}

/** The rows the list is showing right now (folder contents, largest folders or search hits). */
const storageRows = () => (storage.mode === 'browse' ? storage.entries : storage.results?.items || []);

function renderStorage() {
  $('#st-drives').innerHTML = (storage.drives || []).map(driveCard).join('');
  $$('#st-kind button').forEach((b) => b.classList.toggle('on', b.dataset.kind === storage.kind));
  const head = $('#st-head');
  const list = $('#st-list');

  if (storage.scanning) {
    head.innerHTML = '';
    list.innerHTML = `<div class="st-scanning"><div class="spinner"></div>
      <strong>${esc(t('st.scanning', { drive: storage.scanning }))}</strong><span id="st-progress">${esc(t('st.starting'))}</span>
      <button class="btn ghost small" id="st-stop">${esc(t('st.stop'))}</button></div>`;
    return;
  }

  if (storage.mode === 'search') {
    const r = storage.results;
    const what = t(`st.what.${storage.kind === 'all' ? 'all' : storage.kind}`);
    head.innerHTML = r
      ? `<div class="st-summary">${esc(tn('st.matches', r.total, { searched: r.searched.toLocaleString(), what }))}${t('st.ms', { ms: r.millis })}${r.total > r.items.length ? esc(t('st.showingBiggest', { count: r.items.length })) : ''}</div>`
      : `<div class="st-summary">${esc(t('st.searching'))}</div>`;
    const scanned = (storage.drives || []).some((d) => d.state === 'done');
    // Bars compare results with the biggest one (they come from anywhere, so no % of a parent).
    const biggest = r && r.items.length ? r.items[0].sizeBytes : 0;
    list.innerHTML = r && r.items.length ? r.items.map((e, i) => storageRow(e, i, biggest, true, false)).join('')
      : `<div class="empty"><strong>${esc(t(r ? 'st.noMatches' : 'st.searching'))}</strong>${esc(t(scanned ? 'st.searchScope' : 'st.searchFirst'))}</div>`;
    return;
  }

  if (!storage.summary) {
    head.innerHTML = '';
    const scanningNow = (storage.drives || []).some((d) => d.state === 'scanning');
    list.innerHTML = scanningNow
      ? `<div class="st-scanning"><div class="spinner"></div><strong>${esc(t('st.readingTables'))}</strong><span>${esc(t('st.readingTables.body'))}</span></div>`
      : `<div class="empty"><strong>${esc(t('st.pickDrive'))}</strong>${esc(t('st.pickDrive.body'))}
        ${esc(t(state.elevated ? 'st.pickDrive.fast' : 'st.pickDrive.slow'))}</div>`;
    return;
  }

  const s = storage.summary;
  const method = s.method === 'fast'
    ? t('st.method.fast', { seconds: (s.millis / 1000).toFixed(1) })
    : t('st.method.slow', { seconds: (s.millis / 1000).toFixed(0) })
      + (s.fastUnavailable ? t('st.method.unavailable', { reason: esc(s.fastUnavailable) }) : '');
  const tools = `<div class="st-tools">
      <button class="chip${storage.mode === 'largest' ? ' on' : ''}" id="st-largest" title="${esc(t('st.largestFolders.title'))}">${esc(t('st.largestFolders'))}</button>
      ${storage.mode === 'browse' ? `<button class="chip" id="st-open-here" title="${esc(t('st.openHere.title'))}">${esc(t('st.openHere'))}</button>
      <button class="chip" id="st-copy-here" title="${esc(t('st.copyHere.title'))}">${esc(t('st.copyHere'))}</button>` : ''}
      <button class="chip" id="st-goto" title="${esc(t('st.goto.title'))}">${esc(t('st.goto'))}</button>
      <button class="chip" id="st-rescan" title="${esc(t('st.rescan.title', { drive: s.root.replace('\\', '') }))}">${esc(t('st.rescan'))}</button></div>`;

  if (storage.mode === 'largest') {
    head.innerHTML = `<div class="st-headline"><div class="crumbs"><button class="crumb" data-path="${esc(s.root)}">${esc(s.root.replace('\\', ''))}</button>
      <span class="crumb-sep">›</span><span class="crumb">${esc(t('st.largest.crumb'))}</span></div>${tools}</div>
      <div class="st-summary">${esc(t('st.largest.summary', { date: s.scannedAt }))}</div>`;
    const items = storage.results?.items || [];
    list.innerHTML = items.length ? items.map((e, i) => storageRow(e, i, s.totalBytes, true)).join('') : `<div class="empty"><strong>${esc(t('st.nothing'))}</strong></div>`;
    return;
  }

  // Browse: breadcrumb from the drive down to the folder being viewed.
  const rel = storage.path.slice(s.root.length).split('\\').filter(Boolean);
  let acc = s.root;
  const crumbs = [`<button class="crumb" data-path="${esc(s.root)}">${esc(s.root.replace('\\', ''))}</button>`];
  for (const part of rel) {
    acc = acc.endsWith('\\') ? acc + part : `${acc}\\${part}`;
    crumbs.push(`<span class="crumb-sep">›</span><button class="crumb" data-path="${esc(acc)}">${esc(part)}</button>`);
  }
  head.innerHTML = `<div class="st-headline"><div class="crumbs">${crumbs.join('')}</div>${tools}</div>
    <div class="st-summary">${t('st.summary', { size: fmtSize(s.totalBytes), files: s.files.toLocaleString(), method, date: esc(s.scannedAt) })}${s.cancelled ? t('st.stoppedEarly') : ''}</div>`;
  const total = storage.entries.reduce((n, e) => n + e.sizeBytes, 0) || 1;
  list.innerHTML = storage.entries.length ? storage.entries.map((e, i) => storageRow(e, i, total, false)).join('')
    : `<div class="empty"><strong>${esc(t('st.emptyFolder'))}</strong>${esc(t('st.emptyFolder.body'))}</div>`;
}

async function startStorageScan(root) {
  storage.scanning = root;
  storage.summary = null;
  storage.mode = 'browse';
  renderStorage();
  renderDetails();
  storage.timer = setInterval(async () => {
    const p = await invoke('storage_progress').catch(() => null);
    const el = $('#st-progress');
    if (p && el) el.textContent = p.current || t('st.filesCount', { files: p.files.toLocaleString(), size: fmtSize(p.bytes) || '0 B' });
  }, 400);
  try {
    storage.summary = await invoke('storage_scan', { root });
    storage.top = await invoke('storage_top_files', { root, limit: 40 });
    storage.scanning = null;
    await loadStorageFolder(storage.summary.root);
  } catch (e) {
    toast(t('st.scanFailed', { error: e }), 'error');
  } finally {
    clearInterval(storage.timer);
    storage.scanning = null;
    await refreshDrives();
    if (state.view === 'storage') { renderStorage(); renderDetails(); }
  }
}

async function loadStorageFolder(path) {
  storage.entries = await invoke('storage_children', { path });
  storage.path = path;
  if (!storage.query) storage.mode = 'browse';
  renderStorage();
  $('#st-list').scrollTop = 0;
}

// --- Path actions: Explorer, clipboard, go to path, right-click menu ---

const revealPath = (path) => invoke('open_path', { path }).catch((e) => toast(String(e), 'error'));

/** Shows a registry key's values and subkeys inside the app, so checking a leftover never has to
 *  launch Registry Editor (which some security products stop other programs from opening). The
 *  highlighted value is the one a leftover points at. */
async function showRegistryKey(path, highlight = null) {
  let view;
  try {
    view = await invoke('view_registry_key', { key: path });
  } catch (e) {
    toast(String(e), 'error');
    return;
  }
  const valueRow = (v) => {
    const name = v.name ? esc(v.name) : `<em>${esc(t('reg.default'))}</em>`;
    const on = highlight && v.name === highlight ? ' class="hl"' : '';
    return `<tr${on}><td class="rk-name">${name}</td><td class="rk-type">${esc(v.type)}</td><td class="rk-data"><bdi>${esc(v.data)}</bdi></td></tr>`;
  };
  const body = !view.exists
    ? `<p>${esc(t('reg.gone'))}</p>`
    : `${view.values.length ? `<table class="rk-table">
        <thead><tr><th>${esc(t('reg.col.name'))}</th><th>${esc(t('reg.col.type'))}</th><th>${esc(t('reg.col.data'))}</th></tr></thead>
        <tbody>${view.values.map(valueRow).join('')}</tbody></table>` : `<p>${esc(t('reg.empty'))}</p>`}
      ${view.subkeys.length ? `<p class="rk-sub">${esc(t('reg.subkeys'))} ${view.subkeys.map((s) => `<code>${esc(s)}</code>`).join(' ')}</p>` : ''}`;
  await dialog({
    title: t('reg.title'),
    subtitle: path,
    body,
    actions: [{ label: t('reg.copyPath'), cls: 'ghost', value: 'copy' }, { label: t('reg.openEditor'), cls: 'ghost', value: 'regedit' }, { label: t('dlg.close'), cls: 'primary' }],
    focus: 2,
  }).then((r) => {
    if (r.value === 'copy') copyPath(path);
    if (r.value === 'regedit') invoke('open_registry_key', { key: path }).catch((e) => toast(String(e), 'error'));
  });
}

async function copyPath(path) {
  try {
    await navigator.clipboard.writeText(path);
    toast(t('ctx.copyDone'));
  } catch {
    toast(path); // clipboard blocked: at least show it so it can be selected
  }
}

/** Replaces the breadcrumb with a path box; Enter jumps to that folder (in any scanned drive). */
function promptGoTo() {
  const crumbs = $('#st-head .crumbs');
  if (!crumbs) return;
  crumbs.innerHTML = `<input class="st-goto" id="st-goto-input" spellcheck="false" placeholder="${esc(t('st.goto.placeholder'))}" value="${esc(storage.path || '')}">`;
  const input = $('#st-goto-input');
  input.focus();
  input.select();
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); renderStorage(); }
    if (e.key !== 'Enter') return;
    const raw = input.value.trim().replace(/^"|"$/g, '').replace(/\//g, '\\');
    if (!/^[a-z]:/i.test(raw)) return toast(t('st.goto.error'), 'error');
    const path = raw.length === 2 ? `${raw}\\` : raw;
    try {
      await browseTo(path);
    } catch {
      // A file, or something the scan doesn't know: open its folder instead if possible.
      const parent = path.slice(0, path.lastIndexOf('\\')) || path;
      try { await browseTo(parent.length === 2 ? `${parent}\\` : parent); } catch (err) {
        toast(`${err}`.includes('Scan') || `${err}`.includes('null') ? t('st.scanFirst') : String(err), 'error');
      }
    }
  });
}

let ctxEl = null;
function closeContextMenu() {
  ctxEl?.remove();
  ctxEl = null;
}

/** Right-click menu for a file or folder row. */
function openContextMenu(x, y, entry) {
  closeContextMenu();
  const isDir = entry.kind === 'dir';
  const items = [
    isDir ? ['browse', t('ctx.open'), ICON_FOLDER] : ['reveal', t('ctx.revealFile'), ICON_FOLDER],
    isDir ? ['reveal', t('ctx.revealDir'), ICON_FOLDER] : null,
    ['copy', t('ctx.copy'), '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>'],
    ['sep'],
    ['unlock', t('ctx.unlock'), ICON_UNLOCK],
    ['recycle', t('ctx.recycle'), ICON_TRASH, 'danger'],
    ['force', t('ctx.force'), ICON_BOLT, 'danger'],
  ].filter(Boolean);
  ctxEl = document.createElement('div');
  ctxEl.className = 'ctx';
  ctxEl.innerHTML = `<div class="ctx-title" title="${esc(entry.path)}"><bdi>${esc(entry.path)}</bdi></div>` + items.map(([act, label, icon, cls]) => act === 'sep'
    ? '<div class="ctx-sep"></div>'
    : `<button class="ctx-item ${cls || ''}" data-ctx="${act}">${icon}<span>${label}</span></button>`).join('');
  document.body.appendChild(ctxEl);
  const r = ctxEl.getBoundingClientRect();
  ctxEl.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  ctxEl.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  ctxEl.addEventListener('click', (e) => {
    const act = e.target.closest('[data-ctx]')?.dataset.ctx;
    if (!act) return;
    closeContextMenu();
    if (act === 'browse') (storage.mode === 'browse' ? loadStorageFolder(entry.path) : browseTo(entry.path)).catch((err) => toast(String(err), 'error'));
    if (act === 'reveal') revealPath(entry.path);
    if (act === 'copy') copyPath(entry.path);
    if (act === 'recycle') recycleStorageEntry(entry);
    if (act === 'unlock') unlockStorageEntry(entry);
    if (act === 'force') forceDeleteStorageEntry(entry);
  });
}

/** Jumps from a search hit or a "largest folders" row to that folder's contents. */
async function browseTo(path) {
  const root = path.slice(0, 3);
  if (!storage.summary || storage.summary.root.toLowerCase() !== root.toLowerCase()) {
    const summary = await invoke('storage_summary', { root });
    if (!summary) throw new Error('Scan that drive first.');
    storage.summary = summary;
    storage.top = await invoke('storage_top_files', { root, limit: 40 }).catch(() => []);
    renderDetails();
  }
  storage.query = '';
  $('#st-q').value = '';
  storage.mode = 'browse';
  await loadStorageFolder(path);
}

async function showLargestFolders() {
  if (!storage.summary) return;
  storage.query = '';
  $('#st-q').value = '';
  storage.mode = 'largest';
  storage.results = { items: await invoke('storage_largest_folders', { root: storage.summary.root, limit: 300 }) };
  renderStorage();
  $('#st-list').scrollTop = 0;
}

/** Everything-style search across every scanned drive (debounced; stale answers are dropped). */
async function runStorageSearch() {
  const q = storage.query.trim();
  if (!q) {
    storage.mode = 'browse';
    storage.results = null;
    renderStorage();
    return;
  }
  storage.mode = 'search';
  const seq = ++storage.searchSeq;
  const result = await invoke('storage_search', { query: q, kind: storage.kind, root: null, limit: 500 }).catch((e) => {
    toast(String(e), 'error');
    return null;
  });
  if (seq !== storage.searchSeq) return;
  storage.results = result;
  renderStorage();
  $('#st-list').scrollTop = 0;
}

async function recycleStorageEntry(e) {
  const r = await dialog({
    title: t('del.recycle.title', { name: e.name }),
    body: t('del.recycle.body', { path: esc(e.path), size: fmtSize(e.sizeBytes) }),
    actions: [{ label: t('dlg.cancel') }, { label: t('del.recycle.go'), cls: 'danger', value: 'go' }],
  });
  if (r.value !== 'go') return;
  showProgress(t('del.recycle.progress'), e.path);
  try {
    const freed = await invoke('storage_recycle', { path: e.path });
    hideProgress();
    toast(t('del.recycle.done', { name: e.name, size: fmtSize(freed) }), 'success');
    await refreshAfterStorageDelete(freed);
  } catch (err) {
    hideProgress();
    // Usually something has it open, or its permissions don't allow it: offer the stronger way.
    const again = await dialog({
      title: t('del.recycle.failed', { name: e.name }),
      body: t('del.recycle.failed.body', { error: esc(String(err)) }),
      actions: [{ label: t('dlg.cancel') }, { label: t('del.force.go'), cls: 'danger', value: 'force' }],
    });
    if (again.value === 'force') forceDeleteStorageEntry(e);
  }
}

/** Updates the list, totals and largest files after something was deleted. */
async function refreshAfterStorageDelete(freed) {
  if (!storage.summary) return; // e.g. started from File Explorer's menu: no drive is open
  storage.summary.totalBytes -= freed;
  if (storage.mode === 'search') await runStorageSearch();
  else if (storage.mode === 'largest') await showLargestFolders();
  else await loadStorageFolder(storage.path);
  if (storage.summary) storage.top = await invoke('storage_top_files', { root: storage.summary.root, limit: 40 });
  renderDetails();
}

const LOCKER_KIND = { app: '', service: 'unlock.kind.service', explorer: 'unlock.kind.explorer', critical: 'unlock.kind.critical' };

function lockerList(lockers) {
  return `<ul class="lockers">${lockers.map((l) => `<li><strong>${esc(l.name || t('unlock.process', { pid: l.pid }))}</strong>
    <small>${esc(t('unlock.pid', { pid: l.pid }))}${LOCKER_KIND[l.kind] ? ` · ${esc(t(LOCKER_KIND[l.kind]))}` : ''}</small></li>`).join('')}</ul>`;
}

/** Shows which programs have a file or folder open, and closes them on request (like IObit Unlocker). */
async function unlockStorageEntry(e) {
  showProgress(t('unlock.checking'), e.path);
  let lockers;
  try {
    lockers = await invoke('storage_lockers', { path: e.path });
  } catch (err) {
    hideProgress();
    toast(String(err), 'error');
    return;
  }
  hideProgress();
  const closable = lockers.filter((l) => l.kind !== 'critical');
  // Unlock only: nothing is deleted here. Deleting is a separate choice (Force delete…).
  if (!closable.length) {
    await dialog({
      title: t(lockers.length ? 'unlock.onlyWindows' : 'unlock.alreadyFree', { name: e.name }),
      body: t(lockers.length ? 'unlock.onlyWindows.body' : 'unlock.alreadyFree.body', { path: esc(e.path), list: lockers.length ? lockerList(lockers) : '' }),
      actions: [{ label: t('dlg.ok'), cls: 'primary' }],
    });
    return;
  }
  const r = await dialog({
    title: t(closable.length === 1 ? 'unlock.usingOne' : 'unlock.usingMany', { count: closable.length, name: e.name }),
    body: t('unlock.body', { path: esc(e.path), list: lockerList(lockers) }),
    actions: [{ label: t('dlg.cancel') }, { label: t('unlock.go'), cls: 'primary', value: 'go' }],
  });
  if (r.value !== 'go') return;
  showProgress(t('unlock.closing'), closable.map((l) => l.name).join(', '));
  try {
    const closed = await invoke('storage_unlock', { path: e.path });
    hideProgress();
    toast(closed.length ? t('unlock.done', { name: e.name, names: closed.join(', ') }) : t('unlock.doneFree', { name: e.name }), 'success');
  } catch (err) {
    hideProgress();
    toast(String(err), 'error');
  }
}

/** Permanently deletes a file or folder: unlocks it, ignores permissions and read-only flags, and
 *  leaves what Windows keeps in use for the next restart. */
async function forceDeleteStorageEntry(e, known = null) {
  let lockers = known;
  if (!lockers) {
    showProgress(t('unlock.checking'), e.path);
    lockers = await invoke('storage_lockers', { path: e.path }).catch(() => []);
    hideProgress();
  }
  const closable = lockers.filter((l) => l.kind !== 'critical');
  const r = await dialog({
    title: t('del.force.title', { name: e.name }),
    body: t('del.force.body', {
      path: esc(e.path),
      size: fmtSize(e.sizeBytes),
      closers: closable.length ? t('del.force.closers') + lockerList(closable) : '',
    }),
    actions: [{ label: t('dlg.cancel') }, { label: t('del.force.confirm'), cls: 'danger', value: 'go' }],
    focus: 0, // can't be undone: Enter must not delete
  });
  if (r.value !== 'go') return;
  showProgress(t('del.force.progress'), e.path);
  try {
    const res = await invoke('storage_force_delete', { path: e.path });
    hideProgress();
    const closed = res.closed || [];
    if (!res.pending && !res.failed.length) {
      toast(t('del.force.done', {
        name: e.name,
        size: fmtSize(res.deletedBytes),
        closed: closed.length ? t('del.force.closed', { names: closed.join(', ') }) : '',
      }), 'success');
    } else {
      await dialog({
        title: t(res.failed.length ? 'del.force.partial' : 'del.force.pendingTitle', { name: e.name }),
        body: `<p>${esc(t('del.force.now', { size: fmtSize(res.deletedBytes) }))}</p>
          ${res.pending ? `<p>${esc(tn('del.force.pending', res.pending))}</p>` : ''}
          ${res.failed.length ? `<p>${esc(tn('del.force.someFailed', res.failed.length))}${state.elevated ? '' : esc(t('del.force.someFailed.admin'))}:</p>
            <div class="pre">${res.failed.slice(0, 20).map(esc).join('\n')}${res.failed.length > 20 ? '\n…' : ''}</div>` : ''}`,
        actions: [{ label: t('dlg.ok'), cls: 'primary' }],
      });
    }
    await refreshAfterStorageDelete(res.deletedBytes);
  } catch (err) {
    hideProgress();
    toast(String(err), 'error');
  }
}

function renderStorageDetails(el) {
  el.className = 'details';
  if (!storage.summary || !storage.top.length) {
    el.innerHTML = `<div class="d-section">${esc(t('st.largestFiles'))}</div><p class="muted" style="margin:0">${
      storage.scanning || storage.autoScan ? esc(t('st.largestFiles.scanning')) : esc(t('st.largestFiles.hint'))}</p>`;
    return;
  }
  el.innerHTML = `<div class="d-section">${esc(t('st.largestFilesOn', { drive: storage.summary.root.replace('\\', '') }))}</div>
    <div class="usage">${storage.top.map((f, i) => `
      <a class="usage-row" data-top="${i}" title="${esc(f.path)}">
        <span class="st-ico">${ICON_FILE}</span>
        <span class="usage-path"><bdi>${esc(shortPath(f.path))}</bdi></span>
        <span class="usage-size">${fmtSize(f.sizeBytes)}</span>
      </a>`).join('')}</div>
    <p class="muted" style="font-size:11.5px">${esc(t('st.largestFiles.click'))}</p>`;
}
// ---------------------------------------------------------------------------------------------
// Updates (GitHub releases)

const REPO = 'Puirkle/PuirkleUninstaller';

/** True if version `a` ("1.2.10") is newer than `b`. */
function isNewer(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

async function checkForUpdates(manual = false) {
  const btn = $('#btn-check-update');
  if (manual) { btn.disabled = true; btn.textContent = t('upd.checking'); }
  try {
    if (!state.version) state.version = await window.__TAURI__.app.getVersion();
    $('#version').textContent = `v${state.version}`;
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } });
    if (r.status === 404) {
      if (manual) toast(t('upd.noReleases'));
      return;
    }
    if (!r.ok) throw new Error(t('upd.github', { status: r.status }));
    const rel = await r.json();
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    if (latest && isNewer(latest, state.version)) {
      const asset = (rel.assets || []).find((a) => /-setup\.exe$/i.test(a.name));
      state.update = { version: latest, page: rel.html_url, url: asset?.browser_download_url || null, notes: rel.body || '' };
      renderUpdate();
      if (manual) showUpdateDialog();
    } else if (manual) {
      toast(t('upd.upToDate', { version: state.version }), 'success');
    }
  } catch (e) {
    if (manual) toast(t('upd.checkFailed', { error: e.message || e }), 'error');
  } finally {
    if (manual) { btn.disabled = false; btn.textContent = t('upd.check'); }
  }
}

function renderUpdate() {
  const el = $('#update');
  if (!state.update) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `<strong>${esc(t('upd.available'))}</strong>${esc(t('upd.available.body', { version: state.update.version, current: state.version }))}
    <button class="btn primary small" id="btn-update">${esc(t('upd.see'))}</button>`;
}

async function showUpdateDialog() {
  const u = state.update;
  if (!u) return;
  const notes = u.notes.trim() ? `<div class="pre update-notes">${esc(u.notes.trim().slice(0, 2500))}</div>` : '';
  const actions = [{ label: t('upd.later') }, { label: t('upd.whatsNew'), value: 'page' }];
  if (u.url) actions.push({ label: t('upd.now'), cls: 'primary', value: 'install' });
  const r = await dialog({
    title: t('upd.title', { version: u.version }),
    subtitle: t('upd.subtitle', { version: state.version }),
    body: `${notes}<p style="margin-top:10px">${esc(t(u.url ? 'upd.download' : 'upd.page'))}</p>`,
    actions,
  });
  if (r.value === 'page') invoke('open_url', { url: u.page }).catch((e) => toast(String(e), 'error'));
  if (r.value === 'install') {
    showProgress(t('upd.downloading', { version: u.version }), t('upd.downloading.body'));
    try {
      await invoke('install_update', { url: u.url });
    } catch (e) {
      hideProgress();
      toast(String(e), 'error');
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Events

function moveSelection(delta) {
  const list = visiblePrograms();
  if (!list.length) return;
  const i = list.findIndex((p) => p.id === state.selectedId);
  const next = list[Math.max(0, Math.min(list.length - 1, i < 0 ? 0 : i + delta))];
  select(next.id, true);
}

function bindEvents() {
  $('#nav').addEventListener('click', (e) => {
    const b = e.target.closest('.nav-item');
    if (!b) return;
    $$('.nav-item').forEach((n) => n.classList.toggle('active', n === b));
    state.view = b.dataset.view;
    state.sort = { ...(VIEW_SORT[state.view] || { key: 'name', dir: 1 }) };
    renderList();
    applyViewMode();
  });

  $('#storage').addEventListener('click', (e) => {
    const fail = (err) => toast(String(err), 'error');
    const drive = e.target.closest('[data-drive]');
    if (drive && !storage.scanning) {
      storage.query = '';
      $('#st-q').value = '';
      return openDrive(drive.dataset.drive, false).catch(fail);
    }
    if (e.target.closest('#st-stop')) {
      e.target.closest('#st-stop').disabled = true;
      return invoke('storage_cancel');
    }
    if (e.target.closest('#st-rescan') && storage.summary) return openDrive(storage.summary.root, true).catch(fail);
    if (e.target.closest('#st-open-here') && storage.path) return revealPath(storage.path);
    if (e.target.closest('#st-copy-here') && storage.path) return copyPath(storage.path);
    if (e.target.closest('#st-goto')) return promptGoTo();
    if (e.target.closest('#st-largest')) return showLargestFolders().catch(fail);
    const kind = e.target.closest('#st-kind [data-kind]');
    if (kind) {
      storage.kind = kind.dataset.kind;
      $$('#st-kind button').forEach((b) => b.classList.toggle('on', b === kind));
      if (storage.query.trim()) runStorageSearch();
      return;
    }
    const crumb = e.target.closest('button.crumb');
    if (crumb) {
      storage.mode = 'browse';
      return loadStorageFolder(crumb.dataset.path).catch(fail);
    }
    const act = e.target.closest('[data-st]');
    if (act) {
      const entry = storageRows()[Number(act.dataset.i)];
      if (act.dataset.st === 'open') invoke('open_path', { path: entry.path }).catch(fail);
      if (act.dataset.st === 'recycle') recycleStorageEntry(entry);
      return;
    }
    const row = e.target.closest('.st-row.dir');
    if (!row) return;
    const entry = storageRows()[Number(row.dataset.i)];
    // In search results and "largest folders", a folder opens in the normal folder view.
    (storage.mode === 'browse' ? loadStorageFolder(entry.path) : browseTo(entry.path)).catch(fail);
  });

  // Right-click a row (or a largest file on the right) for open / show / copy / delete.
  $('#storage').addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.st-row');
    if (!row) return;
    const entry = storageRows()[Number(row.dataset.i)];
    if (!entry || entry.kind === 'other') return;
    e.preventDefault();
    openContextMenu(e.clientX, e.clientY, entry);
  });
  $('#details').addEventListener('contextmenu', (e) => {
    const top = e.target.closest('[data-top]');
    if (!top || state.view !== 'storage') return;
    e.preventDefault();
    openContextMenu(e.clientX, e.clientY, storage.top[Number(top.dataset.top)]);
  });
  document.addEventListener('click', (e) => { if (ctxEl && !ctxEl.contains(e.target)) closeContextMenu(); });
  document.addEventListener('scroll', closeContextMenu, true);
  window.addEventListener('blur', closeContextMenu);

  let storageSearchTimer;
  $('#st-q').addEventListener('input', (e) => {
    clearTimeout(storageSearchTimer);
    storage.query = e.target.value;
    storageSearchTimer = setTimeout(runStorageSearch, 150);
  });

  $('#list-head').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sort]');
    if (!b) return;
    const key = b.dataset.sort;
    state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: key === 'size' || key === 'date' ? -1 : 1 };
    renderList();
  });

  const rows = $('#rows');
  rows.addEventListener('click', (e) => {
    const r = e.target.closest('.row');
    if (r) select(r.dataset.id);
  });
  rows.addEventListener('dblclick', (e) => {
    const r = e.target.closest('.row');
    const p = r && state.programs.find((x) => x.id === r.dataset.id);
    if (p) uninstall(p);
  });

  let searchTimer;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.search = e.target.value; renderList(); }, 80);
  });

  $('#details').addEventListener('click', (e) => {
    const top = e.target.closest('[data-top]');
    if (top && state.view === 'storage') {
      invoke('open_path', { path: storage.top[Number(top.dataset.top)].path }).catch((err) => toast(String(err), 'error'));
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    const p = selected();
    if (!act || !p) return;
    if (act === 'uninstall') uninstall(p);
    if (act === 'force') forceRemove(p);
    if (act === 'open-folder') invoke('open_path', { path: p.installLocation }).catch((err) => toast(String(err), 'error'));
    if (act === 'open-path') {
      const path = e.target.closest('[data-path]').dataset.path;
      invoke('open_path', { path }).catch((err) => toast(String(err), 'error'));
    }
    if (act === 'open-reg') showRegistryKey(p.registryKey);
  });

  $('#btn-refresh').addEventListener('click', () => {
    if (state.busy) return;
    state.footprints.clear();
    loadPrograms();
  });
  $('#btn-backups').addEventListener('click', () => { if (!state.busy) showBackups(); });
  $('#hide-components').addEventListener('change', (e) => {
    state.hideComponents = e.target.checked;
    try { localStorage.setItem('hideComponents', e.target.checked ? '1' : '0'); } catch { /* not persisted */ }
    renderCounts();
    renderList();
  });

  for (const [id, key] of [['#filter-drive', 'drive'], ['#filter-user', 'user']]) {
    $(id).addEventListener('change', (e) => {
      state.filter[key] = e.target.value;
      e.target.classList.toggle('active', !!e.target.value);
      renderCounts();
      renderList();
    });
  }

  $('#explorer-menu').addEventListener('change', async (e) => {
    const on = e.target.checked;
    try {
      await invoke('set_explorer_menu', { enabled: on });
      toast(t(on ? 'toast.explorerMenuOn' : 'toast.explorerMenuOff'), 'success');
    } catch (err) {
      e.target.checked = !on;
      toast(String(err), 'error');
    }
  });
  $('#allusers').addEventListener('change', (e) => {
    if (state.busy) { e.target.checked = state.allUsers; return; }
    if (e.target.checked && !state.elevated) {
      toast(t('toast.needsAdmin'), 'error');
      e.target.checked = false;
      return;
    }
    state.allUsers = e.target.checked;
    state.footprints.clear();
    loadPrograms();
  });

  $('#btn-check-update').addEventListener('click', () => checkForUpdates(true));
  $('#update').addEventListener('click', (e) => {
    if (e.target.id === 'btn-update') showUpdateDialog();
  });
  $('#admin').addEventListener('click', (e) => {
    if (e.target.id === 'btn-elevate') invoke('relaunch_as_admin').catch((err) => toast(String(err), 'error'));
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ctxEl) {
      closeContextMenu();
      return;
    }
    const modalOpen = !$('#overlay').hidden;
    if (e.key === 'Escape' && modalOpen && modalResolve && modalCancelValue !== undefined && !$('#overlay .progress')) {
      closeModal(modalCancelValue);
      return;
    }
    if (modalOpen) return;
    if (state.view === 'storage') {
      // Backspace goes up one folder; the program-list shortcuts don't apply here.
      if ((e.ctrlKey && e.key.toLowerCase() === 'f') || (e.key === '/' && document.activeElement !== $('#st-q'))) {
        e.preventDefault();
        $('#st-q').focus();
        $('#st-q').select();
        return;
      }
      if (e.key === 'Escape' && document.activeElement === $('#st-q')) {
        $('#st-q').value = '';
        storage.query = '';
        runStorageSearch();
        return;
      }
      if (document.activeElement === $('#st-q')) return;
      if (e.key === 'Backspace' && storage.mode === 'browse' && storage.summary && storage.path !== storage.summary.root) {
        const up = storage.path.slice(0, storage.path.lastIndexOf('\\')) || storage.summary.root;
        loadStorageFolder(up.length < storage.summary.root.length ? storage.summary.root : up).catch(() => {});
      }
      return;
    }
    if ((e.ctrlKey && e.key.toLowerCase() === 'f') || (e.key === '/' && document.activeElement !== $('#search'))) {
      e.preventDefault();
      $('#search').focus();
      $('#search').select();
    } else if (e.key === 'F5') {
      e.preventDefault();
      if (!state.busy) loadPrograms();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      moveSelection(e.key === 'ArrowDown' ? 1 : -1);
    } else if ((e.key === 'Delete' || e.key === 'Enter') && document.activeElement !== $('#search')) {
      const p = selected();
      if (p) { e.preventDefault(); e.shiftKey ? forceRemove(p) : uninstall(p); }
    } else if (e.key === 'Escape' && document.activeElement === $('#search')) {
      $('#search').value = '';
      state.search = '';
      renderList();
      $('#rows').focus();
    }
  });

  // Block the webview's own context menu and reload shortcut; this is a desktop tool.
  document.addEventListener('contextmenu', (e) => {
    if (!e.target.closest('input, .pre, dd, h2')) e.preventDefault();
  });
}

async function init() {
  // Language first: everything below renders text, and the backend answers in the same language.
  setLang(detectLang());
  applyStaticText();
  invoke('set_language', { code: lang }).catch(() => { /* older backend: English only */ });
  const langSel = $('#lang-select');
  langSel.innerHTML = LANGUAGES.map((l) => `<option value="${esc(l.code)}">${esc(l.label)}</option>`).join('');
  langSel.value = lang;
  langSel.addEventListener('change', () => {
    setLang(langSel.value);
    invoke('set_language', { code: lang }).catch(() => {});
    applyStaticText();
    renderAdmin();
    renderUpdate();
    renderFilters();
    renderAll();
    if (state.view === 'storage') renderStorage();
    // Backend text (leftover reasons, error messages) is only rebuilt by a reload of the lists.
    loadPrograms();
  });

  try { state.hideComponents = localStorage.getItem('hideComponents') !== '0'; } catch { /* default: hide */ }
  $('#hide-components').checked = state.hideComponents;
  bindEvents();
  renderDetails();
  try { state.elevated = await invoke('is_elevated'); } catch { state.elevated = false; }
  try { state.safeMode = await invoke('in_safe_mode'); } catch { state.safeMode = false; }
  renderAdmin();
  $('#explorer-menu').checked = await invoke('explorer_menu_enabled').catch(() => false);
  // Started from "Unlock with PuirkleUninstaller" in File Explorer: go straight to that, and skip
  // reading every drive (the user came for one file).
  const target = await invoke('unlock_target').catch(() => null);
  if (target) {
    unlockStorageEntry(target);
  } else {
    setTimeout(() => checkForUpdates(false), 2500); // quietly, once the list is on screen
    // Read every drive's file table alongside the program scan: program sizes and the Storage
    // view come from it.
    autoScanDrives();
  }
  await loadPrograms();
}

init();
