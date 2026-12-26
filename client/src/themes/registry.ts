/**
 * The themes a person can pick. A theme only changes the look: its styles and fonts load when it
 * is picked, and the markup stays the same. To add one, add a folder under src/themes with an
 * stylesheet named after the theme ID that imports its fonts and theme.css, and list it here.
 */
export interface Theme {
  id: string
  name: string
  tagline: string
  /** Page background, accent and a second colour: the chooser's preview and the first paint. */
  swatch: readonly [string, string, string]
  /** The browser's toolbar colour on phones. */
  themeColor: string
  load?: () => Promise<{ default: string }>
}

export const themes: readonly Theme[] = [
  {
    id: 'evergreen', name: 'Evergreen Light', tagline: 'Deep green on warm white.',
    swatch: ['#f5f5ee', '#154b40', '#c8edb3'], themeColor: '#fbfbf8',
  },
  {
    id: 'evergreen-dark', name: 'Evergreen Dark', tagline: 'Mint on dark forest green.',
    swatch: ['#111a16', '#a4cfae', '#265344'], themeColor: '#1a2721',
    load: () => import('./evergreen-dark/evergreen-dark.css?url'),
  },
  {
    id: 'neon-grid', name: 'Neon Grid', tagline: 'Cyan and magenta on black.',
    swatch: ['#05070d', '#00e5f0', '#ff3ad0'], themeColor: '#05070d',
    load: () => import('./neon-grid/neon-grid.css?url'),
  },
  {
    id: 'amber-84', name: 'Amber 84', tagline: 'Amber terminal from 1984.',
    swatch: ['#140c02', '#ffb000', '#7a5200'], themeColor: '#140c02',
    load: () => import('./amber-84/amber-84.css?url'),
  },
  {
    id: 'case-file', name: 'Case File', tagline: 'Ink and stamps on paper.',
    swatch: ['#ece3cc', '#26221c', '#b3261e'], themeColor: '#ece3cc',
    load: () => import('./case-file/case-file.css?url'),
  },
]

/** The theme with this ID, or Evergreen Light. */
export const findTheme = (id: string | null | undefined): Theme => themes.find((t) => t.id === id) ?? themes[0]
