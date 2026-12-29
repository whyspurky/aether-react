export interface ThemeColors {
  background: {
    primary: string;
    secondary: string;
    tertiary: string;
    card: string;
    elevated: string;
  };
  text: {
    primary: string;
    secondary: string;
    tertiary: string;
    inverse: string;
  };
  accent: {
    primary: string;
    secondary: string;
    hover: string;
    active: string;
    muted: string;
  };
  border: {
    subtle: string;
    visible: string;
  };
  glass: {
    background: string;
    border: string;
  };
}

export interface Theme {
  id: string;
  name: string;
  colors: ThemeColors;
}

export const amoledTheme: Theme = {
  id: 'amoled',
  name: 'amoled',
  colors: {
    background: {
      primary: '#000000',
      secondary: '#0A0A0A',
      tertiary: '#141414',
      card: '#0F0F0F',
      elevated: '#1E1E1E',
    },
    text: {
      primary: '#E8E8E8',
      secondary: '#B0B0B0',
      tertiary: '#707070',
      inverse: '#0F0F0F',
    },
    accent: {
      primary: '#ffffff',
      secondary: '#C4D0DC',
      hover: '#B8C8D8',
      active: '#7A8FA3',
      muted: 'rgba(157,180,200,0.10)',
    },
    border: {
      subtle: 'rgba(255,255,255,0.06)',
      visible: 'rgba(255,255,255,0.12)',
    },
    glass: {
      background: 'rgba(255,255,255,0.05)',
      border: 'rgba(255,255,255,0.08)',
    },
  },
};

export const neutralTheme: Theme = {
  id: 'neutral',
  name: 'neutral',
  colors: {
    background: {
      primary: '#161616',
      secondary: '#1F1F1F',
      tertiary: '#2A2A2A',
      card: '#1C1C1C',
      elevated: '#333333',
    },
    text: {
      primary: '#ECECEC',
      secondary: '#B8B8B8',
      tertiary: '#7A7A7A',
      inverse: '#161616',
    },
    accent: {
      primary: '#9CA3AF',
      secondary: '#D1D5DB',
      hover: '#B0B7C3',
      active: '#6B7280',
      muted: 'rgba(156,163,175,0.12)',
    },
    border: {
      subtle: 'rgba(255,255,255,0.08)',
      visible: 'rgba(255,255,255,0.16)',
    },
    glass: {
      background: 'rgba(255,255,255,0.06)',
      border: 'rgba(255,255,255,0.10)',
    },
  },
};

export const midnightTheme: Theme = {
  id: 'midnight',
  name: 'midnight',
  colors: {
    background: {
      primary: '#0A0E1A',
      secondary: '#111827',
      tertiary: '#1A2438',
      card: '#0F1524',
      elevated: '#24304A',
    },
    text: {
      primary: '#E5E7EB',
      secondary: '#9CA3AF',
      tertiary: '#7A8499',
      inverse: '#0A0E1A',
    },
    accent: {
      primary: '#60A5FA',
      secondary: '#93C5FD',
      hover: '#7DB4FB',
      active: '#3B82F6',
      muted: 'rgba(96,165,250,0.12)',
    },
    border: {
      subtle: 'rgba(96,165,250,0.08)',
      visible: 'rgba(96,165,250,0.20)',
    },
    glass: {
      background: 'rgba(96,165,250,0.06)',
      border: 'rgba(96,165,250,0.12)',
    },
  },
};

export const coffeeTheme: Theme = {
  id: 'coffee',
  name: 'coffee',
  colors: {
    background: {
      primary: '#1A1411',
      secondary: '#251C18',
      tertiary: '#33261F',
      card: '#1F1814',
      elevated: '#3A2A21',
    },
    text: {
      primary: '#F5EBE0',
      secondary: '#C8B8A8',
      tertiary: '#9A8676',
      inverse: '#1A1411',
    },
    accent: {
      primary: '#C9A27E',
      secondary: '#DEBB95',
      hover: '#E8C9A6',
      active: '#A88566',
      muted: 'rgba(201,162,126,0.12)',
    },
    border: {
      subtle: 'rgba(201,162,126,0.08)',
      visible: 'rgba(201,162,126,0.20)',
    },
    glass: {
      background: 'rgba(201,162,126,0.06)',
      border: 'rgba(201,162,126,0.12)',
    },
  },
};

