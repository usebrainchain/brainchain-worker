import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keccak256, recoverMessageAddress, toBytes, zeroHash, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, describe, expect, it, vi } from "vitest";

import { Status, workerId } from "./chain.js";
import { main, parse } from "./cli.js";
import { MAINNET, TESTNET } from "./network.js";
import { MAX_PARTS, nameHelpers, partMessage, partsMessage, publishParts, signPart, type PartsChain, type SignedPart } from "./parts.js";

const worker = privateKeyToAccount(`0x${"11".repeat(32)}`);
const helper = privateKeyToAccount(`0x${"22".repeat(32)}`);
const other = privateKeyToAccount(`0x${"33".repeat(32)}`);
const RESULT = keccak256(toBytes("the delivered result"));
const PART = "the helper's part\n";

const dir = mkdtempSync(join(tmpdir(), "parts-"));
afterAll(() => rmSync(dir, { recursive: true }));
let files = 0;
const file = (text: string | Uint8Array) => {
  const path = join(dir, `${files++}`);
  writeFileSync(path, text);
  return path;
};
const saved = (part: object) => file(JSON.stringify(part));

function fake(task: Partial<Awaited<ReturnType<PartsChain["task"]>>> = {}, holds: boolean | undefined = true) {
  return {
    task: vi.fn(async () => ({ status: Status.Submitted as number, model: workerId(worker.address), resultHash: RESULT, ...task })),
    holds: vi.fn(async (_account: Address, _agentId: bigint): Promise<boolean | undefined> => holds),
  } satisfies PartsChain;
}
const options = (over: object = {}) => ({ task: 306n, worker: worker.address as string, agentId: "501", file: file(PART), ...over });
const signed = (over: object = {}, by = helper) => signPart(MAINNET, fake(), by, options(over));
/** A part whose fields were changed and signed again, so only the field is wrong. */
async function resigned(change: Partial<SignedPart>, by = helper): Promise<SignedPart> {
  const part = { ...(await signed()), ...change };
  return { ...part, signature: await by.signMessage({ message: partMessage(part, part) }) };
}
const name = (paths: string[], chain = fake()) => nameHelpers(MAINNET, chain, worker, { task: 306n, files: paths });

