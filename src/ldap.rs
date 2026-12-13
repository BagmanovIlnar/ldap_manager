use crate::api::ApiError;
use crate::models::Entry;
use axum::http::StatusCode;
use ldap3::{LdapConn, LdapConnSettings, LdapError, ResultEntry, SearchEntry};

/// Выполняет замыкание на синхронном LDAP-соединении в отдельном потоке,
/// с bind по переданным кредам (pass-through аутентификация).
pub async fn with_ldap<T, F>(url: String, dn: &str, pass: &str, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce(&mut LdapConn) -> Result<T, LdapError> + Send + 'static,
{
    ldap_run(url, dn, pass, false, f).await
}

/// То же, но по TLS: Samba меняет пароль (unicodePwd) только по шифрованному соединению.
/// Адрес пересчитывается на ldaps://IP того же сервера:636 (детали — в ldap_run).
pub async fn with_ldap_tls<T, F>(url: String, dn: &str, pass: &str, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce(&mut LdapConn) -> Result<T, LdapError> + Send + 'static,
{
    ldap_run(url, dn, pass, true, f).await
}

async fn ldap_run<T, F>(url: String, dn: &str, pass: &str, tls: bool, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce(&mut LdapConn) -> Result<T, LdapError> + Send + 'static,
{
    // ldap://host:389 → ldaps://ip:636. Именно по IP: rustls отправляет имя как SNI, а GnuTLS в Samba
    // обрывает соединение, если в имени есть «_» (service_samba_addc); ponytail: порт всегда 636
    let url = if tls {
        let rest = url.split("://").nth(1).unwrap_or(&url);
        let host = rest.split([':', '/']).next().unwrap_or(rest).to_string();
        let ip = tokio::net::lookup_host((host.as_str(), 636))
            .await
            .ok()
            .and_then(|mut a| a.find(|a| a.is_ipv4()))
            .map(|a| a.ip());
        match ip {
            Some(ip) => format!("ldaps://{ip}:636"),
            None => format!("ldaps://{host}:636"),
        }
    } else {
        url
    };
    let (dn, pass) = (dn.to_string(), pass.to_string());
    tokio::task::spawn_blocking(move || {
        // ponytail: новое соединение на каждый запрос; пул — когда упрёмся в latency
        // ponytail: сертификат DC самоподписанный (dc1.home.arpa), а соединяемся с service_samba_addc —
        // поэтому не проверяется; проверка — когда появится нормальный сертификат
        let mut conn = if tls {
            let settings = LdapConnSettings::new().set_no_tls_verify(true);
            LdapConn::with_settings(settings, &url).map_err(map_ldap_err)?
        } else {
            LdapConn::new(&url).map_err(map_ldap_err)?
        };
        conn.simple_bind(&dn, &pass)
            .map_err(map_ldap_err)?
            .success()
            .map_err(map_ldap_err)?;
        let out = f(&mut conn).map_err(map_ldap_err)?;
        let _ = conn.unbind();
        Ok::<T, ApiError>(out)
    })
    .await
    .map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("join error: {e}"),
        )
    })?
}

/// Коды ошибок LDAP → HTTP
pub(crate) fn map_ldap_err(e: LdapError) -> ApiError {
    match e {
        LdapError::LdapResult { result } => {
            let status = match result.rc {
                32 => StatusCode::NOT_FOUND,    // noSuchObject
                49 => StatusCode::UNAUTHORIZED, // invalidCredentials
                68 => StatusCode::CONFLICT,     // entryAlreadyExists
                // схема/синтаксис: invalidAttributeSyntax, attributeOrValueExists,
                // invalidDNSyntax, namingViolation, objectClassViolation, notAllowedOn*, other
                19 | 20 | 21 | 34 | 64 | 65 | 66 | 69 | 71 | 80 => StatusCode::BAD_REQUEST,
                _ => StatusCode::BAD_GATEWAY,
            };
            ApiError::new(status, format!("LDAP {}: {}", result.rc, result.text))
        }
        e => ApiError::new(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

pub(crate) fn to_entry(re: ResultEntry) -> Entry {
    let se = SearchEntry::construct(re);
    // HashMap → BTreeMap: стабильный (алфавитный) порядок атрибутов в JSON
    Entry {
        dn: se.dn,
        attrs: se.attrs.into_iter().collect(),
    }
}
