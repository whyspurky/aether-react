import { create } from 'zustand';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { usePanelsTransparent } from '@hooks/ui/usePanelsTransparent';

export type ToastTone = 'default' | 'error';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface ToastItem {
  id: number;
  title: string;
  description?: string;
  tone: ToastTone;
  action?: ToastAction;
}

interface ToastState {
  items: ToastItem[];
  push: (title: string, description?: string, tone?: ToastTone, action?: ToastAction) => void;
  dismiss: (id: number) => void;
}

const LIFETIME_MS = 3600;
// больше четырех плашек не держим, старые уходят сами
const MAX_ITEMS = 4;
let seq = 0;

export const useToastStore = create<ToastState>((set, get) => ({
  items: [],
  push: (title, description, tone = 'default', action) => {
    const id = ++seq;
    set((s) => ({ items: [...s.items, { id, title, description, tone, action }].slice(-MAX_ITEMS) }));
    window.setTimeout(() => get().dismiss(id), LIFETIME_MS);
  },
  dismiss: (id) => set((s) => ({ items: s.items.filter((item) => item.id !== id) })),
}));

// вызов из любого места, включая стор и хуки
export function toast(
  title: string,
  description?: string,
  tone: ToastTone = 'default',
  action?: ToastAction
) {
  useToastStore.getState().push(title, description, tone, action);
}

export function ToastHost() {
  const items = useToastStore((s) => s.items);
  const dismiss = useToastStore((s) => s.dismiss);
  const transparent = usePanelsTransparent();

  if (!items.length) return null;

  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed left-1/2 top-4 z-[80] flex w-full max-w-sm -translate-x-1/2 flex-col gap-2"
    >
      {items.map((item) => (
        <div
          key={item.id}
          className={`pointer-events-auto flex items-start gap-3 rounded-xl border border-border-subtle px-3.5 py-2.5 shadow-xl animate-content-fade-in ${
            transparent ? 'bg-bg-elevated/95' : 'bg-bg-elevated'
          } ${item.tone === 'error' ? 'ring-1 ring-[var(--accent-primary)]/40' : ''}`}
        >
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm text-text-primary">{item.title}</p>
            {item.description && (
              <p className="mt-0.5 truncate text-xs text-text-tertiary">{item.description}</p>
            )}
          </div>
          {item.action && (
            <button
              type="button"
              onClick={() => {
                item.action!.onClick();
                dismiss(item.id);
              }}
              className="flex-shrink-0 rounded-md px-2 py-1 text-xs text-[var(--accent-primary)] transition-ui duration-200 hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)]"
            >
              {item.action.label}
            </button>
          )}
          <button
            type="button"
            onClick={() => dismiss(item.id)}
            aria-label="закрыть"
            className="rounded-md p-1 text-text-tertiary transition-ui duration-200 hover:bg-white/[0.06] hover:text-text-primary"
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      ))}
    </div>,
    document.body
  );
}
