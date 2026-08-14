import { execFile, spawn } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import { CancelablePromise, SecurityKeyCallbacks } from "./cancelUtils";

const execFileAsync = promisify(execFile);

export type JjSignature = {
  name: string;
  email: string;
  timestamp: string;
};

export type JjShortestIdPrefix = {
  prefix: string;
  rest: string;
};

export type FileStatus = "M" | "A" | "D" | "R" | "C";

const STATUS_MAP: Record<string, FileStatus> = {
  modified: "M",
  added: "A",
  removed: "D",
  renamed: "R",
  copied: "C",
};

export interface FileChange {
  status: FileStatus;
  path: string;
  sourcePath?: string;
}

function rootFileset(filePath: string): string {
  return `root:${JSON.stringify(filePath)}`;
}

function rootFilesets(filePaths: string[]): string[] {
  return filePaths.map(rootFileset);
}

function run(args: string[], cwd: string): CancelablePromise<string> {
  return new CancelablePromise(async (signal) => {
    const { stdout } = await execFileAsync("jj", args, {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
      signal,
    });
    return stdout;
  });
}

/** SSH multiplexing env so sequential fetch+push reuse one connection. */
function sshMuxEnv(): Record<string, string> {
  const controlPath = path.join(os.tmpdir(), "vsjj-ssh-%r@%h:%p");
  return {
    GIT_SSH_COMMAND: `ssh -o ControlMaster=auto -o "ControlPath=${controlPath}" -o ControlPersist=10`,
  };
}

/**
 * Tiny Node.js script used as SSH_ASKPASS.
 *
 * If the user has an original SSH_ASKPASS, we run it asynchronously with
 * piped stdio (so it can't block on a missing /dev/tty via stdin).  If it
 * exits quickly with output on stdout, we pass that through.  If it's
 * still running after 70 ms we assume it's blocked trying to read input
 * (e.g. from /dev/tty), kill it, take whatever it wrote to stderr as the
 * prompt text, and relay that to VS Code via a Unix socket.
 *
 * If there is no original askpass, we send SSH's prompt text straight to
 * VS Code.
 */
const ASKPASS_SCRIPT = `#!/usr/bin/env node
const { spawn } = require("child_process");
const net = require("net");
const prompt = process.argv.slice(2).join(" ");
function askVscode(displayPrompt) {
  const sock = net.createConnection(process.env.VSJJ_ASKPASS_SOCK, () => {
    sock.write(displayPrompt + "\\n");
  });
  let r = "";
  sock.on("data", (d) => { r += d; });
  sock.on("end", () => {
    if (r) { process.stdout.write(r.replace(/\\n$/, "")); process.exit(0); }
    process.exit(1);
  });
  sock.on("error", () => process.exit(1));
}
const original = process.env.VSJJ_ORIGINAL_ASKPASS;
if (!original) {
  askVscode(prompt);
} else {
  const child = spawn(original, process.argv.slice(2), {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  let done = false;
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  const timer = setTimeout(() => { if (!done) child.kill(); }, 70);
  child.on("error", () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    askVscode(prompt);
  });
  child.on("close", (code) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (stdout.length > 0) {
      process.stdout.write(stdout);
      process.exit(0);
    } else if (code === 0) {
      process.exit(0);
    } else {
      askVscode(stderr.trim() || prompt);
    }
  });
}
`;

function getAskpassScriptPath(): string {
  const p = path.join(os.tmpdir(), "vsjj-askpass.js");
  fs.writeFileSync(p, ASKPASS_SCRIPT, { mode: 0o755 });
  return p;
}

/**
 * Spawn a jj git-remote command with:
 *
 * 1. SSH multiplexing (ControlMaster) so fetch+push share one connection.
 * 2. Security-key touch detection via a silence timer on stderr.
 * 3. An SSH_ASKPASS helper so PIN / passphrase prompts appear in VS Code.
 */
