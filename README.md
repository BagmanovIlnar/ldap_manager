# LDAP Manager

Управление LDAP-каталогом: REST API на Rust, Swagger UI, фронт на чистом JS
(web-components + shadow DOM) в `public/`. Один бинарь, без npm/бандлеров.

## Быстрый старт

```sh
LDAP_URL=ldap://адрес-вашего-каталога:389 LDAP_BASE_DN=DC=home,DC=arpa docker compose up --build
```

Compose поднимает только веб-менеджер; каталог (OpenLDAP, Samba AD DC и т.п.) — ваш,
указывается через `LDAP_URL` / `LDAP_BASE_DN`. Вход в UI — DN (или UPN для AD) и пароль
любого пользователя каталога: права определяет сам LDAP (pass-through bind).

- UI: http://localhost:8080
- Swagger: http://localhost:8080/swagger-ui

## Конфиг (env)

| Переменная | По умолчанию | Описание |
|---|---|---|
| `LDAP_URL` | `ldap://127.0.0.1:389` | `ldap://` или `ldaps://` |
| `LDAP_BASE_DN` | — (обязательна) | корневой DN каталога |
| `BIND_ADDR` | `0.0.0.0:8080` | адрес HTTP-сервера |
| `PUBLIC_DIR` | `public` | каталог статики. В release-сборке интерфейс внутри бинарника (обновляется кнопкой «Обновить» вместе с ним); перемененная берёт его с диска — как и debug-сборка (`cargo run`), где это нужно для правки без пересборки |
| `ADMIN_GROUP` | `Domain Admins` | группа каталога, члены которой могут обновлять программу из браузера |

## Аутентификация

Pass-through: HTTP Basic (`DN:пароль`) из запроса используется как bind-креды к LDAP.
Ничего не хранится; права ровно те, что даёт LDAP под этим DN. HTTPS — терминировать
снаружи (reverse-proxy).

## Обновление программы

Пункт меню «Обновление»: при первом входе за заход приложение спрашивает у GitHub последний релиз и, если он новее установленной сборки, показывает уведомление справа вверху («Обновить»). Кнопка скачивает бинарник релиза, сверяет sha256, подменяет свой файл и перезапускается — контейнер должен иметь `restart: always` (в compose home_server так и есть). Данные не трогаются: у сервиса их нет.

- Релизы собирает CI (`.github/workflows/release.yml`): на каждый push в `main` — статический musl-бинарник + sha256, тег = короткий sha коммита. Сборка знает свой коммит (`build.rs`), поэтому «новее» = другой тег; docker-сборка без коммита сравнивает по времени.
- Обновлять могут только члены группы `ADMIN_GROUP` (по умолчанию «Domain Admins»); остальным каталог и так запрещает менять записи, но подмена бинарника — не LDAP-операция, поэтому проверка своя. Какой вход ни был бы (UPN, `DOMAIN\\user`, DN) — запись ищется через WhoAmI-операцию LDAP и `memberOf`.
- Обновить сам контейнер из образа — как раньше: `make build-ldapmanager && make up-ldapmanager`.

## API

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/health` | liveness, без auth |
| GET | `/api/version` | время и коммит сборки, без auth |
| GET | `/api/update/check` | последний релиз GitHub (член `ADMIN_GROUP`) |
| POST | `/api/update/apply` | скачать, проверить sha256, заменить бинарник и перезапуститься (член `ADMIN_GROUP`) |
| GET | `/api/whoami` | проверка bind |
| GET | `/api/search?base=&scope=sub\|one\|base&filter=&attrs=` | поиск |
| GET | `/api/entry?dn=` | запись целиком (`*`,`+`) |
| POST | `/api/entry` | создать `{dn, attrs, password?}`; пароль ставится той же операцией: AD — `unicodePwd` по ldaps, иначе `userPassword`; слабый пароль → запись не создаётся |
| PATCH | `/api/entry` | изменить `{dn, ops:[{op, attr, values}]}` |
| DELETE | `/api/entry?dn=` | удалить запись |
| POST | `/api/move` | переименовать / переместить `{dn, newrdn, new_parent?}` (LDAP ModifyDN); возвращает `{dn}` — новый DN |
| PUT | `/api/password?dn=` | `{password}`: в AD (Samba/Windows) — `unicodePwd` по `ldaps://…:636` (тип каталога — по rootDSE `vendorName`), в остальных каталогах — `userPassword` |

