---
name: add-signal
description: Add Signal as a channel using signal-cli. Can replace other channels entirely or run alongside them. Requires signal-cli installed on the host system.
triggers:
  - "add.?signal"
  - "signal.?channel"
  - "signal.?cli"
  - "signal.?integration"
  - "signal.?setup"
---

# Add Signal Channel

This skill adds Signal support to NanoClaw via [signal-cli](https://github.com/AsamK/signal-cli), then walks through interactive setup.

## Phase 1: Pre-flight

### Check if already applied

Check if `src/channels/signal.ts` exists. If it does, skip to Phase 3 (Setup). The code changes are already in place.

### Ask the user

Use `AskUserQuestion` to collect configuration:

AskUserQuestion: Is signal-cli already installed on your system, and do you have a Signal account registered with it?

If signal-cli is not installed, guide them through installation (Phase 3).  
If it is installed and registered, collect the phone number now.

## Phase 2: Apply Code Changes

### Ensure channel remote

```bash
git remote -v
```

If `signal` is missing, add it:

```bash
git remote add signal https://github.com/qwibitai/nanoclaw-signal.git
```

### Merge the skill branch

```bash
git fetch signal main
git merge signal/main || {
  git checkout --theirs package-lock.json
  git add package-lock.json
  git merge --continue
}
```

This merges in:
- `src/channels/signal.ts` (SignalChannel class with self-registration via `registerChannel`)
- `src/channels/signal.test.ts` (unit tests with signal-cli mock)
- `import './signal.js'` appended to the channel barrel file `src/channels/index.ts`
- `SIGNAL_PHONE_NUMBER` in `.env.example`

If the merge reports conflicts, resolve them by reading the conflicted files and understanding the intent of both sides.

### Validate code changes

```bash
npm install
npm run build
npx vitest run src/channels/signal.test.ts
```

All tests must pass and build must be clean before proceeding.

## Phase 3: Setup

### Install signal-cli (if needed)

If the user does not have signal-cli installed:

> signal-cli is a command-line interface for Signal. Install it with:
>
> **macOS (Homebrew):**
> ```bash
> brew install signal-cli
> ```
>
> **Linux (Debian/Ubuntu) — via apt:**
> ```bash
> # Download the latest .deb from https://github.com/AsamK/signal-cli/releases
> # Example (replace VERSION with the latest):
> VERSION=0.13.15
> wget "https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/signal-cli_${VERSION}-1_amd64.deb"
> sudo dpkg -i signal-cli_${VERSION}-1_amd64.deb
> ```
>
> **Manual (any platform):**
> ```bash
> VERSION=0.13.15
> wget "https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/signal-cli-${VERSION}-Linux-x86_64.tar.gz"
> tar xf signal-cli-${VERSION}-Linux-x86_64.tar.gz
> sudo mv signal-cli-${VERSION}-Linux-x86_64/bin/signal-cli /usr/local/bin/
> ```
>
> Verify installation:
> ```bash
> signal-cli --version
> ```

### Register a phone number with Signal

If the user does not have signal-cli registered:

> To register signal-cli with your Signal account:
>
> **Option A — Link to an existing Signal account (recommended):**
> 1. Run the link command to get a QR code:
>    ```bash
>    signal-cli link --name "NanoClaw"
>    ```
> 2. A `tsdevice:/?uuid=...` URL is printed. Open it in a QR code generator (e.g. `qrencode -t ANSIUTF8 "tsdevice://..."` or paste into any online QR generator).
> 3. On your primary Signal phone, go to **Settings → Linked devices → Link new device** and scan the QR code.
>
> **Option B — Register a new phone number:**
> ```bash
> signal-cli -a +15550001234 register
> # Enter the verification code sent by SMS:
> signal-cli -a +15550001234 verify <verification-code>
> ```

Wait for the user to confirm registration is complete.

### Verify signal-cli is working

```bash
signal-cli --account <phone-number> receive
```

If this exits cleanly (no errors), the account is properly configured.

### Configure environment

Add to `.env`:

```bash
SIGNAL_PHONE_NUMBER=+15550001234
```

Use the full E.164 format number (e.g. `+15550001234`), matching exactly what is registered with signal-cli.

Channels auto-enable when their credentials are present — no extra configuration needed.

Sync to container environment:

```bash
mkdir -p data/env && cp .env data/env/env
```

The container reads environment from `data/env/env`, not `.env` directly.

### Build and restart

```bash
npm run build
launchctl kickstart -k gui/$(id -u)/com.nanoclaw  # macOS
# Linux: systemctl --user restart nanoclaw
```

## Phase 4: Registration

### Get the JID for your Signal contact or group

**For a direct chat (1-on-1):**

The JID format is: `signal:+<phone-number>` (E.164 format)

Example: `signal:+15559876543`

**For a Signal group:**

List your groups to find the group ID:

```bash
signal-cli --account <your-phone-number> listGroups
```

The output shows each group's ID (base64 string). The JID format is:

`signal:group.<base64-group-id>`

Example: `signal:group.R1NDSUdOQUxHUk9VUA==`

### Register the chat

The JID, name, and folder name are needed. Use `npx tsx setup/index.ts --step register` with the appropriate flags.

For a main chat (responds to all messages):

```bash
npx tsx setup/index.ts --step register -- --jid "signal:<jid>" --name "<name>" --folder "signal_main" --trigger "@${ASSISTANT_NAME}" --channel signal --no-trigger-required --is-main
```

For additional chats (trigger-only):

```bash
npx tsx setup/index.ts --step register -- --jid "signal:<jid>" --name "<name>" --folder "signal_<name>" --trigger "@${ASSISTANT_NAME}" --channel signal
```

## Phase 5: Verify

### Test the connection

Tell the user:

> Send a Signal message to your registered contact or group:
> - For main chat: Any message works
> - For non-main: Include the trigger word (e.g. `@Andy hello`)
>
> The bot should respond within a few seconds.

### Check logs if needed

```bash
tail -f logs/nanoclaw.log
```

## Troubleshooting

### signal-cli daemon not starting

Check:

1. `signal-cli --version` works from the terminal
2. The phone number in `SIGNAL_PHONE_NUMBER` matches the registered account exactly (E.164 format)
3. Run `signal-cli --account <phone> receive` manually to verify the account works
4. Check the service logs: `tail -f logs/nanoclaw.log`

### Messages not being received

1. Verify `SIGNAL_PHONE_NUMBER` is set in `.env` AND synced to `data/env/env`
2. Check the chat is registered in SQLite:
   ```bash
   sqlite3 store/messages.db "SELECT * FROM registered_groups WHERE jid LIKE 'signal:%'"
   ```
3. For non-main chats: message must include the trigger pattern
4. Service is running: `launchctl list | grep nanoclaw` (macOS) or `systemctl --user status nanoclaw` (Linux)

### signal-cli requires Java

Older versions of signal-cli require Java. If you see a Java error:

```bash
# Install JRE (Debian/Ubuntu)
sudo apt install default-jre-headless

# macOS
brew install openjdk
```

Alternatively, use the native binary release from the signal-cli GitHub releases page which does not require Java.

### Linked device session expired

Signal linked devices expire after ~90 days of inactivity or if the primary device removes them.

To re-link:
```bash
signal-cli link --name "NanoClaw"
```
Scan the QR code from your primary Signal phone and update the service.

### Group ID has changed

Group IDs can change if the group is recreated. Re-run `signal-cli --account <phone> listGroups` to get the updated IDs and update the registered group JID in SQLite:

```bash
sqlite3 store/messages.db "UPDATE registered_groups SET jid='signal:group.<new-id>' WHERE jid='signal:group.<old-id>'"
```

## After Setup

The Signal channel supports:
- **Direct messages** — 1-on-1 chats with the registered number
- **Group chats** — Registered Signal groups
- **Multi-channel** — Runs alongside WhatsApp, Telegram, Slack, or Discord (auto-enabled by `SIGNAL_PHONE_NUMBER`)

## Removal

To remove Signal integration:

1. Delete `src/channels/signal.ts` and `src/channels/signal.test.ts`
2. Remove `// signal` and `import './signal.js'` from `src/channels/index.ts`
3. Remove `SIGNAL_PHONE_NUMBER` from `.env`
4. Remove Signal registrations from SQLite:
   ```bash
   sqlite3 store/messages.db "DELETE FROM registered_groups WHERE jid LIKE 'signal:%'"
   ```
5. Rebuild:
   ```bash
   npm run build
   launchctl kickstart -k gui/$(id -u)/com.nanoclaw  # macOS
   # Linux: systemctl --user restart nanoclaw
   ```
