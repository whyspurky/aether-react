import type { ReactNode } from 'react';

interface HighlightedTextProps {
  text: string;
  query?: string;
}

// подсветка совпадений в поиске: возвращает фрагмент, чтобы не ломать truncate у родителя
export function HighlightedText({ text, query }: HighlightedTextProps) {
  const needle = query?.trim().toLowerCase();
  if (!needle) return <>{text}</>;

  const lower = text.toLowerCase();
  let at = lower.indexOf(needle);
  if (at < 0) return <>{text}</>;

  const parts: ReactNode[] = [];
  let from = 0;
  let key = 0;

  while (at >= 0) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(
      <mark key={key++} className="bg-transparent font-semibold text-[var(--accent-primary)]">
        {text.slice(at, at + needle.length)}
      </mark>
    );
    from = at + needle.length;
    at = lower.indexOf(needle, from);
  }

  if (from < text.length) parts.push(text.slice(from));

  return <>{parts}</>;
}
