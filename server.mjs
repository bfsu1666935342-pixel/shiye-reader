import { createServer } from "node:http";
import { closeSync, openSync } from "node:fs";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { exec, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/* ---------- Local app ---------- */

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT) || 4173;
const APP_URL = `http://${HOST}:${PORT}`;
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".epub": "application/epub+zip",
  ".ico": "image/x-icon",
};

/* ---------- Translation & dictionary proxy ---------- */

const SOURCE_LANGS = new Set(["auto", "en", "ja", "fr", "de", "es", "ko"]);
const TARGET_LANGS = new Set(["zh-CN", "zh-TW", "en", "ja"]);
const MAX_PARAGRAPHS = 60;
const MAX_PARAGRAPH_CHARS = 1800;
const MAX_TOTAL_CHARS = 9000;
const API_CACHE_TTL = 60 * 60 * 1000;
const API_CACHE_LIMIT = 320;
const apiCache = new Map();

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

async function readJsonBody(request, maxBytes = 64 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new ApiError(413, "请求内容过大。");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "请求格式不正确。");
  }
}

function cacheGet(key) {
  const entry = apiCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    apiCache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value) {
  if (apiCache.size >= API_CACHE_LIMIT) {
    const now = Date.now();
    for (const [cacheKey, entry] of apiCache) {
      if (entry.expiresAt <= now) apiCache.delete(cacheKey);
    }
    while (apiCache.size >= API_CACHE_LIMIT) {
      apiCache.delete(apiCache.keys().next().value);
    }
  }
  apiCache.set(key, { value, expiresAt: Date.now() + API_CACHE_TTL });
}

