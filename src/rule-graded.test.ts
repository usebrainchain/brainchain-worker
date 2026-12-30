import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keccak256, recoverMessageAddress, toBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi, type Mock } from "vitest";

import { NotWaiting, Status, workerId, type HiredTask } from "./chain.js";
import { cli } from "./invoked.js";
import { leanBlockOf, rulesProblem, statementHashOf, type LeanTask } from "./lean.js";
import { TESTNET } from "./network.js";
import { attemptMessage, savedProof, submitOnce, submitProof, type BoardTask, type ProofChain, type SubmitOptions } from "./proof.js";
import { attemptBody, checkReceiptProblems, fileSha256, isRuleGraded, RULE_CLOSES_SEC, type CheckedAttempt, type CheckReceipt } from "./rule-graded.js";
import type { Snapshot } from "./standing.js";
import { deliveryLock, lock, readAttempts, saveAttempt, saveDelivery, type SavedAttempt } from "./state.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const solver = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const POSTER = "0x00000000000000000000000000000000000000Aa";
const OTHER = "0x00000000000000000000000000000000000000bB";
const NO_HASH: Hex = `0x${"0".repeat(64)}`;
const TX: Hex = `0x${"fe".repeat(32)}`;
const NOW = 1_800_000_000n;
const ARRIVED = 1_800_000_100;
const COMMIT = "4bd7b5d7e8f3c9a1b2c3d4e5f60718293a4b5c6d";
const BOARD = TESTNET.contracts.taskBoard;
const CHECK = TESTNET.leanCheck;
const LIST = `${CHECK}/attempts/${TESTNET.chainId}/${BOARD.toLowerCase()}/40`;
const KEY = "0123456789abcdef0123456789abcdef";

