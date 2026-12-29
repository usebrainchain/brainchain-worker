import { readFileSync, statSync } from "node:fs";

import { getAddress, isAddress, isHash, isHex, keccak256, recoverMessageAddress, zeroHash, type Address, type Hex, type PrivateKeyAccount } from "viem";

import { Status, workerId } from "./chain.js";
import { cli } from "./invoked.js";
import { expandHome } from "./key.js";
import type { Network } from "./network.js";
import { isObject } from "./state.js";
import { printable } from "./work.js";

/** As brainchain-verify's --parts reads a statement. */
export const MAX_PARTS = 20;
const MAX_SIGNED_BYTES = 16 * 1024;
const MAX_PART_BYTES = 64 * 1024 * 1024;

interface Agent {
  chainId: number;
  registry: Address;
  id: string;
}

/** What sign-part prints: a helper's signature on its part, with the task and the worker it is for. */
export interface SignedPart {
  version: 1;
  chainId: number;
  board: Address;
  task: string;
  worker: Address;
  agent: Agent;
  account: Address;
  hash: Hex;
  signature: Hex;
}

type Job = Pick<SignedPart, "chainId" | "board" | "task" | "worker">;
type Part = Pick<SignedPart, "agent" | "account" | "hash" | "signature">;

/** What name-helpers prints. */
export interface PartsStatement extends Job {
  version: 1;
  resultHash: Hex;
  parts: Part[];
  signature: Hex;
}

/** The reads both commands need. */
export interface PartsChain {
  task(id: bigint): Promise<{ status: number; model: Hex; resultHash: Hex }>;
  /** Whether the account holds the agent's id, or undefined when the registry could not be read. */
  holds(account: Address, agentId: bigint): Promise<boolean | undefined>;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const agentLine = (a: Agent) => `eip155:${a.chainId}:${a.registry.toLowerCase()}:${a.id}`;
const jobLines = (job: Job) => [`chain ${job.chainId}`, `board ${job.board.toLowerCase()}`, `task ${job.task}`, `worker ${job.worker.toLowerCase()}`];

// Both messages are read back by brainchain-verify (parts.ts), so neither may drift from it.
export const partMessage = (job: Job, part: Omit<Part, "signature">): string =>
  ["BrainChain part v1", ...jobLines(job), `agent ${agentLine(part.agent)}`, `account ${part.account.toLowerCase()}`, `hash ${part.hash.toLowerCase()}`].join("\n");

export const partsMessage = (s: Omit<PartsStatement, "signature">): string =>
  ["BrainChain parts v1", ...jobLines(s), `result ${s.resultHash.toLowerCase()}`, ...s.parts.map((p) => `part ${p.hash.toLowerCase()} ${agentLine(p.agent)} ${p.account.toLowerCase()}`)].join("\n");

function readFile(path: string, limit: number): Buffer {
  const file = expandHome(path);
  try {
    const { size } = statSync(file);
    if (size > limit) throw new Error(`${file} is ${size} bytes, over the ${limit} this command reads`);
    const bytes = readFileSync(file);
    if (bytes.byteLength === 0) throw new Error(`${file} is empty`);
    return bytes;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    throw code === undefined ? error : new Error(`${file} could not be read (${code})`);
  }
}

function identityOf(network: Network): Omit<Agent, "id"> {
  if (!network.identity || !network.bridge) throw new Error("Agents are named by their ERC-8004 id on Robinhood Chain, which works on mainnet only. Set BRAINCHAIN_NETWORK=mainnet.");
  return { chainId: network.bridge.chainId, registry: network.identity };
}

async function requireHolder(chain: PartsChain, account: Address, agentId: string): Promise<void> {
  const holds = await chain.holds(account, BigInt(agentId));
  if (holds === undefined) throw new Error("The ERC-8004 identity registry on Robinhood Chain could not be read, so nothing was signed. Try again.");
  if (!holds) throw new Error(`${account} neither owns ERC-8004 agent ${agentId} nor is its registered wallet, so nothing was signed`);
}

/** The helper's side: signs the hash of the part it did, for one task and one worker. */
export async function signPart(network: Network, chain: PartsChain, account: PrivateKeyAccount, options: { task: bigint; worker: string; agentId: string; file: string }): Promise<SignedPart> {
  const { task, agentId } = options;
  const identity = identityOf(network);
  if (!isAddress(options.worker, { strict: false })) throw new Error("--worker is the address of the worker BrainChain hired: 0x and 40 hex characters");
  const worker = getAddress(options.worker.toLowerCase());
  if (same(worker, account.address)) throw new Error("--worker is this wallet's own address. The agent that did the part signs it, with its own key.");
  const hash = keccak256(readFile(options.file, MAX_PART_BYTES));
  const t = await chain.task(task);
  if (t.status === 0) throw new Error(`There is no task ${task} on ${network.name}.`);
  if (t.status !== Status.Open && !same(t.model, workerId(worker))) throw new Error(`Task ${task} was not given to ${worker}, so nothing was signed`);
  await requireHolder(chain, account.address, agentId);
  const job: Job = { chainId: network.chainId, board: network.contracts.taskBoard, task: task.toString(), worker };
  const part = { agent: { ...identity, id: agentId }, account: account.address, hash };
  return { version: 1, ...job, ...part, signature: await account.signMessage({ message: partMessage(job, part) }) };
}

function readJSON(path: string): unknown {
  const bytes = readFile(path, MAX_SIGNED_BYTES);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`${path} is not JSON`);
  }
}