async function fetchJson(url, timeout = 12000) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeout),
    headers: {
      "Accept": "application/json,text/plain,*/*",
      "User-Agent": "ShiyeReader/1.0 (local personal reading app)",
    },
  });
  if (!response.ok) {
    const error = new Error(`Upstream returned ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function splitForTranslation(text, maxLength) {
  const units = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    const candidates = [
      remaining.lastIndexOf(". ", maxLength),
      remaining.lastIndexOf("! ", maxLength),
      remaining.lastIndexOf("? ", maxLength),
      remaining.lastIndexOf("。", maxLength),
      remaining.lastIndexOf("！", maxLength),
      remaining.lastIndexOf("？", maxLength),
      remaining.lastIndexOf("；", maxLength),
    ].filter((index) => index > maxLength * 0.4);
    let cut = candidates.length ? Math.max(...candidates) + 1 : -1;
    if (cut < 0) cut = remaining.lastIndexOf(" ", maxLength);
    if (cut < maxLength * 0.4) cut = maxLength;
    units.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) units.push(remaining);
  return units;
}

async function translateViaGoogle(text, from, to) {
  const chunks = splitForTranslation(text, 1600);
  const translated = [];
  let detected = "";

  for (const chunk of chunks) {
    const url = new URL("https://translate.googleapis.com/translate_a/single");
    url.searchParams.set("client", "gtx");
    url.searchParams.set("sl", from);
    url.searchParams.set("tl", to);
    url.searchParams.set("dt", "t");
    url.searchParams.set("q", chunk);

    const data = await fetchJson(url, 13000);
    if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error("Unexpected translation response");
    const piece = data[0]
      .map((segment) => (Array.isArray(segment) ? segment[0] : ""))
      .filter(Boolean)
      .join("")
      .trim();
    if (!piece) throw new Error("Empty translation");
    translated.push(piece);
    if (!detected && typeof data[2] === "string") detected = data[2];
  }

  return {
    text: translated.join(" ").replace(/\s+/g, " ").trim(),
    provider: "Google",
    detected,
  };
}

async function translateViaMyMemory(text, from, to) {
  const sourceLanguage = from === "auto" ? "en" : from;
  const chunks = splitForTranslation(text, 450);
  const translated = [];

  for (const chunk of chunks) {
    const url = new URL("https://api.mymemory.translated.net/get");
    url.searchParams.set("q", chunk);
    url.searchParams.set("langpair", `${sourceLanguage}|${to}`);
    const data = await fetchJson(url, 13000);
    if (data?.quotaFinished) throw new Error("Translation quota exhausted");
    const piece = String(data?.responseData?.translatedText || "").trim();
    if (!piece) throw new Error("Empty translation");
    translated.push(piece);
    if (chunks.length > 1) await new Promise((resolve) => setTimeout(resolve, 120));
  }

  return {
    text: translated.join(" ").replace(/\s+/g, " ").trim(),
    provider: "MyMemory",
    detected: sourceLanguage,
  };
}

async function translateText(text, from, to) {
  if (from === to) return { text, provider: "Original", detected: from === "auto" ? "" : from };
  const key = `translate:${from}:${to}:${text}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  let result;
  try {
    result = await translateViaGoogle(text, from, to);
  } catch {
    result = await translateViaMyMemory(text, from, to);
  }
  if (!result.text) throw new Error("No translation returned");
  cacheSet(key, result);
  return result;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function handleTranslate(request, response) {
  const body = await readJsonBody(request);
  const from = String(body.from || "en");
  const to = String(body.to || "zh-CN");
  const inputParagraphs = Array.isArray(body.paragraphs) ? body.paragraphs : [];

  if (!SOURCE_LANGS.has(from) || !TARGET_LANGS.has(to)) {
    throw new ApiError(400, "暂不支持这组语言。");
  }
  if (!inputParagraphs.length) throw new ApiError(400, "没有需要翻译的内容。");
  if (inputParagraphs.length > MAX_PARAGRAPHS) throw new ApiError(400, "段落太多，请分段翻译。");

  const paragraphs = inputParagraphs.map((paragraph) => String(paragraph || "").trim());
  if (paragraphs.some((paragraph) => !paragraph)) throw new ApiError(400, "原文里有空白段落。");
  if (paragraphs.some((paragraph) => paragraph.length > MAX_PARAGRAPH_CHARS)) {
    throw new ApiError(400, "单段文字过长，请分段后再试。");
  }
  const totalChars = paragraphs.reduce((sum, paragraph) => sum + paragraph.length, 0);
  if (totalChars > MAX_TOTAL_CHARS) throw new ApiError(413, "一次最多翻译 9,000 字，请分段翻译。");

  const providers = [];
  let detected = "";
  const translations = await mapWithConcurrency(paragraphs, 3, async (paragraph) => {
    try {
      const result = await translateText(paragraph, from, to);
      providers.push(result.provider);
      if (!detected && result.detected) detected = result.detected;
      return result.text;
    } catch {
      return null;
    }
  });

  if (translations.every((translation) => !translation)) {
    throw new ApiError(502, "翻译服务暂时不可用，请检查网络后再试。");
  }

  sendJson(response, 200, {
    translations,
    providers: Array.from(new Set(providers)),
    detected,
    from,
    to,
    totalChars,
  });
}

function parseDictionaryEntry(data, fallbackWord) {
  if (!Array.isArray(data) || !data.length) return null;
  const entry = data[0] || {};
  const phonetic = String(
    entry.phonetic
    || (entry.phonetics || []).find((item) => item?.text)?.text
    || ""
  );
  const phonetics = (entry.phonetics || []).filter((item) => item?.audio);
  const audio = String(
    phonetics.find((item) => item.audio.includes("-us"))?.audio
    || phonetics.find((item) => item.audio.includes("-uk"))?.audio
    || phonetics[0]?.audio
    || ""
  );

  const meanings = [];
  for (const meaning of entry.meanings || []) {
    if (meanings.length >= 4) break;
    const definitions = (meaning.definitions || [])
      .filter((item) => item?.definition)
      .slice(0, 3)
      .map((item) => ({
        definition: String(item.definition),
        example: item.example ? String(item.example) : "",
        synonyms: Array.isArray(item.synonyms) ? item.synonyms.slice(0, 3) : [],
      }));
    if (!definitions.length) continue;
    meanings.push({
      partOfSpeech: String(meaning.partOfSpeech || ""),
      definitions,
    });
  }

  return {
    word: String(entry.word || fallbackWord),
    phonetic,
    audio,
    meanings,
    sourceUrl: Array.isArray(entry.sourceUrls) && entry.sourceUrls[0]
      ? String(entry.sourceUrls[0])
      : `https://en.wiktionary.org/wiki/${encodeURIComponent(fallbackWord)}`,
  };
}

async function handleDefine(request, response) {
  const body = await readJsonBody(request);
  const rawWord = String(body.word || "").trim().slice(0, 60);
  const word = rawWord.replace(/^[^\p{L}\p{N}'-]+|[^\p{L}\p{N}'-]+$/gu, "").trim();
  if (!word) throw new ApiError(400, "请输入要查询的英文单词。");
  if (!/[A-Za-z]/.test(word)) throw new ApiError(400, "查词目前支持英文单词或短语。");

  const key = `define:${word.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) {
    sendJson(response, 200, cached);
    return;
  }

  const [dictionaryResult, translationResult] = await Promise.allSettled([
    fetchJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`, 9000)
      .then((data) => parseDictionaryEntry(data, word))
      .catch((error) => {
        if (error.status === 404) return null;
        throw error;
      }),
    translateText(word, "en", "zh-CN"),
  ]);

  const dictionary = dictionaryResult.status === "fulfilled" ? dictionaryResult.value : null;
  const translation = translationResult.status === "fulfilled" ? translationResult.value : null;

  if (!dictionary && !translation) {
    throw new ApiError(502, "词典和翻译服务暂时不可用，请检查网络后再试。");
  }

  const payload = {
    word,
    found: Boolean(dictionary),
    phonetic: dictionary?.phonetic || "",
    audio: dictionary?.audio || "",
    meanings: dictionary?.meanings || [],
    sourceUrl: dictionary?.sourceUrl || `https://en.wiktionary.org/wiki/${encodeURIComponent(word)}`,
    translation: translation?.text || "",
    translationProvider: translation?.provider || "",
    notice: !dictionary
      ? "词典里暂时没有收录这个词形，先看看它的中文意思。"
      : !translation
        ? "中文翻译暂时不可用，可以先参考英文释义。"
        : "",
  };

  cacheSet(key, payload);
  sendJson(response, 200, payload);
}

