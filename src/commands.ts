import * as path from "path";
import * as vscode from "vscode";

import { COMMANDS } from "./constants";
import { toJjUri } from "./contentProvider";
import { GraphWebviewProvider } from "./graph/GraphWebviewProvider";
import * as jj from "./jj";
import { JujutsuRepository } from "./repository/JujutsuRepository";
import { RepositoryManager } from "./repository/RepositoryManager";
import { withCancelableProgress, withGitRemoteProgress } from "./cancelUtils";

export function registerCommands(
  context: vscode.ExtensionContext,
  repositoryManager: RepositoryManager,
  graphWebviewProvider: GraphWebviewProvider,
) {
  const getRepo = () => {
    const repo = repositoryManager.getSelectedRepository();
    if (!repo) {
      void vscode.window.showWarningMessage("No Jujutsu repository found.");
    }
    return repo;
  };

  const refreshAll = async () => {
    const repo = repositoryManager.getSelectedRepository();
    await repo?.refresh();
    await graphWebviewProvider.refresh();
  };

  const addToGitignoreAndUntrack = async (
    rootUri: vscode.Uri,
    cwd: string,
    pattern: string,
    paths: string[],
    token?: vscode.CancellationToken,
  ) => {
    const gitignorePath = vscode.Uri.joinPath(rootUri, ".gitignore");
    let content = "";
    try {
      const existing = await vscode.workspace.fs.readFile(gitignorePath);
      content = Buffer.from(existing).toString("utf-8");
      if (!content.endsWith("\n")) {
        content += "\n";
      }
    } catch {
      // .gitignore doesn't exist yet
    }
    content += pattern + "\n";
    await vscode.workspace.fs.writeFile(gitignorePath, Buffer.from(content));
    try {
      const op = jj.fileUntrack(cwd, paths);
      token?.onCancellationRequested(() => op.cancel());
      await op;
    } catch {
      // Untrack may fail if files are modified; the .gitignore entry
      // will prevent re-tracking on next snapshot regardless.
    }
  };

  /**
   * Check whether switching to `targetRevision` would cause currently-ignored
   * files to be auto-snapshotted because the target's .gitignore differs.
   * Returns "cancel" | "discard" | "keep".
   */
  const checkAtRiskFiles = async (
    repo: JujutsuRepository,
    targetRevision: string,
  ): Promise<{ action: "cancel" | "discard" | "keep"; files: string[] }> => {
    const files = await repo.getAtRiskFiles(targetRevision);
    if (files.length === 0) {
      return { action: "keep", files };
    }

    const fileList =
      files.length <= 10
        ? files.join("\n")
        : files.slice(0, 10).join("\n") + `\n... and ${files.length - 10} more`;

    const result = await vscode.window.showWarningMessage(
      `The following ignored files would be automatically tracked after switching:\n\n${fileList}`,
      { modal: true },
      "Discard Files",
      "Keep Files",
    );

    if (result === "Discard Files") {
      return { action: "discard", files };
    }
    if (result === "Keep Files") {
      return { action: "keep", files };
    }
    return { action: "cancel", files };
  };

  const handleAtRiskFiles = async (
    repo: JujutsuRepository,
    targetRevision: string,
  ): Promise<boolean> => {
    const { action, files } = await checkAtRiskFiles(repo, targetRevision);
    if (action === "cancel") {
      return false;
    }
    if (action === "discard") {
      for (const file of files) {
        try {
          const uri = vscode.Uri.joinPath(repo.rootUri, file);
          await vscode.workspace.fs.delete(uri, {
            recursive: file.endsWith("/"),
          });
        } catch {
          // ignore deletion errors
        }
      }
    }
    return true;
  };

  context.subscriptions.push(
    // New change: describe current change (if text entered) then create a new one
    vscode.commands.registerCommand(COMMANDS.newChange, async () => {
      const repo = getRepo();
      if (!repo) {
        return;
      }

      await withCancelableProgress("Creating new change", async (token) => {
        try {
          repo.cancelPendingDescribe();
          const message = repo.sourceControl.inputBox.value.trim();
          if (message) {
            const op = jj.describe(repo.rootUri.fsPath, message);
            token.onCancellationRequested(() => op.cancel());
            await op;
          }
          const op = jj.jjNew(repo.rootUri.fsPath);
          token.onCancellationRequested(() => op.cancel());
          await op;
          await refreshAll();
        } catch (error) {
          if (!token.isCancellationRequested) {
            void vscode.window.showErrorMessage(
              `Failed to create new change: ${error}`,
            );
          }
        }
      });
    }),

    // Refresh repositories
    vscode.commands.registerCommand(COMMANDS.refreshRepositories, async () => {
      await repositoryManager.refreshRepositories();
      await refreshAll();
    }),

    // Graph refresh
    vscode.commands.registerCommand(COMMANDS.graphRefresh, async () => {
      await graphWebviewProvider.refresh();
    }),

    // Push
    vscode.commands.registerCommand(COMMANDS.push, async () => {
      const repo = getRepo();
      if (!repo) {
        return;
      }
      await withGitRemoteProgress("Pushing", async (token, securityKey) => {
        try {
          const op = jj.gitPush(repo.rootUri.fsPath, { securityKey });
          token.onCancellationRequested(() => op.cancel());
          await op;
          await refreshAll();
        } catch (error) {
          if (!token.isCancellationRequested) {
            void vscode.window.showErrorMessage(`Push failed: ${error}`);
          }
        }
      });
    }),

    // Fetch
    vscode.commands.registerCommand(COMMANDS.fetch, async () => {
      const repo = getRepo();
      if (!repo) {
        return;
      }
      await withGitRemoteProgress("Fetching", async (token, securityKey) => {
        try {
          const op = jj.gitFetch(repo.rootUri.fsPath, { securityKey });
          token.onCancellationRequested(() => op.cancel());
          await op;
          await refreshAll();
        } catch (error) {
          if (!token.isCancellationRequested) {
            void vscode.window.showErrorMessage(`Fetch failed: ${error}`);
          }
        }
      });
    }),

    // Sync (fetch + push)
    vscode.commands.registerCommand(COMMANDS.sync, async () => {
      const repo = getRepo();
      if (!repo) {
        return;
      }
      await withGitRemoteProgress("Syncing", async (token, securityKey) => {
        const cwd = repo.rootUri.fsPath;
        try {
          const fetch = jj.gitFetch(cwd, { securityKey });
          token.onCancellationRequested(() => fetch.cancel());
          await fetch;

          const push = jj.gitPush(cwd, { securityKey });
          token.onCancellationRequested(() => push.cancel());
          await push;

          await refreshAll();
        } catch (error) {
          if (!token.isCancellationRequested) {
            void vscode.window.showErrorMessage(`Sync failed: ${error}`);
          }
        }
      });
    }),

    // Checkout (edit a change)
    vscode.commands.registerCommand(
      COMMANDS.checkout,
      async (changeId?: string) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }

        if (!changeId) {
          try {
            const entries = await jj.getLogEntries(
              repo.rootUri.fsPath,
              "immutable_heads()..",
              {
                changeId: jj.t<string>`change_id`,
                commitId: jj.t<string>`commit_id`,
                description: jj.t<string>`description.first_line`,
                author: jj.t<string>`author.name`,
                isCurrent: jj.t<boolean>`current_working_copy`,
              },
            );
            const items = entries.map((entry) => ({
              label: `$(git-commit) ${entry.changeId}`,
              description: entry.description,
              detail: `${entry.commitId} by ${entry.author}`,
              changeId: entry.changeId,
              picked: entry.isCurrent,
            }));
            const selected = await vscode.window.showQuickPick(items, {
              placeHolder: "Select a change to edit",
            });
            if (!selected) {
              return;
            }
            changeId = selected.changeId;
          } catch (error) {
            void vscode.window.showErrorMessage(
              `Failed to list changes: ${error}`,
            );
            return;
          }
        }

        if (!(await handleAtRiskFiles(repo, changeId))) {
          return;
        }

        await withCancelableProgress("Checking out", async (token) => {
          try {
            const op = jj.edit(repo.rootUri.fsPath, changeId);
            token.onCancellationRequested(() => op.cancel());
            await op;
            repo.cancelPendingDescribe();
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(`Checkout failed: ${error}`);
            }
          }
        });
      },
    ),

    // Clone
    vscode.commands.registerCommand(COMMANDS.clone, async () => {
      const url = await vscode.window.showInputBox({
        prompt: "Enter repository URL to clone",
        placeHolder: "https://github.com/user/repo.git",
      });
      if (!url) {
        return;
      }

      const folders = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        openLabel: "Select target folder",
      });
      if (!folders || folders.length === 0) {
        return;
      }

      const repoName = url.split("/").pop()?.replace(".git", "") ?? "repo";
      const targetPath = vscode.Uri.joinPath(folders[0], repoName).fsPath;

      await withGitRemoteProgress("Cloning", async (token, securityKey) => {
        try {
          const op = jj.gitClone(url, targetPath, { securityKey });
          token.onCancellationRequested(() => op.cancel());
          await op;
          const action = await vscode.window.showInformationMessage(
            `Cloned to ${targetPath}`,
            "Open",
          );
          if (action === "Open") {
            await vscode.commands.executeCommand(
              "vscode.openFolder",
              vscode.Uri.file(targetPath),
            );
          }
        } catch (error) {
          if (!token.isCancellationRequested) {
            void vscode.window.showErrorMessage(`Clone failed: ${error}`);
          }
        }
      });
    }),

    // Discard all changes
    vscode.commands.registerCommand(COMMANDS.discardAll, async () => {
      const repo = getRepo();
      if (!repo) {
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        "Discard all changes in the working copy?",
        { modal: true },
        "Discard",
      );
      if (confirm !== "Discard") {
        return;
      }
      await withCancelableProgress("Discarding changes", async (token) => {
        try {
          const op = jj.restore(repo.rootUri.fsPath);
          token.onCancellationRequested(() => op.cancel());
          await op;
          await refreshAll();
        } catch (error) {
          if (!token.isCancellationRequested) {
            void vscode.window.showErrorMessage(`Discard failed: ${error}`);
          }
        }
      });
    }),

    // Discard file
    vscode.commands.registerCommand(
      COMMANDS.discardFile,
      async (item: { resourceUri: vscode.Uri }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const relativePath = path.relative(
          repo.rootUri.fsPath,
          item.resourceUri.fsPath,
        );
        const confirm = await vscode.window.showWarningMessage(
          `Discard changes to "${relativePath}"?`,
          { modal: true },
          "Discard",
        );
        if (confirm !== "Discard") {
          return;
        }
        await withCancelableProgress("Discarding file", async (token) => {
          try {
            const op = jj.restore(repo.rootUri.fsPath, [relativePath]);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(`Discard failed: ${error}`);
            }
          }
        });
      },
    ),

    // Discard folder — VS Code passes the first child file's URI for folder
    // inline actions, so we extract the parent directory.
    vscode.commands.registerCommand(
      COMMANDS.discardFolder,
      async (item: { resourceUri: vscode.Uri }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const filePath = path.relative(
          repo.rootUri.fsPath,
          item.resourceUri.fsPath,
        );
        const folderPath = path.dirname(filePath);
        const confirm = await vscode.window.showWarningMessage(
          `Discard all changes in "${folderPath}"?`,
          { modal: true },
          "Discard",
        );
        if (confirm !== "Discard") {
          return;
        }
        await withCancelableProgress("Discarding folder", async (token) => {
          try {
            const op = jj.restore(repo.rootUri.fsPath, [folderPath]);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(`Discard failed: ${error}`);
            }
          }
        });
      },
    ),

    // Add file to .gitignore and untrack
    vscode.commands.registerCommand(
      COMMANDS.addToGitignore,
      async (state: vscode.SourceControlResourceState) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const relativePath = path.relative(
          repo.rootUri.fsPath,
          state.resourceUri.fsPath,
        );
        await withCancelableProgress("Updating .gitignore", async (token) => {
          await addToGitignoreAndUntrack(
            repo.rootUri,
            repo.rootUri.fsPath,
            `/${relativePath}`,
            [relativePath],
            token,
          );
          await refreshAll();
        });
      },
    ),

    // Add folder to .gitignore and untrack
    vscode.commands.registerCommand(
      COMMANDS.addFolderToGitignore,
      async (item: { resourceUri: vscode.Uri }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const filePath = path.relative(
          repo.rootUri.fsPath,
          item.resourceUri.fsPath,
        );
        const folderPath = path.dirname(filePath);
        await withCancelableProgress("Updating .gitignore", async (token) => {
          await addToGitignoreAndUntrack(
            repo.rootUri,
            repo.rootUri.fsPath,
            `/${folderPath}/`,
            [folderPath],
            token,
          );
          await refreshAll();
        });
      },
    ),

    // Untrack file
    vscode.commands.registerCommand(
      COMMANDS.untrack,
      async (state: vscode.SourceControlResourceState) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const relativePath = path.relative(
          repo.rootUri.fsPath,
          state.resourceUri.fsPath,
        );
        if (!(await jj.isGitIgnored(repo.rootUri.fsPath, relativePath))) {
          void vscode.window.showWarningMessage(
            `Cannot untrack "${relativePath}": the file must be added to a .gitignore first.`,
          );
          return;
        }
        await withCancelableProgress("Untracking file", async (token) => {
          try {
            const op = jj.fileUntrack(repo.rootUri.fsPath, [relativePath]);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(`Untrack failed: ${error}`);
            }
          }
        });
      },
    ),

    // Untrack folder
    vscode.commands.registerCommand(
      COMMANDS.untrackFolder,
      async (item: { resourceUri: vscode.Uri }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const filePath = path.relative(
          repo.rootUri.fsPath,
          item.resourceUri.fsPath,
        );
        const folderPath = path.dirname(filePath);
        if (!(await jj.isGitIgnored(repo.rootUri.fsPath, folderPath))) {
          void vscode.window.showWarningMessage(
            `Cannot untrack "${folderPath}": the folder must be added to a .gitignore first.`,
          );
          return;
        }
        await withCancelableProgress("Untracking folder", async (token) => {
          try {
            const op = jj.fileUntrack(repo.rootUri.fsPath, [folderPath]);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(`Untrack failed: ${error}`);
            }
          }
        });
      },
    ),

    // Open containing folder in OS
    vscode.commands.registerCommand(
      COMMANDS.openContainingFolder,
      async (state: vscode.SourceControlResourceState) => {
        await vscode.commands.executeCommand(
          "revealFileInOS",
          state.resourceUri,
        );
      },
    ),

    // Reveal in Explorer view
    vscode.commands.registerCommand(
      COMMANDS.revealInExplorer,
      async (state: vscode.SourceControlResourceState) => {
        await vscode.commands.executeCommand(
          "revealInExplorer",
          state.resourceUri,
        );
      },
    ),

    // Open changes (diff) for a single file
    vscode.commands.registerCommand(
      COMMANDS.openFileChanges,
      async (state: vscode.SourceControlResourceState) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const relativePath = path.relative(
          repo.rootUri.fsPath,
          state.resourceUri.fsPath,
        );
        const originalUri = toJjUri(
          relativePath,
          repo.rootUri.fsPath,
          repo.parentCommitId,
          repo.uriVersion,
        );
        await vscode.commands.executeCommand(
          "vscode.diff",
          originalUri,
          state.resourceUri,
          `${relativePath} (Change)`,
        );
      },
    ),

    // Open all changes
    vscode.commands.registerCommand(COMMANDS.openAllChanges, async () => {
      await vscode.commands.executeCommand(COMMANDS.graphOpenChanges, {
        changeId: "@",
      });
    }),

    // Open file
    vscode.commands.registerCommand(
      COMMANDS.openFile,
      async (state: vscode.SourceControlResourceState) => {
        await vscode.commands.executeCommand("vscode.open", state.resourceUri);
      },
    ),

    // Graph focus current
    vscode.commands.registerCommand(COMMANDS.graphFocusCurrent, () => {
      graphWebviewProvider.focusCurrent();
    }),

    // Graph expand/collapse all
    vscode.commands.registerCommand(COMMANDS.graphExpandAll, () => {
      graphWebviewProvider.expandAll();
    }),
    vscode.commands.registerCommand(COMMANDS.graphCollapseAll, () => {
      graphWebviewProvider.collapseAll();
    }),

    // Graph push/fetch (aliases)
    vscode.commands.registerCommand(COMMANDS.graphPush, () =>
      vscode.commands.executeCommand(COMMANDS.push),
    ),
    vscode.commands.registerCommand(COMMANDS.graphFetch, () =>
      vscode.commands.executeCommand(COMMANDS.fetch),
    ),

    // Graph toggle auto-refresh
    vscode.commands.registerCommand(COMMANDS.graphToggleAuto, () => {
      void vscode.window.showInformationMessage("Auto-refresh toggled.");
    }),

    // Open a diff with error handling
    vscode.commands.registerCommand(
      COMMANDS.diffChange,
      async (leftUri: vscode.Uri, rightUri: vscode.Uri, title: string) => {
        try {
          await vscode.commands.executeCommand(
            "vscode.diff",
            leftUri,
            rightUri,
            title,
          );
        } catch (error) {
          void vscode.window.showErrorMessage(`Failed to open diff: ${error}`);
        }
      },
    ),

    // Open changes for a revision (from webview context menu)
    vscode.commands.registerCommand(
      COMMANDS.graphOpenChanges,
      async (context: { changeId?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const changeId = context?.changeId;
        if (!changeId) {
          return;
        }
        await withCancelableProgress("Loading changes", async (token) => {
          try {
            const op = jj.getFileChangesForRevision(
              repo.rootUri.fsPath,
              changeId,
            );
            token.onCancellationRequested(() => op.cancel());
            const fileChanges = await op;
            const changes: [vscode.Uri, vscode.Uri, vscode.Uri][] =
              fileChanges.map((change) => {
                const leftUri = toJjUri(
                  change.sourcePath ?? change.path,
                  repo.rootUri.fsPath,
                  `${changeId}-`,
                  undefined,
                  changeId,
                );
                const rightUri = toJjUri(
                  change.path,
                  repo.rootUri.fsPath,
                  changeId,
                );
                const resourceUri = vscode.Uri.joinPath(
                  repo.rootUri,
                  change.path,
                );
                return [resourceUri, leftUri, rightUri];
              });
            await vscode.commands.executeCommand(
              "vscode.changes",
              `Changes (${changeId})`,
              changes,
            );
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(
                `Failed to open changes: ${error}`,
              );
            }
          }
        });
      },
    ),

    // Graph expansion file context menu commands
    vscode.commands.registerCommand(
      COMMANDS.graphFileOpenChanges,
      async (context: {
        changeId?: string;
        path?: string;
        sourcePath?: string;
      }) => {
        const repo = getRepo();
        if (!repo || !context?.changeId || !context?.path) {
          return;
        }
        const leftUri = toJjUri(
          context.sourcePath || context.path,
          repo.rootUri.fsPath,
          `${context.changeId}-`,
          undefined,
          context.changeId,
        );
        const rightUri = toJjUri(
          context.path,
          repo.rootUri.fsPath,
          context.changeId,
        );
        await vscode.commands.executeCommand(
          COMMANDS.diffChange,
          leftUri,
          rightUri,
          `${context.path} (${context.changeId.substring(0, 8)})`,
        );
      },
    ),

    vscode.commands.registerCommand(
      COMMANDS.graphFileOpenFile,
      async (context: { path?: string }) => {
        const repo = getRepo();
        if (!repo || !context?.path) {
          return;
        }
        const uri = vscode.Uri.joinPath(repo.rootUri, context.path);
        try {
          await vscode.workspace.fs.stat(uri);
        } catch {
          void vscode.window.showErrorMessage(
            `File not found on disk: ${context.path}`,
          );
          return;
        }
        await vscode.commands.executeCommand("vscode.open", uri);
      },
    ),

    vscode.commands.registerCommand(
      COMMANDS.graphFileOpenContainingFolder,
      async (context: { path?: string }) => {
        const repo = getRepo();
        if (!repo || !context?.path) {
          return;
        }
        const uri = vscode.Uri.joinPath(repo.rootUri, context.path);
        await vscode.commands.executeCommand("revealFileInOS", uri);
      },
    ),

    vscode.commands.registerCommand(
      COMMANDS.graphFileRevealInExplorer,
      async (context: { path?: string }) => {
        const repo = getRepo();
        if (!repo || !context?.path) {
          return;
        }
        const uri = vscode.Uri.joinPath(repo.rootUri, context.path);
        await vscode.commands.executeCommand("revealInExplorer", uri);
      },
    ),

    // New change from graph (jj new <revision>)
    vscode.commands.registerCommand(
      COMMANDS.graphNew,
      async (context: { changeId?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const changeId = context?.changeId;
        if (!changeId) {
          return;
        }
        if (!(await handleAtRiskFiles(repo, changeId))) {
          return;
        }
        await withCancelableProgress("Creating new change", async (token) => {
          try {
            repo.cancelPendingDescribe();
            const op = jj.jjNew(repo.rootUri.fsPath, changeId);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(
                `Failed to create new change: ${error}`,
              );
            }
          }
        });
      },
    ),

    // Edit change from graph (jj edit <revision>)
    vscode.commands.registerCommand(
      COMMANDS.graphEdit,
      async (context: { changeId?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const changeId = context?.changeId;
        if (!changeId) {
          return;
        }
        if (!(await handleAtRiskFiles(repo, changeId))) {
          return;
        }
        await withCancelableProgress("Editing change", async (token) => {
          try {
            repo.cancelPendingDescribe();
            const op = jj.edit(repo.rootUri.fsPath, changeId);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(
                `Failed to edit change: ${error}`,
              );
            }
          }
        });
      },
    ),

    // Generate new change ID (jj metaedit --update-change-id -r <commit-id>)
    vscode.commands.registerCommand(
      COMMANDS.graphNewChangeId,
      async (context: { commitId?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const commitId = context?.commitId;
        if (!commitId) {
          return;
        }
        const confirm = await vscode.window.showWarningMessage(
          `Generate a new change ID for this commit? This will invalidate any existing references to the current change ID.`,
          { modal: true },
          "Generate",
        );
        if (confirm !== "Generate") {
          return;
        }
        await withCancelableProgress(
          "Generating new change ID",
          async (token) => {
            try {
              const op = jj.updateChangeId(repo.rootUri.fsPath, commitId);
              token.onCancellationRequested(() => op.cancel());
              await op;
              await refreshAll();
            } catch (error) {
              if (!token.isCancellationRequested) {
                void vscode.window.showErrorMessage(
                  `Failed to generate new change ID: ${error}`,
                );
              }
            }
          },
        );
      },
    ),

    // Rebase change onto another (jj rebase -r <source> -d <destination>)
    vscode.commands.registerCommand(
      COMMANDS.graphRebase,
      async (context: { sourceChangeId?: string; targetChangeId?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const { sourceChangeId, targetChangeId } = context ?? {};
        if (!sourceChangeId || !targetChangeId) {
          return;
        }
        await withCancelableProgress("Rebasing", async (token) => {
          try {
            const op = jj.rebase(
              repo.rootUri.fsPath,
              sourceChangeId,
              targetChangeId,
            );
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(`Rebase failed: ${error}`);
            }
          }
        });
      },
    ),

    // Abandon change (jj abandon -r <revision>)
    vscode.commands.registerCommand(
      COMMANDS.graphAbandon,
      async (context: { changeId?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const changeId = context?.changeId;
        if (!changeId) {
          return;
        }
        const confirmed = await vscode.window.showWarningMessage(
          "Are you sure you want to abandon this change?",
          { modal: true },
          "Abandon",
        );
        if (confirmed !== "Abandon") {
          return;
        }
        await withCancelableProgress("Abandoning", async (token) => {
          try {
            repo.cancelPendingDescribe();
            const op = jj.abandon(repo.rootUri.fsPath, changeId);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(
                `Failed to abandon change: ${error}`,
              );
            }
          }
        });
      },
    ),

    // Describe a revision from graph (jj describe -r <revision> -m <message>)
    vscode.commands.registerCommand(
      COMMANDS.graphDescribe,
      async (context: { changeId?: string; description?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const changeId = context?.changeId;
        if (!changeId) {
          return;
        }
        const currentDescription = context?.description ?? "";
        const firstLine = currentDescription.split("\n")[0];
        const message = await vscode.window.showInputBox({
          prompt: `Describe change ${changeId.substring(0, 8)}`,
          value: firstLine,
          placeHolder: "Enter a description for this change",
        });
        if (message === undefined) {
          return;
        }
        await withCancelableProgress("Describing change", async (token) => {
          try {
            const op = jj.describe(repo.rootUri.fsPath, message, changeId);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(
                `Failed to describe change: ${error}`,
              );
            }
          }
        });
      },
    ),

    // Duplicate a revision from graph (jj duplicate -r <revision>)
    vscode.commands.registerCommand(
      COMMANDS.graphDuplicate,
      async (context: { changeId?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const changeId = context?.changeId;
        if (!changeId) {
          return;
        }
        await withCancelableProgress("Duplicating change", async (token) => {
          try {
            const op = jj.duplicate(repo.rootUri.fsPath, changeId);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(
                `Failed to duplicate change: ${error}`,
              );
            }
          }
        });
      },
    ),

    // Squash change into its parent (jj squash -r <revision>)
    vscode.commands.registerCommand(
      COMMANDS.graphSquash,
      async (context: { changeId?: string }) => {
        const repo = getRepo();
        if (!repo) {
          return;
        }
        const changeId = context?.changeId;
        if (!changeId) {
          return;
        }
        await withCancelableProgress("Squashing", async (token) => {
          try {
            repo.cancelPendingDescribe();
            const op = jj.squash(repo.rootUri.fsPath, changeId);
            token.onCancellationRequested(() => op.cancel());
            await op;
            await refreshAll();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(
                `Failed to squash change: ${error}`,
              );
            }
          }
        });
      },
    ),
  );
}
