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
use ldap3::{LdapConn, Mod, Scope, SearchEntry};
use serde::Serialize;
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

pub fn build_router(cfg: Config) -> Router {
    let state = Arc::new(App { cfg: cfg.clone() });
    Router::new()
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
        .with_state(state)
        .fallback_service(ServeDir::new(&cfg.public_dir))
        .layer(middleware::from_fn(no_cache))
}

// ---------- хендлеры ----------

async fn health() -> &'static str {
    "ok"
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
