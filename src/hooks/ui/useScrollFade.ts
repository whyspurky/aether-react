import { RefObject, useEffect } from 'react';

const EDGE_EPSILON = 1;
const FADE_SELECTOR = '[data-scroll-fade]';

// маска включается только с той стороны, где скролл действительно скрывает контент
function updateScroller(el: HTMLElement) {
  const max = el.scrollHeight - el.clientHeight;
  el.toggleAttribute('data-fade-top', max > EDGE_EPSILON && el.scrollTop > EDGE_EPSILON);
  el.toggleAttribute('data-fade-bottom', max > EDGE_EPSILON && max - el.scrollTop > EDGE_EPSILON);
}

export function useScrollFade(rootRef: RefObject<HTMLElement | null>, scopeKey: string) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const tracked = new Set<HTMLElement>();
    const observed = new Set<Element>();
    let frame = 0;

    const resizeObserver = new ResizeObserver(() => {
      tracked.forEach(updateScroller);
    });

    const sync = () => {
      const next = new Set(root.querySelectorAll<HTMLElement>(FADE_SELECTOR));

      for (const el of tracked) {
        if (next.has(el)) continue;
        el.removeAttribute('data-fade-top');
        el.removeAttribute('data-fade-bottom');
        tracked.delete(el);
      }

      // не пересоздаем наблюдения у неизменившихся скроллеров и их детей
      const desired = new Set<Element>();
      for (const el of next) {
        if (!tracked.has(el)) {
          tracked.add(el);
          updateScroller(el);
        }
        desired.add(el);
        for (const child of el.children) desired.add(child);
      }
      for (const el of observed) {
        if (desired.has(el)) continue;
        resizeObserver.unobserve(el);
        observed.delete(el);
      }
      for (const el of desired) {
        if (observed.has(el)) continue;
        resizeObserver.observe(el);
        observed.add(el);
      }
    };

    const scheduleSync = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
    };

    // scroll не всплывает, поэтому ловим его на main в фазе перехвата
    const onScroll = (event: Event) => {
      const el = event.target;
      if (el instanceof HTMLElement && el.hasAttribute('data-scroll-fade')) updateScroller(el);
    };

    root.addEventListener('scroll', onScroll, { capture: true, passive: true });
    const mutations = new MutationObserver(scheduleSync);
    mutations.observe(root, { childList: true, subtree: true });
    sync();

    return () => {
      root.removeEventListener('scroll', onScroll, { capture: true });
      mutations.disconnect();
      resizeObserver.disconnect();
      if (frame) cancelAnimationFrame(frame);
      tracked.forEach((el) => {
        el.removeAttribute('data-fade-top');
        el.removeAttribute('data-fade-bottom');
      });
    };
  }, [rootRef, scopeKey]);
}
