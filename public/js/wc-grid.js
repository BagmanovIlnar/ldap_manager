import { api } from './api.js?v=27';

// системные учётные записи: Samba их не удаляет (LDAP 80); пароль и удаление запрещены
const SYSTEM = /^cn=(administrator|guest|krbtgt),/i;

const lc = (dn) => dn.toLowerCase();
const parentOf = (dn) => { const i = dn.indexOf(','); return i < 0 ? '' : dn.slice(i + 1); }; // '' у самой верхней записи

// дерево каталога: весь каталог одним запросом, всё раскрыто сразу; «+/−» сворачивает; ПКМ → контекстное меню
class WcGrid extends HTMLElement {
  constructor() {
    super();
    this._base = null;
    this._kids = new Map();      // родитель (lower case) → [записи]
    this._n = new Map();         // родитель → размер поддерева
    this._collapsed = new Set(); // свёрнутые узлы; по умолчанию раскрыто всё
    this._sel = null;
    this._menuDn = null;
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: block; overflow: auto; background: var(--panel, #fff); border: 1px solid var(--border, #d8dee6); border-radius: 8px; }
        :host([hidden]) { display: none; }
        table { width: 100%; border-collapse: collapse; }
        th {
          text-align: left; font-size: 12px; color: var(--muted, #6b7686);
          padding: 7px 10px; border-bottom: 1px solid var(--border, #d8dee6);
          position: sticky; top: 0; background: var(--panel, #fff); z-index: 1;
        }
        td { padding: 4px 10px; font: inherit; color: inherit; }
        tr.rowdata { cursor: pointer; }
        tr.rowdata:hover td { background: var(--bg, #f4f6f8); }
        tr.sel td { background: var(--accent-soft, #dfe8ff); }
        .caret { display: inline-block; width: 16px; color: var(--accent, #2563eb); font-weight: 700; user-select: none; cursor: pointer; text-align: center; }
        .rdn { white-space: nowrap; }
        .cls { color: var(--muted, #6b7686); font-size: 12px; white-space: nowrap; }
        #menu {
          position: fixed; z-index: 50; min-width: 200px;
          background: var(--panel, #fff); border: 1px solid var(--border, #d8dee6);
          border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,.15); padding: 4px; display: none;
        }
        #menu.open { display: block; }
        #menu button {
          display: block; width: 100%; text-align: left; background: none; border: 0;
          padding: 8px 12px; font: inherit; cursor: pointer; border-radius: 6px; color: inherit;
        }
        #menu button:hover { background: var(--bg, #f4f6f8); }
        #menu button.danger { color: var(--danger, #c0392b); }
        .err { color: var(--danger, #c0392b); padding: 8px; }
      </style>
      <table>
        <thead><tr><th style="width:45%">Запись</th><th>Классы</th></tr></thead>
        <tbody id="rows"></tbody>
      </table>
      <div id="menu">
        <button id="m-add">➕ Добавить под-запись</button>
        <button id="m-edit">✏️ Редактировать</button>
        <button id="m-pw">🔑 Изменить пароль</button>
        <button id="m-del" class="danger">🗑 Удалить</button>
      </div>
      <div id="err" class="err" hidden></div>`;
  }

  set baseDn(v) {
    this._base = v;
    this._collapsed = new Set();
    this.reload();
  }

  // перечитать каталог целиком; свёрнутое и выделение сохраняются, корневая запись — первая строка
  async reload() {
    const err = this.shadowRoot.getElementById('err');
    const rows = this.shadowRoot.getElementById('rows');
    err.hidden = true;
    rows.innerHTML = '';
    try {
      const list = await api(`/api/search?base=${encodeURIComponent(this._base)}&scope=sub&filter=${encodeURIComponent('(objectClass=*)')}&attrs=dn,objectClass`);
      this._kids = new Map();
      this._n = new Map();
      for (const e of list) {
        const p = lc(parentOf(e.dn));
        if (!this._kids.has(p)) this._kids.set(p, []);
        this._kids.get(p).push(e);
      }
      // мелкие ветки выше крупных: CN=Users с людьми не тонет в CN=System
      const size = (dn) => {
        if (!this._n.has(dn)) this._n.set(dn, (this._kids.get(dn) || []).reduce((s, e) => s + 1 + size(lc(e.dn)), 0));
        return this._n.get(dn);
      };
      for (const kids of this._kids.values()) kids.sort((a, b) => size(lc(a.dn)) - size(lc(b.dn)));
      const root = list.find((e) => lc(e.dn) === lc(this._base)) || await api('/api/entry?dn=' + encodeURIComponent(this._base));
      rows.append(this._row(root.dn, root.attrs.objectClass || [], 0));
      this._renderKids(root.dn, 1, rows);
      if (this._sel) [...rows.querySelectorAll('tr')].find((t) => t.dataset.dn === this._sel)?.classList.add('sel');
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    }
  }

  _renderKids(dn, depth, container) {
    if (this._collapsed.has(lc(dn))) return;
    for (const e of this._kids.get(lc(dn)) || []) {
      const tr = this._row(e.dn, e.attrs.objectClass || [], depth);
      container.append(tr);
      this._renderKids(e.dn, depth + 1, container);
    }
  }

  // показать запись: раскрыть предков, выделить строку, проскроллить
  reveal(dn) {
    for (let p = parentOf(dn); p && lc(p) !== lc(this._base); p = parentOf(p)) this._collapsed.delete(lc(p));
    this._collapsed.delete(lc(this._base));
    this._sel = dn;
    return this.reload().then(() =>
      [...this.shadowRoot.querySelectorAll('tr')].find((t) => t.dataset.dn === dn)
        ?.scrollIntoView({ block: 'center' }));
  }

  _row(dn, classes, depth) {
    const tr = document.createElement('tr');
    tr.className = 'rowdata';
    tr.dataset.dn = dn;
    tr.dataset.depth = depth;

    const tdName = document.createElement('td');
    const caret = document.createElement('span');
    caret.className = 'caret';
    caret.textContent = this._kids.has(lc(dn)) && !this._collapsed.has(lc(dn)) ? '−' : '+';
    caret.style.marginLeft = depth * 16 + 'px';
    const rdn = document.createElement('span');
    rdn.className = 'rdn';
    rdn.textContent = dn.split(',')[0];
    rdn.title = dn;
    tdName.append(caret, ' ', rdn);

    const tdCls = document.createElement('td');
    tdCls.className = 'cls';
    const shown = classes.filter((c) => c.toLowerCase() !== 'top');
    tdCls.textContent = shown.join(', ');
    tdCls.title = classes.join(', ');

    tr.append(tdName, tdCls);

    // клик по строке — диалог записи (как в списке пользователей); свернуть/развернуть — по «+/−»
    tr.onclick = () => {
      this._select(dn, tr);
      this.dispatchEvent(new CustomEvent('wc-edit', { detail: { dn }, bubbles: true, composed: true }));
    };
    caret.onclick = (e) => { e.stopPropagation(); this._toggle(dn, tr, depth); };
    return tr;
  }

  _select(dn, tr) {
    this.shadowRoot.querySelector('tr.sel')?.classList.remove('sel');
    this._sel = dn;
    tr.classList.add('sel');
    this.dispatchEvent(new CustomEvent('wc-select', {
      detail: { dn }, bubbles: true, composed: true,
    }));
  }

  _toggle(dn, tr, depth) {
    const k = lc(dn);
    if (!this._collapsed.has(k)) {
      this._collapsed.add(k);
      for (let n = tr.nextElementSibling; n && +n.dataset.depth > depth; n = tr.nextElementSibling) n.remove();
      tr.querySelector('.caret').textContent = '+';
    } else {
      this._collapsed.delete(k);
      const frag = document.createDocumentFragment();
      this._renderKids(dn, depth + 1, frag);
      tr.after(frag);
      tr.querySelector('.caret').textContent = '−';
    }
  }

  // ---------- контекстное меню ----------

  // ПКМ в любом месте грида: на строке — под-запись/правка/удаление,
  // на пустом пространстве — просто «Добавить» (в корень базы)
  _menu(dn, x, y, rootOnly = false) {
    this._menuDn = dn;
    this._menuRoot = rootOnly;
    const m = this.shadowRoot.getElementById('menu');
    this.shadowRoot.getElementById('m-add').textContent =
      rootOnly ? '➕ Добавить' : '➕ Добавить под-запись';
    this.shadowRoot.getElementById('m-edit').style.display = rootOnly ? 'none' : 'block';
    const entry = !rootOnly && !SYSTEM.test(dn || '');
    // «Изменить пароль» — только у пользователя (у групп, папок и системных учёток его нет)
    const isUser = [...this._kids.values()].flat().some((e) => lc(e.dn) === lc(dn || '') && (e.attrs.objectClass || []).some((c) => c.toLowerCase() === 'user'));
    this.shadowRoot.getElementById('m-pw').style.display = entry && isUser ? 'block' : 'none';
    this.shadowRoot.getElementById('m-del').style.display = entry ? 'block' : 'none';
    m.style.left = Math.min(x, window.innerWidth - 215) + 'px';
    m.style.top = Math.min(y, window.innerHeight - 130) + 'px';
    m.classList.add('open');
  }

  _closeMenu() {
    this.shadowRoot.getElementById('menu').classList.remove('open');
  }

  connectedCallback() {
    const $ = (id) => this.shadowRoot.getElementById(id);

    $('m-add').onclick = () => {
      this._closeMenu();
      this.dispatchEvent(new CustomEvent('wc-add', {
        detail: { parent: this._menuRoot ? this._base : this._menuDn }, bubbles: true, composed: true,
      }));
    };

    $('m-edit').onclick = () => {
      this._closeMenu();
      const tr = [...this.shadowRoot.querySelectorAll('tr')].find((t) => t.dataset.dn === this._menuDn);
      if (tr) this._select(this._menuDn, tr);
      this.dispatchEvent(new CustomEvent('wc-edit', {
        detail: { dn: this._menuDn }, bubbles: true, composed: true,
      }));
    };

    $('m-pw').onclick = () => {
      this._closeMenu();
      this.dispatchEvent(new CustomEvent('wc-password', {
        detail: { dn: this._menuDn }, bubbles: true, composed: true,
      }));
    };

    $('m-del').onclick = async () => {
      this._closeMenu();
      const dn = this._menuDn;
      if (!confirm(`Удалить ${dn}?`)) return;
      try {
        await api(`/api/entry?dn=${encodeURIComponent(dn)}`, { method: 'DELETE' });
        this.dispatchEvent(new CustomEvent('wc-changed', {
          detail: { dn, op: 'delete' }, bubbles: true, composed: true,
        }));
      } catch (ex) {
        const err = $('err');
        err.textContent = ex.message;
        err.hidden = false;
      }
    };

    document.addEventListener('click', () => this._closeMenu());
    document.addEventListener('contextmenu', (e) => {
      if (!e.composedPath().includes(this)) this._closeMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this._closeMenu();
    });

    // ПКМ где угодно в гриде: строка → меню записи, пустое место → «Добавить» в корень
    this.oncontextmenu = (e) => {
      e.preventDefault();
      const tr = e.composedPath().find((n) => n.tagName === 'TR' && n.classList?.contains('rowdata'));
      if (tr) {
        this._select(tr.dataset.dn, tr);
        this._menu(tr.dataset.dn, e.clientX, e.clientY);
      } else {
        this._menu(this._base, e.clientX, e.clientY, true);
      }
    };
  }
}

customElements.define('wc-grid', WcGrid);
