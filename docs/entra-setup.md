# Microsoft 365 setup (Entra app and support mailbox)

> **Easiest way:** sign in as a super admin and open **Admin > SSO Provider** (or the first-run **Admin > Setup** wizard, which shows the same steps). It walks through every click below, stores the app details in SupportMain (the secret encrypted) instead of the server's settings file, fills your values into the PowerShell commands and tests the connection. This document stays as the reference, and Part 4 (the `.env` lines) still works as a fallback; values entered in the wizard take over from `.env`.

SupportMain needs one app registration in Microsoft Entra for two things:

- **Sign-in with Microsoft** for agents and admins.
- **Sending and reading email** from the support shared mailbox through Microsoft Graph, and only that mailbox: system email (invites, password resets), customer email that becomes tickets (Part 5), and ticket replies.

You need an account that is a Global Administrator, or both Cloud Application Administrator and Exchange Organization Management. It takes about 20 minutes. The two values you copy in Part 1 go straight into `.env` on the server (Part 4). Never paste them into a chat, an email or a ticket.

Write these down as you go:

| Value | Where it comes from | Secret? |
| --- | --- | --- |
| Directory (tenant) ID | Part 1, step 4 | No |
| Application (client) ID | Part 1, step 4 | No |
| Enterprise application Object ID | Part 3, step 1 | No |
| Client secret value | Part 1, step 9 | **Yes** |
| Support mailbox address | Your shared mailbox, for example `support@yourcompany.co.za`. It is typed into SupportMain (Admin, Mail), never into the server's settings file | No |

## Part 1: Register the app

1. Go to https://entra.microsoft.com and sign in with your admin account.
2. In the left menu, open **Entra ID** (called **Identity** on some tenants) > **App registrations**, then click **+ New registration**.
3. Fill in:
   - **Name:** `SupportMain`
   - **Supported account types:** _Accounts in this organizational directory only (single tenant)_
   - **Redirect URI:** choose **Web**, and enter `https://desk.example.test/api/auth/microsoft/callback`. On a live server, use its real desk address instead of `desk.example.test`. You can add more addresses later.

   Click **Register**.
4. You land on the app's **Overview** page. Copy the **Application (client) ID** and the **Directory (tenant) ID**.
5. Nothing to change under **Authentication**. If you see _Implicit grant and hybrid flows_ there (some tenants show it under a **Settings** tab, others not at all), leave both boxes **unticked**; that is the default.
6. Open **API permissions**. `User.Read` (Microsoft Graph, Delegated) is already listed. Click **+ Add a permission** > **Microsoft Graph** > **Delegated permissions**, tick `openid`, `profile` and `email`, then click **Add permissions**.
7. Click **Grant admin consent for _your organisation_**, then **Yes**. All four permissions now show a green tick.

   **Do not add `Mail.Send` (or any other Mail permission) here.** A mail permission granted on this page applies to every mailbox in the company. Part 3 gives the app send rights on the support mailbox only.
8. Open **Certificates & secrets** > **Client secrets** > **+ New client secret**. For **Description**, enter `SupportMain server`. For **Expires**, choose **12 months**. Click **Add**.
9. Copy the **Value** column right away. It is shown only once. Don't copy the "Secret ID", which is a different thing. Put a reminder in your calendar about 11 months from now to make a new secret.

## Part 2: Check the shared mailbox

1. Go to https://admin.cloud.microsoft (Microsoft 365 admin center) > **Teams & groups** > **Shared mailboxes**.
2. Make sure the support shared mailbox exists, and note its exact address. If it doesn't exist yet, click **+ Add a shared mailbox**, then enter a name and the address.

## Part 3: Let the app send from the support mailbox only

This uses Exchange Online PowerShell. Run it from PowerShell on your Windows PC.

1. **Get the Enterprise application Object ID.** In Entra, go to **Entra ID** > **Enterprise applications**, search for `SupportMain` and open it. Copy the **Object ID** from its Overview page.

   This is **not** the Object ID on the App registration page. Using the wrong one is the most common mistake here.
2. Open **PowerShell** as Administrator and install the Exchange module. You only need to do this once:
   ```powershell
   Install-Module ExchangeOnlineManagement -Scope CurrentUser
   ```
   Answer **Y** to the prompts.
   Then let PowerShell load the module (Windows blocks module scripts by default; this allows signed scripts for your user only):
   ```powershell
   Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
   ```
   Answer **Y**. Without this, the next step fails with "the module could not be loaded".
3. Connect. A Microsoft sign-in window opens; sign in with your admin account:
   ```powershell
   Connect-ExchangeOnline
   ```