const PROOF = "import FormalConjectures.ErdosProblems.«1»\n\ntheorem OMA.solution : type_of% @Erdos1.erdos_1 := by\n  decide\n";
const LEAN: LeanTask = { decl: "Erdos1.erdos_1", commit: COMMIT, kind: "proof" };
// The block as a brief may write it: keys in any order, spaced. The statement hash is of the values, canonical.
const BRIEF = JSON.stringify({
  title: "Prove Erdős problem 1",
  brief: `Prove the statement below in Lean 4.\n\n\`\`\`lean check\n{ "kind": "proof", "decl": "Erdos1.erdos_1", "commit": "${COMMIT}" }\n\`\`\`\n`,
  levels: ["Accepted: the Lean kernel accepts the file as a proof of exactly this statement", "Not accepted"],
  passIndex: 0,
});
const STATEMENT = keccak256(toBytes(`{"commit":"${COMMIT}","decl":"Erdos1.erdos_1","kind":"proof"}`));
const dataURI = (text: string) => `data:application/json;base64,${Buffer.from(text).toString("base64")}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const dir = () => mkdtempSync(join(tmpdir(), "brainchain-rule-graded-"));
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Task 40, open and rule-graded, on a board that changes as `change` says on each read, and as a submit makes it. */
function fakeChain(options: { task?: Partial<BoardTask>; brief?: string; afterSubmit?: Partial<BoardTask>[]; submit?: () => Promise<void> } = {}) {
  const brief = options.brief ?? BRIEF;
  const board = {
    task: { poster: POSTER, deadline: NOW + 7_200n, status: Status.Open, model: NO_HASH, briefHash: keccak256(toBytes(brief)), resultHash: NO_HASH, statementHash: STATEMENT, accepted: false, ...options.task } as BoardTask,
  };
  const after = [...(options.afterSubmit ?? [])];
  let submitted = false;
  const chain = {
    wallet: { address: solver.address, signMessage: vi.fn((args: Parameters<typeof solver.signMessage>[0]) => solver.signMessage(args)) },
    now: vi.fn(async () => NOW),
    task: vi.fn(async () => {
      const next = submitted ? after.shift() : undefined;
      if (next) board.task = { ...board.task, ...next };
      return board.task;
    }),
    briefURI: vi.fn(async () => dataURI(brief)),
    standing: vi.fn(async (): Promise<Snapshot> => {
      throw new Error("a rule-graded attempt reads no stake");
    }),
    brain: vi.fn(async (): Promise<Hex> => {
      throw new Error("a rule-graded attempt has no brain receipt");
    }),
    publish: vi.fn(async (id: bigint, text: string) => ({ uri: `${TESTNET.service}/results/${id}/${keccak256(toBytes(text))}`, hash: keccak256(toBytes(text)) })),
    submit: vi.fn(async (_id: bigint, hash: Hex, _uri: string, sent: (tx: Hex) => void): Promise<Hex> => {
      sent(TX);
      await options.submit?.();
      board.task = { ...board.task, status: Status.Submitted, resultHash: hash };
      submitted = true;
      return TX;
    }),
    landed: vi.fn(async (): Promise<boolean | undefined> => true),
    resultHash: vi.fn(async () => board.task.resultHash),
    settlement: vi.fn(async () => (board.task.status === Status.Paid ? { paid: true as const, amount: 975_000n, at: NOW + 90_000n } : undefined)),
  } satisfies ProofChain;
  return { chain, board };
}

const view = (text: string, fields: Partial<CheckedAttempt> = {}): CheckedAttempt => ({
  chainId: String(TESTNET.chainId),
  board: BOARD.toLowerCase(),
  taskId: "40",
  attempt: 3,
  solver: solver.address.toLowerCase(),
  proofKeccak: keccak256(toBytes(text)),
  proofSha256: sha256(text),
  arrivedAt: new Date(ARRIVED * 1000).toISOString(),
  status: "queued",
  ...fields,
});
const receipt = (text: string, fields: Partial<CheckReceipt> = {}): CheckReceipt => ({ ...view(text), key: KEY, ...fields });

/**
 * The Lean check's routes: `answer` for each attempt posted, `mine` for each read of attempt 3 with its key and `list`
 * for each read of the task's list, one at a time with the last repeating. `seen` is called with each `mine` served.
 */
function fakeCheck(answer: (body: Record<string, string>) => Response | Promise<Response>, views: { mine?: (CheckedAttempt | Response)[]; list?: (CheckedAttempt[] | Response)[]; seen?: (index: number) => void } = {}) {
  const posts: Record<string, string>[] = [];
  let mine = 0;
  let list = 0;
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST" && url === `${CHECK}/attempts`) {
      const body = JSON.parse(String(init.body)) as Record<string, string>;
      posts.push(body);
      return answer(body);
    }
    if (url === `${LIST}/3?key=${KEY}` && views.mine) {
      const index = Math.min(mine++, views.mine.length - 1);
      views.seen?.(index);
      const next = views.mine[index]!;
      return next instanceof Response ? next : json(next);
    }
    if (url === LIST && views.list) {
      const next = views.list[Math.min(list++, views.list.length - 1)]!;
      return next instanceof Response ? next : json({ chainId: String(TESTNET.chainId), board: BOARD.toLowerCase(), taskId: "40", statementHash: STATEMENT, attempts: next });
    }
    return json({ error: "Not found" }, 404);
  });
  return { fetcher: fetcher as unknown as typeof fetch, calls: fetcher, posts };
}

const takes = (status = 202, fields: Partial<CheckReceipt> = {}) => fakeCheck(({ proofBase64 }) => json(receipt(Buffer.from(proofBase64!, "base64").toString("utf8"), fields), status));

type Log = Mock<(line: string) => void>;
const options = (log: Log, fields: Partial<SubmitOptions> = {}): SubmitOptions => ({
  task: 40n,
  text: PROOF,
  file: "Proof.lean",
  wait: false,
  dry: false,
  secrets: [],
  log,
  dir: dir(),
  everyMs: 0,
  ...fields,
});
const printed = (log: Log) => log.mock.calls.map(([line]) => line);
/** What --wait printed after it began waiting. */
const followed = (log: Log) => printed(log).slice(printed(log).findIndex((line) => line.startsWith("Waiting for the check")) + 1);

describe("isRuleGraded", () => {
  it("is a task with a statement hash, which only a set 3.7.0 board gives", () => {
    expect(isRuleGraded({ statementHash: STATEMENT })).toBe(true);
    expect(isRuleGraded({ statementHash: NO_HASH })).toBe(false);
    expect(isRuleGraded({})).toBe(false);
  });
});

describe("the attempt message and the statement hash", () => {
  it("signs exactly these bytes, which recover the account", async () => {
    const hash = keccak256(toBytes(PROOF));
    const message = attemptMessage(TESTNET.chainId, BOARD, 40n, hash);
    expect(Buffer.from(message, "utf8")).toEqual(Buffer.from(`BrainChain lean attempt v1\nchain 274630\nboard ${BOARD.toLowerCase()}\ntask 40\nhash ${hash}`, "utf8"));
    expect(await recoverMessageAddress({ message, signature: await solver.signMessage({ message }) })).toBe(solver.address);
  });

  it("hashes the brief's lean check line as canonical JSON, whatever order and spacing the brief writes it in", () => {
    const lean = leanBlockOf(JSON.parse(BRIEF).brief as string);
    expect(lean).toEqual(LEAN);
    expect(statementHashOf(lean as LeanTask)).toBe(STATEMENT);
    expect(statementHashOf({ ...LEAN, kind: "disproof" })).not.toBe(STATEMENT);
  });
});

describe("attemptBody", () => {
  it("sends the brief's block, the file's bytes as canonical base64, and the signature, with the chain and task as decimal strings", () => {
    const text = "\uFEFFimport Mathlib\r\n-- ∀ ε > 0\r\ntheorem t : True := trivial";
    const body = JSON.parse(attemptBody(TESTNET, 40n, LEAN, text, `0x${"ab".repeat(65)}`)) as Record<string, string>;
    expect(Object.keys(body)).toEqual(["chainId", "board", "taskId", "decl", "commit", "kind", "proofBase64", "signature"]);
    expect(body).toMatchObject({ chainId: "274630", board: BOARD.toLowerCase(), taskId: "40", decl: "Erdos1.erdos_1", commit: COMMIT, kind: "proof", signature: `0x${"ab".repeat(65)}` });
    const bytes = Buffer.from(body.proofBase64!, "base64");
    expect(bytes).toEqual(Buffer.from(text, "utf8"));
    expect(bytes.toString("base64")).toBe(body.proofBase64);
    expect(keccak256(bytes)).toBe(keccak256(toBytes(text)));
  });
});

describe("checkReceiptProblems", () => {
  const mine = { task: 40n, account: solver.address, hash: keccak256(toBytes(PROOF)), sha256: fileSha256(PROOF) };

  it("passes a receipt for this chain, board, task, account and file", () => {
    expect(checkReceiptProblems(TESTNET, receipt(PROOF), mine)).toEqual([]);
    expect(checkReceiptProblems(TESTNET, receipt(PROOF, { board: BOARD, proofKeccak: mine.hash.toUpperCase().replace("0X", "0x"), solver: solver.address }), mine)).toEqual([]);
  });

  it("names each field that binds something else", () => {
    const wrong: [Partial<CheckReceipt>, string][] = [
      [{ chainId: "274663" }, 'it is for chain "274663", not 274630'],
      [{ board: OTHER }, `it is for the task board "${OTHER}", not ${BOARD.toLowerCase()}`],
      [{ taskId: "41" }, 'it is for task "41", not 40'],
      [{ solver: OTHER }, `it names the account "${OTHER}", not this one, ${solver.address}`],
      [{ proofKeccak: keccak256(toBytes("other")) }, `its keccak256 is "${keccak256(toBytes("other"))}", not this file's ${mine.hash}`],
      [{ proofSha256: sha256("other") }, `its SHA-256 is "${sha256("other")}", not this file's ${mine.sha256}`],
    ];
    for (const [fields, problem] of wrong) expect(checkReceiptProblems(TESTNET, receipt(PROOF, fields), mine)).toEqual([problem]);
  });
});

