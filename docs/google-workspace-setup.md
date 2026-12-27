# Google Workspace mail set-up

SupportMain can read and send the support mailbox through the Gmail API instead of Microsoft 365. Choose it in **Admin, SSO Provider** (or in the first-run wizard's Mail step). One provider is used at a time; the choice is remembered and only that provider's settings show.

## How it connects, and why

SupportMain signs in **as the support mailbox itself** (OAuth, one permission: `gmail.modify`, which reads, marks as read and sends mail for the mailbox that signs in). The long-lasting token it keeps (encrypted in the database, never shown again) reaches that one mailbox and nothing else: not other people's mail, Drive or Calendar.

Google's "domain-wide delegation" with a service account was ruled out: it cannot be limited to one mailbox, so a leaked key could read every mailbox in the company. Google's own [best-practice page](https://knowledge.workspace.google.com/admin/apps/domain-wide-delegation-best-practices) recommends OAuth consent where it works.

## Requirements

- A Google Workspace admin account (to make the Cloud project and the OAuth client).
- The support mailbox must be a normal Workspace **user**, not a Google Group. Give it a strong password.
- The site address (Admin, Site) must be a real public domain name over https. Google refuses redirect addresses on IP addresses and private names such as `.test` or `.local`.

## Steps (also written out in the app)

1. **Google Cloud:** `https://console.cloud.google.com`, project picker, New project, name `SupportMain`, your organisation.
2. **Enable the Gmail API:** APIs & Services, Library, Gmail API, Enable.
3. **Consent screen (Google Auth Platform):** app name `SupportMain`, Audience **Internal** (no Google review; the sign-in does not expire after 7 days), add the `.../auth/gmail.modify` scope under Data access.
4. **OAuth client:** Clients, Create client, Web application, name `SupportMain`, authorised redirect URI exactly `https://<desk address>/api/google-mail/callback` (shown in the app). Copy the Client ID and Client secret.
5. **In SupportMain:** Admin, SSO Provider, choose Google Workspace, paste the Client ID and secret, Save.
6. Click **Connect**, sign in **as the support mailbox**, Allow. You return to SupportMain, which shows "Connected as ...".
7. **Admin, Mail:** type the mailbox address, Test connection, switch email on.

If Google says the app is blocked: Admin console, Security, Access and data control, API controls, Manage Third-Party App Access, Configure new app, search by Client ID, **Trusted**.

## Things to know

- Google switches the connection off when the mailbox's **password is changed** or access for the app is removed. Mail then fails like any mailbox problem (admins are alerted after 10 minutes, Admin, Mail shows the error) and **Reconnect** in Admin, SSO Provider fixes it.
- Changing the Client ID needs that client's secret and drops the old connection. Pasting a new secret for the same client keeps the connection.
- Invites and password-reset emails go out through the same mailbox when Google is the chosen provider.
- Signing in with Google (SSO for staff) is a separate, not yet built item. "Sign in with Microsoft" keeps working as set while Google is the mail provider.

## How it is tested

`api/src/mail/fake-gmail.ts` is a pretend Google (token address, profile, list, read, mark as read, send, attachments, slow-down and revoked-token answers) that the connector and the whole set-up flow run against in the automated tests (`gmail-connector.test.ts`, `api/src/setup/google.test.ts`). It cannot show how the real Google consent screen, Cloud console and Gmail behave. **The first run against a real Workspace account is still to do** (checklist for that run): connect succeeds; Test connection is OK; a customer email becomes a ticket and is marked read; an agent reply arrives threaded in the customer's mail app (check the Message-ID Gmail assigns, headers and the signature/font); an attachment and a signature logo arrive; changing the mailbox password turns the connection off and Reconnect fixes it.

## Known limits and things to check on the real account

- **Disconnect** only forgets the token on our side. To take access away at Google too, remove SupportMain under the mailbox's Google Account, Security, Third-party access.
- **A send whose answer is lost** (Google accepted it but the reply never reached us) is retried and so can send twice. A fix needs a Message-ID derived from the outbox row and a look-up before the retry; it only works if Gmail keeps or indexes our own Message-ID, which needs checking on the real account.
- **Character sets:** the connector decodes message bodies with the character set named in the part's header. Confirm on a real Latin-1 / Windows-1252 email that accents are right (if Gmail already returns UTF-8 bytes this needs a small change).
- **Large replies:** the JSON send call may refuse an email over about 5 MB while SupportMain allows up to 10 MB of attachments; the upload address may be needed for those.
- **The `after:` search** is asked from one second before the start point and filtered exactly; confirm no mail is missed or doubled at the boundary.
- **Forwarded email** inside an email (`message/rfc822` parts with no file name) is not imported as a file.
