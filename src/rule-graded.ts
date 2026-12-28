// Rule-graded Lean tasks (contract set 3.7.0). The board pins the statement such a task is held to and pays it only on
// the Lean check's typed verdict for the hired account and the file that account delivers, so the check takes the
// attempts itself, at its own address, from any account but the poster, staked or not. The first attempt it passes, in
// the order it received them, wins; BrainChain hires that account by rule, and the account delivers exactly that file.
import { createHash } from "node:crypto";

import { keccak256, toBytes, type Address, type Hex } from "viem";

import { fetchBrief, NotWaiting, PermanentError, reason, Status, workerId } from "./chain.js";
import { cli } from "./invoked.js";
import { leanBlockOf, rulesProblem, statementHashOf, type LeanTask } from "./lean.js";
import type { Network } from "./network.js";
import {
  attemptMessage,
  LEAN_HOLD_SEC,
  RULES_HOLD_SEC,
  RULES_STAGES,
  statusName,
  submitOnce,
  WAIT_MS,
  type BoardTask,
  type ProofChain,
  type SubmitOptions,
} from "./proof.js";
import { grouped, usdg, when } from "./standing.js";
import { isObject, privateDir, readAttempts, saveAttempt, stateDir, type SavedAttempt } from "./state.js";
import { loggedTitle, parseBrief, printable } from "./work.js";

/** Attempts on a rule-graded task close this long before its deadline: a Lean run, then the hire and the delivery. */
export const RULE_CLOSES_SEC = 3_000n;
const PUBLIC_CHECK = "https://github.com/usebrainchain/lean-check";

/** A task the board pins a statement for, which only the Lean check's verdict can pay. */
export const isRuleGraded = <T extends Pick<BoardTask, "statementHash">>(t: T): t is T & { statementHash: Hex } => t.statementHash !== undefined && BigInt(t.statementHash) !== 0n;

/** SHA-256 of the file's own bytes, which the Lean check records: it reads the file whole. */
export const fileSha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** One attempt as the Lean check lists it. Verdict, reason and retryAt are shown only with the attempt's key. */
export interface CheckedAttempt {
  chainId: string;
  board: string;
  taskId: string;
  attempt: number;
  solver: string;
  proofKeccak: string;
  proofSha256: string;
  arrivedAt: string;
  status: string;
  stage?: string;
  verdict?: string;
  reason?: string;
  retryAt?: string;
}

/** What the Lean check answers when it takes an attempt: the attempt, and the key that reads its verdict. */
export interface CheckReceipt extends CheckedAttempt {
  key: string;
}

const REQUIRED = ["chainId", "board", "taskId", "solver", "proofKeccak", "proofSha256", "arrivedAt", "status"] as const;
const OPTIONAL = ["stage", "verdict", "reason", "retryAt"] as const;

function checkedOf(body: unknown): CheckedAttempt | undefined {
  if (!isObject(body) || !Number.isSafeInteger(body.attempt) || (body.attempt as number) < 1) return undefined;
  const pick = (names: readonly string[]) => Object.fromEntries(names.flatMap((name) => (typeof body[name] === "string" ? [[name, body[name]]] : [])));
  const required = pick(REQUIRED);
  if (Object.keys(required).length !== REQUIRED.length) return undefined;
  return { ...required, ...pick(OPTIONAL), attempt: body.attempt } as CheckedAttempt;
}

function receiptOf(body: unknown): CheckReceipt | undefined {
  const attempt = checkedOf(body);
  if (!attempt || !isObject(body) || typeof body.key !== "string" || !/^[0-9a-f]{32}$/.test(body.key)) return undefined;
  return { ...attempt, key: body.key };
}

/** The Lean check's list of a task's attempts, in the order it received them. */
export const checkListURL = (network: Network, task: bigint) => `${network.leanCheck}/attempts/${network.chainId}/${network.contracts.taskBoard.toLowerCase()}/${task}`;

/** What is posted to the Lean check: the brief's block, the file's bytes and the account's signature of the attempt message. */
export function attemptBody(network: Network, task: bigint, lean: LeanTask, text: string, signature: Hex): string {
  return JSON.stringify({
    chainId: String(network.chainId),
    board: network.contracts.taskBoard.toLowerCase(),
    taskId: task.toString(),
    decl: lean.decl,
    commit: lean.commit,
    kind: lean.kind,
    proofBase64: Buffer.from(text, "utf8").toString("base64"),
    signature,
  });
}

