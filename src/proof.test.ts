import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keccak256, recoverMessageAddress, toBytes, type Hex, type PrivateKeyAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi, type Mock } from "vitest";

import { NotWaiting, Status, workerId, type HiredTask } from "./chain.js";
import { cli } from "./invoked.js";
import { leanBlockOf, MAX_PROOF_BYTES, proofOf } from "./lean.js";
import { TESTNET } from "./network.js";
import {
  attemptMessage,
  chooseAttempt,
  proofSha256,
  readProof,
  receiptMessage,
  receiptProblems,
  savedProof,
  slotsFor,
  submitProof,
  type AttemptReply,
  type BoardTask,
  type ListedAttempt,
  type ProofChain,
  type SubmitOptions,
} from "./proof.js";
import type { Snapshot } from "./standing.js";
import { readAttempts, saveAttempt, type SavedAttempt } from "./state.js";

// Anvil's second and third default accounts: public test keys that hold nothing anywhere.
const worker = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const brainKey = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const POSTER = "0x00000000000000000000000000000000000000Aa";
const OTHER = "0x00000000000000000000000000000000000000bB";
const NO_HASH: Hex = `0x${"0".repeat(64)}`;
const TX: Hex = `0x${"fe".repeat(32)}`;
const NOW = 1_800_000_000n;
const RECEIVED = 1_800_000_100;
const MIN = 500n * 10n ** 18n;
const COMMIT = "4bd7b5d7e8f3c9a1b2c3d4e5f60718293a4b5c6d";
const BOARD = TESTNET.contracts.taskBoard;

const PROOF = "import FormalConjectures.ErdosProblems.«1»\n\ntheorem OMA.solution : type_of% @Erdos1.erdos_1 := by\n  decide\n";
const briefText = (block = `{"decl":"Erdos1.erdos_1","commit":"${COMMIT}","kind":"proof"}`) =>
  JSON.stringify({
    title: "Prove Erdős problem 1",
    brief: `Prove the statement below in Lean 4.\n\n\`\`\`lean check\n${block}\n\`\`\`\n`,
    levels: ["Accepted: the Lean kernel accepts the file as a proof of exactly this statement", "Not accepted"],
    passIndex: 0,
  });
const dataURI = (text: string) => `data:application/json;base64,${Buffer.from(text).toString("base64")}`;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const dir = () => mkdtempSync(join(tmpdir(), "brainchain-proof-"));
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const standing = (fields: { allowed?: boolean; staked?: bigint } = {}) =>
  ({
    allowed: fields.allowed ?? true,
    w: { staked: fields.staked ?? 2n * MIN, unstaking: 0n, unlocksAt: 0n, price: 200_000n, registered: true },
    min: MIN,
    applications: [],
    change: undefined,
    pending: false,
    open: undefined,
    applying: !(fields.allowed ?? true),
    toStake: 0n,
  }) as unknown as Snapshot;

/** A board with task 12 open, and a worker the board can hire. `tasks` replaces what the board reads, one call at a time. */
function fakeChain(options: { task?: Partial<BoardTask>; brief?: string; standing?: Snapshot; tasks?: Partial<BoardTask>[]; brain?: () => Promise<Hex> } = {}) {
  const brief = options.brief ?? briefText();
  let task: BoardTask = { poster: POSTER, deadline: NOW + 7_200n, status: Status.Open, model: NO_HASH, briefHash: keccak256(toBytes(brief)), resultHash: NO_HASH, ...options.task };
  const queue = [...(options.tasks ?? [])];
  const chain = {
    wallet: { address: worker.address, signMessage: vi.fn((args: Parameters<typeof worker.signMessage>[0]) => worker.signMessage(args)) },
    now: vi.fn(async () => NOW),
    task: vi.fn(async () => {
      const next = queue.shift();
      if (next) task = { ...task, ...next };
      return task;
    }),
    briefURI: vi.fn(async () => dataURI(brief)),
    standing: vi.fn(async () => options.standing ?? standing()),
    brain: vi.fn(options.brain ?? (async () => brainKey.address)),
    publish: vi.fn(async (id: bigint, text: string) => ({ uri: `${TESTNET.service}/results/${id}`, hash: keccak256(toBytes(text)) })),
    submit: vi.fn(async (_id: bigint, hash: Hex, _uri: string, sent: (tx: Hex) => void): Promise<Hex> => {
      sent(TX);
      task = { ...task, status: Status.Submitted, resultHash: hash };
      return TX;
    }),
    resultHash: vi.fn(async () => task.resultHash),
    landed: vi.fn(async () => true),
    settlement: vi.fn(async () => undefined),
  } satisfies ProofChain;
  return chain;
}

