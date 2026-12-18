use crate::assets;
use crate::ldap::{to_entry, with_ldap, with_ldap_tls};
use crate::models::*;
use axum::extract::{Query, Request, State};
use axum::http::{
    HeaderMap, HeaderValue, StatusCode, header::AUTHORIZATION, header::CACHE_CONTROL,
};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use ldap3::exop::{WhoAmI as WhoAmIEx, WhoAmIResp}; // отклик WhoAmI-операции; имя WhoAmI занято моделью /api/whoami
use ldap3::{LdapConn, Mod, Scope, SearchEntry};
use serde::Serialize;
use serde_json::json;
use std::collections::HashSet;
use std::sync::Arc;
use tower_http::services::ServeDir;
use utoipa::openapi::Components;
use utoipa::openapi::security::{Http, HttpAuthScheme, SecurityScheme};
use utoipa::{Modify, OpenApi};
use utoipa_swagger_ui::SwaggerUi;

#[derive(Clone)]
pub struct Config {
    pub ldap_url: String,
    pub base_dn: String,
    pub bind_addr: String,
    pub public_dir: String,
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            ldap_url: std::env::var("LDAP_URL").unwrap_or_else(|_| "ldap://127.0.0.1:389".into()),
            base_dn: std::env::var("LDAP_BASE_DN").expect("env LDAP_BASE_DN обязателен"),
            bind_addr: std::env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:8080".into()),
            public_dir: std::env::var("PUBLIC_DIR").unwrap_or_else(|_| "public".into()),
        }
    }
}

pub struct App {
    pub cfg: Config,
}

// ---------- ошибки ----------

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct ApiErrorBody {
    pub error: String,
}

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    body: ApiErrorBody,
}

impl ApiError {
    pub fn new(status: StatusCode, error: impl Into<String>) -> Self {
        Self {
            status,
            body: ApiErrorBody {
                error: error.into(),
            },
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}

type ApiResult<T> = Result<T, ApiError>;

// ---------- auth: HTTP Basic → LDAP bind ----------

fn creds(headers: &HeaderMap) -> ApiResult<(String, String)> {
    let h = headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .filter(|v| v.starts_with("Basic "))
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::UNAUTHORIZED,
                "нужен HTTP Basic: Authorization: Basic base64(DN:пароль)",
            )
        })?;
    let raw = B64
        .decode(&h[6..])
        .map_err(|_| ApiError::new(StatusCode::UNAUTHORIZED, "битый base64 в Authorization"))?;
    let s = String::from_utf8(raw)
        .map_err(|_| ApiError::new(StatusCode::UNAUTHORIZED, "Authorization не UTF-8"))?;
    let (dn, pass) = s
        .split_once(':')
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "формат Basic: DN:пароль"))?;
    Ok((dn.into(), pass.into()))
}

// ---------- OpenAPI ----------

#[derive(OpenApi)]
#[openapi(
    info(title = "LDAP Manager API"),
    paths(
        whoami,
        search,
        get_entry,
        create_entry,
        modify_entry,
        delete_entry,
        move_entry,
        change_password
    ),
    components(schemas(
        Entry,
        CreateEntry,
        ModifyOp,
        ModifyEntry,
        MoveEntry,
        MovedEntry,
        PasswordChange,
        WhoAmI,
        ApiErrorBody
    )),
    security(("basic_auth" = [])),
    modifiers(&SecurityAddon)
)]
struct ApiDoc;

/// Swagger UI: кнопка Authorize с HTTP Basic
struct SecurityAddon;

impl Modify for SecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.get_or_insert_with(Components::default);
        components.add_security_scheme(
            "basic_auth",
            SecurityScheme::Http(Http::new(HttpAuthScheme::Basic)),
        );
    }
}

// статика без агрессивного кэша: браузер всегда перепроверяет по ETag (304),
// иначе после обновления приложения у пользователя остаётся старый JS
async fn no_cache(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    res.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    res
}

