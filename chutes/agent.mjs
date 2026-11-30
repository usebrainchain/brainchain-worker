#!/usr/bin/env node
// Does one BrainChain task: sends the prompt on stdin to a model on Chutes and prints the answer. Anything short of a
// whole answer exits 1 with the reason on stderr, so the worker delivers nothing and tries the task again later.
import { randomInt } from "node:crypto";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

import { answerOf, chutesSettings, quoted, readSeed } from "./lib.mjs";

// The worker gives a task 20 minutes by default. Within 15, a busy or briefly unreachable Chutes is asked twice more.
const BUDGET_MS = 15 * 60_000;
const ATTEMPT_MS = 10 * 60_000;
const WAITS_MS = [5_000, 20_000];
const BUSY = new Set([429, 502, 503, 504]);

/** What authorizes one request: the API key, or a btauth/1 signature by the Gamma hotkey, new for every attempt. */
async function authorization(s, url, body) {
  if (s.apiKey) return { authorization: `Bearer ${s.apiKey}` };
  const { CHUTES_SERVICE_HOTKEY, hotkey, signed } = await import("@brainchain/chutes-attest");
  // Nanoseconds, as btauth/1 counts them; the random part keeps two tasks signing in one millisecond apart.
  const nonce = BigInt(Date.now()) * 1_000_000n + BigInt(randomInt(1_000_000));
  return signed(hotkey(readSeed(s.hotkeyFile)), { method: "POST", target: new URL(url).pathname, body, receiver: CHUTES_SERVICE_HOTKEY, nonce });
}

/** One request to Chutes: its status and body, or `unreachable` when no answer came. */
async function ask(s, url, body, ms) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(await authorization(s, url, body)) },
      body,
      signal: AbortSignal.timeout(ms),
    });
    return { status: response.status, text: await response.text() };
  } catch (error) {
    if (error.name === "TimeoutError") throw new Error(`Chutes did not answer within ${Math.round(ms / 60_000)} minutes`);
    return { unreachable: `Chutes could not be reached: ${error.cause?.message ?? error.message}` };
  }
}

let s;
try {
  s = chutesSettings(process.env);
  const prompt = await text(process.stdin);
  if (!prompt.trim()) throw new Error("No task came in on stdin");
  const url = `${s.base}/chat/completions`;
  const body = Buffer.from(JSON.stringify({ model: s.model, messages: [{ role: "user", content: prompt }], max_tokens: s.maxTokens, stream: false }));
  const deadline = Date.now() + BUDGET_MS;
  let reply;
  for (let attempt = 0; ; attempt += 1) {
    reply = await ask(s, url, body, Math.min(ATTEMPT_MS, deadline - Date.now()));
    const busy = reply.unreachable ?? (BUSY.has(reply.status) ? `Chutes answered ${reply.status}` : undefined);
    const wait = WAITS_MS[attempt];
    if (!busy || wait === undefined || Date.now() + wait + 60_000 > deadline) break;
    console.error(`${quoted(busy, s.apiKey)}; asking again in ${wait / 1000} seconds`);
    await sleep(wait);
  }
  if (reply.unreachable) throw new Error(reply.unreachable);
  let parsed;
  try {
    parsed = JSON.parse(reply.text);
  } catch {
    // Not JSON: reported below with the status.
  }
  if (reply.status === 401 && s.hotkeyFile) throw new Error(`Chutes refused the signature (401): ${reply.text}. Check that this machine's clock is right`);
  if (reply.status < 200 || reply.status > 299 || parsed === undefined) throw new Error(`Chutes answered ${reply.status}: ${reply.text}`);
  process.stdout.write(answerOf(parsed, s));
} catch (error) {
  console.error(quoted(error instanceof Error ? error.message : String(error), s?.apiKey));
  process.exitCode = 1;
}