async function handleApiRequest(request, response) {
  const url = new URL(request.url, APP_URL);

  try {
    if (url.pathname.startsWith("/api/notes/")) {
      try {
        await handleNotesApi(request, response, url);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(500, `笔记库处理失败：${error.message || "未知错误"}`);
      }
      return;
    }

    if (request.method !== "POST") {
      sendJson(response, 405, { error: "仅支持 POST 请求。" });
      return;
    }

    if (url.pathname === "/api/translate") {
      await handleTranslate(request, response);
    } else if (url.pathname === "/api/define") {
      await handleDefine(request, response);
    } else {
      sendJson(response, 404, { error: "接口不存在。" });
    }
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 500;
    const message = error instanceof ApiError ? error.message : "服务暂时不可用，请稍后再试。";
    sendJson(response, status, { error: message });
  }
}

/* ---------- Reading notes vault & GitHub sync ---------- */

const NOTES_DIR = resolve(ROOT, "notes");
const NOTES_RELATIVE = "notes";
const NOTES_MAX_BODY = 8 * 1024 * 1024;
const NOTES_MARKER = "<!-- shiye:vault -->";
const NOTES_COLORS = new Set(["leaf", "sand", "ink"]);

function cleanText(value, maxLength) {
  return String(value ?? "").replace(/\u0000/g, "").replace(/\r\n/g, "\n").trim().slice(0, maxLength);
}

function formatStamp(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function safeFileBase(title) {
  return String(title || "未命名")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 48) || "未命名";
}

function quoteBlock(text) {
  const lines = String(text || "").split(/\r?\n/);
  return lines.map((line) => (line.trim() ? `> ${line}` : ">")).join("\n");
}

function normalizeNotesHighlight(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = cleanText(raw.id, 80);
  const bookId = cleanText(raw.bookId, 120);
  if (!id || !bookId) return null;
  const segments = (Array.isArray(raw.segments) ? raw.segments : [])
    .slice(0, 16)
    .map((segment) => ({
      blockIndex: Math.max(0, Number(segment?.blockIndex) || 0),
      text: cleanText(segment?.text, 4000),
    }))
    .filter((segment) => segment.text);
  const text = cleanText(raw.text, 8000) || segments.map((segment) => segment.text).join("\n\n");
  if (!text) return null;
  return {
    id,
    bookId,
    bookTitle: cleanText(raw.bookTitle, 120),
    bookAuthor: cleanText(raw.bookAuthor, 80),
    chapterIndex: Math.max(0, Number(raw.chapterIndex) || 0),
    chapterTitle: cleanText(raw.chapterTitle, 140) || "未命名章节",
    segments,
    text,
    note: cleanText(raw.note, 4000),
    color: NOTES_COLORS.has(raw.color) ? raw.color : "leaf",
    createdAt: cleanText(raw.createdAt, 40) || new Date().toISOString(),
    updatedAt: cleanText(raw.updatedAt, 40) || new Date().toISOString(),
  };
}

