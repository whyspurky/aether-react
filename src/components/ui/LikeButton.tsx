import { useState } from 'react';
import { Icon } from './Icon';

interface Props {
  isFav: boolean;
  onToggle: () => void;
  size?: number;
  className?: string;
  iconClassName?: string;
  label?: string;
  style?: React.CSSProperties;
}

// одно поведение сердечка для бара, страницы и списков: брызг и пульсация
export function LikeButton({
  isFav,
  onToggle,
  size = 16,
  className = '',
  iconClassName = '',
  label,
  style,
}: Props) {
  const [burst, setBurst] = useState(0);

  return (
    <button
      type="button"
      onClick={(e) => {
        // строка списка кликает по себе, сердечко не должно её запускать
        e.stopPropagation();
        onToggle();
        setBurst((n) => n + 1);
      }}
      aria-label={label ?? (isFav ? 'убрать из избранного' : 'в избранное')}
      aria-pressed={isFav}
      style={style}
      className={`relative ${className}`}
    >
      <span key={burst} className={burst > 0 ? 'like-pop' : 'inline-flex'}>
        <Icon
          name="heart"
          size={size}
          className={`${isFav ? 'fill-current' : ''} ${iconClassName}`.trim()}
        />
      </span>
      {burst > 0 && <span key={`burst-${burst}`} aria-hidden className="like-burst" />}
    </button>
  );
}
