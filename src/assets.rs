// Веб-интерфейс внутри бинарника: кнопка «Обновить» (api::update_apply) подменяет только бинарник —
// файлы интерфейса должны приезжать вместе с ним. С диска их берут debug-сборка и явный PUBLIC_DIR
// (api::build_router): править без пересборки. Cache-Control ставит посредник no_cache.
// (путь, содержимое); тест следит, чтобы в public/ не появилось файла, не перечисленного здесь.
static ASSETS: &[(&str, &[u8])] = &[
    ("index.html", include_bytes!("../public/index.html")),
    ("css/base.css", include_bytes!("../public/css/base.css")),
    ("js/api.js", include_bytes!("../public/js/api.js")),
    ("js/app.js", include_bytes!("../public/js/app.js")),
    ("js/wc-entry.js", include_bytes!("../public/js/wc-entry.js")),
    ("js/wc-grid.js", include_bytes!("../public/js/wc-grid.js")),
    ("js/wc-group.js", include_bytes!("../public/js/wc-group.js")),
    ("js/wc-list.js", include_bytes!("../public/js/wc-list.js")),
    ("js/wc-login.js", include_bytes!("../public/js/wc-login.js")),
    ("js/wc-memberof.js", include_bytes!("../public/js/wc-memberof.js")),
];

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        _ => "text/javascript; charset=utf-8", // остальное в public/ — только скрипты
    }
}

pub async fn serve(uri: axum::http::Uri) -> axum::response::Response {
    use axum::http::{StatusCode, header};
    use axum::response::IntoResponse;
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    match ASSETS.iter().find(|a| a.0 == path) {
        Some((p, body)) => ([(header::CONTENT_TYPE, mime(p))], *body).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_public_file_is_embedded() {
        fn walk(d: &std::path::Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(d).unwrap() {
                let e = e.unwrap();
                if e.file_type().unwrap().is_dir() {
                    walk(&e.path(), out)
                } else {
                    out.push(e.path().to_string_lossy().replace('\\', "/"))
                }
            }
        }
        let mut files = vec![];
        walk("public".as_ref(), &mut files);
        files.retain(|f| !f.ends_with(".DS_Store"));
        files.sort();
        let mut listed: Vec<_> = ASSETS.iter().map(|a| format!("public/{}", a.0)).collect();
        listed.sort();
        assert_eq!(files, listed, "новый файл в public/ — добавь в ASSETS");
    }
}
