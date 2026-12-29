/** @type {import('tailwindcss').Config} */

export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        bg: {
          primary: 'var(--bg-primary)',
          secondary: 'var(--bg-secondary)',
          tertiary: 'var(--bg-tertiary)',
          card: 'var(--bg-card)',
          elevated: 'var(--bg-elevated)',
        },
        text: {
          primary: 'var(--text-primary)',
          secondary: 'var(--text-secondary)',
          tertiary: 'var(--text-tertiary)',
          inverse: 'var(--text-inverse)',
        },
        accent: {
          DEFAULT: 'var(--accent-primary)',
          secondary: 'var(--accent-secondary)',
          hover: 'var(--accent-hover)',
          active: 'var(--accent-active)',
          muted: 'var(--accent-muted)',
        },
        border: {
          subtle: 'var(--border-subtle)',
          visible: 'var(--border-visible)',
        },
        glass: {
          bg: 'var(--glass-bg)',
          border: 'var(--glass-border)',
        },
        surface: {
          subtle: 'var(--fill-subtle)',
          DEFAULT: 'var(--fill)',
          hover: 'var(--fill-hover)',
          strong: 'var(--fill-strong)',
        },
      },
      screens: {
        'xs': '480px',
      },
      // радиус и размеры шрифта живут в css-переменных: настройки внешнего вида
      // меняют одну переменную, раскладка пересчитывается сама
      borderRadius: {
        none: '0px',
        sm: 'calc(var(--ui-radius, 16px) * 0.25)',
        DEFAULT: 'calc(var(--ui-radius, 16px) * 0.5)',
        md: 'calc(var(--ui-radius, 16px) * 0.6)',
        lg: 'calc(var(--ui-radius, 16px) * 0.75)',
        xl: 'calc(var(--ui-radius, 16px) * 0.875)',
        '2xl': 'var(--ui-radius, 16px)',
        '3xl': 'calc(var(--ui-radius, 16px) * 1.4)',
        full: '9999px',
      },
      fontSize: {
        xs: 'var(--ui-font-small, 12px)',
        sm: 'var(--ui-font-base, 14px)',
        base: 'var(--ui-font-heading, 16px)',
        lg: 'calc(var(--ui-font-heading, 16px) * 1.2)',
        xl: 'calc(var(--ui-font-heading, 16px) * 1.4)',
        '2xl': 'calc(var(--ui-font-heading, 16px) * 1.7)',
        '3xl': 'calc(var(--ui-font-heading, 16px) * 2.1)',
        '4xl': 'calc(var(--ui-font-heading, 16px) * 2.6)',
      },
    },
  },
  plugins: [],
}