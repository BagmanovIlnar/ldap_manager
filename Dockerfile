# сборка: cargo build --release; рантайм: debian-slim, интерфейс внутри бинарника
FROM rust:1.100 AS build
WORKDIR /app
# кэш зависимостей: фиктивные исходники → cargo build → реальные исходники (touch заставит пересобрать крейт)
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo "fn main(){}" > src/main.rs && echo "" > src/lib.rs && cargo build --release
COPY src ./src
# «Обновление»: время и коммит сборки (build.rs кладёт их в бинарник); комментарий — отдельной строкой: Dockerfile не умеет в конце инструкции
COPY build.rs ./
# интерфейс внутри бинарника (src/assets.rs) — файлы нужны на этапе сборки
COPY public ./public
RUN touch src/main.rs src/lib.rs && cargo build --release

FROM debian:bookworm-slim
# каталог бинарника пишется от app: кнопка «Обновить» подменяет файл
RUN useradd -r app && mkdir -p /srv/app && chown app /srv/app
# веб-интерфейс — внутри бинарника (src/assets.rs): кнопка «Обновить» подменяет только бинарник, интерфейс должен приезжать с ним
COPY --from=build /app/target/release/ldap_manager /srv/app/ldap_manager
ENV BIND_ADDR=0.0.0.0:8080
EXPOSE 8080
USER app
ENTRYPOINT ["/srv/app/ldap_manager"]
