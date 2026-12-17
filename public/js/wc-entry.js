import { api, isAd } from './api.js?v=27';

// единый редактор записи: режим create (POST {dn, attrs}) и edit (PATCH-diff)

// пресет «+ Пользователь» (AD): objectClass и строки атрибутов с готовыми именами — вписать только значения
// что домен AD не даёт менять в существующей записи (проверено на Samba: replace тем же значением → отказ);
// RDN-атрибут (cn/ou) и objectClass — отдельно
const AD_READONLY = new Set(['name', 'distinguishedname', 'instancetype', 'samaccounttype', 'usncreated', 'usnchanged', 'whencreated', 'whenchanged']);
const RO_HINT = 'Только для чтения: домен не даёт менять. Имя записи меняется кнопкой «Имя / папка…», тип записи — только при создании';

export const USER_PRESET = { oc: 'user', attrs: { cn: [''], sAMAccountName: [''], userAccountControl: ['512'], userPrincipalName: [''], sn: [''], givenName: [''], displayName: [''] } };
// группа AD: objectClass group, groupType -2147483646 = глобальная безопасность (как samba-tool group add)
export const GROUP_PRESET = { oc: 'group', attrs: { cn: [''], sAMAccountName: [''], groupType: ['-2147483646'], description: [''] } };
// один и тот же редактор атрибутов: блоки [имя │ значения…][+ ещё значение снизу]
class WcEntry extends HTMLElement {
  constructor() {
    super();
    this._mode = null; // 'create' | 'edit' | null
    this._dn = null;
    this._orig = {};
    this._gen = 0; // счётчик load(): устаревшие ответы отбрасываются
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: block; }
        h2 { margin: 0 0 12px; font-size: 15px; word-break: break-all; }
        label { display: grid; gap: 4px; margin-bottom: 10px; color: var(--muted, #6b7686); font-size: 13px; }
        input {
          font: inherit; color: var(--text, #111); padding: 7px 9px;
          border: 1px solid var(--field-border, #9aa4b2); border-radius: 6px; background: var(--field, #fff);
        }
        input[readonly] { background: var(--bg, #f4f6f8); color: var(--muted, #6b7686); }
        input:focus { outline: none; border-color: var(--accent, #2563eb); }
        .ablock { padding-bottom: 8px; margin-bottom: 8px; border-bottom: 1px dashed var(--border, #d8dee6); }
        /* только для чтения: то же поле, но светлее и с приглушённым текстом */
        .ablock.ro input { background: var(--bg, #f4f6f8); color: var(--muted, #6b7686); }
        /* ✕ не показываем, но место держим — ширина поля как у редактируемых */
        .ablock.ro .x { visibility: hidden; }
        .ablock.ro .mini { display: none; }
        .arow { display: flex; gap: 10px; align-items: flex-start; }
        .ak { width: 170px; flex: none; }
        .avals { flex: 1; display: grid; gap: 4px; padding-left: 10px; border-left: 2px solid var(--border, #d8dee6); }
        .aval { display: flex; gap: 4px; align-items: center; }
        .aval input { flex: 1; min-width: 0; width: 100%; }
        .mini {
          background: none; border: 0; cursor: pointer; color: var(--accent, #2563eb);
          font: inherit; font-size: 12px; padding: 4px 0; text-align: left; justify-self: start;
        }
        .mini:hover { text-decoration: underline; }
        .x { background: none; border: 0; cursor: pointer; color: var(--danger, #c0392b); font: inherit; padding: 2px 6px; }
        .bar { display: flex; gap: 10px; margin-top: 12px; align-items: center; }
        button { font: inherit; cursor: pointer; border: 1px solid var(--border, #d8dee6); border-radius: 6px; padding: 6px 12px; background: var(--panel, #fff); color: inherit; }
        button.primary { background: var(--accent, #2563eb); border-color: var(--accent, #2563eb); color: #fff; font-weight: 600; }
        .status { color: var(--muted, #6b7686); }
        .status.ok { color: var(--ok, #1e8e3e); }
        .status.bad { color: var(--danger, #c0392b); }
        .hint, .err { color: var(--muted, #6b7686); }
        .err { color: var(--danger, #c0392b); }
        .sect { font-size: 12px; color: var(--muted, #6b7686); margin: 12px 0 6px; }
      </style>
      <div id="body"><p class="hint">Запись не выбрана</p></div>`;
  }

  // ---------- режимы ----------

  // редактирование существующей записи
  set dn(v) {
    this._mode = 'edit';
    this._dn = v;
    this.load();
  }

  clear() {
    this._gen++; // отменить находящийся в полёте load()
    this._mode = null;
    this._dn = null;
    this.shadowRoot.getElementById('body').innerHTML = '<p class="hint">Запись не выбрана</p>';
  }

  // создание: DN с запятой — дописать RDN слева
  openCreate(parentDn, preset) {
    this._gen++; // отменить находящийся в полёте load()
    this._mode = 'create';
    this._dn = null;
    this._orig = {};
    this._renderCreate(parentDn, preset);
  }

  // ---------- загрузка/рендер ----------

  async load() {
    const gen = ++this._gen;
    const body = this.shadowRoot.getElementById('body');
    if (this._mode !== 'edit' || !this._dn) return this.clear();
    body.innerHTML = '<p class="hint">Загрузка…</p>';
    this._ad = await isAd(); // до рендера: список неизменяемых полей зависит от типа каталога
    try {
      const e = await api('/api/entry?dn=' + encodeURIComponent(this._dn));
      if (gen !== this._gen) return; // пришёл ответ на устаревший запрос
      this._orig = e.attrs;
      this._renderEdit(e);
      this.dispatchEvent(new CustomEvent('wc-loaded', { detail: { dn: e.dn, attrs: e.attrs }, bubbles: true, composed: true }));
    } catch (ex) {
      if (gen !== this._gen) return;
      body.innerHTML = `<p class="err">⚠ ${ex.message}</p>`;
    }
  }

  _renderEdit(e) {
    const body = this.shadowRoot.getElementById('body');
    body.innerHTML = '';
    const h = document.createElement('h2');
    h.textContent = e.dn;
    body.append(h);
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Приглушённое поле — только для чтения: домен не даёт менять. Остальные редактируйте, затем «Сохранить».';
    body.append(hint);

    const blocks = document.createElement('div');
    blocks.className = 'ablocks';
    const rdnAttr = e.dn.split(',')[0].split('=')[0].toLowerCase();
    for (const [k, vals] of Object.entries(e.attrs)) {
      const b = this._ablock(k, [...vals]);
      const lk = k.toLowerCase();
      // каталог запрещает менять тип записи после создания, RDN-атрибут (cn в CN=…) — только операцией rename,
      // служебные поля AD (whenCreated, objectSid…) — вообще никак: блок только для чтения, иначе гарантированный отказ сервера
      if (lk === 'objectclass' || lk === rdnAttr || (this._ad && AD_READONLY.has(lk))) {
        b.classList.add('ro');
        b.title = lk === rdnAttr ? RO_HINT : lk === 'objectclass' ? 'Только для чтения: тип записи задаётся при создании и не меняется' : 'Только для чтения: служебное поле домена, домен не даёт его менять';
        for (const x of b.querySelectorAll('input, button')) x.disabled = true;
      }
      blocks.append(b);
    }
    body.append(blocks);

    const addbar = document.createElement('div');
    addbar.className = 'bar';
    const add = document.createElement('button');
    add.textContent = '+ атрибут';
    add.onclick = () => blocks.append(this._ablock('', ['']));
    addbar.append(add);
    body.append(addbar);

  }

  _renderCreate(parentDn, preset) {
    let upnSync; // UPN за логином (нужно и для цепочки cn/DN ниже)
    const body = this.shadowRoot.getElementById('body');
    body.innerHTML = `
      <label>DN*<input id="ndn" placeholder="uid=vasya,ou=people,dc=example,dc=org"></label>
      <label>objectClass* (через запятую)<input id="oc" placeholder="inetOrgPerson, organizationalPerson, person"></label>
      <div class="sect">АТРИБУТЫ</div>
      <div class="ablocks" id="attrRows"></div>
      <div class="bar"><button id="addAttr">+ атрибут</button></div>
      <label>Пароль (опционально)<input id="pw" type="password" autocomplete="new-password"></label>`;
    const $ = (id) => this.shadowRoot.getElementById(id);
    this.shadowRoot.querySelector('#attrRows').append(this._ablock('', ['']));
    $('addAttr').onclick = () => this.shadowRoot.getElementById('attrRows').append(this._ablock('', ['']));
    $('ndn').value = parentDn ? ',' + parentDn : '';
    if (preset) {
      $('oc').value = preset.oc;
      const r = $('attrRows');
      r.innerHTML = '';
      for (const [k, v] of Object.entries(preset.attrs)) r.append(this._ablock(k, v));
      const rowVal = (k) => [...r.querySelectorAll('.ablock')].find((b) => b.querySelector('.ak').value === k)?.querySelector('.av');
      const sam = rowVal('sAMAccountName'), upn = rowVal('userPrincipalName'), cn = rowVal('cn');
      // UPN подтягивается за логином: ввёл sAMAccountName → userPrincipalName = логин@домен
      if (sam && upn && preset.upnSuffix) upnSync = sam.oninput = () => { upn.value = sam.value.trim() + preset.upnSuffix; };
      if (cn && parentDn) {
        // с пресетом DN не вводится: CN=<cn>,<родитель> (RDN обязан совпадать с cn — иначе AD: «RDN mismatch»);
        // cn — за логином. Вводить нужно только логин
        const ndn = $('ndn');
        ndn.readOnly = true;
        ndn.title = 'Собирается из имени: CN=<cn>,' + parentDn;
        const dn = () => { ndn.value = (cn.value.trim() ? 'CN=' + cn.value.trim() : '') + ',' + parentDn; };
        cn.oninput = dn;
        if (sam) { const upn0 = upnSync; sam.oninput = () => { upn0 && upn0(); cn.value = sam.value.trim(); dn(); }; }
        dn();
        (sam || cn).focus();
      }
    } else {
      $('ndn').focus();
      $('ndn').setSelectionRange(0, 0);
    }
    this._adPresets();
  }

  // пресеты AD-групп: только на каталоге с AD-схемой (rootDSE vendorName);
  // на OpenLDAP vendorName не совпадёт → кнопок не будет
  async _adPresets() {
    if (!(await isAd())) return;
    const $ = (id) => this.shadowRoot.getElementById(id);
    // AD: пароль уходит в той же операции add (unicodePwd по ldaps), правила домена — в подсказке поля
    $('pw').placeholder = 'минимум 7 символов, 3 типа из 4: строчные, заглавные, цифры, знаки';
    const bar = document.createElement('div');
    bar.className = 'bar';
    for (const [title, groupType] of [['+ AD-группа (security)', '-2147483646'], ['+ AD-группа (рассылка)', '2']]) {
      const b = document.createElement('button');
      b.textContent = title;
      b.onclick = () => {
        $('oc').value = 'group';
        const rows = $('attrRows');
        rows.innerHTML = '';
        rows.append(this._ablock('cn', ['']));
        rows.append(this._ablock('groupType', [groupType]));
        $('ndn').placeholder = 'cn=имя-группы,ou=…';
        $('ndn').focus();
      };
      bar.append(b);
    }
    $('oc').closest('label').after(bar);
  }

  // ---------- редактор атрибутов ----------

  _ablock(k = '', vals = ['']) {
    const block = document.createElement('div');
    block.className = 'ablock';
    const row = document.createElement('div');
    row.className = 'arow';
    const ak = document.createElement('input');
    ak.className = 'ak';
    ak.placeholder = 'атрибут';
    ak.value = k;
    const avals = document.createElement('div');
    avals.className = 'avals';
    const addVal = (v = '') => {
      const aval = document.createElement('div');
      aval.className = 'aval';
      const inp = document.createElement('input');
      inp.className = 'av';
      inp.placeholder = 'значение';
      inp.value = v;
      const vx = document.createElement('button');
      vx.className = 'x';
      vx.textContent = '✕';
      vx.title = 'убрать значение';
      vx.onclick = () => {
        if (avals.querySelectorAll('.aval').length > 1) aval.remove();
        else inp.value = '';
      };
      aval.append(inp, vx);
      avals.insertBefore(aval, avals.querySelector('.mini')); // новое значение сверху
    };
    for (const v of vals) addVal(v);
    const mini = document.createElement('button');
    mini.className = 'mini';
    mini.textContent = '+ ещё значение';
    mini.onclick = () => addVal('');
    avals.append(mini);
    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '✕';
    x.title = 'убрать атрибут';
    x.onclick = () => block.remove();
    row.append(ak, avals, x);
    block.append(row);
    return block;
  }

  // ---------- сохранение ----------

  // edit: diff против исходных атрибутов → PATCH. resolve: {saved, message}
  async save() {
    if (this._mode !== 'edit' || !this._dn) throw new Error('запись не выбрана');
    const current = new Map();
    for (const b of this.shadowRoot.querySelectorAll('.ablock')) {
      const k = b.querySelector('.ak').value.trim();
      if (!k) continue;
      const vals = [...b.querySelectorAll('.av')].map((i) => i.value.trim()).filter(Boolean);
      if (!current.has(k)) current.set(k, []);
      current.get(k).push(...vals);
    }
    const ops = [];
    for (const [k, vals] of current) {
      const orig = this._orig[k];
      if (!orig) {
        if (vals.length) ops.push({ op: 'add', attr: k, values: vals });
      } else if (JSON.stringify(vals) !== JSON.stringify([...orig])) {
        ops.push({ op: 'replace', attr: k, values: vals }); // replace с [] удаляет атрибут
      }
    }
    for (const k of Object.keys(this._orig)) {
      if (!current.has(k)) ops.push({ op: 'replace', attr: k, values: [] });
    }
    if (!ops.length) return { saved: false, message: 'нет изменений' };
    await api('/api/entry', { method: 'PATCH', body: JSON.stringify({ dn: this._dn, ops }) });
    this.dispatchEvent(new CustomEvent('wc-changed', {
      detail: { dn: this._dn, op: 'save' }, bubbles: true, composed: true,
    }));
    this.load();
    return { saved: true, message: '✓ сохранено' };
  }

  // create: сборка attrs → POST. resolve: созданный dn, reject: текст ошибки
  async create() {
    if (this._mode !== 'create') throw new Error('форма создания не открыта');
    const $ = (id) => this.shadowRoot.getElementById(id);
    let dn = $('ndn').value.trim();
    const oc = $('oc').value.split(',').map((s) => s.trim()).filter(Boolean);
    if (!dn || !oc.length) throw new Error('нужны DN и objectClass');
    if (!dn.split(',')[0].split('=')[1]) throw new Error('в DN не заполнено имя — например CN=vasya');
    const attrs = { objectClass: oc };
    for (const b of this.shadowRoot.querySelectorAll('.ablock')) {
      const k = b.querySelector('.ak').value.trim();
      const vals = [...b.querySelectorAll('.av')].map((i) => i.value.trim()).filter(Boolean);
      if (!k || !vals.length) continue;
      (attrs[k] ??= []).push(...vals);
    }
    // RDN в DN обязан совпадать со значением RDN-атрибута (AD: «RDN mismatch») — берём значение атрибута
    const k = Object.keys(attrs).find((k) => k.toLowerCase() === dn.split('=')[0].toLowerCase());
    if (k && attrs[k][0]) dn = dn.split('=')[0] + '=' + attrs[k][0] + dn.slice(dn.indexOf(',') < 0 ? dn.length : dn.indexOf(','));
    const pw = $('pw').value;
    // пароль — в той же операции add: слабый AD отклонит, и записи без пароля не останется
    try {
      await api('/api/entry', { method: 'POST', body: JSON.stringify({ dn, attrs, password: pw || undefined }) });
    } catch (ex) {
      ex.dn = dn; // «already exists» → app покажет существующую запись в списке
      throw ex;
    }
    this.dispatchEvent(new CustomEvent('wc-changed', {
      detail: { dn, op: 'create' }, bubbles: true, composed: true,
    }));
    return dn;
  }
}

customElements.define('wc-entry', WcEntry);
