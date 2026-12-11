// WhatsApp (open-wa) <-> OpenMausBot Bot API bridge
// Elke WhatsApp-chat krijgt een eigen OpenMausBot-thread, zodat de bot het gesprek onthoudt.
import { create } from "@open-wa/wa-automate";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import "dotenv/config";

const {
  OMB_URL = "http://127.0.0.1:8080",   // waar /hooks/* van OpenMausBot bereikbaar is
  OMB_BOT_ID,                           // id van de bot (Bot settings → Bot API)
  OMB_BOT_KEY,                          // de Bot API key
  ALLOWED_NUMBERS = "",                 // komma-gescheiden, bv. 31612345678,31698765432 ; leeg = niemand
  ALLOW_GROUPS = "false",               // ook in groepen reageren (alleen als je getagd/aangesproken wordt)
  GROUP_TRIGGER = "@bot",               // prefix waarop de bot in groepen reageert
  SESSION_ID = "mausbot",
  THREADS_FILE = "./threads.json",
  RESET_COMMAND = "/nieuw",             // begint een nieuwe thread voor deze chat
} = process.env;

if (!OMB_BOT_ID || !OMB_BOT_KEY) {
  console.error("Zet OMB_BOT_ID en OMB_BOT_KEY in .env");
  process.exit(1);
}

const allowed = new Set(ALLOWED_NUMBERS.split(",").map((n) => n.replace(/\D/g, "")).filter(Boolean));
const groupsOn = ALLOW_GROUPS === "true";
const api = `${OMB_URL.replace(/\/$/, "")}/hooks/api/bots/${OMB_BOT_ID}/messages`;
const headers = { Authorization: `Bearer ${OMB_BOT_KEY}`, "Content-Type": "application/json" };

// chatId -> OpenMausBot thread id
const threads = existsSync(THREADS_FILE) ? JSON.parse(readFileSync(THREADS_FILE, "utf8")) : {};
const saveThreads = () => writeFileSync(THREADS_FILE, JSON.stringify(threads, null, 2));

// één bericht tegelijk per chat, zodat de thread nooit "409 working" geeft
const queues = new Map();
const enqueue = (chatId, job) => {
  const next = (queues.get(chatId) ?? Promise.resolve()).then(job).catch((e) => console.error(chatId, e));
  queues.set(chatId, next);
  return next;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// bijlagen van het laatste antwoord per chat (pdf, afbeelding), opgehaald via de Bot API
const replyFiles = new Map();
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const EXT = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "application/zip": "zip" };

