import { api, getCreds, setCreds } from './api.js?v=28';
import { USER_PRESET, GROUP_PRESET } from './wc-entry.js?v=28';
import './wc-login.js?v=28';
import './wc-grid.js?v=28';
import './wc-list.js?v=28';
import './wc-entry.js?v=28';
import './wc-group.js?v=28';
import './wc-memberof.js?v=28';

const $ = (id) => document.getElementById(id);
const login = $('login'), main = $('app'), who = $('who'),
      grid = $('grid'), users = $('users'), groups = $('groups'), tabs = $('tabs'), addTab = $('add-tab'), layout = document.querySelector('.layout'),
      dlgEntry = $('dlg-entry'), dlgCreate = $('dlg-create'),
      dlgPassword = $('dlg-password'), dlgMove = $('dlg-move'), dlgBlock = $('dlg-block'),
      entry = $('entry'), group = $('group'), memberof = $('memberof'), centry = $('centry'),
      upd = $('upd'), updPanel = $('update'); // «Обновление»: уведомление и панель

let me = null;        // WhoAmI после успешного входа
let gridInit = false; // грид и список пользователей получают base_dn один раз
let pwTarget = null;
let pendingHash = null; // адрес, запрошенный до входа
let lastView = '/tree'; // вкладка, к которой возвращаться после закрытия диалога

// системные учётные записи Samba: удаление, блокировка, переименование и смена пароля запрещены
const SYSTEM = /^cn=(administrator|guest|krbtgt),/i;

// ---------- маршруты: #/login • #/ • #/dn=… • #/create?parent=… • #/password?dn=… ----------

function applyRoute() {
  let raw = location.hash.slice(1) || '/';
  if (!raw.startsWith('/')) raw = '/' + raw; // совместимость: '#dn=…' → '#/dn=…'
  const qi = raw.indexOf('?');
  const path = qi === -1 ? raw : raw.slice(0, qi);
  const q = new URLSearchParams(qi === -1 ? '' : raw.slice(qi + 1));

  // не авторизован — только логин; запрошенный адрес восстановим после входа
  if (!getCreds()) {
    showLogin();
    if (path !== '/login') {
      pendingHash = location.hash;
      location.replace('#/login');
    }
    return;
  }
  // авторизован — с логина уходим на грид
  if (path === '/login') {
    location.replace('#/');
    showMain();
    return;
  }
  showMain();
  if (path === '/' || path === '/tree' || path === '/users' || path === '/groups' || path === '/update' || path.startsWith('/b=')) {
    lastView = path === '/' ? '/tree' : path;
    showView(lastView);
  }

  if (path.startsWith('/dn=')) {
    const dn = decodeURIComponent(path.slice(4));
    if (!dn) return;
    if (entry._dn !== dn) {
      entry.dn = dn;
      group.currentDn = dn;
      memberof.currentDn = dn;
      clearStatus(dlgEntry); // «✓ сохранено» от предыдущей записи не переносится
    }
    // системные учётные записи Samba переименовывает и перемещает без возражений — блокируем, чтобы не сломать домен
    const sys = SYSTEM.test(dn);
    $('entry-move').disabled = sys;
    $('entry-move').title = sys ? 'Системная учётная запись: переименование и перемещение запрещены' : 'Переименовать или переместить запись';
    if (!dlgEntry.open) dlgEntry.showModal();
    return;
  }
  if (path === '/create') {
    // preset=user: форма с готовыми строками атрибутов AD-пользователя (из «+ Пользователь»)
    const preset = q.get('preset');
    centry.openCreate(q.get('parent') || me.base_dn,
      preset === 'user' ? { ...USER_PRESET, upnSuffix: q.get('upn') || '' } : preset === 'group' ? GROUP_PRESET : null);
    if (!dlgCreate.open) dlgCreate.showModal();
    return;
  }
  if (path === '/password') {
    pwTarget = q.get('dn');
    $('pw-dn').textContent = pwTarget || '';
    $('newpw').value = '';
    const st = $('pw-status');
    st.className = 'pw-status';
    st.textContent = '';
    if (!dlgPassword.open) dlgPassword.showModal();
    return;
  }
  // '/' и '/tree' — без модалок
  [dlgEntry, dlgCreate, dlgPassword, dlgMove].forEach((d) => { if (d.open) d.close(); });
}

// ✕/Esc закрывают модалку нативно — синхронизируем адрес
[dlgEntry, dlgCreate, dlgPassword].forEach((d) => d.addEventListener('close', () => {
  const h = location.hash;
  if (h.startsWith('#/dn=') || h.startsWith('#/create') || h.startsWith('#/password')) {
    history.replaceState(null, '', '#' + lastView); // без location.replace: он создаёт отложенную навигацию → гонки
  }
}));

