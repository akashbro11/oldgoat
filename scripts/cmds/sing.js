const axios = require("axios");
const fs = require("fs-extra");
const path = require("path");
const { spawn } = require("child_process");
const { createCanvas, loadImage, registerFont } = require("canvas");

// Optional helpers (the command still works without them)
let yts = null;   // npm i yt-search            -> backup search if the API search fails
let ytdl = null;  // npm i @distube/ytdl-core   -> backup download if every API fails
try { yts = require("yt-search"); } catch (e) {}
try { ytdl = require("@distube/ytdl-core"); } catch (e) {}

// ==================== CONFIG ====================
const BRAND = "AKASH MUSIC";

// API (taken from the xalman sing.js)
const API_CONFIG_URL = "https://raw.githubusercontent.com/xalmandevv/xalmanx210/refs/heads/main/apis.json";
const API_CONFIG_KEY = "xalman-hub";
const API_FALLBACK = "https://xalman-apis.vercel.app";
const API_CONFIG_TTL = 10 * 60 * 1000; // re-read apis.json every 10 min

// Messenger limits / behaviour
const MAX_FILE_MB = 25;
const LIST_TTL = 10 * 60 * 1000; // reply list stays active 10 min
const MAX_RESULTS = 24;          // 4 pages x 6

// Speed fix (for files whose sample rate is mislabelled -> song plays too fast)
const FIX_SPEED = true;      // set false to turn it off
const SOURCE_RATE = 44100;   // real rate
const LABELED_RATE = 48000;  // wrong label

// Image layout
const W = 1000;
const HEADER_H = 160;
const ROW_H = 190;
const PADDING = 30;
const THUMB_W = 260;
const THUMB_H = 146;
const FOOT_H = 90;

const CACHE_DIR = path.join(__dirname, "cache");

// Optional Bengali font (put NotoSansBengali-Regular.ttf / -Bold.ttf in scripts/cmds/fonts/)
let HAS_BN_FONT = false;
try {
  const regular = path.join(__dirname, "fonts", "NotoSansBengali-Regular.ttf");
  const bold = path.join(__dirname, "fonts", "NotoSansBengali-Bold.ttf");
  if (fs.existsSync(regular)) {
    registerFont(regular, { family: "NotoBengali" });
    HAS_BN_FONT = true;
  }
  if (fs.existsSync(bold)) registerFont(bold, { family: "NotoBengali", weight: "bold" });
} catch (e) {
  console.log("⚠️ Bengali font not loaded:", e.message);
}
const FONT = HAS_BN_FONT
  ? "'Segoe UI', 'NotoBengali', Arial, sans-serif"
  : "'Segoe UI', Arial, sans-serif";

const busy = new Set(); // users currently downloading

// ==================== API LAYER ====================
let cachedBase = null;
let cachedBaseAt = 0;

// Returns [configured base, fallback base] (unique), so a dead config URL still has a backup
async function getBaseCandidates() {
  const now = Date.now();
  if (!cachedBase || now - cachedBaseAt > API_CONFIG_TTL) {
    try {
      const { data } = await axios.get(API_CONFIG_URL, { timeout: 15000 });
      const base = data?.[API_CONFIG_KEY];
      if (typeof base === "string" && base.trim()) {
        cachedBase = base.trim().replace(/\/+$/, "");
        cachedBaseAt = now;
      } else {
        console.log(`⚠️ apis.json has no "${API_CONFIG_KEY}" key`);
      }
    } catch (e) {
      console.log("⚠️ Could not load apis.json:", e.message);
    }
  }
  const list = [cachedBase, API_FALLBACK].filter(Boolean);
  return [...new Set(list)];
}