function buildNotesVault(payload = {}) {
  const bookMap = new Map();
  for (const rawBook of Array.isArray(payload.books) ? payload.books : []) {
    const id = cleanText(rawBook?.id, 120);
    if (!id) continue;
    bookMap.set(id, {
      id,
      title: cleanText(rawBook.title, 120) || "未命名",
      author: cleanText(rawBook.author, 80) || "佚名",
    });
  }

  const highlights = (Array.isArray(payload.highlights) ? payload.highlights : [])
    .slice(0, 20000)
    .map(normalizeNotesHighlight)
    .filter(Boolean);

  const groups = new Map();
  for (const highlight of highlights) {
    if (!groups.has(highlight.bookId)) {
      const book = bookMap.get(highlight.bookId);
      groups.set(highlight.bookId, {
        book: book || {
          id: highlight.bookId,
          title: highlight.bookTitle || "已移出书架的书",
          author: highlight.bookAuthor || "",
        },
        highlights: [],
      });
    }
    groups.get(highlight.bookId).highlights.push(highlight);
  }

  const usedNames = new Set(["index.md"]);
  const files = new Map();
  const summary = [];
  const generatedAt = new Date();

  for (const group of groups.values()) {
    group.highlights.sort((a, b) => (
      a.chapterIndex - b.chapterIndex
      || String(a.createdAt).localeCompare(String(b.createdAt))
    ));
    const base = safeFileBase(group.book.title);
    let fileName = `${base}.md`;
    let suffix = 2;
    while (usedNames.has(fileName.toLocaleLowerCase())) {
      fileName = `${base}-${suffix}.md`;
      suffix += 1;
    }
    usedNames.add(fileName.toLocaleLowerCase());

    const latest = group.highlights.reduce(
      (value, highlight) => (String(highlight.updatedAt) > value ? String(highlight.updatedAt) : value),
      String(group.highlights[0]?.updatedAt || ""),
    );
    const lines = [
      NOTES_MARKER,
      `# 《${group.book.title}》`,
      "",
      `作者：${group.book.author || "佚名"} · 共 ${group.highlights.length} 条摘录  `,
      `最后更新：${formatStamp(latest || generatedAt)}`,
      "",
      "---",
      "",
    ];

    const byChapter = new Map();
    for (const highlight of group.highlights) {
      if (!byChapter.has(highlight.chapterIndex)) byChapter.set(highlight.chapterIndex, []);
      byChapter.get(highlight.chapterIndex).push(highlight);
    }

    for (const [chapterIndex, chapterHighlights] of Array.from(byChapter.entries()).sort((a, b) => a[0] - b[0])) {
      const chapterTitle = chapterHighlights[0]?.chapterTitle || `第 ${chapterIndex + 1} 章`;
      lines.push(`## ${String(chapterIndex + 1).padStart(2, "0")} · ${chapterTitle}`, "");
      for (const highlight of chapterHighlights) {
        lines.push(quoteBlock(highlight.text), "");
        if (highlight.note) {
          lines.push("**笔记**", "", highlight.note, "");
        }
        lines.push(`*${formatStamp(highlight.createdAt)}*`, "", "---", "");
      }
    }

    files.set(fileName, `${lines.join("\n").trimEnd()}\n`);
    summary.push({
      fileName,
      title: group.book.title,
      author: group.book.author || "佚名",
      count: group.highlights.length,
      latest,
    });
  }

  summary.sort((a, b) => String(b.latest).localeCompare(String(a.latest)));

  const latestOverall = highlights.reduce(
    (value, highlight) => (String(highlight.updatedAt) > value ? String(highlight.updatedAt) : value),
    "",
  );
  const indexLines = [
    NOTES_MARKER,
    "# 拾页 · 读书摘录",
    "",
    `共 ${summary.length} 本书 · ${highlights.length} 条摘录  `,
    `最后更新：${formatStamp(latestOverall || generatedAt)}`,
    "",
    "| 书名 | 作者 | 摘录 |",
    "| --- | --- | --- |",
  ];
  for (const item of summary) {
    const safeTitle = item.title.replace(/\|/g, "\\|").replace(/([\[\]])/g, "\\$1");
    const safeAuthor = String(item.author).replace(/\|/g, "\\|");
    indexLines.push(`| [《${safeTitle}》](<./${item.fileName}>) | ${safeAuthor} | ${item.count} |`);
  }
  indexLines.push("", "> 这些文件由拾页在本地生成。划线与笔记以浏览器里的数据为准，每次同步都会重新整理这里。", "");
  files.set("index.md", `${indexLines.join("\n").trimEnd()}\n`);

  return {
    files,
    count: highlights.length,
    books: summary.length,
    summary,
    generatedAt,
  };
}