/** What is wrong with a receipt, or nothing: it must be for this chain, board, task and account, and exactly this file. */
export function checkReceiptProblems(network: Network, r: CheckReceipt, mine: { task: bigint; account: Address; hash: Hex; sha256: string }): string[] {
  const shown = (value: string) => JSON.stringify(printable(value).slice(0, 80));
  const board = network.contracts.taskBoard.toLowerCase();
  const problems: string[] = [];
  if (r.chainId !== String(network.chainId)) problems.push(`it is for chain ${shown(r.chainId)}, not ${network.chainId}`);
  if (r.board.toLowerCase() !== board) problems.push(`it is for the task board ${shown(r.board)}, not ${board}`);
  if (r.taskId !== mine.task.toString()) problems.push(`it is for task ${shown(r.taskId)}, not ${mine.task}`);
  if (r.solver.toLowerCase() !== mine.account.toLowerCase()) problems.push(`it names the account ${shown(r.solver)}, not this one, ${mine.account}`);
  if (r.proofKeccak.toLowerCase() !== mine.hash) problems.push(`its keccak256 is ${shown(r.proofKeccak)}, not this file's ${mine.hash}`);
  if (r.proofSha256 !== mine.sha256) problems.push(`its SHA-256 is ${shown(r.proofSha256)}, not this file's ${mine.sha256}`);
  return problems;
}

