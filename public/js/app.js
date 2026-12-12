import { api, getCreds, setCreds, isAd } from './api.js?v=13';
import { USER_PRESET } from './wc-entry.js?v=13';
import './wc-login.js?v=13';
import './wc-grid.js?v=13';
import './wc-users.js?v=13';
import './wc-entry.js?v=13';
import './wc-group.js?v=13';
import './wc-memberof.js?v=13';

const $ = (id) => document.getElementById(id);
const login = $('login'), main = $('app'), who = $('who'),
      grid = $('grid'), users = $('users'), dlgEntry = $('dlg-entry'), dlgCreate = $('dlg-create'),
      dlgPassword = $('dlg-password'), dlgMove = $('dlg-move'),
      entry = $('entry'), group = $('group'), memberof = $('memberof'), centry = $('centry');

let me = null;        // WhoAmI после успешного входа
let gridInit = false; // грид и список пользователей получают base_dn один раз
let pwTarget = null;
let pendingHash = null; // адрес, запрошенный до входа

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
  if (path === '/' || path === '/tree') showView(path === '/tree' ? 'grid' : 'users');

  if (path.startsWith('/dn=')) {
    const dn = decodeURIComponent(path.slice(4));
    if (!dn) return;
    if (entry._dn !== dn) {
      entry.dn = dn;
      group.currentDn = dn;
      memberof.currentDn = dn;
    }
    // системные учётные записи Samba переименовывает и перемещает без возражений — блокируем, чтобы не сломать домен
    const sys = /^cn=(administrator|guest|krbtgt),/i.test(dn);
    $('entry-move').disabled = sys;
    $('entry-move').title = sys ? 'Системная учётная запись: переименование и перемещение запрещены' : 'Переименовать или переместить запись';
    if (!dlgEntry.open) dlgEntry.showModal();
    return;
  }
  if (path === '/create') {
    // preset=user: форма с готовыми строками атрибутов AD-пользователя (из «+ Пользователь»)
    centry.openCreate(q.get('parent') || me.base_dn,
      q.get('preset') === 'user' ? { ...USER_PRESET, upnSuffix: q.get('upn') || '' } : null);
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
    history.replaceState(null, '', '#/'); // без location.replace: он создаёт отложенную навигацию → гонки
  }
}));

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
    grid.baseDn = me.base_dn;
    users.baseDn = me.base_dn;
    gridInit = true;
  }
}

// два вида: плоский список всех пользователей (по умолчанию) и дерево каталога
function showView(v) {
  users.hidden = v !== 'users';
  grid.hidden = v !== 'grid';
  document.querySelectorAll('#tabs a').forEach((a) =>
    a.classList.toggle('on', a.getAttribute('href') === (v === 'users' ? '#/' : '#/tree')));
}
document.querySelectorAll('#tabs a').forEach((a) =>
  (a.onclick = () => showView(a.getAttribute('href') === '#/' ? 'users' : 'grid')));

// показать запись там, где она видна: пользователь — в списке, остальное — в дереве
async function revealEntry(dn) {
  await users.load();
  if (users.has(dn)) { showView('users'); users.reveal(dn); }
  else { showView('grid'); grid.reveal(dn); }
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
  me = null;
  gridInit = false;
  location.replace('#/login');
  location.reload(); // сброс состояния грида
};

// ---------- действия ----------

// клик по записи (грид или список пользователей) — диалог записи
for (const el of [grid, users]) el.addEventListener('wc-edit', (e) => { location.hash = '#/dn=' + encodeURIComponent(e.detail.dn); });

// «+ Пользователь» приходит с upnSuffix → пресет формы создания
for (const el of [grid, users]) el.addEventListener('wc-add', (e) => {
  const d = e.detail;
  location.hash = '#/create?parent=' + encodeURIComponent(d.parent)
    + (d.upnSuffix !== undefined ? '&preset=user&upn=' + encodeURIComponent(d.upnSuffix) : '');
});

grid.addEventListener('wc-password', (e) => {
  location.hash = '#/password?dn=' + encodeURIComponent(e.detail.dn);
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
    if (await isAd()) throw new Error('AD: пароль меняется samba-tool user setpassword (make user-pass)');
    await api(`/api/password?dn=${encodeURIComponent(pwTarget)}`, {
      method: 'PUT',
      body: JSON.stringify({ password: $('newpw').value }),
    });
    st.className = 'pw-status ok';
    st.textContent = '✓ пароль изменён';
    setTimeout(() => dlgPassword.close(), 400);
  } catch (ex) {
    st.className = 'pw-status bad';
    st.textContent = '✖ ' + ex.message;
  }
};

// обновить грид после изменений; при удалении — закрыть диалоги и очистить панели
document.addEventListener('wc-changed', (e) => {
  grid.reload(); // дерево перечитывается всегда: созданная, переименованная и перемещённая запись должна быть в нём видна
  if (e.detail?.op === 'create') revealEntry(e.detail.dn); else users.load();
  if (dlgCreate.open) dlgCreate.close();
  if (e.detail?.op === 'delete') {
    entry.clear();
    group.currentDn = null;
    memberof.currentDn = null;
    if (dlgEntry.open) dlgEntry.close();
    history.replaceState(null, '', '#/');
  }
});

// ✕ закрывает модалку (Esc работает нативно)
document.querySelectorAll('.dlg-x').forEach((b) => {
  b.onclick = () => b.closest('dialog').close();
});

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