async function readGeneratedNotesFiles() {
  try {
    const entries = await readdir(NOTES_DIR, { withFileTypes: true });
    const names = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .map((entry) => entry.name);
    const generated = [];
    for (const name of names) {
      try {
        const head = (await readFile(join(NOTES_DIR, name), "utf8")).slice(0, 120);
        if (head.includes(NOTES_MARKER)) generated.push(name);
      } catch {
        // A file that vanished between readdir and read can be ignored.
      }
    }
    return { names, generated };
  } catch {
    return { names: [], generated: [] };
  }
}

async function writeNotesVault(payload) {
  const vault = buildNotesVault(payload);
  await mkdir(NOTES_DIR, { recursive: true });

  const existing = await readGeneratedNotesFiles();
  const keep = new Set(vault.files.keys());
  for (const name of existing.generated) {
    if (!keep.has(name)) {
      try {
        await unlink(join(NOTES_DIR, name));
      } catch {
        // Stale file cleanup is best effort.
      }
    }
  }

  for (const [name, content] of vault.files) {
    await writeFile(join(NOTES_DIR, name), content, "utf8");
  }

  return {
    dir: NOTES_DIR,
    relative: NOTES_RELATIVE,
    files: Array.from(vault.files.keys()),
    count: vault.count,
    books: vault.books,
    summary: vault.summary,
    generatedAt: vault.generatedAt.toISOString(),
  };
}

let notesQueue = Promise.resolve();
function queueNotesTask(task) {
  const next = notesQueue.then(task, task);
  notesQueue = next.catch(() => {});
  return next;
}

async function runGit(args, timeout = 120000) {
  const token = randomUUID();
  const stdoutPath = join(tmpdir(), `shiye-git-${token}.out`);
  const stderrPath = join(tmpdir(), `shiye-git-${token}.err`);
  const stdoutFd = openSync(stdoutPath, "w");
  const stderrFd = openSync(stderrPath, "w");
  let exitCode = 0;

  try {
    exitCode = await new Promise((resolvePromise, rejectPromise) => {
      let child;
      try {
        child = spawn("git", ["-C", ROOT, ...args], {
          windowsHide: true,
          stdio: ["ignore", stdoutFd, stderrFd],
        });
      } catch (error) {
        rejectPromise(error);
        return;
      }
      const timer = setTimeout(() => {
        child.kill();
        rejectPromise(new Error("Git 命令超时。"));
      }, timeout);
      child.on("error", (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolvePromise(code ?? 1);
      });
    });
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }

  let stdout = "";
  let stderr = "";
  try {
    stdout = await readFile(stdoutPath, "utf8");
    stderr = await readFile(stderrPath, "utf8");
  } catch {
    // Output files are diagnostic only.
  }
  unlink(stdoutPath).catch(() => {});
  unlink(stderrPath).catch(() => {});

  if (exitCode !== 0) {
    const detail = String(stderr || stdout || "").trim();
    const message = detail.split(/\r?\n/).filter(Boolean).slice(-6).join("\n") || "Git 命令执行失败。";
    const error = new Error(message);
    error.exitCode = exitCode;
    throw error;
  }
  return stdout;
}