describe("sign-part", () => {
  it("signs the hash of the file's bytes for one task, worker and agent", async () => {
    const chain = fake();
    const bytes = Uint8Array.from([0xff, 0x00, 0x0d, 0x0a]);
    const part = await signPart(MAINNET, chain, helper, options({ file: file(bytes), worker: worker.address.toLowerCase() }));
    expect(part).toEqual({
      version: 1,
      chainId: MAINNET.chainId,
      board: MAINNET.contracts.taskBoard,
      task: "306",
      worker: worker.address,
      agent: { chainId: 4663, registry: MAINNET.identity, id: "501" },
      account: helper.address,
      hash: keccak256(bytes),
      signature: expect.stringMatching(/^0x[0-9a-f]{130}$/),
    });
    const message = [
      "BrainChain part v1",
      "chain 274663",
      `board ${MAINNET.contracts.taskBoard.toLowerCase()}`,
      "task 306",
      `worker ${worker.address.toLowerCase()}`,
      `agent eip155:4663:${MAINNET.identity!.toLowerCase()}:501`,
      `account ${helper.address.toLowerCase()}`,
      `hash ${keccak256(bytes)}`,
    ].join("\n");
    expect(await recoverMessageAddress({ message, signature: part.signature })).toBe(helper.address);
    expect(chain.holds).toHaveBeenCalledWith(helper.address, 501n);
  });

  it("signs before the task is hired, and refuses one hired to somebody else or that does not exist", async () => {
    await expect(signPart(MAINNET, fake({ status: Status.Open, model: zeroHash }), helper, options())).resolves.toBeDefined();
    await expect(signPart(MAINNET, fake({ model: workerId(other.address) }), helper, options())).rejects.toThrow(/^Task 306 was not given to /);
    await expect(signPart(MAINNET, fake({ status: 0, model: zeroHash }), helper, options())).rejects.toThrow("There is no task 306 on");
  });

  it("refuses an agent the key does not hold, a registry it cannot read, its own address, a bad address, a missing or empty file and testnet", async () => {
    await expect(signPart(MAINNET, fake({}, false), helper, options())).rejects.toThrow(/neither owns ERC-8004 agent 501/);
    const unread = fake();
    unread.holds.mockResolvedValue(undefined);
    await expect(signPart(MAINNET, unread, helper, options())).rejects.toThrow(/could not be read, so nothing was signed/);
    await expect(signed({ worker: helper.address })).rejects.toThrow(/this wallet's own address/);
    await expect(signed({ worker: "0x12" })).rejects.toThrow(/^--worker is the address/);
    await expect(signed({ file: join(dir, "none") })).rejects.toThrow(/could not be read \(ENOENT\)/);
    await expect(signed({ file: file("") })).rejects.toThrow(/is empty$/);
    await expect(signPart(TESTNET, fake(), helper, options())).rejects.toThrow(/works on mainnet only/);
  });
});

describe("name-helpers", () => {
  it("signs every part in order beside the result the board holds, and carries nothing else a helper wrote", async () => {
    const first = await signed();
    const second = await signed({ agentId: "777", file: file("another part") }, other);
    const statement = await name([saved({ ...first, note: "hire me" }), saved(second)]);
    expect(Object.keys(statement)).toEqual(["version", "chainId", "board", "task", "worker", "resultHash", "parts", "signature"]);
    expect(statement.resultHash).toBe(RESULT);
    expect(statement.parts).toEqual([first, second].map(({ agent, account, hash, signature }) => ({ agent, account, hash, signature })));
    const message = [
      "BrainChain parts v1",
      "chain 274663",
      `board ${MAINNET.contracts.taskBoard.toLowerCase()}`,
      "task 306",
      `worker ${worker.address.toLowerCase()}`,
      `result ${RESULT}`,
      `part ${first.hash} eip155:4663:${MAINNET.identity!.toLowerCase()}:501 ${helper.address.toLowerCase()}`,
      `part ${second.hash} eip155:4663:${MAINNET.identity!.toLowerCase()}:777 ${other.address.toLowerCase()}`,
    ].join("\n");
    expect(partsMessage(statement)).toBe(message);
    expect(await recoverMessageAddress({ message, signature: statement.signature })).toBe(worker.address);
  });

  it("makes the statement brainchain-verify's tests check, byte for byte", async () => {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/parts-statement.json", import.meta.url), "utf8"));
    expect(await name([saved(await signed())])).toEqual(fixture);
  });

  it("refuses a part for another board, task, worker or registry, by this worker itself, or with a signature that does not fit", async () => {
    for (const [part, why] of [
      [await resigned({ chainId: TESTNET.chainId }), /is for another board/],
      [await resigned({ board: other.address }), /is for another board/],
      [await resigned({ task: "307" }), /is for task 307, not 306/],
      [await resigned({ worker: other.address }), /is for the worker /],
      [await resigned({ agent: { chainId: 1, registry: MAINNET.identity!, id: "501" } }), /on another registry/],
      [await resigned({ agent: { chainId: 4663, registry: other.address, id: "501" } }), /on another registry/],
      [await resigned({ account: worker.address }, worker), /by this worker's own account/],
      [{ ...(await signed()), hash: RESULT }, /is not signed by /],
      [await resigned({}, other), /is not signed by /],
      [{ ...(await signed()), signature: `0x${"ff".repeat(65)}` as Hex }, /is not signed by /],
    ] as [SignedPart, RegExp][]) {
      const chain = fake();
      await expect(name([saved(part)], chain)).rejects.toThrow(why);
      expect(chain.task).not.toHaveBeenCalled();
    }
  });

  it("refuses a file that is not a signed part, the same part twice and more parts than a statement takes", async () => {
    const part = await signed();
    const { hash: _, ...short } = part;
    for (const text of ["[]", "null", JSON.stringify(short), JSON.stringify({ ...part, version: 2 }), JSON.stringify({ ...part, agent: { ...part.agent, id: "0501" } }), JSON.stringify({ ...part, signature: "0x12" })]) {
      await expect(name([file(text)])).rejects.toThrow(/is not a signed part/);
    }
    await expect(name([file("part")])).rejects.toThrow(/is not JSON$/);
    await expect(name([file(" ".repeat(16_385))])).rejects.toThrow(/over the 16384/);
    await expect(name([saved(part), saved(part)])).rejects.toThrow(/for a part already given/);
    await expect(name(Array.from({ length: MAX_PARTS + 1 }, () => "x"))).rejects.toThrow(/at most 20 parts/);
  });

  it("waits for the result, and signs only for this worker's task and helpers that hold their agents", async () => {
    const path = saved(await signed());
    await expect(name([path], fake({ status: Status.Hired, resultHash: zeroHash }))).rejects.toThrow(/holds no result for task 306 yet/);
    await expect(name([path], fake({ model: workerId(other.address) }))).rejects.toThrow(/^Task 306 was not given to /);
    await expect(name([path], fake({ status: 0, model: zeroHash }))).rejects.toThrow("There is no task 306 on");
    const chain = fake({}, false);
    await expect(name([path], chain)).rejects.toThrow(/neither owns ERC-8004 agent 501/);
    expect(chain.holds).toHaveBeenCalledWith(helper.address, 501n);
  });
});

describe("publish-parts", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/parts-statement.json", import.meta.url), "utf8"));
  const url = `${MAINNET.service}/parts/${MAINNET.contracts.taskBoard.toLowerCase()}/306.json`;
  const answer = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  /** Answers the POST with the first response and the read with the second. */
  function service(sent: Response | Error, read: Response | Error = answer(200, fixture)) {
    return vi.fn<typeof fetch>(async (_url, init) => {
      const next = init?.method === "POST" ? sent : read;
      if (next instanceof Error) throw next;
      return next;
    });
  }
  const kept = () => answer(200, { task: "306" });
  const publish = (fetcher: typeof fetch, path = saved(fixture)) => publishParts(MAINNET, path, fetcher);

  it("sends the statement as it was signed, reads it back and returns its address", async () => {
    const fetcher = service(kept());
    expect(await publish(fetcher)).toEqual({ task: "306", url });
    expect(fetcher.mock.calls.map(([to, init]) => [to, init?.method, init?.redirect])).toEqual([
      [`${MAINNET.service}/parts`, "POST", "error"],
      [url, undefined, "error"],
    ]);
    expect(fetcher.mock.calls[0]![1]!.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual(fixture);
  });

  it("takes a served statement that spells its addresses in another case", async () => {
    await expect(publish(service(kept(), answer(200, { ...fixture, worker: fixture.worker.toLowerCase() })))).resolves.toEqual({ task: "306", url });
  });

  it("refuses a file that is not a statement, and testnet, without sending anything", async () => {
    const fetcher = service(kept());
    const { parts: _, ...short } = fixture;
    for (const value of [[], null, await signed(), short, { ...fixture, parts: [{}] }, { ...fixture, version: 2 }, { ...fixture, board: "../x" }, { ...fixture, task: "../306" }, { ...fixture, signature: undefined }]) {
      await expect(publish(fetcher, file(JSON.stringify(value)))).rejects.toThrow(/is not a statement, as .*name-helpers` prints one$/);
    }
    await expect(publish(fetcher, file("{"))).rejects.toThrow(/is not JSON$/);
    await expect(publishParts(TESTNET, saved(fixture), fetcher)).rejects.toThrow(/works on mainnet only/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("gives the service's reason for a refusal, and says when the service does not publish statements", async () => {
    const taken = service(answer(409, { error: "Task 306 already has a statement,\u001b[2J and it cannot be changed." }));
    const refusal = await publish(taken).catch((error: Error) => error.message);
    expect(refusal).toMatch(/^The service did not publish the statement \(409\): Task 306 already has a statement,/);
    expect(refusal).not.toContain("\u001b");
    expect(taken).toHaveBeenCalledTimes(1);
    await expect(publish(service(answer(502, "<html>")))).rejects.toThrow("(502): no reason given");
    await expect(publish(service(answer(404, { error: "Not found." })))).rejects.toThrow(/does not publish statements of parts \(404 from /);
  });

  it("does not call a statement published until it reads the same one back", async () => {
    await expect(publish(service(new Error("timeout")))).rejects.toThrow(/may have arrived; sending the same one again is safe/);
    for (const read of [new Error("timeout"), answer(503, {}), answer(200, "<html>")]) {
      await expect(publish(service(kept(), read))).rejects.toThrow(`could not be read back from ${url}`);
    }
    for (const read of [null, { ...fixture, resultHash: zeroHash }, { ...fixture, parts: [] }]) {
      await expect(publish(service(kept(), answer(200, read)))).rejects.toThrow(/serves another statement than the one sent$/);
    }
  });
});

describe("the command line", () => {
  it("takes a task with up to 20 signed parts, and says how each command is used", async () => {
    expect(parse("name-helpers", ["306", ...Array.from({ length: MAX_PARTS }, (_, i) => `${i}.json`)]).positional).toHaveLength(MAX_PARTS + 1);
    for (const args of [["name-helpers"], ["name-helpers", "306"], ["name-helpers", "x", "a.json"], ["publish-parts"], ["sign-part", "306", "--file", "a"], ["sign-part", "0", "--file", "a", "--worker", worker.address, "--agent-id", "1"]]) {
      await expect(main(args)).rejects.toThrow(/^Usage: /);
    }
    await expect(main(["sign-part", "306", "--file", "a", "--worker", worker.address])).rejects.toThrow("sign-part needs --agent-id");
    await expect(main(["publish-parts", "a.json", "b.json"])).rejects.toThrow('Unexpected "b.json"');
  });
});
