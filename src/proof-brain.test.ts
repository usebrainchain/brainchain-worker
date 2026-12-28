// submit-proof and run against the brain's own code. The blocks marked below are copied verbatim from the brain
// BrainChain runs on mainnet (release 19): the two messages, the lines that read the text, hash it and recover the
// worker from its signature, the receipt it answers with, proofOf and sha256; then the lean check block that makes a
// brief a Lean task and the sizes a delivered result may have. A change on either side that would make the live brain
// refuse the worker's attempt or result, or the worker refuse what the brain takes, fails here.
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keccak256, recoverMessageAddress, toBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { Status } from "./chain.js";
import { leanBlockOf, MAX_PROOF_BYTES as WORKER_MAX_PROOF_BYTES } from "./lean.js";
import { TESTNET } from "./network.js";
import { attemptMessage as workerAttemptMessage, proofSha256, readProof, receiptMessage as workerReceiptMessage, submitProof, type ProofChain } from "./proof.js";
import type { Snapshot } from "./standing.js";
import { MAX_LEAN_RESULT_BYTES as WORKER_MAX_LEAN_RESULT_BYTES, MAX_RESULT_BYTES as WORKER_MAX_RESULT_BYTES, tooLarge } from "./work.js";

// ---- verbatim from the release 19 brain ----------------------------------------------------------------------------
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const MAX_PROOF_BYTES = 524_288;
const WHOLE_FENCE = /^```(?:lean4?)?[^\S\n]*\n([\s\S]*?)\n?```$/i;

/** The Lean file a result delivers: the result itself, or the one ```lean fence it consists of. */
function proofOf(result: string): string {
  const trimmed = result.trim();
  const fenced = WHOLE_FENCE.exec(trimmed)?.[1];
  return fenced !== undefined && !fenced.includes("```") ? `${fenced}\n` : result;
}

interface Attempt {
  task: string;
  seq: number;
  solver: Address;
  sha256: string;
  hash: Hex;
  receivedAt: number;
  receipt: Hex;
  state: string;
}

/** What the worker signs: the chain, the board, the task and the keccak256 of exactly the text it sends, as /results has it. */
function attemptMessage(chainId: bigint, board: Address, task: bigint, hash: Hex): string {
  return `BrainChain lean attempt v1\nchain ${chainId}\nboard ${board.toLowerCase()}\ntask ${task}\nhash ${hash}`;
}

/** What the brain signs back: the attempt's place among the task's attempts and when it was received. */
function receiptMessage(chainId: bigint, board: Address, a: Pick<Attempt, "task" | "seq" | "solver" | "sha256" | "receivedAt">): string {
  return `BrainChain lean attempt receipt v1\nchain ${chainId}\nboard ${board.toLowerCase()}\ntask ${a.task}\nattempt ${a.seq}\nsolver ${a.solver}\nsha256 ${a.sha256}\nreceived ${a.receivedAt}`;
}
// ---- end of the verbatim copy -------------------------------------------------------------------------------------

// ---- verbatim from the release 19 brain: lean-proof.ts, errors.ts and results.ts ---------------------------------
type LeanKind = "proof" | "disproof" | "either";
const LEAN_KINDS: readonly LeanKind[] = ["proof", "disproof", "either"];
interface LeanTask {
  decl: string;
  commit: string;
  kind: LeanKind;
}
const FENCE = /```lean[^\S\n]+check[^\S\n]*\n([\s\S]*?)```/gi;
const COMMIT = /^[0-9a-f]{40}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The task a brief's `lean check` block pins; a string says why the block pins none. Undefined when it has none. */
function leanBlockIn(brief: string): LeanTask | string | undefined {
  const blocks = [...brief.matchAll(FENCE)];
  if (blocks.length === 0) return undefined;
  if (blocks.length > 1) return "the brief has more than one lean check block";
  let spec: unknown;
  try {
    spec = JSON.parse(blocks[0]![1]!);
  } catch {
    return "the lean check block is not valid JSON";
  }
  if (!isRecord(spec)) return "the lean check block must be a JSON object";
  const extra = Object.keys(spec).find((key) => !["decl", "commit", "kind"].includes(key));
  if (extra) return `the lean check block has "${extra}"; it takes decl, commit and kind`;
  const { decl, commit, kind } = spec;
  if (typeof decl !== "string" || decl.length === 0 || decl.length > 300) return "the lean check block's decl must name a declaration";
  if (typeof commit !== "string" || !COMMIT.test(commit)) return "the lean check block's commit must be a full formal-conjectures commit hash";
  if (!LEAN_KINDS.includes(kind as LeanKind)) return `the lean check block's kind must be one of ${LEAN_KINDS.join(", ")}`;
  return { decl, commit, kind: kind as LeanKind };
}

