import * as vscode from "vscode";

import {
  GIT_CLOSE_COMMAND,
  GIT_EXTENSION_ID,
  JJ_DIRECTORY,
} from "../constants";
import type { GitAPI, GitExtension, GitRepository } from "../git";
import { JujutsuRepository } from "./JujutsuRepository";

export class RepositoryManager implements vscode.Disposable {
  private readonly repositories = new Map<string, JujutsuRepository>();
  private readonly watchers: vscode.Disposable[] = [];
  private readonly repoDisposables = new Map<string, vscode.Disposable>();
  private selectedRepositoryKey: string | undefined;
  private git: GitAPI | undefined;
  private refreshQueue: Promise<void> = Promise.resolve();

  private readonly _onDidRefresh = new vscode.EventEmitter<void>();
  readonly onDidRefresh = this._onDidRefresh.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly outputChannel: vscode.LogOutputChannel,
  ) {}

  async initialize() {
    await this.attachToGitExtension();
    this.context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.rebuildWatchers();
        void this.refreshRepositories();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.updateSelectedRepository();
      }),
    );
    await this.rebuildWatchers();
    await this.refreshRepositories();
  }

  async refreshRepositories() {
    const runRefresh = async () => {
      const roots = await this.findRepositoryRoots();
      const rootKeys = new Set(roots.map((uri) => this.toKey(uri)));

      for (const [key, repository] of this.repositories) {
        if (!rootKeys.has(key)) {
          this.repoDisposables.get(key)?.dispose();
          this.repoDisposables.delete(key);
          repository.dispose();
          this.repositories.delete(key);
        }
      }

      for (const rootUri of roots) {
        const key = this.toKey(rootUri);
        if (!this.repositories.has(key)) {
          const repo = new JujutsuRepository(rootUri, this.outputChannel);
          this.repositories.set(key, repo);
          this.repoDisposables.set(
            key,
            repo.onDidChange(() => this._onDidRefresh.fire()),
          );
        }
      }

      await this.closeGitRepositoriesForJujutsuRoots();
      this.updateSelectedRepository();
    };

    this.refreshQueue = this.refreshQueue.then(runRefresh, runRefresh);

    await this.refreshQueue;
  }

  getSelectedRepository(): JujutsuRepository | undefined {
    return this.selectedRepositoryKey
      ? this.repositories.get(this.selectedRepositoryKey)
      : this.repositories.values().next().value;
  }

  dispose() {
    for (const d of this.repoDisposables.values()) {
      d.dispose();
    }
    this.repoDisposables.clear();
    for (const repository of this.repositories.values()) {
      repository.dispose();
    }
    this.repositories.clear();
    this._onDidRefresh.dispose();
    vscode.Disposable.from(...this.watchers).dispose();
  }

  private async attachToGitExtension() {
    const gitExtension =
      vscode.extensions.getExtension<GitExtension>(GIT_EXTENSION_ID);

    if (!gitExtension) {
      return;
    }

    const extensionExports = gitExtension.isActive
      ? gitExtension.exports
      : await gitExtension.activate();

    this.git = extensionExports?.getAPI?.(1);
    if (!this.git) {
      return;
    }

    this.context.subscriptions.push(
      this.git.onDidOpenRepository((repository) => {
        void this.maybeCloseGitRepository(repository);
      }),
    );
  }

  private updateSelectedRepository() {
    const activeUri =
      vscode.window.activeTextEditor?.document.uri ??
      vscode.workspace.workspaceFolders?.[0]?.uri;

    if (activeUri) {
      // Find the repository whose root is a prefix of the active URI
      const activeKey = this.toKey(activeUri);
      for (const key of this.repositories.keys()) {
        if (activeKey.startsWith(key)) {
          this.selectedRepositoryKey = key;
          return;
        }
      }
    }

    this.selectedRepositoryKey = this.repositories.keys().next().value;
  }

  private async rebuildWatchers() {
    vscode.Disposable.from(...this.watchers).dispose();
    this.watchers.length = 0;

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(folder, JJ_DIRECTORY),
      );

      watcher.onDidCreate(() => {
        void this.refreshRepositories();
      });
      watcher.onDidDelete(() => {
        void this.refreshRepositories();
      });

      this.watchers.push(watcher);
    }
  }

  private async findRepositoryRoots() {
    const roots = await Promise.all(
      (vscode.workspace.workspaceFolders ?? []).map((folder) =>
        this.findJjRoot(folder.uri),
      ),
    );

    return roots.filter(
      (rootUri): rootUri is vscode.Uri => rootUri !== undefined,
    );
  }

  private async findJjRoot(
    startUri: vscode.Uri,
  ): Promise<vscode.Uri | undefined> {
    let current = startUri;
    for (;;) {
      try {
        const stat = await vscode.workspace.fs.stat(
          vscode.Uri.joinPath(current, JJ_DIRECTORY),
        );
        if (stat.type & vscode.FileType.Directory) {
          return current;
        }
      } catch {
        // no .jj here, keep looking
      }
      const parent = vscode.Uri.joinPath(current, "..");
      if (parent.path === current.path) {
        return undefined;
      }
      current = parent;
    }
  }

  private async closeGitRepositoriesForJujutsuRoots() {
    if (!this.git) {
      return;
    }

    await Promise.all(
      this.git.repositories.map((repository) =>
        this.maybeCloseGitRepository(repository),
      ),
    );
  }

  private async maybeCloseGitRepository(repository: GitRepository) {
    if (!(await this.isJujutsuRoot(repository.rootUri))) {
      return;
    }

    try {
      await vscode.commands.executeCommand(
        GIT_CLOSE_COMMAND,
        repository.rootUri,
      );
    } catch (error) {
      console.warn("Failed to close Git repository for jj workspace", error);
    }
  }

  private async isJujutsuRoot(rootUri: vscode.Uri) {
    try {
      const stat = await vscode.workspace.fs.stat(
        vscode.Uri.joinPath(rootUri, JJ_DIRECTORY),
      );
      return Boolean(stat.type & vscode.FileType.Directory);
    } catch {
      return false;
    }
  }

  private toKey(uri: vscode.Uri) {
    return uri.toString().toLowerCase();
  }
}