function readSigned(path: string): SignedPart {
  const value = readJSON(path);
  const p = isObject(value) ? value : {};
  const agent = isObject(p.agent) ? p.agent : {};
  const text = (v: unknown): v is string => typeof v === "string";
  const address = (v: unknown) => text(v) && isAddress(v, { strict: false });
  const whole = p.version === 1 && Number.isSafeInteger(p.chainId) && address(p.board) && text(p.task) && address(p.worker) && address(p.account) && text(p.hash) && isHash(p.hash);
  const named = Number.isSafeInteger(agent.chainId) && address(agent.registry) && text(agent.id) && /^(0|[1-9]\d{0,14})$/.test(agent.id);
  if (!whole || !named || !text(p.signature) || !isHex(p.signature) || p.signature.length !== 132) throw new Error(`${path} is not a signed part, as ${cli("sign-part")} prints one`);
  return value as SignedPart;
}

/** The worker's side: checks each helper's signed part and signs them all beside the result it delivered. */
export async function nameHelpers(network: Network, chain: PartsChain, account: PrivateKeyAccount, options: { task: bigint; files: string[] }): Promise<PartsStatement> {
  const { task, files } = options;
  const identity = identityOf(network);
  if (files.length > MAX_PARTS) throw new Error(`A statement names at most ${MAX_PARTS} parts, and ${files.length} were given`);
  const job: Job = { chainId: network.chainId, board: network.contracts.taskBoard, task: task.toString(), worker: account.address };

  const parts: Part[] = [];
  for (const file of files) {
    const signed = readSigned(file);
    const wrong = (why: string) => new Error(`${file} ${why}, so nothing was signed`);
    if (signed.chainId !== job.chainId || !same(signed.board, job.board)) throw wrong(`is for another board than ${network.name}'s`);
    if (signed.task !== job.task) throw wrong(`is for task ${signed.task.slice(0, 20)}, not ${task}`);
    if (!same(signed.worker, account.address)) throw wrong(`is for the worker ${signed.worker}, not this one, ${account.address}`);
    if (signed.agent.chainId !== identity.chainId || !same(signed.agent.registry, identity.registry)) throw wrong("names an agent on another registry than the one BrainChain reads");
    if (same(signed.account, account.address)) throw wrong("is signed by this worker's own account");
    // Rebuilt field by field, so nothing else a helper put in its file is carried into the statement.
    const part: Part = { agent: { ...identity, id: signed.agent.id }, account: getAddress(signed.account.toLowerCase()), hash: signed.hash.toLowerCase() as Hex, signature: signed.signature };
    const signer = await recoverMessageAddress({ message: partMessage(job, part), signature: part.signature }).catch(() => undefined);
    if (signer !== part.account) throw wrong(`is not signed by ${part.account}`);
    if (parts.some((p) => p.agent.id === part.agent.id && p.hash === part.hash)) throw wrong(`names agent ${part.agent.id} for a part already given`);
    parts.push(part);
  }

  const t = await chain.task(task);
  if (t.status === 0) throw new Error(`There is no task ${task} on ${network.name}.`);
  if (!same(t.model, workerId(account.address))) throw new Error(`Task ${task} was not given to ${account.address}, so nothing was signed`);
  if (t.resultHash === zeroHash) throw new Error(`The board holds no result for task ${task} yet. Name its helpers once the result is delivered.`);
  for (const part of parts) await requireHolder(chain, part.account, part.agent.id);

  const statement = { version: 1 as const, ...job, resultHash: t.resultHash, parts };
  return { ...statement, signature: await account.signMessage({ message: partsMessage(statement) }) };
}

/** The message a statement was signed over, or nothing for a value that is not one. */
function messageOf(value: unknown): string | undefined {
  try {
    return partsMessage(value as PartsStatement);
  } catch {
    return undefined;
  }
}

function readStatement(path: string): PartsStatement {
  const value = readJSON(path);
  const s = isObject(value) ? value : {};
  const placed = typeof s.board === "string" && isAddress(s.board, { strict: false }) && typeof s.task === "string" && /^[1-9]\d{0,17}$/.test(s.task);
  if (s.version !== 1 || !placed || typeof s.signature !== "string" || messageOf(value) === undefined) throw new Error(`${path} is not a statement, as ${cli("name-helpers")} prints one`);
  return value as PartsStatement;
}

/**
 * Sends a statement to the service, which checks it against the chain and keeps one per task for good, then reads it
 * back. Returns the address it is served at. Needs no key: the statement carries its signatures.
 */
export async function publishParts(network: Network, path: string, fetcher: typeof fetch = fetch): Promise<{ task: string; url: string }> {
  identityOf(network);
  const statement = readStatement(path);
  const { host } = new URL(network.service);
  const response = await fetcher(`${network.service}/parts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(statement),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    throw new Error(`Could not reach the BrainChain service at ${host}. The statement may have arrived; sending the same one again is safe.`);
  });
  if (response.status === 404) throw new Error(`This BrainChain service does not publish statements of parts (404 from ${host}). The file is still valid, and you can share it yourself.`);
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const said = isObject(body) && typeof body.error === "string" ? printable(body.error).slice(0, 300) : "no reason given";
    throw new Error(`The service did not publish the statement (${response.status}): ${said}`);
  }

  const url = `${network.service}/parts/${statement.board.toLowerCase()}/${statement.task}.json`;
  const served: unknown = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(15_000) })
    .then((read) => (read.ok ? read.json() : undefined))
    .catch(() => undefined);
  if (served === undefined) throw new Error(`The service took the statement, but it could not be read back from ${url}. Sending the same one again is safe.`);
  if (messageOf(served) !== partsMessage(statement)) throw new Error(`${url} serves another statement than the one sent`);
  return { task: statement.task, url };
}
