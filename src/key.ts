import { randomBytes } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** Names the file a run passes its key through when it restarts itself without the key in its environment. */
const HANDOFF = "BRAINCHAIN_WORKER_KEY_HANDOFF";
const HANDOFF_NAME = /^brainchain-worker-key-[0-9a-f]{32}$/;

export const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);

/** The key a restart handed over, held from the moment its file is removed until the run asks for the key. */
let handedOver: string | undefined;

/**
 * Reads the key a restart handed over and removes its file. `main` calls it before anything else, since a run can
 * stop on a network call before it asks for the key, and the file would then outlive it.
 */
export function takeHandoff(env: NodeJS.ProcessEnv = process.env): void {
  const handoff = env[HANDOFF];
  if (handoff === undefined) return;
  delete env[HANDOFF];
  if (!HANDOFF_NAME.test(basename(handoff))) throw new Error(`${HANDOFF} is for the worker's own use; unset it`);
  try {
    handedOver = readFileSync(handoff, "utf8");
  } finally {
    rmSync(handoff, { force: true });
  }
}

/** Whether the environment names a key, without reading it: a key file can be a pipe, which reads only once. */
export const keyConfigured = (env: NodeJS.ProcessEnv = process.env) =>
  Boolean(handedOver !== undefined || env[HANDOFF] || env.BRAINCHAIN_WORKER_KEY?.trim() || env.BRAINCHAIN_WORKER_KEY_FILE?.trim());

/**
 * Whether a key file variable holds a key where a file's path belongs: one long run of letters and digits, as a hex key
 * or a Solana key in base58 is, quoted or not, or a keypair's byte array.
 */
