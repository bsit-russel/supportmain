import type { AccessSummary } from '@supportmain/shared';
import { canAnywhere, seesAdmin } from '@/lib/access';

export interface SubMenuItem {
  path: string;
  label: string;
  /** Names an icon the shell knows: keeps this file free of React. */
  icon?: 'shield' | 'users' | 'accessibility' | 'desktop';
}

export interface SubMenu {
  title: string;
  items: SubMenuItem[];
}

/**
 * The second menu that slides out beside the main one on pages that have sub-pages.
 * Add a page's sub-menu here; null means the page has none.
 */
export function subMenuFor(path: string, access: AccessSummary | undefined): SubMenu | null {
  if (path === '/settings' || path.startsWith('/settings/')) {
    const items: SubMenuItem[] = [
      { path: '/settings', label: 'Accessibility', icon: 'accessibility' },
    ];
    items.push({ path: '/settings/desktop', label: 'Desktop app', icon: 'desktop' });
    if (canAnywhere(access, 'tickets.work')) {
      items.push({ path: '/settings/organogram', label: 'Organogram', icon: 'users' });
    }
    if (seesAdmin(access)) items.push({ path: '/settings/admin', label: 'Admin', icon: 'shield' });
    return { title: 'Settings', items };
  }
  if (path === '/timekeeping' || path.startsWith('/timekeeping/')) {
    const items: SubMenuItem[] = [
      { path: '/timekeeping', label: 'Timesheet' },
      { path: '/timekeeping/overtime', label: 'Overtime' },
    ];
    if (canAnywhere(access, 'reports.view')) {
      items.push({ path: '/timekeeping/report', label: 'Time report' });
      items.push({ path: '/timekeeping/sla', label: 'SLA report' });
    }
    // Finance details, for the groups ticked in Admin, Settings, Visibility.
    if (access?.financeView) items.push({ path: '/timekeeping/agreements', label: 'Agreements' });
    return { title: 'Billing', items };
  }
  return null;
}
