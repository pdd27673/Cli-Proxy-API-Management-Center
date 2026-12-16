export interface NavItem {
  path: string;
  /** i18n key for the visible label. */
  labelKey?: string;
  /** Literal label; wins over labelKey (e.g. a configured sponsor name). */
  label?: string;
}

export interface NavModel {
  /** Always visible in the top bar. */
  primary: NavItem[];
  /** Listed in the dropdown menu. */
  menu: NavItem[];
}

interface NavModelOptions {
  /** Replaces the "Quick Start" label when a sponsor bundle is configured. */
  quickStartLabel?: string;
}

/** Pure navigation model: which pages live in the bar and which in the menu. */
export function buildNavModel(supportsPlugin: boolean, options: NavModelOptions = {}): NavModel {
  const quickStart: NavItem = options.quickStartLabel
    ? { path: '/quick-start', label: options.quickStartLabel }
    : { path: '/quick-start', labelKey: 'nav.quick_start' };

  return {
    primary: [
      { path: '/', labelKey: 'nav.dashboard' },
      { path: '/usage', labelKey: 'top_nav.usage' },
      { path: '/ai-providers', labelKey: 'top_nav.providers' },
      { path: '/routing', labelKey: 'nav.routing' },
      { path: '/quota', labelKey: 'top_nav.quota' },
      { path: '/logs', labelKey: 'top_nav.logs' },
    ],
    menu: [
      { path: '/auth-files', labelKey: 'nav.auth_files' },
      { path: '/oauth', labelKey: 'nav.oauth' },
      { path: '/config', labelKey: 'nav.config_management' },
      ...(supportsPlugin ? [{ path: '/plugins', labelKey: 'nav.plugins' }] : []),
      { path: '/system', labelKey: 'nav.system_info' },
      quickStart,
    ],
  };
}