/** Most bytes of text one result may carry. */
const MAX_RESULT_BYTES = 100_000;
/** A Lean task's result is its file, bare or in a ```lean fence, and may run longer. */
const MAX_LEAN_RESULT_BYTES = MAX_PROOF_BYTES + 1_024;
// ---- end of the verbatim copy -------------------------------------------------------------------------------------

/**
 * Whether the brain, with its Lean check on, takes a result for a task and goes on to grade it: the two size checks of
 * its /results upload, then the one its loop makes on a Lean task's delivery before it asks the check, in its own words.
 */
function brainDelivers(text: string, lean: boolean): boolean {
  const bytes = toBytes(text);
  if (bytes.byteLength > MAX_LEAN_RESULT_BYTES) return false;
  if (bytes.byteLength > MAX_RESULT_BYTES && !lean) return false;
  if (!lean) return true;
  const proof = proofOf(text);
  const size = Buffer.byteLength(proof, "utf8");
  return !(size === 0 || size > MAX_PROOF_BYTES);
}

/** The brain's submit() for one attempt, its checks in its own words, with a fixed clock and every worker hireable. */
async function brainTakes(options: { chainId: bigint; board: Address; sign: (message: string) => Promise<Hex>; now: number }, body: { task: string; text: string; signature: string }) {
  const { task, text, signature } = body;
  const fail = (status: number, error: string) => ({ status, body: { error } });
  // verbatim from submit():
  const bytes = toBytes(text);
  if (bytes.byteLength > MAX_PROOF_BYTES) return fail(413, `The file is ${bytes.byteLength} bytes; at most ${MAX_PROOF_BYTES} are accepted.`);
  const hash = keccak256(bytes);
  let solver: Address;
  try {
    solver = (await recoverMessageAddress({ message: attemptMessage(options.chainId, options.board, BigInt(task), hash), signature: signature as Hex })).toLowerCase() as Address;
  } catch {
    return fail(400, "The signature could not be read.");
  }
  const proof = proofOf(text);
  const digest = sha256(proof);
  // receiptOf(), as submit() answers a new attempt:
  const a: Attempt = { task, seq: 1, solver, sha256: digest, hash, receivedAt: options.now, receipt: "0x", state: "queued" };
  a.receipt = await options.sign(receiptMessage(options.chainId, options.board, a));
  return {
    status: 202,
    body: {
      task: a.task,
      attempt: a.seq,
      solver: a.solver,
      sha256: a.sha256,
      hash: a.hash,
      receivedAt: new Date(a.receivedAt * 1000).toISOString(),
      state: a.state,
      receipt: { message: receiptMessage(options.chainId, options.board, a), signature: a.receipt },
      slots: { used: 1, of: 2 },
    },
  };
}

const NOW = 1_800_000_000;
const MIN = 250_000n * 10n ** 18n;
const NO_HASH: Hex = `0x${"0".repeat(64)}`;
const brief = JSON.stringify({ title: "Prove Erdős problem 1", brief: '```lean check\n{"decl":"Erdos1.erdos_1","commit":"4bd7b5d7e8f3c9a1b2c3d4e5f60718293a4b5c6d","kind":"proof"}\n```', levels: ["Accepted", "Not accepted"], passIndex: 0 });

