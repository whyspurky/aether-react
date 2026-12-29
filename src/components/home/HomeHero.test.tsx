import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { HomeHero } from './HomeHero';

const baseProps = {
  tabs: [],
  activeTabId: '',
  onSelectTab: vi.fn(),
  tracks: [],
  loading: false,
  error: null as string | null,
  hasSeeds: true,
  onPlay: vi.fn(),
  onRefresh: vi.fn(),
  onDrop: vi.fn(),
};

function renderHero(overrides: Partial<typeof baseProps> = {}) {
  const props = { ...baseProps, ...overrides };
  render(
    <MemoryRouter>
      <HomeHero {...props} />
    </MemoryRouter>
  );
  return props;
}

describe('HomeHero', () => {
  afterEach(cleanup);

  it('без вкуса предлагает перейти к поиску вместо мёртвой кнопки', () => {
    renderHero({ hasSeeds: false });
    expect(screen.getByText(/начните с поиска/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /найти музыку/i })).toBeTruthy();
  });

  it('при ошибке без треков показывает повтор и вызывает обновление', () => {
    const props = renderHero({ error: 'сеть недоступна' });
    expect(screen.getByText(/не удалось собрать волну/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /попробовать снова/i }));
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
  });

  it('во время первой загрузки показывает состояния загрузки, а не пустую волну', () => {
    renderHero({ loading: true });
    expect(screen.getByText('собираю волну')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /найти музыку/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /попробовать снова/i })).toBeNull();
  });
});