// статусы в подвале модалок («✓ сохранено», «✖ …») живут один показ: при закрытии — стираются
const clearStatus = (d) => d.querySelectorAll('.pw-status').forEach((s) => { s.className = 'pw-status'; s.textContent = ''; });
for (const d of document.querySelectorAll('dialog')) d.addEventListener('close', () => clearStatus(d));

// ---------- экраны ----------

function showLogin() {
  login.hidden = false;
  main.hidden = true;
}

function showMain() {
  main.hidden = false;
  login.hidden = true;
  $('who').textContent = me.dn;
  $('who').title = me.dn;
  if (!gridInit) {
    renderTabs(); // пользовательские блоки меню (их списки получают base_dn внутри)
    users.baseDn = groups.baseDn = me.base_dn;
    grid.baseDn = me.base_dn;
    gridInit = true;
  }
  if (!sessionStorage.getItem('ldap_upd')) { sessionStorage.setItem('ldap_upd', '1'); updateCheck(false); } // проверка обновления — раз за заход
}

// виды (адрес → что показано): /tree — дерево каталога, /users — все пользователи, /groups — все группы, /update — обновление программы, /b=имя — пользовательский блок
function showView(path) {
  const el = path === '/tree' ? grid : path === '/users' ? users : path === '/groups' ? groups : path === '/update' ? updPanel
    : customLists().find((l) => l.dataset.name === decodeURIComponent(path.slice(3))) || grid;
  for (const x of [users, groups, grid, updPanel, ...customLists()]) x.hidden = x !== el;
  const href = '#' + (el === grid ? '/tree' : path);
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === href));
}

// показать запись там, где она видна: пользователь — в списке пользователей, группа — в списке групп, остальное — в дереве
async function revealEntry(dn, loaded) {
  await Promise.all(loaded || [users.load(), groups.load()]);
  if (users.has(dn)) { showView('/users'); users.reveal(dn); }
  else if (groups.has(dn)) { showView('/groups'); groups.reveal(dn); }
  else { showView('/tree'); grid.reveal(dn); }
}

// ---------- вход/выход ----------

login.addEventListener('wc-login', async (e) => {
  setCreds(e.detail);
  try {
    me = await api('/api/whoami');
  } catch (err) {
    setCreds(null);
    login.setError(err.message);
    return;
  }
  login.setError('');
  gridInit = false;
  if (pendingHash) {
    const h = pendingHash;
    pendingHash = null;
    location.hash = h;
  } else {
    location.hash = '#/';
  }
  applyRoute();
});

$('logout').onclick = () => {
  setCreds(null);
  sessionStorage.removeItem('ldap_upd'); // следующий вход в этой вкладке снова проверит обновление
  me = null;
  gridInit = false;
  location.replace('#/login');
  location.reload(); // сброс состояния грида
};

// ---------- действия ----------

// клик по записи (дерево или любой список) — диалог записи; события составные, доходят до document
document.addEventListener('wc-edit', (e) => { location.hash = '#/dn=' + encodeURIComponent(e.detail.dn); });

// «+ Пользователь» / «+ Группа» — форма создания с пресетом; в дереве — пустая форма
document.addEventListener('wc-add', (e) => {
  const d = e.detail;
  location.hash = '#/create?parent=' + encodeURIComponent(d.parent)
    + (d.preset ? '&preset=' + d.preset + (d.preset === 'user' ? '&upn=' + encodeURIComponent(d.upnSuffix) : '') : '');
});

// «Изменить пароль» из контекстного меню дерева и «Пароль…» из карточки записи
const openPassword = (dn) => { location.hash = '#/password?dn=' + encodeURIComponent(dn); };
document.addEventListener('wc-password', (e) => openPassword(e.detail.dn));
$('entry-pass').onclick = () => openPassword(entry._dn);
// кнопка «Пароль…» — только у пользователей (не у групп и папок) и не у системных учёток
entry.addEventListener('wc-loaded', (e) => {
  const oc = (e.detail.attrs.objectClass || []).map((c) => c.toLowerCase());
  $('entry-pass').hidden = !oc.includes('user') || SYSTEM.test(e.detail.dn);
});

$('entry-save').onclick = async () => {
  const st = $('entry-status');
  st.className = 'pw-status';
  try {
    const r = await entry.save();
    st.className = 'pw-status ok';
    st.textContent = r.message;
  } catch (ex) {
    st.className = 'pw-status bad';
    st.textContent = '✖ ' + ex.message;
  }
};

$('create').onclick = async () => {
  const st = $('cstatus');
  st.className = 'pw-status';
  try {
    await centry.create();
    st.className = 'pw-status ok';
    st.textContent = '✓ создано';
  } catch (ex) {
    st.className = 'pw-status bad';
    st.textContent = '✖ ' + ex.message + (/already exists/i.test(ex.message) ? ' — существующая запись показана' : '');
    if (ex.dn) revealEntry(ex.dn);
  }
};

