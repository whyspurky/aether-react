import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  // что именно упало, чтобы в фолбэке было понятно, чинить страницу или всё окно
  scope: 'app' | 'page';
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[boundary:${this.props.scope}]`, error, info.componentStack);
  }

  private reset = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const isPage = this.props.scope === 'page';

    return (
      <div className="flex-1 min-h-0 flex items-center justify-center p-6">
        <div className="max-w-[440px] w-full text-center">
          <p className="text-sm text-text-secondary mb-1">
            {isPage ? 'страница сломалась' : 'приложение упало'}
          </p>
          <p className="text-xs text-text-tertiary mb-5 break-words">
            {error.message || 'неизвестная ошибка'}
          </p>
          <div className="flex items-center justify-center gap-2">
            {isPage && (
              <button
                onClick={this.reset}
                className="px-3 h-8 rounded-md text-xs text-text-secondary border border-border-subtle hover:text-[var(--accent-primary)] hover:bg-[var(--accent-muted)] transition-colors"
              >
                попробовать снова
              </button>
            )}
            <button
              onClick={() => window.location.reload()}
              className="px-3 h-8 rounded-md text-xs font-medium text-bg-primary bg-[var(--accent-primary)] hover:opacity-90 transition-opacity"
            >
              перезагрузить
            </button>
          </div>
        </div>
      </div>
    );
  }
}