async function reply(text: string, fields: { attempt?: number; signer?: PrivateKeyAccount; sha256?: string; solver?: string; state?: string; slots?: { used: number; of: number } } = {}): Promise<AttemptReply> {
  const attempt = fields.attempt ?? 1;
  const solver = (fields.solver ?? worker.address).toLowerCase();
  const digest = fields.sha256 ?? proofSha256(text);
  const message = receiptMessage(TESTNET.chainId, BOARD, { task: "12", attempt, solver, sha256: digest, received: RECEIVED });
  return {
    task: "12",
    attempt,
    solver,
    sha256: digest,
    hash: keccak256(toBytes(text)),
    receivedAt: new Date(RECEIVED * 1000).toISOString(),
    state: fields.state ?? "queued",
    receipt: { message, signature: await (fields.signer ?? brainKey).signMessage({ message }) },
    ...(fields.slots ? { slots: fields.slots } : {}),
  };
}

/** The service's two routes: `answer` for each attempt sent, and `lists` for each read of the task's attempts, one at a time, the last repeating. */
function fakeService(answer: (body: { task: string; text: string; signature: Hex }) => Promise<Response> | Response, lists: (ListedAttempt[] | Response)[] = [[]]) {
  const posts: { task: string; text: string; signature: Hex }[] = [];
  let read = 0;
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST" && url === `${TESTNET.service}/lean/attempts`) {
      const body = JSON.parse(String(init.body)) as { task: string; text: string; signature: Hex };
      posts.push(body);
      return answer(body);
    }
    if (url === `${TESTNET.service}/lean/attempts/12`) {
      const listed = lists[Math.min(read++, lists.length - 1)]!;
      return listed instanceof Response ? listed : json({ task: "12", attempts: listed });
    }
    return json({ error: "Not found." }, 404);
  });
  return { fetcher: fetcher as unknown as typeof fetch, calls: fetcher, posts };
}

const accepts = (fields: { status?: number; state?: string; slots?: { used: number; of: number } } = {}) =>
  fakeService(async ({ text }) => json(await reply(text, { state: fields.state, slots: fields.status === 200 ? undefined : (fields.slots ?? { used: 1, of: 2 }) }), fields.status ?? 202));

type Log = Mock<(line: string) => void>;

function options(fields: Partial<SubmitOptions> & { fetcher: typeof fetch }): SubmitOptions & { log: Log } {
  return { task: 12n, text: PROOF, file: "Proof.lean", wait: false, dry: false, secrets: [], dir: dir(), everyMs: 0, ...fields, log: vi.fn<(line: string) => void>() };
}

const printed = (log: Log) => log.mock.calls.map((call) => String(call[0])).join("\n");
const listed = (state: string, fields: Partial<ListedAttempt> = {}): ListedAttempt => ({
  attempt: 1,
  solver: worker.address.toLowerCase(),
  sha256: proofSha256(PROOF),
  receivedAt: new Date(RECEIVED * 1000).toISOString(),
  state,
  ...fields,
});

describe("the messages", () => {
  it("are the exact lines the service signs and checks, joined with newlines and no trailing newline", () => {
    const hash = keccak256(toBytes(PROOF));
    expect(attemptMessage(274630, BOARD, 12n, hash)).toBe(`BrainChain lean attempt v1\nchain 274630\nboard ${BOARD.toLowerCase()}\ntask 12\nhash ${hash}`);
    expect(receiptMessage(274630, BOARD, { task: 12n, attempt: 3, solver: worker.address, sha256: "ab".repeat(32), received: RECEIVED })).toBe(
      `BrainChain lean attempt receipt v1\nchain 274630\nboard ${BOARD.toLowerCase()}\ntask 12\nattempt 3\nsolver ${worker.address.toLowerCase()}\nsha256 ${"ab".repeat(32)}\nreceived ${RECEIVED}`,
    );
  });
});