// переименовать / переместить: одна операция ModifyDN (RDN и/или родительский DN)
$('entry-move').onclick = () => {
  const dn = entry._dn, i = dn.indexOf(',');
  $('move-dn').textContent = dn;
  $('move-rdn').value = dn.slice(0, i);
  $('move-parent').value = dn.slice(i + 1);
  $('move-status').textContent = '';
  if (!dlgMove.open) dlgMove.showModal();
};

$('move-ok').onclick = async () => {
  const st = $('move-status');
  try {
    const r = await api('/api/move', {
      method: 'POST',
      body: JSON.stringify({ dn: entry._dn, newrdn: $('move-rdn').value.trim(), new_parent: $('move-parent').value.trim() || null }),
    });
    dlgMove.close();
    dlgEntry.close();
    // показать запись на новом месте (пользователь — в списке, остальное — в дереве) и перечитать дерево
    document.dispatchEvent(new CustomEvent('wc-changed', { detail: { dn: r.dn, op: 'create' } }));
  } catch (ex) {
    st.className = 'pw-status bad';
    st.textContent = '✖ ' + ex.message; // текст ошибки уже открыт в модальном окне
  }
};

$('pw-save').onclick = async () => {
  const st = $('pw-status');
  try {
    await api(`/api/password?dn=${encodeURIComponent(pwTarget)}`, {
      method: 'PUT',
      body: JSON.stringify({ password: $('newpw').value }),
    });
    st.className = 'pw-status ok';
    st.textContent = '✓ пароль установлен';
    setTimeout(() => dlgPassword.close(), 400);
  } catch (ex) {
    st.className = 'pw-status bad';
    st.textContent = '✖ ' + ex.message;
  }
};

// обновить грид после изменений; при удалении — закрыть диалоги и очистить панели
document.addEventListener('wc-changed', (e) => {
  const { dn, op } = e.detail || {};
  grid.reload(); // дерево перечитывается всегда: созданная, переименованная и перемещённая запись должна быть в нём видна
  const loaded = allLists().map((l) => l.load()); // и все плоские списки
  if (op === 'create') revealEntry(dn, loaded);
  if (dlgCreate.open) dlgCreate.close();
  if (op === 'delete') {
    entry.clear();
    group.currentDn = null;
    memberof.currentDn = null;
    if (dlgEntry.open) dlgEntry.close();
    history.replaceState(null, '', '#' + lastView);
  }
});

// ---------- обновление программы: последний релиз GitHub (CI собирает бинарник на каждый push в main) ----------
let ver = {}, rel = null; // установленная сборка и найденный релиз
// новизна: сборка из CI знает свой коммит (sha) → сравниваем с тегом релиза; docker-сборка без sha → по времени
const updAvail = () => (ver.sha ? !ver.sha.startsWith(rel.tag) : Date.parse(rel.published_at) / 1000 > (ver.built || 0));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function updateCheck(manual) {
  const st = $('upd-st');
  if (manual) st.textContent = 'Проверяю…';
  const [vr, cr] = await Promise.all([fetch('/api/version').catch(() => null), api('/api/update/check', { quiet: true }).catch((e) => e)]);
  ver = vr && vr.ok ? await vr.json() : {};
  if (cr instanceof Error) { st.textContent = cr.status === 403 ? cr.message : 'Не удалось проверить: ' + cr.message; return; }
  rel = cr.release;
  if (!rel || !rel.tag) { st.textContent = 'В репозитории нет релизов'; return; }
  const built = ver.built ? new Date(ver.built * 1000).toLocaleString() : '?';
  if (!updAvail()) {
    st.textContent = `Актуальная версия${ver.sha ? ' (' + ver.sha.slice(0, 7) + ')' : ''} — сборка от ${built}`;
    $('upd-go').hidden = true;
    upd.hidden = true;
    return;
  }
  const html = `Новая версия: <a href="${esc(rel.page)}" target="_blank" rel="noopener">${esc(rel.tag)}</a>${rel.name ? ' — ' + esc(rel.name) : ''}<small>${rel.published_at ? new Date(rel.published_at).toLocaleString() : ''} · установлена сборка от ${built}</small>`;
  st.innerHTML = html;
  $('upd-go').hidden = false;
  upd.querySelector('.t').innerHTML = html;
  upd.hidden = false;
}