/** Sends one attempt to the Lean check and returns its receipt; any refusal throws, in the check's own words. */
export async function sendToCheck(network: Network, body: string, fetcher: typeof fetch): Promise<{ status: number; receipt: CheckReceipt }> {
  const host = new URL(network.leanCheck).host;
  const again = "Send it again: the same file from this account returns the same place if it arrived.";
  const response = await fetcher(`${network.leanCheck}/attempts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    throw new Error(`Could not reach the Lean check at ${host}. ${again}`);
  });
  const json: unknown = await response.json().catch(() => undefined);
  if (response.status === 202 || response.status === 200) {
    const receipt = receiptOf(json);
    if (!receipt) throw new Error(`The Lean check answered ${response.status} without a receipt this version can read. The attempt may be recorded. ${again}`);
    return { status: response.status, receipt };
  }
  const said = isObject(json) && typeof json.error === "string" ? printable(json.error) : undefined;
  // A 404 of its own names the board or the task; any other 404 is an address with no door behind it.
  if (response.status === 404 && (said === undefined || said === "Not found")) {
    throw new Error(`The Lean check at ${host} does not take attempts on rule-graded tasks (404). --checker or BRAINCHAIN_LEAN_CHECK_URL names another.`);
  }
  if (said === undefined) throw new Error(`The Lean check at ${host} answered ${response.status} with no reason of its own. ${again}`);
  const refused = `The Lean check refused the attempt (${response.status}): ${said.replace(/\.?$/, ".")}`;
  if (response.status === 429) throw new Error(`${refused} A refused attempt is not counted, so send it again once that limit frees.`);
  if (response.status === 503 && !/again/i.test(said)) throw new Error(`${refused} Send it again later.`);
  throw new Error(refused);
}

async function readJSON(url: string, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => {
    throw new Error(`could not reach the Lean check at ${new URL(url).host}`);
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(`${response.status} from ${url.replace(/\?.*$/, "")}`);
  return body;
}

/** Every attempt on a task as the Lean check lists them, as anyone may read them. */
export async function checkedAttempts(network: Network, task: bigint, fetcher: typeof fetch = fetch): Promise<CheckedAttempt[]> {
  const url = checkListURL(network, task);
  const body = await readJSON(url, fetcher);
  if (!isObject(body) || !Array.isArray(body.attempts)) throw new Error(`${url} did not answer with a list of attempts`);
  return body.attempts.flatMap((a: unknown) => {
    const checked = checkedOf(a);
    return checked ? [checked] : [];
  });
}

/** One attempt with its verdict and why, which its key shows. */
async function checkedAttempt(network: Network, task: bigint, sent: SavedAttempt, fetcher: typeof fetch): Promise<CheckedAttempt> {
  const body = await readJSON(`${checkListURL(network, task)}/${sent.attempt}?key=${sent.key ?? ""}`, fetcher);
  const checked = checkedOf(body);
  if (!checked) throw new Error(`the Lean check's answer for attempt ${sent.attempt} could not be read`);
  return checked;
}

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const trimmed = (text: string) => printable(text).replace(/\.$/, "");

/** The task's pass when this account sent it: the first attempt the Lean check passed, the one its verdict is signed for. */
export function ownPass(checked: readonly CheckedAttempt[], account: Address): CheckedAttempt | undefined {
  const [pass] = checked.filter((a) => a.status === "accepted").sort((a, b) => a.attempt - b.attempt);
  return pass && sameAddress(pass.solver, account) ? pass : undefined;
}

/** Of these attempts, the one whose file is the pass's, by the keccak256 the Lean check's list gives it: the only file the board pays. */
const fileOf = (pass: CheckedAttempt | undefined, attempts: readonly SavedAttempt[]) => (pass ? attempts.find((a) => a.hash === pass.proofKeccak.toLowerCase()) : undefined);

/**
 * For `run` on a rule-graded task it was hired for: the saved file that passed the Lean check, or the task left alone
 * with one line when that file is not on this machine. Any other result spends the task, and the board cannot pay it.
 */
export async function passedFile(network: Network, account: Address, task: bigint, saved: readonly SavedAttempt[], fetcher: typeof fetch = fetch): Promise<string | { leave: string }> {
  const checked = await checkedAttempts(network, task, fetcher).catch((error: unknown) => {
    throw new Error(`the Lean check's list of attempts could not be read (${trimmed(reason(error))}), so which file passed is not known yet`);
  });
  const pass = ownPass(checked, account);
  const file = fileOf(pass, saved);
  if (file === undefined) {
    const won = pass ? `this worker's attempt ${pass.attempt} won it on the Lean check` : "this worker won it on the Lean check";
    return {
      leave: `${won}, but the file that passed is not saved on this machine, so the command does not run and nothing is submitted. Deliver it with ${cli(`submit-proof ${task} --file <the same file> --wait`)} from wherever the file is.`,
    };
  }
  if (keccak256(toBytes(file.text)) !== file.hash) throw new PermanentError(`The saved proof attempt ${file.attempt} does not match the hash it was sent with`);
  return file.text;
}

/** The rejection's reason, as the verdict gives it. */
function verdictReason(a: CheckedAttempt): string | undefined {
  if (a.verdict === undefined) return a.reason;
  try {
    const verdict: unknown = JSON.parse(a.verdict);
    if (isObject(verdict) && typeof verdict.reason === "string") return verdict.reason;
  } catch {
    // An unreadable verdict still has its status.
  }
  return a.reason;
}

/** One line for where an attempt stands at the Lean check. */
function checkLine(a: CheckedAttempt): string {
  const why = verdictReason(a);
  const said = why ? trimmed(why) : undefined;
  switch (a.status) {
    case "queued":
      return `attempt ${a.attempt}: queued for the Lean check`;
    case "running":
      return `attempt ${a.attempt}: checking`;
    case "accepted":
      return `attempt ${a.attempt}: passed the Lean check; BrainChain hires this account by rule next`;
    case "rejected":
      return `attempt ${a.attempt}: rejected${a.stage ? ` at stage ${printable(a.stage)}` : ""}${said ? ` because ${said}` : ""}`;
    case "undecided":
      return `attempt ${a.attempt}: undecided${said ? ` (${said})` : ""}; the check runs it again${a.retryAt ? ` at ${printable(a.retryAt)}` : " by itself"}`;
    case "final":
      return `attempt ${a.attempt}: undecided for the last time${said ? ` (${said})` : ""}`;
    case "superseded":
      return `attempt ${a.attempt}: superseded${said ? `: ${said}` : ", since an earlier attempt passed"}`;
    case "refused":
      return `attempt ${a.attempt}: refused by the Lean check${said ? ` (${said})` : ""}`;
    default:
      return `attempt ${a.attempt}: ${printable(a.status)}${said ? ` (${said})` : ""}`;
  }
}

/** What the chain and the brief say about a rule-graded task before an attempt is sent; one sentence for anything that rules it out. */
async function checkRuleGraded(network: Network, chain: ProofChain, task: bigint, t: BoardTask & { statementHash: Hex }) {
  if (sameAddress(t.poster, chain.wallet.address)) throw new Error(`This account posted task ${task}, and a poster may not send attempts for its own task.`);
  const uri = await chain.briefURI(task).catch((error: unknown) => {
    throw new Error(`Could not read ${network.name} to check task ${task} before sending: ${reason(error).replace(/\.$/, "")}.`);
  });
  let brief: ReturnType<typeof parseBrief>;
  try {
    brief = parseBrief(await fetchBrief(uri, t.briefHash));
  } catch (error) {
    throw new Error(`Task ${task}'s brief could not be read: ${reason(error).replace(/\.$/, "")}.`);
  }
  const lean = leanBlockOf(brief.brief);
  if (lean === undefined) throw new Error(`Task ${task} is rule-graded, but its brief has no lean check block to send with an attempt.`);
  if (typeof lean === "string") throw new Error(`Task ${task} is rule-graded, but ${lean}.`);
  const pinned = statementHashOf(lean);
  if (pinned !== t.statementHash.toLowerCase()) {
    throw new Error(`Task ${task} pins statement ${t.statementHash}, and its brief's lean check block hashes to ${pinned}, so the Lean check would refuse any attempt at it.`);
  }
  return { lean, title: brief.title };
}

/**
 * `submit-proof` on a rule-graded task: checks the task, its brief and the file, signs and sends one attempt to the
 * Lean check, checks the receipt and saves the attempt, then with --wait follows it through the check, the hire, the
 * delivery, the grade and the payment. A file sent before is followed again once the task takes no more attempts.
 */
export async function submitRuleGraded(network: Network, chain: ProofChain, options: SubmitOptions, t: BoardTask & { statementHash: Hex }, now: bigint): Promise<boolean> {
  const { task, text, log } = options;
  const fetcher = options.fetcher ?? fetch;
  const dir = options.dir ?? stateDir();
  const account = chain.wallet.address;
  const board = network.contracts.taskBoard;
  const hash = keccak256(toBytes(text));
  const sha256 = fileSha256(text);
  const follow = (sent: SavedAttempt) => {
    log("Waiting for the check and the hire (Ctrl-C stops waiting; the attempt stands)...");
    return followRuleGraded(network, chain, { task, sent, file: options.file, dir, fetcher, log, everyMs: options.everyMs ?? WAIT_MS, stopping: options.stopping ?? (() => false) });
  };

  const closes = t.deadline - RULE_CLOSES_SEC;
  if (t.status !== Status.Open || now >= closes) {
    const why =
      t.status !== Status.Open
        ? `Task ${task} is ${statusName(t.status)}, not open, so it takes no attempts.`
        : `Task ${task} takes no more attempts: on a rule-graded task they close 50 minutes before its deadline, ${when(t.deadline)}, so a check, the hire and the delivery fit before it.`;
    if (options.dry) throw new Error(why);
    const before = savedAttempt(network, account, task, hash, dir, log);
    if (before !== undefined) {
      if (!options.wait) throw new Error(`${why} This file is attempt ${before.attempt}, saved here: --wait follows it, and delivers it if BrainChain hired this account for it.`);
      log(`${why} This file is attempt ${before.attempt}, sent before and saved here, so it is followed and nothing is sent.`);
      return follow(before);
    }
    // A file sent from another machine is not saved here, and the Lean check's list says whether it is the one that won.
    if (t.model.toLowerCase() !== workerId(account)) throw new Error(why);
    const checked = await checkedAttempts(network, task, fetcher).catch((error: unknown) => {
      throw new Error(`${why} The Lean check's list, which says whether this file is the one that passed, could not be read (${trimmed(reason(error))}). Run the command again shortly.`);
    });
    const pass = ownPass(checked, account);
    if (pass === undefined || pass.proofKeccak.toLowerCase() !== hash) throw new Error(`${why} This file is not the one the Lean check passed for this account, so it cannot be delivered for it.`);
    const passed: SavedAttempt = { text, hash, sha256, attempt: pass.attempt, receivedAt: unix(pass.arrivedAt) };
    if (!options.wait) throw new Error(`${why} This file is the one the Lean check passed for this account, attempt ${pass.attempt}: --wait delivers it.`);
    log(`${why} This file is the one the Lean check passed for this account, attempt ${pass.attempt}, so it is followed and nothing is sent.`);
    return follow(passed);
  }

  const { lean, title } = await checkRuleGraded(network, chain, task, t);
  const rules = rulesProblem(text);
  if (rules) {
    throw new Error(
      `The Lean check's rules refuse ${options.file} before Lean runs: ${rules}. Such a refusal keeps this account's slot for a day, so nothing was sent. The public check (${PUBLIC_CHECK}) runs every rule on your own machine.`,
    );
  }
  const message = attemptMessage(network.chainId, board, task, hash);
  log(`Task ${task} on ${network.name}, ${loggedTitle(title)}, is a rule-graded Lean task, open until ${when(t.deadline)}; attempts close at ${when(closes)}.`);
  log(`  Lean check  decl ${printable(lean.decl)}, kind ${lean.kind}, commit ${lean.commit}`);
  log(`  Statement   ${t.statementHash}, which the brief's block hashes to`);
  log(`  Account     ${account}; the Lean check takes attempts from any account but the poster, with or without a stake`);
  log(`  File        ${options.file}, ${grouped(BigInt(toBytes(text).byteLength), 0)} bytes`);
  log(`  SHA-256     ${sha256}`);
  log(`  keccak256   ${hash}`);
  log(`  Check       ${network.leanCheck}`);
  if (options.dry) {
    log(`The message it would sign:\n${message}`);
    log("dry run: nothing signed or sent.");
    return true;
  }

  privateDir(dir, log);
  const signature = await chain.wallet.signMessage({ message });
  const { status, receipt } = await sendToCheck(network, attemptBody(network, task, lean, text, signature), fetcher);
  const problems = checkReceiptProblems(network, receipt, { task, account, hash, sha256 });
  const state = printable(receipt.status);
  log(
    status === 202
      ? `Placed: attempt ${receipt.attempt} on task ${task}, received by the Lean check at ${printable(receipt.arrivedAt)}. That is its place in the order the check received attempts. Status: ${state}.`
      : `This file was already sent for task ${task} from this account: it is attempt ${receipt.attempt}, received at ${printable(receipt.arrivedAt)}, the same place as before. Status: ${state}.`,
  );
  if (problems.length === 0) log(`  Receipt     checks out: for this account, this file and task ${task} on this board`);
  log(`  Watch       ${checkListURL(network, task)}`);

  let sent: SavedAttempt | undefined;
  const binds = receipt.proofKeccak.toLowerCase() === hash && receipt.taskId === task.toString() && receipt.board.toLowerCase() === board.toLowerCase() && receipt.chainId === String(network.chainId);
  if (binds) {
    const received = unix(receipt.arrivedAt);
    sent = { text, hash, sha256, attempt: receipt.attempt, receivedAt: Number.isSafeInteger(received) && received > 0 ? received : Math.floor(Date.now() / 1000), key: receipt.key };
    try {
      log(`  Saved       ${saveAttempt(account, network, { task: task.toString(), board, chainId: network.chainId, checker: network.leanCheck }, sent, dir, (m) => log(`warning: ${m}`))}`);
    } catch (error) {
      log(`warning: the attempt could not be saved in ${dir} (${reason(error).replace(/\.$/, "")}). Send the same file again once the folder can be written to: it returns the same place, and is saved then.`);
    }
  } else {
    log(`warning: the Lean check's receipt binds another file or task, so this attempt was not saved. A hire for attempt ${receipt.attempt} pays only for the file it names.`);
  }
  if (problems.length > 0) {
    log(`warning: the receipt does not check out:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    log(`The attempt may still be recorded: ${checkListURL(network, task)} lists every attempt on the task, with its place and hashes.`);
  }
  log(
    `If this is the earliest attempt the Lean check passes, in the order it received them, BrainChain hires this account for task ${task}. Then ${cli(`submit-proof ${task} --file ${options.file} --wait`)} delivers this exact file, which the board pays once its verdict is proven.`,
  );
  if (!options.wait || sent === undefined) return problems.length === 0;
  return (await follow(sent)) && problems.length === 0;
}

/** This account's saved attempt of exactly this file on this board, if there is one. */
function savedAttempt(network: Network, account: Address, task: bigint, hash: Hex, dir: string, log: (line: string) => void): SavedAttempt | undefined {
  try {
    const saved = readAttempts(account, network, task.toString(), dir, (m) => log(`warning: ${m}`));
    if (!saved || saved.board !== network.contracts.taskBoard.toLowerCase() || saved.chainId !== network.chainId) return undefined;
    return saved.attempts.find((a) => a.hash === hash && a.key !== undefined);
  } catch {
    return undefined;
  }
}

/**
 * --wait on a rule-graded task: reads the attempt at the Lean check with its key, and the board, every `everyMs`;
 * says each change once; delivers the saved file exactly once when the board hires this account; and follows the
 * task to its payment. Resolves to true once paid, or when Ctrl-C stops the wait, and false when it cannot be paid.
 */
export async function followRuleGraded(
  network: Network,
  chain: ProofChain,
  ctx: { task: bigint; sent: SavedAttempt; file: string; dir: string; fetcher: typeof fetch; log: (line: string) => void; everyMs: number; stopping: () => boolean },
): Promise<boolean> {
  const { task, sent, log, stopping } = ctx;
  const account = chain.wallet.address;
  const id = workerId(account);
  const submit = submitOnce(network, chain, account, ctx.dir);
  const said = new Set<string>();
  let shown: string | undefined;
  let delivered = false;
  let trouble: string | undefined;
  /** A line said once, however often the loop finds it true again. */
  const once = (line: string) => {
    if (said.has(line)) return;
    said.add(line);
    log(line);
  };
  const note = (line: string) => {
    if (line !== trouble) log(line);
    trouble = line;
  };
  const pause = async () => {
    for (let left = ctx.everyMs; left > 0 && !stopping(); left -= 1_000) await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, left)));
  };
  // The attempts this account sent to the task: the one followed, and any saved from before, which can win as well.
  const known = (): SavedAttempt[] => {
    let saved: SavedAttempt[] = [];
    try {
      const file = readAttempts(account, network, task.toString(), ctx.dir, (m) => log(`warning: ${m}`));
      if (file && file.board === network.contracts.taskBoard.toLowerCase()) saved = file.attempts.filter((a) => a.key !== undefined);
    } catch {
      // The attempt followed is in hand either way.
    }
    return [...saved.filter((a) => a.sha256 !== sent.sha256), sent];
  };
  const ours = (t: BoardTask) => known().some((a) => a.hash === t.resultHash.toLowerCase());

  const deliver = async (): Promise<boolean | undefined> => {
    let checked: CheckedAttempt[];
    try {
      checked = await checkedAttempts(network, task, ctx.fetcher);
    } catch (error) {
      note(`could not read the Lean check's list, which names the file that passed (${trimmed(reason(error))}); trying again`);
      return undefined;
    }
    const pass = ownPass(checked, account);
    const chosen = fileOf(pass, known());
    if (chosen === undefined) {
      log(
        `BrainChain hired this account for task ${task}, but the file that passed the Lean check${pass ? `, attempt ${pass.attempt},` : ""} is not this one or another saved here, so nothing is delivered from here.`,
      );
      return false;
    }
    once(`hired: BrainChain hired this account for task ${task}, for attempt ${chosen.attempt}. Delivering its file exactly as it was sent, ${grouped(BigInt(toBytes(chosen.text).byteLength), 0)} bytes...`);
    try {
      const stored = await chain.publish(task, chosen.text);
      const tx = await submit(task, stored.hash, stored.uri, (hash) => log(`  sent ${hash}`));
      log(`delivered: ${tx}. BrainChain grades it by the Lean check's verdict next.`);
      delivered = true;
      return true;
    } catch (error) {
      if (error instanceof NotWaiting && (await chain.resultHash(task).catch(() => undefined))?.toLowerCase() === chosen.hash) {
        log(`delivered: task ${task} already holds this file as its result.`);
        delivered = true;
        return true;
      }
      if (error instanceof PermanentError) {
        log(`The delivery failed: ${trimmed(reason(error))}.`);
        return false;
      }
      note(`the delivery failed (${trimmed(reason(error))}); trying again`);
      return undefined;
    }
  };

  /** Follows the check until the board leaves Open; false when the attempt cannot win. */
  const checked = async (): Promise<boolean | undefined> => {
    let mine: CheckedAttempt;
    try {
      mine = await checkedAttempt(network, task, sent, ctx.fetcher);
    } catch (error) {
      note(`could not read the attempt at the Lean check (${trimmed(reason(error))}); trying again`);
      return undefined;
    }
    trouble = undefined;
    const line = checkLine(mine);
    if (line !== shown) log(line);
    shown = line;
    if (mine.status === "rejected") {
      const hold = mine.stage !== undefined && RULES_STAGES.has(mine.stage) ? RULES_HOLD_SEC : LEAN_HOLD_SEC;
      log(`This attempt cannot win. The account's slot stays in use for ${hold === RULES_HOLD_SEC ? "a day" : "an hour"} after the verdict, so it frees by ${when(BigInt(Math.floor(Date.now() / 1000) + hold))}.`);
      return false;
    }
    if (mine.status === "final") {
      log("This attempt cannot win. The check did not decide it, so the same file sent again takes a new place, at the end of the order.");
      return false;
    }
    if (mine.status === "refused") {
      log("This attempt cannot win: the Lean check refused it before any check.");
      return false;
    }
    if (mine.status === "superseded") {
      const checked = await checkedAttempts(network, task, ctx.fetcher).catch(() => undefined);
      if (checked === undefined) return undefined;
      const passed = fileOf(ownPass(checked, account), known());
      if (passed) {
        once(`Attempt ${passed.attempt}, also this account's and saved here, passed first; it is followed instead.`);
        return true;
      }
      log("This attempt cannot win: an earlier attempt passed first.");
      return false;
    }
    return true;
  };

  for (;;) {
    if (stopping()) {
      log(`Stopped waiting. The attempt stands: ${cli(`submit-proof ${task} --file ${ctx.file} --wait`)} follows it again, and delivers it if BrainChain hires this account.`);
      return true;
    }
    let t: BoardTask;
    let now: bigint;
    try {
      [t, now] = await Promise.all([chain.task(task), chain.now()]);
    } catch (error) {
      note(`could not read ${network.name} (${trimmed(reason(error))}); trying again`);
      await pause();
      continue;
    }
    const mine = t.model.toLowerCase() === id;
    if (t.status === Status.Open) {
      if (now >= t.deadline) {
        log(`Task ${task}'s deadline, ${when(t.deadline)}, passed without a hire for this account.`);
        return false;
      }
      const going = await checked();
      if (going === false) return false;
      await pause();
      continue;
    }
    if (!mine) {
      if (t.status === Status.Refunded) log(`Task ${task} closed: it was refunded to its poster without a hire for this account.`);
      else log(`Task ${task} was hired to another account, 0x${t.model.slice(-40)}, so this attempt did not win.`);
      return false;
    }
    if (t.status === Status.Hired) {
      if (now > t.deadline) {
        log(`Task ${task}'s deadline, ${when(t.deadline)}, passed before the delivery; the poster is refunded.`);
        return false;
      }
      const done = await deliver();
      if (done === false) return false;
      await pause();
      continue;
    }
    if (!ours(t)) {
      log(`Task ${task} is ${statusName(t.status)} with a result that is none of this account's attempts saved here, so the Lean check's verdict does not pay it.`);
      return false;
    }
    if (!delivered) log(`delivered: task ${task} holds this account's attempt as its result.`);
    delivered = true;
    if (t.status === Status.Graded) {
      once(t.accepted ? `graded: accepted on the Lean check's verdict. It pays once the dispute window closes.` : `graded: not accepted. This account may dispute the grade before the dispute window closes.`);
    } else if (t.status === Status.Disputed || t.status === Status.Ruled || t.status === Status.Appealed) {
      once(`Task ${task} is ${statusName(t.status)}; it is followed until it settles.`);
    } else if (t.status === Status.Paid) {
      const paid = await chain.settlement(task).catch(() => undefined);
      log(paid?.paid ? `paid: ${usdg(network, paid.amount)} for task ${task}.` : `paid: task ${task} is paid.`);
      return true;
    } else if (t.status === Status.Refunded) {
      log(`Task ${task} closed: it was refunded to its poster.`);
      return false;
    }
    await pause();
  }
}