function setup(network = TESTNET) {
  const worker = privateKeyToAccount(generatePrivateKey());
  const brain = privateKeyToAccount(generatePrivateKey());
  const taken: { recovered: Address; status: number }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await brainTakes({ chainId: BigInt(network.chainId), board: network.contracts.taskBoard, sign: (message) => brain.signMessage({ message }), now: NOW }, JSON.parse(String(init?.body)));
    if ("solver" in response.body) taken.push({ recovered: response.body.solver, status: response.status });
    return new Response(JSON.stringify(response.body), { status: response.status });
  }) as typeof fetch;
  const chain: ProofChain = {
    wallet: worker,
    now: async () => BigInt(NOW),
    task: async () => ({ poster: "0x00000000000000000000000000000000000000Aa", deadline: BigInt(NOW + 7_200), status: Status.Open, model: NO_HASH, briefHash: keccak256(toBytes(brief)), resultHash: NO_HASH }),
    briefURI: async () => `data:application/json;base64,${Buffer.from(brief).toString("base64")}`,
    standing: async () => ({ allowed: true, w: { staked: 2n * MIN }, min: MIN, applications: [], change: undefined, pending: false }) as unknown as Snapshot,
    brain: async () => brain.address,
    publish: async () => {
      throw new Error("not delivering");
    },
    submit: async () => {
      throw new Error("not delivering");
    },
    resultHash: async () => NO_HASH,
    landed: async () => undefined,
    settlement: async () => undefined,
  };
  return { worker, brain, taken, fetcher, chain };
}

describe("submit-proof against the live brain's code", () => {
  const files = [
    "import FormalConjectures.ErdosProblems.«1»\n\ntheorem OMA.solution : type_of% @Erdos1.erdos_1 := by\n  decide\n",
    "﻿import Mathlib\r\n-- ∀ ε > 0, ∃ δ\r\ntheorem OMA.solution : True := trivial", // a byte order mark, CRLF, no final newline
    "```lean\ntheorem OMA.solution : True := trivial\n```\n", // one fence: the brain records the SHA-256 of what is inside it
  ];

  it("signs the message the brain recovers the worker from, and checks the receipt the brain signs back", async () => {
    for (const network of [TESTNET, { ...TESTNET, chainId: 274663, contracts: { ...TESTNET.contracts, taskBoard: "0xf72857aABB25Fe1393b57d2356A090A7000ED13e" as Address } }]) {
      for (const text of files) {
        const { worker, brain, taken, fetcher, chain } = setup(network);
        const out: string[] = [];
        const ok = await submitProof(network, chain, { task: 12n, text, file: "Proof.lean", wait: false, dry: false, secrets: [], log: (line) => out.push(line), fetcher, dir: mkdtempSync(join(tmpdir(), "brain-proof-")) });
        expect(taken).toEqual([{ recovered: worker.address.toLowerCase(), status: 202 }]);
        expect(ok).toBe(true);
        expect(out).toContain(`  Receipt     checks out: signed by the brain key ${brain.address}, for this worker, this file and task 12`);
        expect(proofSha256(text)).toBe(sha256(proofOf(text)));
      }
    }
  });

  it("writes both messages character for character as the brain does", () => {
    const board = "0xF72857aABB25Fe1393b57d2356A090A7000ED13e" as Address;
    for (const [chainId, task] of [[274663, 1n], [274630, 12n], [4663, 999_999_999_999_999_999n]] as const) {
      const hash = keccak256(toBytes(`file ${task}`));
      expect(workerAttemptMessage(chainId, board, task, hash)).toBe(attemptMessage(BigInt(chainId), board, task, hash));
      const fields = { task: task.toString(), seq: 3, solver: "0xabcdef0000000000000000000000000000000001" as Address, sha256: sha256(`file ${task}`), receivedAt: NOW };
      expect(workerReceiptMessage(chainId, board, { task, attempt: 3, solver: "0xABCDEF0000000000000000000000000000000001", sha256: fields.sha256, received: NOW })).toBe(receiptMessage(BigInt(chainId), board, fields));
    }
  });
});