describe("proofOf", () => {
  it("leaves a raw file as it is, so the SHA-256 the service records is the file's own", () => {
    expect(proofOf(PROOF)).toBe(PROOF);
    expect(proofSha256(PROOF)).toBe(sha256(PROOF));
    expect(proofOf("  theorem t : True := trivial  \n\n")).toBe("  theorem t : True := trivial  \n\n");
  });

  it("takes the inside of one fence that is the whole text, with a newline after it", () => {
    for (const fence of ["```lean", "```lean4", "```", "```LEAN  "]) {
      const text = `\n${fence}\n${PROOF.trimEnd()}\n\`\`\`\n\n`;
      expect(proofOf(text), fence).toBe(`${PROOF.trimEnd()}\n`);
      expect(proofSha256(text)).toBe(sha256(`${PROOF.trimEnd()}\n`));
    }
    expect(proofOf("```lean\ntheorem t : True := trivial```")).toBe("theorem t : True := trivial\n");
  });

  it("keeps a text whole when its fence does not hold all of it, or holds another fence", () => {
    for (const text of ["Here is the proof:\n```lean\ntheorem t : True := trivial\n```", "```lean\na\n```\n```lean\nb\n```", "```python\nprint(1)\n```", "```lean\na ``` b\n```"]) {
      expect(proofOf(text), text).toBe(text);
    }
  });
});

describe("leanBlockOf", () => {
  it("reads the declaration, the commit and the kind, as the service reads them", () => {
    expect(leanBlockOf(JSON.parse(briefText()).brief)).toEqual({ decl: "Erdos1.erdos_1", commit: COMMIT, kind: "proof" });
    expect(leanBlockOf("Summarise this paragraph.")).toBeUndefined();
    expect(leanBlockOf(JSON.parse(briefText(`{"decl":"X","commit":"abc","kind":"proof"}`)).brief)).toBe("the lean check block's commit is not a full commit hash");
    expect(leanBlockOf(JSON.parse(briefText(`{"decl":"X","commit":"${COMMIT}","kind":"proof","extra":1}`)).brief)).toContain('has "extra"');
  });
});

describe("slotsFor", () => {
  it("gives one slot per minimum stake, at most four, and none below the minimum", () => {
    expect([slotsFor(MIN - 1n, MIN), slotsFor(MIN, MIN), slotsFor(3n * MIN + 1n, MIN), slotsFor(9n * MIN, MIN)]).toEqual([0, 1, 3, 4]);
  });
});

describe("readProof", () => {
  it("reads the file's bytes exactly, a byte order mark and surrounding whitespace included", () => {
    const file = join(dir(), "Proof.lean");
    const text = `﻿  ${PROOF}\n\n`;
    writeFileSync(file, text);
    const read = readProof(file);
    expect(read).toBe(text);
    expect(Buffer.from(toBytes(read)).equals(readFileSync(file))).toBe(true);
  });

  it("refuses a file that is missing, empty, blank, over 524,288 bytes or not UTF-8", () => {
    const folder = dir();
    const write = (name: string, bytes: string | Buffer) => {
      writeFileSync(join(folder, name), bytes);
      return join(folder, name);
    };
    expect(() => readProof(join(folder, "missing.lean"))).toThrow("could not be read (ENOENT)");
    expect(() => readProof(write("empty.lean", ""))).toThrow("is empty");
    expect(() => readProof(write("blank.lean", " \n\t\n"))).toThrow("holds only whitespace");
    expect(MAX_PROOF_BYTES).toBe(524_288);
    expect(() => readProof(write("big.lean", "a".repeat(524_289)))).toThrow("is 524,289 bytes, and the service takes at most 524,288 for an attempt");
    expect(() => readProof(write("wide.lean", "é".repeat(262_145)))).toThrow("is 524,290 bytes, and the service takes at most 524,288 for an attempt");
    expect(readProof(write("edge.lean", "a".repeat(524_288)))).toHaveLength(524_288);
    expect(readProof(write("wide-edge.lean", "é".repeat(262_144)))).toHaveLength(262_144);
    expect(() => readProof(write("latin1.lean", Buffer.from([0x74, 0x68, 0xe9, 0x6f])))).toThrow("is not valid UTF-8");
  });
});

