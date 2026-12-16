import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  IconSidebarAuthFiles,
  IconSidebarConfig,
  IconSidebarOauth,
  IconSidebarPlugins,
  IconSidebarQuickStart,
  IconSidebarSystem,
} from '@/components/ui/icons';
import { BrandMark } from '@/components/ui/BrandMark';
import type { NavItem, NavModel } from './navModel';
import styles from './TopNav.module.scss';

export interface PluginNavPage {
  path: string;
  label: string;
  /** Plugin title, shown once above a plugin's pages when it has several. */
  group?: string;
  /** Resolved plugin logo URL; falls back to the generic plugin icon. */
  logo?: string;
}

export interface TopNavActions {
  onRefresh: () => void;
  onLogout: () => void;
  language: {
    value: string;
    options: Array<{ value: string; label: string }>;
    onChange: (value: string) => void;
  };
}

interface TopNavProps {
  model: NavModel;
  pluginPages: PluginNavPage[];
  brand: string;
  /** Number of auth files, shown beside the Auth Files menu entry. */
  authFilesCount?: number | null;
  /** Right-aligned bar controls (the theme switch). */
  utilities?: ReactNode;
  /** Epoch ms of the last real data load; the "Updated" label is hidden while null. */
  updatedAt?: number | null;
  /** Utility actions listed at the bottom of the menu. */
  actions?: TopNavActions;
  headerRef?: Ref<HTMLElement>;
}

const MENU_ICONS: Record<string, ReactNode> = {
  '/auth-files': <IconSidebarAuthFiles size={18} />,
  '/oauth': <IconSidebarOauth size={18} />,
  '/config': <IconSidebarConfig size={18} />,
  '/plugins': <IconSidebarPlugins size={18} />,
  '/system': <IconSidebarSystem size={18} />,
  '/quick-start': <IconSidebarQuickStart size={18} />,
};

function PluginLogo({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false);
  return src && !failed ? (
    <img src={src} alt="" className={styles.pluginLogo} onError={() => setFailed(true)} />
  ) : (
    <IconSidebarPlugins size={18} />
  );
}

