"use strict";
// Feedback reports: what goes in them, scrubbing, and filing them as GitHub issues.
//
// Issues are public and the console log holds other people's conversations, so the log is filtered by an
// allow-list of entry types (anything unknown is dropped) and everything attached goes through redact().
// No token ships with the app: issues are filed as the person reporting (gh CLI login or a one-time GitHub
// sign-in), otherwise the browser opens a pre-filled issue.

const os = require("os");

const FEEDBACK_REPO = "HakaiNoNeko/Steam-LLM-Large-Language-Model-AI-Group-Chat-ChatBot-Framework";
// Client ID (public, not a secret) of a GitHub App with "Issues: write", device flow enabled and installed on
// FEEDBACK_REPO. Empty = only gh and the browser are offered.
const CLIENT_ID = "";

const KINDS = ["Bug", "Suggestion", "Question"];
const SECTIONS = [
  { key: "app", label: "App version", on: true },
  { key: "logs", label: "Application logs (no chat messages)", on: true },
  { key: "system", label: "System specs and OS", on: true },
  { key: "models", label: "Models in use", on: true },
  { key: "settings", label: "Bot settings", on: false },
  { key: "installed", label: "All installed Ollama models", on: false },
];
const MODEL_KEYS = ["Reply model", "Timing model", "Fast reply model", "Fast timing model", "Memory model", "Safety model", "Vision model", "Thinking", "Context size", "Model memory limit", "Low memory guard", "Keep model loaded"];
// Only settings that cannot hold names, logins or addresses.
const SETTING_KEYS = ["Vision", "Max images per message", "Allow any image host", "Memory", "Friendships", "Memory AI", "Friendship AI", "Steam actions", "Reactions", "Me actions", "Mentions", "Spoilers", "Store links", "Emoticons", "Typing indicator", "Auto join groups", "Friend requests", "Default group mode", "Default DM mode", "Startup mode", "Smart reply minimum confidence", "Manual reply delays", "Reply delay per word ms", "Max reply delay ms", "Reply cooldown ms", "Max reply characters", "Max reply sentences", "Fast mode", "Performance mode", "Reconnect watchdog minutes", "Unload models on exit", "Reply timeout seconds", "Utility timeout seconds"];