describe("run against the live brain's Lean rules", () => {
  const COMMIT_HASH = "4bd7b5d7e8f3c9a1b2c3d4e5f60718293a4b5c6d";
  const block = (body: string, opener = "```lean check") => `# Prove it\n\n${opener}\n${body}\n\`\`\``;
  const pinned = `{"commit":"${COMMIT_HASH}","decl":"Erdos1.erdos_1","kind":"proof"}`;

  it("reads a brief as a Lean task exactly when the brain's lean check block pins one", () => {
    const briefs = [
      "Summarise this paragraph.",
      block(pinned),
      block(`{"commit":"${COMMIT_HASH}","decl":"Erdos1.erdos_1","kind":"either"}`),
      block(`{"commit":"${COMMIT_HASH}","decl":"Erdos1.erdos_1","kind":"disproof"}`),
      block(pinned, "```lean   check  "),
      block(pinned, "```LEAN Check"),
      block(pinned, "```leancheck"),
      block(pinned, "```lean\tcheck"),
      `${block(pinned)}\n\n${block(pinned)}`,
      block("{not json"),
      block("[]"),
      block(`{"commit":"${COMMIT_HASH}","decl":"Erdos1.erdos_1","kind":"proof","extra":1}`),
      block(`{"commit":"${COMMIT_HASH}","decl":"","kind":"proof"}`),
      block(`{"commit":"${COMMIT_HASH}","decl":"${"d".repeat(300)}","kind":"proof"}`),
      block(`{"commit":"${COMMIT_HASH}","decl":"${"d".repeat(301)}","kind":"proof"}`),
      block(`{"commit":"${COMMIT_HASH.toUpperCase()}","decl":"Erdos1.erdos_1","kind":"proof"}`),
      block(`{"commit":"${COMMIT_HASH.slice(1)}","decl":"Erdos1.erdos_1","kind":"proof"}`),
      block(`{"commit":"${COMMIT_HASH}","decl":"Erdos1.erdos_1","kind":"value"}`),
      block(`{"commit":"${COMMIT_HASH}","decl":"Erdos1.erdos_1"}`),
    ];
    for (const brief of briefs) {
      const brain = leanBlockIn(brief);
      const worker = leanBlockOf(brief);
      expect(typeof worker, brief).toBe(typeof brain);
      if (typeof brain === "object") expect(worker).toEqual(brain);
    }
  });

  it("delivers exactly the results the brain takes and grades, at each limit and one byte past it", () => {
    expect([WORKER_MAX_PROOF_BYTES, WORKER_MAX_RESULT_BYTES, WORKER_MAX_LEAN_RESULT_BYTES]).toEqual([MAX_PROOF_BYTES, MAX_RESULT_BYTES, MAX_LEAN_RESULT_BYTES]);
    // A fence whose opening line is padded with spaces to `total` bytes in all, around a Lean file of `file` bytes.
    const fenced = (total: number, file: number) => `\`\`\`lean${" ".repeat(total - file - 11)}\n${"a".repeat(file - 1)}\n\`\`\``;
    const texts = [
      ...[MAX_RESULT_BYTES, MAX_PROOF_BYTES, MAX_LEAN_RESULT_BYTES].flatMap((n) => ["a".repeat(n), "a".repeat(n + 1), "é".repeat(n / 2), "é".repeat(n / 2 + 1)]),
      fenced(MAX_LEAN_RESULT_BYTES, MAX_PROOF_BYTES),
      fenced(MAX_LEAN_RESULT_BYTES + 1, MAX_PROOF_BYTES),
      fenced(MAX_PROOF_BYTES + 12, MAX_PROOF_BYTES + 1),
      fenced(MAX_RESULT_BYTES + 12, MAX_RESULT_BYTES),
    ];
    for (const lean of [false, true]) {
      for (const text of texts) expect(tooLarge(text, lean) === undefined, `${lean ? "Lean" : "other"} task, ${toBytes(text).byteLength} bytes`).toBe(brainDelivers(text, lean));
    }
  });

  it("sends an attempt of exactly 524,288 bytes, which the brain takes, and reads none a byte longer", async () => {
    const { taken, fetcher, chain } = setup();
    const text = "é".repeat(MAX_PROOF_BYTES / 2);
    expect(await submitProof(TESTNET, chain, { task: 12n, text, file: "Proof.lean", wait: false, dry: false, secrets: [], log: () => {}, fetcher, dir: mkdtempSync(join(tmpdir(), "brain-proof-")) })).toBe(true);
    expect(taken.map((t) => t.status)).toEqual([202]);
    const folder = mkdtempSync(join(tmpdir(), "brain-proof-"));
    writeFileSync(join(folder, "Long.lean"), `${text}a`);
    expect(() => readProof(join(folder, "Long.lean"))).toThrow("is 524,289 bytes, and the service takes at most 524,288 for an attempt");
  });
});