// GET `${base}${pathAndQuery}` on every candidate until `isValid(data)` passes
async function apiGet(pathAndQuery, isValid, timeout = 30000) {
  const bases = await getBaseCandidates();
  const errors = [];
  for (const base of bases) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { data } = await axios.get(`${base}${pathAndQuery}`, { timeout });
        if (isValid(data)) return { data, base };
        throw new Error("invalid API response");
      } catch (e) {
        const status = e.response?.status ? ` (HTTP ${e.response.status})` : "";
        console.log(`❌ ${base}${pathAndQuery.split("?")[0]} try ${attempt}: ${e.message}`);
        errors.push(`${base.replace(/^https?:\/\//, "")}: ${e.message}${status}`);
        if (e.response?.status === 404) break; // retrying a 404 is pointless
      }
    }
  }
  const err = new Error(errors.slice(-3).join(" | ") || "All APIs failed");
  err.details = errors;
  throw err;
}

// -------- search --------
function mapResult(v, i) {
  return {
    index: i + 1,
    title: v.title || "Unknown Title",
    channel: v.channel || v.author?.name || v.author || "Unknown",
    duration: v.duration || v.timestamp || "N/A",
    views: v.views || 0,
    thumbnail: v.thumbnail || v.image || "",
    url: v.url || (v.videoId ? `https://www.youtube.com/watch?v=${v.videoId}` : "")
  };
}

async function searchSongs(query) {
  try {
    const { data } = await apiGet(
      `/api/ytsearch?q=${encodeURIComponent(query)}`,
      d => Array.isArray(d?.results) && d.results.length > 0,
      20000
    );
    return data.results.filter(v => v.url).slice(0, MAX_RESULTS).map(mapResult);
  } catch (e) {
    console.log("⚠️ API search failed, trying yt-search:", e.message);
  }
  if (yts) {
    const r = await yts(query);
    return (r?.videos || []).slice(0, MAX_RESULTS).map(mapResult);
  }
  return [];
}

// -------- download --------
async function downloadToFile(url, filePath) {
  const res = await axios.get(url, {
    responseType: "stream",
    timeout: 120000,
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Accept: "*/*"
    }
  });

  const ct = String(res.headers["content-type"] || "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("json")) {
    res.data.destroy();
    throw new Error("download link did not return audio");
  }

  const writer = fs.createWriteStream(filePath);
  await new Promise((resolve, reject) => {
    res.data.on("error", reject);
    writer.on("error", reject);
    writer.on("finish", resolve);
    res.data.pipe(writer);
  });

  const size = fs.statSync(filePath).size;
  if (size < 10 * 1024) throw new Error("downloaded file is empty or too small");
  return size;
}

async function downloadViaApi(ytUrl, filePath) {
  const { data, base } = await apiGet(
    `/api/ytmp3?url=${encodeURIComponent(ytUrl)}`,
    d => d && d.success && d.url,
    60000
  );
  let size;
  try {
    size = await downloadToFile(data.url, filePath);
  } catch (e) {
    throw new Error(`file download failed: ${e.message}`);
  }
  return { size, title: data.title, author: data.author, source: base };
}

async function downloadViaYtdl(ytUrl, filePath) {
  if (!ytdl) throw new Error("local fallback not installed");
  const stream = ytdl(ytUrl, {
    quality: "highestaudio",
    filter: f => f.hasAudio && !f.hasVideo && f.container === "mp4"
  });
  const writer = fs.createWriteStream(filePath);
  await new Promise((resolve, reject) => {
    stream.on("error", reject);
    writer.on("error", reject);
    writer.on("finish", resolve);
    stream.pipe(writer);
  });
  const size = fs.statSync(filePath).size;
  if (size < 10 * 1024) throw new Error("ytdl returned an empty file");
  return { size, source: "local" };
}

// ==================== SPEED FIX (ffmpeg) ====================
function getFfmpegPath() {
  try { return require("ffmpeg-static") || "ffmpeg"; } catch (e) { return "ffmpeg"; }
}

