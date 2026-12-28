// Prism's colour variables, each given by one of YunUI's. No colour is written
// here: YunUI's stylesheet has the values, for light and dark. (npm run build
// writes app/ui/themes/yunui/tokens.gen.css.)

const soft = (c) => `color-mix(in srgb, var(${c}) 10%, transparent)`; // as YunUI's bg-*-soft
const ink = (n) => `color-mix(in srgb, var(--text-primary) ${n}%, transparent)`;

export default {
  '--ag-v2-radius': 'var(--radius-lg)',

  // One sans, YunUI's: no serif titles.
  '--font-sans': 'var(--font-sans)', '--ag-v2-font-sans': 'var(--font-sans)', '--ag-v2-display-font': 'var(--font-sans)', '--ag-v2-font-serif': 'var(--font-sans)',
  '--ag-v2-display-weight': '600', '--ag-v2-display-tracking': '0',

  '--background': 'var(--bg-base)', '--content': 'var(--bg-base)', '--sidebar': 'var(--bg-window)',
  '--surface-1': 'var(--bg-card)', '--surface-2': 'var(--bg-elevated)', '--surface-3': 'var(--accent-muted)', '--card': 'var(--bg-card)',
  '--foreground': 'var(--text-primary)', '--secondary-foreground': ink(80), '--muted-foreground': 'var(--text-tertiary)', '--placeholder': 'var(--text-tertiary)',

  '--primary': 'var(--accent)', '--primary-foreground': 'var(--accent-foreground)', '--primary-soft': 'var(--accent-subtle)', '--primary-border': 'var(--border-strong)', '--link': 'var(--info)',
  '--success': 'var(--success)', '--success-soft': soft('--success'),
  '--warning': 'var(--warning)', '--warning-soft': soft('--warning'),
  '--danger': 'var(--error)', '--danger-soft': soft('--error'),
  '--hover-wash': 'var(--bg-hover)', '--active-wash': 'var(--accent-muted)',

  '--border': 'var(--border-default)', '--border-etched': 'var(--border-subtle)', '--border-subtle': 'var(--border-subtle)', '--border-strong': 'var(--border-strong)',
  '--glass-bg': 'var(--bg-glass)', '--popover-bg': 'var(--bg-elevated)', '--composer-bg': 'var(--bg-card)',
  '--code-bg': 'var(--code-bg)', '--code-header-bg': 'var(--code-header-bg)', '--user-bubble-bg': 'var(--bg-muted)',
  '--specular-color': 'transparent',
  '--elevation-1': '0 0 0 1px var(--border-subtle), var(--shadow-md)', '--elevation-2': '0 0 0 1px var(--border-default), var(--shadow-lg)',
  '--focus-glow': '0 0 0 2px var(--border-strong)',

  // Its motion: what Prism draws moves at YunUI's pace.
  '--motion-ease': 'var(--ease-standard)',
  // As .motion-enter, .yunui-dialog-motion, .motion-collapse and Sheet move (yunui.css, "Motion utilities").
  '--motion-enter-from': 'translateY(var(--enter-offset))', '--motion-enter-filter': 'blur(var(--enter-blur))', '--motion-enter-time': 'var(--dur-base)', '--motion-enter-ease': 'var(--ease-out)',
  '--motion-window-from': 'scale(var(--pop-scale)) translateY(var(--enter-offset))', '--motion-window-filter': 'blur(var(--enter-blur))', '--motion-window-time': 'var(--dur-base)', '--motion-window-ease': 'var(--ease-out)',
  '--motion-window-to': 'none', '--motion-window-out-time': 'var(--dur-instant)', '--motion-window-out-ease': 'var(--ease-in)',
  '--motion-fold-time': 'var(--dur-base)', '--motion-fold-ease': 'var(--ease-standard)', '--motion-panel-time': 'var(--dur-slow)', '--motion-panel-ease': 'var(--ease-out)',
  '--motion-open-ease': 'var(--ease-standard)', '--motion-longest': 'var(--dur-slow)',
  '--ag-ease-standard': 'var(--ease-standard)', '--ag-ease-out': 'var(--ease-out)', '--ag-ease-in': 'var(--ease-in)', '--ag-ease-spring': 'var(--ease-spring)',
  '--pr-ease-out': 'var(--ease-out)', '--pr-ease-soft': 'var(--ease-out)', '--pr-ease-link': 'var(--ease-out)', '--pr-ease-io': 'var(--ease-in-out)', '--pr-ease-resize': 'var(--ease-standard)',
  '--ag-dur-1': 'var(--dur-fast)', '--ag-dur-2': 'var(--dur-base)', '--ag-dur-3': 'var(--dur-slow)', '--ag-dur-4': 'var(--dur-slow)',
  '--pr-t-hover': 'var(--dur-fast)', '--pr-t-in': 'var(--dur-base)', '--pr-t-out': 'var(--dur-fast)', '--pr-t-expand': 'var(--dur-slow)',

  // Prism's own drawings (the letters on the home page, usage squares): in YunUI's ink.
  '--ag-v2-ripple-ink': 'var(--text-tertiary)', '--ag-v2-ripple-wave': 'var(--text-primary)',
  ...Object.fromEntries([5, 16, 32, 50, 72, 100].map((n, i) => [`--ag-v2-heat-${i}`, ink(n)])),
  '--ag-pool-claude': 'var(--text-primary)', '--ag-pool-pro': 'var(--text-secondary)', '--ag-pool-flash': 'var(--text-tertiary)',

  '--ag-cs-tonal-0': 'var(--bg-window)', '--ag-cs-tonal-1': 'var(--bg-base)', '--ag-cs-tonal-2': 'var(--bg-card)', '--ag-cs-tonal-3': 'var(--bg-elevated)', '--ag-cs-tonal-4': 'var(--accent-muted)',
  '--ag-cs-tonal-wash': 'var(--bg-hover)', '--ag-cs-specular': 'transparent', '--ag-cs-border-1': 'var(--border-subtle)', '--ag-cs-border-2': 'var(--border-default)',
  '--ag-cs-sheen': 'none', '--ag-cs-bubble-sh': 'var(--shadow-xs)', '--ag-cs-popover-bg': 'var(--bg-elevated)', '--ag-cs-focus-halo-2': '0 0 0 2px var(--border-strong)',
  '--ag-cs-diff-add-bg': soft('--success'), '--ag-cs-diff-add-bar': 'var(--success)', '--ag-cs-diff-add-word': 'color-mix(in srgb, var(--success) 25%, transparent)',
  '--ag-cs-diff-del-bg': soft('--error'), '--ag-cs-diff-del-bar': 'var(--error)', '--ag-cs-diff-del-word': 'color-mix(in srgb, var(--error) 25%, transparent)',
};

