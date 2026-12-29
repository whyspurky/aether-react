<!-- reviewed: 2026-12-29 -->
# contributing

## что нужно

- node js 20 или новее
- rust stable
- windows 10 1809 или новее, webview2
- для wreq/boringssl: cmake, nasm и libclang в PATH или `LIBCLANG_PATH`

## запуск

```bash
npm ci
npm run tauri:dev
```

первая сборка rust долгая, дальше из кеша

## проверки перед pr

```bash
npm run check
npm test
cargo check --manifest-path src-tauri/Cargo.toml --locked
cargo test --manifest-path src-tauri/Cargo.toml --lib --locked
```

`npm run check` это строгий typescript, unused переменные не проходят. тесты фронта лежат в `src` и запускаются через vitest, rust-тесты через `cargo test`. перед pr сверяй результаты с актуальным прогоном, а не с устаревшими числами в других документах

## стиль

- код английский, комментарии и ui русские, строчными
- коммиты: один логический смысл на коммит, формат Conventional Commits, типы, scope и примеры в [docs/public/commits.md](./docs/public/commits.md)
- `title=` не используем, для доступности `aria-label`
- цвета только через css переменные, accent через `var(--accent-primary)`

## где обсуждать

- баги и предложения: github issues
- быстрые вопросы: telegram канал https://t.me/aether_player

## документация

- [README.md](./README.md) входная точка
- [docs/public/index.md](./docs/public/index.md) обзор для контрибьюторов
- [md/ROADMAP.md](./md/ROADMAP.md), [md/BUGS.md](./md/BUGS.md), [md/CHANGELOG.md](./md/CHANGELOG.md)

## про тесты

есть rust unit-тесты, vitest для фронта и typecheck. перед крупной правкой проверь актуальный прогон тестов; новые падения не списывай на старые без причины
