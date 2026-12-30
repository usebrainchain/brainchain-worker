// What BrainChain's brain reads in a Lean task, as release 19 has it: the `lean check` block that makes a brief one,
// the Lean file a result delivers, and the most that file may hold.
import { keccak256, toBytes, type Hex } from "viem";

import { isObject } from "./state.js";

/** The most the service takes for a Lean file, sent as an attempt or delivered as a Lean task's result. */
export const MAX_PROOF_BYTES = 524_288;

const WHOLE_FENCE = /^```(?:lean4?)?[^\S\n]*\n([\s\S]*?)\n?```$/i;

/** The proof the service reads from a text: the inside of one fence that is the whole text, or else the text unchanged. */
export function proofOf(text: string): string {
  const inside = WHOLE_FENCE.exec(text.trim())?.[1];
  return inside !== undefined && !inside.includes("```") ? `${inside}\n` : text;
}

export interface LeanTask {
  decl: string;
  commit: string;
  kind: "proof" | "disproof" | "either";
}

const LEAN_BLOCK = /```lean[^\S\n]+check[^\S\n]*\n([\s\S]*?)```/gi;
const KINDS = ["proof", "disproof", "either"];

/** What a brief's `lean check` block pins, read as the service reads it; a string says why it pins nothing. Undefined when there is none. */
export function leanBlockOf(brief: string): LeanTask | string | undefined {
  const blocks = [...brief.matchAll(LEAN_BLOCK)];
  if (blocks.length === 0) return undefined;
  if (blocks.length > 1) return "the brief has more than one lean check block";
  let spec: unknown;
  try {
    spec = JSON.parse(blocks[0]![1]!);
  } catch {
    return "the lean check block is not valid JSON";
  }
  if (!isObject(spec)) return "the lean check block is not a JSON object";
  const extra = Object.keys(spec).find((key) => !["decl", "commit", "kind"].includes(key));
  if (extra) return `the lean check block has "${extra}", and takes only decl, commit and kind`;
  const { decl, commit, kind } = spec;
  if (typeof decl !== "string" || decl.length === 0 || decl.length > 300) return "the lean check block names no declaration";
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) return "the lean check block's commit is not a full commit hash";
  if (typeof kind !== "string" || !KINDS.includes(kind)) return `the lean check block's kind is not one of ${KINDS.join(", ")}`;
  return { decl, commit, kind: kind as LeanTask["kind"] };
}

/**
 * The statement a rule-graded task is held to (TaskBoard.postRuleGraded, set 3.7.0): keccak256 of the brief's block as
 * canonical JSON, {"commit","decl","kind"} with its keys in that order, as the brain posts it and the Lean check reads it.
 */
export const statementHashOf = ({ commit, decl, kind }: LeanTask): Hex => keccak256(toBytes(JSON.stringify({ commit, decl, kind })));

/**
 * Control characters other than line breaks, and format, private-use and surrogate code points, which the check's rules
 * refuse anywhere. It refuses unassigned code points too, by a Unicode version that may not be Node's, so those are its to find.
 */
const INVISIBLE = /(?![\n\r])[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u;

/**
 * Why the Lean check's rules refuse a file before Lean runs, as far as they can be read without Lean's own lexer, or
 * undefined when none of these does. The check reads the file as it is, so a fence around it is refused too. The rest
 * of the rules, such as sorry, axioms, string literals and the form of the claim, are for the public check to read.
 */
export function rulesProblem(text: string): string | undefined {
  if (proofOf(text) !== text) return "it is one fenced code block, and the Lean check reads the file exactly as it is, fence and all";
  if (text.startsWith("\uFEFF")) return "it starts with a byte order mark, and must start with the import of the upstream module";
  if (!text.startsWith("import ")) return "it must start with the import of the upstream module, with nothing before it";
  const hit = INVISIBLE.exec(text);
  if (!hit) return undefined;
  const line = text.slice(0, hit.index).split("\n").length;
  const shown = hit[0] === "\t" ? "a tab" : `U+${hit[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
  return `line ${line} holds ${shown}, and the rules refuse control and invisible characters other than line breaks`;
}