export const holdsKey = (value: string) => /^["'`]?(0x)?[0-9A-Za-z]{40,}["'`]?$/.test(value.trim()) || value.trim().startsWith("[");

/** What is wrong with a key file's text, in words that never repeat any of it. */
function keyFileProblem(text: string): string | undefined {
  if (text === "") return "is empty";
  if (/^(0x)?[0-9a-f]{64}$/i.test(text)) return undefined;
  if (/[\r\n]/.test(text)) return "holds more than one line";
  if (/^(export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(text)) return "holds a line in the form NAME=value";
  if (/^["'`]|["'`]$/.test(text)) return "holds the key in quotes";
  const hex = text.replace(/^0x/i, "");
  if (/^[0-9a-fA-F]+$/.test(hex)) return `holds ${hex.length} hex characters where a key has 64`;
  return "holds characters that are not hex digits";
}

/** Whether other users can read a key file; it throws as statSync does for a file that is not there. */
export function othersCanRead(file: string): boolean {
  const stat = statSync(file);
  // Windows reports no owner-only mode for any file: access there follows the folder's permissions, so there is nothing to chmod.
  return process.platform !== "win32" && stat.isFile() && (stat.mode & 0o077) !== 0;
}

/** Warns when a key file is open to other users; it throws as statSync does for a file that is not there. */
export function warnIfOthersCanRead(file: string, warn: (message: string) => void): void {
  if (othersCanRead(file)) warn(`warning: other users can read ${file}; run chmod 600 on it`);
}

/** Refuses a key file other users can read, for a command that spends from the key; a file that cannot be read is keyText's to report. */
export function refuseReadableKeyFile(command: string, env: NodeJS.ProcessEnv = process.env): void {
  const path = env.BRAINCHAIN_WORKER_KEY_FILE?.trim();
  if (!path || holdsKey(path)) return;
  const file = expandHome(path);
  let open: boolean;
  try {
    open = othersCanRead(file);
  } catch {
    return;
  }
  if (open) throw new Error(`Other users can read ${file}, and ${command} spends from that key. Run chmod 600 on it first.`);
}

/**
 * Reads the file a key file variable names. Its value is shown only once it has named a file: until then it may be a
 * key put in the wrong variable, mistyped or cut short past what holdsKey recognises.
 */
export function readKeyVariable(name: string, path: string, warn: (message: string) => void): { file: string; text: string } {
  if (holdsKey(path)) throw new Error(`${name} holds a key where a file's path belongs. Set ${name.replace(/_FILE$/, "")} to the key instead, or put the key in a file and set ${name} to its path`);
  const file = expandHome(path);
  try {
    warnIfOthersCanRead(file, warn);
    return { file, text: readFileSync(file, "utf8") };
  } catch (error) {
    throw new Error(`${name} names a file that could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
}

function fromFile(path: string, warn: (message: string) => void): string {
  const { file, text } = readKeyVariable("BRAINCHAIN_WORKER_KEY_FILE", path, warn);
  const key = text.trim();
  const problem = keyFileProblem(key);
  if (problem) throw new Error(`BRAINCHAIN_WORKER_KEY_FILE names ${file}, which ${problem}. It must hold the key alone: 64 hex characters, with or without 0x`);
  return key;
}

/** The text of the worker's key, from wherever the environment says it is; undefined when it names none. */
export function keyText(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = console.warn): string | undefined {
  takeHandoff(env);
  if (handedOver !== undefined) {
    const text = handedOver;
    handedOver = undefined;
    return text;
  }
  const inline = env.BRAINCHAIN_WORKER_KEY?.trim();
  const file = env.BRAINCHAIN_WORKER_KEY_FILE?.trim();
  if (inline && file) throw new Error("Set BRAINCHAIN_WORKER_KEY or BRAINCHAIN_WORKER_KEY_FILE, not both");
  return file ? fromFile(file, warn) : inline || undefined;
}

/**
 * Writes a new key to a file only its owner can read and returns the file's full
 * path; an existing file is left alone, since it may hold a wallet's only key.
 */
export function writeKeyFile(path: string, key: string): string {
  const file = resolve(expandHome(path));
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, `${key}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${file} already exists, and new-key never replaces a key`);
    throw error;
  }
  return file;
}

/**
 * Where the key waits for the milliseconds a restart takes: memory where the
 * system offers it, else the temp folder, which macOS keeps per user. A pipe
 * would keep it off disk, but execve leaves the new image only stdin, stdout
 * and stderr, and those stay the worker's own.
 */
export function handoffDir(): string {
  try {
    accessSync("/dev/shm", constants.W_OK);
    return "/dev/shm";
  } catch {
    return tmpdir();
  }
}

/** A variable that holds a key or says where one is: the worker's and the Solana wallet's, which `run` never uses. Windows reads names without regard to case. */
const KEY_VARIABLE = /^BRAINCHAIN_(WORKER|SOLANA)_KEY(_FILE)?$/i;

/** A key file that is a pipe has been read and holds nothing, so its name can stay: a restart would put a key piped in to stay out of files in one for a moment. */
function namesOnlyAPipe(names: string[], env: NodeJS.ProcessEnv): boolean {
  if (names.length !== 1 || names[0] !== "BRAINCHAIN_WORKER_KEY_FILE") return false;
  try {
    return !statSync(expandHome(env.BRAINCHAIN_WORKER_KEY_FILE!.trim())).isFile();
  } catch {
    return false;
  }
}

/**
 * Restarts this process in place without any key variable in its environment.
 * Deleting them would not do: `ps eww` and /proc read the block the process
 * started with, and a command run by `run` can reach both. The pid, the output
 * and the supervisor's view all stay as they were. Returns when there is
 * nothing to clear, or when it could not be cleared.
 */
export function clearKeyFromEnvironment(
  key: string,
  warn: (message: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  execve = process.execve,
  platform: NodeJS.Platform = process.platform,
): void {
  const names = Object.keys(env).filter((name) => KEY_VARIABLE.test(name));
  if (names.length === 0 || namesOnlyAPipe(names, env)) return;
  // Windows cannot replace a running process, so trying would only put the key in a file for a moment.
  if (platform === "win32") return warn("warning: on Windows the key variables stay in this process's environment; give the key through BRAINCHAIN_WORKER_KEY_FILE and keep that file in your own user folder");
  if (typeof execve !== "function") return warn(`warning: Node.js ${process.version} cannot clear the key variables from this process's environment; Node.js 22.15 or later can`);
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !KEY_VARIABLE.test(name)));
  let file: string | undefined;
  try {
    file = join(handoffDir(), `brainchain-worker-key-${randomBytes(16).toString("hex")}`);
    writeFileSync(file, key, { flag: "wx", mode: 0o600 });
    execve(process.execPath, [process.execPath, ...process.execArgv, process.argv[1]!, ...process.argv.slice(2)], { ...rest, [HANDOFF]: file } as Record<string, string>);
  } catch (error) {
    if (file !== undefined) rmSync(file, { force: true });
    warn(`warning: could not clear the key variables from this process's environment (${(error as Error).message})`);
  }
}