Ошибки LDAP маппятся в HTTP: `noSuchObject→404`, `invalidCredentials→401`,
`entryAlreadyExists→409`, нарушения схемы→`400`, прочее→`502`. Тело: `{"error": "..."}`.

## Фронт

`public/` — без сборки и зависимостей: native web-components c shadow DOM
(`wc-login`, `wc-tree`, `wc-entry`, `wc-entry-form`), hash-навигация по DN,
сессия в `sessionStorage`. Раздаётся тем же бинарем (`ServeDir`).
Вид — единый с hls_dl (тёмная тема, сайдбар с меню, акцент `#7b6cff`): все цвета — CSS-переменные
в `base.css`, компоненты берут их через `var(...)` из shadow DOM.

Меню в сайдбаре: **Дерево** (весь каталог сразу, раскрытый; `+`/`−` только сворачивает ветку,
клик по строке — карточка записи), **Пользователи** и **Группы** (все записи каталога одним
списком независимо от папки, поиск по подстроке, `+ Пользователь` / `+ Группа»), **`+`** —
свой блок с условием отображения (тип записи + подстрока имени → LDAP-фильтр; хранится в
`localStorage` браузера). В карточке записи: правка атрибутов, «Имя / папка…» (переименование
и перемещение). Ошибки сервера показываются модальным окном; для `Administrator`, `Guest`,
`krbtgt` удаление, блокировка и переименование отключены.

Что означает каждая ветка каталога AD и где что создавать — в README home_server,
раздел «Дерево каталога: что создано по умолчанию и где что создавать».

## Группы

Панель «Участники» появляется у записей с `objectClass`:

| objectClass | Каталог | Атрибут состава |
|---|---|---|
| `groupOfNames` | любой LDAP | `member` (DN) |
| `groupOfUniqueNames` | любой LDAP | `uniqueMember` |
| `posixGroup` | RFC 2307 (Unix) | `memberUid` |
| `group` | Active Directory (Samba AD) | `member` + бейдж типа |

У AD-групп рядом с заголовком показывается тип из `groupType`:
`security/distribution · global/domain local/universal`.

- **Создание группы**: вкладка «Группы» → «+ Группа» (подставляет `objectClass=group`,
  `groupType=-2147483646` = security/global, `sAMAccountName`; остаётся вписать имя) —
  или общая форма создания записи: `objectClass`, `cn`, для AD ещё `groupType`
  (`-2147483646` = security/global, `2` = distribution/global).
  Схему проверяет сервер: на OpenLDAP класс `group` не определён — LDAP вернёт
  objectClassViolation (400), создать нельзя; на Samba AD — создастся.
- **Смена типа security ↔ distribution**: редактор записи → изменить значение
  `groupType`. Встроенные (builtin) группы AD менять не даст — это нормально.
- **Пресеты**: в форме создания на AD-каталоге (rootDSE `vendorName` ∋ Samba/
  Microsoft) появляются кнопки «+ AD-группа (security)» и «+ AD-группа (рассылка)» —
  подставляют `objectClass` и `groupType`, остаётся вписать имя.
- **Членство**: у записи с заполненным `memberOf` (AD отдаёт сам) в диалоге
  появляется панель «🔗 Состоит в группах» со ссылками на группы. Только чтение.

## Smoke-тест и e2e

Тестовый OpenLDAP вынесен в `docker-compose.dev.yml`, основной compose его не содержит:

```sh
docker compose -f docker-compose.dev.yml up -d ldap
LDAP_URL=ldap://localhost:1389 LDAP_BASE_DN=dc=example,dc=org cargo test -- --ignored

docker compose -f docker-compose.dev.yml up -d --build   # ldap + app на :8080
node e2e/group-e2e.js                                     # playwright e2e
```

e2e против OpenLDAP проверяет и запрет AD-групп: POST с `objectClass=group`
должен вернуть 400 (LDAP 21/65 — класс не определён в схеме). Проверка против
Samba AD — вручную:
`samba-tool group add testgrp`, открыть группу в UI (бейдж security), добавить
участника, поменять `groupType`.