function runFfmpeg(args) {
  return new Promise(resolve => {
    let stderr = "";
    let proc;
    try { proc = spawn(getFfmpegPath(), args); }
    catch (e) { return resolve({ ok: false, stderr: e.message }); }
    proc.stderr.on("data", d => (stderr += d.toString()));
    proc.on("error", e => resolve({ ok: false, stderr: e.message }));
    proc.on("close", code => resolve({ ok: code === 0, stderr }));
  });
}

async function probeSampleRate(file) {
  const { stderr } = await runFfmpeg(["-hide_banner", "-i", file]);
  const m = stderr.match(/(\d{4,6}) Hz/);
  return m ? parseInt(m[1]) : null;
}

// Returns the path to use (fixed file, or the original if nothing to fix / ffmpeg missing)
async function fixAudioSpeed(inputPath) {
  if (!FIX_SPEED || !inputPath.endsWith(".mp3")) return inputPath;
  try {
    const rate = await probeSampleRate(inputPath);
    if (rate !== LABELED_RATE) return inputPath;

    const outPath = inputPath.replace(/\.mp3$/, "_fixed.mp3");
    const { ok } = await runFfmpeg([
      "-y", "-i", inputPath,
      "-af", `asetrate=${SOURCE_RATE},aresample=${SOURCE_RATE}`,
      "-codec:a", "libmp3lame", "-b:a", "128k",
      outPath
    ]);
    if (ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
      safeUnlink(inputPath);
      return outPath;
    }
  } catch (e) {
    console.error("Speed fix failed:", e.message);
  }
  return inputPath;
}

// ==================== HELPERS ====================
function safeUnlink(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
}

function cleanText(text) {
  if (!text) return "";
  let t = String(text).normalize("NFKC"); // fancy bold/italic letters -> normal
  if (!HAS_BN_FONT) {
    t = t.replace(/[\u0980-\u09FF]/g, "").replace(/\(\s*\)/g, "").replace(/\s{2,}/g, " ").trim();
  }
  return t;
}

function formatViews(n) {
  if (!n) return "";
  if (typeof n === "string") return n;
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}

function truncate(text, maxLen) {
  if (!text) return "";
  return text.length > maxLen ? text.slice(0, maxLen - 2) + ".." : text;
}

function wrapText(ctx, text, maxWidth) {
  const chars = text.split("");
  const lines = [];
  let line = "";
  for (const ch of chars) {
    const test = line + ch;
    if (ctx.measureText(test).width > maxWidth && line.length > 0) {
      lines.push(line);
      line = ch;
    } else {
      line = test;
    }
  }
  lines.push(line);
  return lines;
}

function registerReply(messageID, payload) {
  global.GoatBot.onReply.set(messageID, payload);
  setTimeout(() => global.GoatBot.onReply.delete(messageID), LIST_TTL);
}

function findYoutubeLink(text) {
  const m = String(text || "").match(/https?:\/\/[^\s]+/);
  return m && /youtu/.test(m[0]) ? m[0] : null;
}