describe("receiptProblems", () => {
  const mine = { task: 12n, account: worker.address, sha256: proofSha256(PROOF), hash: keccak256(toBytes(PROOF)) };

  it("finds nothing wrong with a receipt the brain key signed for this worker, this file and this task", async () => {
    expect(await receiptProblems(TESTNET, await reply(PROOF), mine, brainKey.address)).toEqual([]);
  });

  it("names a receipt signed by any other key", async () => {
    const problems = await receiptProblems(TESTNET, await reply(PROOF, { signer: worker }), mine, brainKey.address);
    expect(problems).toEqual([`it is signed by ${worker.address}, not by the brain key the DecisionLog names, ${brainKey.address}`]);
  });

  it("names a receipt for another file", async () => {
    const problems = await receiptProblems(TESTNET, await reply(PROOF, { sha256: "cd".repeat(32) }), mine, brainKey.address);
    expect(problems).toEqual([`its SHA-256 is "${"cd".repeat(32)}", not this file's ${mine.sha256}`, expect.stringContaining("the message it signs is not the one for attempt 1")]);
  });

  it("names a receipt for another solver, and says when the brain key could not be read", async () => {
    const problems = await receiptProblems(TESTNET, await reply(PROOF, { solver: OTHER }), mine, new Error("rpc down"));
    expect(problems[0]).toBe(`it names the solver "${OTHER.toLowerCase()}", not this worker, ${worker.address}`);
    expect(problems.at(-1)).toBe("the brain key could not be read from the DecisionLog (rpc down), so its signature was not checked");
  });
});

