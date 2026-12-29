# сторонний код в этой папке

js-бандлы отсюда вкомпилируются в бинарь aether и исполняются внутри процесса,
чтобы считать подпись youtube (`src-tauri/src/api/ytmusic/deobf.rs`).

| файл | откуда | лицензия |
| :-- | :-- | :-- |
| meriyah.js | https://github.com/meriyah/meriyah | MIT, текст в `LICENSE-meriyah` |
| astring.js | https://github.com/davidbonnet/astring | MIT, текст в `LICENSE-astring` |
| prelude.js | написано для ytmusic-rs (sonorahq) | MIT |
| solver.js | написано для ytmusic-rs (sonorahq) | MIT |

бандлы взяты из `sonorahq/ytmusic-rs` @ f625709, каталог `assets/js`. размеры
сверены с исходным репозиторием: prelude 320, meriyah 118448, astring 18221,
solver 23191 байт.

тексты лицензий лежат рядом, в `LICENSE-meriyah` и `LICENSE-astring`, как требует
условие MIT о сохранении уведомления.