export const aquaTheme: Theme = {
  id: 'aqua',
  name: 'aqua',
  colors: {
    background: {
      primary: '#0A1414',
      secondary: '#0F1E1E',
      tertiary: '#152B2B',
      card: '#0C1818',
      elevated: '#1D3838',
    },
    text: {
      primary: '#E0F5F5',
      secondary: '#A8CCCC',
      tertiary: '#7A9C9C',
      inverse: '#0A1414',
    },
    accent: {
      primary: '#5EEAD4',
      secondary: '#99F6E4',
      hover: '#7DEFD8',
      active: '#2DD4BF',
      muted: 'rgba(94,234,212,0.12)',
    },
    border: {
      subtle: 'rgba(94,234,212,0.08)',
      visible: 'rgba(94,234,212,0.20)',
    },
    glass: {
      background: 'rgba(94,234,212,0.06)',
      border: 'rgba(94,234,212,0.12)',
    },
  },
};

export const crimsonTheme: Theme = {
  id: 'crimson',
  name: 'crimson',
  colors: {
    background: {
      primary: '#150A0C',
      secondary: '#1F0F12',
      tertiary: '#2C161A',
      card: '#1A0D10',
      elevated: '#3A1C21',
    },
    text: {
      primary: '#F5E4E6',
      secondary: '#C9A6AA',
      tertiary: '#9A7A7E',
      inverse: '#150A0C',
    },
    accent: {
      primary: '#F06266',
      secondary: '#FF8A8E',
      hover: '#F57478',
      active: '#D14A4F',
      muted: 'rgba(240,98,102,0.12)',
    },
    border: {
      subtle: 'rgba(240,98,102,0.08)',
      visible: 'rgba(240,98,102,0.20)',
    },
    glass: {
      background: 'rgba(240,98,102,0.06)',
      border: 'rgba(240,98,102,0.12)',
    },
  },
};

export const nordTheme: Theme = {
  id: 'nord',
  name: 'nord',
  colors: {
    background: {
      primary: '#2E3440',
      secondary: '#3B4252',
      tertiary: '#434C5E',
      card: '#333A47',
      elevated: '#4C566A',
    },
    text: {
      primary: '#ECEFF4',
      secondary: '#D8DEE9',
      tertiary: '#A3ABB8',
      inverse: '#2E3440',
    },
    accent: {
      primary: '#88C0D0',
      secondary: '#8FBCBB',
      hover: '#9ACBD8',
      active: '#5E81AC',
      muted: 'rgba(136,192,208,0.14)',
    },
    border: {
      subtle: 'rgba(136,192,208,0.1)',
      visible: 'rgba(136,192,208,0.22)',
    },
    glass: {
      background: 'rgba(136,192,208,0.08)',
      border: 'rgba(136,192,208,0.14)',
    },
  },
};

export const skyTheme: Theme = {
  id: 'sky',
  name: 'sky',
  colors: {
    background: {
      primary: '#0B1220',
      secondary: '#101B2E',
      tertiary: '#16263E',
      card: '#0E1728',
      elevated: '#1C3049',
    },
    text: {
      primary: '#E6F0FF',
      secondary: '#A9C1DE',
      tertiary: '#6E86A3',
      inverse: '#0B1220',
    },
    accent: {
      primary: '#38BDF8',
      secondary: '#7DD3FC',
      hover: '#4FC3F9',
      active: '#0EA5E9',
      muted: 'rgba(56,189,248,0.12)',
    },
    border: {
      subtle: 'rgba(56,189,248,0.08)',
      visible: 'rgba(56,189,248,0.2)',
    },
    glass: {
      background: 'rgba(56,189,248,0.06)',
      border: 'rgba(56,189,248,0.12)',
    },
  },
};