// ==================== MODULE ====================
module.exports = {
  config: {
    name: "sing",
    aliases: ["music"],
    version: "3.0",
    author: "Mueid Mursalin Rifat & Fahad islam",
    countDown: 5,
    role: 0,
    category: "media",
    shortDescription: "Search & download MP3 with HD UI",
    guide: {
      en: "{pn} <song name>\n{pn} <song name> -a (auto download first result)\n{pn} <YouTube link>\nReply to a YouTube link with {pn}"
    }
  },

  onStart: async function ({ message, args, event }) {
    const raw = args.join(" ").trim();

    // 1) direct YouTube link (typed, or in the replied message)
    const link = findYoutubeLink(raw) || (!raw ? findYoutubeLink(event.messageReply?.body) : null);
    if (link) {
      if (busy.has(event.senderID)) return message.reply("⏳ Please wait, your previous song is still downloading.");
      const waitMsg = await message.reply("⏳ Processing audio...");
      return handleDownload(link, message, waitMsg.messageID, null, event.senderID);
    }

    if (!raw) {
      return message.reply("🎵 Please provide a song name or YouTube link!\nExample: .sing Believer\n.sing Believer -a (auto download)");
    }

    const autoRegex = /(^|\s)-a(?=\s|$)/i;
    const isAuto = autoRegex.test(raw);
    const query = raw.replace(autoRegex, " ").trim();
    if (!query) return message.reply("🎵 Please provide a song name!");

    try {
      const allResults = await searchSongs(query);
      if (!allResults.length) return message.reply("❌ No results found. Try a different search term.");

      // AUTO MODE
      if (isAuto) {
        if (busy.has(event.senderID)) return message.reply("⏳ Please wait, your previous song is still downloading.");
        const selected = allResults[0];
        const waitMsg = await message.reply(`🎵 Auto-selecting: ${selected.title.substring(0, 50)}...\n⏳ Downloading...`);
        return handleDownload(selected.url, message, waitMsg.messageID, selected, event.senderID);
      }

      // NORMAL MODE
      const itemsPerPage = 6;
      const totalPages = Math.ceil(allResults.length / itemsPerPage);

      const imgBuffer = await generateSearchImage(allResults.slice(0, itemsPerPage), query, 1, totalPages);
      fs.ensureDirSync(CACHE_DIR);
      const cachePath = path.join(CACHE_DIR, `sing_${Date.now()}.jpg`);
      fs.writeFileSync(cachePath, imgBuffer);

      const sent = await message.reply({ attachment: fs.createReadStream(cachePath) });

      registerReply(sent.messageID, {
        commandName: "sing",
        messageID: sent.messageID,
        author: event.senderID,
        allResults,
        currentPage: 1,
        totalPages,
        query,
        itemsPerPage
      });

      setTimeout(() => safeUnlink(cachePath), 10000);
    } catch (err) {
      console.error(err);
      message.reply(`❌ Search error: ${err.message}`);
    }
  },

  onReply: async function ({ event, message, Reply, api }) {
    const { author, allResults, currentPage, totalPages, itemsPerPage } = Reply;
    if (event.senderID !== author) return;

    const input = (event.body || "").toLowerCase().trim();

    if (["next", "n", ">"].includes(input)) {
      if (currentPage >= totalPages) return message.reply("📌 End of results.");
      return updateUI(message, api, Reply, currentPage + 1);
    }
    if (["prev", "p", "<"].includes(input)) {
      if (currentPage <= 1) return message.reply("📌 First page.");
      return updateUI(message, api, Reply, currentPage - 1);
    }

    const num = parseInt(input);
    if (!isNaN(num) && num >= 1 && num <= 6) {
      const actualIndex = (currentPage - 1) * itemsPerPage + num - 1;
      if (actualIndex >= allResults.length) {
        return message.reply(`❌ Invalid selection. Please reply with number 1-${Math.min(6, allResults.length - (currentPage - 1) * itemsPerPage)}`);
      }
      if (busy.has(event.senderID)) {
        return message.reply("⏳ Please wait, your previous song is still downloading.");
      }

      const selected = allResults[actualIndex];
      // the list is intentionally NOT unsent, so you can pick another song from it
      const waitMsg = await message.reply(`⏳ Processing: 「 ${selected.title.substring(0, 50)} 」...`);
      return handleDownload(selected.url, message, waitMsg.messageID, selected, event.senderID);
    }

    return message.reply(`📌 Reply with number 1-6 to download • Type "next" or "prev" for more`);
  }
};

