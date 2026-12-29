import { useStore } from '@store/store';

// прозрачность панелей есть только когда фон не отключен: на чистой теме
// полупрозрачные меню и попапы выглядят мутно и мешают читать
export function usePanelsTransparent() {
  return useStore((s) => s.appearance.background.mode !== 'none');
}
