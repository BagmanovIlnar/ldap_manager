import { api, isAd } from './api.js?v=17';

// плоский список записей всего каталога сверху вниз (без раскрытия узлов дерева), поиск по подстроке.
// kind="users" — пользователи (блокировка, защита системных учёток); kind="groups" — группы (+ Группа);
// filter="…" — пользовательский блок меню с условием отображения (LDAP-фильтр)
const UAC_BLOCKED = 0x2;
// встроенные учётные записи: Samba их не удаляет (LDAP 80), блокировать Administrator — риск остаться без админа
const SYSTEM = /^(administrator|guest|krbtgt)$/i;
const KINDS = {
  users: { th: ['Логин', 'Имя', 'UPN', 'Статус'], filter: '(&(objectClass=user)(!(objectClass=computer)))', attrs: 'cn,sAMAccountName,displayName,userPrincipalName,userAccountControl', add: '+ Пользователь', preset: 'user' },
  groups: { th: ['Имя', 'Логин', 'Описание', 'Где лежит'], filter: '(objectClass=group)', attrs: 'cn,sAMAccountName,description', add: '+ Группа', preset: 'group' },
  any: { th: ['Имя', 'Тип', 'Описание', 'Где лежит'], filter: '(objectClass=*)', attrs: 'cn,ou,name,objectClass,description,displayName,sAMAccountName' },
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

class WcList extends HTMLElement {
  static observedAttributes = ['filter'];

  constructor() {
    super();
    this._base = null; this._isAd = false; this._all = []; this._q = ''; this._hl = null; this._gen = 0;
    this._kind = this.getAttribute('kind') || 'any';
    this._k = KINDS[this._kind];
    this._filter = this.getAttribute('filter') || this._k.filter;
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: flex; flex-direction: column; flex: 1; min-width: 0; overflow: auto; background: var(--panel, #fff); border: 1px solid var(--border, #d8dee6); border-radius: 8px; }
        :host([hidden]) { display: none; }
        .bar { display: flex; gap: 10px; align-items: center; padding: 10px 12px; border-bottom: 1px solid var(--border, #d8dee6); position: sticky; top: 0; background: var(--panel, #fff); z-index: 2; }
        input { flex: 0 1 320px; font: inherit; padding: 7px 10px; border: 1px solid var(--border, #d8dee6); border-radius: 6px; background: var(--bg, #f4f6f8); color: inherit; }
        table { width: 100%; border-collapse: collapse; }
        th { text-align: left; font-size: 12px; color: var(--muted, #6b7686); padding: 7px 10px; border-bottom: 1px solid var(--border, #d8dee6); position: sticky; top: 53px; background: var(--panel, #fff); z-index: 1; }
        td { padding: 5px 10px; border-bottom: 1px solid var(--bg, #f4f6f8); max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
        <input id="q" placeholder="поиск: имя, логин, описание">
        <button id="add" class="primary" ${this._k.add ? '' : 'hidden'}>${this._k.add || ''}</button>
        <span id="st" class="st"></span>
      </div>
      <table>
        <thead><tr>${this._k.th.map((t) => `<th>${t}</th>`).join('')}<th></th></tr></thead>
        <tbody id="rows"></tbody>
      </table>`;
    const $ = (id) => this.shadowRoot.getElementById(id);
    $('q').oninput = () => { this._q = $('q').value.trim().toLowerCase(); this._render(); };
    if (this._k.add) $('add').onclick = () => this.dispatchEvent(new CustomEvent('wc-add', {
      detail: {
        parent: this._isAd ? 'CN=Users,' + this._base : this._base,
        preset: this._k.preset,
        upnSuffix: '@' + this._base.split(',').filter((p) => /^dc=/i.test(p)).map((p) => p.slice(3)).join('.').toLowerCase(),
      },
      bubbles: true, composed: true,
    }));
  }

  attributeChangedCallback(n, _old, v) { if (n === 'filter') { this._filter = v; if (this._base) this.load(); } }

  set baseDn(v) { this._base = v; isAd().then((a) => { this._isAd = a; }); this.load(); }

  has(dn) { return this._all.some((e) => e.dn === dn); }

  async load() {
    const gen = ++this._gen, rows = this.shadowRoot.getElementById('rows');
    if (!this._base) return;
    rows.innerHTML = '';
    try {
      this._all = await api(`/api/search?base=${encodeURIComponent(this._base)}&scope=sub&filter=${encodeURIComponent(this._filter)}&attrs=${this._k.attrs}`);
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
    const a0 = (e, k) => (e.attrs[k] || [''])[0];
    const name = (e) => this._kind === 'users' ? (a0(e, 'sAMAccountName') || a0(e, 'cn')) : (a0(e, 'cn') || a0(e, 'ou') || a0(e, 'name') || a0(e, 'sAMAccountName') || e.dn.split(',')[0].replace(/^\w+=/, ''));
    const q = this._q;
    const list = this._all
      // отключённые системные учётки (Guest, krbtgt) — не люди: в «Пользователях» не показываем (в дереве они есть)
      .filter((e) => this._kind !== 'users' || !(SYSTEM.test(name(e)) && (Number(a0(e, 'userAccountControl') || 0) & UAC_BLOCKED)))
      .filter((e) => !q || Object.values(e.attrs).flat().join(' ').toLowerCase().includes(q))
      .sort((x, y) => name(x).localeCompare(name(y)));
    for (const e of list) {
      const a = e.attrs, uac = Number(a.userAccountControl || 0), blocked = !!(uac & UAC_BLOCKED);
      const tr = document.createElement('tr');
      tr.className = 'row' + (e.dn === this._hl ? ' hl' : '');
      tr.dataset.dn = e.dn;
      tr.title = e.dn;
      const td = (html, cls) => { const c = document.createElement('td'); if (cls) c.className = cls; c.innerHTML = html; c.title = html.replace(/<[^>]+>/g, ''); return c; }; // длинные тексты обрезаются, целиком — в подсказке
      const act = document.createElement('td');
      act.className = 'act';
      const b = (t, fn, cls = '') => { const x = document.createElement('button'); x.textContent = t; x.className = cls; x.onclick = (ev) => { ev.stopPropagation(); fn(); }; act.append(x); };
      if (this._kind === 'users') {
        tr.append(
          td('<b>' + esc(name(e)) + '</b>'),
          td(esc(a0(e, 'displayName') || a0(e, 'cn'))),
          td('<span class="muted">' + esc(a0(e, 'userPrincipalName')) + '</span>', 'muted'),
          td(blocked ? '<span class="off">заблокирован</span>' : 'активен'),
        );
        b('✏️', () => this._emit('wc-edit', e.dn));
        b(blocked ? 'Разблокировать' : 'Блокировать', () => this._patch(e.dn, 'userAccountControl', String(blocked ? uac & ~UAC_BLOCKED : uac | UAC_BLOCKED)));
        b('🗑', () => this._del(e.dn), 'danger');
        if (SYSTEM.test(name(e))) for (const x of act.querySelectorAll('button')) if (x.textContent !== '✏️') { x.disabled = true; x.title = 'Системная учётная запись: удаление и блокировка запрещены'; }
      } else {
        const i = e.dn.indexOf(',');
        tr.append(
          td('<b>' + esc(name(e)) + '</b>'),
          this._kind === 'groups' ? td(esc(a0(e, 'sAMAccountName'))) : td(esc((a.objectClass || []).filter((c) => c !== 'top').join(', '))),
          td(esc(a0(e, 'description'))),
          td('<span class="muted">' + esc(i === -1 ? '' : e.dn.slice(i + 1)) + '</span>', 'muted'),
        );
        b('✏️', () => this._emit('wc-edit', e.dn));
        b('🗑', () => this._del(e.dn), 'danger');
      }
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

customElements.define('wc-list', WcList);
