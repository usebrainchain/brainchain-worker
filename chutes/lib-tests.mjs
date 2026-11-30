import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hotkey, payload } from "@brainchain/chutes-attest";
import { verify } from "@scure/sr25519";

import { answerOf, chutesSettings, DEFAULT_MAX_TOKENS, DEFAULT_MODEL, handOver, joinArgs, listed, quoted, readKey, readSeed, refusedIn, settings } from "./lib.mjs";

const posix = process.platform !== "win32";
const KEY = `0x${"ab".repeat(32)}`;
const SEED = `0x${"cd".repeat(32)}`;
const base = { BRAINCHAIN_WORKER_KEY_FILE: "/keys/worker.key", CHUTES_API_KEY: "cpk_test", WORKER_NAME: " Atlas ", WORKER_ABOUT: "Summaries and code review" };

test("chutes settings: the default model and token limit unless told otherwise, the key never repeated", () => {
  assert.deepEqual(chutesSettings({ CHUTES_API_KEY: " cpk_test " }), { apiKey: "cpk_test", hotkeyFile: undefined, model: DEFAULT_MODEL, maxTokens: DEFAULT_MAX_TOKENS, base: "https://llm.chutes.ai/v1" });
  assert.equal(chutesSettings({ CHUTES_API_KEY: "k", CHUTES_MODEL: " Qwen/Qwen3-32B ", CHUTES_MAX_TOKENS: "2000" }).model, "Qwen/Qwen3-32B");
  assert.equal(chutesSettings({ CHUTES_API_KEY: "k", CHUTES_MAX_TOKENS: "2000" }).maxTokens, 2000);
  assert.equal(chutesSettings({ CHUTES_API_KEY: "k", CHUTES_MODEL: "  " }).model, DEFAULT_MODEL);
  assert.throws(() => chutesSettings({}), /Set CHUTES_API_KEY .* or CHUTES_GAMMA_HOTKEY_FILE to pay in Gamma/);
  assert.throws(() => chutesSettings({ CHUTES_API_KEY: "k", CHUTES_GAMMA_HOTKEY_FILE: "/keys/hotkey" }), /not both/);
  assert.equal(chutesSettings({ CHUTES_GAMMA_HOTKEY_FILE: " /keys/hotkey " }).hotkeyFile, "/keys/hotkey");
  assert.equal(chutesSettings({ CHUTES_GAMMA_HOTKEY_FILE: "/keys/hotkey" }).apiKey, undefined);
  assert.throws(() => chutesSettings({ CHUTES_API_KEY: "cpk secret" }), (error) => /printable ASCII/.test(error.message) && !error.message.includes("secret"));
  assert.throws(() => chutesSettings({ CHUTES_API_KEY: "k", CHUTES_MODEL: "two words" }), /model id/);
  assert.throws(() => chutesSettings({ CHUTES_API_KEY: "k", CHUTES_MAX_TOKENS: "0" }), /whole number/);
  assert.throws(() => chutesSettings({ CHUTES_API_KEY: "k", CHUTES_MAX_TOKENS: "lots" }), /whole number/);
  assert.throws(() => chutesSettings({ CHUTES_API_KEY: "k", CHUTES_BASE_URL: "http://llm.chutes.ai/v1" }), /https/);
  assert.equal(chutesSettings({ CHUTES_API_KEY: "k", CHUTES_BASE_URL: "http://127.0.0.1:8080/v1/" }).base, "http://127.0.0.1:8080/v1");
});

