<!-- reviewed: 2026-12-29 -->
# сборка из исходников

## требования

- node js 20 или новее
- rust stable
- windows 10 1809 или новее, webview2
- для сборки wreq/boringssl: cmake, nasm и libclang в PATH или `LIBCLANG_PATH`

## запуск

```bash
git clone https://github.com/whyspurky/aether-react.git
cd aether-react
npm ci
npm run tauri:dev
```

первая сборка rust занимает 5-10 минут, дальше из кеша

## релизная сборка

```bash
npm run tauri:build
```

быстрый вариант для тестов:

```bash
npm run tauri:build -- --profile release-fast
```

для обычной сборки артефакты появятся в `src-tauri/target/release/bundle/`; для `release-fast` в `src-tauri/target/release-fast/bundle/`. это msi и nsis-установщик

## проверки

```bash
npm run check
npm test
cargo test --manifest-path src-tauri/Cargo.toml --lib --locked
```

известные падения не списывай на старые без причины

## ускорение локальной сборки

sccache и lld подключаются локально, в `~/.cargo/config.toml`, а не в репозитории:

```toml
[target.x86_64-pc-windows-msvc]
rustflags = ["-C", "link-arg=-fuse-ld=lld"]

[build]
rustc-wrapper = "C:\\Users\\<user>\\.cargo\\bin\\sccache.exe"
```

так конфиг не ломает сборку на чужих машинах и в ci

## версия

версия меняется в трёх местах: `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`
