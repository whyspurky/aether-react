<!-- reviewed: 2026-12-29 -->
# frontend

react сторона приложения

## структура

*App.tsx* корневой компонент, провайдеры, роутинг, фоновые синхронизации

*main.tsx* точка входа, ранний кеш темы, выбор окна main или mini

*assets/icons/lucide* svg-иконки

*components* ui-блоки по фичам: layout, ui, track, playlist, player, artist, home, library, search, settings, proxy

*hooks* кастомные хуки: app, artist, player, search, ui

*lib* утилиты, api-обёртки, внешний вид, altUpload, prefetch, буфер

*pages* страницы роутера

*store* zustand, разбит на slices

*theme* темы и токены

*features/library* доменная логика библиотеки

*dev/probe.ts* dev-only `window.__aether` для отладки

## инициализация

`main.tsx` применяет кеш темы до первого кадра, для метки `mini` рендерит только `MiniWindow`, главное окно показывает себя и динамически загружает `App`

`App.tsx` поднимает провайдеры контекстного меню и плейлистов, роутер, хуки применения темы, прокси, громкости и звука, прогрева и синхронизации аккаунта

### роуты

- `/` главная
- `/search` поиск
- `/library` библиотека
- `/library/:playlistId` плейлист библиотеки
- `/player` полноэкранный плеер
- `/artist/:id` артист
- `/settings` настройки

## страницы

*HomePage* лента: герой, недавние треки, топ-артисты, миксы, профиль; часть секций скрыта или не подключена

*SearchPage* поиск по soundcloud и youtube music, фильтры источника, треков, артистов, плейлистов, бесконечная пагинация

*PlayerPage* обложка, трек, прогресс с буфером, громкость, скорость, очередь, сон

*LibraryPage* избранное, история, плейлисты, импорт и экспорт

*LibraryPlaylistPage* плейлист на весь экран: сортировка, выбор, массовые действия, кэш, обложка

*ArtistPage* профиль, треки, альбомы, плейлисты, репосты, похожие

*SettingsPage* девять разделов: аккаунт, данные, аудио, внешний вид, быстродействие, бинды, интеграции, прокси, о приложении

## компоненты

*Layout* оболочка, сайдбар, заголовок, фон, плеерная полоса, тосты

*TitleBar* кнопки окна и управление позиционированием

*Sidebar* навигация по роутам

*PlayerBar*, *PlayerProgressBar*, *PlayerQueue*, *QueueDrawer* плеер и очередь

*TrackList*, *TrackCard* строки и карточки треков

*ProxySettings* собирает режимы `off`, `builtin`, `custom`, `zapret` и диагностику

*Settings** вкладки и контролы настроек

*Toast*, *ConfirmModal*, *ContextMenu*, *Tooltip* общие ui-элементы

*MiniWindow* отдельное окно мини-плеера без основного стора

## store

разбит на slices: player, audio, library, likes, profile, cache, recs, offline, appearance, ui, proxy, auth, globalBinds, scrobble, stats

главный store собирает slices и настраивает persist через `tauriStorage`: запись в sqlite `aether.db` через `save_store`, `load_store` и `clear_store`, debounce 500 мс

позиция пишется отдельным ключом через `save_position`/`load_position`, чтобы не переписывать весь стор

библиотека сохраняется отдельными таблицами sqlite

подробности: [store](../context/code/store.md)

## hooks

*app* применение темы, звука, прокси, трея, мини-плеера, аккаунта, глобальных биндов

*player* `usePlayerProgress`, `useSeekDrag`, `useAudioSpectrum`, `useDisplayTrack`, анимации и переходы

*search* `useSearchPage`, `useSearchSuggestions`

*artist* `useArtistPage`

*ui* темы, скролл, обложки, клавиатура, контекстное меню, масштаб

## lib

*api* мост к rust и обёртки источников

*appearance* темы, цвета, шрифты, обои

*altUpload* подбор альтернативных копий треков

*prefetchNext*, *bufferProgress*, *streamAvailability* прогрев и буфер

*playbackPosition*, *audioTarget*, *timeline* позиция и цели воспроизведения

*format*, *artwork*, *cover** обложки и форматирование

## стили

все цвета через css-переменные из `src/theme/themes.ts`, tailwind мапит их на классы

20 встроенных тем и пользовательские темы, accent через `var(--accent-primary)` и `var(--accent-muted)`

подробности: [ui](../context/code/ui.md), [catalog](../context/code/catalog.md)
