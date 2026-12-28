// Open Lean tasks. While a Lean task is open, any worker the board can hire may send the service attempts at it: a
// Lean file signed with the worker's key. The first attempt the Lean check accepts, in the order the service received
// them, wins. BrainChain hires its worker by rule, and that worker uploads and submits the same file as any hired
// worker delivers a result. The service answers each attempt with a receipt the brain key signs, naming its place.
// A rule-graded task (set 3.7.0) takes its attempts at the Lean check instead, from any account: rule-graded.ts.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { keccak256, recoverMessageAddress, toBytes, type Address, type Hex, type PrivateKeyAccount } from "viem";

import { fetchBrief, NotWaiting, PermanentError, reason, Status, workerId, type Chain, type HiredTask, type Settlement, type WorkerChain } from "./chain.js";
import { cli } from "./invoked.js";
import { expandHome } from "./key.js";
import { leanBlockOf, MAX_PROOF_BYTES, proofOf } from "./lean.js";
import type { Network } from "./network.js";
import { isRuleGraded, passedFile, submitRuleGraded } from "./rule-graded.js";
import { grouped, hireable, snapshot, when, type Snapshot } from "./standing.js";
import { deliveryLock, isObject, lock, LockHeld, privateDir, readAttempts, saveAttempt, saveDelivery, stateDir, type SavedAttempt } from "./state.js";
import { holdsSecret, loggedTitle, parseBrief, printable, type Saved } from "./work.js";

/** Attempts close this long before a task's deadline, leaving time for a check and a delivery. */
export const CLOSES_SEC = 1_200n;
/** The most attempts one worker may have waiting for a check, however much it stakes. */
export const MAX_SLOTS = 4;
/** How long a rejected attempt keeps its slot after its verdict, and how long when the checker's rules refused it before Lean ran. */
export const LEAN_HOLD_SEC = 3_600;
export const RULES_HOLD_SEC = 86_400;
export const RULES_STAGES = new Set(["lint", "claim"]);
/** How often --wait reads the attempts and the board. */
export const WAIT_MS = 20_000;

/** What the worker signs to send an attempt: the chain, the board, the task and the keccak256 of exactly the text it sends. */
export function attemptMessage(chainId: number, board: Address, task: bigint, hash: Hex): string {
  return ["BrainChain lean attempt v1", `chain ${chainId}`, `board ${board.toLowerCase()}`, `task ${task}`, `hash ${hash}`].join("\n");
}

/** What the brain signs back: the attempt's place among the task's attempts and when the service received it. */
export function receiptMessage(chainId: number, board: Address, r: { task: bigint | string; attempt: number; solver: string; sha256: string; received: number }): string {
  return [
    "BrainChain lean attempt receipt v1",
    `chain ${chainId}`,
    `board ${board.toLowerCase()}`,
    `task ${r.task}`,
    `attempt ${r.attempt}`,
    `solver ${r.solver.toLowerCase()}`,
    `sha256 ${r.sha256}`,
    `received ${r.received}`,
  ].join("\n");
}

/** SHA-256 of the proof, as the service records it and the Lean check's verdict binds it. */
export const proofSha256 = (text: string) => createHash("sha256").update(proofOf(text), "utf8").digest("hex");

/** Attempts a worker may have waiting for a check: one per minimum stake, at most four, none below the minimum. */
export function slotsFor(staked: bigint, minStake: bigint): number {
  if (minStake <= 0n || staked < minStake) return 0;
  const slots = staked / minStake;
  return slots > BigInt(MAX_SLOTS) ? MAX_SLOTS : Number(slots);
}

/** A Lean file exactly as it is on disk. A leading byte order mark stays, so the text is the file's bytes. */
export function readProof(path: string): string {
  const file = expandHome(path);
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    throw new Error(`--file names ${file}, which could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
  if (bytes.byteLength === 0) throw new Error(`${file} is empty`);
  if (bytes.byteLength > MAX_PROOF_BYTES) throw new Error(`${file} is ${grouped(BigInt(bytes.byteLength), 0)} bytes, and the service takes at most ${grouped(BigInt(MAX_PROOF_BYTES), 0)} for an attempt`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${file} is not valid UTF-8`);
  }
  if (text.trim() === "") throw new Error(`${file} holds only whitespace`);
  return text;
}

