class WcLogin extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { /* экран входа — как .login в hls_dl */
          position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
          background: radial-gradient(1100px 500px at 75% -10%, #2a2350, #0c0c0e 70%);
        }
        :host([hidden]) { display: none; } /* display:flex иначе перебивает hidden */
        form { /* карточка — как .lcard */
          width: 320px; background: #1c1c1e; border: 1px solid #2e2e33;
          border-radius: 14px; padding: 28px;
          display: grid; gap: 12px; box-shadow: 0 24px 70px #000c;
        }
        .lb { font-size: 20px; font-weight: 700; color: #7b6cff; letter-spacing: .5px; }
        .lb small { display: block; font-size: 12px; font-weight: 400; color: #777; letter-spacing: 0; }
        input {
          width: 100%; box-sizing: border-box; padding: 8px 10px; font: inherit;
          background: #1e1e1e; border: 1px solid #444; color: #eee; border-radius: 6px;
        }
        input:focus { outline: 1px solid #7b6cff; }
        button { /* как button.act */
          padding: 8px 16px; border: 0; border-radius: 6px; cursor: pointer;
          background: #7b6cff; color: #fff; font: inherit;
        }
        button:hover { background: #8d7fff; }
        .err { color: #f85149; margin: 0; min-height: 18px; font-size: 13px; }
      </style>
      <form>
        <div class="lb">ldap-manager<small>каталог Active Directory</small></div>
        <input name="dn" required placeholder="Логин: ilnar@home.arpa" autocomplete="username">
        <input name="password" type="password" required placeholder="Пароль" autocomplete="current-password">
        <p class="err"></p>
        <button>Войти</button>
      </form>`;
  }

  connectedCallback() {
    const form = this.shadowRoot.querySelector('form');
    form.onsubmit = (e) => {
      e.preventDefault();
      const d = new FormData(form);
      this.setError('');
      this.dispatchEvent(new CustomEvent('wc-login', {
        detail: { dn: d.get('dn').trim(), password: d.get('password') },
        bubbles: true, composed: true,
      }));
    };
  }

  setError(msg) {
    const el = this.shadowRoot.querySelector('.err');
    el.textContent = msg;
  }
}

customElements.define('wc-login', WcLogin);