const MAX_LOG = 30000;
const MAX_BODY = 60000; // GitHub's limit is 65536
const MAX_URL = 7500; // GitHub answers 414 to much longer links

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/* ---------- scrubbing ---------- */
const PATTERNS = [
  [/\b(?:gh[pousr]_|github_pat_|sk-|hf_|xox[abp]-)[\w-]{10,}/g, "[token]"],
  [/\beyJ[\w-]{8,}\.[\w-]+\.[\w-]*/g, "[token]"], // Steam refresh tokens are JWTs
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, "$1 [token]"],
  [/\b(password|passwd|api[_-]?key|token|secret|authorization)("?\s*[=:]\s*"?)[^\s"',;&]+/gi, "$1$2[removed]"],
  [/\b(https?:\/\/)(?:[^\s/@]+@)?([^\s/"'<>?#]+)[/?#][^\s"'<>)]*/g, "$1$2/[...]"],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]"],
  [/\b7656119\d{10}\b/g, "[steamid]"],
  [/\[[A-Za-z]:1:\d+(?::\d+)?\]|\bSTEAM_\d:\d:\d+/g, "[steamid]"],
  [/\b(dm|group):[\w:.-]*\d[\w:.-]*/g, "$1:[id]"],
  [/\b(?!127\.0\.0\.1\b|0\.0\.0\.0\b)(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g, "[ip]"],
  [/\b([a-z]:\\+users\\+)[^\\\s"']+/gi, "$1[user]"],
  [/(\/(?:home|Users)\/)[^/\s"']+/g, "$1[user]"],
];

function redact(text, literal = [], { home = os.homedir(), user = safeUser() } = {}) {
  let out = String(text);
  for (const s of [...new Set(literal.map((v) => String(v || "").trim()).filter((v) => v.length >= 3))].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRe(s), "gi"), "[removed]");
  }
  if (home.length > 3) out = out.split(home).join("~").split(home.replace(/\\/g, "\\\\")).join("~");
  for (const [re, sub] of PATTERNS) out = out.replace(re, sub);
  if (user.length >= 3 && !/^(root|user|admin)$/i.test(user)) out = out.replace(new RegExp(`\\b${escapeRe(user)}\\b`, "gi"), "[user]");
  return out;
}
function safeUser() { try { return os.userInfo().username; } catch { return ""; } }

// Literal strings from config.txt (and the machine) that must never appear in a report.
function secretsFrom(cfg) {
  const list = ["Steam account name", "Steam password", "Steam Guard code"].map((k) => cfg[k]);
  try {
    const host = new URL(cfg["Ollama URL"]).hostname;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) list.push(host);
  } catch {}
  list.push(os.hostname());
  return list.filter(Boolean);
}

/* ---------- log filtering ---------- */
// Entry types whose text comes from the program, not from people. "[x] failed"-style lines keep errors only.
const ALLOW = [
  /^\[config\]/, /^\[system prompt\]/, /^\[logs\]/, /^\[async file/, /^\[update\]/, /^\[GUI\]/, /^\[shutdown\]/, /^\[watchdog\]/,
  /^\[memory\] (loaded|failed|save failed|load failed)/,
  /^\[steam memory\] (database load failed|backup failed|save failed|paused|background analysis)/,
  /^\[ollama\] (could not|model |low memory|unloaded )/, /^\[ollama\] \S+ used [\d.]+ ?GB/,
  /^\[vision\] (failed|skipped image)/,
  /^\[actions\] (could not|colon form|reaction handler failed|cannot listen)/, /^\[action\] (reaction|\/\w+) failed/,
  /^\[names\] (client|getPersonas)/,
  /^\[SteamBot\]/, /^\[group\] /,
  /^\[(unhandledRejection|uncaughtException|console fatal|console error)\]/,
  /^\[(global queue|auto|dm|group|command|slash command) error\]/,
];
const STAMP = /^\s*\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\] ?(.*)$/;
const STACK = /^\s*at\s|^\s*[\w.]*Error\b|^\s*Node\.js v/;

// Keeps allowed entries: the first line, plus only the stack-trace lines that follow it (a continuation line of any
// other kind could be someone's multi-line message).
function filterLog(text) {
  const out = [];
  let keep = false;
  for (const line of String(text).split(/\r?\n/)) {
    const m = STAMP.exec(line);
    if (m) {
      keep = ALLOW.some((re) => re.test(m[2]));
      if (keep) out.push(`${m[1]} ${m[2].slice(0, 500)}`);
    } else if (keep && STACK.test(line)) {
      out.push(line.trimEnd().slice(0, 500));
    }
  }
  return out.join("\n");
}

// stderr has no timestamps and mixes in console.warn lines, so only tagged allowed lines and stack traces are kept.
function filterStderr(text) {
  return String(text).split(/\r?\n/).filter((l) => ALLOW.some((re) => re.test(l)) || /^\s+at\s|^\s*Node\.js v|^(\w*Error|Error \[\w+\]): /.test(l)).map((l) => l.slice(0, 500)).join("\n");
}

function tail(text, limit) {
  if (text.length <= limit) return text;
  const cut = text.slice(-limit);
  return "(earlier lines left out)\n" + cut.slice(cut.indexOf("\n") + 1);
}

/* ---------- the report ---------- */
const list = (rows) => rows.filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `- ${k}: ${v}`).join("\n");
const pick = (cfg, keys) => list(keys.map((k) => [k, cfg[k]]));

function fence(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((m) => m.length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}text\n${text}\n${ticks}`;
}

function buildBody(message, sections, chosen) {
  const on = new Set(chosen);
  const parts = [String(message || "").trim().slice(0, 20000)];
  const info = SECTIONS.filter((s) => s.key !== "logs" && on.has(s.key) && sections[s.key]).map((s) => `**${s.label}**\n${sections[s.key]}`);
  if (info.length) parts.push("---\n\n" + info.join("\n\n"));
  if (on.has("logs") && sections.logs) {
    const room = Math.max(1000, Math.min(MAX_LOG, MAX_BODY - parts.join("").length - 200));
    parts.push("<details><summary>Application logs</summary>\n\n" + fence(tail(sections.logs, room)) + "\n\n</details>");
  }
  parts.push("<sub>Sent from the app's feedback window.</sub>");
  return parts.filter(Boolean).join("\n\n").slice(0, MAX_BODY + 2000);
}

function issueTitle(kind, title) {
  return `[${KINDS.includes(kind) ? kind : KINDS[0]}] ${String(title || "").replace(/\s+/g, " ").trim()}`.slice(0, 200);
}

// { url, shortened }: shortened means the body did not fit in a link.
function issueUrl(title, body) {
  const make = (b) => `https://github.com/${FEEDBACK_REPO}/issues/new?title=${encodeURIComponent(title.toWellFormed?.() ?? title)}&body=${encodeURIComponent(b)}`;
  const whole = [...body]; // code points, so a cut never splits a surrogate pair
  const safe = (n) => whole.slice(0, n).join("").replace(/[\uD800-\uDFFF](?![\uDC00-\uDFFF])/g, (c, i, s) => (c >= "\uDC00" && /[\uD800-\uDBFF]/.test(s[i - 1] || "") ? c : "\uFFFD"));
  const full = make(safe(whole.length));
  if (full.length <= MAX_URL) return { url: full, shortened: false };
  const note = "\n\n(The full report is on your clipboard: select everything here and paste over it.)";
  let lo = 0, hi = whole.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (make(safe(mid) + note).length <= MAX_URL) lo = mid; else hi = mid - 1;
  }
  return { url: make(safe(lo) + note), shortened: true };
}

/* ---------- GitHub ---------- */
const headers = (token) => ({ Accept: "application/vnd.github+json", "User-Agent": "steam-llm-chatbot", "X-GitHub-Api-Version": "2022-11-28", Authorization: `Bearer ${token}` });

async function whoami(token, fetchFn = fetch) {
  try {
    const res = await fetchFn("https://api.github.com/user", { headers: headers(token), signal: AbortSignal.timeout(10000) });
    return res.ok ? (await res.json()).login || "" : "";
  } catch { return ""; }
}

const WHY = {
  401: "The GitHub sign-in is no longer valid.", 403: "GitHub refused the report (permission or rate limit).",
  404: "This sign-in isn't allowed to file issues on the project.", 410: "Issues are turned off for the project.",
  422: "GitHub rejected the report's contents.", 429: "GitHub is rate limiting; try again in a few minutes.",
};
async function createIssue(token, title, body, fetchFn = fetch) {
  let res;
  try {
    res = await fetchFn(`https://api.github.com/repos/${FEEDBACK_REPO}/issues`, {
      method: "POST", headers: { ...headers(token), "Content-Type": "application/json" }, body: JSON.stringify({ title, body }), signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    throw new Error(err.name === "TimeoutError"
      ? "GitHub didn't answer in time. The report may have gone through, so check the project's issues before sending it again."
      : "Couldn't reach GitHub.");
  }
  if (res.status === 201) return (await res.json()).html_url;
  throw new Error(WHY[res.status] || `GitHub answered with an error (${res.status}).`);
}

const post = async (url, data, fetchFn) => (await fetchFn(url, {
  method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(data), signal: AbortSignal.timeout(15000),
})).json();

async function deviceStart(fetchFn = fetch) {
  const data = await post("https://github.com/login/device/code", { client_id: CLIENT_ID }, fetchFn);
  if (!data.device_code) throw new Error(data.error_description || "Couldn't start the GitHub sign-in.");
  return data;
}

// Polls until the person approves in the browser; resolves to the token ("" if cancelled).
async function deviceWait(start, cancelled = () => false, { fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let wait = Number(start.interval) || 5;
  let left = Number(start.expires_in) || 900;
  while (left > 0) {
    await sleep(wait * 1000);
    left -= wait;
    if (cancelled()) return "";
    let data;
    try {
      data = await post("https://github.com/login/oauth/access_token", { client_id: CLIENT_ID, device_code: start.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }, fetchFn);
    } catch { continue; }
    if (cancelled()) return "";
    if (data.access_token) return data.access_token;
    if (data.error === "slow_down") wait = Number(data.interval) || wait + 5;
    else if (data.error !== "authorization_pending") throw new Error(data.error === "access_denied" ? "The GitHub sign-in was declined." : data.error_description || "The GitHub sign-in failed.");
  }
  throw new Error("The GitHub sign-in expired.");
}

module.exports = { FEEDBACK_REPO, CLIENT_ID, KINDS, SECTIONS, MODEL_KEYS, SETTING_KEYS, MAX_LOG, MAX_URL, redact, secretsFrom, filterLog, filterStderr, tail, list, pick, buildBody, issueTitle, issueUrl, whoami, createIssue, deviceStart, deviceWait };