describe("submitProof", () => {
  it("signs exactly the file's bytes, sends them, checks the receipt and saves the attempt", async () => {
    const chain = fakeChain();
    const service = accepts({ slots: { used: 1, of: 2 } });
    const run = options({ fetcher: service.fetcher });
    expect(await submitProof(TESTNET, chain, run)).toBe(true);
    const [post] = service.posts;
    expect(post!.task).toBe("12");
    expect(post!.text).toBe(PROOF);
    const hash = keccak256(toBytes(PROOF));
    expect(await recoverMessageAddress({ message: attemptMessage(TESTNET.chainId, BOARD, 12n, hash), signature: post!.signature })).toBe(worker.address);
    const out = printed(run.log);
    expect(out).toContain("Lean check  decl Erdos1.erdos_1, kind proof, commit " + COMMIT);
    expect(out).toContain(`SHA-256     ${sha256(PROOF)}, the file's own`);
    expect(out).toContain("Sent: attempt 1 on task 12");
    expect(out).toContain("Slots       1 of 2 in use");
    expect(out).toContain(`Receipt     checks out: signed by the brain key ${brainKey.address}`);
    expect(out).toContain(`Watch       ${TESTNET.service}/lean/attempts/12`);
    expect(out).toContain("If this is the earliest attempt the Lean check accepts, in the order received, BrainChain hires this worker for task 12.");
    const file = join(run.dir!, `${worker.address}.testnet.lean.12.json`);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved).toEqual({
      task: "12",
      board: BOARD.toLowerCase(),
      chainId: TESTNET.chainId,
      attempts: [{ text: PROOF, hash, sha256: sha256(PROOF), attempt: 1, receivedAt: RECEIVED, receipt: (await reply(PROOF)).receipt }],
    });
  });

  it("says when a fenced file makes the service's SHA-256 differ from the file's own", async () => {
    const fenced = `\`\`\`lean\n${PROOF}\`\`\`\n`;
    const run = options({ text: fenced, dry: true, fetcher: accepts().fetcher });
    await submitProof(TESTNET, fakeChain(), run);
    expect(printed(run.log)).toContain(`SHA-256     ${sha256(PROOF)}, of what is inside the file's fence`);
    expect(printed(run.log)).toContain("Send the raw Lean file to keep the two the same.");
  });

  it("with --dry checks the task and prints what it would sign, and signs and sends nothing", async () => {
    const chain = fakeChain();
    const service = accepts();
    const run = options({ dry: true, fetcher: service.fetcher });
    expect(await submitProof(TESTNET, chain, run)).toBe(true);
    expect(service.calls).not.toHaveBeenCalled();
    expect(chain.wallet.signMessage).not.toHaveBeenCalled();
    expect(readdirSync(run.dir!)).toEqual([]);
    const out = printed(run.log);
    expect(out).toContain(`keccak256   ${keccak256(toBytes(PROOF))}`);
    expect(out).toContain(`The message it would sign:\n${attemptMessage(TESTNET.chainId, BOARD, 12n, keccak256(toBytes(PROOF)))}`);
    expect(out).toContain("dry run: nothing signed or sent.");
  });

  it("says the same file sent again has the same place, and keeps one copy of it", async () => {
    const folder = dir();
    const first = options({ fetcher: accepts().fetcher, dir: folder });
    await submitProof(TESTNET, fakeChain(), first);
    const again = options({ fetcher: accepts({ status: 200 }).fetcher, dir: folder });
    expect(await submitProof(TESTNET, fakeChain(), again)).toBe(true);
    const out = printed(again.log);
    expect(out).toContain("This file was already sent for task 12 by this worker: it is attempt 1, received at 2027-01-15T08:01:40.000Z, the same place as before.");
    expect(out).not.toContain("Slots");
    expect(readAttempts(worker.address, TESTNET, "12", folder)!.attempts).toHaveLength(1);
  });

  it("keeps every attempt the worker sends to a task, since any of them can win", async () => {
    const folder = dir();
    await submitProof(TESTNET, fakeChain(), options({ fetcher: accepts().fetcher, dir: folder }));
    const second = `${PROOF}-- shorter\n`;
    const service = fakeService(async ({ text }) => json(await reply(text, { attempt: 2, slots: { used: 2, of: 2 } }), 202));
    await submitProof(TESTNET, fakeChain(), options({ text: second, fetcher: service.fetcher, dir: folder }));
    expect(readAttempts(worker.address, TESTNET, "12", folder)!.attempts.map((a) => [a.attempt, a.text])).toEqual([
      [1, PROOF],
      [2, second],
    ]);
  });

  it("reports a receipt that fails a check loudly, saves the attempt all the same, and fails", async () => {
    const service = fakeService(async ({ text }) => json(await reply(text, { signer: worker, slots: { used: 1, of: 2 } }), 202));
    const run = options({ fetcher: service.fetcher });
    expect(await submitProof(TESTNET, fakeChain(), run)).toBe(false);
    const out = printed(run.log);
    expect(out).toContain(`warning: the receipt does not check out:\n  - it is signed by ${worker.address}`);
    expect(out).toContain("The attempt may still be recorded");
    expect(out).not.toContain("Receipt     checks out");
    expect(readAttempts(worker.address, TESTNET, "12", run.dir)!.attempts).toHaveLength(1);
  });

  it("prints the service's own sentence and status for each refusal, saves nothing, and says when to send again", async () => {
    const refusals: [Response, string][] = [
      [json({ error: "The signature could not be read." }, 400), "The service refused the attempt (400): The signature could not be read."],
      [json({ error: `${worker.address.toLowerCase()} is not a staked worker the board can hire.` }, 403), "(403): 0x"],
      [json({ error: "Not found." }, 404), `This BrainChain service does not take open Lean attempts (404 from ${new URL(TESTNET.service).host}).`],
      [json({ error: "Task 12 is not an open Lean task on this board." }, 409), "The service refused the attempt (409): Task 12 is not an open Lean task on this board."],
      [json({ error: "This file was already sent for task 12." }, 409), "(409): This file was already sent for task 12."],
      [json({ error: "The file is 524289 bytes; at most 524288 are accepted." }, 413), "(413): The file is 524289 bytes"],
      [json({ error: "Too many attempts from this address. Try again in a minute." }, 429, { "retry-after": "60" }), "Try again in a minute. Send it again in 60 seconds."],
      [json({ error: "0xabc may have 2 attempts waiting for a check. The next one frees at 2027-01-15T09:00:00.000Z." }, 429), "The next one frees at 2027-01-15T09:00:00.000Z. Send it again once a slot frees."],
      [json({ error: "The stake could not be read just now. Try again shortly." }, 503), "(503): The stake could not be read just now. Try again shortly. Send it again in a minute."],
      [new Response("<html>Bad gateway</html>", { status: 502 }), "answered 502 with no reason of its own. Send it again: the same file returns the same place if it arrived."],
    ];
    for (const [response, said] of refusals) {
      const run = options({ fetcher: fakeService(() => response).fetcher });
      await expect(submitProof(TESTNET, fakeChain(), run), said).rejects.toThrow(said);
      expect(readdirSync(run.dir!)).toEqual([]);
    }
  });

  it("refuses before sending anything when the task or the worker rules the attempt out", async () => {
    const cases: [Parameters<typeof fakeChain>[0], string][] = [
      [{ task: { status: 0 } }, "Task 12 does not exist on BrainChain testnet's task board."],
      [{ task: { status: Status.Hired } }, "Task 12 is hired, not open, so it takes no attempts."],
      [{ task: { deadline: NOW + 1_200n } }, "Task 12 takes no more attempts: they close 20 minutes before its deadline, 2027-01-15T08:20:00Z."],
      [{ task: { poster: worker.address } }, "This worker posted task 12, and a poster may not send attempts for its own task."],
      [{ standing: standing({ staked: MIN - 1n }) }, `Only a staked worker the board can hire may send attempts, and ${worker.address} cannot be hired yet: your stake is below the minimum`],
      [{ standing: standing({ allowed: false }) }, "cannot be hired yet: run"],
      [{ brief: JSON.stringify({ title: "Haiku", brief: "Write a haiku", levels: ["Good", "Bad"], passIndex: 0 }) }, "Task 12 is not a Lean task: its brief has no lean check block."],
    ];
    for (const [setup, said] of cases) {
      const chain = fakeChain(setup);
      const service = accepts();
      await expect(submitProof(TESTNET, chain, options({ fetcher: service.fetcher })), said).rejects.toThrow(said);
      expect(service.calls).not.toHaveBeenCalled();
      expect(chain.wallet.signMessage).not.toHaveBeenCalled();
    }
    const unread = fakeChain();
    unread.standing.mockRejectedValue(new Error("Could not reach rpc.testnet.usebrainchain.com"));
    await expect(submitProof(TESTNET, unread, options({ fetcher: accepts().fetcher }))).rejects.toThrow("Could not read BrainChain testnet to check task 12 before sending: Could not reach rpc.testnet.usebrainchain.com.");
  });

  it("refuses a file that holds the worker's key", async () => {
    const key = `0x${"4f".repeat(32)}`;
    const service = accepts();
    await expect(submitProof(TESTNET, fakeChain(), options({ text: `${PROOF}-- ${key}\n`, secrets: [key, key.slice(2)], fetcher: service.fetcher }))).rejects.toThrow("contains the worker's private key");
    expect(service.calls).not.toHaveBeenCalled();
  });
});