function githubWebUrl(remote) {
  const value = String(remote || "").trim();
  let match = value.match(/^git@github\.com:(.+?)(?:\.git)?$/i);
  if (match) return `https://github.com/${match[1].replace(/\.git$/i, "")}`;
  match = value.match(/^https?:\/\/github\.com\/(.+?)(?:\.git)?$/i);
  if (match) return `https://github.com/${match[1].replace(/\.git$/i, "")}`;
  match = value.match(/^ssh:\/\/git@github\.com\/(.+?)(?:\.git)?$/i);
  if (match) return `https://github.com/${match[1].replace(/\.git$/i, "")}`;
  return "";
}

async function notesGitInfo() {
  const info = {
    available: false,
    repo: false,
    branch: "",
    remote: "",
    webUrl: "",
    dirty: false,
    ahead: 0,
    lastSync: null,
    error: "",
  };
  try {
    const inside = (await runGit(["rev-parse", "--is-inside-work-tree"], 15000)).trim();
    info.available = inside === "true";
    info.repo = info.available;
  } catch (error) {
    info.error = error.message;
    return info;
  }
  try {
    info.branch = (await runGit(["rev-parse", "--abbrev-ref", "HEAD"], 15000)).trim();
  } catch {
    info.branch = "";
  }
  try {
    info.remote = (await runGit(["remote", "get-url", "origin"], 15000)).trim();
    info.webUrl = githubWebUrl(info.remote);
  } catch {
    info.remote = "";
  }
  try {
    info.dirty = Boolean((await runGit(["status", "--porcelain", "--", NOTES_RELATIVE], 20000)).trim());
  } catch {
    info.dirty = false;
  }
  try {
    const ahead = (await runGit(["rev-list", "--count", "HEAD", "--not", "--remotes", "--", NOTES_RELATIVE], 20000)).trim();
    info.ahead = Math.max(0, Number(ahead) || 0);
  } catch {
    info.ahead = 0;
  }
  try {
    info.lastSync = (await runGit(["log", "-1", "--format=%cI", "--", NOTES_RELATIVE], 20000)).trim() || null;
  } catch {
    info.lastSync = null;
  }
  return info;
}

async function notesStatus() {
  await mkdir(NOTES_DIR, { recursive: true });
  const { names, generated } = await readGeneratedNotesFiles();
  const info = await notesGitInfo();
  return {
    ok: true,
    dir: NOTES_DIR,
    relative: NOTES_RELATIVE,
    files: names,
    generatedFiles: generated.length,
    git: info,
  };
}

async function pushCurrentBranch() {
  let upstream = "";
  try {
    upstream = (await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], 15000)).trim();
  } catch {
    upstream = "";
  }
  if (upstream) await runGit(["push"], 180000);
  else await runGit(["push", "-u", "origin", "HEAD"], 180000);
}

async function syncNotesToGitHub(payload) {
  const written = await writeNotesVault(payload);
  const info = await notesGitInfo();
  if (!info.repo) {
    throw new ApiError(409, "notes 文件夹不在 Git 仓库里，暂时无法同步。");
  }

  await runGit(["add", "--", NOTES_RELATIVE]);
  const staged = (await runGit(["diff", "--cached", "--name-only", "--", NOTES_RELATIVE], 30000)).trim();
  let commit = "";
  let pushed = false;

  if (staged) {
    const message = `notes: 收进 ${written.count} 条摘录（${written.books} 本书）`;
    await runGit(["commit", "-m", message, "--", NOTES_RELATIVE]);
    commit = (await runGit(["rev-parse", "HEAD"], 15000)).trim();
    try {
      await pushCurrentBranch();
      pushed = true;
    } catch (error) {
      throw new ApiError(
        502,
        `摘录已经在本地提交（${commit.slice(0, 7)}），但推送到 GitHub 失败：${error.message}`,
      );
    }
  } else {
    let notesAhead = 0;
    try {
      notesAhead = Number((await runGit(["rev-list", "--count", "HEAD", "--not", "--remotes", "--", NOTES_RELATIVE], 30000)).trim()) || 0;
    } catch {
      notesAhead = 0;
    }
    if (notesAhead > 0) {
      try {
        await pushCurrentBranch();
        pushed = true;
      } catch (error) {
        throw new ApiError(502, `有一笔摘录提交还没有推送，这次推送失败了：${error.message}`);
      }
    }
  }

  const after = await notesGitInfo();
  return {
    ok: true,
    changed: Boolean(staged),
    pushed,
    commit,
    branch: after.branch,
    remote: after.remote,
    webUrl: after.webUrl,
    commitUrl: commit && after.webUrl ? `${after.webUrl}/commit/${commit}` : "",
    count: written.count,
    books: written.books,
    files: written.files,
    ahead: after.ahead,
    lastSync: after.lastSync,
  };
}