// ==================== DOWNLOAD HANDLER ====================
async function handleDownload(url, message, waitMsgID, meta, userID) {
  busy.add(userID);
  fs.ensureDirSync(CACHE_DIR);
  const stamp = `${Date.now()}_${userID}`;
  const mp3Path = path.join(CACHE_DIR, `${stamp}.mp3`);
  const m4aPath = path.join(CACHE_DIR, `${stamp}.m4a`);
  let finalPath = mp3Path;

  try {
    let info;
    const errors = [];

    try {
      info = await downloadViaApi(url, mp3Path);
      finalPath = mp3Path;
    } catch (e) {
      console.log("❌ API download failed:", e.message);
      errors.push(e.message);
      safeUnlink(mp3Path);
    }

    if (!info && ytdl) {
      try {
        console.log("🔁 Trying local ytdl fallback...");
        info = await downloadViaYtdl(url, m4aPath);
        finalPath = m4aPath;
      } catch (e) {
        console.log("❌ Local ytdl failed:", e.message);
        errors.push(`local: ${e.message}`);
        safeUnlink(m4aPath);
      }
    }

    if (!info) throw new Error(truncate(errors.join("\n"), 350) || "all sources failed");

    // fix "too fast" songs, then check Messenger size limit
    finalPath = await fixAudioSpeed(finalPath);
    const size = fs.statSync(finalPath).size;
    if (size > MAX_FILE_MB * 1024 * 1024) {
      throw new Error(`File is ${(size / 1048576).toFixed(1)}MB, larger than the ${MAX_FILE_MB}MB limit`);
    }

    const title = info.title || meta?.title || "Unknown";
    const author = info.author || meta?.channel || "Unknown";
    const duration = meta?.duration || "N/A";
    const views = formatViews(meta?.views);

    try { await message.unsend(waitMsgID); } catch (e) {}

    await message.reply({
      body:
        `🎵 ${title}\n🎤 ${author}\n⏱ ${duration}` +
        (views ? `\n👁 ${views} views` : "") +
        `\n📦 ${(size / 1048576).toFixed(2)} MB\n\n🔖 Author: Mueid Mursalin Rifat`,
      attachment: fs.createReadStream(finalPath)
    });
  } catch (err) {
    console.error("Download error:", err);
    try { await message.unsend(waitMsgID); } catch (e) {}
    await message.reply(`❌ Download failed: ${err.message}`);
  } finally {
    busy.delete(userID);
    setTimeout(() => {
      safeUnlink(mp3Path);
      safeUnlink(m4aPath);
      safeUnlink(finalPath);
      safeUnlink(mp3Path.replace(/\.mp3$/, "_fixed.mp3"));
    }, 5000);
  }
}