async function sendFiles(chatId) {
  const pending = replyFiles.get(chatId); replyFiles.delete(chatId);
  if (!pending?.thread || !pending.attachments.length) return;
  for (const a of pending.attachments) {
    const name = a.name || `bijlage-${a.index + 1}.${EXT[a.mime] ?? "bin"}`;
    try {
      const url = `${api}?thread=${encodeURIComponent(pending.thread)}&message_id=${encodeURIComponent(a.message)}&attachment_index=${a.index}`;
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error(`ophalen gaf ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_FILE_BYTES) throw new Error("groter dan 15 MB");
      await client.sendFile(chatId, `data:${a.mime || "application/octet-stream"};base64,${buf.toString("base64")}`, name, {});
      console.log("bijlage verstuurd: " + name + " (" + Math.round(buf.length / 1024) + " kB)");
    } catch (e) {
      console.log("bijlage mislukt: " + name + ": " + e.message);
      await client.sendText(chatId, `(Bijlage ${name} kon niet via WhatsApp mee: ${e.message}. Hij staat in de app.)`);
    }
  }
}

async function askBot(chatId, text) {
  const body = { message: text.slice(0, 20000), wait: 50 };
  if (threads[chatId]) body.thread = threads[chatId];

  let res = await fetch(api, { method: "POST", headers, body: JSON.stringify(body) });
  // thread bestaat niet meer (bv. verwijderd in de app) → opnieuw zonder thread
  if (res.status === 404 && body.thread) {
    delete threads[chatId]; saveThreads();
    delete body.thread;
    res = await fetch(api, { method: "POST", headers, body: JSON.stringify(body) });
  }
  let data = await res.json().catch(() => ({}));
  if (data.thread && threads[chatId] !== data.thread) { threads[chatId] = data.thread; saveThreads(); }

  // bot is nog bezig → pollen tot hij klaar is (max ~10 min)
  for (let i = 0; i < 120 && (res.status === 202 || res.status === 409) && data.status === "working"; i++) {
    await sleep(5000);
    res = await fetch(`${api}?thread=${encodeURIComponent(data.thread)}`, { headers });
    data = await res.json().catch(() => ({}));
  }

  if (data.reply !== undefined) {
    replyFiles.set(chatId, { thread: data.thread ?? threads[chatId], attachments: data.attachments ?? [] });
    return data.reply || ((data.attachments ?? []).length ? "" : "(geen tekstantwoord)");
  }
  if (data.status === "needs_approval") return "⏸️ De bot wacht op jouw goedkeuring in de OpenMausBot-app.";
  if (data.status === "working") return "⏳ Duurt lang — het antwoord staat straks in de app.";
  if (res.status === 429) return "Even rustig aan: te veel berichten per minuut.";
  return `⚠️ Bot gaf fout ${res.status}${data.error ? `: ${data.error}` : ""}`;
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
  useChrome: true,       // gebruikt de geïnstalleerde google-chrome-stable
  qrTimeout: 0,         // wacht onbeperkt op het scannen van de QR-code
  authTimeout: 0,
  cacheEnabled: false,
  killProcessOnBrowserClose: true,
  throwErrorOnTosBlock: false,
  chromiumArgs: ["--no-sandbox", "--disable-dev-shm-usage"],
});

console.log("✅ WhatsApp verbonden. Toegestane nummers:", [...allowed].join(", ") || "(geen!)");

client.onMessage((msg) => {
  if (msg.fromMe || msg.type !== "chat" || !msg.body) { if (msg.isGroupMsg && !msg.fromMe) console.log("groep genegeerd: type " + msg.type); return; }

  const senderNumber = String(msg.sender?.id ?? msg.author ?? msg.from).replace(/@.*/, "").replace(/\D/g, "");
  if (!allowed.has(senderNumber)) { console.log("genegeerd: afzender niet toegestaan (eindigt op " + senderNumber.slice(-4) + ", " + (msg.isGroupMsg ? "groep" : "prive") + ")"); return; }

  let text = msg.body.trim();
  if (msg.isGroupMsg) {
    const mentions = msg.mentionedJidList ?? [];
    const byWord = text.toLowerCase().startsWith(GROUP_TRIGGER.toLowerCase());
    const byMention = /^@\S+/.test(text) && mentions.length === 1;   // echte WhatsApp-vermelding van precies een deelnemer
    if (!groupsOn || !(byWord || byMention)) {
      console.log("groep genegeerd: geen aanroep (begint met @: " + text.startsWith("@") + ", vermeldingen: " + mentions.length + ")");
      return;
    }
    text = (byWord ? text.slice(GROUP_TRIGGER.length) : text.replace(/^@\S+/, "")).trim();
  }

  const chatId = msg.chatId ?? msg.from;
  console.log("bericht van ..." + senderNumber.slice(-4) + " (" + (msg.isGroupMsg ? "groep" : "prive") + "), " + text.length + " tekens");
  enqueue(chatId, async () => {
    if (text === RESET_COMMAND) {
      delete threads[chatId]; saveThreads();
      await client.sendText(chatId, "🆕 Nieuw gesprek gestart.");
      return;
    }
    try { await client.simulateTyping?.(chatId, true); } catch {}
    const reply = await askBot(chatId, text).catch((e) => `⚠️ Kon OpenMausBot niet bereiken: ${e.message}`);
    try { await client.simulateTyping?.(chatId, false); } catch {}
    for (const part of chunks(reply)) if (part) await client.sendText(chatId, part);
    await sendFiles(chatId);
  });
});
