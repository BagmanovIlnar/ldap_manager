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

// btoa не умеет юникод (пароли бывают кириллицей) — кодируем через TextEncoder
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

export async function api(path, { method = 'GET', body } = {}) {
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
  if (!r.ok) throw new Error((data && data.error) || r.statusText);
  return data;
}