/// интерфейс с диска (debug-сборка или явный PUBLIC_DIR); иначе он внутри бинарника (assets)
pub fn ui_from_disk() -> bool {
    cfg!(debug_assertions) || std::env::var_os("PUBLIC_DIR").is_some_and(|v| !v.is_empty())
}

pub fn build_router(cfg: Config) -> Router {
    let state = Arc::new(App { cfg: cfg.clone() });
    let router = Router::new()
        .merge(SwaggerUi::new("/swagger-ui").url("/api/openapi.json", ApiDoc::openapi()))
        .route("/api/health", get(health))
        .route("/api/whoami", get(whoami))
        .route("/api/search", get(search))
        .route(
            "/api/entry",
            get(get_entry)
                .post(create_entry)
                .patch(modify_entry)
                .delete(delete_entry),
        )
        .route("/api/move", post(move_entry))
        .route("/api/password", put(change_password))
        .route("/api/version", get(version))
        .route("/api/update/check", get(update_check))
        .route("/api/update/apply", post(update_apply))
        .with_state(state);
    // «Обновить» подменяет только бинарник — интерфейс внутри него должен приезжать вместе с ним; с диска — только для разработки
    let router = if ui_from_disk() {
        router.fallback_service(ServeDir::new(&cfg.public_dir))
    } else {
        router.fallback(assets::serve)
    };
    router.layer(middleware::from_fn(no_cache))
}

// ---------- хендлеры ----------

async fn health() -> &'static str {
    "ok"
}

// ---------- обновление программы из браузера: последний релиз GitHub (CI собирает статический бинарник на каждый push в main) ----------

const UPDATE_URL: &str = "https://github.com/BagmanovIlnar/ldap_manager";
const UPDATE_ASSET: &str = "ldap_manager-x86_64-unknown-linux-musl"; // единственная архитектура, под которую CI собирает бинарник

fn version_json() -> serde_json::Value {
    json!({ "built": env!("BUILD_TIME").parse::<u64>().unwrap_or(0), "sha": env!("BUILD_SHA"), "url": UPDATE_URL, "asset": UPDATE_ASSET })
}

async fn version() -> Json<serde_json::Value> {
    Json(version_json())
}

// owner/repo из ссылки на GitHub-репозиторий
fn gh_repo(url: &str) -> Option<(String, String)> {
    let rest = url.trim().trim_end_matches('/').trim_end_matches(".git").strip_prefix("https://github.com/")?;
    let mut it = rest.split('/');
    Some((it.next()?.to_string(), it.next()?.to_string()))
}

// админ = член группы ADMIN_GROUP (по умолчанию «Domain Admins»): остальное каталог запрещает сам,
// а подмена бинарника — не LDAP-операция, каталог её не увидит
fn admin_group() -> String {
    std::env::var("ADMIN_GROUP").unwrap_or_else(|_| "Domain Admins".into())
}

// членство по первому RDN значения memberOf (CN=Группа,CN=Users,…), без учёта регистра
fn in_group(member_of: &[String], group: &str) -> bool {
    let cn = format!("cn={}", group.to_ascii_lowercase());
    member_of.iter().any(|g| g.split(',').next().unwrap_or("").trim().to_ascii_lowercase() == cn)
}

async fn need_admin(app: &App, dn: &str, pass: &str) -> ApiResult<()> {
    let group = admin_group();
    let g = group.clone();
    let base = app.cfg.base_dn.clone();
    with_ldap(app.cfg.ldap_url.clone(), dn, pass, move |conn| {
        // кто я — спрашиваем у сервера: вход бывает по UPN или DOMAIN\\user, а не по DN.
        // OpenLDAP отвечает «dn:CN=…» или просто DN; Samba — «u:ДОМЕН\\логин» → её запись ищем по учётному имени
        let me = conn.extended(WhoAmIEx)?.success()?.0.parse::<WhoAmIResp>().authzid;
        let me = me.trim();
        let me = me.strip_prefix("dn:").unwrap_or(me).trim();
        let (at, scope, filter) = if me.split(',').next().is_some_and(|rdn| rdn.contains('=')) {
            (me.to_string(), Scope::Base, "(objectClass=*)".to_string())
        } else {
            let name = me.rsplit([':', '\\']).next().unwrap_or("").trim();
            if name.is_empty() || name.contains(['*', '(', ')', '\\', '\0']) {
                return Ok(false); // странное имя — фильтр не строим
            }
            (base, Scope::Subtree, format!("(|(sAMAccountName={name})(uid={name}))"))
        };
        // своей записи может не быть (rootdn OpenLDAP) или memberOf не заполнен — это «не админ», а не сбой
        let groups = conn
            .search(&at, scope, &filter, vec!["memberOf"])?
            .success()
            .map(|(rs, _)| rs.into_iter().next().map(|r| SearchEntry::construct(r).attrs.remove("memberOf").unwrap_or_default()).unwrap_or_default())
            .unwrap_or_default();
        Ok(in_group(&groups, &g))
    })
    .await
    .and_then(|member| if member { Ok(()) } else { Err(ApiError::new(StatusCode::FORBIDDEN, format!("обновлять программу может только член группы «{group}»"))) })
}