const iconProps = {
  'aria-hidden': true,
  focusable: false,
  width: 17,
  height: 17,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.65,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

const RefreshGlyph = () => (
  <svg {...iconProps}>
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5" />
  </svg>
);

const LanguageGlyph = () => (
  <svg {...iconProps}>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
  </svg>
);

const LogoutGlyph = () => (
  <svg {...iconProps}>
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4m7 14 5-5-5-5m5 5H9" />
  </svg>
);

const formatUpdated = (ms: number) => {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
};

const MenuGlyph = () => (
  <svg
    aria-hidden="true"
    focusable="false"
    width="19"
    height="19"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.65"
    strokeLinecap="round"
  >
    <path d="M4 7h16M4 12h16M4 17h16" />
  </svg>
);

const matchesPath = (pathname: string, path: string) =>
  path === '/' ? pathname === '/' || pathname === '/dashboard' : pathname.startsWith(path);

export function TopNav({
  model,
  pluginPages,
  brand,
  authFilesCount,
  utilities,
  updatedAt,
  actions,
  headerRef,
}: TopNavProps) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const [languageOpen, setLanguageOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    setLanguageOpen(false);
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  // Close after any navigation, including browser back/forward.
  useEffect(() => {
    setOpen(false);
    setLanguageOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) close();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close(true);
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open, close]);

  const focusMenuItem = (target: 'first' | 'last' | 'next' | 'prev') => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('a, button') ?? []);
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next =
      target === 'first'
        ? 0
        : target === 'last'
          ? items.length - 1
          : target === 'next'
            ? (index + 1) % items.length
            : (index - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const handleButtonKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setOpen(true);
      // The menu mounts on the next render; focus its first entry then.
      window.requestAnimationFrame(() => focusMenuItem('first'));
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, 'first' | 'last' | 'next' | 'prev'> = {
      ArrowDown: 'next',
      ArrowUp: 'prev',
      Home: 'first',
      End: 'last',
    };
    const target = keys[event.key];
    if (target) {
      event.preventDefault();
      focusMenuItem(target);
    }
  };

  // Tabbing out of the open menu closes it without stealing focus.
  const handleContainerBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (open && next && !containerRef.current?.contains(next)) close();
  };

  const labelOf = (item: NavItem) => item.label ?? (item.labelKey ? t(item.labelKey) : '');
  const menuActive =
    model.menu.some((item) => matchesPath(pathname, item.path)) ||
    pluginPages.some((page) => matchesPath(pathname, page.path));
  const menuLabel = t('top_nav.more_pages');

  return (
    <header className={`main-header ${styles.bar}`} ref={headerRef}>
      <div className={styles.inner}>
        <Link to="/" className={styles.brand}>
          <BrandMark className={styles.logo} />
          <span>{brand}</span>
        </Link>

        <nav className={styles.primary} aria-label={t('top_nav.main_label')}>
          {model.primary.map((item) => (
            <NavLink
              key={item.path}
              to={item.path}
              end={item.path === '/'}
              className={styles.navLink}
            >
              {labelOf(item)}
            </NavLink>
          ))}
        </nav>

        <div className={styles.utilities}>
          {updatedAt ? (
            <span className={styles.updated}>
              <time dateTime={new Date(updatedAt).toISOString()}>
                {t('top_nav.updated', { time: formatUpdated(updatedAt) })}
              </time>
            </span>
          ) : null}
          {utilities}
          <div className={styles.menu} ref={containerRef} onBlur={handleContainerBlur}>
            <button
              type="button"
              ref={buttonRef}
              className={styles.menuButton}
              data-active={menuActive || undefined}
              aria-label={menuLabel}
              title={menuLabel}
              aria-expanded={open}
              aria-controls={open ? menuId : undefined}
              onClick={() => setOpen((prev) => !prev)}
              onKeyDown={handleButtonKeyDown}
            >
              <MenuGlyph />
            </button>
            {open ? (
              <div
                id={menuId}
                ref={menuRef}
                className={styles.popover}
                onKeyDown={handleMenuKeyDown}
              >
                <nav aria-label={menuLabel}>
                  <ul>
                    {model.menu.map((item) => (
                      <li key={item.path}>
                        <NavLink to={item.path} className={styles.menuLink} onClick={() => close()}>
                          {MENU_ICONS[item.path]}
                          <span className={styles.menuText}>{labelOf(item)}</span>
                          {item.path === '/auth-files' && typeof authFilesCount === 'number' ? (
                            <span className={styles.count}>
                              <span aria-hidden="true">{authFilesCount}</span>
                              <span className={styles.srOnly}>
                                {t('sidebar.auth_files_count', { count: authFilesCount })}
                              </span>
                            </span>
                          ) : null}
                        </NavLink>
                      </li>
                    ))}
                    {pluginPages.length > 0 ? (
                      <li className={styles.caption} role="presentation">
                        {t('nav_groups.plugin_pages')}
                      </li>
                    ) : null}
                    {pluginPages.map((page, index) => {
                      const showGroup = page.group && page.group !== pluginPages[index - 1]?.group;
                      return (
                        <li key={page.path}>
                          {showGroup ? (
                            <span className={styles.subcaption}>{page.group}</span>
                          ) : null}
                          <NavLink
                            to={page.path}
                            className={styles.menuLink}
                            onClick={() => close()}
                          >
                            <PluginLogo src={page.logo} />
                            <span className={styles.menuText}>{page.label}</span>
                          </NavLink>
                        </li>
                      );
                    })}
                  </ul>
                </nav>
                {actions ? (
                  <ul className={styles.actions} aria-label={t('top_nav.actions')}>
                    <li>
                      <button
                        type="button"
                        className={styles.menuLink}
                        onClick={() => {
                          close();
                          actions.onRefresh();
                        }}
                      >
                        <RefreshGlyph />
                        <span className={styles.menuText}>{t('header.refresh_all')}</span>
                      </button>
                    </li>
                    <li>
                      <button
                        type="button"
                        className={styles.menuLink}
                        aria-expanded={languageOpen}
                        onClick={() => setLanguageOpen((prev) => !prev)}
                      >
                        <LanguageGlyph />
                        <span className={styles.menuText}>{t('language.switch')}</span>
                        <span className={styles.count}>
                          {actions.language.options.find(
                            (option) => option.value === actions.language.value
                          )?.label ?? ''}
                        </span>
                      </button>
                      {languageOpen ? (
                        <ul
                          className={styles.languages}
                          role="group"
                          aria-label={t('language.switch')}
                        >
                          {actions.language.options.map((option) => (
                            <li key={option.value}>
                              <button
                                type="button"
                                className={styles.languageOption}
                                aria-pressed={option.value === actions.language.value}
                                onClick={() => {
                                  actions.language.onChange(option.value);
                                  close(true);
                                }}
                              >
                                <span>{option.label}</span>
                                {option.value === actions.language.value ? (
                                  <span aria-hidden="true">✓</span>
                                ) : null}
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                    <li>
                      <button
                        type="button"
                        className={styles.menuLink}
                        onClick={() => {
                          close();
                          actions.onLogout();
                        }}
                      >
                        <LogoutGlyph />
                        <span className={styles.menuText}>{t('header.logout')}</span>
                      </button>
                    </li>
                  </ul>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </header>
  );
}