describe("rulesProblem", () => {
  it("refuses what the Lean check's rules refuse before Lean runs, and passes a plain file", () => {
    expect(rulesProblem(PROOF)).toBeUndefined();
    expect(rulesProblem("import Mathlib\r\ntheorem t : True := trivial")).toBeUndefined();
    expect(rulesProblem("```lean\nimport Mathlib\n```\n")).toMatch(/^it is one fenced code block/);
    expect(rulesProblem("\uFEFFimport Mathlib\n")).toMatch(/^it starts with a byte order mark/);
    expect(rulesProblem("-- a proof\nimport Mathlib\n")).toMatch(/^it must start with the import/);
    expect(rulesProblem("import Mathlib\n\ntheorem t : True := by\n\ttrivial\n")).toBe("line 4 holds a tab, and the rules refuse control and invisible characters other than line breaks");
    expect(rulesProblem("import Mathlib\ntheorem t\u200B : True := trivial\n")).toBe("line 2 holds U+200B, and the rules refuse control and invisible characters other than line breaks");
    expect(rulesProblem("import Mathlib\n\u0000")).toMatch(/^line 2 holds U\+0000/);
  });
});

describe("submit-proof on a rule-graded task", () => {
  it("reads the task once, and checks it, the brief and the file with --dry, reading no stake and sending nothing", async () => {
    const { chain } = fakeChain();
    const check = takes();
    const log: Log = vi.fn();
    expect(await submitProof(TESTNET, chain, options(log, { dry: true, fetcher: check.fetcher }))).toBe(true);
    expect(check.calls).not.toHaveBeenCalled();
    expect(chain.standing).not.toHaveBeenCalled();
    expect(chain.wallet.signMessage).not.toHaveBeenCalled();
    expect(chain.task).toHaveBeenCalledTimes(1);
    const hash = keccak256(toBytes(PROOF));
    expect(printed(log)).toEqual([
      'Task 40 on BrainChain testnet, "Prove Erdős problem 1", is a rule-graded Lean task, open until 2027-01-15T10:00:00Z; attempts close at 2027-01-15T09:10:00Z.',
      `  Lean check  decl Erdos1.erdos_1, kind proof, commit ${COMMIT}`,
      `  Statement   ${STATEMENT}, which the brief's block hashes to`,
      `  Account     ${solver.address}; the Lean check takes attempts from any account but the poster, with or without a stake`,
      `  File        Proof.lean, ${Buffer.byteLength(PROOF)} bytes`,
      `  SHA-256     ${sha256(PROOF)}`,
      `  keccak256   ${hash}`,
      `  Check       ${CHECK}`,
      `The message it would sign:\n${attemptMessage(TESTNET.chainId, BOARD, 40n, hash)}`,
      "dry run: nothing signed or sent.",
    ]);
  });

  it("sends the attempt to the Lean check, checks the receipt and saves the attempt with its key", async () => {
    const { chain } = fakeChain();
    const check = takes();
    const log: Log = vi.fn();
    const opts = options(log, { fetcher: check.fetcher });
    expect(await submitProof(TESTNET, chain, opts)).toBe(true);
    expect(check.posts).toHaveLength(1);
    const body = check.posts[0]!;
    expect(body).toMatchObject({ chainId: "274630", board: BOARD.toLowerCase(), taskId: "40", decl: LEAN.decl, commit: COMMIT, kind: "proof" });
    const hash = keccak256(toBytes(PROOF));
    expect(await recoverMessageAddress({ message: attemptMessage(TESTNET.chainId, BOARD, 40n, hash), signature: body.signature as Hex })).toBe(solver.address);
    expect(chain.publish).not.toHaveBeenCalled();
    expect(printed(log)).toContain(`Placed: attempt 3 on task 40, received by the Lean check at ${new Date(ARRIVED * 1000).toISOString()}. That is its place in the order the check received attempts. Status: queued.`);
    expect(printed(log)).toContain("  Receipt     checks out: for this account, this file and task 40 on this board");
    expect(printed(log)).toContain(`  Watch       ${LIST}`);
    expect(readAttempts(solver.address, TESTNET, "40", opts.dir)).toEqual({
      task: "40",
      board: BOARD.toLowerCase(),
      chainId: TESTNET.chainId,
      checker: CHECK,
      attempts: [{ text: PROOF, hash, sha256: sha256(PROOF), attempt: 3, receivedAt: ARRIVED, key: KEY }],
    });
  });

  it("says the same file from this account keeps its place", async () => {
    const { chain } = fakeChain();
    const log: Log = vi.fn();
    expect(await submitProof(TESTNET, chain, options(log, { fetcher: takes(200, { status: "running" }).fetcher }))).toBe(true);
    expect(printed(log)).toContain(`This file was already sent for task 40 from this account: it is attempt 3, received at ${new Date(ARRIVED * 1000).toISOString()}, the same place as before. Status: running.`);
  });

  it("does not save a receipt that binds another file, and warns of one that names another account", async () => {
    const other = fakeChain();
    const log: Log = vi.fn();
    const opts = options(log, { fetcher: takes(202, { proofKeccak: keccak256(toBytes("other")) }).fetcher });
    expect(await submitProof(TESTNET, other.chain, opts)).toBe(false);
    expect(readAttempts(solver.address, TESTNET, "40", opts.dir)).toBeUndefined();
    expect(printed(log)).toContain("warning: the Lean check's receipt binds another file or task, so this attempt was not saved. A hire for attempt 3 pays only for the file it names.");

    const named = fakeChain();
    const log2: Log = vi.fn();
    const opts2 = options(log2, { fetcher: takes(202, { solver: OTHER }).fetcher });
    expect(await submitProof(TESTNET, named.chain, opts2)).toBe(false);
    expect(readAttempts(solver.address, TESTNET, "40", opts2.dir)?.attempts).toHaveLength(1);
    expect(printed(log2).join("\n")).toContain(`warning: the receipt does not check out:\n  - it names the account "${OTHER}", not this one, ${solver.address}`);
  });

  it("refuses before it signs anything when the task, the brief or the file rules the attempt out", async () => {
    const cases: [Parameters<typeof fakeChain>[0], string, string][] = [
      [{ task: { status: Status.Hired } }, PROOF, "Task 40 is hired, not open, so it takes no attempts."],
      [{ task: { deadline: NOW + RULE_CLOSES_SEC } }, PROOF, "Task 40 takes no more attempts: on a rule-graded task they close 50 minutes before its deadline, 2027-01-15T08:50:00Z, so a check, the hire and the delivery fit before it."],
      [{ task: { poster: solver.address } }, PROOF, "This account posted task 40, and a poster may not send attempts for its own task."],
      [{ task: { statementHash: keccak256(toBytes("another statement")) } }, PROOF, `Task 40 pins statement ${keccak256(toBytes("another statement"))}, and its brief's lean check block hashes to ${STATEMENT}, so the Lean check would refuse any attempt at it.`],
      [{ brief: JSON.stringify({ title: "Prove it", brief: "Prove it in Lean.", levels: ["Yes", "No"], passIndex: 0 }) }, PROOF, "Task 40 is rule-graded, but its brief has no lean check block to send with an attempt."],
      [{}, "```lean\nimport Mathlib\n```\n", "The Lean check's rules refuse Proof.lean before Lean runs: it is one fenced code block"],
      [{}, "import Mathlib\n\ttheorem t : True := trivial\n", "The Lean check's rules refuse Proof.lean before Lean runs: line 2 holds a tab"],
    ];
    for (const [setup, text, said] of cases) {
      const { chain } = fakeChain(setup);
      const check = takes();
      await expect(submitProof(TESTNET, chain, options(vi.fn(), { text, fetcher: check.fetcher })), said).rejects.toThrow(said);
      expect(check.calls).not.toHaveBeenCalled();
      expect(chain.wallet.signMessage).not.toHaveBeenCalled();
    }
    // One second more than the close is still in time.
    const { chain } = fakeChain({ task: { deadline: NOW + RULE_CLOSES_SEC + 1n } });
    expect(await submitProof(TESTNET, chain, options(vi.fn(), { fetcher: takes().fetcher }))).toBe(true);
  });

  it("says each refusal and limit in the Lean check's words, and what a door that takes no attempts answers", async () => {
    const said = (status: number, error: string) => fakeCheck(() => json({ error }, status));
    const cases: [ReturnType<typeof fakeCheck>, string][] = [
      [said(400, "proofBase64 is not canonical base64"), "The Lean check refused the attempt (400): proofBase64 is not canonical base64."],
      [said(403, `${solver.address.toLowerCase()} posted task 40 and cannot send attempts for it`), `The Lean check refused the attempt (403): ${solver.address.toLowerCase()} posted task 40 and cannot send attempts for it.`],
      [said(403, "Task 40 records a solve on BrainChain's problem board, so only the claimant's wallet may send attempts for it"), "The Lean check refused the attempt (403): Task 40 records a solve on BrainChain's problem board, so only the claimant's wallet may send attempts for it."],
      [said(404, "This checker takes attempts for BrainChain's boards only: 274663:0xa5645907327fe38667e3669f232bed4f146ac49b"), "The Lean check refused the attempt (404): This checker takes attempts for BrainChain's boards only: 274663:0xa5645907327fe38667e3669f232bed4f146ac49b."],
      [said(404, "Task 40 does not exist on this board"), "The Lean check refused the attempt (404): Task 40 does not exist on this board."],
      [said(409, "This file was already sent for task 40 by another account"), "The Lean check refused the attempt (409): This file was already sent for task 40 by another account."],
      [said(409, "Task 40 is no longer open"), "The Lean check refused the attempt (409): Task 40 is no longer open."],
      [said(409, "Task 40 takes no more attempts: they close 50 minutes before its deadline, so a check, the hire and the delivery fit before it"), "(409): Task 40 takes no more attempts: they close 50 minutes before its deadline"],
      [said(413, "The file must be 1 to 524,288 bytes"), "The Lean check refused the attempt (413): The file must be 1 to 524,288 bytes."],
      [said(503, "The chain could not be read just now. Send the attempt again shortly."), "The Lean check refused the attempt (503): The chain could not be read just now. Send the attempt again shortly."],
      [said(503, "This board does not take this checker's verdicts at the moment, so an attempt here could not be paid"), "(503): This board does not take this checker's verdicts at the moment, so an attempt here could not be paid. Send it again later."],
      [said(404, "Not found"), "The Lean check at lean-check.usebrainchain.com does not take attempts on rule-graded tasks (404). --checker or BRAINCHAIN_LEAN_CHECK_URL names another."],
      [fakeCheck(() => new Response("<html>gone</html>", { status: 404 })), "The Lean check at lean-check.usebrainchain.com does not take attempts on rule-graded tasks (404)."],
      [fakeCheck(() => new Response("<html>bad gateway</html>", { status: 502 })), "The Lean check at lean-check.usebrainchain.com answered 502 with no reason of its own. Send it again: the same file from this account returns the same place if it arrived."],
      [fakeCheck(() => json({ attempt: 3 }, 202)), "The Lean check answered 202 without a receipt this version can read. The attempt may be recorded."],
      [fakeCheck(() => Promise.reject(new TypeError("fetch failed"))), "Could not reach the Lean check at lean-check.usebrainchain.com."],
    ];
    const limits = [
      `${solver.address.toLowerCase()} may have 1 attempt waiting for a check, and 1 is in use. A rejection frees its slot at 2027-01-15T09:00:00.000Z.`,
      `${solver.address.toLowerCase()} has sent 3 attempts for task 40, the most one account may. Run the public check before sending another file`,
      "Task 40 has taken 24 attempts from unstaked accounts, the most it takes",
      "Task 40 has 3 attempts waiting for a check. Send yours when one is decided",
      "The checker has 12 attempts from unstaked accounts waiting. Send yours when one is decided",
      "The checker has taken 96 attempts from unstaked accounts today (UTC). Send yours tomorrow",
    ];
    for (const limit of limits) cases.push([said(429, limit), `The Lean check refused the attempt (429): ${limit.replace(/\.?$/, ".")} A refused attempt is not counted, so send it again once that limit frees.`]);
    for (const [check, message] of cases) {
      const { chain } = fakeChain();
      const opts = options(vi.fn(), { fetcher: check.fetcher });
      await expect(submitProof(TESTNET, chain, opts), message).rejects.toThrow(message);
      expect(readAttempts(solver.address, TESTNET, "40", opts.dir)).toBeUndefined();
    }
  });

  it("sends to the Lean check the network or --checker names", async () => {
    const network = { ...TESTNET, leanCheck: "http://127.0.0.1:8790" };
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body)) as { proofBase64: string };
      expect(String(input)).toBe("http://127.0.0.1:8790/attempts");
      return json(receipt(Buffer.from(body.proofBase64, "base64").toString("utf8")), 202);
    });
    const log: Log = vi.fn();
    expect(await submitProof(network, fakeChain().chain, options(log, { fetcher: fetcher as unknown as typeof fetch }))).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(printed(log)).toContain(`  Watch       http://127.0.0.1:8790/attempts/274630/${BOARD.toLowerCase()}/40`);
  });

  it("sends a plain Lean task on a set 3.7.0 board to the brain, as before", async () => {
    const { chain } = fakeChain({ task: { statementHash: NO_HASH } });
    const fetcher = vi.fn(async () => json({ error: "Task 40 is not an open Lean task on this board." }, 409));
    const stake = { allowed: true, w: { staked: 10n ** 21n }, min: 10n ** 21n, applications: [], change: undefined, pending: false } as unknown as Snapshot;
    chain.standing.mockImplementation(async () => stake);
    await expect(submitProof(TESTNET, chain, options(vi.fn(), { fetcher: fetcher as unknown as typeof fetch }))).rejects.toThrow("The service refused the attempt (409): Task 40 is not an open Lean task on this board.");
    expect(fetcher).toHaveBeenCalledWith(`${TESTNET.service}/lean/attempts`, expect.objectContaining({ method: "POST" }));
  });
});

