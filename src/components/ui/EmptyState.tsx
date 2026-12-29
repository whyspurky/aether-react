import type { ReactNode } from 'react';
import { Icon } from './Icon';

interface EmptyStateProps {
  icon?: string;
  title: string;
  description?: string;
  action?: ReactNode;
  // compact для блока внутри страницы, обычный для целой страницы
  compact?: boolean;
  className?: string;
}

export function EmptyState({
  icon = 'music',
  title,
  description,
  action,
  compact = false,
  className = '',
}: EmptyStateProps) {
  return (
    <div
      role="status"
      className={`flex flex-col items-center justify-center text-center ${
        compact ? 'py-10' : 'min-h-[320px] py-12'
      } ${className}`}
    >
      <div
        aria-hidden
        className={`flex items-center justify-center rounded-xl bg-surface text-text-tertiary ${
          compact ? 'h-10 w-10' : 'h-11 w-11'
        }`}
      >
        <Icon name={icon} size={compact ? 18 : 20} />
      </div>
      <p className="mt-3 text-sm text-text-primary">{title}</p>
      {description && (
        <p className="mt-1 max-w-[42ch] text-xs text-text-tertiary">{description}</p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