export const mintTheme: Theme = {
  id: 'mint',
  name: 'mint',
  colors: {
    background: {
      primary: '#08140F',
      secondary: '#0C1D16',
      tertiary: '#12291F',
      card: '#0A1812',
      elevated: '#193528',
    },
    text: {
      primary: '#E2F7EC',
      secondary: '#A5CDBA',
      tertiary: '#6A8E7C',
      inverse: '#08140F',
    },
    accent: {
      primary: '#4ADE80',
      secondary: '#86EFAC',
      hover: '#5FE593',
      active: '#22C55E',
      muted: 'rgba(74,222,128,0.12)',
    },
    border: {
      subtle: 'rgba(74,222,128,0.08)',
      visible: 'rgba(74,222,128,0.2)',
    },
    glass: {
      background: 'rgba(74,222,128,0.06)',
      border: 'rgba(74,222,128,0.12)',
    },
  },
};

export const violetTheme: Theme = {
  id: 'violet',
  name: 'violet',
  colors: {
    background: {
      primary: '#120E1F',
      secondary: '#1A1429',
      tertiary: '#241B38',
      card: '#160F26',
      elevated: '#2E2347',
    },
    text: {
      primary: '#EDE7FA',
      secondary: '#B9ABD6',
      tertiary: '#7E6FA0',
      inverse: '#120E1F',
    },
    accent: {
      primary: '#A78BFA',
      secondary: '#C4B5FD',
      hover: '#B49DFB',
      active: '#8B5CF6',
      muted: 'rgba(167,139,250,0.12)',
    },
    border: {
      subtle: 'rgba(167,139,250,0.08)',
      visible: 'rgba(167,139,250,0.2)',
    },
    glass: {
      background: 'rgba(167,139,250,0.06)',
      border: 'rgba(167,139,250,0.12)',
    },
  },
};

export const blossomTheme: Theme = {
  id: 'blossom',
  name: 'blossom',
  colors: {
    background: {
      primary: '#1A0F16',
      secondary: '#241520',
      tertiary: '#331D2C',
      card: '#1F1219',
      elevated: '#422639',
    },
    text: {
      primary: '#FBE8F2',
      secondary: '#D6AFC4',
      tertiary: '#9C7B8C',
      inverse: '#1A0F16',
    },
    accent: {
      primary: '#F472B6',
      secondary: '#F9A8D4',
      hover: '#F68AC3',
      active: '#DB2777',
      muted: 'rgba(244,114,182,0.12)',
    },
    border: {
      subtle: 'rgba(244,114,182,0.08)',
      visible: 'rgba(244,114,182,0.2)',
    },
    glass: {
      background: 'rgba(244,114,182,0.06)',
      border: 'rgba(244,114,182,0.12)',
    },
  },
};

export const sakuraTheme: Theme = {
  id: 'sakura',
  name: 'sakura',
  colors: {
    background: {
      primary: '#1C1214',
      secondary: '#26191C',
      tertiary: '#342228',
      card: '#211517',
      elevated: '#452C33',
    },
    text: {
      primary: '#FBEFEF',
      secondary: '#D9BFC0',
      tertiary: '#9E8586',
      inverse: '#1C1214',
    },
    accent: {
      primary: '#FFB7C5',
      secondary: '#FFD1DC',
      hover: '#FFC3CE',
      active: '#E39AAB',
      muted: 'rgba(255,183,197,0.12)',
    },
    border: {
      subtle: 'rgba(255,183,197,0.08)',
      visible: 'rgba(255,183,197,0.2)',
    },
    glass: {
      background: 'rgba(255,183,197,0.06)',
      border: 'rgba(255,183,197,0.12)',
    },
  },
};