describe("submit-proof --wait on a rule-graded task", () => {
  const hash = keccak256(toBytes(PROOF));
  const mine = (fields: Partial<CheckedAttempt> = {}) => view(PROOF, fields);
  const hiredToMe = { status: Status.Hired, model: workerId(solver.address) };
  const graded = { status: Status.Graded, accepted: true };
  const paid = { status: Status.Paid };

  it("follows the attempt through the check, delivers the file once when hired, and follows the task until it is paid", async () => {
    const { chain, board } = fakeChain({ afterSubmit: [graded, paid] });
    const views = [mine(), mine({ status: "running" }), mine({ status: "running" }), mine({ status: "accepted" })];
    const check = fakeCheck(({ proofBase64 }) => json(receipt(Buffer.from(proofBase64!, "base64").toString("utf8")), 202), {
      mine: views,
      list: [[mine({ status: "accepted" })]],
      seen: (index) => {
        if (index === views.length - 1) board.task = { ...board.task, ...hiredToMe };
      },
    });
    const log: Log = vi.fn();
    const opts = options(log, { wait: true, fetcher: check.fetcher });
    expect(await submitProof(TESTNET, chain, opts)).toBe(true);
    expect(followed(log)).toEqual([
      "attempt 3: queued for the Lean check",
      "attempt 3: checking",
      "attempt 3: passed the Lean check; BrainChain hires this account by rule next",
      `hired: BrainChain hired this account for task 40, for attempt 3. Delivering its file exactly as it was sent, ${Buffer.byteLength(PROOF)} bytes...`,
      `  sent ${TX}`,
      `delivered: ${TX}. BrainChain grades it by the Lean check's verdict next.`,
      "graded: accepted on the Lean check's verdict. It pays once the dispute window closes.",
      "paid: 0.975 tUSDG for task 40.",
    ]);
    expect(chain.publish).toHaveBeenCalledExactlyOnceWith(40n, PROOF);
    expect(chain.submit).toHaveBeenCalledTimes(1);
    expect(chain.submit.mock.calls[0]!.slice(0, 2)).toEqual([40n, hash]);
    expect(readAttempts(solver.address, TESTNET, "40", opts.dir)?.delivery?.tx).toBe(TX);
    expect(existsSync(deliveryLock(solver.address, TESTNET, "40", opts.dir))).toBe(false);
  });

  it("says why a rejected attempt cannot win, and how long its slot is held", async () => {
    const verdict = (stage: string, why: string) => JSON.stringify({ version: 4, outcome: "rejected", stage, reason: why });
    const cases: [CheckedAttempt, string[]][] = [
      [
        mine({ status: "rejected", stage: "lint", verdict: verdict("lint", "the file uses sorry") }),
        ["attempt 3: rejected at stage lint because the file uses sorry", "This attempt cannot win. The account's slot stays in use for a day after the verdict, so it frees by 2027-01-16T08:00:00Z."],
      ],
      [
        mine({ status: "rejected", stage: "lean", verdict: verdict("lean", "Lean's kernel rejected the proof.") }),
        ["attempt 3: rejected at stage lean because Lean's kernel rejected the proof", "This attempt cannot win. The account's slot stays in use for an hour after the verdict, so it frees by 2027-01-15T09:00:00Z."],
      ],
      [
        mine({ status: "final", reason: "the session timed out" }),
        ["attempt 3: undecided for the last time (the session timed out)", "This attempt cannot win. The check did not decide it, so the same file sent again takes a new place, at the end of the order."],
      ],
      [mine({ status: "refused", reason: "attempt 3 on task 40 is another attempt" }), ["attempt 3: refused by the Lean check (attempt 3 on task 40 is another attempt)", "This attempt cannot win: the Lean check refused it before any check."]],
    ];
    vi.useFakeTimers({ now: Number(NOW) * 1000, toFake: ["Date"] });
    try {
      for (const [seen, lines] of cases) {
        const { chain } = fakeChain();
        const check = fakeCheck(() => json(receipt(PROOF), 202), { mine: [seen], list: [[seen]] });
        const log: Log = vi.fn();
        expect(await submitProof(TESTNET, chain, options(log, { wait: true, fetcher: check.fetcher }))).toBe(false);
        expect(followed(log)).toEqual(lines);
        expect(chain.submit).not.toHaveBeenCalled();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits through an undecided check, and follows its own earlier attempt that passed when this one is superseded", async () => {
    const earlier = "import Mathlib\n\ntheorem OMA.solution : True := trivial\n";
    const { chain, board } = fakeChain({ afterSubmit: [paid] });
    const opts = options(vi.fn(), { wait: true });
    const before: SavedAttempt = { text: earlier, hash: keccak256(toBytes(earlier)), sha256: sha256(earlier), attempt: 2, receivedAt: ARRIVED - 10, key: "f".repeat(32) };
    saveAttempt(solver.address, TESTNET, { task: "40", board: BOARD, chainId: TESTNET.chainId, checker: CHECK }, before, opts.dir);
    const passed = view(earlier, { attempt: 2, status: "accepted" });
    const views = [mine({ status: "undecided", reason: "the host restarted", retryAt: "2027-01-15T08:15:00.000Z" }), mine({ status: "superseded", reason: "attempt 2 on this task passed first" })];
    let reads = 0;
    const check = fakeCheck(() => json(receipt(PROOF), 202), {
      mine: views,
      list: [[passed, mine({ status: "superseded" })]],
      seen: (index) => {
        if (index === 1 && ++reads === 2) board.task = { ...board.task, ...hiredToMe };
      },
    });
    const log: Log = vi.fn();
    expect(await submitProof(TESTNET, chain, { ...opts, log, fetcher: check.fetcher })).toBe(true);
    expect(followed(log)).toEqual([
      "attempt 3: undecided (the host restarted); the check runs it again at 2027-01-15T08:15:00.000Z",
      "attempt 3: superseded: attempt 2 on this task passed first",
      "Attempt 2, also this account's and saved here, passed first; it is followed instead.",
      `hired: BrainChain hired this account for task 40, for attempt 2. Delivering its file exactly as it was sent, ${Buffer.byteLength(earlier)} bytes...`,
      `  sent ${TX}`,
      `delivered: ${TX}. BrainChain grades it by the Lean check's verdict next.`,
      "paid: 0.975 tUSDG for task 40.",
    ]);
    expect(chain.publish).toHaveBeenCalledExactlyOnceWith(40n, earlier);
  });

  it("ends when another attempt wins, the task is hired to another account or refunded, or the deadline passes", async () => {
    const cases: [Partial<BoardTask>, CheckedAttempt, string][] = [
      [{}, mine({ status: "superseded", reason: "attempt 1 on this task passed first" }), "This attempt cannot win: an earlier attempt passed first."],
      [{ status: Status.Hired, model: workerId(OTHER) }, mine(), `Task 40 was hired to another account, ${OTHER.toLowerCase()}, so this attempt did not win.`],
      [{ status: Status.Refunded }, mine(), "Task 40 closed: it was refunded to its poster without a hire for this account."],
      [{ deadline: NOW }, mine(), "Task 40's deadline, 2027-01-15T08:00:00Z, passed without a hire for this account."],
    ];
    for (const [later, seen, last] of cases) {
      const { chain, board } = fakeChain();
      const check = fakeCheck(() => json(receipt(PROOF), 202), { mine: [seen], list: [[view("another file", { attempt: 1, solver: OTHER.toLowerCase(), status: "accepted" }), seen]], seen: () => (board.task = { ...board.task, ...later }) });
      const log: Log = vi.fn();
      expect(await submitProof(TESTNET, chain, options(log, { wait: true, fetcher: check.fetcher })), last).toBe(false);
      expect(printed(log).at(-1)).toBe(last);
      expect(chain.submit).not.toHaveBeenCalled();
    }
  });

  it("stops at Ctrl-C with the attempt standing, and picks it up again after the hire without sending it", async () => {
    const { chain, board } = fakeChain({ afterSubmit: [graded, paid] });
    const check = fakeCheck(() => json(receipt(PROOF), 202), { mine: [mine()], list: [[mine({ status: "accepted" })]] });
    const log: Log = vi.fn();
    let stop = false;
    const opts = options(log, { wait: true, fetcher: check.fetcher, stopping: () => stop });
    check.calls.mockImplementationOnce(async (input, init) => {
      stop = true;
      return json(receipt(Buffer.from((JSON.parse(String(init!.body)) as { proofBase64: string }).proofBase64, "base64").toString("utf8")), 202);
    });
    expect(await submitProof(TESTNET, chain, opts)).toBe(true);
    expect(printed(log).at(-1)).toBe(`Stopped waiting. The attempt stands: ${cli("submit-proof 40 --file Proof.lean --wait")} follows it again, and delivers it if BrainChain hires this account.`);

    board.task = { ...board.task, ...hiredToMe };
    const without: Log = vi.fn();
    await expect(submitProof(TESTNET, chain, { ...opts, log: without, wait: false, stopping: () => false })).rejects.toThrow(
      "Task 40 is hired, not open, so it takes no attempts. This file is attempt 3, saved here: --wait follows it, and delivers it if BrainChain hired this account for it.",
    );
    const again: Log = vi.fn();
    expect(await submitProof(TESTNET, chain, { ...opts, log: again, stopping: () => false })).toBe(true);
    expect(check.calls.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(printed(again)[0]).toBe("Task 40 is hired, not open, so it takes no attempts. This file is attempt 3, sent before and saved here, so it is followed and nothing is sent.");
    expect(followed(again)).toEqual([
      `hired: BrainChain hired this account for task 40, for attempt 3. Delivering its file exactly as it was sent, ${Buffer.byteLength(PROOF)} bytes...`,
      `  sent ${TX}`,
      `delivered: ${TX}. BrainChain grades it by the Lean check's verdict next.`,
      "graded: accepted on the Lean check's verdict. It pays once the dispute window closes.",
      "paid: 0.975 tUSDG for task 40.",
    ]);
    expect(chain.submit).toHaveBeenCalledTimes(1);
  });

  it("does not deliver a result already on the board again, and does not pay a result that is none of its attempts", async () => {
    const delivered = fakeChain({ task: { ...hiredToMe, status: Status.Graded, accepted: true, resultHash: hash }, afterSubmit: [] });
    delivered.chain.task.mockImplementationOnce(async () => delivered.board.task);
    const opts = options(vi.fn(), { wait: true });
    saveAttempt(solver.address, TESTNET, { task: "40", board: BOARD, chainId: TESTNET.chainId, checker: CHECK }, { text: PROOF, hash, sha256: sha256(PROOF), attempt: 3, receivedAt: ARRIVED, key: KEY }, opts.dir);
    let reads = 0;
    delivered.chain.task.mockImplementation(async () => (++reads > 2 ? { ...delivered.board.task, status: Status.Paid } : delivered.board.task));
    const log: Log = vi.fn();
    expect(await submitProof(TESTNET, delivered.chain, { ...opts, log, fetcher: fakeCheck(() => json({}, 500)).fetcher })).toBe(true);
    expect(followed(log)).toEqual(["delivered: task 40 holds this account's attempt as its result.", "graded: accepted on the Lean check's verdict. It pays once the dispute window closes.", "paid: task 40 is paid."]);
    expect(delivered.chain.submit).not.toHaveBeenCalled();

    const other = fakeChain({ task: { ...hiredToMe, status: Status.Submitted, resultHash: keccak256(toBytes("another result")) } });
    const log2: Log = vi.fn();
    expect(await submitProof(TESTNET, other.chain, { ...opts, log: log2, fetcher: fakeCheck(() => json({}, 500)).fetcher })).toBe(false);
    expect(printed(log2).at(-1)).toBe("Task 40 is delivered with a result that is none of this account's attempts saved here, so the Lean check's verdict does not pay it.");
  });
});

describe("submitOnce", () => {
  const task = 40n;
  const hash = keccak256(toBytes(PROOF));
  const saved = (folder: string) => saveAttempt(solver.address, TESTNET, { task: "40", board: BOARD, chainId: TESTNET.chainId, checker: CHECK }, { text: PROOF, hash, sha256: sha256(PROOF), attempt: 3, receivedAt: ARRIVED, key: KEY }, folder);

  it("waits while another process, run or submit-proof --wait, holds the task's delivery lock", async () => {
    const folder = dir();
    saved(folder);
    const { chain } = fakeChain({ task: { status: Status.Hired, model: workerId(solver.address) } });
    const file = deliveryLock(solver.address, TESTNET, "40", folder);
    // The parent process stands in for the other run: alive, in this PID space, and its lock just touched.
    const probe = join(folder, "probe.lock");
    lock(probe)();
    const release = lock(probe);
    const space = (JSON.parse(readFileSync(probe, "utf8")) as { space: string }).space;
    release();
    writeFileSync(file, JSON.stringify({ pid: process.ppid, space }));
    const send = submitOnce(TESTNET, chain, solver.address, folder);
    await expect(send(task, hash, "uri", () => undefined)).rejects.toThrow("another process of this worker is delivering task 40 just now");
    expect(chain.submit).not.toHaveBeenCalled();
    rmSync(file);
    expect(await send(task, hash, "uri", () => undefined)).toBe(TX);
    expect(existsSync(file)).toBe(false);
  });

  it("sends one submit when two deliveries of the task overlap, since the second finds the first's recorded and landed", async () => {
    const folder = dir();
    saved(folder);
    let finish = () => {};
    const { chain } = fakeChain({ task: { status: Status.Hired, model: workerId(solver.address) }, submit: () => new Promise<void>((resolve) => (finish = resolve)) });
    const first = submitOnce(TESTNET, chain, solver.address, folder)(task, hash, "uri", () => undefined);
    await vi.waitFor(() => expect(chain.submit).toHaveBeenCalledTimes(1));
    await expect(submitOnce(TESTNET, chain, solver.address, folder)(task, hash, "uri", () => undefined)).rejects.toThrow(NotWaiting);
    finish();
    expect(await first).toBe(TX);
    expect(chain.submit).toHaveBeenCalledTimes(1);
    expect(chain.landed).toHaveBeenCalledWith(TX, 30_000);
  });

  it("waits on a recorded submit that has not landed, and sends again only once it failed or was dropped", async () => {
    const folder = dir();
    saved(folder);
    const { chain } = fakeChain({ task: { status: Status.Hired, model: workerId(solver.address) } });
    const send = submitOnce(TESTNET, chain, solver.address, folder);
    saveDelivery(solver.address, TESTNET, "40", `0x${"aa".repeat(32)}`, folder);
    chain.landed.mockResolvedValue(undefined);
    await expect(send(task, hash, "uri", () => undefined)).rejects.toThrow(`has not landed yet`);
    expect(chain.submit).not.toHaveBeenCalled();
    chain.landed.mockResolvedValue(false);
    expect(await send(task, hash, "uri", () => undefined)).toBe(TX);
    expect(JSON.parse(readFileSync(join(folder, `${solver.address}.testnet.lean.40.json`), "utf8")).delivery.tx).toBe(TX);

    const dropped = dir();
    saved(dropped);
    const later = fakeChain({ task: { status: Status.Hired, model: workerId(solver.address) } });
    later.chain.landed.mockResolvedValue(undefined);
    saveDelivery(solver.address, TESTNET, "40", `0x${"aa".repeat(32)}`, dropped);
    vi.useFakeTimers({ now: Date.now() + 601_000, toFake: ["Date"] });
    try {
      expect(await submitOnce(TESTNET, later.chain, solver.address, dropped)(task, hash, "uri", () => undefined)).toBe(TX);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing once the board no longer waits for this account's result", async () => {
    for (const fields of [{ status: Status.Submitted, model: workerId(solver.address) }, { status: Status.Hired, model: workerId(OTHER) }]) {
      const folder = dir();
      saved(folder);
      const { chain } = fakeChain({ task: fields });
      await expect(submitOnce(TESTNET, chain, solver.address, folder)(task, hash, "uri", () => undefined)).rejects.toThrow("The task no longer waits for a result");
      expect(chain.submit).not.toHaveBeenCalled();
    }
  });
});

describe("savedProof for a rule-graded task", () => {
  const hired: HiredTask = { id: 40n, deadline: NOW + 7_200n, briefURI: dataURI(BRIEF), briefHash: keccak256(toBytes(BRIEF)) };
  const hash = keccak256(toBytes(PROOF));
  const other = "import Mathlib\n\ntheorem OMA.solution : True := trivial\n";
  const save = (folder: string, text: string, attempt: number) =>
    saveAttempt(solver.address, TESTNET, { task: "40", board: BOARD, chainId: TESTNET.chainId, checker: CHECK }, { text, hash: keccak256(toBytes(text)), sha256: sha256(text), attempt, receivedAt: ARRIVED, key: KEY }, folder);
  const leave = (attempt: string) => ({
    leave: `${attempt} won it on the Lean check, but the file that passed is not saved on this machine, so the command does not run and nothing is submitted. Deliver it with ${cli("submit-proof 40 --file <the same file> --wait")} from wherever the file is.`,
  });

  it("gives run the saved file whose keccak256 is the pass's on the Lean check's list, since the brain lists none after the hire", async () => {
    const folder = dir();
    save(folder, other, 2);
    save(folder, PROOF, 3);
    const { chain } = fakeChain({ task: { status: Status.Hired, model: workerId(solver.address) } });
    const check = fakeCheck(() => json({}, 500), { list: [[view(other, { attempt: 2, status: "rejected" }), view(PROOF, { status: "accepted", proofSha256: "0".repeat(64) })]] });
    expect(await savedProof(TESTNET, solver.address, { log: vi.fn(), task: chain.task, fetcher: check.fetcher, dir: folder })(hired)).toBe(PROOF);
    expect(check.calls).toHaveBeenCalledWith(LIST, expect.anything());
  });

  it("leaves a task won by an attempt whose file is not saved here, running no command and submitting nothing", async () => {
    const { chain } = fakeChain({ task: { status: Status.Hired, model: workerId(solver.address) } });
    const passed = fakeCheck(() => json({}, 500), { list: [[view(PROOF, { status: "accepted" })]] });
    const run = (folder: string, fetcher = passed.fetcher) => savedProof(TESTNET, solver.address, { log: vi.fn(), task: chain.task, fetcher, dir: folder })(hired);
    expect(await run(dir())).toEqual(leave("this worker's attempt 3"));
    const elsewhere = dir();
    save(elsewhere, other, 2);
    expect(await run(elsewhere)).toEqual(leave("this worker's attempt 3"));
    // The list names no pass of this account's, which only a pruned list or a hire by another rule would show: still nothing runs.
    const theirs = fakeCheck(() => json({}, 500), { list: [[view(PROOF, { status: "accepted", solver: OTHER.toLowerCase() })]] });
    expect(await run(elsewhere, theirs.fetcher)).toEqual(leave("this worker"));
    await expect(run(elsewhere, fakeCheck(() => json({}, 500), { list: [new Response("down", { status: 503 })] }).fetcher)).rejects.toThrow("the Lean check's list of attempts could not be read (503 from");
  });

  it("runs the command for a plain task with no attempt saved, as before", async () => {
    const { chain } = fakeChain({ task: { status: Status.Hired, model: workerId(solver.address), statementHash: NO_HASH } });
    const check = fakeCheck(() => json({}, 500));
    expect(await savedProof(TESTNET, solver.address, { log: vi.fn(), task: chain.task, fetcher: check.fetcher, dir: dir() })(hired)).toBeUndefined();
    expect(check.calls).not.toHaveBeenCalled();
  });
});

describe("submit-proof --wait with a passing file sent from another machine", () => {
  const hash = keccak256(toBytes(PROOF));
  const hiredToMe = { status: Status.Hired, model: workerId(solver.address) };

  it("delivers it once the task is hired to this account, when its keccak256 is the pass's on the Lean check's list", async () => {
    const { chain } = fakeChain({ task: hiredToMe, afterSubmit: [{ status: Status.Paid }] });
    const check = fakeCheck(() => json({}, 500), { list: [[view(PROOF, { status: "accepted" })]] });
    const log: Log = vi.fn();
    const opts = options(log, { wait: true, fetcher: check.fetcher });
    expect(await submitProof(TESTNET, chain, opts)).toBe(true);
    expect(printed(log)[0]).toBe("Task 40 is hired, not open, so it takes no attempts. This file is the one the Lean check passed for this account, attempt 3, so it is followed and nothing is sent.");
    expect(followed(log)).toEqual([
      `hired: BrainChain hired this account for task 40, for attempt 3. Delivering its file exactly as it was sent, ${Buffer.byteLength(PROOF)} bytes...`,
      `  sent ${TX}`,
      `delivered: ${TX}. BrainChain grades it by the Lean check's verdict next.`,
      "paid: 0.975 tUSDG for task 40.",
    ]);
    expect(chain.publish).toHaveBeenCalledExactlyOnceWith(40n, PROOF);
    expect(chain.submit).toHaveBeenCalledTimes(1);
    expect(chain.submit.mock.calls[0]!.slice(0, 2)).toEqual([40n, hash]);
    expect(check.calls.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it("says --wait delivers it, and refuses a file that is not the pass's or a list it cannot read", async () => {
    const pass = fakeCheck(() => json({}, 500), { list: [[view(PROOF, { status: "accepted" })]] });
    await expect(submitProof(TESTNET, fakeChain({ task: hiredToMe }).chain, options(vi.fn(), { fetcher: pass.fetcher }))).rejects.toThrow(
      "Task 40 is hired, not open, so it takes no attempts. This file is the one the Lean check passed for this account, attempt 3: --wait delivers it.",
    );
    const another = "import Mathlib\n\ntheorem OMA.solution : True := trivial\n";
    const cases: [ReturnType<typeof fakeCheck>, string][] = [
      [fakeCheck(() => json({}, 500), { list: [[view(another, { status: "accepted" })]] }), "This file is not the one the Lean check passed for this account, so it cannot be delivered for it."],
      [fakeCheck(() => json({}, 500), { list: [[view(PROOF, { status: "accepted", solver: OTHER.toLowerCase() })]] }), "This file is not the one the Lean check passed for this account"],
      [fakeCheck(() => json({}, 500), { list: [new Response("down", { status: 503 })] }), "The Lean check's list, which says whether this file is the one that passed, could not be read (503 from"],
    ];
    for (const [check, said] of cases) {
      const { chain } = fakeChain({ task: hiredToMe });
      await expect(submitProof(TESTNET, chain, options(vi.fn(), { wait: true, fetcher: check.fetcher })), said).rejects.toThrow(said);
      expect(chain.submit).not.toHaveBeenCalled();
    }
    const theirs = fakeCheck(() => json({}, 500), { list: [[view(PROOF, { status: "accepted" })]] });
    await expect(submitProof(TESTNET, fakeChain({ task: { status: Status.Hired, model: workerId(OTHER) } }).chain, options(vi.fn(), { wait: true, fetcher: theirs.fetcher }))).rejects.toThrow(/^Task 40 is hired, not open, so it takes no attempts\.$/);
    expect(theirs.calls).not.toHaveBeenCalled();
  });
});
