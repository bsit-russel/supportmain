import { ACTIVE_ROW, useListKeys } from '@/lib/list-keys';
import { cn } from '@/lib/utils';
import type {
  AgentOption,
  AssignablePerson,
  ContactLookup,
  ContactSuggestion,
  CreateTicketRequest,
  MeResponse,
  TicketSiteOption,
  TicketView,
  WorkItemPriority,
} from '@supportmain/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useProjectTemplates } from './plan-templates';
import { FormError } from '@/components/auth-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { can, useAccess } from '@/lib/access';
import { api } from '@/lib/api';
import { useDebounced } from '@/lib/debounce';
import { navigate } from '@/lib/navigation';
import { fromLocalInput } from '@/lib/reminders';
import { VipStar } from '@/pages/customers/vip-star';
import { EMPTY_SCHEDULE, scheduleFrom, scheduleToSend } from '@/lib/schedule';
import { BookingExtras, ScheduleFields } from '@/pages/tickets/upcoming';
import { FindAssignee, useAssignablePeople } from './find-assignee';
import { SiteOptions } from './site-picker';
import { CompanyPicker, ContactsChooser } from './project-customer';
import {
  PRIORITIES,
  PRIORITY_LABELS,
  useMyTeams,
  useTeamLabels,
  useTicketTypes,
} from '@/lib/tickets';

/** The team choice for "no team": the coordinators' Unassigned pool. */
const POOL = 'pool';

/**
 * Creates a ticket. The team must be chosen on purpose: one of your own teams, or no team,
 * which sends it to the coordinators.
 */
