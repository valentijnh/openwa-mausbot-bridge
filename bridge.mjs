// WhatsApp (open-wa) <-> OpenMausBot Bot API bridge
// Every WhatsApp chat gets its own OpenMausBot thread, so the bot remembers the conversation.
import { create } from "@open-wa/wa-automate";
import { readFileSync, writeFileSync, existsSync, readdirSync, renameSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import "dotenv/config";

const {
  OMB_URL = "http://127.0.0.1:8080",   // where OpenMausBot serves /hooks/*
  OMB_BOT_ID,                           // id of the bot (Bot settings -> Bot API)
  OMB_BOT_KEY,                          // the Bot API key
  ALLOWED_NUMBERS = "",                 // comma-separated, e.g. 31612345678,31698765432 ; empty = nobody
  ALLOW_GROUPS = "false",               // also answer in groups (only when addressed)
  GROUP_TRIGGER = "@bot",               // prefix the bot answers to in groups
  SESSION_ID = "mausbot",
  THREADS_FILE = "./threads.json",
  RESET_COMMAND = "/new",               // starts a new thread for this chat
  BRIDGE_LANG = "en",                   // language of the bridge's own WhatsApp messages: en, nl, de, fr, es
  OUTBOX_DIR = "",                      // optional: folder the bot writes .txt files to; each one is sent as a message
  OUTBOX_TO = "",                       // chat ids for outbox messages (e.g. 31612345678@c.us or 1203...@g.us); empty = all ALLOWED_NUMBERS
  OUTBOX_MAX_PER_HOUR = "10",           // safety limit on outbox messages
} = process.env;

if (!OMB_BOT_ID || !OMB_BOT_KEY) {
  console.error("Set OMB_BOT_ID and OMB_BOT_KEY in the env file");
  process.exit(1);
}

// The bridge's own messages. The bot's replies are not translated: the bot picks its own language.
// Add a language by adding a block here; missing keys fall back to English.
const MESSAGES = {
  en: {
    newChat: "🆕 New conversation started.",
    noText: "(no text reply)",
    needsApproval: "⏸️ The bot is waiting for your approval in the OpenMausBot app.",
    stillWorking: "⏳ This is taking a while. The answer will be in the app.",
    rateLimited: "Slow down: too many messages per minute.",
    botError: (status, error) => `⚠️ The bot returned error ${status}${error ? `: ${error}` : ""}`,
    unreachable: (reason) => `⚠️ Could not reach OpenMausBot: ${reason}`,
    fileFailed: (name, reason) => `(Attachment ${name} could not be sent over WhatsApp: ${reason}. It is in the app.)`,
    tooLarge: (mb) => `larger than ${mb} MB`,
  },
  nl: {
    newChat: "🆕 Nieuw gesprek gestart.",
    noText: "(geen tekstantwoord)",
    needsApproval: "⏸️ De bot wacht op jouw goedkeuring in de OpenMausBot-app.",
    stillWorking: "⏳ Dit duurt lang. Het antwoord staat straks in de app.",
    rateLimited: "Even rustig aan: te veel berichten per minuut.",
    botError: (status, error) => `⚠️ De bot gaf fout ${status}${error ? `: ${error}` : ""}`,
    unreachable: (reason) => `⚠️ Kon OpenMausBot niet bereiken: ${reason}`,
    fileFailed: (name, reason) => `(Bijlage ${name} kon niet via WhatsApp mee: ${reason}. Hij staat in de app.)`,
    tooLarge: (mb) => `groter dan ${mb} MB`,
  },
  de: {
    newChat: "🆕 Neues Gespräch gestartet.",
    noText: "(keine Textantwort)",
    needsApproval: "⏸️ Der Bot wartet auf deine Freigabe in der OpenMausBot-App.",
    stillWorking: "⏳ Das dauert länger. Die Antwort steht dann in der App.",
    rateLimited: "Bitte langsamer: zu viele Nachrichten pro Minute.",
    botError: (status, error) => `⚠️ Der Bot meldete Fehler ${status}${error ? `: ${error}` : ""}`,
    unreachable: (reason) => `⚠️ OpenMausBot ist nicht erreichbar: ${reason}`,
    fileFailed: (name, reason) => `(Anhang ${name} konnte nicht über WhatsApp gesendet werden: ${reason}. Er liegt in der App.)`,
    tooLarge: (mb) => `größer als ${mb} MB`,
  },
  fr: {
    newChat: "🆕 Nouvelle conversation démarrée.",
    noText: "(pas de réponse textuelle)",
    needsApproval: "⏸️ Le bot attend votre approbation dans l'application OpenMausBot.",
    stillWorking: "⏳ Cela prend du temps. La réponse sera dans l'application.",
    rateLimited: "Doucement : trop de messages par minute.",
    botError: (status, error) => `⚠️ Le bot a renvoyé l'erreur ${status}${error ? ` : ${error}` : ""}`,
    unreachable: (reason) => `⚠️ Impossible de joindre OpenMausBot : ${reason}`,
    fileFailed: (name, reason) => `(La pièce jointe ${name} n'a pas pu être envoyée par WhatsApp : ${reason}. Elle est dans l'application.)`,
    tooLarge: (mb) => `plus de ${mb} Mo`,
  },
  es: {
    newChat: "🆕 Nueva conversación iniciada.",
    noText: "(sin respuesta de texto)",
    needsApproval: "⏸️ El bot espera tu aprobación en la app de OpenMausBot.",
    stillWorking: "⏳ Esto está tardando. La respuesta estará en la app.",
    rateLimited: "Más despacio: demasiados mensajes por minuto.",
    botError: (status, error) => `⚠️ El bot devolvió el error ${status}${error ? `: ${error}` : ""}`,
    unreachable: (reason) => `⚠️ No se pudo conectar con OpenMausBot: ${reason}`,
    fileFailed: (name, reason) => `(El adjunto ${name} no se pudo enviar por WhatsApp: ${reason}. Está en la app.)`,
    tooLarge: (mb) => `más de ${mb} MB`,
  },
};
const lang = BRIDGE_LANG.trim().toLowerCase().slice(0, 2);
if (!MESSAGES[lang]) console.warn(`Unknown BRIDGE_LANG "${BRIDGE_LANG}", using en. Available: ${Object.keys(MESSAGES).join(", ")}`);
const t = { ...MESSAGES.en, ...(MESSAGES[lang] ?? {}) };

const allowed = new Set(ALLOWED_NUMBERS.split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean));
const groupsOn = ALLOW_GROUPS === "true";
const api = `${OMB_URL.replace(/\/$/, "")}/hooks/api/bots/${OMB_BOT_ID}/messages`;
const headers = { Authorization: `Bearer ${OMB_BOT_KEY}`, "Content-Type": "application/json" };

