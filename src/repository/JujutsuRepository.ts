import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

import {
  COMMANDS,
  SOURCE_CONTROL_ID,
  SOURCE_CONTROL_LABEL,
} from "../constants";
import { JJ_SCHEME, parseJjUri, toJjUri } from "../contentProvider";
import {
  describe,
  FileChange,
  FileStatus,
  getConflictedFiles,
  getChangedFilesBetweenRevisions,
  getFileChanges,
  getLogEntries,
  getTrackedFiles,
  getTrackedSnapshotAtRevision,
  resolveCommitId,
  t,
} from "../jj";
import {
  buildIgnoreRules,
  collectAtRiskFiles,
  collectTrackedDirs,
  gitignorePathForPrefix,
  IgnoreRule,
  IgnoreRuleSource,
  isIgnoredPath,
} from "./ignoreUtils";

const FILE_DECORATION: Record<FileStatus, vscode.FileDecoration> = {
  M: new vscode.FileDecoration(
    "M",
    "Modified",
    new vscode.ThemeColor("gitDecoration.modifiedResourceForeground"),
  ),
  A: new vscode.FileDecoration(
    "A",
    "Added",
    new vscode.ThemeColor("gitDecoration.untrackedResourceForeground"),
  ),
  D: new vscode.FileDecoration(
    "D",
    "Deleted",
    new vscode.ThemeColor("gitDecoration.deletedResourceForeground"),
  ),
  R: new vscode.FileDecoration(
    "R",
    "Renamed",
    new vscode.ThemeColor("gitDecoration.renamedResourceForeground"),
  ),
  C: new vscode.FileDecoration(
    "C",
    "Copied",
    new vscode.ThemeColor("gitDecoration.addedResourceForeground"),
  ),
};
for (const decoration of Object.values(FILE_DECORATION)) {
  decoration.propagate = true;
}

const IGNORED_DECORATION = new vscode.FileDecoration(
  undefined,
  "Ignored",
  new vscode.ThemeColor("gitDecoration.ignoredResourceForeground"),
);