// последний релиз; ошибка GitHub → 502 с текстом (в интерфейсе видна причина)
async fn latest_release(url: &str) -> ApiResult<serde_json::Value> {
    let Some((o, r)) = gh_repo(url) else {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("не понял ссылку репозитория: {url}")));
    };
    let res = reqwest::Client::new()
        .get(format!("https://api.github.com/repos/{o}/{r}/releases/latest"))
        .header(reqwest::header::USER_AGENT, "ldap_manager")
        .send()
        .await
        .map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, format!("GitHub недоступен: {e}")))?;
    let st = res.status();
    if !st.is_success() {
        let t: String = res.text().await.unwrap_or_default().chars().take(300).collect();
        return Err(ApiError::new(StatusCode::BAD_GATEWAY, format!("GitHub {st}: {t}")));
    }
    let body = res.bytes().await.map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, format!("GitHub: {e}")))?;
    Ok(serde_json::from_slice(&body).unwrap_or_default())
}

async fn update_check(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult<Json<serde_json::Value>> {
    let (dn, pass) = creds(&headers)?;
    need_admin(&app, &dn, &pass).await?;
    let j = latest_release(UPDATE_URL).await?;
    Ok(Json(json!({ "version": version_json(), "release": {
        "tag": j["tag_name"], "name": j["name"], "published_at": j["published_at"], "page": j["html_url"],
        "assets": j["assets"].as_array().map(|a| a.iter().map(|x| json!({ "name": x["name"], "size": x["size"], "url": x["browser_download_url"] })).collect::<Vec<_>>()).unwrap_or_default() } })))
}

// скачивает бинарник последнего релиза, сверяет sha256, подменяет свой файл и через полторы секунды выходит — рестарт-политика контейнера поднимает новую версию
async fn update_apply(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let (dn, pass) = match creds(&headers) {
        Ok(c) => c,
        Err(e) => return e.into_response(),
    };
    if let Err(e) = need_admin(&app, &dn, &pass).await {
        return e.into_response();
    }
    let j = match latest_release(UPDATE_URL).await {
        Ok(j) => j,
        Err(e) => return e.into_response(),
    };
    let asset = |name: &str| j["assets"].as_array().and_then(|a| a.iter().find(|x| x["name"] == name)).map(|x| (x["browser_download_url"].as_str().unwrap_or("").to_string(), x["size"].as_u64().unwrap_or(0)));
    let Some((bin_url, bin_size)) = asset(UPDATE_ASSET) else {
        return (StatusCode::BAD_GATEWAY, format!("в последнем релизе нет {UPDATE_ASSET}")).into_response();
    };
    let Some((sum_url, _)) = asset(&format!("{UPDATE_ASSET}.sha256")) else {
        return (StatusCode::BAD_GATEWAY, format!("в последнем релизе нет {UPDATE_ASSET}.sha256")).into_response();
    };
    let client = reqwest::Client::new();
    let get = |u: &str| client.get(u).header(reqwest::header::USER_AGENT, "ldap_manager").timeout(std::time::Duration::from_secs(600)).send();
    let bin = match get(&bin_url).await {
        Ok(r) if r.status().is_success() => r.bytes().await.unwrap_or_default(),
        Ok(r) => return (StatusCode::BAD_GATEWAY, format!("файл {UPDATE_ASSET}: GitHub {}", r.status())).into_response(),
        Err(e) => return (StatusCode::BAD_GATEWAY, format!("файл {UPDATE_ASSET}: {e}")).into_response(),
    };
    if bin.len() as u64 != bin_size {
        return (StatusCode::BAD_GATEWAY, format!("файл {UPDATE_ASSET}: скачалось {} байт вместо {bin_size}", bin.len())).into_response();
    }
    let want = match get(&sum_url).await {
        Ok(r) if r.status().is_success() => r.text().await.unwrap_or_default(),
        _ => return (StatusCode::BAD_GATEWAY, "не получил sha256").into_response(),
    };
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, format!("путь к своему бинарнику: {e}")).into_response(),
    };
    if let Err(e) = install(bin.to_vec(), &want, &exe) {
        return (StatusCode::INTERNAL_SERVER_ERROR, e).into_response();
    }
    println!("update: установлен релиз {} ({bin_size} байт) — перезапуск", j["tag_name"].as_str().unwrap_or("?"));
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        std::process::exit(0);
    });
    Json(json!({ "ok": true, "tag": j["tag_name"] })).into_response()
}