/** A task as the board holds it, as far as an attempt needs. */
export interface BoardTask {
  poster: Address;
  deadline: bigint;
  status: number;
  model: Hex;
  briefHash: Hex;
  resultHash: Hex;
  /** Set 3.7.0: the statement a rule-graded task is held to, zero on any other task. Earlier boards have none. */
  statementHash?: Hex;
  accepted?: boolean;
}

/** What submit-proof needs from the chain, the worker's key and the board. */
export interface ProofChain extends Pick<WorkerChain, "now" | "publish" | "submit" | "landed" | "resultHash"> {
  wallet: Pick<PrivateKeyAccount, "address" | "signMessage">;
  task(id: bigint): Promise<BoardTask>;
  briefURI(id: bigint): Promise<string>;
  /** Whether the board can hire this worker, as `status` reads it. */
  standing(): Promise<Snapshot>;
  /** The key DecisionLog names as BrainChain's brain. */
  brain(): Promise<Address>;
  settlement(id: bigint): Promise<Settlement | undefined>;
}

export function createProofChain(chain: Chain, wallet: PrivateKeyAccount): ProofChain {
  return {
    wallet,
    now: chain.now,
    publish: chain.publish,
    submit: chain.submit,
    landed: chain.landed,
    resultHash: chain.resultHash,
    task: chain.task,
    briefURI: chain.briefURI,
    standing: () => snapshot(chain),
    brain: chain.brain,
    settlement: chain.settlement,
  };
}

/** An attempt as the service answers for it when it takes it, or takes the same file again. */
export interface AttemptReply {
  task: string;
  attempt: number;
  solver: string;
  sha256: string;
  hash: string;
  receivedAt: string;
  state: string;
  receipt: { message: string; signature: Hex };
  /** Only on a new attempt: the worker's slots in use, this one counted, and how many it has. */
  slots?: { used: number; of: number };
}