// chatId -> OpenMausBot thread id
const threads = existsSync(THREADS_FILE) ? JSON.parse(readFileSync(THREADS_FILE, "utf8")) : {};
const saveThreads = () => writeFileSync(THREADS_FILE, JSON.stringify(threads, null, 2));

// one message at a time per chat, so the thread never answers "409 working"
const queues = new Map();
const enqueue = (chatId, job) => {
  const next = (queues.get(chatId) ?? Promise.resolve()).then(job).catch((e) => console.error(chatId, e));
  queues.set(chatId, next);
  return next;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// attachments of the latest reply per chat (pdf, image), fetched through the Bot API
const replyFiles = new Map();
const MAX_FILE_MB = 15;
const EXT = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "application/zip": "zip" };

async function sendFiles(chatId) {
  const pending = replyFiles.get(chatId); replyFiles.delete(chatId);
  if (!pending?.thread || !pending.attachments.length) return;
  for (const a of pending.attachments) {
    const name = a.name || `attachment-${a.index + 1}.${EXT[a.mime] ?? "bin"}`;
    try {
      const url = `${api}?thread=${encodeURIComponent(pending.thread)}&message_id=${encodeURIComponent(a.message)}&attachment_index=${a.index}`;
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_FILE_MB * 1024 * 1024) throw new Error(t.tooLarge(MAX_FILE_MB));
      await client.sendFile(chatId, `data:${a.mime || "application/octet-stream"};base64,${buf.toString("base64")}`, name, {});
      console.log(`attachment sent: ${name} (${Math.round(buf.length / 1024)} kB)`);
    } catch (e) {
      console.log(`attachment failed: ${name}: ${e.message}`);
      await client.sendText(chatId, t.fileFailed(name, e.message));
    }
  }
}

async function askBot(chatId, text) {
  const body = { message: text.slice(0, 20000), wait: 50 };
  if (threads[chatId]) body.thread = threads[chatId];

  let res = await fetch(api, { method: "POST", headers, body: JSON.stringify(body) });
  // the thread no longer exists (e.g. deleted in the app) -> try again without a thread
  if (res.status === 404 && body.thread) {
    delete threads[chatId]; saveThreads();
    delete body.thread;
    res = await fetch(api, { method: "POST", headers, body: JSON.stringify(body) });
  }
  let data = await res.json().catch(() => ({}));
  if (data.thread && threads[chatId] !== data.thread) { threads[chatId] = data.thread; saveThreads(); }

  // the bot is still working -> poll until it is done (about 10 minutes at most)
  for (let i = 0; i < 120 && (res.status === 202 || res.status === 409) && data.status === "working"; i++) {
    await sleep(5000);
    res = await fetch(`${api}?thread=${encodeURIComponent(data.thread)}`, { headers });
    data = await res.json().catch(() => ({}));
  }

  if (data.reply !== undefined) {
    replyFiles.set(chatId, { thread: data.thread ?? threads[chatId], attachments: data.attachments ?? [] });
    return data.reply || ((data.attachments ?? []).length ? "" : t.noText);
  }
  if (data.status === "needs_approval") return t.needsApproval;
  if (data.status === "working") return t.stillWorking;
  if (res.status === 429) return t.rateLimited;
  return t.botError(res.status, data.error);
}