export const terminalTheme: Theme = {
  id: 'terminal',
  name: 'terminal',
  colors: {
    background: {
      primary: '#040A05',
      secondary: '#08120A',
      tertiary: '#0D1C10',
      card: '#061008',
      elevated: '#122517',
    },
    text: {
      primary: '#D8FFE2',
      secondary: '#7FD68F',
      tertiary: '#4E8C5C',
      inverse: '#040A05',
    },
    accent: {
      primary: '#3BF07A',
      secondary: '#7CFFA8',
      hover: '#58F58F',
      active: '#22C55E',
      muted: 'rgba(59,240,122,0.12)',
    },
    border: {
      subtle: 'rgba(59,240,122,0.08)',
      visible: 'rgba(59,240,122,0.2)',
    },
    glass: {
      background: 'rgba(59,240,122,0.06)',
      border: 'rgba(59,240,122,0.12)',
    },
  },
};

export const sunsetTheme: Theme = {
  id: 'sunset',
  name: 'sunset',
  colors: {
    background: {
      primary: '#1B1013',
      secondary: '#26161A',
      tertiary: '#361F23',
      card: '#201316',
      elevated: '#472A2E',
    },
    text: {
      primary: '#FFEDE4',
      secondary: '#D9B3A6',
      tertiary: '#9C7A70',
      inverse: '#1B1013',
    },
    accent: {
      primary: '#FB923C',
      secondary: '#FDBA74',
      hover: '#FCA255',
      active: '#EA580C',
      muted: 'rgba(251,146,60,0.12)',
    },
    border: {
      subtle: 'rgba(251,146,60,0.08)',
      visible: 'rgba(251,146,60,0.2)',
    },
    glass: {
      background: 'rgba(251,146,60,0.06)',
      border: 'rgba(251,146,60,0.12)',
    },
  },
};

export const slateTheme: Theme = {
  id: 'slate',
  name: 'slate',
  colors: {
    background: {
      primary: '#0F1419',
      secondary: '#161C24',
      tertiary: '#1F2733',
      card: '#121821',
      elevated: '#2A3442',
    },
    text: {
      primary: '#E2E8F0',
      secondary: '#A8B3C1',
      tertiary: '#6E7A8A',
      inverse: '#0F1419',
    },
    accent: {
      primary: '#94A3B8',
      secondary: '#CBD5E1',
      hover: '#A7B5C7',
      active: '#64748B',
      muted: 'rgba(148,163,184,0.12)',
    },
    border: {
      subtle: 'rgba(148,163,184,0.08)',
      visible: 'rgba(148,163,184,0.2)',
    },
    glass: {
      background: 'rgba(148,163,184,0.06)',
      border: 'rgba(148,163,184,0.12)',
    },
  },
};

export const draculaTheme: Theme = {
  id: 'dracula',
  name: 'dracula',
  colors: {
    background: {
      primary: '#282A36',
      secondary: '#30323F',
      tertiary: '#3B3E4D',
      card: '#2C2E3B',
      elevated: '#44475A',
    },
    text: {
      primary: '#F8F8F2',
      secondary: '#C8CAD6',
      tertiary: '#7E86A8',
      inverse: '#282A36',
    },
    accent: {
      primary: '#BD93F9',
      secondary: '#FF79C6',
      hover: '#C9A6FA',
      active: '#9D6CF0',
      muted: 'rgba(189,147,249,0.14)',
    },
    border: {
      subtle: 'rgba(189,147,249,0.1)',
      visible: 'rgba(189,147,249,0.22)',
    },
    glass: {
      background: 'rgba(189,147,249,0.08)',
      border: 'rgba(189,147,249,0.14)',
    },
  },
};

export const gruvboxTheme: Theme = {
  id: 'gruvbox',
  name: 'gruvbox',
  colors: {
    background: {
      primary: '#1D2021',
      secondary: '#282828',
      tertiary: '#32302F',
      card: '#232323',
      elevated: '#3C3836',
    },
    text: {
      primary: '#EBDBB2',
      secondary: '#BDAE93',
      tertiary: '#928374',
      inverse: '#1D2021',
    },
    accent: {
      primary: '#FABD2F',
      secondary: '#FFD75F',
      hover: '#FBC743',
      active: '#D79921',
      muted: 'rgba(250,189,47,0.14)',
    },
    border: {
      subtle: 'rgba(250,189,47,0.1)',
      visible: 'rgba(250,189,47,0.22)',
    },
    glass: {
      background: 'rgba(250,189,47,0.08)',
      border: 'rgba(250,189,47,0.14)',
    },
  },
};

