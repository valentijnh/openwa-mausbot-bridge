# openwa-mausbot-bridge

Talk to an [OpenMausBot](https://github.com/milind-soni/OpenMausBot) bot over WhatsApp. This bridge connects a WhatsApp number (through [open-wa](https://github.com/open-wa/wa-automate-nodejs)) to the Bot API of one bot. It is a single Node.js file of about 150 lines.

## What it does

- Every WhatsApp chat gets its own conversation with the bot, so the bot keeps context.
- Only numbers on the `ALLOWED_NUMBERS` list get an answer. Everyone else is ignored.
- In groups the bot only answers messages that start with the trigger word (`GROUP_TRIGGER`, for example `@bot`) or with an @-mention.
- Files the bot attaches (PDF, image) arrive as files in the chat: at most 8 per reply, 15 MB each.
- `/new` starts a fresh conversation (change it with `RESET_COMMAND`).
- The bridge's own messages (errors, "new conversation started") come in English, Dutch, German, French or Spanish: set `BRIDGE_LANG`.
- Long replies are sent in chunks of 4000 characters. If a reply takes longer than about ten minutes, the bridge points you to the app.

## Read this first

- **Unofficial WhatsApp client.** open-wa drives WhatsApp Web in a browser. That is outside WhatsApp's terms and a number can get banned. Use a separate number, not your own.
- **New numbers.** WhatsApp does not let a fresh account link devices for the first hours to days ("Can't link device right now"). Use the number normally for a while first.
- **The Bot API key is a password.** Keep it only in the env file on the server (chmod 600), never in git or in a chat.
- **open-wa has its own licence.** This repository contains only the bridge (MIT). Read open-wa's licence before using it commercially.
- **Whoever holds an allowed phone controls the bot.** Especially with "Acts as me" (see below), a phone on the list equals access to your bot.

## Requirements

- A server running OpenMausBot with `/hooks/*` reachable (Linux, tested on Ubuntu 24.04).
- Node.js 20 or newer and Google Chrome (`google-chrome-stable`).
- A WhatsApp number for the bot and a phone to scan the QR code.
- About 1.5 GB of free memory for the browser.

## Install

1. **Turn on the Bot API.** In OpenMausBot: the bot → settings → Access → Bot API → "Let apps talk to this bot". Note the bot id from the URL and copy the key (it is shown once).

2. **Code and dependencies**, as root:

   ```bash
   git clone https://github.com/valentijnh/openwa-mausbot-bridge /opt/openwa-mausbot-bridge
   cd /opt/openwa-mausbot-bridge && npm ci --omit=dev
   ```

3. **A dedicated user without sudo**, with a data directory:

   ```bash
   useradd --system --create-home --home-dir /var/lib/mausbridge --shell /usr/sbin/nologin mausbridge
   chmod 700 /var/lib/mausbridge
   ```

4. **Settings.** Copy the example and fill it in:

   ```bash
   install -m 600 -o root -g root .env.example /etc/mausbridge.env
   nano /etc/mausbridge.env
   ```

   | Variable | Meaning |
   |---|---|
   | `OMB_URL` | Address of OpenMausBot, without a path |
   | `OMB_BOT_ID` | Id of the bot |
   | `OMB_BOT_KEY` | Bot API key |
   | `ALLOWED_NUMBERS` | Allowed numbers, country code without `+`, comma-separated. Empty = nobody |
   | `ALLOW_GROUPS` | `true` to also answer in groups |
   | `GROUP_TRIGGER` | Trigger word in groups, default `@bot` |
   | `RESET_COMMAND` | Command for a fresh conversation, default `/new` |
   | `BRIDGE_LANG` | Language of the bridge's own messages: `en` (default), `nl`, `de`, `fr`, `es` |
   | `THREADS_FILE` | Where the chat → conversation mapping is stored |
   | `SESSION_ID` | Name of the WhatsApp session |

5. **Service.** Install the unit and start it:

   ```bash
   cp deploy/openwa-mausbot.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now openwa-mausbot
   ```

6. **Scan the QR code.** Follow the log and scan the bottom-most code with the bot number's phone (WhatsApp → Linked devices → Link a device):

   ```bash
   journalctl -u openwa-mausbot -f -o cat | grep --line-buffered -v component
   ```

   On success the log prints `✅ WhatsApp connected`. Keep the phone online for a few minutes afterwards.

7. **Test.** Send a message to the bot number from an allowed number. In a group: add the bot number and start your message with the trigger word.

## More power: "Acts as me"

By default a Bot API conversation is confined: the bot can talk, but has no tools and cannot see the work in the app. To really work with the bot over WhatsApp, switch on **Acts as me** on the Bot API card. After that:

- the bot works over WhatsApp at its own access level, with its tools;
- a message counts as your own request;
- existing conversations keep their old, confined rights: send `/new`, or empty `threads.json` and restart.

Making a new key clears the mark. From then on, treat the key like your own password.

## Languages

`BRIDGE_LANG` sets the language of the messages the bridge itself sends in WhatsApp: the reset confirmation, errors, and the notes about approvals and attachments. Available: `en`, `nl`, `de`, `fr`, `es`. An unknown value falls back to English. The bot's own replies are not translated; the bot decides its language. Log lines are always English.

To add a language, add a block to `MESSAGES` in `bridge.mjs`; keys you leave out fall back to English.

## Operations

- Status and log: `systemctl status openwa-mausbot` and `journalctl -u openwa-mausbot -n 50 -o cat`
- Restart after changing the env file: `systemctl restart openwa-mausbot`
- Per message the log shows only the last four digits of the sender and the length, never the content.

## Troubleshooting

| What you see | Cause |
|---|---|
| "Can't link device right now" on the phone | Number too new or too many attempts; wait |
| No reply, log shows `ignored: sender not allowed` | Number is not in `ALLOWED_NUMBERS` |
| No reply in a group, log shows `group ignored` | `ALLOW_GROUPS` is off or the message does not start with the trigger |
| "The bot returned error 401" | The key is wrong or was replaced |
| "The bot returned error 403" | Bot API is off, or the conversation was opened with "Acts as me" and the key no longer has that mark |
| "Could not reach OpenMausBot" | `OMB_URL` is wrong or the app is down |
| The bot says it cannot see anything | The conversation is confined: see "Acts as me" |

## Limitations

- Without `INBOX_DIR` only text reaches the bot. With it, photos, documents and voice notes are saved to that folder and the bot gets the path; whether it can read a file type (a voice note, for example) depends on the bot. In a group a file needs a caption that starts with the trigger. With `STT_CMD` (a program that prints what is said in an audio file, such as a local Whisper script) a voice note reaches the bot as text; in a group a voice note is for the bot when its name (the trigger without `@`) is among the first words spoken.
- With an @-mention the bridge cannot tell who was mentioned: a message from an allowed number that starts with a mention of exactly one participant goes to the bot.
- The bot never messages first unless you set `OUTBOX_DIR`.
- An approval card the bot raises in the app has to be answered in the app. For approvals over WhatsApp see "Approving with a thumbs-up".

## License

MIT, see [LICENSE](LICENSE). open-wa and OpenMausBot have their own licences.

## Letting the bot message you first

By default the bridge only answers. Set `OUTBOX_DIR` to a folder the bot can write to and every `.txt` file
that appears there is sent to `OUTBOX_TO` (default: all `ALLOWED_NUMBERS`) and moved to `sent/`. Recipients are
fixed in the env file, never read from the file, and `OUTBOX_MAX_PER_HOUR` caps the volume. The bridge user needs
write access to the folder, and with the bundled systemd unit the folder must be listed in `ReadWritePaths`.

## Approving with a thumbs-up

Set `APPROVAL_DIR` to a folder the bots can write to. Every `.txt` file that appears there is one approval request:
the bridge posts its text in WhatsApp (to `APPROVAL_TO`, default `OUTBOX_TO`) and waits.

- 👍 from an allowed number approves it, 👎 rejects it. Send the thumb as a reply to the request, or as a plain
  message when only one request is open in that chat. A long-press reaction is picked up too if the installed
  open-wa version delivers reactions (5.15 does not).
- On approval the bridge sends the bot the exact text that was shown, marked as approved by the owner, and posts
  the bot's answer in the chat. On rejection it tells the bot not to do it.
- Requests are limited to 6000 characters so they can be read on a phone, expire after `APPROVAL_TTL_HOURS`
  (default 72) and are capped at `APPROVAL_MAX_PER_HOUR`. Files move to `pending/`, then `approved/`,
  `rejected/`, `expired/` or `failed/`. Open requests are kept in `APPROVALS_FILE` and survive a restart.

- Pictures or videos can come with a request (to approve an ad, for example): put `.jpg`, `.png`, `.webp`,
  `.gif` or `.mp4` files whose names start like the `.txt` file (`2026-12-15-ad.txt` with `2026-12-15-ad-1.jpg`)
  in the folder first, and the `.txt` last. The bridge sends the pictures first, then the question; a thumb on
  either counts. At most 6 files of 15 MB each.

## Emergency stop

Set `STOP_CMD` to a program that stops your bots (for example, by pausing their scheduled routines). When an
allowed number sends exactly `STOP` (or `noodstop`) in any chat the bridge reads, including a group without
the trigger, the bridge runs `STOP_CMD stop`; `START` runs `STOP_CMD start`. Whatever the program prints is
posted back in the chat. The bundled systemd unit sets `NoNewPrivileges`, so the program cannot use `sudo`;
let it hand the request to a root-owned systemd path unit instead.

This is an instruction to the bot, not a technical lock: what the bot does with an approved request depends on
its own instructions and permissions. Only allowed numbers can approve.