// ==================== IMAGE GENERATOR ====================
async function generateSearchImage(results, query, page, totalPages) {
  const totalH = HEADER_H + results.length * ROW_H + FOOT_H;
  const canvas = createCanvas(W, totalH);
  const ctx = canvas.getContext("2d");

  const bg = ctx.createLinearGradient(0, 0, 0, totalH);
  bg.addColorStop(0, "#000814");
  bg.addColorStop(1, "#001d3d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, totalH);

  ctx.fillStyle = "rgba(0, 53, 102, 0.6)";
  ctx.fillRect(0, 0, W, HEADER_H);

  ctx.fillStyle = "#00b4d8";
  ctx.font = `bold 46px ${FONT}`;
  ctx.fillText(`🎵 ${BRAND}`, PADDING, 85);

  ctx.fillStyle = "#caf0f8";
  ctx.font = `24px ${FONT}`;
  const cleanQuery = cleanText(query);
  ctx.fillText(`Results for: ${cleanQuery.length > 55 ? cleanQuery.slice(0, 55) + "..." : cleanQuery} (Page ${page}/${totalPages})`, PADDING, 125);

  ctx.strokeStyle = "#003566";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(PADDING, HEADER_H - 10);
  ctx.lineTo(W - PADDING, HEADER_H - 10);
  ctx.stroke();

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const y = HEADER_H + i * ROW_H;
    const currentY = y + 30;

    if (i % 2 === 0) {
      ctx.fillStyle = "rgba(0, 53, 102, 0.25)";
      ctx.fillRect(0, y, W, ROW_H);
    }

    ctx.fillStyle = "#00b4d8";
    ctx.font = `bold 38px ${FONT}`;
    ctx.fillText(`${i + 1}`, PADDING, y + 85);

    const thumbX = PADDING + 60;
    const thumbY = y + (ROW_H - THUMB_H) / 2;

    try {
      const img = await loadImage(r.thumbnail);
      ctx.drawImage(img, thumbX, thumbY, THUMB_W, THUMB_H);
    } catch (e) {
      ctx.fillStyle = "#003566";
      ctx.fillRect(thumbX, thumbY, THUMB_W, THUMB_H);
      ctx.fillStyle = "#00b4d8";
      ctx.font = `18px ${FONT}`;
      ctx.textAlign = "center";
      ctx.fillText("NO IMAGE", thumbX + THUMB_W / 2, thumbY + THUMB_H / 2);
      ctx.textAlign = "left";
    }

    ctx.strokeStyle = "#0066a0";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(thumbX, thumbY, THUMB_W, THUMB_H);

    const textX = thumbX + THUMB_W + 20;

    ctx.fillStyle = "#ffffff";
    ctx.font = `bold 22px ${FONT}`;
    const titleLines = wrapText(ctx, cleanText(r.title), W - textX - 30).slice(0, 3);
    titleLines.forEach((line, li) => ctx.fillText(line, textX, currentY + li * 28));

    const channelY = currentY + titleLines.length * 28 + 5;

    ctx.fillStyle = "#00b4d8";
    ctx.font = `18px ${FONT}`;
    let channelText = cleanText(r.channel);
    if (ctx.measureText(channelText).width > W - textX - 30) channelText = truncate(channelText, 40);
    ctx.fillText(`${channelText} • ${r.duration}`, textX, channelY);

    const views = formatViews(r.views);
    if (views) {
      ctx.fillStyle = "#6c757d";
      ctx.font = `16px ${FONT}`;
      ctx.fillText(`${views} views`, textX, channelY + 25);
    }

    if (i < results.length - 1) {
      ctx.strokeStyle = "#003566";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PADDING, y + ROW_H);
      ctx.lineTo(W - PADDING, y + ROW_H);
      ctx.stroke();
    }
  }

  const footerY = totalH - FOOT_H + 25;
  ctx.fillStyle = "#caf0f8";
  ctx.textAlign = "center";
  ctx.font = `20px ${FONT}`;
  ctx.fillText("📌 Reply 1-6 to Download • Type 'next' or 'prev' for more", W / 2, footerY);
  ctx.fillStyle = "#6c757d";
  ctx.font = `15px ${FONT}`;
  ctx.fillText("Developer: Mueid Mursalin Rifat", W / 2, footerY + 30);
  ctx.textAlign = "left";

  return canvas.toBuffer("image/jpeg", { quality: 0.92 });
}

async function updateUI(message, api, Reply, newPage) {
  const start = (newPage - 1) * Reply.itemsPerPage;
  const pageResults = Reply.allResults.slice(start, start + Reply.itemsPerPage);
  const imgBuffer = await generateSearchImage(pageResults, Reply.query, newPage, Reply.totalPages);

  fs.ensureDirSync(CACHE_DIR);
  const cachePath = path.join(CACHE_DIR, `sing_${Date.now()}.jpg`);
  fs.writeFileSync(cachePath, imgBuffer);

  // send the new page first, then remove the old one
  const sent = await message.reply({ attachment: fs.createReadStream(cachePath) });
  registerReply(sent.messageID, { ...Reply, currentPage: newPage, messageID: sent.messageID });

  try { await api.unsendMessage(Reply.messageID); } catch (e) {}
  global.GoatBot.onReply.delete(Reply.messageID);

  setTimeout(() => safeUnlink(cachePath), 10000);
}