4. Paste the following, after replacing the three values in quotes at the top with yours:
   ```powershell
   $AppId    = "APPLICATION-CLIENT-ID-FROM-PART-1"
   $ObjectId = "ENTERPRISE-APP-OBJECT-ID-FROM-PART-3"
   $Mailbox  = "support@yourcompany.co.za"   # your shared mailbox's full address

   New-ServicePrincipal -AppId $AppId -ObjectId $ObjectId -DisplayName "SupportMain"
   New-ManagementScope -Name "SupportMain mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq '$Mailbox'"
   New-ManagementRoleAssignment -App $AppId -Role "Application Mail.Send" -CustomResourceScope "SupportMain mailbox"
   ```
   Each command prints a short table. A red error means something went wrong. Copy the error text (it contains no secrets) and include it when you ask for help.
5. Check that it worked. The changes can take up to an hour to apply, so if the first check isn't right, try again later:
   ```powershell
   Test-ServicePrincipalAuthorization -Identity $AppId -Resource $Mailbox
   ```
   Expect a row with **RoleName** `Application Mail.Send` and **InScope** `True`.

   Then try another mailbox, such as your own:
   ```powershell
   Test-ServicePrincipalAuthorization -Identity $AppId -Resource "you@yourcompany.co.za"
   ```
   Expect **InScope** `False`. That proves the app cannot send as anyone else.
6. Disconnect:
   ```powershell
   Disconnect-ExchangeOnline -Confirm:$false
   ```

## Part 4: Put the values on the server

On the server, open the settings file (in the SupportMain folder, `/opt/supportmain` if you used the install script):

```bash
nano /opt/supportmain/.env
```

Add these lines at the end, with your values (no quotes, no spaces around `=`):

```
MS_TENANT_ID=your-directory-tenant-id
MS_CLIENT_ID=your-application-client-id
MS_CLIENT_SECRET=your-client-secret-value
```

The mailbox address is **not** put here. You enter it in SupportMain itself in Part 5. (An older `MAIL_FROM_ADDRESS=` line still works as a fallback for system email until you do.)

Save with **Ctrl+O**, press **Enter**, then exit with **Ctrl+X**. The file is never committed to GitHub.

Then restart the containers so they pick the values up: `cd /opt/supportmain && docker compose up -d`.

## Part 5: Let SupportMain read the support mailbox (email to ticket)

This gives the app the right to read the support mailbox and mark mail as read, still only on that one mailbox. Repeat the connection from Part 3, using the same three values.

1. Open **PowerShell** and connect (a Microsoft sign-in window opens; use your admin account):
   ```powershell
   Connect-ExchangeOnline
   ```
2. Add the read role for the same mailbox scope. Use the same `$AppId` and scope name as in Part 3 (paste your own values again if this is a new PowerShell window):
   ```powershell
   $AppId   = "APPLICATION-CLIENT-ID-FROM-PART-1"
   $Mailbox = "support@yourcompany.co.za"
   New-ManagementRoleAssignment -App $AppId -Role "Application Mail.ReadWrite" -CustomResourceScope "SupportMain mailbox"
   ```
   If it says the scope "SupportMain mailbox" does not exist, run Part 3, step 4 first.
3. Check it (this can take up to an hour to apply):
   ```powershell
   Test-ServicePrincipalAuthorization -Identity $AppId -Resource $Mailbox
   ```
   Expect two rows for the support mailbox, `Application Mail.Send` and `Application Mail.ReadWrite`, both with **InScope** `True`. Then check your own mailbox: expect **InScope** `False` for both.
4. Disconnect: `Disconnect-ExchangeOnline -Confirm:$false`
5. In SupportMain (https://desk.example.test), sign in as a super admin and open **Admin** > **Mail**:
   1. Type the support mailbox's full address under **Shared mailbox address**.
   2. Tick **Email to ticket is on**.
   3. Optionally pick the **ticket type** for new tickets (the default is Service request), write a **Signature**, and under **Automatic reply to new tickets** write the subject and message (use `{{ticket}}`, `{{customer}}` and `{{subject}}`) and tick **Send the automatic reply**.
   4. Click **Save**, then **Test connection**. Expect "The mailbox can be reached and read."
6. Try it: from another email account, send a message to the support mailbox. Within about 30 seconds a ticket appears in **Tickets** > **Unassigned pool**. Open it, assign it to yourself, reply, and check the reply arrives in the other account.

What the app does and does not touch: it reads mail in the support mailbox's Inbox that arrives **after** you switch email on in Admin, Mail (older mail is left alone, and mail someone opens first is still picked up), and marks each message **read** once it has dealt with it; it never deletes mail.

If **Test connection** says "ErrorAccessDenied", the Exchange role in step 2 has not applied yet (wait up to an hour) or the `$Mailbox` or `$AppId` was mistyped. If it says Microsoft refused the app's sign-in, check the three values in the server's settings file.

## Later changes

- **New desk address** (for example, the live server): open **App registrations** > **SupportMain** > **Authentication**, and add `https://<new desk address>/api/auth/microsoft/callback` as another Web redirect URI.
- **Secret expiring:** make a new client secret (Part 1, step 8), replace `MS_CLIENT_SECRET` in `.env`, run `docker compose up -d`, then delete the old secret in Entra.
