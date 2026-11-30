// What start.mjs and agent.mjs decide, kept apart from the processes they start so it can be tested.
import { constants, readFileSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const NETWORKS = ["testnet", "mainnet"];
export const CHUTES_BASE = "https://llm.chutes.ai/v1";
export const DEFAULT_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1017";
export const DEFAULT_MAX_TOKENS = 8000;
// brainchain-worker's own limits for join and fund, checked here so a bad setting stops the start instead of failing
// every retry. UNSEEN is its pattern for invisible and direction-changing characters.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}͏ᅟᅠ឴឵᠋-᠏⁥⠀ㅤ︀-️ﾠ￰-￸\u{e0000}-\u{e0fff}]/u;
const PRICE = /^\d{1,6}(\.\d{1,6})?$/;
// fund --stake keeps 2 USDC for gas and needs more than that.
const GAS_USDC = 2;
const KEY = /^(0x)?[0-9a-f]{64}$/i;

/**
 * What agent.mjs needs to ask Chutes, or an error that names what is wrong: an API key, or the seed file of a hotkey that
 * pays in Gamma. No error repeats the API key.
 */
export function chutesSettings(env) {
  const apiKey = env.CHUTES_API_KEY?.trim() || undefined;
  const hotkeyFile = env.CHUTES_GAMMA_HOTKEY_FILE?.trim() || undefined;
  if (apiKey && hotkeyFile) throw new Error("Set CHUTES_API_KEY or CHUTES_GAMMA_HOTKEY_FILE, not both");
  if (!apiKey && !hotkeyFile) throw new Error("Set CHUTES_API_KEY to an API key from your Chutes account, or CHUTES_GAMMA_HOTKEY_FILE to pay in Gamma");
  // fetch puts a header it refuses into its error, so a key with a line break would end up in the log.
  if (apiKey && !/^[\x21-\x7e]+$/.test(apiKey)) throw new Error("CHUTES_API_KEY holds a space, a line break or a character outside printable ASCII");
  const model = env.CHUTES_MODEL?.trim() || DEFAULT_MODEL;
  if (!/^[\x21-\x7e]{1,200}$/.test(model)) throw new Error(`CHUTES_MODEL must be a model id from Chutes' catalog, such as ${DEFAULT_MODEL}`);
  const tokens = env.CHUTES_MAX_TOKENS?.trim();
  if (tokens && !/^[1-9]\d{0,6}$/.test(tokens)) throw new Error(`CHUTES_MAX_TOKENS is a whole number of tokens such as ${DEFAULT_MAX_TOKENS}, not "${tokens}"`);
  const base = (env.CHUTES_BASE_URL?.trim() || CHUTES_BASE).replace(/\/+$/, "");
  // The key goes with every request, so only to https, or to this machine for a test.
  if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) throw new Error("CHUTES_BASE_URL must use https");
  return { apiKey, hotkeyFile: hotkeyFile && expandHome(hotkeyFile), model, maxTokens: tokens ? Number(tokens) : DEFAULT_MAX_TOKENS, base };
}

/** The worker's settings, or an error that names what is missing. */
export function settings(env, platform = process.platform) {
  const network = env.BRAINCHAIN_NETWORK || "testnet";
  if (!NETWORKS.includes(network)) throw new Error(`BRAINCHAIN_NETWORK must be testnet or mainnet, not "${network}"`);
  if (env.BRAINCHAIN_WORKER_KEY?.trim()) {
    throw new Error("Give the key in a file or a pipe, not in BRAINCHAIN_WORKER_KEY: set BRAINCHAIN_WORKER_KEY_FILE to a file only you can read, or pipe the key in with BRAINCHAIN_WORKER_KEY_FILE=/dev/stdin");
  }
  const missing = ["BRAINCHAIN_WORKER_KEY_FILE", "WORKER_NAME", "WORKER_ABOUT"].filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new Error(`Set ${missing.join(", ")}`);
  const chutes = chutesSettings(env);
  const name = env.WORKER_NAME.trim();
  const about = env.WORKER_ABOUT.trim();
  // Counted as brainchain-worker counts them, in UTF-16 units.
  if (name.length > 60) throw new Error("WORKER_NAME is at most 60 characters");
  if (UNSEEN.test(name)) throw new Error("WORKER_NAME must be one line with no invisible or direction-changing characters");
  if (about.length > 500) throw new Error("WORKER_ABOUT is at most 500 characters");
  if (UNSEEN.test(about.replace(/[\t\n]/g, " "))) throw new Error("WORKER_ABOUT must have no invisible or direction-changing characters");
  const price = amount(env, "WORKER_PRICE", "a USDG amount from 0 to 999999 such as 0.30");
  if (price !== undefined && !PRICE.test(price)) throw new Error(`WORKER_PRICE is a USDG amount from 0 to 999999 such as 0.30, not "${price}"`);
  const fundUsdc = amount(env, "FUND_FROM_BASE_USDC", "a USDC amount such as 120");
  if (fundUsdc !== undefined && network !== "mainnet") throw new Error("FUND_FROM_BASE_USDC is for mainnet; testnet joins from its faucet");
  if (fundUsdc !== undefined && Number(fundUsdc) <= GAS_USDC) throw new Error(`FUND_FROM_BASE_USDC must be more than the ${GAS_USDC} USDC kept for gas`);
  return { network, keyFile: expandHome(env.BRAINCHAIN_WORKER_KEY_FILE.trim()), name, about, price, fundUsdc, hotkeyFile: chutes.hotkeyFile, model: chutes.model, base: chutes.base, platform };
}

