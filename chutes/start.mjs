#!/usr/bin/env node
// Runs a BrainChain worker whose answers come from a model on Chutes. It checks its settings, rehearses one sample task,
// asks the testnet gas drip for gas or funds itself from Base on mainnet, joins once, then does each task it is hired
// for with agent.mjs.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { privateKeyToAccount } from "viem/accounts";

import { handOver, joinArgs, listed, quoted, readKey, readSeed, refusedIn, settings } from "./lib.mjs";

const RETRY_MS = 10 * 60_000;
const AGENT = "node agent.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const worker = join(dirname(createRequire(import.meta.url).resolve("brainchain-worker/package.json")), "dist/index.js");

let s;
let key;
let piped;
try {
  s = settings(process.env);
  ({ key, piped } = readKey(s.keyFile, s.platform));
  if (s.hotkeyFile) {
    const { hotkey } = await import("@brainchain/chutes-attest");
    s.payer = `paid in Gamma by hotkey ${hotkey(readSeed(s.hotkeyFile, s.platform)).address}`;
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const address = privateKeyToAccount(key).address;
console.log(`BrainChain worker ${address} on ${s.network}, answering with ${s.model} on Chutes${s.payer ? `, ${s.payer}` : ""}`);

// A model id Chutes does not list would fail every task, so it stops the start. Chutes being out of reach does not.
const catalog = await fetch(`${s.base}/models`, { signal: AbortSignal.timeout(30_000) })
  .then((response) => (response.ok ? response.json() : undefined))
  .catch(() => undefined);
if (catalog === undefined) console.log(`Chutes' model list could not be read, so ${s.model} was not checked against it.`);
else if (!listed(catalog, s.model)) {
  console.error(`Chutes does not list ${s.model}. Set CHUTES_MODEL to an id from ${s.base}/models.`);
  process.exit(1);
}

const state = join(homedir(), ".brainchain-worker-chutes");
mkdirSync(state, { recursive: true, mode: 0o700 });
const marker = (name) => join(state, `${name}-${s.network}-${address.toLowerCase()}`);

// A stop is passed to the worker that is running, which lets a task in hand finish and deliver. With none running, or
// once it has exited, this process stops too, so a stop during the join steps never leads to the next step.
let child;
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    stopping = true;
    if (child) child.kill(signal);
    else process.exit(0);
  });
}

let pipes = 0;
/** Runs brainchain-worker with the key; resolves to its exit code and, with `capture`, what it printed. */
function run(args, { capture = false } = {}) {
  if (stopping) process.exit(0);
  // A key file is read by the worker itself, which restarts in place so its environment names no key file. A piped key
  // reads only once, so each run gets it on a FIFO of its own, which the worker reads and needs no restart for.
  const fifo = piped ? join(existsSync("/dev/shm") ? "/dev/shm" : state, `key-${process.pid}-${(pipes += 1)}`) : undefined;
  if (fifo) execFileSync("mkfifo", ["-m", "600", fifo]);
  const env = { ...process.env, BRAINCHAIN_NETWORK: s.network, ...(fifo ? { BRAINCHAIN_WORKER_KEY_FILE: fifo } : {}) };
  child = spawn(process.execPath, [worker, ...args], { cwd: here, env, stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"] });
  let out = "";
  child.stdout?.on("data", (chunk) => {
    out += chunk;
    process.stdout.write(chunk);
  });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0))));
  if (fifo) {
    // Opening the write end waits for the worker to open the read end. A worker that exits first never will, so on its
    // exit the read end is opened here, which lets the write go into a pipe nobody reads.
    handOver(fifo, key);
    exited.then(() => {
      try {
        closeSync(openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK));
      } catch {
        // Nothing to unblock.
      }
      try {
        unlinkSync(fifo);
      } catch {
        // Already gone.
      }
    });
  }
  return exited.then((code) => {
    child = undefined;
    if (stopping) process.exit(code);
    return { code, out };
  });
}

// The drip serves each address once: a 200 sent it, a 409 says it was sent before or the address holds enough. Anything
// else, such as a paused drip, is asked again before the next try at joining.
async function drip() {
  if (s.network !== "testnet" || existsSync(marker("drip"))) return;
  const response = await fetch("https://brain.testnet.usebrainchain.com/testnet/gas", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address }),
    signal: AbortSignal.timeout(60_000),
  }).catch((error) => ({ status: 0, text: async () => error.message }));
  console.log(`Testnet gas drip: ${response.status} ${quoted(await response.text())}`);
  if (response.status === 200 || response.status === 409) writeFileSync(marker("drip"), new Date().toISOString());
}

// The dry run reads the balance and fees and prices both legs, sending nothing, so USDC that has not arrived or a quote
// refused is checked again on the next try. Once a real run starts it is at most once per amount: running it again
// after a partial move could buy the stake twice.
async function fund() {
  if (!s.fundUsdc) return;
  if (existsSync(marker(`fund-${s.fundUsdc}`))) return console.log(`Funding from ${s.fundUsdc} USDC on Base ran before and is not run again for that amount.`);
  const args = ["fund", "--from-base", "--usdc", s.fundUsdc, "--stake"];
  console.log(`Funding from the ${s.fundUsdc} USDC this address holds on Base: the BRAIN join needs, ETH for gas, bridged to BrainChain.`);
  if ((await run([...args, "--dry"])).code !== 0) return console.log("Funding was checked and nothing was sent. It is checked again before the next try at joining.");
  writeFileSync(marker(`fund-${s.fundUsdc}`), new Date().toISOString());
  const { code } = await run(args);
  if (code !== 0) console.log(`Funding from Base did not complete. It is not run again for ${s.fundUsdc} USDC: read the lines above, then set FUND_FROM_BASE_USDC to what is left on Base to run it once more.`);
}

// Joined once. A worker BrainChain refused is not sent in again: on mainnet that would forfeit another bond. A join can
// fail after its application went out, so before each try the worker's status is read for a refusal. Before the first
// try a sample task goes through agent.mjs, so a worker whose Chutes key or model does not answer never stakes.
let rehearsed = false;
while (!existsSync(marker("joined"))) {
  rehearsed ||= (await run(["run", "--exec", AGENT, "--try"])).code === 0;
  if (!rehearsed) {
    console.log(`The sample task got no answer from Chutes, so the worker does not join yet. It tries again in ${RETRY_MS / 60_000} minutes.`);
    await sleep(RETRY_MS);
    continue;
  }
  await fund();
  await drip();
  const standing = await run(["status"], { capture: true });
  if (standing.code === 0 && refusedIn(standing.out)) {
    console.log("BrainChain refused this worker, so it does not apply again by itself. Read the logs and decide.");
    break;
  }
  const { code } = standing.code === 0 ? await run(joinArgs(s)) : { code: standing.code };
  if (code === 0) {
    writeFileSync(marker("joined"), new Date().toISOString());
    break;
  }
  console.log(`Join did not complete${s.network === "mainnet" ? `: ${address} needs the stake and gas on BrainChain, see Mainnet in the template's README` : ""}. It is tried again in ${RETRY_MS / 60_000} minutes.`);
  await sleep(RETRY_MS);
}

process.exitCode = (await run(["run", "--exec", AGENT])).code;
