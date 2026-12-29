<!-- reviewed: 2026-12-29 -->
# aether

десктопный музыкальный плеер для soundcloud и youtube music
написан на _tauri 2_ на _rust_ плюс _react 19_ на _typescript_

встроенный обход блокировок, _zapret_ и поддержка юзерских прокси для работы в регионах с ограничениями

## стек

_фронт_ это react 19, typescript, tailwind css, zustand, react router, vite

_бэк_ это tauri 2, rust, rodio, wreq, sqlite

## документация

[архитектура](./architecture.md) общая схема как всё устроено

[backend](./backend.md) rust сторона

[frontend](./frontend.md) react сторона

[soundcloud](./soundcloud.md) как работает с soundcloud и youtube music

[build](./build.md) как собрать

[описания кода по подсистемам](../context/code/README.md) подробные справочники для разработки

[contributing](../../CONTRIBUTING.md), [roadmap](../../md/ROADMAP.md), [известные баги](../../md/BUGS.md), [changelog](../../md/CHANGELOG.md)

## лицензия

неофициальный клиент

не связан с soundcloud

использование на свой риск