// пишет <бинарник>.new, проверяет sha256 (файл вида «<hex>  <имя>»), переименовывает поверх работающего файла
fn install(bin: Vec<u8>, sha256_line: &str, exe: &std::path::Path) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let sum: String = Sha256::digest(&bin).iter().map(|b| format!("{b:02x}")).collect();
    let want = sha256_line.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    if want != sum {
        return Err(format!("sha256 не совпал: ожидался {want}, получен {sum}"));
    }
    let tmp = exe.with_extension("new");
    std::fs::write(&tmp, &bin).map_err(|e| format!("запись {}: {e}", tmp.display()))?;
    let mut p = std::fs::metadata(&tmp).map_err(|e| e.to_string())?.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        p.set_mode(0o755);
    }
    std::fs::set_permissions(&tmp, p).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, exe).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("заменить {}: {e}", exe.display())
    })
}

#[utoipa::path(
    get,
    path = "/api/whoami",
    security(("basic_auth" = [])),
    responses((status = 200, body = WhoAmI), (status = 401, body = ApiErrorBody))
)]
async fn whoami(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult<Json<WhoAmI>> {
    let (dn, pass) = creds(&headers)?;
    with_ldap(app.cfg.ldap_url.clone(), &dn, &pass, |_| Ok(())).await?;
    Ok(Json(WhoAmI {
        dn,
        base_dn: app.cfg.base_dn.clone(),
    }))
}

#[utoipa::path(
    get,
    path = "/api/search",
    params(SearchQuery),
    security(("basic_auth" = [])),
    responses(
        (status = 200, body = [Entry]),
        (status = 400, body = ApiErrorBody),
        (status = 401, body = ApiErrorBody),
        (status = 502, body = ApiErrorBody)
    )
)]
async fn search(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(q): Query<SearchQuery>,
) -> ApiResult<Json<Vec<Entry>>> {
    let (dn, pass) = creds(&headers)?;
    let base = q.base.unwrap_or_else(|| app.cfg.base_dn.clone());
    let filter = q.filter.unwrap_or_else(|| "(objectClass=*)".into());
    if !filter.starts_with('(') || !filter.ends_with(')') {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "filter должен быть LDAP-фильтром вида (objectClass=*)",
        ));
    }
    let attrs: Vec<String> = q
        .attrs
        .map(|s| {
            s.split(',')
                .map(|a| a.trim().to_string())
                .filter(|a| !a.is_empty())
                .collect()
        })
        .unwrap_or_else(|| vec!["*".into(), "+".into()]);
    let scope = match q.scope.as_deref() {
        Some("one") => Scope::OneLevel,
        Some("base") => Scope::Base,
        _ => Scope::Subtree,
    };
    let entries = with_ldap(app.cfg.ldap_url.clone(), &dn, &pass, move |conn| {
        let (rs, _) = conn.search(&base, scope, &filter, attrs)?.success()?;
        Ok(rs.into_iter().map(to_entry).collect::<Vec<_>>())
    })
    .await?;
    Ok(Json(entries))
}

