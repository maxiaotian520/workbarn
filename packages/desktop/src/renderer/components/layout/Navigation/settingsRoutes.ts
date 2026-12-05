/**
 * Module pages reached from Settings instead of the main sidebar. They keep their own routes (other pages link to
 * them with navigation state), but count as part of Settings: the Settings sidebar, the back-to-chat controls and
 * the "last non-settings page" memory treat them like `/settings/*`.
 */
export const SETTINGS_MODULE_ROUTES = {
  assistants: '/assistants',
  workspace: '/workspace',
  updates: '/updates',
} as const;

/** True when `pathname` is `route` itself or a page below it. */
export const isRouteActive = (pathname: string, route: string): boolean =>
  pathname === route || pathname.startsWith(route + '/');

/** True for Settings pages and the module pages listed in Settings. */
export function isSettingsPath(pathname: string): boolean {
  return (
    pathname.startsWith('/settings') ||
    Object.values(SETTINGS_MODULE_ROUTES).some((route) => isRouteActive(pathname, route))
  );
}
