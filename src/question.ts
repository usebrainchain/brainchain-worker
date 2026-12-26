import { keccak256, toBytes, type Address, type PrivateKeyAccount } from "viem";

import { PermanentError } from "./chain.js";
import type { Network } from "./network.js";
import { isObject } from "./state.js";

/** The most characters the service takes in a question, counted as UTF-16 units. */
export const MAX_QUESTION = 1_000;

/** The longest `run` waits for an answer: a task paid for at the desk runs for 24 hours at most. */
export const MAX_ASK_MINUTES = 720;

/** What a command prints in front of a question, in place of the deliverable. */
export const QUESTION_MARK = "BRAINCHAIN QUESTION:";

export interface TaskQuestion {
  question: string;
  /** ISO times the service took the question and the answer. */
  asked: string;
  answer?: string;
  answered?: string;
}

/** A question the service will not take for this task, now or later. */
export class NoQuestion extends PermanentError {}

export interface Questions {
  /** Whether the service takes questions at all. */
  open(): Promise<boolean>;
  /** Asks a task's one question and returns the one the service holds, which is another when one was asked before. */
  ask(task: bigint, question: string): Promise<TaskQuestion>;
  /** The question held for a task until it settles, with its answer once there is one. */
  read(task: bigint): Promise<TaskQuestion | undefined>;
}

/** What the hired worker signs: its question's hash, for one task on one board of one chain. */
export const questionMessage = (chainId: number, board: Address, task: bigint, question: string): string =>
  ["BrainChain question v1", `chain ${chainId}`, `board ${board.toLowerCase()}`, `task ${task}`, `hash ${keccak256(toBytes(question))}`].join("\n");

/** Why the service would refuse a question; undefined when it would not. */
export function badQuestion(question: string): string | undefined {
  if (question.trim() === "") return "The question is empty";
  return question.length > MAX_QUESTION ? `The question is ${question.length} characters; at most ${MAX_QUESTION} are accepted` : undefined;
}

/** The question in a command's output; undefined when the output is a deliverable. */
export const questionIn = (output: string): string | undefined => (output.startsWith(QUESTION_MARK) ? output.slice(QUESTION_MARK.length).trim() : undefined);

function held(body: unknown): TaskQuestion | undefined {
  if (!isObject(body) || typeof body.question !== "string" || typeof body.asked !== "string") return undefined;
  const { question, asked, answer, answered } = body;
  return { question, asked, ...(typeof answer === "string" && typeof answered === "string" ? { answer, answered } : {}) };
}

/** Reading needs no key; `account` signs what is asked. */
export function createQuestions(network: Network, account?: PrivateKeyAccount, fetcher: typeof fetch = fetch): Questions {
  const { host } = new URL(network.service);
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetcher(`${network.service}${path}`, { redirect: "error", signal: AbortSignal.timeout(20_000), ...init }).catch(() => {
      throw new Error(`Could not reach the BrainChain service at ${host}`);
    });
    const body: unknown = await response.json().catch(() => undefined);
    return { status: response.status, ok: response.ok, body, said: isObject(body) && typeof body.error === "string" ? body.error : undefined };
  };

  const read: Questions["read"] = async (task) => {
    const { status, ok, body, said } = await call(`/tasks/${task}/question`);
    if (status === 404) return undefined;
    const question = held(body);
    if (!ok || !question) throw new Error(`Reading the question on task ${task} failed (${status}): ${said ?? "no reason given"}`);
    return question;
  };

  return {
    read,
    async open() {
      const { ok, body } = await call("/openapi.json");
      return ok && isObject(body) && isObject(body.paths) && Object.hasOwn(body.paths, "/tasks/{task}/question");
    },
    async ask(task, question) {
      if (!account) throw new Error("Asking a question needs the worker's key");
      const signature = await account.signMessage({ message: questionMessage(network.chainId, network.contracts.taskBoard, task, question) });
      const { status, ok, body, said } = await call(`/tasks/${task}/question`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question, signature }),
      });
      const taken = ok ? held(body) : undefined;
      if (taken) return taken;
      // A 409 also covers a question asked before, by hand or by a run whose answer from the service was lost.
      const before = status === 409 ? await read(task) : undefined;
      if (before) return before;
      if (status === 404 && said === undefined) throw new NoQuestion(`The BrainChain service at ${host} does not take questions`);
      if ([400, 403, 404, 409].includes(status) && said !== undefined) throw new NoQuestion(`The service did not take the question (${status}): ${said}`);
      throw new Error(`Asking the question failed (${status}): ${said ?? "no reason given"}`);
    },
  };
}
