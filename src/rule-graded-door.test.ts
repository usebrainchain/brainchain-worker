// submit-proof against the Lean check's own code. The blocks marked below are copied from the Lean check's door
// (door/src/attempts.mjs), with types added and the door's `this.boards` passed in: its canonical JSON, the statement
// hash and the attempt message, the lines that read an attempt, recover its account and hash its file, and the
// refusals it reads from the chain. A change on either side that would make the door refuse the worker's attempt, or
// the worker refuse what the door takes, fails here.
import { isAddress, keccak256, recoverMessageAddress, toBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { leanBlockOf, MAX_PROOF_BYTES as WORKER_MAX_PROOF_BYTES, statementHashOf as workerStatementHashOf, type LeanTask } from "./lean.js";
import { TESTNET } from "./network.js";
import { attemptMessage as workerAttemptMessage } from "./proof.js";
import { attemptBody, fileSha256, RULE_CLOSES_SEC } from "./rule-graded.js";

// ---- from the door ------------------------------------------------------------------------------------------------
const KINDS = ["proof", "disproof", "either"];
const MAX_PROOF_BYTES = 524_288;
const MAX_BODY = 1024 * 1024;
const LIMITS = { closeSec: 1_800 + 2 * 600 };
const OPEN_STATUS = 1;
const ZERO = `0x${"0".repeat(64)}`;
const DIGITS = /^[1-9][0-9]{0,76}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const digest = async (bytes: Uint8Array<ArrayBuffer>, algorithm = "SHA-256") => hex(await crypto.subtle.digest(algorithm, bytes));
const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

/** Keys sorted, no spaces: the checker's canonical JSON (server/src/verdict.mjs). */
function canonical(value: unknown): string {
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** What a solver signs (EIP-191); the brain takes the same message from staked workers on plain Lean tasks. */
const attemptMessage = (chainId: string, board: string, taskId: string, hash: string) => `BrainChain lean attempt v1\nchain ${chainId}\nboard ${board.toLowerCase()}\ntask ${taskId}\nhash ${hash}`;

/** The statement hash TaskBoard keeps for a rule-graded task: keccak256 of its brief's `lean check` line. */
const statementHashOf = ({ commit, decl, kind }: { commit: string; decl: string; kind: string }) => keccak256(new TextEncoder().encode(canonical({ commit, decl, kind })));

/** Git's id of a file, as a pull request lists it: how a reserved task names the one file it takes. */
async function gitBlob(bytes: Uint8Array) {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  return digest(all, "SHA-1");
}

/** The attempt as the solver sent it, or why it is refused before the chain is read. */
async function parse(boards: Set<string>, text: string) {
  if (text.length > MAX_BODY) return { status: 413, error: "The attempt is larger than a proof can be" };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { status: 400, error: "Send JSON" };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { status: 400, error: 'Send {"chainId", "board", "taskId", "decl", "commit", "kind", "proofBase64", "signature"}' };
  const { decl, commit, kind, proofBase64, signature } = body;
  const chainId = typeof body.chainId === "number" ? String(body.chainId) : body.chainId;
  const taskId = typeof body.taskId === "number" ? String(body.taskId) : body.taskId;
  if (typeof chainId !== "string" || !DIGITS.test(chainId)) return { status: 400, error: "chainId must be the chain id in decimal" };
  if (typeof body.board !== "string" || !isAddress(body.board, { strict: false })) return { status: 400, error: "board must be the TaskBoard's address" };
  const board = body.board.toLowerCase();
  if (typeof taskId !== "string" || !DIGITS.test(taskId)) return { status: 400, error: "taskId must be the task id in decimal" };
  if (!boards.has(`${chainId}:${board}`)) return { status: 404, error: `This checker takes attempts for BrainChain's boards only: ${[...boards].join(", ")}` };
  if (typeof commit !== "string" || !COMMIT.test(commit)) return { status: 400, error: "commit must be the formal-conjectures commit the brief pins" };
  if (typeof decl !== "string" || decl.length === 0 || decl.length > 300) return { status: 400, error: "decl must be the theorem the brief pins" };
  if (!KINDS.includes(kind)) return { status: 400, error: `kind must be one of ${KINDS.join(", ")}` };
  if (typeof proofBase64 !== "string" || !BASE64.test(proofBase64) || proofBase64.length % 4 !== 0) return { status: 400, error: "proofBase64 must be the Lean file's bytes, base64-encoded" };
  const proof = Uint8Array.from(atob(proofBase64), (c) => c.charCodeAt(0));
  if (proof.length === 0 || proof.length > MAX_PROOF_BYTES) return { status: 413, error: `The file must be 1 to ${MAX_PROOF_BYTES.toLocaleString("en-US")} bytes` };
  if (toBase64(proof) !== proofBase64) return { status: 400, error: "proofBase64 is not canonical base64" };
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) return { status: 400, error: "signature must be your 65-byte signature of the attempt message" };
  const proofKeccak = keccak256(proof);
  let solver;
  try {
    solver = (await recoverMessageAddress({ message: attemptMessage(chainId, board, taskId, proofKeccak), signature: signature as Hex })).toLowerCase();
  } catch {
    return { status: 400, error: "The signature could not be read" };
  }
  return {
    attempt: { chainId, board, taskId, decl, commit, kind, solver, signature, proofBase64, proofKeccak, proofSha256: await digest(proof), blob: await gitBlob(proof), statementHash: statementHashOf({ commit, decl, kind }) },
  };
}

type Attempt = { taskId: string; solver: string; statementHash: string };
type Task = { poster: string; deadline: number; status: number; statementHash: string };

/** Why the chain refuses the attempt: a task that is not open, not rule-graded or pins another statement. */
function refusal(this: { now(): number; limits: typeof LIMITS; checkers: Set<string> }, a: Attempt, task: Task, signer: string) {
  if (task.status === 0) return { status: 404, error: `Task ${a.taskId} does not exist on this board` };
  if (task.statementHash === ZERO) return { status: 409, error: `Task ${a.taskId} is not rule-graded: attempts for it go to the brain's /lean/attempts, from staked workers` };
  if (task.statementHash !== a.statementHash) {
    return { status: 409, error: `Task ${a.taskId} pins statement ${task.statementHash}; {"commit","decl","kind"} as sent hash to ${a.statementHash}. Send the decl, commit and kind of its brief's lean check block` };
  }
  if (task.status !== OPEN_STATUS) return { status: 409, error: `Task ${a.taskId} is no longer open` };
  if (Math.floor(this.now() / 1000) + this.limits.closeSec >= task.deadline) {
    return { status: 409, error: `Task ${a.taskId} takes no more attempts: they close ${Math.round(this.limits.closeSec / 60)} minutes before its deadline, so a check, the hire and the delivery fit before it` };
  }
  if (task.poster === a.solver) return { status: 403, error: `${a.solver} posted task ${a.taskId} and cannot send attempts for it` };
  if (!this.checkers.has(signer)) return { status: 503, error: "This board does not take this checker's verdicts at the moment, so an attempt here could not be paid" };
  return undefined;
}
// ---- end of the door's code -----------------------------------------------------------------------------------------

const CHECKER = "0x00000000000000000000000000000000000000c4";
const LEAN: LeanTask = { decl: "Erdos1.erdos_1", commit: "4bd7b5d7e8f3c9a1b2c3d4e5f60718293a4b5c6d", kind: "proof" };
const RULE_GRADED: Address = "0xA5645907327Fe38667e3669f232bed4f146aC49B";

describe("submit-proof against the Lean check's door", () => {
  const files = [
    "import FormalConjectures.ErdosProblems.«1»\n\ntheorem OMA.solution : type_of% @Erdos1.erdos_1 := by\n  decide\n",
    "import Mathlib\r\n-- ∀ ε > 0, ∃ δ\r\ntheorem OMA.solution : True := trivial", // CRLF, no final newline
    `import Mathlib\n${"-- padding\n".repeat(Math.floor((WORKER_MAX_PROOF_BYTES - 15) / 11))}`, // close to the largest file it takes
  ];

  it("sends an attempt the door reads as this account's, on this task and statement, with this file's hashes", async () => {
    for (const network of [TESTNET, { ...TESTNET, chainId: 274663, contracts: { ...TESTNET.contracts, taskBoard: RULE_GRADED } }]) {
      const boards = new Set([`${network.chainId}:${network.contracts.taskBoard.toLowerCase()}`]);
      for (const text of files) {
        const solver = privateKeyToAccount(generatePrivateKey());
        const hash = keccak256(toBytes(text));
        const signature = await solver.signMessage({ message: workerAttemptMessage(network.chainId, network.contracts.taskBoard, 40n, hash) });
        const parsed = await parse(boards, attemptBody(network, 40n, LEAN, text, signature));
        expect(parsed).not.toHaveProperty("error");
        const { attempt } = parsed as Exclude<typeof parsed, { error: string }>;
        expect(attempt).toMatchObject({ chainId: String(network.chainId), board: network.contracts.taskBoard.toLowerCase(), taskId: "40", ...LEAN, solver: solver.address.toLowerCase(), proofKeccak: hash });
        expect(attempt.proofSha256).toBe(fileSha256(text));
        expect(attempt.statementHash).toBe(workerStatementHashOf(LEAN));
        expect(workerAttemptMessage(network.chainId, network.contracts.taskBoard, 40n, hash)).toBe(attemptMessage(String(network.chainId), network.contracts.taskBoard, "40", hash));
      }
    }
  });

  it("hashes a brief's lean check block to the statement the door holds attempts to", () => {
    const brief = '```lean check\n{"kind":"either","commit":"4bd7b5d7e8f3c9a1b2c3d4e5f60718293a4b5c6d","decl":"Erdos1.erdos_1"}\n```';
    const lean = leanBlockOf(brief) as LeanTask;
    expect(workerStatementHashOf(lean)).toBe(statementHashOf(lean));
    for (const kind of KINDS) expect(workerStatementHashOf({ ...LEAN, kind: kind as LeanTask["kind"] })).toBe(statementHashOf({ ...LEAN, kind }));
  });

  it("closes attempts when the door does, and takes the files the door takes", () => {
    expect(RULE_CLOSES_SEC).toBe(BigInt(LIMITS.closeSec));
    expect(WORKER_MAX_PROOF_BYTES).toBe(MAX_PROOF_BYTES);
    const door = { now: () => 1_800_000_000_000, limits: LIMITS, checkers: new Set([CHECKER]) };
    const a = { taskId: "40", solver: "0x00000000000000000000000000000000000000b1", statementHash: statementHashOf(LEAN) };
    const task = (deadline: number) => ({ poster: "0x00000000000000000000000000000000000000aa", deadline, status: OPEN_STATUS, statementHash: a.statementHash });
    expect(refusal.call(door, a, task(1_800_000_000 + Number(RULE_CLOSES_SEC)), CHECKER)?.status).toBe(409);
    expect(refusal.call(door, a, task(1_800_000_000 + Number(RULE_CLOSES_SEC) + 1), CHECKER)).toBeUndefined();
  });
});