#[utoipa::path(
    get,
    path = "/api/entry",
    params(EntryQuery),
    security(("basic_auth" = [])),
    responses(
        (status = 200, body = Entry),
        (status = 401, body = ApiErrorBody),
        (status = 404, body = ApiErrorBody),
        (status = 502, body = ApiErrorBody)
    )
)]
async fn get_entry(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(q): Query<EntryQuery>,
) -> ApiResult<Json<Entry>> {
    let (dn, pass) = creds(&headers)?;
    let target = q.dn;
    let entry = with_ldap(app.cfg.ldap_url.clone(), &dn, &pass, move |conn| {
        let (mut rs, _) = conn
            .search(&target, Scope::Base, "(objectClass=*)", vec!["*", "+"])?
            .success()?;
        Ok(rs.pop().map(to_entry))
    })
    .await?;
    entry
        .map(Json)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "запись не найдена"))
}

#[utoipa::path(
    post,
    path = "/api/entry",
    request_body(content = CreateEntry),
    security(("basic_auth" = [])),
    responses(
        (status = 201, body = Entry),
        (status = 400, body = ApiErrorBody),
        (status = 401, body = ApiErrorBody),
        (status = 409, body = ApiErrorBody),
        (status = 502, body = ApiErrorBody)
    )
)]
async fn create_entry(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<CreateEntry>,
) -> ApiResult<(StatusCode, Json<Entry>)> {
    let (dn, pass) = creds(&headers)?;
    if body.dn.is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "dn обязателен"));
    }
    if !body.attrs.contains_key("objectClass") {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "attrs должен содержать objectClass",
        ));
    }
    let entry = Entry {
        dn: body.dn.clone(),
        attrs: body.attrs.clone(),
    };
    // имена и значения — байтами: иначе в один add не смешать текст с unicodePwd (Vec<u8>)
    let mut attrs: Vec<(Vec<u8>, HashSet<Vec<u8>>)> = body
        .attrs
        .into_iter()
        .map(|(k, v)| {
            (
                k.into_bytes(),
                v.into_iter().map(String::into_bytes).collect(),
            )
        })
        .collect();
    let new_dn = body.dn;
    let with_pw = body.password.as_ref().is_some_and(|p| !p.is_empty());
    let pw = body.password.filter(|p| !p.is_empty());
    let ad = match &pw {
        Some(_) => is_ad(app.cfg.ldap_url.clone(), &dn, &pass).await?,
        None => false,
    };
    if let Some(pw) = pw {
        let (name, value) = if ad {
            ("unicodePwd", ad_password(&pw))
        } else {
            ("userPassword", pw.into_bytes())
        };
        attrs.push((name.as_bytes().to_vec(), HashSet::from([value])));
    }
    let add = move |conn: &mut LdapConn| {
        conn.add(&new_dn, attrs)?.success()?;
        Ok(())
    };
    let res = if ad {
        // Samba принимает unicodePwd только по шифрованному соединению
        with_ldap_tls(app.cfg.ldap_url.clone(), &dn, &pass, add).await
    } else {
        with_ldap(app.cfg.ldap_url.clone(), &dn, &pass, add).await
    };
    // с паролем add падает целиком — говорим прямо, что записи нет (иначе ищут «а куда делся пользователь»)
    res.map_err(|e| {
        if with_pw {
            return ApiError::new(e.status, format!("Запись не создана. {}", e.body.error));
        }
        e
    })?;
    Ok((StatusCode::CREATED, Json(entry)))
}