export const monokaiTheme: Theme = {
  id: 'monokai',
  name: 'monokai',
  colors: {
    background: {
      primary: '#272822',
      secondary: '#2E2F28',
      tertiary: '#3A3B32',
      card: '#2B2C25',
      elevated: '#45463B',
    },
    text: {
      primary: '#F8F8F2',
      secondary: '#C9CAB8',
      tertiary: '#8A8B7C',
      inverse: '#272822',
    },
    accent: {
      primary: '#F92672',
      secondary: '#FF6B9D',
      hover: '#FB4386',
      active: '#D81B60',
      muted: 'rgba(249,38,114,0.14)',
    },
    border: {
      subtle: 'rgba(249,38,114,0.1)',
      visible: 'rgba(249,38,114,0.22)',
    },
    glass: {
      background: 'rgba(249,38,114,0.08)',
      border: 'rgba(249,38,114,0.14)',
    },
  },
};

export const solarizedTheme: Theme = {
  id: 'solarized',
  name: 'solarized',
  colors: {
    background: {
      primary: '#002B36',
      secondary: '#073642',
      tertiary: '#0B4A58',
      card: '#04313D',
      elevated: '#12505F',
    },
    text: {
      primary: '#EEE8D5',
      secondary: '#93A1A1',
      tertiary: '#586E75',
      inverse: '#002B36',
    },
    accent: {
      primary: '#2AA198',
      secondary: '#3FC0B4',
      hover: '#33B4AA',
      active: '#1E7F78',
      muted: 'rgba(42,161,152,0.14)',
    },
    border: {
      subtle: 'rgba(42,161,152,0.1)',
      visible: 'rgba(42,161,152,0.22)',
    },
    glass: {
      background: 'rgba(42,161,152,0.08)',
      border: 'rgba(42,161,152,0.14)',
    },
  },
};

export const tokyoTheme: Theme = {
  id: 'tokyo',
  name: 'tokyo',
  colors: {
    background: {
      primary: '#1A1B26',
      secondary: '#1F2335',
      tertiary: '#292E42',
      card: '#1E2030',
      elevated: '#343B58',
    },
    text: {
      primary: '#C0CAF5',
      secondary: '#A9B1D6',
      tertiary: '#565F89',
      inverse: '#1A1B26',
    },
    accent: {
      primary: '#7AA2F7',
      secondary: '#9AB8FF',
      hover: '#8BAEF8',
      active: '#5D7FD6',
      muted: 'rgba(122,162,247,0.14)',
    },
    border: {
      subtle: 'rgba(122,162,247,0.1)',
      visible: 'rgba(122,162,247,0.22)',
    },
    glass: {
      background: 'rgba(122,162,247,0.08)',
      border: 'rgba(122,162,247,0.14)',
    },
  },
};

export const themes: Record<string, Theme> = {
  amoled: amoledTheme,
  neutral: neutralTheme,
  midnight: midnightTheme,
  coffee: coffeeTheme,
  aqua: aquaTheme,
  crimson: crimsonTheme,
  nord: nordTheme,
  sky: skyTheme,
  mint: mintTheme,
  violet: violetTheme,
  blossom: blossomTheme,
  sakura: sakuraTheme,
  terminal: terminalTheme,
  sunset: sunsetTheme,
  slate: slateTheme,
  dracula: draculaTheme,
  gruvbox: gruvboxTheme,
  monokai: monokaiTheme,
  solarized: solarizedTheme,
  tokyo: tokyoTheme,
};

export const DEFAULT_THEME_ID = 'neutral';