describe("submitProof --wait", () => {
  const hiredHere = { status: Status.Hired, model: workerId(worker.address) };

  it("says each change of the attempt's state once, and on the hire delivers exactly the file it sent", async () => {
    const text = `﻿${PROOF}\n\n   `;
    const service = fakeService(async (body) => json(await reply(body.text, { slots: { used: 1, of: 1 } }), 202), [
      [listed("queued", { sha256: proofSha256(text) })],
      [listed("queued", { sha256: proofSha256(text) })],
      [listed("checking", { sha256: proofSha256(text), why: "waiting for the checker" })],
      [listed("accepted", { sha256: proofSha256(text), stage: "kernel" })],
    ]);
    const chain = fakeChain({ tasks: [{}, {}, {}, {}, {}, hiredHere] });
    const run = options({ text, wait: true, fetcher: service.fetcher });
    expect(await submitProof(TESTNET, chain, run)).toBe(true);
    expect(chain.publish).toHaveBeenCalledExactlyOnceWith(12n, text);
    expect(chain.submit).toHaveBeenCalledWith(12n, keccak256(toBytes(text)), `${TESTNET.service}/results/12`, expect.any(Function));
    const lines = run.log.mock.calls.map((call) => String(call[0]));
    expect(lines.filter((line) => line === "attempt 1: queued")).toHaveLength(1);
    expect(lines).toContain("attempt 1: checking (waiting for the checker)");
    expect(lines.filter((line) => line.startsWith("attempt 1: accepted"))).toHaveLength(1);
    expect(lines).toContain(`Delivered task 12: ${TX}. BrainChain grades it with the Lean check next.`);
  });

  it("delivers the earlier attempt saved from another run when that is the one BrainChain hired", async () => {
    const folder = dir();
    const earlier = `${PROOF}-- the first try\n`;
    saveAttempt(worker.address, TESTNET, { task: "12", board: BOARD, chainId: TESTNET.chainId }, { ...(await savedFor(earlier, 1)) }, folder);
    const service = fakeService(async (body) => json(await reply(body.text, { attempt: 2, slots: { used: 2, of: 2 } }), 202), [
      [listed("accepted", { sha256: proofSha256(earlier) }), listed("queued", { attempt: 2 })],
    ]);
    const chain = fakeChain({ tasks: [{}, {}, hiredHere] });
    expect(await submitProof(TESTNET, chain, options({ wait: true, dir: folder, fetcher: service.fetcher }))).toBe(true);
    expect(chain.publish).toHaveBeenCalledExactlyOnceWith(12n, earlier);
  });

  it("counts a submit the board already holds as delivered", async () => {
    const chain = fakeChain({ tasks: [{}, {}, hiredHere] });
    chain.submit.mockRejectedValueOnce(new NotWaiting("The task no longer waits for a result"));
    chain.resultHash.mockResolvedValueOnce(keccak256(toBytes(PROOF)));
    const run = options({ wait: true, fetcher: fakeService(async (body) => json(await reply(body.text), 202), [[listed("accepted")]]).fetcher });
    expect(await submitProof(TESTNET, chain, run)).toBe(true);
    expect(printed(run.log)).toContain("Task 12 already holds this file as its result, so it is delivered.");
  });

  it("fails when the attempt is rejected, with the stage and when its slot frees", async () => {
    const run = options({ wait: true, fetcher: fakeService(async (body) => json(await reply(body.text), 202), [[listed("rejected", { stage: "lint" })]]).fetcher });
    const chain = fakeChain();
    expect(await submitProof(TESTNET, chain, run)).toBe(false);
    expect(printed(run.log)).toContain("attempt 1: rejected by the Lean check at stage lint");
    expect(printed(run.log)).toContain("Its slot stays in use for 24 hours after the verdict, so it frees by");
    expect(chain.publish).not.toHaveBeenCalled();
  });

  it("fails when the task is hired to another worker, closes, or reaches its deadline", async () => {
    const ends: [Partial<BoardTask>, string][] = [
      [{ status: Status.Hired, model: workerId(OTHER) }, `Task 12 was hired to another worker, ${OTHER.toLowerCase()}, so this attempt did not win.`],
      [{ status: Status.Refunded }, "Task 12 closed: it was refunded to its poster."],
      [{ deadline: NOW }, "Task 12's deadline, 2027-01-15T08:00:00Z, passed without a hire for this worker."],
    ];
    for (const [end, said] of ends) {
      const chain = fakeChain({ tasks: [{}, {}, end] });
      const run = options({ wait: true, fetcher: fakeService(async (body) => json(await reply(body.text), 202), [[listed("queued")]]).fetcher });
      expect(await submitProof(TESTNET, chain, run), said).toBe(false);
      expect(printed(run.log)).toContain(said);
      expect(chain.publish).not.toHaveBeenCalled();
    }
  });

  it("stops waiting on Ctrl-C, says the attempt stands, and promises --wait only while the task is open", async () => {
    const chain = fakeChain();
    const run = options({ wait: true, stopping: () => true, fetcher: fakeService(async (body) => json(await reply(body.text), 202)).fetcher });
    expect(await submitProof(TESTNET, chain, run)).toBe(true);
    expect(printed(run.log)).toContain(
      `Stopped waiting. The attempt stands: if it is the first the Lean check accepts, BrainChain hires this worker, and a running ${cli('run --exec "<command>"')} delivers this exact file. This command with --wait follows it again only while the task is open.`,
    );
    chain.task.mockResolvedValue({ ...(await chain.task()), status: Status.Hired, model: workerId(worker.address) });
    await expect(submitProof(TESTNET, chain, { ...run, stopping: () => false })).rejects.toThrow("Task 12 is hired, not open, so it takes no attempts.");
  });
});