export function NewTicketDialog({
  onClose,
  initialStart,
  stay = false,
}: {
  onClose: () => void;
  /** Shows the schedule fields starting at this time (the slot clicked on the calendar). */
  initialStart?: Date;
  /** Stay on the current page after creating, instead of opening the new ticket. */
  stay?: boolean;
}) {
  const queryClient = useQueryClient();
  const me = queryClient.getQueryData<MeResponse | null>(['me']);
  const teams = useMyTeams();
  const types = useTicketTypes();
  const [subject, setSubject] = useState('');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [team, setTeam] = useState('');
  const [priority, setPriority] = useState<WorkItemPriority>('medium');
  const [typeId, setTypeId] = useState('');
  const [due, setDue] = useState('');
  // A project ticket belongs to a company, with optional contacts who get mail updates.
  const [company, setCompany] = useState<{ id: string; name: string } | null>(null);
  const [contactIds, setContactIds] = useState<string[]>([]);
  const [missingCompany, setMissingCompany] = useState(false);
  // Optionally start a project's plan from a saved template.
  const [templateId, setTemplateId] = useState('');
  const [assignee, setAssignee] = useState(initialStart && me ? me.user.id : '');
  // The time the work is booked for (the due time comes from the SLA, not from here).
  // Kept when only the time booking failed, so pressing Create again can't make a second ticket.
  const [unbooked, setUnbooked] = useState<{ reference: string; why: string } | null>(null);
  const [booking, setBooking] = useState(() => {
    if (!initialStart) return EMPTY_SCHEDULE;
    const end = new Date(initialStart.getTime() + 30 * 60_000);
    return scheduleFrom(initialStart.toISOString(), end.toISOString());
  });
  // What goes with booked time, as on the ticket itself.
  const [onSite, setOnSite] = useState(false);
  const [remind, setRemind] = useState<number | null>(15);
  // Once a full address is typed, check the customer list: a known contact's name fills in
  // (unless one has been typed), and the company and VIP status are shown.
  const typedEmail = useDebounced(email.trim().toLowerCase(), 400);
  const looksLikeEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(typedEmail);
  const lookup = useQuery({
    queryKey: ['customers', 'lookup', typedEmail],
    queryFn: () => api<ContactLookup>(`/customers/lookup?email=${encodeURIComponent(typedEmail)}`),
    enabled: looksLikeEmail,
  });
  // Saved contacts matching what is being typed, to pick from instead of typing it all.
  const [emailFocused, setEmailFocused] = useState(false);
  const typing = useDebounced(email.trim(), 200);
  const suggestions = useQuery({
    queryKey: ['customers', 'suggestions', typing],
    queryFn: () =>
      api<ContactSuggestion[]>(`/customers/suggestions?q=${encodeURIComponent(typing)}`),
    enabled: emailFocused && typing.length >= 2,
    staleTime: 30_000,
  });
  const options = (suggestions.data ?? []).filter(
    (c) => c.email.toLowerCase() !== email.trim().toLowerCase(),
  );
  const known = looksLikeEmail ? lookup.data : undefined;
  const knownName = known?.contact?.displayName ?? '';
  const [nameTouched, setNameTouched] = useState(false);
  const shownName = nameTouched ? name : knownName || name;
  const pickContact = (c: ContactSuggestion) => {
    setEmail(c.email);
    setNameTouched(false);
    setEmailFocused(false);
  };
  const keys = useListKeys(options.length, emailFocused, email, (i) => pickContact(options[i]!), {
    labels: options.map((c) => c.email),
    text: email,
    setText: setEmail,
  });
  const access = useAccess();
  // The Project type makes it a project ticket; the server only lists it for those allowed.
  const isProject = (types.data ?? []).find((t) => t.id === typeId)?.project === true;
  const templates = useProjectTemplates(isProject);
  // The sites of the customer the ticket will be for. Until one is chosen here, the requester's
  // only site is filled in, the same as the server does; a choice goes with its customer.
  const siteQuery = isProject
    ? company && `company=${company.id}`
    : looksLikeEmail && `email=${encodeURIComponent(typedEmail)}`;
  const siteOptions = useQuery({
    queryKey: ['customers', 'site-options', siteQuery],
    queryFn: () => api<TicketSiteOption[]>(`/customers/site-options?${siteQuery || ''}`),
    enabled: !!siteQuery,
  });
  const sites = (siteQuery && siteOptions.data) || [];
  const [siteChoice, setSiteChoice] = useState<{ query: string; id: string | null } | null>(null);
  const chosenSite = siteChoice && siteChoice.query === siteQuery ? siteChoice : null;
  const own = sites.filter((o) => o.forRequester);
  const site = chosenSite
    ? (sites.find((o) => o.id === chosenSite.id) ?? null)
    : own.length === 1
      ? own[0]!
      : null;
  // People who assign in the team can give it to anyone there; others only to themselves.
  const assigner = team !== '' && team !== POOL && can(access.data, 'tickets.assign', team);
  const agents = useQuery({
    queryKey: ['team-agents', team],
    queryFn: () => api<AgentOption[]>(`/teams/${team}/agents`),
    enabled: assigner,
  });
  const people = assigner ? (agents.data ?? []).filter((a) => a.id !== me?.user.id) : [];
  // Typing a name finds a person or a team; a person brings their team with them.
  const labels = useTeamLabels();
  const assignable = useAssignablePeople();
  const [picked, setPicked] = useState<AssignablePerson | null>(null);
  // Only places where this person can create a ticket, as the Team list offers. Someone with
  // no team there (C-level, say) can be given a ticket of any team, or of none.
  const findable = assignable.filter((p) => !p.teamId || teams.some((t) => t.id === p.teamId));
  const senior = picked !== null && !picked.teamId && picked.id === assignee;
  const chooseTeam = (id: string) => {
    setTeam(id);
    if (senior) return;
    setAssignee('');
    setPicked(null);
  };

  // As on the ticket's Assign form: a chosen person can be booked straight away.
  const bookable = team !== '' && (team !== POOL || senior) && assignee !== '';
  const timed = bookable ? scheduleToSend(booking) : null;
  const schedule = timed
    ? { ...timed, onSite: onSite && site !== null, remindMinutes: remind }
    : timed;

  const create = useMutation({
    mutationFn: async (body: CreateTicketRequest) => {
      const ticket = await api<TicketView>('/tickets', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      let failed: string | null = null;
      if (schedule && body.assigneeUserId) {
        try {
          await api(`/tickets/${ticket.reference}/assign`, {
            method: 'POST',
            body: JSON.stringify({ schedule }),
          });
        } catch (error) {
          failed = (error as Error).message;
        }
      }
      return { ...ticket, failed };
    },
    onSuccess: async (ticket) => {
      await queryClient.invalidateQueries({ queryKey: ['tickets'] });
      await queryClient.invalidateQueries({ queryKey: ['calendar'] });
      if (ticket.failed) {
        setUnbooked({ reference: ticket.reference, why: ticket.failed });
        return;
      }
      onClose();
      if (!stay) navigate(`/tickets/${ticket.reference}`);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (isProject && !company) {
      setMissingCompany(true);
      return;
    }
    create.mutate({
      subject,
      ...(isProject && company
        ? { companyId: company.id, contactIds }
        : { requesterEmail: email, requesterName: shownName || undefined }),
      teamNodeId: team === POOL ? null : team,
      priority,
      typeId,
      assigneeUserId: (team === POOL && !senior) || !assignee ? null : assignee,
      ...(isProject && { dueAt: fromLocalInput(due) }),
      ...(isProject && templateId ? { templateId } : {}),
      ...(chosenSite && { siteId: site?.id ?? null }),
    });
  };

  return (
    <Dialog title="New ticket" onClose={onClose}>
      <form className="grid gap-2" onSubmit={submit}>
        <div className="grid gap-1">
          <Label htmlFor="new-subject">Subject</Label>
          <Input
            id="new-subject"
            required
            maxLength={500}
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
          />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="grid gap-1">
            <Label htmlFor="new-priority">Priority</Label>
            <Select
              id="new-priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value as WorkItemPriority)}
            >
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </option>
              ))}
            </Select>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="new-type">Type</Label>
            <Select
              id="new-type"
              required
              value={typeId}
              onChange={(e) => setTypeId(e.target.value)}
            >
              <option value="" disabled>
                Choose a type…
              </option>
              {(types.data ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
            {types.data?.length === 0 && (
              <p className="text-xs text-muted-foreground">
                Your group doesn’t create tickets. Ask an admin if it should.
              </p>
            )}
          </div>
        </div>
        {isProject ? (
          <>
            <div className="grid gap-1">
              <span className="text-sm font-medium">Company</span>
              <CompanyPicker
                value={company}
                onPick={(c) => {
                  if (c.id !== company?.id) setContactIds([]);
                  setCompany(c);
                  setMissingCompany(false);
                }}
              />
              {missingCompany && (
                <p role="alert" className="text-xs text-destructive">
                  Choose the customer company for this project.
                </p>
              )}
            </div>
            {(templates.data ?? []).length > 0 && (
              <div className="grid gap-1">
                <Label htmlFor="new-template">Start from template (optional)</Label>
                <Select
                  id="new-template"
                  value={templateId}
                  onChange={(e) => setTemplateId(e.target.value)}
                >
                  <option value="">No template, an empty plan</option>
                  {(templates.data ?? []).map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.phaseCount} phase{t.phaseCount === 1 ? '' : 's'})
                    </option>
                  ))}
                </Select>
              </div>
            )}
            {company && (
              <div className="grid gap-1">
                <span className="text-sm font-medium">Mail contacts (optional)</span>
                <span className="text-xs text-muted-foreground">
                  The people at {company.name} who get updates about this project.
                </span>
                <ContactsChooser
                  companyId={company.id}
                  value={contactIds}
                  onChange={setContactIds}
                />
              </div>
            )}
          </>
        ) : (
          <>
            <div className="grid gap-1">
              <Label htmlFor="new-requester">Requester’s email address</Label>
              <div className="relative">
                <Input
                  id="new-requester"
                  // Plain text with an email keyboard, and the hints password managers respect,
                  // so Bitwarden and the like don't offer the agent's own address here.
                  type="text"
                  inputMode="email"
                  name="requester-contact"
                  data-bwignore="true"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-form-type="other"
                  required
                  pattern="[^\s@]+@[^\s@]+\.[^\s@]{2,}"
                  title="An email address such as name@example.com"
                  autoComplete="off"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  onFocus={() => setEmailFocused(true)}
                  // Wait a moment so a click on a suggestion still lands.
                  onBlur={() => setTimeout(() => setEmailFocused(false), 150)}
                  onKeyDown={(e) => {
                    if (keys.onKeyDown(e)) return;
                    if (e.key === 'Escape' && emailFocused && options.length > 0) {
                      // Closes the list, not the whole form.
                      e.stopPropagation();
                      e.nativeEvent.stopImmediatePropagation();
                      setEmailFocused(false);
                    }
                  }}
                />
                {emailFocused && options.length > 0 && (
                  <ul
                    aria-label="Matching contacts"
                    className="field-surface absolute inset-x-0 top-full z-50 mt-1 grid max-h-60 overflow-auto rounded-md border bg-card p-1 text-sm text-card-foreground shadow-md"
                  >
                    {options.map((c, i) => (
                      <li key={c.email}>
                        <button
                          type="button"
                          tabIndex={-1}
                          className={cn(
                            'w-full rounded px-2 py-1 text-left hover:bg-accent',
                            i === keys.active && ACTIVE_ROW,
                          )}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => pickContact(c)}
                        >
                          <span className="block truncate">
                            {c.vip && <VipStar className="mr-1 size-3" />}
                            {c.displayName ?? c.email}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {c.displayName && `${c.email}`}
                            {c.company && `${c.displayName ? ' · ' : ''}${c.company}`}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {known && (known.contact || known.company) && (
                <p role="status" className="text-xs text-muted-foreground">
                  {known.contact?.vip && <VipStar className="mr-1 size-3" />}
                  {known.contact ? 'Existing contact' : 'New contact'}
                  {known.company && ` at ${known.company.name}`}
                </p>
              )}
            </div>
            <div className="grid gap-1">
              <Label htmlFor="new-name">Requester’s name (optional)</Label>
              <Input
                id="new-name"
                value={shownName}
                onChange={(e) => {
                  setName(e.target.value);
                  setNameTouched(true);
                }}
              />
            </div>
          </>
        )}
        {sites.length > 0 && (
          <div className="grid gap-1">
            <Label htmlFor="new-site">Site (optional)</Label>
            <Select
              id="new-site"
              value={site?.id ?? ''}
              onChange={(e) =>
                setSiteChoice({ query: siteQuery || '', id: e.target.value || null })
              }
            >
              <option value="">No site</option>
              <SiteOptions sites={sites} />
            </Select>
          </div>
        )}
        <FindAssignee
          people={findable}
          teams={teams}
          labels={labels}
          onTeam={chooseTeam}
          onPerson={(person) => {
            if (person.teamId) setTeam(person.teamId);
            else if (team === '') setTeam(POOL);
            setAssignee(person.id);
            setPicked(person);
          }}
        />
        <div className="grid gap-1">
          <Label htmlFor="new-team">Team</Label>
          <Select id="new-team" required value={team} onChange={(e) => chooseTeam(e.target.value)}>
            <option value="" disabled>
              Choose a team…
            </option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
            <option value={POOL}>{senior ? 'No team' : 'No team: send to the coordinators'}</option>
          </Select>
        </div>
        {senior && team === POOL && <p className="text-sm">Assigned to {picked.displayName}.</p>}
        {team !== '' && team !== POOL && (
          <div className="grid gap-1">
            <Label htmlFor="new-assignee">Assign to</Label>
            <Select
              id="new-assignee"
              value={assignee}
              onChange={(e) => setAssignee(e.target.value)}
            >
              <option value="">Nobody yet: anyone in the team</option>
              {me && <option value={me.user.id}>Me ({me.user.displayName})</option>}
              {picked && picked.id !== me?.user.id && !people.some((a) => a.id === picked.id) && (
                <option value={picked.id}>{picked.displayName}</option>
              )}
              {people.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.displayName}
                </option>
              ))}
            </Select>
          </div>
        )}
        {isProject && (
          <div className="grid gap-1">
            <Label htmlFor="new-due">Due date and time</Label>
            <Input
              id="new-due"
              type="datetime-local"
              value={due}
              onChange={(e) => setDue(e.target.value)}
            />
          </div>
        )}
        {bookable && <ScheduleFields value={booking} onChange={setBooking} />}
        {timed && (
          <BookingExtras
            siteName={site?.name ?? null}
            noSite={
              sites.length > 0 ? 'choose a site above first' : 'the customer has no sites yet'
            }
            onSite={onSite}
            onOnSite={setOnSite}
            remind={remind}
            onRemind={setRemind}
          />
        )}
        {unbooked && (
          <p role="alert" className="text-sm text-destructive">
            The ticket was created, but the time wasn’t booked: {unbooked.why}{' '}
            <button
              type="button"
              className="underline"
              onClick={() => {
                onClose();
                navigate(`/tickets/${unbooked.reference}`);
              }}
            >
              Open the ticket
            </button>
          </p>
        )}
        <FormError error={create.error} />
        <div className="flex justify-end gap-2">
          <Button type="submit" disabled={create.isPending || !!unbooked || schedule === undefined}>
            {create.isPending ? 'Creating…' : 'Create ticket'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
