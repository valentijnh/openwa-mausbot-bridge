// WhatsApp (open-wa) <-> OpenMausBot Bot API bridge
// Every WhatsApp chat gets its own OpenMausBot thread, so the bot remembers the conversation.
import { create } from "@open-wa/wa-automate";
import { readFileSync, writeFileSync, existsSync, readdirSync, renameSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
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
  OUTBOX_MAX_AGE_HOURS = "12",          // older files are not sent anymore (moved to expired/)
  APPROVAL_DIR = "",                    // optional: folder the bots write approval requests (.txt) to
  APPROVAL_TO = "",                     // chat ids the requests go to; empty = OUTBOX_TO, else all ALLOWED_NUMBERS
  APPROVAL_TTL_HOURS = "72",            // a request nobody answered expires after this
  APPROVAL_MAX_PER_HOUR = "20",         // safety limit on approval requests
  APPROVALS_FILE = "./approvals.json",  // open requests, so they survive a restart
  INBOX_DIR = "",                       // optional: photos, documents and voice notes people send are saved here for the bot
  INBOX_BOT_PATH = "",                  // the same folder as the bot sees it (e.g. inside a container); empty = INBOX_DIR
  INBOX_MAX_MB = "15",                  // larger files are not saved
  INBOX_KEEP_DAYS = "14",               // saved files are deleted after this many days
  STT_CMD = "",                         // optional: a program that gets the path of a voice note and prints what was said
  STT_TIMEOUT_SEC = "180",              // the transcript is dropped when the program takes longer
  STOP_CMD = "",                        // optional: emergency stop. "STOP" from an allowed number runs `STOP_CMD stop`, "START" runs `STOP_CMD start`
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
    fileIn: (path, mime, kb) => `[File sent over WhatsApp, saved for you at ${path} (${mime}, ${kb} kB). Open it and use it for this message.]`,
    voiceIn: (path, mime, kb) => `[Voice note sent over WhatsApp, saved at ${path} (${mime}, ${kb} kB). Listen to it or transcribe it if you can and answer what was said; if you cannot, say so in one line.]`,
    voiceText: (said) => `[Voice note over WhatsApp, written out by the bridge; a word may be misheard, so ask when a name, amount or date is unclear:]\n${said}`,
    fileInFailed: (reason) => `[A file was sent over WhatsApp but could not be saved: ${reason}. Say so and ask to send it again or by mail.]`,
    approvalAsk: (text) => `🟡 Approval needed\n\n${text}\n\n👍 = approve, 👎 = don't. React to this message or reply with the thumb.`,
    approvalYes: "✅ Approved. Passing it on.",
    approvalNo: "🚫 Rejected. Nothing will happen.",
    approvalWhich: "Several requests are open. Put the thumb on the request itself (react or reply to it).",
    approvalToBot: (name, tail, text) => `APPROVED over WhatsApp with a thumbs-up by the number ending in ${tail}. This is the owner's own approval of the request below, exactly as it was shown to them. Carry out exactly this and nothing more (pass it to the bot that made the request if that is not you), then report the result in a few lines.\n\n--- request ${name} ---\n${text}`,
    rejectToBot: (name, tail, text) => `REJECTED over WhatsApp with a thumbs-down by the number ending in ${tail}. Do not carry out the request below; tell the bot that made it and take it off the waiting list. Reply in one line.\n\n--- request ${name} ---\n${text}`,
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
    fileIn: (path, mime, kb) => `[Bestand gestuurd via WhatsApp, voor jou opgeslagen in ${path} (${mime}, ${kb} kB). Open het en gebruik het bij dit bericht.]`,
    voiceIn: (path, mime, kb) => `[Spraakbericht gestuurd via WhatsApp, opgeslagen in ${path} (${mime}, ${kb} kB). Luister het af of schrijf het uit als je dat kunt en antwoord op wat er is gezegd; kun je dat niet, zeg dat dan in één regel.]`,
    voiceText: (said) => `[Spraakbericht via WhatsApp, uitgeschreven door de bridge; een woord kan verkeerd verstaan zijn, dus vraag na als een naam, bedrag of datum onduidelijk is:]\n${said}`,
    fileInFailed: (reason) => `[Er is een bestand gestuurd via WhatsApp, maar het kon niet worden opgeslagen: ${reason}. Zeg dat en vraag het opnieuw te sturen of te mailen.]`,
    approvalAsk: (text) => `🟡 Akkoord gevraagd\n\n${text}\n\n👍 = akkoord, 👎 = niet doen. Reageer op dit bericht of antwoord met het duimpje.`,
    approvalYes: "✅ Akkoord ontvangen, ik geef het door.",
    approvalNo: "🚫 Afgewezen, er gebeurt niets.",
    approvalWhich: "Er staan meerdere verzoeken open. Zet het duimpje op het verzoek zelf (reageer erop of beantwoord het).",
    approvalToBot: (name, tail, text) => `AKKOORD via WhatsApp met een duimpje van het nummer dat eindigt op ${tail}. Dit is het eigen akkoord van Lex of Valentijn op het verzoek hieronder, precies zoals het aan hen is getoond. Voer precies dit uit en niets anders (geef het door aan de bot die het verzoek deed als jij dat niet bent) en meld het resultaat in een paar regels.\n\n--- verzoek ${name} ---\n${text}`,
    rejectToBot: (name, tail, text) => `AFGEWEZEN via WhatsApp met een duim omlaag van het nummer dat eindigt op ${tail}. Voer het verzoek hieronder niet uit; meld het aan de bot die het deed en haal het van de wachtlijst. Antwoord in één regel.\n\n--- verzoek ${name} ---\n${text}`,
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
const MEDIA = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", mp4: "video/mp4", gif: "image/gif" };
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

// ---- Approvals: a request file becomes a WhatsApp message; a thumbs-up from an allowed number approves it ----
const approvals = existsSync(APPROVALS_FILE) ? JSON.parse(readFileSync(APPROVALS_FILE, "utf8")) : {};   // key -> { name, text, chatId, ids, at }
const saveApprovals = () => writeFileSync(APPROVALS_FILE, JSON.stringify(approvals, null, 2));
const idStr = (x) => (typeof x === "string" ? x : x?._serialized ?? x?.id ?? "");
const idCore = (id) => { const p = idStr(id).split("_"); return p.length >= 3 ? p[2] : idStr(id); };
const thumb = (s) => (/^\u{1F44D}[\u{1F3FB}-\u{1F3FF}]?$/u.test(s) ? true : /^\u{1F44E}[\u{1F3FB}-\u{1F3FF}]?$/u.test(s) ? false : null);
const findApproval = (messageId) => {
  const core = idCore(messageId);
  return core ? Object.keys(approvals).find((k) => approvals[k].ids.some((i) => idCore(i) === core)) : undefined;
};
const moveApproval = (name, dir) => {
  if (!APPROVAL_DIR) return;
  try { mkdirSync(join(APPROVAL_DIR, dir), { recursive: true }); renameSync(join(APPROVAL_DIR, "pending", name), join(APPROVAL_DIR, dir, name)); }
  catch (e) { console.log(`approval: could not move ${name}: ${e.message}`); }
};
const moveRequest = (req, dir) => { moveApproval(req.name, dir); for (const m of req.media ?? []) moveApproval(m, dir); };
function decide(key, approved, senderNumber, via) {
  const req = approvals[key];
  if (!req) return;
  delete approvals[key]; saveApprovals();          // first, so a second thumb cannot trigger it twice
  if (!Object.values(approvals).some((r) => r.name === req.name)) moveRequest(req, approved ? "approved" : "rejected");
  const tail = senderNumber.slice(-4);
  console.log(`approval: ${req.name} ${approved ? "approved" : "rejected"} by ...${tail} (${via})`);
  enqueue(req.chatId, async () => {
    await client.sendText(req.chatId, approved ? t.approvalYes : t.approvalNo);
    const reply = await askBot(req.chatId, (approved ? t.approvalToBot : t.rejectToBot)(req.name, tail, req.text)).catch((e) => t.unreachable(e.message));
    for (const part of chunks(reply)) if (part) await client.sendText(req.chatId, part);
    await sendFiles(req.chatId);
  });
}

// A real WhatsApp reaction (long-press, thumb). Only fires if this open-wa version delivers reactions.
try {
  client.onReaction?.((r) => {
    const verdict = thumb(String(r?.reaction ?? "").trim());
    const key = findApproval(r?.messageId);
    if (verdict === null || !key) return;
    const senderNumber = String(r?.senderId ?? "").replace(/@.*/, "").replace(/\D/g, "");
    if (!allowed.has(senderNumber)) { console.log(`approval: reaction ignored, sender not allowed (ends in ${senderNumber.slice(-4)})`); return; }
    decide(key, verdict, senderNumber, "reaction");
  });
} catch (e) { console.log(`approval: reactions not available: ${e.message}`); }

// Incoming photos, documents and voice notes: saved in INBOX_DIR, the bot gets the path in the message.
const MEDIA_TYPES = new Set(["image", "document", "ptt", "audio", "video"]);
const MIME_EXT = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [m, e]));
Object.assign(MIME_EXT, { "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "video/mp4": "mp4", "image/gif": "gif",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx" });
function transcribe(file) {
  return new Promise((resolve) => {
    execFile(STT_CMD, [file], { timeout: (Number(STT_TIMEOUT_SEC) || 180) * 1000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) console.log(`voice note not transcribed: ${String(err.message).split("\n")[0].slice(0, 200)}`);
      resolve(err ? "" : String(stdout).trim().slice(0, 6000));
    });
  });
}
// A voice note in a group has no caption: it is for the bot when its name is among the first words spoken.
const triggerName = GROUP_TRIGGER.replace(/^@/, "").toLowerCase();
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function namedInVoice(said) {
  const words = said.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean).slice(0, 6);
  return words.some((w) => lev(w, triggerName) <= (triggerName.length >= 6 ? 2 : 1));
}
async function saveIncoming(msg) {
  const dataUrl = String(await client.decryptMedia(msg));
  const m = /^data:([^;,]+)[^,]*;base64,(.*)$/s.exec(dataUrl);
  if (!m) throw new Error("no data");
  const buf = Buffer.from(m[2], "base64");
  const maxMb = Number(INBOX_MAX_MB) || 15;
  if (buf.length > maxMb * 1024 * 1024) throw new Error(t.tooLarge(maxMb));
  const mime = m[1].toLowerCase();
  const ext = MIME_EXT[mime] ?? (mime.split("/")[1] ?? "bin").replace(/[^a-z0-9]/g, "").slice(0, 8);
  const base = String(msg.filename ?? "").replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 60);
  const name = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${base || msg.type}.${ext}`;
  mkdirSync(INBOX_DIR, { recursive: true });
  writeFileSync(join(INBOX_DIR, name), buf, { mode: 0o644 });
  console.log(`file received: ${msg.type}, ${Math.round(buf.length / 1024)} kB`);
  const args = [join(INBOX_BOT_PATH || INBOX_DIR, name), mime, Math.round(buf.length / 1024)];
  if (msg.type !== "ptt" && msg.type !== "audio") return { note: t.fileIn(...args) };
  if (STT_CMD) {
    const said = await transcribe(join(INBOX_DIR, name));
    if (said) { console.log(`voice note transcribed, ${said.length} chars`); return { note: t.voiceText(said), said, file: join(INBOX_DIR, name) }; }
  }
  return { note: t.voiceIn(...args), said: "", file: join(INBOX_DIR, name) };
}
if (INBOX_DIR) {
  const keepMs = (Number(INBOX_KEEP_DAYS) || 14) * 86400_000;
  const sweep = () => { try { for (const n of readdirSync(INBOX_DIR)) { const f = join(INBOX_DIR, n); const st = statSync(f); if (st.isFile() && Date.now() - st.mtimeMs > keepMs) unlinkSync(f); } } catch {} };
  sweep(); setInterval(sweep, 6 * 3600_000);
  console.log(`inbox on: ${INBOX_DIR}`);
}

client.onMessage((msg) => {
  const isMedia = Boolean(INBOX_DIR) && MEDIA_TYPES.has(msg.type);
  if (msg.fromMe || (!isMedia && (msg.type !== "chat" || !msg.body))) {
    if (msg.isGroupMsg && !msg.fromMe) console.log(`group ignored: type ${msg.type}`);
    return;
  }

  const where = msg.isGroupMsg ? "group" : "private";
  const senderNumber = String(msg.sender?.id ?? msg.author ?? msg.from).replace(/@.*/, "").replace(/\D/g, "");
  if (!allowed.has(senderNumber)) {            // ignore strangers
    console.log(`ignored: sender not allowed (ends in ${senderNumber.slice(-4)}, ${where})`);
    return;
  }

  let text = String((isMedia ? msg.caption : msg.body) ?? "").trim();   // for media, body holds the thumbnail, not text

  // emergency stop: works in every chat, also in groups without the trigger word
  const word = isMedia ? "" : text.toLowerCase().replace(/[.!]+$/, "");
  if (STOP_CMD && ["stop", "noodstop", "start"].includes(word)) {
    const here = msg.chatId ?? msg.from;
    const [cmd, ...args] = STOP_CMD.split(" ");
    console.log(`emergency ${word === "start" ? "start" : "stop"} by ...${senderNumber.slice(-4)}`);
    execFile(cmd, [...args, word === "start" ? "start" : "stop"], { timeout: 120_000 }, (err, out) => {
      client.sendText(here, String(out || "").trim() || `${word}: ${err ? err.message : "done"}`).catch(() => {});
    });
    return;
  }

  // a thumb as a message: approves the request it replies to, or the only open request in this chat
  const verdict = isMedia ? null : thumb(text);
  if (verdict !== null) {
    const here = msg.chatId ?? msg.from;
    const quoted = findApproval(msg.quotedMsg?.id ?? msg.quotedMsgObj?.id ?? msg.quotedMsgId);
    const open = Object.keys(approvals).filter((k) => approvals[k].chatId === here);
    if (quoted) { decide(quoted, verdict, senderNumber, "reply"); return; }
    if (open.length === 1) { decide(open[0], verdict, senderNumber, "message"); return; }
    if (open.length > 1) { client.sendText(here, t.approvalWhich).catch(() => {}); return; }
  }

  const groupVoice = msg.isGroupMsg && isMedia && msg.type === "ptt" && Boolean(STT_CMD) && groupsOn;
  if (msg.isGroupMsg && !groupVoice) {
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
  console.log(`message from ...${senderNumber.slice(-4)} (${where}), ${text.length} chars${isMedia ? `, with ${msg.type}` : ""}`);
  enqueue(chatId, async () => {
    if (text === RESET_COMMAND) {
      delete threads[chatId]; saveThreads();
      await client.sendText(chatId, t.newChat);
      return;
    }
    if (!groupVoice) { try { await client.simulateTyping?.(chatId, true); } catch {} }
    if (isMedia) {
      const { note, said, file } = await saveIncoming(msg).catch((e) => { console.log(`file not saved: ${e.message}`); return { note: t.fileInFailed(e.message) }; });
      if (groupVoice && !(said && namedInVoice(said))) {
        console.log("group ignored: voice note without the bot's name");
        try { if (file) unlinkSync(file); } catch {}
        try { await client.simulateTyping?.(chatId, false); } catch {}
        return;
      }
      text = text ? `${text}\n\n${note}` : note;
    }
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
  const maxAgeMs = (Number(OUTBOX_MAX_AGE_HOURS) || 12) * 3600_000;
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
        if (Date.now() - st.mtimeMs > maxAgeMs) { console.log(`outbox: ${name} is too old, not sent`); move(name, "expired"); continue; }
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

// Approval requests: any .txt file dropped in APPROVAL_DIR is shown in WhatsApp with a thumbs-up question.
// 👍 from an allowed number sends the request text to the bot as approved, 👎 as rejected.
// Files move to pending/, then approved/, rejected/, expired/ or failed/.
if (APPROVAL_DIR) {
  const to = (APPROVAL_TO || OUTBOX_TO ? (APPROVAL_TO || OUTBOX_TO).split(",") : [...allowed].map((n) => `${n}@c.us`)).map((x) => x.trim()).filter(Boolean);
  const maxPerHour = Number(APPROVAL_MAX_PER_HOUR) || 20;
  const ttlMs = (Number(APPROVAL_TTL_HOURS) || 72) * 3600_000;
  const askedAt = [];
  const stash = (name, dir, newName = name) => {
    try { mkdirSync(join(APPROVAL_DIR, dir), { recursive: true }); renameSync(join(APPROVAL_DIR, name), join(APPROVAL_DIR, dir, newName)); return true; }
    catch (e) { console.log(`approval: could not move ${name}: ${e.message}`); return false; }
  };
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const [key, req] of Object.entries(approvals)) {
        if (Date.now() - req.at < ttlMs) continue;
        delete approvals[key]; saveApprovals();
        if (!Object.values(approvals).some((r) => r.name === req.name)) moveRequest(req, "expired");
        console.log(`approval: ${req.name} expired`);
      }
      const names = readdirSync(APPROVAL_DIR).filter((n) => n.endsWith(".txt")).sort();
      for (const name of names) {
        const path = join(APPROVAL_DIR, name);
        const st = statSync(path);
        if (!st.isFile() || Date.now() - st.mtimeMs < 5000) continue;      // still being written
        while (askedAt.length && Date.now() - askedAt[0] > 3600_000) askedAt.shift();
        if (askedAt.length >= maxPerHour) { console.log("approval: hourly limit reached, waiting"); break; }
        const text = st.size > 6000 ? "" : readFileSync(path, "utf8").trim();   // must fit on a phone screen: people approve what they read
        if (!text) { stash(name, "failed", `${Date.now()}-${name}`); continue; }
        const stamp = Date.now();
        const kept = `${stamp}-${name}`;
        // pictures or videos that belong to the request: same name start, e.g. 2026-12-15-ad.txt + 2026-12-15-ad-1.jpg
        const base = name.slice(0, -4);
        const mediaNames = readdirSync(APPROVAL_DIR).filter((n) => n !== name && n.startsWith(base) && MEDIA[n.split(".").pop().toLowerCase()]).sort().slice(0, 6);
        if (!stash(name, "pending", kept)) continue;                        // moved first: never ask twice for one file
        const media = [];
        for (const n of mediaNames) if (stash(n, "pending", `${stamp}-${n}`)) media.push(`${stamp}-${n}`);
        try {
          for (const chatId of to) {
            const ids = [];
            for (const m of media) {
              const buf = readFileSync(join(APPROVAL_DIR, "pending", m));
              if (buf.length > MAX_FILE_MB * 1024 * 1024) { console.log(`approval: ${m} too large, not sent`); continue; }
              const id = idStr(await client.sendFile(chatId, `data:${MEDIA[m.split(".").pop().toLowerCase()]};base64,${buf.toString("base64")}`, m.slice(String(stamp).length + 1), {}));
              if (id) ids.push(id);
            }
            for (const part of chunks(t.approvalAsk(text))) { const id = idStr(await client.sendText(chatId, part)); if (id) ids.push(id); }
            approvals[`${kept}|${chatId}`] = { name: kept, text, chatId, ids, media, at: Date.now() };
          }
          saveApprovals();
          askedAt.push(Date.now());
          console.log(`approval: asked ${name} (${text.length} chars, ${media.length} media) in ${to.length} chat(s)`);
        } catch (e) {
          console.log(`approval: asking ${name} failed: ${e.message}`);
          moveRequest({ name: kept, media }, "failed");
        }
      }
    } catch (e) { console.log(`approval: ${e.message}`); }
    busy = false;
  }, 20_000);
  console.log(`approvals on: ${APPROVAL_DIR} -> ${to.length} chat(s), max ${maxPerHour}/hour`);
}
