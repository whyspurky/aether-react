import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { dispatchPlayerAction } from '@hooks/app/useGlobalBinds';

// ctrl + 1..5 переключает вкладки приложения
const TAB_ROUTES = ['/', '/search', '/library', '/player', '/settings'];

const appWindow = getCurrentWindow();

// встроенный бинд: f11 гоняет окно между полноэкранным и обычным
async function toggleFullscreen() {
  try {
    const full = await appWindow.isFullscreen();
    await appWindow.setFullscreen(!full);
  } catch {}
}

function isTextEntry(el: HTMLElement | null) {
  return (
    !!el &&
    (el.tagName === 'INPUT' ||
      el.tagName === 'TEXTAREA' ||
      el.tagName === 'SELECT' ||
      el.isContentEditable)
  );
}

// после tab или пробела кликнутый элемент не должен получать рамку фокуса
function blurActiveIfNotTextEntry() {
  const active = document.activeElement as HTMLElement | null;
  if (active && active !== document.body && !isTextEntry(active)) active.blur();
}

export function useKeyboard() {
  const navigate = useNavigate();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // tab и shift+tab не переводят фокус и не подсвечивают элементы
      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        blurActiveIfNotTextEntry();
        return;
      }

      // перезагрузка окна работает и в prod, где браузерные ускорители отключены
      if (
        e.code === 'F5' ||
        ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyR')
      ) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) window.location.reload();
        return;
      }

      // в полях ввода пробел остаётся обычным символом
      const typing = isTextEntry(e.target as HTMLElement | null);

      // пробел управляет воспроизведением, пока фокус не в поле ввода
      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey && !typing) {
        e.preventDefault();
        e.stopPropagation();
        blurActiveIfNotTextEntry();
        if (!e.repeat) dispatchPlayerAction('playpause');
        return;
      }

      // f11 работает и в полях ввода: это управление окном, а не плеером
      if (e.code === 'F11') {
        e.preventDefault();
        if (!e.repeat) void toggleFullscreen();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && /^[1-5]$/.test(e.key)) {
        e.preventDefault();
        navigate(TAB_ROUTES[Number(e.key) - 1]);
        return;
      }

    };

    // shift+клик не должен ставить фокус и рисовать рамку выделения
    const onMouseDown = (e: MouseEvent) => {
      if (e.shiftKey) e.preventDefault();
    };

    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onMouseDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onMouseDown, true);
    };
  }, [navigate]);
}
