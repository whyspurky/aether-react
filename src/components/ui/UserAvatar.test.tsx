import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  local: { current: null as string | null },
}));

vi.mock('@hooks/ui/useCachedCover', () => ({
  useCachedCover: () => mocks.local.current,
}));

import { UserAvatar } from './UserAvatar';

const REMOTE = 'https://i1.sndcdn.com/avatars-test-large.jpg';
const LOCAL = 'http://asset.localhost/covers/avatar.jpg';

describe('UserAvatar', () => {
  beforeEach(() => {
    mocks.local.current = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('после сетевой ошибки перебирает зеркала и показывает локальную копию аватара', () => {
    const view = render(<UserAvatar url={REMOTE} size={192} />);
    const remote = view.container.querySelector('img');
    expect(remote?.getAttribute('src')).toContain('-t500x500.jpg');
    fireEvent.error(remote!);
    expect(view.container.querySelector('img')?.getAttribute('src')).toContain('i2.sndcdn.com');
    // ошибки на оставшихся зеркалах уводят к заглушке
    for (let i = 0; i < 3; i++) {
      const img = view.container.querySelector('img');
      if (!img) break;
      fireEvent.error(img);
    }
    expect(view.container.querySelector('img')).toBeNull();

    mocks.local.current = LOCAL;
    view.rerender(<UserAvatar url={REMOTE} size={192} />);
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(LOCAL);
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('не грузит серую заглушку soundcloud', () => {
    const view = render(
      <UserAvatar url="https://i1.sndcdn.com/avatars-default-large.jpg" size={40} />
    );
    expect(view.container.querySelector('img')).toBeNull();
  });
});