function replyOf(body: unknown): AttemptReply | undefined {
  if (!isObject(body) || !isObject(body.receipt)) return undefined;
  const { task, attempt, solver, sha256, hash, receivedAt, state, receipt, slots } = body;
  if (typeof task !== "string" || !Number.isSafeInteger(attempt) || (attempt as number) < 1 || typeof solver !== "string" || typeof sha256 !== "string" || typeof hash !== "string") return undefined;
  if (typeof receivedAt !== "string" || Number.isNaN(Date.parse(receivedAt)) || typeof state !== "string") return undefined;
  if (typeof receipt.message !== "string" || typeof receipt.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(receipt.signature)) return undefined;
  const counted = isObject(slots) && Number.isSafeInteger(slots.used) && Number.isSafeInteger(slots.of) ? { used: slots.used as number, of: slots.of as number } : undefined;
  return { task, attempt: attempt as number, solver, sha256, hash, receivedAt, state, receipt: { message: receipt.message, signature: receipt.signature as Hex }, ...(counted ? { slots: counted } : {}) };
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/**
 * What is wrong with a receipt, or nothing when it checks out: it must be for this task, this worker and exactly
 * this file, and signed by the key DecisionLog names as the brain. `brain` is that key, or why it could not be read.
 */
export async function receiptProblems(network: Network, reply: AttemptReply, mine: { task: bigint; account: Address; sha256: string; hash: Hex }, brain: Address | Error): Promise<string[]> {
  const problems: string[] = [];
  const shown = (value: string) => JSON.stringify(printable(value).slice(0, 80));
  if (reply.task !== mine.task.toString()) problems.push(`it is for task ${shown(reply.task)}, not ${mine.task}`);
  if (!sameAddress(reply.solver, mine.account)) problems.push(`it names the solver ${shown(reply.solver)}, not this worker, ${mine.account}`);
  if (reply.sha256 !== mine.sha256) problems.push(`its SHA-256 is ${shown(reply.sha256)}, not this file's ${mine.sha256}`);
  if (reply.hash.toLowerCase() !== mine.hash) problems.push(`its keccak256 is ${shown(reply.hash)}, not this file's ${mine.hash}`);
  const expected = receiptMessage(network.chainId, network.contracts.taskBoard, { task: mine.task, attempt: reply.attempt, solver: mine.account, sha256: mine.sha256, received: unix(reply.receivedAt) });
  if (reply.receipt.message !== expected) problems.push(`the message it signs is not the one for attempt ${reply.attempt} of this file by this worker, received at ${reply.receivedAt}`);
  if (brain instanceof Error) {
    problems.push(`the brain key could not be read from the DecisionLog (${reason(brain).replace(/\.$/, "")}), so its signature was not checked`);
    return problems;
  }
  const signer = await recoverMessageAddress({ message: reply.receipt.message, signature: reply.receipt.signature }).catch(() => undefined);
  if (signer === undefined) problems.push("its signature could not be read");
  else if (!sameAddress(signer, brain)) problems.push(`it is signed by ${signer}, not by the brain key the DecisionLog names, ${brain}`);
  return problems;
}

/** An attempt as GET /lean/attempts/<task> lists it. */
export interface ListedAttempt {
  attempt: number;
  solver: string;
  sha256: string;
  receivedAt: string;
  state: string;
  stage?: string;
  verdict?: string;
  passedOver?: string;
  why?: string;
}

export const attemptsURL = (network: Network, task: bigint) => `${network.service}/lean/attempts/${task}`;

/** Every attempt on a task, in the order the service received them, as anyone may read them. */
export async function listAttempts(network: Network, task: bigint, fetcher: typeof fetch = fetch): Promise<ListedAttempt[]> {
  const url = attemptsURL(network, task);
  const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => {
    throw new Error(`could not reach the BrainChain service at ${new URL(network.service).host}`);
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(`${response.status} from ${url}`);
  if (!isObject(body) || !Array.isArray(body.attempts)) throw new Error(`${url} did not answer with a list of attempts`);
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  return body.attempts.flatMap((a: unknown) => {
    if (!isObject(a) || !Number.isSafeInteger(a.attempt) || typeof a.solver !== "string" || typeof a.sha256 !== "string" || typeof a.state !== "string") return [];
    const [stage, verdict, passedOver, why] = [text(a.stage), text(a.verdict), text(a.passedOver), text(a.why)];
    return [
      {
        attempt: a.attempt as number,
        solver: a.solver,
        sha256: a.sha256,
        receivedAt: text(a.receivedAt) ?? "",
        state: a.state,
        ...(stage !== undefined ? { stage } : {}),
        ...(verdict !== undefined ? { verdict } : {}),
        ...(passedOver !== undefined ? { passedOver } : {}),
        ...(why !== undefined ? { why } : {}),
      },
    ];
  });
}

/**
 * The saved attempt to deliver once BrainChain has hired this worker: the earliest of its attempts the Lean check
 * accepted and the board did not pass over, which is the one the rule hired, when that file is saved here.
 * Undefined when the list names no such attempt saved here. Without the list a single saved attempt can only be
 * that one; with several, which one won is not known yet.
 */
export function chooseAttempt(saved: readonly SavedAttempt[], listed: readonly ListedAttempt[] | undefined, account: Address): SavedAttempt | undefined {
  if (listed === undefined) {
    if (saved.length === 1) return saved[0];
    throw new Error(`The service's list of attempts could not be read, and ${saved.length} attempts are saved for the task, so which one BrainChain hired is not known yet`);
  }
  const [won] = listed.filter((a) => sameAddress(a.solver, account) && a.state === "accepted" && a.passedOver === undefined).sort((a, b) => a.attempt - b.attempt);
  return won && saved.find((a) => a.sha256 === won.sha256);
}

/**
 * For `run`: the text of the proof attempt BrainChain hired this worker for, when it is saved, so the task is
 * delivered with exactly the file that was checked and not with the command. A rule-graded task, which `task` reads
 * from the board, is delivered only with the file that passed the Lean check, and left alone when it is not saved here.
 */
export function savedProof(
  network: Network,
  account: Address,
  options: { log: (line: string) => void; task: ProofChain["task"]; fetcher?: typeof fetch; dir?: string },
) {
  const { log } = options;
  return async (task: HiredTask): Promise<Saved> => {
    const file = readAttempts(account, network, task.id.toString(), options.dir ?? stateDir(), (message) => log(`warning: ${message}`));
    const saved = file && file.board === network.contracts.taskBoard.toLowerCase() && file.chainId === network.chainId ? file.attempts : [];
    if (isRuleGraded(await options.task(task.id))) return passedFile(network, account, task.id, saved, options.fetcher);
    if (saved.length === 0) return undefined;
    const listed = await listAttempts(network, task.id, options.fetcher).catch(() => undefined);
    const chosen = chooseAttempt(saved, listed, account);
    if (chosen === undefined) {
      log(`task ${task.id}: the service names no accepted attempt of this worker's that is saved here, so the command does the task`);
      return undefined;
    }
    if (keccak256(toBytes(chosen.text)) !== chosen.hash) throw new PermanentError(`The saved proof attempt ${chosen.attempt} does not match the hash it was sent with`);
    return chosen.text;
  };
}

const STATUS_NAMES = ["not posted", "open", "hired", "delivered", "graded", "disputed", "paid", "refunded", "ruled", "appealed"];
export const statusName = (status: number) => STATUS_NAMES[status] ?? `in state ${status}`;
/** A board id is the worker's address, left-padded to 32 bytes. */
const addressOf = (model: Hex) => `0x${model.slice(-40)}`;

const reading = (network: Network, task: bigint) => <T>(promise: Promise<T>) =>
  promise.catch((error: unknown) => {
    throw new Error(`Could not read ${network.name} to check task ${task} before sending: ${reason(error).replace(/\.$/, "")}.`);
  });

/** What the chain says about a task before an attempt is sent; it throws one sentence for anything that rules the attempt out. */
async function checkTask(network: Network, chain: ProofChain, task: bigint, t: BoardTask, now: bigint) {
  const account = chain.wallet.address;
  const read = reading(network, task);
  const standing = await read(chain.standing());
  if (t.status === 0) throw new Error(`Task ${task} does not exist on ${network.name}'s task board.`);
  if (t.status !== Status.Open) throw new Error(`Task ${task} is ${statusName(t.status)}, not open, so it takes no attempts.`);
  if (t.deadline - now <= CLOSES_SEC) throw new Error(`Task ${task} takes no more attempts: they close 20 minutes before its deadline, ${when(t.deadline)}.`);
  if (sameAddress(t.poster, account)) throw new Error(`This worker posted task ${task}, and a poster may not send attempts for its own task.`);
  const can = hireable(standing, network, "run");
  if (can !== "yes") throw new Error(`Only a staked worker the board can hire may send attempts, and ${account} cannot be hired yet: ${can.replace(/^no: /, "").replace(/\.?$/, ".")}`);
  const uri = await read(chain.briefURI(task));
  let brief: ReturnType<typeof parseBrief>;
  try {
    brief = parseBrief(await fetchBrief(uri, t.briefHash));
  } catch (error) {
    throw new Error(`Task ${task}'s brief could not be read: ${reason(error).replace(/\.$/, "")}.`);
  }
  const lean = leanBlockOf(brief.brief);
  if (lean === undefined) throw new Error(`Task ${task} is not a Lean task: its brief has no lean check block.`);
  if (typeof lean === "string") throw new Error(`Task ${task} is not a Lean task the service takes: ${lean}.`);
  return { deadline: t.deadline, lean, title: brief.title, slots: slotsFor(standing.w.staked, standing.min) };
}

export interface SubmitOptions {
  task: bigint;
  /** The Lean file exactly as read, which is sent, saved and delivered unchanged. */
  text: string;
  /** The file as it was named, for the commands the output suggests. */
  file: string;
  wait: boolean;
  dry: boolean;
  /** Text an attempt must never contain, such as the worker's key. */
  secrets: string[];
  log: (line: string) => void;
  fetcher?: typeof fetch;
  /** Where attempts are saved; the worker's own folder by default. */
  dir?: string;
  everyMs?: number;
  /** True once Ctrl-C asked --wait to stop. */
  stopping?: () => boolean;
}

/**
 * `submit-proof`: checks the task and the worker on chain, signs and sends one attempt, checks the receipt and saves
 * the attempt so `run` can deliver it, then with --wait follows it until it wins and is delivered, or cannot win.
 * Resolves to whether the command succeeded; a refusal or anything that rules the attempt out throws.
 */
export async function submitProof(network: Network, chain: ProofChain, options: SubmitOptions): Promise<boolean> {
  const { task, text, log } = options;
  const fetcher = options.fetcher ?? fetch;
  const dir = options.dir ?? stateDir();
  const account = chain.wallet.address;
  const board = network.contracts.taskBoard;
  if (holdsSecret(text, options.secrets)) throw new Error("The file contains the worker's private key, so it was not sent.");

  const [t, now] = await reading(network, task)(Promise.all([chain.task(task), chain.now()]));
  if (isRuleGraded(t)) return submitRuleGraded(network, chain, options, t, now);
  const facts = await checkTask(network, chain, task, t, now);
  const hash = keccak256(toBytes(text));
  const sha256 = proofSha256(text);
  const message = attemptMessage(network.chainId, board, task, hash);
  const watch = attemptsURL(network, task);
  log(`Task ${task} on ${network.name}, ${loggedTitle(facts.title)}, is open until ${when(facts.deadline)}; attempts close at ${when(facts.deadline - CLOSES_SEC)}.`);
  log(`  Lean check  decl ${printable(facts.lean.decl)}, kind ${facts.lean.kind}, commit ${facts.lean.commit}`);
  log(`  Worker      ${account} is staked and allowed, with ${facts.slots} ${facts.slots === 1 ? "slot" : "slots"} for attempts waiting for a check`);
  log(`  File        ${options.file}, ${grouped(BigInt(toBytes(text).byteLength), 0)} bytes`);
  const fenced = proofOf(text) !== text;
  log(`  SHA-256     ${sha256}${fenced ? ", of what is inside the file's fence" : ", the file's own"}`);
  log(`  keccak256   ${hash}`);
  if (fenced) log("The file is one fenced block, so the service records the SHA-256 of what is inside it, not of the file. Send the raw Lean file to keep the two the same.");
  if (options.dry) {
    log(`The message it would sign:\n${message}`);
    log("dry run: nothing signed or sent.");
    return true;
  }

  // Before anything is sent: the attempt is saved here, and a folder this user cannot write to would lose it.
  privateDir(dir, log);
  const signature = await chain.wallet.signMessage({ message });
  const { status, reply } = await sendAttempt(network, JSON.stringify({ task: task.toString(), text, signature }), fetcher);
  const brain = await chain.brain().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  const problems = await receiptProblems(network, reply, { task, account, sha256, hash }, brain);
  const state = printable(reply.state);
  log(
    status === 202
      ? `Sent: attempt ${reply.attempt} on task ${task}, received at ${reply.receivedAt}. That is its place in the order the service received attempts. State: ${state}.`
      : `This file was already sent for task ${task} by this worker: it is attempt ${reply.attempt}, received at ${reply.receivedAt}, the same place as before. State: ${state}.`,
  );
  log(`  SHA-256     ${printable(reply.sha256)}`);
  if (reply.slots) log(`  Slots       ${reply.slots.used} of ${reply.slots.of} in use`);
  if (problems.length === 0) log(`  Receipt     checks out: signed by the brain key ${brain as Address}, for this worker, this file and task ${task}`);
  log(`  Watch       ${watch}`);

  let sent: SavedAttempt | undefined;
  if (reply.hash.toLowerCase() === hash && reply.task === task.toString()) {
    sent = { text, hash, sha256, attempt: reply.attempt, receivedAt: unix(reply.receivedAt), receipt: reply.receipt };
    try {
      log(`  Saved       ${saveAttempt(account, network, { task: task.toString(), board, chainId: network.chainId }, sent, dir, (m) => log(`warning: ${m}`))}`);
    } catch (error) {
      log(`warning: the attempt could not be saved in ${dir} (${reason(error).replace(/\.$/, "")}), so run cannot deliver it from there. Send the same file again once the folder can be written to: it returns the same place, and is saved then.`);
    }
  } else {
    log(`warning: the service holds attempt ${reply.attempt} as another file, with keccak256 ${printable(reply.hash)}, so this one was not saved. A worker hired for attempt ${reply.attempt} delivers that file, not this one.`);
  }
  if (problems.length > 0) {
    log(`warning: the receipt does not check out:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    log(`The attempt may still be recorded: ${watch} lists every attempt on the task, with its place and SHA-256.`);
  }
  const deliverer = `${cli(`submit-proof ${task} --file ${options.file} --wait`)} or a running ${cli('run --exec "<command>"')}`;
  log(`If this is the earliest attempt the Lean check accepts, in the order received, BrainChain hires this worker for task ${task}. Then ${deliverer} delivers this exact file.`);
  if (!options.wait || sent === undefined) return problems.length === 0;
  log("Waiting for the check and the hire (Ctrl-C stops waiting; the attempt stands)...");
  const delivered = await follow(network, chain, { task, sent, file: options.file, dir, fetcher, log, everyMs: options.everyMs ?? WAIT_MS, stopping: options.stopping ?? (() => false) });
  return delivered && problems.length === 0;
}

/** Sends one attempt and returns the service's receipt; any refusal throws, in the service's own words. */
async function sendAttempt(network: Network, body: string, fetcher: typeof fetch): Promise<{ status: number; reply: AttemptReply }> {
  const host = new URL(network.service).host;
  const again = "Send it again: the same file returns the same place if it arrived.";
  const response = await fetcher(`${network.service}/lean/attempts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    throw new Error(`Could not reach the BrainChain service at ${host}. ${again}`);
  });
  const json: unknown = await response.json().catch(() => undefined);
  if (response.status === 202 || response.status === 200) {
    const reply = replyOf(json);
    if (!reply) throw new Error(`The service answered ${response.status} without a receipt this version can read. The attempt may be recorded. ${again}`);
    return { status: response.status, reply };
  }
  if (response.status === 404) throw new Error(`This BrainChain service does not take open Lean attempts (404 from ${host}).`);
  const said = isObject(json) && typeof json.error === "string" ? printable(json.error) : undefined;
  // Only the service's own JSON error is a refusal: a CDN or firewall page with the same status says nothing of the attempt.
  if (said === undefined) throw new Error(`The service at ${host} answered ${response.status} with no reason of its own. ${again}`);
  const refused = `The service refused the attempt (${response.status}): ${said.replace(/\.?$/, ".")}`;
  if (response.status === 429) {
    const after = Number(response.headers.get("retry-after"));
    throw new Error(Number.isSafeInteger(after) && after > 0 ? `${refused} Send it again in ${after} seconds.` : `${refused} Send it again once a slot frees.`);
  }
  if (response.status === 503) throw new Error(`${refused} Send it again in a minute.`);
  throw new Error(refused);
}

/** One line for where an attempt stands, as the list shows it. */
function attemptLine(a: ListedAttempt): string {
  const why = a.why ? ` (${printable(a.why).replace(/\.$/, "")})` : "";
  if (a.state === "accepted" && a.passedOver !== undefined) return `attempt ${a.attempt}: accepted, and passed over: ${printable(a.passedOver).replace(/\.$/, "")}`;
  if (a.state === "accepted") return `attempt ${a.attempt}: accepted by the Lean check; BrainChain hires this worker once no earlier attempt can still win`;
  if (a.state === "rejected") return `attempt ${a.attempt}: rejected by the Lean check${a.stage ? ` at stage ${printable(a.stage)}` : ""}`;
  return `attempt ${a.attempt}: ${printable(a.state)}${why}`;
}

/**
 * --wait: reads the attempts and the board every `everyMs`, says each change in this attempt's state once, and
 * delivers when the board hires this worker. Resolves to true once delivered, or when Ctrl-C stops the wait.
 */
async function follow(
  network: Network,
  chain: ProofChain,
  ctx: { task: bigint; sent: SavedAttempt; file: string; dir: string; fetcher: typeof fetch; log: (line: string) => void; everyMs: number; stopping: () => boolean },
): Promise<boolean> {
  const { task, sent, log, stopping } = ctx;
  const account = chain.wallet.address;
  const id = workerId(account);
  const submit = submitOnce(network, chain, account, ctx.dir);
  let shown: string | undefined;
  let trouble: string | undefined;
  const note = (line: string) => {
    if (line !== trouble) log(line);
    trouble = line;
  };
  const pause = async () => {
    for (let left = ctx.everyMs; left > 0 && !stopping(); left -= 1_000) await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, left)));
  };
  // The attempts this worker sent to the task: the one sent now, and any saved from before, which can win as well.
  const known = (): SavedAttempt[] => {
    let saved: SavedAttempt[] = [];
    try {
      const file = readAttempts(account, network, task.toString(), ctx.dir, (m) => log(`warning: ${m}`));
      if (file && file.board === network.contracts.taskBoard.toLowerCase()) saved = file.attempts;
    } catch {
      // The attempt sent now is in hand either way.
    }
    return [...saved.filter((a) => a.sha256 !== sent.sha256), sent];
  };

  const deliver = async (): Promise<boolean | undefined> => {
    const listed = await listAttempts(network, task, ctx.fetcher).catch(() => undefined);
    let chosen: SavedAttempt | undefined;
    try {
      chosen = chooseAttempt(known(), listed, account);
    } catch (error) {
      note(`${reason(error).replace(/\.$/, "")}; trying again`);
      return undefined;
    }
    if (chosen === undefined) {
      log(`BrainChain hired this worker for task ${task}, but not for a proof attempt saved here, so no file is delivered from here. ${cli('run --exec "<command>"')} delivers the task with your command.`);
      return false;
    }
    log(`BrainChain hired this worker for task ${task}, for attempt ${chosen.attempt}. Delivering its file exactly as it was sent, ${grouped(BigInt(toBytes(chosen.text).byteLength), 0)} bytes...`);
    try {
      const stored = await chain.publish(task, chosen.text);
      const tx = await submit(task, stored.hash, stored.uri, (hash) => log(`  sent ${hash}`));
      log(`Delivered task ${task}: ${tx}. BrainChain grades it with the Lean check next.`);
      return true;
    } catch (error) {
      if (error instanceof NotWaiting && (await chain.resultHash(task).catch(() => undefined))?.toLowerCase() === chosen.hash) {
        log(`Task ${task} already holds this file as its result, so it is delivered.`);
        return true;
      }
      if (error instanceof PermanentError) {
        log(`The delivery failed: ${reason(error).replace(/\.$/, "")}.`);
        return false;
      }
      note(`the delivery failed (${reason(error).replace(/\.$/, "")}); trying again`);
      return undefined;
    }
  };

  /** What a task that is no longer open means for this worker. */
  const ended = (t: BoardTask): boolean => {
    const mine = t.model.toLowerCase() === id;
    if (mine && known().some((a) => a.hash === t.resultHash.toLowerCase())) {
      log(`Task ${task} is ${statusName(t.status)} with this worker's proof attempt as its result, so it is delivered.`);
      return true;
    }
    if (t.status === Status.Hired) log(`Task ${task} was hired to another worker, ${addressOf(t.model)}, so this attempt did not win.`);
    else if (t.status === Status.Refunded) log(`Task ${task} closed: it was refunded to its poster${mine ? " without a delivery of this attempt" : ""}.`);
    else log(`Task ${task} is ${statusName(t.status)} and takes no more attempts; ${mine ? "this worker delivered another result for it" : "it was not hired to this worker"}.`);
    return false;
  };

  for (;;) {
    if (stopping()) {
      log(
        `Stopped waiting. The attempt stands: if it is the first the Lean check accepts, BrainChain hires this worker, and a running ${cli('run --exec "<command>"')} delivers this exact file. This command with --wait follows it again only while the task is open.`,
      );
      return true;
    }
    let t: BoardTask;
    let now: bigint;
    try {
      [t, now] = await Promise.all([chain.task(task), chain.now()]);
    } catch (error) {
      note(`could not read ${network.name} (${reason(error).replace(/\.$/, "")}); trying again`);
      await pause();
      continue;
    }
    if (t.status === Status.Hired && t.model.toLowerCase() === id) {
      const done = await deliver();
      if (done !== undefined) return done;
      await pause();
      continue;
    }
    if (t.status !== Status.Open) return ended(t);
    if (now >= t.deadline) {
      log(`Task ${task}'s deadline, ${when(t.deadline)}, passed without a hire for this worker.`);
      return false;
    }
    let listed: ListedAttempt[];
    try {
      listed = await listAttempts(network, task, ctx.fetcher);
    } catch (error) {
      note(`could not read the attempts (${reason(error).replace(/\.$/, "")}); trying again`);
      await pause();
      continue;
    }
    trouble = undefined;
    const mine = listed.find((a) => a.attempt === sent.attempt && sameAddress(a.solver, account));
    if (mine) {
      const line = attemptLine(mine);
      if (line !== shown) log(line);
      shown = line;
      if (mine.state === "rejected") {
        const hold = mine.stage !== undefined && RULES_STAGES.has(mine.stage) ? RULES_HOLD_SEC : LEAN_HOLD_SEC;
        const frees = when(BigInt(Math.floor(Date.now() / 1000) + hold));
        log(`This attempt cannot win. Its slot stays in use for ${hold === RULES_HOLD_SEC ? "24 hours" : "an hour"} after the verdict, so it frees by ${frees}.`);
        return false;
      }
      if (mine.state === "accepted" && mine.passedOver !== undefined) {
        log("This attempt cannot win: the board did not hire this worker for it.");
        return false;
      }
      if (mine.state === "closed" || mine.state === "undecided") {
        log(`This attempt cannot win. The check did not decide it, so the same file sent again takes a new place, at the end of the order.`);
        return false;
      }
    }
    await pause();
  }
}

