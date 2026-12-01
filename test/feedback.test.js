"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fb = require("../lib/feedback");

const LOG = `[2026-11-01T00:00:00.000Z] [SteamBot] Login failed: RateLimitExceeded
        [2026-11-01T00:00:01.000Z] [group incoming] {"sender":"Alice","text":"my secret message"}
        [2026-11-01T00:00:02.000Z] [dm sent] dm:76561198000000001 hello Bob
second line of a private reply
        [2026-11-01T00:00:03.000Z] [auto error] TypeError: boom
    at reply (/home/someone/bot.js:1:2)
smuggled private line
        [2026-11-01T00:00:04.000Z] [ollama] here is an answer somebody asked for
        [2026-11-01T00:00:05.000Z] [ollama] could not unload llama3.2 - timeout
        [2026-11-01T00:00:06.000Z] [vision] image message: {"raw":"private pic"}
        [2026-11-01T00:00:07.000Z] [brand new tag] unknown content
        `;

test("log filter keeps program errors and drops conversations and unknown entries", () => {
  const out = fb.filterLog(LOG);
  for (const keep of ["RateLimitExceeded", "TypeError: boom", "at reply", "could not unload"]) assert.ok(out.includes(keep), keep);
  for (const drop of ["secret message", "Alice", "hello Bob", "private", "somebody asked", "unknown content"]) assert.ok(!out.includes(drop), drop);
});

test("stderr filter keeps stack traces only", () => {
  const out = fb.filterStderr("TypeError: x\n    at a (b.js:1:1)\nsome chat line\n[group incoming] hi\n");
  assert.match(out, /TypeError: x\n\s+at a/);
  assert.doesNotMatch(out, /chat line|incoming/);
});

test("redaction removes logins, ids, addresses and tokens", () => {
  const cfg = { "Steam account name": "botlogin", "Steam password": "hunter22", "Ollama URL": "http://my-nas.lan:11434" };
  const raw = `botlogin hunter22 my-nas.lan 76561198000000001 [U:1:123] dm:76561198000000001 group:12:34 me@example.com 10.1.2.3 127.0.0.1 ghp_${"a".repeat(36)} eyJhbGciOiJI.abc.def https://x.com/a?b=1 /home/zed/f C:\\Users\\zed\\f token=abcdef`;
  const out = fb.redact(raw, fb.secretsFrom(cfg), { home: "/home/zed", user: "zed" });
  for (const leak of ["botlogin", "hunter22", "my-nas", "7656", "U:1", "group:12", "me@example", "10.1.2.3", "ghp_", "eyJ", "b=1", "zed", "abcdef"]) assert.ok(!out.includes(leak), `${leak} in ${out}`);
  assert.ok(out.includes("127.0.0.1"));
});

test("the attachable setting lists never include logins, names or addresses", () => {
  for (const k of [...fb.MODEL_KEYS, ...fb.SETTING_KEYS]) assert.doesNotMatch(k, /password|account|guard code|bot name|aliases|url|source/i);
});

test("body only holds chosen sections, fences logs safely and stays under GitHub's limit", () => {
  const body = fb.buildBody("hi", { app: "v", logs: "a ``` b" }, ["logs"]);
  assert.ok(body.includes("````text"));
  assert.ok(!body.includes("App version"));
  assert.ok(fb.buildBody("m".repeat(50000), { logs: "x\n".repeat(90000) }, ["logs"]).length < 65536);
});

test("application logs are ticked by default", () => {
  assert.equal(fb.SECTIONS.find((s) => s.key === "logs").on, true);
  assert.equal(fb.issueTitle("Nope", " a\n b "), "[Bug] a b");
});

test("issue links fit, even with emoji and broken surrogates", () => {
  const long = fb.issueUrl("t", "\u{1F408}".repeat(4000) + "\uD800");
  assert.ok(long.shortened && long.url.length <= fb.MAX_URL);
  assert.equal(fb.issueUrl("t", "short \u{1F408} \uD800").shortened, false);
});

test("createIssue posts as the user and explains failures", async () => {
  let seen;
  const url = await fb.createIssue("tok", "t", "b", async (u, o) => { seen = { u, o }; return { status: 201, json: async () => ({ html_url: "https://github.com/i/1" }) }; });
  assert.equal(url, "https://github.com/i/1");
  assert.ok(seen.u.endsWith(`${fb.FEEDBACK_REPO}/issues`));
  assert.deepEqual(JSON.parse(seen.o.body), { title: "t", body: "b" });
  await assert.rejects(fb.createIssue("tok", "t", "b", async () => ({ status: 410 })), /turned off/);
});

test("device sign-in waits, honours slow_down, and stops on denial or cancel", async () => {
  const replies = [{ error: "authorization_pending" }, { error: "slow_down", interval: 9 }, { access_token: "T" }];
  const waits = [];
  const opts = { fetchFn: async () => ({ json: async () => replies.shift() }), sleep: async (ms) => waits.push(ms) };
  assert.equal(await fb.deviceWait({ interval: 5, expires_in: 900 }, () => false, opts), "T");
  assert.deepEqual(waits, [5000, 5000, 9000]);
  await assert.rejects(fb.deviceWait({}, () => false, { ...opts, fetchFn: async () => ({ json: async () => ({ error: "access_denied" }) }) }), /declined/);
  assert.equal(await fb.deviceWait({}, () => true, opts), "");
});