/// AD ли каталог: rootDSE `vendorName` содержит Samba / Microsoft / Active Directory
async fn is_ad(url: String, dn: &str, pass: &str) -> ApiResult<bool> {
    let vendor = with_ldap(url, dn, pass, |conn| {
        let (rs, _) = conn
            .search("", Scope::Base, "(objectClass=*)", vec!["vendorName"])?
            .success()?;
        Ok(rs
            .into_iter()
            .next()
            .and_then(|r| SearchEntry::construct(r).attrs.remove("vendorName"))
            .map(|v| v.join(" "))
            .unwrap_or_default())
    })
    .await?;
    let v = vendor.to_lowercase();
    Ok(v.contains("samba") || v.contains("microsoft") || v.contains("active directory"))
}

/// unicodePwd для AD: UTF-16LE в кавычках (RFC 3062, § 2.4)
fn ad_password(pw: &str) -> Vec<u8> {
    format!("\"{pw}\"")
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect()
}

#[utoipa::path(
    patch,
    path = "/api/entry",
    request_body(content = ModifyEntry),
    security(("basic_auth" = [])),
    responses(
        (status = 204),
        (status = 400, body = ApiErrorBody),
        (status = 401, body = ApiErrorBody),
        (status = 404, body = ApiErrorBody),
        (status = 502, body = ApiErrorBody)
    )
)]
async fn modify_entry(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<ModifyEntry>,
) -> ApiResult<StatusCode> {
    let (dn, pass) = creds(&headers)?;
    if body.dn.is_empty() || body.ops.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "нужны dn и непустой ops",
        ));
    }
    let mut mods = Vec::with_capacity(body.ops.len());
    for op in &body.ops {
        if op.attr.is_empty() {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "в ops есть пустой attr",
            ));
        }
        let vals: HashSet<String> = op.values.iter().cloned().collect();
        match op.op.as_str() {
            "add" if !op.values.is_empty() => mods.push(Mod::Add(op.attr.clone(), vals)),
            "replace" => mods.push(Mod::Replace(op.attr.clone(), vals)),
            "delete" => mods.push(Mod::Delete(op.attr.clone(), vals)),
            _ => {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "op ∈ {add, replace, delete}; add требует непустой values",
                ));
            }
        }
    }
    let target = body.dn;
    with_ldap(app.cfg.ldap_url.clone(), &dn, &pass, move |conn| {
        conn.modify(&target, mods)?.success().map(|_| ())
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    delete,
    path = "/api/entry",
    params(EntryQuery),
    security(("basic_auth" = [])),
    responses(
        (status = 204),
        (status = 401, body = ApiErrorBody),
        (status = 404, body = ApiErrorBody),
        (status = 502, body = ApiErrorBody)
    )
)]
async fn delete_entry(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(q): Query<EntryQuery>,
) -> ApiResult<StatusCode> {
    let (dn, pass) = creds(&headers)?;
    let target = q.dn;
    with_ldap(app.cfg.ldap_url.clone(), &dn, &pass, move |conn| {
        conn.delete(&target)?.success().map(|_| ())
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/api/move",
    request_body(content = MoveEntry),
    security(("basic_auth" = [])),
    responses(
        (status = 200, body = MovedEntry),
        (status = 400, body = ApiErrorBody),
        (status = 401, body = ApiErrorBody),
        (status = 404, body = ApiErrorBody),
        (status = 502, body = ApiErrorBody)
    )
)]
/// Переименовать (новый RDN) и/или переместить (новый родительский DN); возвращает новый DN.
/// Samba требует удалять старый RDN (delete_old_rdn = true), иначе «Old RDN must be deleted».
async fn move_entry(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<MoveEntry>,
) -> ApiResult<Json<MovedEntry>> {
    let (dn, pass) = creds(&headers)?;
    let rdn = body.newrdn.trim().to_string();
    let new_parent = body
        .new_parent
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if body.dn.is_empty() || !rdn.contains('=') || rdn.contains(',') {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "нужны dn и newrdn вида CN=имя (RDN, без запятых)",
        ));
    }
    let parent = new_parent.clone().unwrap_or_else(|| {
        body.dn
            .split_once(',')
            .map_or_else(String::new, |(_, p)| p.to_string())
    });
    let new_dn = format!("{rdn},{parent}");
    let target = body.dn;
    with_ldap(app.cfg.ldap_url.clone(), &dn, &pass, move |conn| {
        conn.modifydn(&target, &rdn, true, new_parent.as_deref())?
            .success()
            .map(|_| ())
    })
    .await?;
    Ok(Json(MovedEntry { dn: new_dn }))
}