function runGitRemote(
  args: string[],
  cwd: string | undefined,
  securityKey?: SecurityKeyCallbacks,
): CancelablePromise<string> {
  return new CancelablePromise(async (signal) => {
    // Set up a Unix socket so the askpass script can relay prompts to us.
    let server: net.Server | undefined;
    let socketPath: string | undefined;

    if (securityKey?.onSshAskPass) {
      socketPath = path.join(
        os.tmpdir(),
        `vsjj-ask-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sock`,
      );
      server = net.createServer((conn) => {
        let data = "";
        conn.on("data", (chunk) => {
          data += chunk.toString();
          const idx = data.indexOf("\n");
          if (idx !== -1) {
            const prompt = data.slice(0, idx);
            conn.removeAllListeners("data");
            if (/confirm user presence/i.test(prompt)) {
              // Auto-confirm; the actual touch is hardware-level
              // and handled by the silence-timer detection below.
              conn.end("\n");
            } else {
              void securityKey.onSshAskPass!(prompt).then((response) => {
                if (response !== undefined) {
                  conn.end(response + "\n");
                } else {
                  conn.end();
                }
              });
            }
          }
        });
        conn.on("error", () => {});
      });
      await new Promise<void>((r) => server!.listen(socketPath!, r));
    }

    try {
      return await new Promise<string>((resolve, reject) => {
        const proc = spawn("jj", args, {
          ...(cwd != null && { cwd }),
          env: {
            ...process.env,
            NO_COLOR: "1",
            ...sshMuxEnv(),
            ...(socketPath
              ? {
                  SSH_ASKPASS: getAskpassScriptPath(),
                  SSH_ASKPASS_REQUIRE: "force",
                  VSJJ_ASKPASS_SOCK: socketPath,
                  ...(process.env.SSH_ASKPASS
                    ? { VSJJ_ORIGINAL_ASKPASS: process.env.SSH_ASKPASS }
                    : {}),
                  DISPLAY: process.env.DISPLAY || ":0",
                }
              : {}),
          },
          signal,
          stdio: ["ignore", "pipe", "pipe"],
        });

        let stdout = "";
        let stderr = "";
        let prompted = false;
        let touchDetected = false;
        let settled = false;
        let silenceTimer: ReturnType<typeof setTimeout> | undefined;

        const detectTouch = () => {
          if (prompted && !touchDetected) {
            touchDetected = true;
            securityKey?.onSecurityKeyDone?.();
          }
        };

        // Reset the silence timer on every chunk of output.  When the
        // process goes quiet for 1.5 s and stderr contains the SSH
        // prompt, we know it's genuinely blocked on a key touch.
        const resetSilenceTimer = () => {
          if (prompted) {
            return;
          }
          clearTimeout(silenceTimer);
          silenceTimer = setTimeout(() => {
            if (!prompted && /confirm user presence/i.test(stderr)) {
              prompted = true;
              securityKey?.onSecurityKeyPrompt?.();
            }
          }, 1500);
        };

        proc.stdout.on("data", (data: Buffer) => {
          stdout += data.toString();
          detectTouch();
          resetSilenceTimer();
        });

        proc.stderr.on("data", (data: Buffer) => {
          stderr += data.toString();
          detectTouch();
          resetSilenceTimer();
        });

        proc.on("error", (err) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(silenceTimer);
          reject(err);
        });

        proc.on("close", (code) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(silenceTimer);
          detectTouch();
          if (code === 0) {
            resolve(stdout);
          } else {
            reject(new Error(stderr.trim() || `jj exited with code ${code}`));
          }
        });
      });
    } finally {
      server?.close();
      if (socketPath) {
        try {
          fs.unlinkSync(socketPath);
        } catch {
          // already cleaned up
        }
      }
    }
  });
}

const DIFF_TEMPLATE = `self.status() ++ "\\0" ++ self.path() ++ "\\0" ++ self.source().path() ++ "\\0"`;

function parseDiffOutput(output: string): FileChange[] {
  const parts = output.split("\0");
  const changes: FileChange[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const status = STATUS_MAP[parts[i]];
    const path = parts[i + 1];
    const sourcePath = parts[i + 2];
    if (status && path) {
      const change: FileChange = { status, path };
      if (sourcePath && sourcePath !== path) {
        change.sourcePath = sourcePath;
      }
      changes.push(change);
    }
  }
  return changes;
}