async function openNotesFolder() {
  await mkdir(NOTES_DIR, { recursive: true });
  const [command, args] = process.platform === "win32"
    ? ["explorer.exe", [NOTES_DIR]]
    : process.platform === "darwin"
      ? ["open", [NOTES_DIR]]
      : ["xdg-open", [NOTES_DIR]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
  } catch {
    // Opening the folder is a convenience; the folder can be opened by hand.
  }
}

function assertSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return;
  const allowed = [`http://${HOST}:${PORT}`, `http://localhost:${PORT}`];
  if (!allowed.includes(origin)) {
    throw new ApiError(403, "只接受来自拾页本机的请求。");
  }
}

async function handleNotesApi(request, response, url) {
  assertSameOrigin(request);

  if (url.pathname === "/api/notes/status") {
    if (request.method !== "GET") throw new ApiError(405, "仅支持 GET 请求。");
    sendJson(response, 200, await notesStatus());
    return;
  }

  if (request.method !== "POST") throw new ApiError(405, "仅支持 POST 请求。");

  if (url.pathname === "/api/notes/write") {
    const payload = await readJsonBody(request, NOTES_MAX_BODY);
    if (!payload || !Array.isArray(payload.highlights)) {
      throw new ApiError(400, "摘录数据格式不正确。");
    }
    const result = await queueNotesTask(() => writeNotesVault(payload));
    const git = await notesGitInfo();
    sendJson(response, 200, { ok: true, ...result, git });
    return;
  }

  if (url.pathname === "/api/notes/sync") {
    const payload = await readJsonBody(request, NOTES_MAX_BODY);
    if (!payload || !Array.isArray(payload.highlights)) {
      throw new ApiError(400, "摘录数据格式不正确。");
    }
    const result = await queueNotesTask(() => syncNotesToGitHub(payload));
    sendJson(response, 200, result);
    return;
  }

  if (url.pathname === "/api/notes/open") {
    await openNotesFolder();
    sendJson(response, 200, { ok: true, dir: NOTES_DIR });
    return;
  }

  sendJson(response, 404, { error: "接口不存在。" });
}

/* ---------- Static server ---------- */

const server = createServer(async (request, response) => {
  try {
    const requestUrl = new URL(request.url, APP_URL);
    if (requestUrl.pathname.startsWith("/api/")) {
      await handleApiRequest(request, response);
      return;
    }

    const pathname = decodeURIComponent(requestUrl.pathname);
    const requested = pathname === "/" ? "/index.html" : pathname;
    const filePath = resolve(ROOT, `.${requested}`);

    if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) {
      response.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Forbidden");
      return;
    }

    const data = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": MIME[extname(filePath).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(data);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
});

function openBrowser() {
  if (process.argv.includes("--no-open")) return;
  const command = process.platform === "win32"
    ? `start "" "${APP_URL}"`
    : process.platform === "darwin"
      ? `open "${APP_URL}"`
      : `xdg-open "${APP_URL}"`;
  exec(command, () => {});
}

server.on("error", async (error) => {
  if (error.code !== "EADDRINUSE") {
    console.error(error);
    process.exitCode = 1;
    return;
  }

  try {
    const response = await fetch(`${APP_URL}/`, { signal: AbortSignal.timeout(1600) });
    const html = await response.text();
    if (response.ok && html.includes("拾页")) {
      console.log(`\n  拾页已经在运行：${APP_URL}\n`);
      openBrowser();
      process.exit(0);
    }
  } catch {
    // Fall through to the helpful port message.
  }

  console.error(`\n端口 ${PORT} 已被占用。请关闭占用它的程序，或使用其他端口：`);
  console.error(`  set PORT=4174 && node server.mjs\n`);
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.log(`\n  拾页 · 阅读档案`);
  console.log(`  ${APP_URL}\n`);
  console.log(`  对照翻译与查词已就绪。数据保存在浏览器本地。`);
  console.log(`  关闭这个窗口即可停止服务。\n`);
  openBrowser();
});
