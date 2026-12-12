import { api, isAd } from './api.js?v=13';

// плоский список ВСЕХ пользователей каталога (objectClass=user без computer):
// виден сразу после входа, без раскрытия узлов дерева; поиск по подстроке
const UAC_BLOCKED = 0x2;
// встроенные учётные записи: Samba их не удаляет (LDAP 80), блокировать Administrator — риск остаться без админа
const SYSTEM = /^(administrator|guest|krbtgt)$/i;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

class WcUsers extends HTMLElement {
  constructor() {
    super();
    this._base = null; this._isAd = false; this._all = []; this._q = ''; this._hl = null; this._gen = 0;
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: flex; flex-direction: column; flex: 1; min-width: 0; overflow: auto; background: var(--panel, #fff); border: 1px solid var(--border, #d8dee6); border-radius: 8px; }
        :host([hidden]) { display: none; }
        .bar { display: flex; gap: 10px; align-items: center; padding: 10px 12px; border-bottom: 1px solid var(--border, #d8dee6); position: sticky; top: 0; background: var(--panel, #fff); z-index: 2; }
        input { flex: 0 1 320px; font: inherit; padding: 7px 10px; border: 1px solid var(--border, #d8dee6); border-radius: 6px; background: var(--bg, #f4f6f8); color: inherit; }
        table { width: 100%; border-collapse: collapse; }
        th { text-align: left; font-size: 12px; color: var(--muted, #6b7686); padding: 7px 10px; border-bottom: 1px solid var(--border, #d8dee6); position: sticky; top: 53px; background: var(--panel, #fff); z-index: 1; }
        td { padding: 5px 10px; border-bottom: 1px solid var(--bg, #f4f6f8); }
        tr.row { cursor: pointer; }
        tr.row:hover td { background: var(--bg, #f4f6f8); }
        tr.hl td { background: var(--accent-soft, #dfe8ff); }
        .muted { color: var(--muted, #6b7686); }
        .off { color: var(--danger, #c0392b); font-weight: 600; }
        button { font: inherit; cursor: pointer; border: 1px solid var(--border, #d8dee6); border-radius: 6px; padding: 5px 10px; background: var(--panel, #fff); color: inherit; white-space: nowrap; }
        button.primary { background: var(--accent, #2563eb); border-color: var(--accent, #2563eb); color: #fff; font-weight: 600; }
        button.danger { color: var(--danger, #c0392b); }
        button:disabled { opacity: .45; cursor: not-allowed; }
        td.act { text-align: right; white-space: nowrap; }
        td.act button + button { margin-left: 6px; }
        .st { font-size: 13px; color: var(--muted, #6b7686); margin-left: auto; }
        .st.bad { color: var(--danger, #c0392b); }
      </style>
      <div class="bar">
        <input id="q" placeholder="поиск: логин, имя, UPN">
        <button id="add" class="primary">+ Пользователь</button>
        <span id="st" class="st"></span>
      </div>
      <table>
        <thead><tr><th>Логин</th><th>Имя</th><th>UPN</th><th>Статус</th><th></th></tr></thead>
        <tbody id="rows"></tbody>
      </table>`;
    const $ = (id) => this.shadowRoot.getElementById(id);
    $('q').oninput = () => { this._q = $('q').value.trim().toLowerCase(); this._render(); };
    $('add').onclick = () => this.dispatchEvent(new CustomEvent('wc-add', {
      detail: {
        parent: this._isAd ? 'CN=Users,' + this._base : this._base,
        upnSuffix: '@' + this._base.split(',').filter((p) => /^dc=/i.test(p)).map((p) => p.slice(3)).join('.').toLowerCase(),
      },
      bubbles: true, composed: true,
    }));
  }

  set baseDn(v) { this._base = v; isAd().then((a) => { this._isAd = a; }); this.load(); }

  has(dn) { return this._all.some((e) => e.dn === dn); }

  async load() {
    const gen = ++this._gen, rows = this.shadowRoot.getElementById('rows');
    if (!this._base) return;
    rows.innerHTML = '';
    try {
      this._all = await api(`/api/search?base=${encodeURIComponent(this._base)}&scope=sub&filter=${encodeURIComponent('(&(objectClass=user)(!(objectClass=computer)))')}&attrs=cn,sAMAccountName,displayName,userPrincipalName,userAccountControl`);
      if (gen !== this._gen) return; // пришёл ответ на устаревший запрос
      this._render();
    } catch (ex) {
      if (gen !== this._gen) return;
      this._status(ex.message, true);
    }
  }

  // показать запись: снять фильтр, перечитать, подсветить и проскроллить
  async reveal(dn) {
    const q = this.shadowRoot.getElementById('q');
    this._q = ''; q.value = '';
    await this.load();
    this._hl = dn;
    this._render();
    this.shadowRoot.querySelector('tr.hl')?.scrollIntoView({ block: 'center' });
  }

  _status(msg, bad) {
    const st = this.shadowRoot.getElementById('st');
    st.className = 'st' + (bad ? ' bad' : '');
    st.textContent = msg;
  }

  _render() {
    const rows = this.shadowRoot.getElementById('rows');
    rows.innerHTML = '';
    const login = (e) => ((e.attrs.sAMAccountName || e.attrs.cn || [''])[0]);
    const q = this._q;
    const list = this._all
      .filter((e) => !q || [e.attrs.cn, e.attrs.sAMAccountName, e.attrs.displayName, e.attrs.userPrincipalName].flat().join(' ').toLowerCase().includes(q))
      .sort((x, y) => login(x).localeCompare(login(y)));
    for (const e of list) {
      const a = e.attrs, uac = Number(a.userAccountControl || 0), blocked = !!(uac & UAC_BLOCKED);
      const tr = document.createElement('tr');
      tr.className = 'row' + (e.dn === this._hl ? ' hl' : '');
      tr.dataset.dn = e.dn;
      tr.title = e.dn;
      const td = (html, cls) => { const c = document.createElement('td'); if (cls) c.className = cls; c.innerHTML = html; return c; };
      tr.append(
        td('<b>' + esc(login(e)) + '</b>'),
        td(esc((a.displayName || a.cn || [''])[0])),
        td('<span class="muted">' + esc((a.userPrincipalName || [''])[0]) + '</span>', 'muted'),
        td(blocked ? '<span class="off">заблокирован</span>' : 'активен'),
      );
      const act = document.createElement('td');
      act.className = 'act';
      const b = (t, fn, cls = '') => { const x = document.createElement('button'); x.textContent = t; x.className = cls; x.onclick = (ev) => { ev.stopPropagation(); fn(); }; act.append(x); };
      b('✏️', () => this._emit('wc-edit', e.dn));
      b(blocked ? 'Разблокировать' : 'Блокировать', () => this._patch(e.dn, 'userAccountControl', String(blocked ? uac & ~UAC_BLOCKED : uac | UAC_BLOCKED)));
      b('🗑', () => this._del(e.dn), 'danger');
      if (SYSTEM.test(login(e))) for (const x of act.querySelectorAll('button')) if (x.textContent !== '✏️') { x.disabled = true; x.title = 'Системная учётная запись: удаление и блокировка запрещены'; }
      tr.append(act);
      tr.onclick = () => this._emit('wc-edit', e.dn);
      rows.append(tr);
    }
    this._status(list.length + ' из ' + this._all.length);
  }

  _emit(type, dn) { this.dispatchEvent(new CustomEvent(type, { detail: { dn }, bubbles: true, composed: true })); }

  async _patch(dn, attr, value) {
    try {
      await api('/api/entry', { method: 'PATCH', body: JSON.stringify({ dn, ops: [{ op: 'replace', attr, values: [value] }] }) });
      this.dispatchEvent(new CustomEvent('wc-changed', { detail: { dn, op: 'modify' }, bubbles: true, composed: true }));
    } catch (ex) { this._status('✖ ' + ex.message, true); }
  }

  async _del(dn) {
    if (!confirm(`Удалить ${dn}?`)) return;
    try {
      await api(`/api/entry?dn=${encodeURIComponent(dn)}`, { method: 'DELETE' });
      this.dispatchEvent(new CustomEvent('wc-changed', { detail: { dn, op: 'delete' }, bubbles: true, composed: true }));
    } catch (ex) { this._status('✖ ' + ex.message, true); }
  }
}

customElements.define('wc-users', WcUsers);