export function getFileChanges(cwd: string): CancelablePromise<FileChange[]> {
  return new CancelablePromise(async (signal) => {
    try {
      const output = await run(["diff", "-T", DIFF_TEMPLATE], cwd).withParent(
        signal,
      );
      return parseDiffOutput(output);
    } catch {
      return [];
    }
  });
}

export function getAllFileChanges(
  cwd: string,
  revset: string,
): CancelablePromise<Map<string, FileChange[]>> {
  return new CancelablePromise(async (signal) => {
    try {
      // One jj log call: for each commit output changeId + all file changes.
      // Line format: changeId\0status\0path\0sourcePath\0status\0path\0sourcePath\0...
      const template = `change_id ++ "\\0" ++ diff.files().map(|f| f.status() ++ "\\0" ++ f.path() ++ "\\0" ++ f.source().path() ++ "\\0").join("") ++ "\\n"`;
      const output = await run(
        ["log", "--no-graph", "-T", template, "-r", revset],
        cwd,
      ).withParent(signal);
      const map = new Map<string, FileChange[]>();
      for (const line of output.split("\n")) {
        if (!line) continue;
        const parts = line.split("\0");
        const changeId = parts[0];
        if (!changeId) continue;
        const files: FileChange[] = [];
        for (let i = 1; i + 2 < parts.length; i += 3) {
          const status = STATUS_MAP[parts[i]];
          const filePath = parts[i + 1];
          const sourcePath = parts[i + 2];
          if (status && filePath) {
            const change: FileChange = { status, path: filePath };
            if (sourcePath && sourcePath !== filePath) {
              change.sourcePath = sourcePath;
            }
            files.push(change);
          }
        }
        map.set(changeId, files);
      }
      return map;
    } catch {
      return new Map();
    }
  });
}

export function getFileChangesForRevision(
  cwd: string,
  revision: string,
): CancelablePromise<FileChange[]> {
  return new CancelablePromise(async (signal) => {
    try {
      const output = await run(
        ["diff", "-T", DIFF_TEMPLATE, "-r", revision],
        cwd,
      ).withParent(signal);
      return parseDiffOutput(output);
    } catch {
      return [];
    }
  });
}

export function getFileAtRevision(
  cwd: string,
  filePath: string,
  revision: string,
): CancelablePromise<string> {
  return new CancelablePromise(async (signal) => {
    try {
      return await run(
        ["file", "show", rootFileset(filePath), "-r", revision],
        cwd,
      ).withParent(signal);
    } catch {
      return "";
    }
  });
}

export function describe(
  cwd: string,
  message: string,
  revision?: string,
): CancelablePromise<string> {
  const args = ["describe", "-m", message];
  if (revision) {
    args.push("-r", revision);
  }
  return run(args, cwd);
}

export function jjNew(
  cwd: string,
  revision?: string,
): CancelablePromise<string> {
  return run(revision ? ["new", revision] : ["new"], cwd);
}

export function edit(cwd: string, revision: string): CancelablePromise<string> {
  return run(["edit", revision], cwd);
}

export function squash(
  cwd: string,
  revision: string,
): CancelablePromise<string> {
  return run(["squash", "-u", "-r", revision], cwd);
}

export function updateChangeId(
  cwd: string,
  commitId: string,
): CancelablePromise<string> {
  return run(["metaedit", "--update-change-id", "-r", commitId], cwd);
}

export function abandon(
  cwd: string,
  revision: string,
): CancelablePromise<string> {
  return run(["abandon", "-r", revision], cwd);
}

export function bookmarkList(cwd: string): CancelablePromise<string[]> {
  return new CancelablePromise(async (signal) => {
    const output = await run(
      ["bookmark", "list", "-T", 'if(remote || !present, "", name ++ "\\n")'],
      cwd,
    ).withParent(signal);
    return output
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith("push-"));
  });
}