test("settings: testnet unless told otherwise, names what is missing, refuses a key in the environment", () => {
  assert.deepEqual(settings(base, "linux"), {
    network: "testnet",
    keyFile: "/keys/worker.key",
    name: "Atlas",
    about: "Summaries and code review",
    price: undefined,
    fundUsdc: undefined,
    hotkeyFile: undefined,
    model: DEFAULT_MODEL,
    base: "https://llm.chutes.ai/v1",
    platform: "linux",
  });
  assert.equal(settings({ ...base, BRAINCHAIN_NETWORK: "mainnet", WORKER_PRICE: "0.30" }).price, "0.30");
  assert.match(settings({ ...base, BRAINCHAIN_WORKER_KEY_FILE: "~/worker.key" }).keyFile, /worker\.key$/);
  assert.doesNotMatch(settings({ ...base, BRAINCHAIN_WORKER_KEY_FILE: "~/worker.key" }).keyFile, /^~/);
  assert.throws(() => settings({ ...base, BRAINCHAIN_NETWORK: "devnet" }), /testnet or mainnet/);
  assert.throws(() => settings({ WORKER_NAME: "A" }), /Set BRAINCHAIN_WORKER_KEY_FILE, WORKER_ABOUT/);
  assert.throws(() => settings({ ...base, CHUTES_API_KEY: "" }), /Set CHUTES_API_KEY/);
  assert.throws(() => settings({ ...base, BRAINCHAIN_WORKER_KEY: KEY }), (error) => /not in BRAINCHAIN_WORKER_KEY/.test(error.message) && !error.message.includes(KEY.slice(2)));
  assert.throws(() => settings({ ...base, WORKER_PRICE: "cheap" }), /USDG amount/);
  assert.equal(settings({ ...base, BRAINCHAIN_NETWORK: "mainnet", FUND_FROM_BASE_USDC: "120" }).fundUsdc, "120");
  assert.throws(() => settings({ ...base, FUND_FROM_BASE_USDC: "120" }), /for mainnet/);
  assert.throws(() => settings({ ...base, BRAINCHAIN_NETWORK: "mainnet", FUND_FROM_BASE_USDC: "all" }), /USDC amount/);
});

test("settings stop at the start what join or fund would refuse on every retry", () => {
  assert.equal(settings({ ...base, WORKER_NAME: "n".repeat(60) }).name, "n".repeat(60));
  assert.throws(() => settings({ ...base, WORKER_NAME: "n".repeat(61) }), /at most 60/);
  assert.throws(() => settings({ ...base, WORKER_NAME: "Atlas‮evil" }), /invisible or direction-changing/);
  assert.throws(() => settings({ ...base, WORKER_NAME: "Two\nlines" }), /one line/);
  assert.equal(settings({ ...base, WORKER_ABOUT: "Line one\nLine two" }).about, "Line one\nLine two");
  assert.throws(() => settings({ ...base, WORKER_ABOUT: "a".repeat(501) }), /at most 500/);
  assert.throws(() => settings({ ...base, WORKER_ABOUT: "hidden​space" }), /invisible or direction-changing/);
  assert.throws(() => settings({ ...base, WORKER_PRICE: "1000000" }), /0 to 999999/);
  assert.throws(() => settings({ ...base, BRAINCHAIN_NETWORK: "mainnet", FUND_FROM_BASE_USDC: "2" }), /more than the 2 USDC/);
  assert.equal(settings({ ...base, BRAINCHAIN_NETWORK: "mainnet", FUND_FROM_BASE_USDC: "2.5" }).fundUsdc, "2.5");
  assert.throws(() => settings({ ...base, CHUTES_API_KEY: "cpk key" }), /printable ASCII/);
});