// ── With a colour preset or accent on ───────────────────────────────────────
// YunUI's own brand and neutral rules reach its components and the flat
// variables above (palettes.gen.css). What follows is only for Prism's own
// variables; none of it applies to the default monochrome. `all` is for every
// mode; `light`, `dark` and `black` sit over it.

/** Prism's own variables (they sit over the ones above). */
export const prism = {
  all: {
    '--primary-foreground': 'var(--brand-on-solid-strong)', '--primary-soft': 'var(--brand-alpha-weak)', '--primary-border': 'var(--brand-alpha-strong)',
    '--user-bubble-bg': 'var(--brand-alpha-weak)',
    '--link': 'var(--brand-ink)',
    '--focus-glow': '0 0 0 2px var(--color-ring)', '--ag-cs-focus-halo-2': '0 0 0 2px var(--color-ring)',
    // The letters on the home page, the usage squares, the glow (the preset's second colour).
    '--ag-v2-ripple-ink': 'var(--brand-solid-strong)', '--ag-v2-ripple-wave': 'var(--brand-on-background-weak)',
    '--ag-v2-heat-0': 'var(--neutral-alpha-weak)', '--ag-v2-heat-1': 'var(--brand-alpha-weak)', '--ag-v2-heat-2': 'var(--brand-alpha-medium)',
    '--ag-v2-heat-3': 'var(--brand-alpha-strong)', '--ag-v2-heat-4': 'var(--brand-solid-medium)',
    '--ag-pool-claude': 'var(--brand-solid-strong)',
    '--glow-1': 'var(--brand-solid-strong)', '--glow-2': 'var(--accent-solid-strong)',
  },
  light: { '--ag-v2-heat-5': 'var(--brand-solid-weak)' },
  dark: { '--ag-v2-heat-5': 'var(--brand-solid-strong)' },
};

/** Controls whose YunUI styles are drawn in ink: the YunUI variable they read, on that control only. */
export const controls = {
  // Prism draws these in --primary as words (or thin marks on the sidebar):
  // YunUI's brand-as-text step reads there. None of them is filled with it.
  all: {
    ':is([data-testid="sidebar-split"], .pr-pill.is-primary, .pr-interject-btn, .pr-diff-hunk .pr-diff-code, .pr-docx a, .pr-chip[data-pinned="true"], .ig-tag)': { '--primary': '--brand-ink' },
  },
};