export class JujutsuRepository
  implements vscode.Disposable, vscode.FileDecorationProvider
{
  public readonly sourceControl: vscode.SourceControl;
  private readonly changes: vscode.SourceControlResourceGroup;
  private readonly conflicts: vscode.SourceControlResourceGroup;
  private readonly trackedIgnored: vscode.SourceControlResourceGroup;
  private readonly disposables: vscode.Disposable[] = [];
  private _refreshInProgress = false;
  private _refreshQueued = false;
  private _refreshStartedAt = 0;
  private _refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private _parentCommitId = "";
  private _uriVersion = 0;
  private _statusFingerprint = "";
  private _ignoreStateFingerprint = "";
  private fileStatuses = new Map<string, FileStatus>();
  private sourcePaths = new Map<string, string>();
  private _trackedFiles = new Set<string>();
  private _trackedDirs = new Set<string>();
  private _ignoreRules: IgnoreRule[] = [];
  private _lastInputValue = "";
  private _inputPollTimer: ReturnType<typeof setInterval> | undefined;
  private _describeTimeout: ReturnType<typeof setTimeout> | undefined;
  private _describeOperation: ReturnType<typeof describe> | undefined;

  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  private readonly _onDidChangeFileDecorations = new vscode.EventEmitter<
    vscode.Uri[] | undefined
  >();
  readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

  get parentCommitId() {
    return this._parentCommitId;
  }

  get uriVersion() {
    return this._uriVersion;
  }

  constructor(
    public readonly rootUri: vscode.Uri,
    private readonly outputChannel: vscode.LogOutputChannel,
  ) {
    this.sourceControl = vscode.scm.createSourceControl(
      SOURCE_CONTROL_ID,
      SOURCE_CONTROL_LABEL,
      rootUri,
    );

    this.sourceControl.inputBox.placeholder =
      "Description (Ctrl+Enter to finish)";
    this.sourceControl.acceptInputCommand = {
      title: "New Change",
      command: COMMANDS.newChange,
    };

    // Poll the input box for changes and auto-describe
    this._inputPollTimer = setInterval(() => {
      const currentValue = this.sourceControl.inputBox.value;
      if (currentValue !== this._lastInputValue) {
        this._lastInputValue = currentValue;
        this.debouncedDescribe();
      }
    }, 200);

    this.sourceControl.quickDiffProvider = {
      provideOriginalResource: (uri: vscode.Uri) => {
        if (!this._parentCommitId || uri.scheme !== "file") {
          return undefined;
        }
        const relativePath = path.relative(this.rootUri.fsPath, uri.fsPath);
        if (!relativePath || relativePath.startsWith("..")) {
          return undefined;
        }
        if (!this._trackedFiles.has(relativePath)) {
          return undefined;
        }
        const status = this.fileStatuses.get(relativePath);
        if (status === "A") {
          return undefined;
        }
        const originalPath = this.sourcePaths.get(relativePath) ?? relativePath;
        return toJjUri(
          originalPath,
          this.rootUri.fsPath,
          this._parentCommitId,
          this._uriVersion,
        );
      },
    };

    this.conflicts = this.sourceControl.createResourceGroup(
      "conflicts",
      "Conflicts",
    );
    this.conflicts.hideWhenEmpty = true;
    this.conflicts.resourceStates = [];

    this.changes = this.sourceControl.createResourceGroup(
      "changes",
      "Modified files",
    );
    this.changes.resourceStates = [];

    this.trackedIgnored = this.sourceControl.createResourceGroup(
      "trackedIgnored",
      "Tracked ignored files",
    );
    this.trackedIgnored.hideWhenEmpty = true;
    this.trackedIgnored.resourceStates = [];

    const fileWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(rootUri, "**/*"),
    );
    const handleChange = (e: vscode.Uri) => {
      const rel = path.relative(rootUri.fsPath, e.fsPath);
      if (rel.startsWith(".jj/") || rel.startsWith(".git/")) {
        return;
      }
      this.scheduleRefresh();
    };
    fileWatcher.onDidChange(handleChange);
    fileWatcher.onDidCreate(handleChange);
    fileWatcher.onDidDelete(handleChange);
    this.disposables.push(fileWatcher);
    this.disposables.push(vscode.window.registerFileDecorationProvider(this));

    void this.refresh();
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    let relativePath: string;
    if (uri.scheme === JJ_SCHEME) {
      relativePath = parseJjUri(uri).filePath;
    } else {
      relativePath = path.relative(this.rootUri.fsPath, uri.fsPath);
    }
    if (!relativePath || relativePath.startsWith("..")) {
      return undefined;
    }
    const status = this.fileStatuses.get(relativePath);
    if (status) {
      return FILE_DECORATION[status];
    }
    if (
      uri.scheme !== JJ_SCHEME &&
      isIgnoredPath(relativePath, this._ignoreRules) &&
      !this._trackedFiles.has(relativePath) &&
      !this._trackedDirs.has(relativePath)
    ) {
      return IGNORED_DECORATION;
    }
    return undefined;
  }

  /**
   * Cancel any pending auto-describe so the next refresh can update the input
   * box without racing against a stale describe.
   */
  cancelPendingDescribe() {
    if (this._describeTimeout) {
      clearTimeout(this._describeTimeout);
      this._describeTimeout = undefined;
    }
    if (this._describeOperation) {
      this._describeOperation.cancel();
      this._describeOperation = undefined;
    }
  }

  private debouncedDescribe() {
    if (this._describeTimeout) {
      clearTimeout(this._describeTimeout);
    }
    if (this._describeOperation) {
      this._describeOperation.cancel();
      this._describeOperation = undefined;
    }
    this._describeTimeout = setTimeout(async () => {
      this._describeTimeout = undefined;
      const operation = describe(
        this.rootUri.fsPath,
        this.sourceControl.inputBox.value,
      );
      this._describeOperation = operation;
      try {
        await operation;
        this.scheduleRefresh();
      } catch {
        // ignore errors during auto-describe
      } finally {
        if (this._describeOperation === operation) {
          this._describeOperation = undefined;
        }
      }
    }, 500);
  }

  private static readonly MIN_REFRESH_INTERVAL = 2000;

  private scheduleRefresh() {
    if (this._refreshInProgress) {
      this._refreshQueued = true;
      return;
    }
    this.startRefreshCycle();
  }

  private startRefreshCycle() {
    this._refreshInProgress = true;
    this._refreshQueued = false;
    this._refreshStartedAt = Date.now();

    void this.refresh().finally(() => {
      if (this._refreshQueued) {
        const elapsed = Date.now() - this._refreshStartedAt;
        const delay = Math.max(
          0,
          JujutsuRepository.MIN_REFRESH_INTERVAL - elapsed,
        );
        this._refreshTimer = setTimeout(() => {
          this._refreshTimer = undefined;
          this.startRefreshCycle();
        }, delay);
      } else {
        this._refreshInProgress = false;
      }
    });
  }

  async refresh() {
    try {
      const [fileChanges, parentId, conflicts, decorationScopeChanged] =
        await Promise.all([
          getFileChanges(this.rootUri.fsPath),
          resolveCommitId(this.rootUri.fsPath, "@-"),
          getConflictedFiles(this.rootUri.fsPath),
          this.reloadTrackedFiles(),
        ]);
      this._parentCommitId = parentId;

      // Increment URI version when statuses change to avoid model collisions
      const fingerprint =
        fileChanges
          .map((f) => `${f.status}:${f.path}:${f.sourcePath ?? ""}`)
          .join("\n") +
        "\n!:" +
        conflicts.sort().join(",");
      if (fingerprint !== this._statusFingerprint) {
        this._uriVersion++;
        this._statusFingerprint = fingerprint;
      }

      // Track which URIs changed decoration so we can notify
      const prevPaths = new Set(this.fileStatuses.keys());
      this.fileStatuses.clear();
      this.sourcePaths.clear();
      const changedUris: vscode.Uri[] = [];

      for (const fc of fileChanges) {
        this.fileStatuses.set(fc.path, fc.status);
        if (fc.sourcePath) {
          this.sourcePaths.set(fc.path, fc.sourcePath);
        }
        changedUris.push(vscode.Uri.joinPath(this.rootUri, fc.path));
        prevPaths.delete(fc.path);
      }
      // Files that were tracked before but no longer changed
      for (const removed of prevPaths) {
        changedUris.push(vscode.Uri.joinPath(this.rootUri, removed));
      }

      this.changes.resourceStates = fileChanges.map((fc) =>
        this.toResourceState(fc),
      );
      this.conflicts.resourceStates = conflicts.map((filePath) => {
        const resourceUri = vscode.Uri.joinPath(this.rootUri, filePath);
        return {
          resourceUri,
          command: {
            title: "Open File",
            command: "vscode.open",
            arguments: [resourceUri],
          },
        };
      });
      // Populate tracked-but-gitignored files
      const showAll =
        vscode.workspace
          .getConfiguration("vsjj")
          .get<string>("trackedIgnoredFiles", "newlyAdded") === "all";
      const trackedIgnoredStates: vscode.SourceControlResourceState[] = [];
      for (const filePath of this._trackedFiles) {
        if (
          isIgnoredPath(filePath, this._ignoreRules) &&
          (showAll
            ? !this.fileStatuses.has(filePath)
            : this.fileStatuses.get(filePath) === "A")
        ) {
          const resourceUri = vscode.Uri.joinPath(this.rootUri, filePath);
          trackedIgnoredStates.push({
            resourceUri,
            command: {
              title: "Open File",
              command: "vscode.open",
              arguments: [resourceUri],
            },
          });
        }
      }
      this.trackedIgnored.resourceStates = trackedIgnoredStates;

      this.sourceControl.count = fileChanges.length;

      // Sync input box with current change description unless user is typing,
      // has typed since the last poll, or an auto-describe is still writing.
      if (
        !this._describeTimeout &&
        !this._describeOperation &&
        this.sourceControl.inputBox.value === this._lastInputValue
      ) {
        try {
          const descEntries = await getLogEntries(this.rootUri.fsPath, "@", {
            description: t<string>`description`,
          });
          const desc = (descEntries[0]?.description ?? "").replace(/\n$/, "");
          this._lastInputValue = desc;
          this.sourceControl.inputBox.value = desc;
        } catch {
          // ignore
        }
      }

      // Refresh all decorations when ignore visibility changes beyond the
      // current diff-status paths, such as tracked files being untracked.
      this._onDidChangeFileDecorations.fire(
        decorationScopeChanged ? undefined : changedUris,
      );
      this._onDidChange.fire();
    } catch (error) {
      console.warn("Failed to refresh jj status", error);
    }
  }

  private toResourceState(
    fileChange: FileChange,
  ): vscode.SourceControlResourceState {
    const resourceUri = vscode.Uri.joinPath(this.rootUri, fileChange.path);

    let command: vscode.Command;
    if (fileChange.status === "D") {
      command = {
        title: "Open Previous",
        command: "vscode.open",
        arguments: [
          toJjUri(
            fileChange.path,
            this.rootUri.fsPath,
            this._parentCommitId,
            this._uriVersion,
          ),
        ],
      };
    } else if (fileChange.status === "A") {
      command = {
        title: "Open File",
        command: "vscode.open",
        arguments: [resourceUri],
      };
    } else {
      const originalPath = fileChange.sourcePath ?? fileChange.path;
      command = {
        title: "Open Changes",
        command: COMMANDS.diffChange,
        arguments: [
          toJjUri(
            originalPath,
            this.rootUri.fsPath,
            this._parentCommitId,
            this._uriVersion,
          ),
          resourceUri,
          `${fileChange.path} (Change)`,
        ],
      };
    }

    return { resourceUri, command };
  }

  private async reloadTrackedFiles(): Promise<boolean> {
    const files = await getTrackedFiles(this.rootUri.fsPath);
    const gitignoreSources: IgnoreRuleSource[] = [];
    for (const file of files) {
      if (file === ".gitignore" || file.endsWith("/.gitignore")) {
        try {
          const content = await fs.promises.readFile(
            path.join(this.rootUri.fsPath, file),
            "utf-8",
          );
          gitignoreSources.push({
            prefix: file === ".gitignore" ? "" : path.dirname(file),
            content,
          });
        } catch {
          // Ignore tracked gitignores that no longer exist on disk.
        }
      }
    }

    // Also check for a root .gitignore that might not be tracked
    if (!files.has(".gitignore")) {
      try {
        const content = await fs.promises.readFile(
          path.join(this.rootUri.fsPath, ".gitignore"),
          "utf-8",
        );
        gitignoreSources.push({ prefix: "", content });
      } catch {
        // .gitignore doesn't exist on disk
      }
    }

    const rules = buildIgnoreRules(gitignoreSources);
    const nextFingerprint = this.getIgnoreStateFingerprint(files, rules);
    const changed = nextFingerprint !== this._ignoreStateFingerprint;

    this._trackedFiles = files;
    this._trackedDirs = collectTrackedDirs(files);
    this._ignoreRules = rules;
    this._ignoreStateFingerprint = nextFingerprint;

    return changed;
  }

  async getAtRiskFiles(targetRevision: string): Promise<string[]> {
    const startedAt = performance.now();
    const changedPathsResult = await this.measureAtRiskPhase("gitignore diff", () =>
      getChangedFilesBetweenRevisions(this.rootUri.fsPath, "@", targetRevision),
    );
    const changedGitignores = changedPathsResult.value.filter(
      (filePath) => filePath === ".gitignore" || filePath.endsWith("/.gitignore"),
    );
    if (changedGitignores.length === 0) {
      this.outputChannel.info(
        [
          `[switch-risk] repo=${this.rootUri.fsPath}`,
          `target=${targetRevision}`,
          `total=${this.formatDuration(performance.now() - startedAt)}`,
          `gitignoreDiff=${this.formatDuration(changedPathsResult.durationMs)}`,
          "workingTree=skipped",
          "targetSnapshot=skipped",
          "evaluate=skipped",
          "gitignoreChanges=0",
          "currentPaths=0",
          "currentGitignores=0",
          "targetTracked=0",
          "targetGitignores=0",
          "atRisk=0",
          "shortCircuit=yes",
        ].join(" "),
      );
      return [];
    }

    const [workingTreeResult, targetSnapshotResult] = await Promise.all([
      this.measureAtRiskPhase("working tree snapshot", () =>
        this.readWorkingTreeSnapshot(),
      ),
      this.measureAtRiskPhase("target revision snapshot", () =>
        getTrackedSnapshotAtRevision(this.rootUri.fsPath, targetRevision),
      ),
    ]);
    const collectStartedAt = performance.now();
    const atRiskFiles = collectAtRiskFiles({
      currentTrackedFiles: this._trackedFiles,
      currentPathsOnDisk: workingTreeResult.value.files,
      currentIgnoreSources: workingTreeResult.value.ignoreSources,
      targetTrackedFiles: targetSnapshotResult.value.trackedFiles,
      targetIgnoreSources: targetSnapshotResult.value.ignoreSources,
    });
    const collectDurationMs = performance.now() - collectStartedAt;

    this.outputChannel.info(
      [
        `[switch-risk] repo=${this.rootUri.fsPath}`,
        `target=${targetRevision}`,
        `total=${this.formatDuration(performance.now() - startedAt)}`,
        `gitignoreDiff=${this.formatDuration(changedPathsResult.durationMs)}`,
        `workingTree=${this.formatDuration(workingTreeResult.durationMs)}`,
        `targetSnapshot=${this.formatDuration(targetSnapshotResult.durationMs)}`,
        `evaluate=${this.formatDuration(collectDurationMs)}`,
        `gitignoreChanges=${changedGitignores.length}`,
        `currentPaths=${workingTreeResult.value.files.length}`,
        `currentGitignores=${workingTreeResult.value.ignoreSources.length}`,
        `targetTracked=${targetSnapshotResult.value.trackedFiles.size}`,
        `targetGitignores=${targetSnapshotResult.value.ignoreSources.length}`,
        `atRisk=${atRiskFiles.length}`,
        "shortCircuit=no",
      ].join(" "),
    );

    return atRiskFiles;
  }

  private getIgnoreStateFingerprint(
    files: ReadonlySet<string>,
    rules: ReadonlyArray<IgnoreRule>,
  ): string {
    return (
      [...files].sort().join("\n") +
      "\n---\n" +
      rules
        .map((rule) => `${gitignorePathForPrefix(rule.prefix)}\0${rule.content}`)
        .sort()
        .join("\n")
    );
  }

  private async readWorkingTreeSnapshot(): Promise<{
    files: string[];
    ignoreSources: IgnoreRuleSource[];
  }> {
    const rootPath = this.rootUri.fsPath;
    const entries = await fs.promises.readdir(rootPath, {
      recursive: true,
      withFileTypes: true,
    });
    const files: string[] = [];
    const gitignoreEntries: { fullPath: string; relativePath: string }[] = [];

    for (const entry of entries) {
      const fullPath = path.join(entry.parentPath, entry.name);
      const relativePath = path.relative(rootPath, fullPath);
      if (
        !relativePath ||
        relativePath === ".jj" ||
        relativePath === ".git" ||
        relativePath.startsWith(".jj/") ||
        relativePath.startsWith(".git/")
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }

      files.push(relativePath);
      if (entry.name === ".gitignore") {
        gitignoreEntries.push({ fullPath, relativePath });
      }
    }

    const ignoreSources = (
      await Promise.all(
        gitignoreEntries.map(async ({ fullPath, relativePath }) => {
          try {
            const content = await fs.promises.readFile(fullPath, "utf-8");
            return {
              prefix:
                relativePath === ".gitignore" ? "" : path.dirname(relativePath),
              content,
            };
          } catch {
            // Ignore gitignores that disappear during the scan.
            return undefined;
          }
        }),
      )
    ).filter((source): source is IgnoreRuleSource => source !== undefined);

    return { files, ignoreSources };
  }

  private async measureAtRiskPhase<T>(
    label: string,
    work: () => Promise<T>,
  ): Promise<{ value: T; durationMs: number }> {
    const startedAt = performance.now();
    try {
      return {
        value: await work(),
        durationMs: performance.now() - startedAt,
      };
    } catch (error) {
      this.outputChannel.warn(
        `[switch-risk] repo=${this.rootUri.fsPath} ${label} failed after ${this.formatDuration(
          performance.now() - startedAt,
        )}: ${error}`,
      );
      throw error;
    }
  }

  private formatDuration(durationMs: number): string {
    return `${durationMs.toFixed(1)}ms`;
  }

  dispose() {
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
    }
    if (this._inputPollTimer) {
      clearInterval(this._inputPollTimer);
    }
    if (this._describeTimeout) {
      clearTimeout(this._describeTimeout);
    }
    this._describeOperation?.cancel();
    this._onDidChange.dispose();
    this._onDidChangeFileDecorations.dispose();
    vscode.Disposable.from(...this.disposables).dispose();
    this.sourceControl.dispose();
  }
}