export function getDirtyBookmarks(cwd: string): CancelablePromise<Set<string>> {
  return new CancelablePromise(async (signal) => {
    const output = await run(
      ["bookmark", "list", "-T", 'if(remote && tracked, name ++ "\\n")'],
      cwd,
    ).withParent(signal);
    return new Set(
      output
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    );
  });
}

export function bookmarkMove(
  cwd: string,
  name: string,
  revision: string,
  allowBackwards?: boolean,
): CancelablePromise<string> {
  const args = ["bookmark", "move", name, "--to", revision];
  if (allowBackwards) {
    args.push("--allow-backwards");
  }
  return run(args, cwd);
}

export function bookmarkCreate(
  cwd: string,
  name: string,
  revision: string,
): CancelablePromise<string> {
  return run(["bookmark", "create", name, "--revision", revision], cwd);
}

export function bookmarkDelete(
  cwd: string,
  name: string,
): CancelablePromise<string> {
  return run(["bookmark", "delete", name], cwd);
}

export function duplicate(
  cwd: string,
  revision: string,
): CancelablePromise<string> {
  return run(["duplicate", "-r", revision], cwd);
}

export function rebase(
  cwd: string,
  revision: string,
  destination: string,
): CancelablePromise<string> {
  return run(["rebase", "-s", revision, "-d", destination], cwd);
}

export function restore(
  cwd: string,
  paths?: string[],
): CancelablePromise<string> {
  return run(paths ? ["restore", ...rootFilesets(paths)] : ["restore"], cwd);
}

export function fileUntrack(
  cwd: string,
  paths: string[],
): CancelablePromise<string> {
  return run(["file", "untrack", ...rootFilesets(paths)], cwd);
}

export function getTrackedFiles(cwd: string): CancelablePromise<Set<string>> {
  return new CancelablePromise(async (signal) => {
    try {
      const output = await run(["file", "list"], cwd).withParent(signal);
      return parseTrackedFiles(output);
    } catch {
      return new Set();
    }
  });
}

export function getTrackedSnapshotAtRevision(
  cwd: string,
  revision: string,
): CancelablePromise<{
  trackedFiles: Set<string>;
  ignoreSources: { prefix: string; content: string }[];
}> {
  return new CancelablePromise(async (signal) => {
    try {
      const output = await run(
        ["file", "list", "-r", revision],
        cwd,
      ).withParent(signal);
      const trackedFiles = parseTrackedFiles(output);
      const gitignorePaths = [...trackedFiles].filter(
        (filePath) =>
          filePath === ".gitignore" || filePath.endsWith("/.gitignore"),
      );
      const ignoreSources = await Promise.all(
        gitignorePaths.map(async (filePath) => ({
          prefix:
            filePath === ".gitignore"
              ? ""
              : filePath.slice(0, -"/.gitignore".length),
          content: await getFileAtRevision(cwd, filePath, revision).withParent(
            signal,
          ),
        })),
      );
      return { trackedFiles, ignoreSources };
    } catch {
      return { trackedFiles: new Set(), ignoreSources: [] };
    }
  });
}

export function getChangedFilesBetweenRevisions(
  cwd: string,
  fromRevision: string,
  toRevision: string,
): CancelablePromise<string[]> {
  return new CancelablePromise(async (signal) => {
    try {
      const output = await run(
        ["diff", "--name-only", "--from", fromRevision, "--to", toRevision],
        cwd,
      ).withParent(signal);
      return output.split("\n").filter((line) => line);
    } catch {
      return [];
    }
  });
}

function parseTrackedFiles(output: string): Set<string> {
  const files = new Set<string>();
  for (const line of output.split("\n")) {
    if (line) {
      files.add(line);
    }
  }
  return files;
}

export function isGitIgnored(
  cwd: string,
  filePath: string,
): CancelablePromise<boolean> {
  return new CancelablePromise(async (signal) => {
    try {
      await execFileAsync(
        "git",
        ["check-ignore", "--no-index", "-q", filePath],
        {
          cwd,
          signal,
        },
      );
      return true;
    } catch {
      return false;
    }
  });
}