async function updateApply() {
  if (!rel || !confirm('Обновить сейчас? Сервис перезапустится на несколько секунд.')) return;
  const st = $('upd-st'), go = [$('upd-go'), $('upd-go2')];
  for (const b of go) b.disabled = true;
  upd.hidden = false;
  upd.querySelector('.t').textContent = 'Обновление… сервис перезапустится';
  st.textContent = 'Скачиваю и устанавливаю…';
  const r = await api('/api/update/apply', { method: 'POST', quiet: true }).catch((e) => e);
  if (r instanceof Error) {
    st.textContent = 'Не получилось: ' + r.message;
    upd.hidden = true;
    for (const b of go) b.disabled = false;
    return;
  }
  // ждём перезапуска: снова отвечает уже другая сборка → перезагрузить страницу
  const built = ver.built, tag = rel.tag, t0 = Date.now();
  const poll = async () => {
    const v = await fetch('/api/version').then((x) => x.json()).catch(() => null);
    if (v && (v.built !== built || (v.sha || '').startsWith(tag))) { location.reload(); return; }
    if (Date.now() - t0 > 240000) { st.textContent = 'Не дождался перезапуска — смотри docker logs service_ldap_manager'; upd.hidden = true; return; }
    setTimeout(poll, 3000);
  };
  setTimeout(poll, 3000);
}

$('upd-chk').onclick = () => updateCheck(true);
$('upd-go').onclick = $('upd-go2').onclick = () => updateApply();
$('upd-x').onclick = () => (upd.hidden = true);

// ✕ закрывает модалку (Esc работает нативно)
document.querySelectorAll('.dlg-x').forEach((b) => {
  b.onclick = () => b.closest('dialog').close();
});

// ---------- пользовательские блоки меню: условие отображения = LDAP-фильтр; хранятся в браузере ----------
const blocks = () => JSON.parse(localStorage.getItem('blocks') || '[]');
const saveBlocks = (b) => localStorage.setItem('blocks', JSON.stringify(b));
const customLists = () => [...layout.querySelectorAll('wc-list.custom')];
const allLists = () => [users, groups, ...customLists()];

function renderTabs() {
  tabs.querySelectorAll('a.custom').forEach((a) => a.remove());
  customLists().forEach((l) => l.remove());
  for (const b of blocks()) {
    const a = document.createElement('a'), t = document.createElement('span'), x = document.createElement('span');
    a.className = 'custom'; a.href = '#/b=' + encodeURIComponent(b.name);
    t.textContent = b.name; x.className = 'x'; x.title = 'Убрать блок'; x.textContent = '✕';
    a.append(t, x);
    a.onclick = (e) => { if (e.target === x) { e.preventDefault(); removeBlock(b.name); } };
    tabs.insertBefore(a, addTab);
    const l = document.createElement('wc-list');
    l.className = 'custom'; l.dataset.name = b.name; l.hidden = true;
    l.setAttribute('filter', b.filter);
    layout.append(l);
    if (me) l.baseDn = me.base_dn;
  }
}

function removeBlock(name) {
  if (!confirm(`Убрать блок «${name}» из меню?`)) return;
  saveBlocks(blocks().filter((b) => b.name !== name));
  renderTabs();
  location.hash = '#/tree';
}

// условие: тип записи + подстрока имени/описания → LDAP-фильтр (спецсимволы экранируются)
const ldpEsc = (s) => s.replace(/[*()\\\0]/g, (c) => '\\' + c.charCodeAt(0).toString(16));
function blockFilter({ type, sub }) {
  const oc = type ? `(objectClass=${type})` : '';
  const n = sub ? `(|${['cn', 'ou', 'name', 'sAMAccountName', 'displayName', 'description'].map((k) => `(${k}=*${ldpEsc(sub)}*)`).join('')})` : '';
  return oc && n ? `(&${oc}${n})` : oc || n || '(objectClass=*)';
}
const blockInput = () => ({ name: $('blk-name').value.trim(), type: $('blk-type').value, sub: $('blk-sub').value.trim() });
const showFilter = () => { $('blk-filter').textContent = blockFilter(blockInput()); };

addTab.onclick = () => { if (!dlgBlock.open) dlgBlock.showModal(); };
[$('blk-type'), $('blk-sub')].forEach((el) => (el.oninput = showFilter));
showFilter();
$('blk-save').onclick = () => {
  const b = blockInput(), st = $('blk-status');
  if (!b.name) { st.className = 'pw-status bad'; st.textContent = '✖ укажите название блока'; return; }
  saveBlocks([...blocks().filter((x) => x.name !== b.name), { name: b.name, filter: blockFilter(b) }]); // то же название → условие заменяется
  renderTabs();
  dlgBlock.close();
  location.hash = '#/b=' + encodeURIComponent(b.name);
};

// ---------- запуск ----------

window.addEventListener('hashchange', applyRoute);

(async () => {
  if (!getCreds()) return applyRoute(); // → #/login
  try {
    me = await api('/api/whoami');
    applyRoute();
  } catch {
    setCreds(null);
    applyRoute();
  }
})();