function chunks(text, size = 4000) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

const client = await create({
  sessionId: SESSION_ID,
  multiDevice: true,
  headless: true,
  useChrome: true,       // uses the installed google-chrome-stable
  qrTimeout: 0,          // wait for the QR scan without a time limit
  authTimeout: 0,
  cacheEnabled: false,
  killProcessOnBrowserClose: true,
  throwErrorOnTosBlock: false,
  chromiumArgs: ["--no-sandbox", "--disable-dev-shm-usage"],
});

console.log("✅ WhatsApp connected. Allowed numbers:", [...allowed].join(", ") || "(none!)");

client.onMessage((msg) => {
  if (msg.fromMe || msg.type !== "chat" || !msg.body) {
    if (msg.isGroupMsg && !msg.fromMe) console.log(`group ignored: type ${msg.type}`);
    return;
  }

  const where = msg.isGroupMsg ? "group" : "private";
  const senderNumber = String(msg.sender?.id ?? msg.author ?? msg.from).replace(/@.*/, "").replace(/\D/g, "");
  if (!allowed.has(senderNumber)) {            // ignore strangers
    console.log(`ignored: sender not allowed (ends in ${senderNumber.slice(-4)}, ${where})`);
    return;
  }

  let text = msg.body.trim();
  if (msg.isGroupMsg) {
    const mentions = msg.mentionedJidList ?? [];
    const byWord = text.toLowerCase().startsWith(GROUP_TRIGGER.toLowerCase());
    const byMention = /^@\S+/.test(text) && mentions.length === 1;   // a real WhatsApp mention of exactly one participant
    if (!groupsOn || !(byWord || byMention)) {
      console.log(`group ignored: not addressed (starts with @: ${text.startsWith("@")}, mentions: ${mentions.length})`);
      return;
    }
    text = (byWord ? text.slice(GROUP_TRIGGER.length) : text.replace(/^@\S+/, "")).trim();
  }

  const chatId = msg.chatId ?? msg.from;
  console.log(`message from ...${senderNumber.slice(-4)} (${where}), ${text.length} chars`);
  enqueue(chatId, async () => {
    if (text === RESET_COMMAND) {
      delete threads[chatId]; saveThreads();
      await client.sendText(chatId, t.newChat);
      return;
    }
    try { await client.simulateTyping?.(chatId, true); } catch {}
    const reply = await askBot(chatId, text).catch((e) => t.unreachable(e.message));
    try { await client.simulateTyping?.(chatId, false); } catch {}
    for (const part of chunks(reply)) if (part) await client.sendText(chatId, part);
    await sendFiles(chatId);
  });
});

// Outbox: lets the bot start a conversation. Any .txt file dropped in OUTBOX_DIR is sent to OUTBOX_TO
// and then moved to OUTBOX_DIR/sent (or /failed). Only fixed recipients, never an address from the file.
if (OUTBOX_DIR) {
  const to = (OUTBOX_TO ? OUTBOX_TO.split(",") : [...allowed].map((n) => `${n}@c.us`)).map((x) => x.trim()).filter(Boolean);
  const maxPerHour = Number(OUTBOX_MAX_PER_HOUR) || 10;
  const sentAt = [];
  const move = (name, dir) => {
    try { mkdirSync(join(OUTBOX_DIR, dir), { recursive: true }); renameSync(join(OUTBOX_DIR, name), join(OUTBOX_DIR, dir, `${Date.now()}-${name}`)); }
    catch (e) { console.log(`outbox: could not move ${name}: ${e.message}`); }
  };
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const names = readdirSync(OUTBOX_DIR).filter((n) => n.endsWith(".txt")).sort();
      for (const name of names) {
        const path = join(OUTBOX_DIR, name);
        const st = statSync(path);
        if (!st.isFile() || Date.now() - st.mtimeMs < 5000) continue;      // still being written
        while (sentAt.length && Date.now() - sentAt[0] > 3600_000) sentAt.shift();
        if (sentAt.length >= maxPerHour) { console.log("outbox: hourly limit reached, waiting"); break; }
        const text = st.size > 20_000 ? "" : readFileSync(path, "utf8").trim();
        if (!text) { move(name, "failed"); continue; }
        try {
          for (const chatId of to) for (const part of chunks(text)) await client.sendText(chatId, part);
          sentAt.push(Date.now());
          console.log(`outbox: sent ${name} (${text.length} chars) to ${to.length} chat(s)`);
          move(name, "sent");
        } catch (e) {
          console.log(`outbox: sending ${name} failed: ${e.message}`);
          move(name, "failed");
        }
      }
    } catch (e) { console.log(`outbox: ${e.message}`); }
    busy = false;
  }, 30_000);
  console.log(`outbox on: ${OUTBOX_DIR} -> ${to.length} chat(s), max ${maxPerHour}/hour`);
}