async function savedFor(text: string, attempt: number): Promise<SavedAttempt> {
  const r = await reply(text, { attempt });
  return { text, hash: keccak256(toBytes(text)), sha256: proofSha256(text), attempt, receivedAt: RECEIVED, receipt: r.receipt };
}

describe("chooseAttempt", () => {
  it("picks the earliest accepted attempt of this worker's that the board did not pass over, by its SHA-256", async () => {
    const [a, b] = [await savedFor("a\n", 1), await savedFor("b\n", 3)];
    const list = [listed("rejected", { sha256: a.sha256 }), listed("accepted", { attempt: 2, solver: OTHER, sha256: "ff".repeat(32), passedOver: "not hireable" }), listed("accepted", { attempt: 3, sha256: b.sha256 })];
    expect(chooseAttempt([a, b], list, worker.address)).toBe(b);
    expect(chooseAttempt([a, b], [listed("accepted", { sha256: a.sha256, passedOver: "the board refused" })], worker.address)).toBeUndefined();
    expect(chooseAttempt([a], undefined, worker.address)).toBe(a);
    expect(() => chooseAttempt([a, b], undefined, worker.address)).toThrow("2 attempts are saved for the task, so which one BrainChain hired is not known yet");
  });
});

describe("savedProof", () => {
  const hired: HiredTask = { id: 12n, deadline: NOW + 3_600n, briefURI: "", briefHash: NO_HASH };
  const { task } = fakeChain({ task: { status: Status.Hired, model: workerId(worker.address) } });

  it("gives run the saved file BrainChain hired the worker for, and nothing for a task with none saved here", async () => {
    const folder = dir();
    const log: Log = vi.fn();
    const list = (attempts: ListedAttempt[] | Response) => fakeService(() => json({}), [attempts]).fetcher;
    expect(await savedProof(TESTNET, worker.address, { log, task, dir: folder, fetcher: list([]) })(hired)).toBeUndefined();
    const [a, b] = [await savedFor(" a \n", 1), await savedFor(" b \n", 2)];
    saveAttempt(worker.address, TESTNET, { task: "12", board: BOARD, chainId: TESTNET.chainId }, a, folder);
    expect(await savedProof(TESTNET, worker.address, { log, task, dir: folder, fetcher: list(new Response("down", { status: 503 })) })(hired)).toBe(" a \n");
    saveAttempt(worker.address, TESTNET, { task: "12", board: BOARD, chainId: TESTNET.chainId }, b, folder);
    expect(await savedProof(TESTNET, worker.address, { log, task, dir: folder, fetcher: list([listed("rejected", { sha256: a.sha256 }), listed("accepted", { attempt: 2, sha256: b.sha256 })]) })(hired)).toBe(" b \n");
    await expect(savedProof(TESTNET, worker.address, { log, task, dir: folder, fetcher: list(new Response("down", { status: 503 })) })(hired)).rejects.toThrow("which one BrainChain hired is not known yet");
    expect(await savedProof(TESTNET, worker.address, { log, task, dir: folder, fetcher: list([listed("rejected", { sha256: a.sha256 })]) })(hired)).toBeUndefined();
    expect(printed(log)).toContain("task 12: the service names no accepted attempt of this worker's that is saved here, so the command does the task");
  });

  it("ignores attempts saved for another board, where task ids mean other tasks", async () => {
    const folder = dir();
    saveAttempt(worker.address, TESTNET, { task: "12", board: OTHER, chainId: TESTNET.chainId }, await savedFor("a\n", 1), folder);
    expect(await savedProof(TESTNET, worker.address, { log: vi.fn(), task, dir: folder, fetcher: fakeService(() => json({})).fetcher })({ id: 12n, deadline: NOW, briefURI: "", briefHash: NO_HASH })).toBeUndefined();
  });
});
