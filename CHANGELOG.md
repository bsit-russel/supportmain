# Changelog

What changed in each release, newest first. Settings, Admin, Updates shows the entries newer than
the installed version. Write one bullet per change. A bullet that starts with `Action:` is something
the admin must do after updating (a recalculation, a setting to check) and is shown apart.

## 0.1.2 - 2026-12-31

- Security fixes. Update as soon as you can.
- Email to ticket now checks that the mail provider confirmed the sender. An email it could not confirm always starts a new ticket, marked "Sender not verified", instead of joining an existing one.
- Customers can still bring others in, third parties included, by adding them to Cc. Only an email from a confirmed sender does this, up to 10 people; any more are named in the message.
- A colleague of the requester can still reply to an email they were sent, but a ticket number typed into a new subject only works for people already on a service ticket.
- Only super admins can invite people, change their name or email address, send them a password reset or reset their authenticator. Changing an email address signs that person out and tells the old address.
- Wrong authenticator codes count towards the account lockout even when the password is typed again in between.
- Action: send a test reply to a ticket from an outside mailbox and check that it lands on that ticket.

## 0.1.1 - 2026-12-31

- Personal data tools for POPIA and similar laws, for super admins. A customer contact's data can be exported as a ZIP or deleted: their name, email address, phone number, messages and files go, while tickets, your team's replies, time and billing stay under "Former contact". Staff data can be exported too.
- The first-run setup screen shows the command for the setup code in its own box with a copy button.

## 0.1.0 - 2026-12-27

- First tagged release of SupportMain, a self-hosted helpdesk for South African IT support teams.
- Tickets: service and project tickets, ticket types, tags, watchers and @mentions in internal notes, bulk Assign and Merge, saved list views (card, classic, compact, table, inbox), ticket peek, a Cancelled view, and an optional customer site on each ticket. A customer reply on a resolved or closed ticket reopens it instead of making a new one.
- Project tickets: phases and subtasks with a board, reusable phase templates, an option to make time compulsory when completing a subtask, project notes, a customer progress report and an internal billing report (CSV and PDF).
- Email to ticket: Microsoft 365 shared mailbox through Microsoft Graph, or Google Workspace through Gmail (Google not yet tested against a real Workspace account). Threading, auto-reply, HTML signatures per organisation, group and person, closing notes, virus scanning with ClamAV, spam blocking and blocked senders.
- SLA timers per customer and priority, with business hours, South African public holidays, warnings at 80% and 90%, and a time-left note on every ticket.
- Timekeeping: time logged from the reply box, timesheets, overtime, rounding, pay and billing multipliers, customer hourly rates, block hours, travel by kilometre, rates that apply from a chosen date, and block hours in closed months frozen five days after month end. Time report and SLA report with CSV and Excel downloads, plus an Agreements table for finance details.
- People and access: organogram editor (C-level, divisions, departments, teams), per-group visibility settings, access between teams, mixed teams for service and project work, job titles, locking and disabling accounts, sign-in with Microsoft or a local password with a built-in authenticator code, and extra confirmation for super admin changes.
- Customers with sites and contacts, VIP marking, a Calendar (5-day and month) with on-site visits and booked-time reminders, personal tasks and a customisable Home dashboard.
- Live bell notifications with a chime, browser push, and Away, Lunch and Do not disturb status shown beside names and in people pickers.
- Desktop companion app for Windows (installs without admin rights) and Linux (AppImage): pair it from Settings, Desktop app, and it shows slide-in notification cards and your status. It can update itself, asking first or automatically. All work stays in the browser. It is unsigned for now.
- Choose the accent colour and the page and card colours for light and dark mode (Settings, Admin, Appearance).
- First-run setup wizard (site address and certificates, mail, Microsoft sign-in) and a one-file installer that generates strong secrets.
- Super admins can update SupportMain from Settings, Admin, Updates, with a database backup first and an automatic roll back if the update fails. Old images and build cache are cleaned up after each update.
- Nightly encrypted backups, with a second copy to a NAS share or a mounted drive, saved backups can be downloaded from the screen, and restore runs from the screen or the server (Settings, Admin, Backups).
- Limits on repeated sign-in tries per network address, and security headers.
- Action: set a backup password in Settings, Admin, Backups; no backups are made until you do.
- Action: with Let's Encrypt or Cloudflare certificates, press Apply once more in Settings, Admin, Site so browsers are told to use https only.