#[utoipa::path(
    put,
    path = "/api/password",
    params(EntryQuery),
    request_body(content = PasswordChange),
    security(("basic_auth" = [])),
    responses(
        (status = 204),
        (status = 400, body = ApiErrorBody),
        (status = 401, body = ApiErrorBody),
        (status = 502, body = ApiErrorBody)
    )
)]
async fn change_password(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(q): Query<EntryQuery>,
    Json(body): Json<PasswordChange>,
) -> ApiResult<StatusCode> {
    let (dn, pass) = creds(&headers)?;
    if body.password.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "password обязателен",
        ));
    }
    let target = q.dn;
    let pw = body.password;
    let url = app.cfg.ldap_url.clone();
    // AD (Samba/Windows) хранит пароль в unicodePwd и принимает его только по шифрованному
    // соединению (ldaps:636); в остальных каталогах — userPassword.
    let ad = is_ad(url.clone(), &dn, &pass).await?;
    if ad {
        with_ldap_tls(url, &dn, &pass, move |conn| {
            conn.modify(
                &target,
                vec![Mod::Replace("unicodePwd".into(), HashSet::from([ad_password(&pw)]))],
            )?
            .success()
            .map(|_| ())
        })
        .await?;
    } else {
        // ponytail: замена userPassword вместо exop PasswordModify; exop — когда нужен
        // серверный хэш или проверка старого пароля
        with_ldap(url, &dn, &pass, move |conn| {
            conn.modify(
                &target,
                vec![Mod::Replace("userPassword".into(), HashSet::from([pw]))],
            )?
            .success()
            .map(|_| ())
        })
        .await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod update_tests {
    use super::*;

    #[test]
    fn gh_repo_parses_owner_and_repo() {
        let (o, r) = gh_repo("https://github.com/BagmanovIlnar/ldap_manager").unwrap();
        assert_eq!((o.as_str(), r.as_str()), ("BagmanovIlnar", "ldap_manager"));
        assert_eq!(gh_repo(" https://github.com/a/b.git/ "), Some(("a".into(), "b".into())));
        assert_eq!(gh_repo("https://gitlab.com/a/b"), None);
        assert_eq!(gh_repo("https://github.com/a"), None);
    }

    #[test]
    fn in_group_matches_first_rdn_case_insensitively() {
        let groups = [
            "CN=Domain Admins,CN=Users,DC=home,DC=arpa".to_string(),
            "CN=Пользователи,CN=Builtin,DC=home,DC=arpa".to_string(),
        ];
        assert!(in_group(&groups, "Domain Admins"));
        assert!(in_group(&groups, "domain admins"));
        assert!(in_group(&groups, "Пользователи"));
        assert!(!in_group(&groups, "Administrators"), "вложенные группы не раскрываются");
        assert!(!in_group(&[], "Domain Admins"));
    }

    #[test]
    fn install_replaces_binary_only_with_matching_sha256() {
        use sha2::{Digest, Sha256};
        let dir = std::env::temp_dir().join(format!("ldap-manager-install-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("ldap_manager");
        std::fs::write(&exe, b"old").unwrap();
        let bin = b"new binary".to_vec();
        let sum: String = Sha256::digest(&bin).iter().map(|b| format!("{b:02x}")).collect();
        let line = format!("{sum}  ldap_manager-x86_64-unknown-linux-musl\n");
        assert!(install(bin.clone(), "0000  x", &exe).is_err());
        assert_eq!(std::fs::read(&exe).unwrap(), b"old", "при неверной сумме файл не тронут");
        assert!(!dir.join("ldap_manager.new").exists());
        install(bin.clone(), &line, &exe).unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), bin, "переименован поверх");
        assert!(!dir.join("ldap_manager.new").exists(), "временный файл не остался");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&exe).unwrap().permissions().mode() & 0o777, 0o755);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