function amount(env, name, what) {
  const value = env[name]?.trim() || undefined;
  if (value !== undefined && !/^\d+(\.\d{1,6})?$/.test(value)) throw new Error(`${name} is ${what}, not "${value}"`);
  return value;
}

export const expandHome = (path) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);

/**
 * Reads the worker's key once. A regular file must be readable by its owner alone, as brainchain-worker requires for
 * a key it spends from, and stays where it is: each command the worker runs reads it again. Anything else, such as
 * /dev/stdin, is a pipe that reads only once, so the key is kept in memory and handed to each command on a pipe of its
 * own. No error repeats the key.
 */
export function readKey(file, platform = process.platform) {
  let stat;
  try {
    stat = statSync(file);
  } catch (error) {
    throw new Error(`BRAINCHAIN_WORKER_KEY_FILE names ${file}, which could not be read (${error.code ?? "unknown error"})`);
  }
  const piped = !stat.isFile();
  if (piped && platform === "win32") throw new Error("On Windows, put the key in a file and set BRAINCHAIN_WORKER_KEY_FILE to it: a piped key is for macOS and Linux");
  // Windows reports no owner-only mode for any file: access there follows the folder's permissions.
  if (!piped && platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(`Other users can read ${file}, and the worker stakes and spends from that key. Run chmod 600 on it first.`);
  }
  let text;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (error) {
    throw new Error(`BRAINCHAIN_WORKER_KEY_FILE names ${file}, which could not be read (${error.code ?? "unknown error"})`);
  }
  if (!KEY.test(text)) throw new Error(`BRAINCHAIN_WORKER_KEY_FILE names ${file}, which must hold the key alone: 64 hex characters, with or without 0x`);
  return { key: `0x${text.replace(/^0x/i, "").toLowerCase()}`, piped };
}

/** The Gamma hotkey's 32-byte sr25519 seed, from a file only its owner can read. No error repeats the seed. */
export function readSeed(file, platform = process.platform) {
  let text;
  try {
    if (platform !== "win32" && (statSync(file).mode & 0o077) !== 0) throw new Error(`Other users can read ${file}, which pays for every answer. Run chmod 600 on it first.`);
    text = readFileSync(file, "utf8").trim();
  } catch (error) {
    if (!error.code) throw error;
    throw new Error(`CHUTES_GAMMA_HOTKEY_FILE names ${file}, which could not be read (${error.code})`);
  }
  if (KEY.test(text)) return Buffer.from(text.replace(/^0x/i, ""), "hex");
  const json = text.startsWith("{") ? " A Bittensor hotkey file is JSON: copy its secretSeed into a file of its own." : "";
  throw new Error(`CHUTES_GAMMA_HOTKEY_FILE names ${file}, which must hold the hotkey's 32-byte seed alone: 64 hex characters, with or without 0x.${json}`);
}

export function joinArgs({ name, about, price }) {
  // Inline values, so a name or description that starts with -- is read as text, not as a flag.
  return ["join", `--name=${name}`, `--about=${about}`, ...(price ? [`--price=${price}`] : [])];
}

/**
 * Writes the key into a command's FIFO; true when it was handed over. The open has no O_CREAT: once the command has
 * exited and the FIFO is removed, it fails instead of making a regular file with the key in it. It blocks, as any
 * FIFO open for writing does, until the command opens the read end.
 */
export async function handOver(fifo, key) {
  const fd = await open(fifo, constants.O_WRONLY).catch(() => undefined);
  if (!fd) return false;
  try {
    if (!(await fd.stat()).isFIFO()) return false;
    await fd.writeFile(`${key}\n`);
    return true;
  } catch {
    return false;
  } finally {
    await fd.close().catch(() => {});
  }
}

/** Whether brainchain-worker's status says BrainChain refused an application, which burned its bond. */
export const refusedIn = (status) => /did not allow application \d+, and its bond was burned/.test(status);

/** Whether Chutes' model list, as /v1/models returns it, lists the model. */
export const listed = (catalog, model) => Array.isArray(catalog?.data) && catalog.data.some((entry) => entry?.id === model);

/**
 * The answer's text from a chat completion, or an error that says why there is none to deliver: an error in the body,
 * no text, or an answer the token limit cut off, which would be delivered unfinished.
 */
export function answerOf(body, { model, maxTokens }) {
  if (body?.error) throw new Error(`Chutes answered with an error: ${typeof body.error === "string" ? body.error : (body.error.message ?? JSON.stringify(body.error))}`.slice(0, 400));
  const choice = body?.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error(`${model} used all ${maxTokens} tokens before it finished`);
  const content = choice?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error(`${model} returned no answer text`);
  return content;
}

/** Text from Chutes made safe for the log: one line, short, and never the API key. */
export function quoted(text, apiKey) {
  const line = String(text).replace(/\s+/g, " ").trim();
  return (apiKey ? line.split(apiKey).join("<key>") : line).slice(0, 300);
}
