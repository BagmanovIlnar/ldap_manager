// HTTP-клиент: HTTP Basic из sessionStorage, LDAP-ошибки сервера → Error(message)
const KEY = 'ldap_auth';

// AD-каталог (Samba/Microsoft): userPassword там не пароль входа — UI прячет поля пароля
// лениво и один раз: первый вызов идёт уже с кредами (после входа), при импорте их ещё нет
let ad;
export const isAd = () => (ad ??= api('/api/search?base=&scope=base&attrs=vendorName')
  .then((r) => /samba|microsoft|active directory/i.test((r[0]?.attrs?.vendorName || []).join(' ')))
  .catch(() => false));

export const getCreds = () => {
  try { return JSON.parse(sessionStorage.getItem(KEY)); } catch { return null; }
};

export const setCreds = (c) =>
  c ? sessionStorage.setItem(KEY, JSON.stringify(c)) : sessionStorage.removeItem(KEY);

// типовые отказы Samba → человеческий текст (остальное показываем как есть)
const EXPLAIN = [
  [/check_password_restrictions/i, 'Пароль не проходит правила домена: не меньше 7 символов и хотя бы 3 типа из 4 — строчные буквы, заглавные, цифры, знаки.'],
  [/^LDAP 80: error in module samldb.*LDB_DELETE/, 'Samba не разрешает удалять системные учётные записи (Administrator, Guest, krbtgt).'],
  [/must use 'rename' operation instead/i, 'Имя записи (DN) меняется только операцией переименования — в редакторе это недоступно.'],
  [/not permitted to change the structural objectClass|seems to be unrelated to/i, 'Тип записи (objectClass) нельзя изменить после создания — удалите запись и создайте заново.'],
];

// любая ошибка API → модальное окно с текстом; OK (или Esc) закрывает
export function showError(msg) {
  for (const [re, text] of EXPLAIN) if (re.test(msg)) msg = text;
  document.getElementById('err-text').textContent = msg;
  if (!document.getElementById('dlg-error').open) document.getElementById('dlg-error').showModal();
}

// btoa не умеет юникод (пароли бывают кириллицей) — кодируем через TextEncoder
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

export async function api(path, { method = 'GET', body, quiet = false } = {}) { // quiet: без модального окна с ошибкой
  const c = getCreds();
  const headers = { 'Content-Type': 'application/json' };
  if (c) headers.Authorization = 'Basic ' + b64(`${c.dn}:${c.password}`);
  const r = await fetch(path, { method, headers, body });
  if (r.status === 401 && c) {
    setCreds(null);
    location.reload();
    throw new Error('сессия истекла');
  }
  // 204 No Content / пустое тело → null (иначе r.json() падает на пустом ответе)
  const text = await r.text();
  const data = text && r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text || null;
  if (!r.ok) { const msg = (data && data.error) || (typeof data === 'string' && data) || r.statusText; if (!quiet) showError(msg); throw Object.assign(new Error(msg), { status: r.status }); }
  return data;
}