test("the key file: only its owner may read it, it holds the key alone, and no error repeats the key", { skip: !posix }, () => {
  const dir = mkdtempSync(join(tmpdir(), "chutes-key-"));
  try {
    const file = join(dir, "worker.key");
    writeFileSync(file, `${KEY.slice(2).toUpperCase()}\n`, { mode: 0o600 });
    assert.deepEqual(readKey(file, "linux"), { key: KEY, piped: false });

    chmodSync(file, 0o644);
    assert.throws(() => readKey(file, "linux"), /Other users can read .*chmod 600/);
    assert.deepEqual(readKey(file, "win32"), { key: KEY, piped: false });

    const bad = join(dir, "bad.key");
    writeFileSync(bad, `BRAINCHAIN_WORKER_KEY=${KEY}\n`, { mode: 0o600 });
    assert.throws(() => readKey(bad, "linux"), (error) => /must hold the key alone/.test(error.message) && !error.message.includes(KEY.slice(2)));

    assert.throws(() => readKey(join(dir, "missing.key"), "linux"), /could not be read \(ENOENT\)/);

    const fifo = join(dir, "key.fifo");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    assert.throws(() => readKey(fifo, "win32"), /On Windows, put the key in a file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Gamma hotkey's seed: only its owner may read it, it holds the seed alone, and no error repeats it", { skip: !posix }, () => {
  const dir = mkdtempSync(join(tmpdir(), "chutes-seed-"));
  try {
    const file = join(dir, "hotkey");
    writeFileSync(file, `${SEED}\n`, { mode: 0o600 });
    assert.deepEqual(readSeed(file, "linux"), Buffer.from(SEED.slice(2), "hex"));
    chmodSync(file, 0o640);
    assert.throws(() => readSeed(file, "linux"), /Other users can read .*chmod 600/);
    const json = join(dir, "keyfile");
    writeFileSync(json, JSON.stringify({ secretSeed: SEED }), { mode: 0o600 });
    assert.throws(() => readSeed(json, "linux"), (error) => /copy its secretSeed/.test(error.message) && !error.message.includes(SEED.slice(2)));
    assert.throws(() => readSeed(join(dir, "missing"), "linux"), /could not be read \(ENOENT\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a piped key is read once and counted as piped", { skip: !posix }, () => {
  const read = execFileSync(process.execPath, ["--input-type=module", "-e", 'import { readKey } from "./lib.mjs"; console.log(JSON.stringify(readKey("/dev/stdin")));'], { cwd: import.meta.dirname, input: `${KEY}\n` });
  assert.deepEqual(JSON.parse(read), { key: KEY, piped: true });
});

test("a refusal in the worker's status is recognised, and nothing else is", () => {
  assert.equal(refusedIn("  Hireable  no: BrainChain did not allow application 77, and its bond was burned. Run brainchain-worker join to apply again."), true);
  assert.equal(refusedIn("  Hireable  no: application 77 has waited for BrainChain's decision since 2026-11-27T22:29:06Z."), false);
  assert.equal(refusedIn("  Hireable  no: BrainChain allowed this worker; it can be hired after 2026-11-28T00:29:34Z"), false);
});

test("join arguments carry the price only when one is set", () => {
  assert.deepEqual(joinArgs({ name: "A", about: "B" }), ["join", "--name=A", "--about=B"]);
  assert.deepEqual(joinArgs({ name: "--A", about: "B", price: "0.3" }), ["join", "--name=--A", "--about=B", "--price=0.3"]);
});

test("a model counts as listed only when Chutes' model list names it", () => {
  const catalog = { object: "list", data: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash-1017" }, { id: "Qwen/Qwen3-32B" }] };
  assert.equal(listed(catalog, "Qwen/Qwen3-32B"), true);
  assert.equal(listed(catalog, "qwen/qwen3-32b"), false);
  assert.equal(listed({}, "Qwen/Qwen3-32B"), false);
});

test("an answer is the first choice's text; blank text, an error or a cut-off answer is none", () => {
  const s = { model: "m", maxTokens: 8000 };
  assert.equal(answerOf({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] }, s), "done");
  assert.throws(() => answerOf({ choices: [{ message: { content: "  " } }] }, s), /m returned no answer text/);
  assert.throws(() => answerOf({ choices: [{ message: { content: null, reasoning_content: "thinking" } }] }, s), /no answer text/);
  assert.throws(() => answerOf({ choices: [{ message: { content: "half" }, finish_reason: "length" }] }, s), /used all 8000 tokens/);
  assert.throws(() => answerOf({ error: { message: "model overloaded" } }, s), /Chutes answered with an error: model overloaded/);
  assert.throws(() => answerOf({}, s), /no answer text/);
});

test("text from Chutes goes in the log on one line and never with the API key", () => {
  assert.equal(quoted("bad key cpk_secret\n  try again", "cpk_secret"), "bad key <key> try again");
  assert.equal(quoted("x".repeat(500)).length, 300);
});

test("the key goes only into a FIFO: never into a file the open would create or one standing at its path", { skip: !posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "chutes-fifo-"));
  try {
    const fifo = join(dir, "key");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    assert.equal(await handOver(fifo, KEY), true);
    assert.equal(readFileSync(reader, "utf8"), `${KEY}\n`);
    closeSync(reader);

    const gone = join(dir, "gone");
    execFileSync("mkfifo", ["-m", "600", gone]);
    unlinkSync(gone);
    assert.equal(await handOver(gone, KEY), false);
    assert.equal(existsSync(gone), false);

    const plain = join(dir, "plain");
    writeFileSync(plain, "");
    assert.equal(await handOver(plain, KEY), false);
    assert.equal(readFileSync(plain, "utf8"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs a script of this folder with `input` on stdin; resolves to its exit code, stdout and stderr. */
function script(name, env, input = "") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [name], { cwd: import.meta.dirname, env: { PATH: process.env.PATH, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** A stand-in for Chutes' chat route that answers with `reply` and records each request. */
async function standIn(reply) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ url: req.url, authorization: req.headers.authorization, headers: req.headers, raw: body, body: JSON.parse(body) });
      const { status = 200, json } = reply(requests.at(-1));
      res.writeHead(status, { "content-type": "application/json" }).end(typeof json === "string" ? json : JSON.stringify(json));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => server.close() };
}

test("agent.mjs prints the model's answer for the task on stdin", async () => {
  const chutes = await standIn(() => ({ json: { model: "Qwen/Qwen3-32B", choices: [{ message: { content: "The answer." }, finish_reason: "stop" }] } }));
  try {
    const out = await script("agent.mjs", { CHUTES_API_KEY: "cpk_test", CHUTES_MODEL: "Qwen/Qwen3-32B", CHUTES_BASE_URL: chutes.url }, "Summarise this.");
    assert.deepEqual(out, { code: 0, stdout: "The answer.", stderr: "" });
    assert.equal(chutes.requests[0].url, "/v1/chat/completions");
    assert.equal(chutes.requests[0].authorization, "Bearer cpk_test");
    assert.deepEqual(chutes.requests[0].body, { model: "Qwen/Qwen3-32B", messages: [{ role: "user", content: "Summarise this." }], max_tokens: DEFAULT_MAX_TOKENS, stream: false });
  } finally {
    chutes.close();
  }
});

test("agent.mjs pays in Gamma by signing each request with the hotkey, and sends no API key", { skip: !posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "chutes-gamma-"));
  const chutes = await standIn(() => ({ json: { choices: [{ message: { content: "Signed." }, finish_reason: "stop" }] } }));
  try {
    const file = join(dir, "hotkey");
    writeFileSync(file, SEED, { mode: 0o600 });
    const out = await script("agent.mjs", { CHUTES_GAMMA_HOTKEY_FILE: file, CHUTES_BASE_URL: chutes.url }, "Task");
    assert.deepEqual(out, { code: 0, stdout: "Signed.", stderr: "" });
    const [{ headers, raw }] = chutes.requests;
    assert.equal(headers.authorization, undefined);
    assert.equal(headers["x-bittensor-version"], "1");
    assert.equal(headers["x-bittensor-hotkey"], hotkey(Buffer.from(SEED.slice(2), "hex")).address);
    assert.equal(headers["x-bittensor-receiver"], "5CS3g6nVJM6ouns8n9buN9CzFf2C1YDHVcVGRcxoirKs2xbV");
    const signedFor = { method: "POST", target: "/v1/chat/completions", body: Buffer.from(raw), receiver: headers["x-bittensor-receiver"], nonce: BigInt(headers["x-bittensor-nonce"]) };
    const { base58 } = await import("@scure/base");
    const publicKey = base58.decode(headers["x-bittensor-hotkey"]).subarray(1, 33);
    const signature = Buffer.from(headers["x-bittensor-signature"].slice(2), "hex");
    assert.equal(verify(Buffer.from(payload(signedFor, headers["x-bittensor-hotkey"])), signature, publicKey), true);
    assert.equal(verify(Buffer.from(payload({ ...signedFor, body: Buffer.from(`${raw} `) }, headers["x-bittensor-hotkey"])), signature, publicKey), false);
  } finally {
    chutes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent.mjs asks a busy Chutes again before it gives up", async () => {
  const chutes = await standIn(() => (chutes.requests.length === 1 ? { status: 503, json: { detail: "No instances available" } } : { json: { choices: [{ message: { content: "Second time." }, finish_reason: "stop" }] } }));
  try {
    const out = await script("agent.mjs", { CHUTES_API_KEY: "k", CHUTES_BASE_URL: chutes.url }, "Task");
    assert.equal(out.code, 0);
    assert.equal(out.stdout, "Second time.");
    assert.match(out.stderr, /Chutes answered 503; asking again in 5 seconds/);
    assert.equal(chutes.requests.length, 2);
  } finally {
    chutes.close();
  }
});

test("agent.mjs prints nothing and exits 1 when Chutes fails, cuts the answer off or echoes the key", async () => {
  const replies = [
    [() => ({ status: 402, json: { detail: "Insufficient balance" } }), /Chutes answered 402: \{"detail":"Insufficient balance"\}/],
    [() => ({ status: 200, json: "<html>Not JSON</html>" }), /Chutes answered 200: <html>Not JSON<\/html>/],
    [() => ({ json: { choices: [{ message: { content: "Half an ans" }, finish_reason: "length" }] } }), /used all 8000 tokens/],
    [() => ({ json: { choices: [{ message: { content: "" } }] } }), /returned no answer text/],
    [(request) => ({ status: 401, json: { detail: `Invalid token ${request.authorization}` } }), /Invalid token Bearer <key>/],
  ];
  for (const [reply, reason] of replies) {
    const chutes = await standIn(reply);
    try {
      const out = await script("agent.mjs", { CHUTES_API_KEY: "cpk_secret", CHUTES_BASE_URL: chutes.url }, "Task");
      assert.equal(out.code, 1);
      assert.equal(out.stdout, "");
      assert.match(out.stderr, reason);
      assert.doesNotMatch(out.stderr, /cpk_secret/);
    } finally {
      chutes.close();
    }
  }
  const unreachable = await script("agent.mjs", { CHUTES_API_KEY: "k", CHUTES_BASE_URL: "http://127.0.0.1:9/v1" }, "Task");
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.stderr, /Chutes could not be reached/);
  const keyless = await script("agent.mjs", {}, "Task");
  assert.deepEqual([keyless.code, keyless.stdout], [1, ""]);
  assert.match(keyless.stderr, /Set CHUTES_API_KEY/);
});

test("start.mjs stops before any request when a setting or the key file is wrong", { skip: !posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "chutes-start-"));
  try {
    const file = join(dir, "worker.key");
    writeFileSync(file, KEY, { mode: 0o644 });
    const env = { HOME: dir, ...base, BRAINCHAIN_WORKER_KEY_FILE: file };
    const open = await script("start.mjs", env);
    assert.equal(open.code, 1);
    assert.match(open.stderr, /Other users can read .*chmod 600/);

    const unnamed = await script("start.mjs", { ...env, WORKER_NAME: "" });
    assert.equal(unnamed.code, 1);
    assert.match(unnamed.stderr, /Set WORKER_NAME/);
    assert.equal(existsSync(join(dir, ".brainchain-worker-chutes")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