/** How long a submit no receipt shows is waited for before it is taken as dropped, its nonce free again. */
const DROPPED_SEC = 600;

/**
 * The submit for a task this worker saved attempts for, which `run` and `submit-proof --wait` both use, so the two
 * never both deliver: under the task's delivery lock it waits on a submit sent before, and reads the board again, so
 * the second to get there finds the task delivered and sends nothing. The board refuses a second delivery anyway; this
 * keeps the two from racing for the wallet's nonce and from spending gas on a delivery that can only fail.
 */
export function submitOnce(network: Network, chain: Pick<ProofChain, "task" | "submit" | "landed">, account: Address, dir: string = stateDir()): WorkerChain["submit"] {
  return async (task, resultHash, resultURI, sent) => {
    let release: () => void;
    try {
      release = lock(deliveryLock(account, network, task.toString(), dir), () => undefined);
    } catch (error) {
      if (error instanceof LockHeld) throw new Error(`another process of this worker is delivering task ${task} just now`);
      throw error;
    }
    try {
      const before = readAttempts(account, network, task.toString(), dir)?.delivery;
      if (before) {
        const landed = await chain.landed(before.tx, 30_000);
        if (landed) throw new NotWaiting(`The task was delivered by ${before.tx}`);
        if (landed === undefined && Date.now() / 1000 - before.at < DROPPED_SEC) throw new Error(`the submit sent for task ${task} at ${when(BigInt(before.at))}, ${before.tx}, has not landed yet`);
      }
      const t = await chain.task(task);
      if (t.status !== Status.Hired || t.model.toLowerCase() !== workerId(account)) throw new NotWaiting("The task no longer waits for a result");
      return await chain.submit(task, resultHash, resultURI, (tx) => {
        try {
          saveDelivery(account, network, task.toString(), tx, dir);
        } catch {
          // Unrecorded, a second delivery still stops at its own board read once this one lands, and the board refuses it anyway.
        }
        sent(tx);
      });
    } finally {
      release();
    }
  };
}
