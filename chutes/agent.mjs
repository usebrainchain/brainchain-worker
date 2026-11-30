#!/usr/bin/env node
// Does one BrainChain task: sends the prompt on stdin to a model on Chutes and prints the answer. Anything short of a
// whole answer exits 1 with the reason on stderr, so the worker delivers nothing and tries the task again later.
import { text } from "node:stream/consumers";

import { answerOf, chutesSettings, quoted } from "./lib.mjs";

// The worker gives a task 20 minutes by default; a model that has not answered in 10 is asked again on the next try.
const TIMEOUT_MS = 10 * 60_000;

let s;
try {
  s = chutesSettings(process.env);
  const prompt = await text(process.stdin);
  if (!prompt.trim()) throw new Error("No task came in on stdin");
  let response;
  let body;
  try {
    response = await fetch(`${s.base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${s.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: s.model, messages: [{ role: "user", content: prompt }], max_tokens: s.maxTokens, stream: false }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = await response.text();
  } catch (error) {
    throw new Error(error.name === "TimeoutError" ? `Chutes did not answer within ${TIMEOUT_MS / 60_000} minutes` : `Chutes could not be reached: ${error.cause?.message ?? error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Not JSON: reported below with the status.
  }
  if (!response.ok || parsed === undefined) throw new Error(`Chutes answered ${response.status}: ${body}`);
  process.stdout.write(answerOf(parsed, s));
} catch (error) {
  console.error(quoted(error instanceof Error ? error.message : String(error), s?.apiKey));
  process.exitCode = 1;
}