export function gitPush(
  cwd: string,
  options?: {
    remote?: string;
    revset?: string;
    change?: string;
    bookmark?: string | string[];
    securityKey?: SecurityKeyCallbacks;
  },
): CancelablePromise<string> {
  const cmd = ["git", "push", "--allow-empty-description"];
  if (options?.remote !== undefined) {
    cmd.push("--remote", options.remote);
  }
  if (options?.bookmark !== undefined) {
    const bookmarks = Array.isArray(options.bookmark)
      ? options.bookmark
      : [options.bookmark];
    for (const b of bookmarks) {
      cmd.push("--bookmark", b);
    }
  } else if (options?.change !== undefined) {
    cmd.push("--change", options.change);
  } else if (options?.revset !== undefined) {
    cmd.push("-r", options.revset);
  } else {
    cmd.push("--tracked");
  }
  return runGitRemote(cmd, cwd, options?.securityKey);
}

export function gitFetch(
  cwd: string,
  options?: { securityKey?: SecurityKeyCallbacks },
): CancelablePromise<string> {
  return runGitRemote(["git", "fetch"], cwd, options?.securityKey);
}

export function gitClone(
  url: string,
  targetPath: string,
  options?: { securityKey?: SecurityKeyCallbacks },
): CancelablePromise<string> {
  return runGitRemote(
    ["git", "clone", url, targetPath],
    undefined,
    options?.securityKey,
  );
}

export function resolveCommitId(
  cwd: string,
  revision: string,
): CancelablePromise<string> {
  return new CancelablePromise(async (signal) => {
    const output = await run(
      ["log", "--no-graph", "-r", revision, "-T", "commit_id"],
      cwd,
    ).withParent(signal);
    return output.trim();
  });
}

export function getConflictedFiles(cwd: string): CancelablePromise<string[]> {
  return new CancelablePromise(async (signal) => {
    try {
      const output = await run(["resolve", "--list"], cwd).withParent(signal);
      return output
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          // Format: "filepath    N-sided conflict..."
          const match = line.match(/^(.+?)\s+\d+-sided conflict$/);
          return match ? match[1] : line.trim();
        });
    } catch {
      return [];
    }
  });
}

export interface Template<T> {
  __type: T;
  source: string;
}

export function t<T>(
  template: TemplateStringsArray,
  ...literals: string[]
): Template<T> {
  let source = "";
  for (let i = 0; i < template.length; ++i) {
    if (i > 0) {
      const literal = literals[i - 1];
      source += `"${literal.replaceAll(/\\/g, "\\\\").replaceAll(/"/g, '\\"')}"`;
    }
    source += template[i];
  }
  return { __type: undefined!, source };
}

export type LogEntry<Schema extends { [key: string]: Template<any> }> = {
  [P in keyof Schema]: Schema[P] extends Template<infer T> ? T : never;
};

export type LogSchema = { [key: string]: Template<any> };

export function getLogEntries<Schema extends { [key: string]: Template<any> }>(
  cwd: string,
  revset: string,
  schema: Schema,
): CancelablePromise<
  {
    [P in keyof LogEntry<Schema>]: LogEntry<Schema>[P];
  }[]
> {
  return new CancelablePromise(async (signal) => {
    try {
      const output = await run(
        [
          "log",
          "--no-graph",
          "-T",
          Object.values(schema)
            .map((template) => `json(${template.source}) ++ "\\n"`)
            .join(" ++\n"),
          "-r",
          revset,
        ],
        cwd,
      ).withParent(signal);
      const parts = output.split("\n").filter((line) => line.trim() !== "");
      const result: Record<string, unknown>[] = [];
      const keys = Object.keys(schema);
      for (let i = 0; i < parts.length; i += keys.length) {
        const obj: Record<string, unknown> = {};
        for (let j = 0; j < keys.length; ++j) {
          obj[keys[j]] = JSON.parse(parts[i + j]);
        }
        result.push(obj);
      }
      return result as LogEntry<Schema>[];
    } catch (e) {
      console.error(e);
      return [];
    }
  });
}
