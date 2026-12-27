import type {
  AccessSummary,
  AuditPage,
  HomeModuleId,
  MyTicketCounts,
  TicketPage,
} from '@supportmain/shared';
import { useQuery } from '@tanstack/react-query';
import {
  CalendarClock,
  AlarmClock,
  CircleDashed,
  Clock,
  Gauge,
  Inbox,
  ScrollText,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { canAnywhere } from '@/lib/access';
import { api } from '@/lib/api';
import { AUDIT_LABELS } from '@/lib/audit';
import { timeAgo } from '@/lib/devices';
import { navigate } from '@/lib/navigation';
import { referenceLabel } from '@/lib/reference';
import { OPEN_STATUSES, STATUS_LABELS, usePoolCount } from '@/lib/tickets';
import { cn } from '@/lib/utils';
import { groupEntries } from '@/pages/admin/audit';
import { UpcomingPanel } from '@/pages/tickets/upcoming';
import type { SizeLimits } from './blocks';
import { ClockModule } from './clock-widget';
import { TimerModule } from './timer-widget';

/** A piece of the Home dashboard. Other areas add theirs here. */
export interface HomeModule extends SizeLimits {
  id: HomeModuleId;
  title: string;
  icon: LucideIcon;
  /** The size it starts at when someone adds it. */
  w: number;
  h: number;
  /** Who is offered it. The data inside is checked again by the server. */
  available: (access: AccessSummary | undefined) => boolean;
  /** The widget's size in blocks is passed so a module can shrink to a compact form. */
  Body: (props: { w: number; h: number }) => ReactNode;
}

const link = (href: string) => (e: { preventDefault: () => void }) => {
  e.preventDefault();
  navigate(href);
};

/** How many lines the audit widget shows before the link to the full log. */
const AUDIT_ROWS = 20;

const EMPTY = 'text-sm text-muted-foreground';

function UpcomingModule() {
  return (
    <UpcomingPanel
      heading={false}
      label="Bookings and tasks"
      className="rounded-none border-0 p-0"
    />
  );
}

function MyTicketsModule() {
  const mine = useQuery({
    queryKey: ['tickets', 'home-mine'],
    queryFn: () =>
      api<TicketPage>(
        `/tickets?${new URLSearchParams({
          assignee: 'me',
          status: OPEN_STATUSES.join(','),
          sort: 'due',
        }).toString()}`,
      ),
  });
  const tickets = mine.data?.tickets ?? [];
  if (mine.isPending) return <p className={EMPTY}>Loading…</p>;
  if (tickets.length === 0) return <p className={EMPTY}>No open tickets are assigned to you.</p>;
  return (
    <div className="grid gap-2">
      <ul className="grid gap-1">
        {tickets.map((t) => (
          <li key={t.id}>
            <a
              href={`/tickets/${t.reference}`}
              onClick={link(`/tickets/${t.reference}`)}
              className="grid gap-0.5 rounded-md px-2 py-1 text-sm hover:bg-accent/50"
            >
              <span className="text-xs text-muted-foreground">
                {referenceLabel(t.reference)} · {STATUS_LABELS[t.status]}
              </span>
              <span className="truncate">{t.subject}</span>
            </a>
          </li>
        ))}
      </ul>
      {mine.data?.next && (
        <a
          href="/tickets?view=mine"
          onClick={link('/tickets?view=mine')}
          className="px-2 text-sm text-primary hover:underline"
        >
          See all my open tickets
        </a>
      )}
    </div>
  );
}

/**
 * Open tickets nobody is assigned to, in the teams the person works (managers see down their
 * branch, team leads their team; coordinators see all of them, since assigning is their job).
 * The server applies the same rule, so this only asks for it.
 */
function UnassignedModule() {
  const open = useQuery({
    queryKey: ['tickets', 'home-unassigned'],
    queryFn: () =>
      api<TicketPage>(
        `/tickets?${new URLSearchParams({
          assignee: 'none',
          workable: 'true',
          status: OPEN_STATUSES.join(','),
          sort: 'oldest',
        }).toString()}`,
      ),
  });
  const tickets = open.data?.tickets ?? [];
  if (open.isPending) return <p className={EMPTY}>Loading…</p>;
  if (tickets.length === 0) return <p className={EMPTY}>No unassigned tickets in your teams.</p>;
  return (
    <div className="grid gap-2">
      <ul className="grid gap-1">
        {tickets.map((t) => (
          <li key={t.id}>
            <a
              href={`/tickets/${t.reference}`}
              onClick={link(`/tickets/${t.reference}`)}
              className="grid gap-0.5 rounded-md px-2 py-1 text-sm hover:bg-accent/50"
            >
              <span className="text-xs text-muted-foreground">
                {referenceLabel(t.reference)} · {t.team ? t.team.name : 'No team'}
              </span>
              <span className="truncate">{t.subject}</span>
            </a>
          </li>
        ))}
      </ul>
      {open.data?.next && (
        <a
          href="/tickets?view=open"
          onClick={link('/tickets?view=open')}
          className="px-2 text-sm text-primary hover:underline"
        >
          See all open tickets
        </a>
      )}
    </div>
  );
}

function Figure({
  value,
  label,
  alert,
  wide,
}: {
  value: number | undefined;
  label: string;
  alert?: boolean;
  /** Spans both columns (the bottom figure of the one-block form). */
  wide?: boolean;
}) {
  return (
    <div
      className={cn(
        'grid content-center justify-items-center gap-0.5 px-2 text-center',
        wide && 'col-span-2',
      )}
    >
      <span className={cn('text-3xl font-semibold', alert && value && 'text-destructive')}>
        {value ?? '–'}
      </span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

function TicketCountsModule({ w, h }: { w: number; h: number }) {
  const compact = w === 1 && h === 1;
  const counts = useQuery({
    queryKey: ['tickets', 'my-counts'],
    queryFn: () => api<MyTicketCounts>('/tickets/my-counts'),
  });
  return (
    <a
      href="/tickets?view=mine"
      onClick={link('/tickets?view=mine')}
      className={cn(
        'grid h-full rounded-md hover:bg-accent/50',
        compact ? 'grid-cols-2 grid-rows-2' : 'grid-cols-3',
      )}
    >
      <Figure value={counts.data?.mine} label="Open" />
      <Figure value={counts.data?.overdue} label="Overdue" alert />
      <Figure value={counts.data?.awaiting} label="Awaiting reply" wide={compact} />
    </a>
  );
}

function PoolModule() {
  const pool = usePoolCount(true);
  const n = pool.data?.count;
  return (
    <a
      href="/tickets?view=unassigned"
      onClick={link('/tickets?view=unassigned')}
      className="grid h-full content-center justify-items-center gap-1 rounded-md text-center hover:bg-accent/50"
    >
      <span className="text-3xl font-semibold">{n ?? '–'}</span>
      <span className="text-xs text-muted-foreground">
        {n === 0 ? 'Nothing to hand out' : 'waiting to be handed out'}
      </span>
    </a>
  );
}

function AuditModule() {
  // Looking at the audit log is itself recorded, so this loads once and is kept for a while.
  const log = useQuery({
    queryKey: ['admin', 'audit', 'home'],
    queryFn: () => api<AuditPage>('/admin/audit?home=true'),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  // The same folding of repeats as the main audit log, so a burst of the same thing is one line.
  const groups = groupEntries(log.data?.entries ?? []).slice(0, AUDIT_ROWS);
  if (log.isPending) return <p className={EMPTY}>Loading…</p>;
  return (
    <div className="grid gap-2">
      <ul className="grid gap-1">
        {groups.map(({ first: e, entries: repeats }) => (
          <li key={e.id} className="grid gap-0.5 px-2 text-sm">
            <span className="truncate">
              {AUDIT_LABELS[e.action] ?? e.action}
              {e.target?.name && <strong className="font-medium"> · {e.target.name}</strong>}
              {repeats.length > 1 && (
                <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                  ×{repeats.length}
                </span>
              )}
            </span>
            <span className="text-xs text-muted-foreground">
              {e.actor?.displayName ?? 'System'} · {timeAgo(e.occurredAt)}
            </span>
          </li>
        ))}
      </ul>
      <Button
        variant="ghost"
        size="sm"
        className="justify-self-start"
        onClick={() => navigate('/settings/admin?tab=audit')}
      >
        Open the full audit log
      </Button>
    </div>
  );
}

const works = (a: AccessSummary | undefined) => canAnywhere(a, 'tickets.work');

/**
 * Every module, with the smallest and largest size it can be given. Sizes are whole blocks;
 * a module is placed at most once.
 */
export const HOME_MODULES: HomeModule[] = [
  {
    id: 'upcoming',
    title: 'Upcoming',
    icon: CalendarClock,
    w: 2,
    h: 2,
    minW: 2,
    minH: 2,
    maxW: 4,
    maxH: 4,
    available: works,
    Body: UpcomingModule,
  },
  {
    id: 'my-tickets',
    title: 'My open tickets',
    icon: Inbox,
    w: 2,
    h: 2,
    minW: 2,
    minH: 1,
    maxW: 6,
    maxH: 6,
    available: works,
    Body: MyTicketsModule,
  },
  {
    id: 'ticket-counts',
    title: 'My ticket counts',
    icon: Gauge,
    w: 1,
    h: 1,
    minW: 1,
    minH: 1,
    maxW: 1,
    maxH: 1,
    available: works,
    Body: TicketCountsModule,
  },
  {
    id: 'pool',
    title: 'Unassigned pool',
    icon: Users,
    w: 1,
    h: 1,
    minW: 1,
    minH: 1,
    maxW: 2,
    maxH: 2,
    available: (a) => a?.coordinator === true,
    Body: PoolModule,
  },
  {
    id: 'unassigned',
    title: 'Unassigned tickets',
    icon: CircleDashed,
    w: 2,
    h: 2,
    minW: 2,
    minH: 1,
    maxW: 6,
    maxH: 6,
    available: works,
    Body: UnassignedModule,
  },
  {
    id: 'audit',
    title: 'Audit log',
    icon: ScrollText,
    w: 3,
    h: 2,
    minW: 2,
    minH: 2,
    maxW: 8,
    maxH: 6,
    available: (a) => canAnywhere(a, 'people.manage'),
    Body: AuditModule,
  },
  {
    id: 'clock',
    title: 'Date and time',
    icon: Clock,
    w: 1,
    h: 1,
    minW: 1,
    minH: 1,
    maxW: 1,
    maxH: 1,
    available: () => true,
    Body: ClockModule,
  },
  {
    id: 'timer',
    title: 'Timer and alarm',
    icon: AlarmClock,
    w: 1,
    h: 1,
    minW: 1,
    minH: 1,
    maxW: 1,
    maxH: 1,
    available: () => true,
    Body: TimerModule,
  },
];

export const moduleById = (id: HomeModuleId): HomeModule => HOME_MODULES.find((m) => m.id === id)!;
