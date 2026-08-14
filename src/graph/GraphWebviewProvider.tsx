import * as vscode from "vscode";
import { renderToString } from "react-dom/server";

import { RepositoryManager } from "../repository/RepositoryManager";
import { JujutsuRepository } from "../repository/JujutsuRepository";
import {
  getLogEntries,
  getAllFileChanges,
  getFileChangesForRevision,
  bookmarkList,
  bookmarkMove,
  bookmarkCreate,
  bookmarkDelete,
  getDirtyBookmarks,
  gitPush,
  FileChange,
  JjShortestIdPrefix,
  JjSignature,
  LogEntry,
  LogSchema,
  t,
} from "../jj";
import { COMMANDS } from "../constants";
import { withGitRemoteProgress } from "../cancelUtils";
import { toJjUri } from "../contentProvider";

interface JjBookmarkRef {
  name: string;
  remote?: string;
  target: string[];
  dirty?: boolean;
}

const logSchema = {
  commitId: t<string>`commit_id`,
  changeId: t<string>`change_id`,
  shortCommitId: t<JjShortestIdPrefix>`commit_id.shortest(8)`,
  shortChangeId: t<JjShortestIdPrefix>`change_id.shortest(8)`,
  author: t<JjSignature>`author`,
  committer: t<JjSignature>`committer`,
  description: t<string>`description`,
  parents: t<string[]>`parents.map(|p| p.commit_id())`,
  isConflict: t<boolean>`conflict`,
  isCurrent: t<boolean>`current_working_copy`,
  isImmutable: t<boolean>`immutable`,
  bookmarks: t<JjBookmarkRef[]>`bookmarks`,
  isUnpushed: t<boolean>`!self.contained_in("::bookmarks() | ::remote_bookmarks()")`,
  isElided: t<boolean>`false`,
} satisfies LogSchema;

type Change = LogEntry<typeof logSchema>;

function bookmarkDisplayName(b: JjBookmarkRef): string {
  if (b.remote) return `${b.name}@${b.remote}`;
  if (b.dirty) return `${b.name}*`;
  return b.name;
}

function isPushBookmark(b: JjBookmarkRef): boolean {
  return !b.remote && b.name.startsWith("push-");
}

export class GraphWebviewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly repositoryManager: RepositoryManager,
  ) {}

  async resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
    };

    webviewView.webview.onDidReceiveMessage(async (message) => {
      if (message.type === "doubleClick" && message.changeId) {
        const action = vscode.workspace
          .getConfiguration("vsjj")
          .get<string>("defaultDoubleClickAction", "smart");
        let command: string;
        if (action === "edit") {
          command = COMMANDS.graphEdit;
        } else if (action === "new") {
          command = COMMANDS.graphNew;
        } else {
          // smart: edit if empty description or conflict, new otherwise
          command =
            !message.hasDescription || message.isConflict
              ? COMMANDS.graphEdit
              : COMMANDS.graphNew;
        }
        await vscode.commands.executeCommand(command, {
          changeId: message.changeId,
        });
      }
      if (
        message.type === "rebase" &&
        message.sourceChangeId &&
        message.targetChangeId
      ) {
        await vscode.commands.executeCommand(COMMANDS.graphRebase, {
          sourceChangeId: message.sourceChangeId,
          targetChangeId: message.targetChangeId,
        });
      }
      if (message.type === "getFileChanges" && message.changeId) {
        const repo = this.repositoryManager.getSelectedRepository();
        if (repo) {
          const files = await getFileChangesForRevision(
            repo.rootUri.fsPath,
            message.changeId,
          );
          await webviewView.webview.postMessage({
            type: "fileChanges",
            changeId: message.changeId,
            files,
          });
        }
      }
      if (message.type === "openFile" && message.path) {
        const repo = this.repositoryManager.getSelectedRepository();
        if (repo) {
          const uri = vscode.Uri.joinPath(repo.rootUri, message.path);
          await vscode.commands.executeCommand("vscode.open", uri);
        }
      }
      if (
        message.type === "openFileChange" &&
        message.changeId &&
        message.path
      ) {
        const repo = this.repositoryManager.getSelectedRepository();
        if (repo) {
          const leftUri = toJjUri(
            message.sourcePath || message.path,
            repo.rootUri.fsPath,
            `${message.changeId}-`,
            undefined,
            message.changeId,
          );
          const rightUri = toJjUri(
            message.path,
            repo.rootUri.fsPath,
            message.changeId,
          );
          await vscode.commands.executeCommand(
            COMMANDS.diffChange,
            leftUri,
            rightUri,
            `${message.path} (${message.changeId.substring(0, 8)})`,
          );
        }
      }
      if (message.type === "moveBookmarkHere" && message.changeId) {
        const repo = this.repositoryManager.getSelectedRepository();
        if (!repo) return;
        let names: string[] = [];
        try {
          names = await bookmarkList(repo.rootUri.fsPath);
        } catch {
          names = [];
        }
        if (names.length === 0) {
          await vscode.window.showInformationMessage("No bookmarks found.");
          return;
        }
        const selected = await vscode.window.showQuickPick(names, {
          placeHolder: "Select a bookmark to move here",
        });
        if (!selected) return;
        try {
          await bookmarkMove(repo.rootUri.fsPath, selected, message.changeId);
        } catch (e) {
          const stderr = (e as { stderr?: string }).stderr ?? String(e);
          if (stderr.includes("backwards or sideways")) {
            const confirm = await vscode.window.showWarningMessage(
              `Are you sure you want to move the bookmark "${selected}" backwards or sideways?`,
              { modal: true },
              "Move Backwards",
            );
            if (confirm !== "Move Backwards") return;
            try {
              await bookmarkMove(
                repo.rootUri.fsPath,
                selected,
                message.changeId,
                true,
              );
            } catch (e2) {
              const msg2 = (e2 as { stderr?: string }).stderr ?? String(e2);
              await vscode.window.showErrorMessage(
                `Failed to move bookmark: ${msg2}`,
              );
              return;
            }
          } else {
            await vscode.window.showErrorMessage(
              `Failed to move bookmark: ${stderr}`,
            );
            return;
          }
        }
        await repo.refresh();
        await this.refresh();
      }
      if (message.type === "deleteBookmark" && message.bookmarkName) {
        const repo = this.repositoryManager.getSelectedRepository();
        if (!repo) return;
        const choice = await vscode.window.showWarningMessage(
          `Delete bookmark "${message.bookmarkName}"?`,
          { modal: true },
          "Delete and Push",
          "Delete Locally",
        );
        if (!choice) return;
        const cwd = repo.rootUri.fsPath;
        try {
          await bookmarkDelete(cwd, message.bookmarkName);
        } catch (e) {
          const stderr = (e as { stderr?: string }).stderr ?? String(e);
          await vscode.window.showErrorMessage(
            `Failed to delete bookmark: ${stderr}`,
          );
          return;
        }
        if (choice === "Delete and Push") {
          await withGitRemoteProgress("Pushing", async (token, securityKey) => {
            try {
              const op = gitPush(cwd, {
                bookmark: message.bookmarkName,
                securityKey,
              });
              token.onCancellationRequested(() => op.cancel());
              await op;
            } catch (error) {
              if (!token.isCancellationRequested) {
                void vscode.window.showErrorMessage(
                  `Failed to push bookmark deletion: ${error}`,
                );
              }
            }
          });
        }
        await repo.refresh();
        await this.refresh();
      }
      if (message.type === "newBookmarkHere" && message.changeId) {
        const repo = this.repositoryManager.getSelectedRepository();
        if (!repo) return;
        const name = await vscode.window.showInputBox({
          placeHolder: "Bookmark name",
          prompt: "Enter a name for the new bookmark",
        });
        if (!name) return;
        try {
          await bookmarkCreate(repo.rootUri.fsPath, name, message.changeId);
        } catch (e) {
          const stderr = (e as { stderr?: string }).stderr ?? String(e);
          await vscode.window.showErrorMessage(
            `Failed to create bookmark: ${stderr}`,
          );
          return;
        }
        await repo.refresh();
        await this.refresh();
      }
      if (message.type === "unpublishChange" && message.changeId) {
        const repo = this.repositoryManager.getSelectedRepository();
        if (!repo) return;
        const cwd = repo.rootUri.fsPath;
        const descendants = await getLogEntries(
          cwd,
          `${message.changeId}::`,
          logSchema,
        );
        const pushBookmarks: { name: string; description: string }[] = [];
        for (const desc of descendants) {
          for (const b of desc.bookmarks) {
            if (isPushBookmark(b)) {
              pushBookmarks.push({
                name: b.name,
                description: desc.description || "(empty description)",
              });
            }
          }
        }
        if (pushBookmarks.length === 0) return;
        const lines = pushBookmarks.map(
          (pb) => `  \u2022 ${pb.description}`,
        );
        const confirm = await vscode.window.showWarningMessage(
          pushBookmarks.length === 1
            ? `Unpublish 1 change?\n\n${lines.join("\n")}`
            : `Unpublish ${pushBookmarks.length} changes?\n\n${lines.join("\n")}`,
          { modal: true },
          "Unpublish",
        );
        if (confirm !== "Unpublish") return;
        try {
          for (const pb of pushBookmarks) {
            await bookmarkDelete(cwd, pb.name);
          }
        } catch (e) {
          const stderr = (e as { stderr?: string }).stderr ?? String(e);
          await vscode.window.showErrorMessage(
            `Failed to delete bookmark: ${stderr}`,
          );
          return;
        }
        await withGitRemoteProgress("Pushing", async (token, securityKey) => {
          try {
            const op = gitPush(cwd, {
              bookmark: pushBookmarks.map((pb) => pb.name),
              securityKey,
            });
            token.onCancellationRequested(() => op.cancel());
            await op;
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(
                `Failed to push bookmark deletion: ${error}`,
              );
            }
          }
        });
        await repo.refresh();
        await this.refresh();
      }
      if (
        message.type === "push" &&
        Array.isArray(message.changeIds) &&
        message.changeIds.length > 0
      ) {
        const repo = this.repositoryManager.getSelectedRepository();
        if (!repo) return;
        const revset = message.changeIds.join(" | ");
        await withGitRemoteProgress("Pushing", async (token, securityKey) => {
          try {
            const op = gitPush(repo.rootUri.fsPath, {
              change: revset,
              securityKey,
            });
            token.onCancellationRequested(() => op.cancel());
            await op;
            await repo.refresh();
            await this.refresh();
          } catch (error) {
            if (!token.isCancellationRequested) {
              void vscode.window.showErrorMessage(`Push failed: ${error}`);
            }
          }
        });
      }
    });

    const repo = this.repositoryManager.getSelectedRepository();
    webviewView.webview.html = await this.render(webviewView.webview, repo);
  }

  async refresh() {
    const repo = this.repositoryManager.getSelectedRepository();

    if (this.view) {
      this.view.webview.html = await this.render(this.view.webview, repo);
    }
  }

  focusCurrent() {
    if (this.view) {
      void this.view.webview.postMessage({ type: "focusCurrent" });
    }
  }

  expandAll() {
    if (this.view) {
      void this.view.webview.postMessage({ type: "expandAll" });
    }
  }

  collapseAll() {
    if (this.view) {
      void this.view.webview.postMessage({ type: "collapseAll" });
    }
  }

  private async render(
    webview: vscode.Webview,
    repo: JujutsuRepository | undefined,
  ) {
    let changes: Change[] = [];
    let fileChangesMap: Map<string, FileChange[]> = new Map();
    if (repo) {
      const logRevset =
        "present(@) | ancestors(immutable_heads().., 2) | trunk()";
      const revset = `connected(${logRevset})`;
      let dirtyBookmarks: Set<string>;
      [changes, fileChangesMap, dirtyBookmarks] = await Promise.all([
        getLogEntries(repo.rootUri.fsPath, revset, {
          ...logSchema,
          isElided: t<boolean>`!self.contained_in(${logRevset})`,
        }),
        getAllFileChanges(repo.rootUri.fsPath, revset),
        getDirtyBookmarks(repo.rootUri.fsPath),
      ]);
      changes = changes.map((c) => ({
        ...c,
        bookmarks: c.bookmarks.map((b) => ({
          ...b,
          dirty: !b.remote && dirtyBookmarks.has(b.name),
        })),
      }));
    }

    const resetCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "reset.css"),
    );
    const vscodeCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "vscode.css"),
    );
    const graphCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "graph.css"),
    );
    const codiconsCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(
        this.extensionUri,
        "node_modules",
        "@vscode",
        "codicons",
        "dist",
        "codicon.css",
      ),
    );

    const nonce = getNonce();
    const fileChangesJson = JSON.stringify(
      Object.fromEntries(fileChangesMap),
    ).replace(/</g, "\\u003c");

    return `<!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
          <link href="${resetCssUri}" rel="stylesheet" />
          <link href="${vscodeCssUri}" rel="stylesheet" />
          <link href="${graphCssUri}" rel="stylesheet" />
          <link href="${codiconsCssUri}" rel="stylesheet" />
          <title>Graph</title>
        </head>
        ${renderToString(<App changes={changes} />)}
        <script nonce="${nonce}">
          (function() {
            const vscode = acquireVsCodeApi();

            var preloadedFileChanges = ${fileChangesJson};

            var STATUS_LABELS = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied' };

            // --- Single-click expansion ---

            function makeConnector(ml) {
              var c = document.createElement('span');
              c.className = 'connector-vertical';
              c.setAttribute('aria-hidden', 'true');
              c.style.top = '0';
              c.style.marginLeft = ml + 'px';
              c.style.height = '100%';
              return c;
            }

            function makeExpansionItem(row, extraClass) {
              var depth = parseInt(row.dataset.depth || '0', 10);
              var item = document.createElement('div');
              item.className = 'graph-expansion-item' + (extraClass ? ' ' + extraClass : '');
              item.dataset.expansionOf = row.dataset.changeId;
              item.style.paddingLeft = (30 + 20 * depth) + 'px';
              for (var i = 0; i < depth; i++) item.appendChild(makeConnector(20 * i));
              if (row.querySelector('.connector-below')) item.appendChild(makeConnector(20 * depth));
              return item;
            }

            function insertFileItems(row, files, insertFn) {
              if (!files || files.length === 0) {
                var emptyItem = makeExpansionItem(row, '');
                emptyItem.innerHTML += '<span class="expanded-no-files">No file changes</span>';
                insertFn(emptyItem);
                return;
              }
              files.forEach(function(file) {
                var fullPath = file.path;
                var lastSlash = fullPath.lastIndexOf('/');
                var fileName = lastSlash >= 0 ? fullPath.substring(lastSlash + 1) : fullPath;
                var folder = lastSlash >= 0 ? fullPath.substring(0, lastSlash) : '';
                var item = makeExpansionItem(row, 'expansion-file expanded-file expanded-file-' + file.status.toLowerCase());
                item.title = fullPath + ' \u2022 ' + (STATUS_LABELS[file.status] || file.status);
                item.dataset.path = file.path;
                item.dataset.sourcePath = file.sourcePath || '';
                item.dataset.vscodeContext = JSON.stringify({
                  webviewSection: 'expansionFile',
                  changeId: row.dataset.changeId,
                  path: file.path,
                  sourcePath: file.sourcePath || '',
                });
                var fileInfo = document.createElement('div');
                fileInfo.className = 'file-info';
                var icon = document.createElement('span');
                icon.className = 'codicon codicon-file';
                fileInfo.appendChild(icon);
                var nameSpan = document.createElement('span');
                nameSpan.className = 'file-name';
                nameSpan.textContent = fileName;
                fileInfo.appendChild(nameSpan);
                if (folder) {
                  var folderSpan = document.createElement('span');
                  folderSpan.className = 'file-folder';
                  folderSpan.textContent = folder;
                  fileInfo.appendChild(folderSpan);
                }
                item.appendChild(fileInfo);
                var actions = document.createElement('div');
                actions.className = 'file-actions';
                var btn = document.createElement('button');
                btn.className = 'file-action-btn';
                btn.title = 'Open File';
                btn.dataset.path = file.path;
                btn.dataset.changeId = row.dataset.changeId;
                var btnIcon = document.createElement('span');
                btnIcon.className = 'codicon codicon-go-to-file';
                btn.appendChild(btnIcon);
                actions.appendChild(btn);
                item.appendChild(actions);
                var statusSpan = document.createElement('span');
                statusSpan.className = 'file-status';
                statusSpan.textContent = file.status;
                item.appendChild(statusSpan);
                insertFn(item);
              });
            }

            function collapseRow(row) {
              row.classList.remove('expanded');
              var changeId = row.dataset.changeId;
              if (changeId) {
                document.querySelectorAll('[data-expansion-of="' + changeId + '"]').forEach(function(el) { el.remove(); });
              }
            }

            function saveExpandedState() {
              var ids = [];
              document.querySelectorAll('.graph-row.expanded').forEach(function(r) {
                if (r.dataset.changeId) ids.push(r.dataset.changeId);
              });
              var state = vscode.getState() || {};
              state.expandedIds = ids;
              vscode.setState(state);
            }

            function expandRow(row) {
              var changeId = row.dataset.changeId;
              if (!changeId || row.classList.contains('expanded')) return;
              row.classList.add('expanded');
              var insertAfter = row;
              function insert(item) { insertAfter.after(item); insertAfter = item; }
              var bookmarks = [];
              try { bookmarks = JSON.parse(row.dataset.bookmarks || '[]'); } catch(e) {}
              bookmarks.forEach(function(b) {
                var item = makeExpansionItem(row, 'expansion-bookmark');
                var icon = document.createElement('span');
                icon.className = 'codicon codicon-bookmark';
                item.appendChild(icon);
                var nameSpan = document.createElement('span');
                nameSpan.textContent = b.label;
                item.appendChild(nameSpan);
                if (!b.remote) {
                  var deleteBtn = document.createElement('button');
                  deleteBtn.className = 'file-action-btn bookmark-delete-btn';
                  deleteBtn.title = 'Delete bookmark';
                  deleteBtn.dataset.bookmarkName = b.name;
                  var deleteIcon = document.createElement('span');
                  deleteIcon.className = 'codicon codicon-trash';
                  deleteBtn.appendChild(deleteIcon);
                  item.appendChild(deleteBtn);
                }
                insert(item);
              });
              var moveItem = makeExpansionItem(row, 'expansion-bookmark-action expansion-move-here');
              var moveIcon = document.createElement('span');
              moveIcon.className = 'codicon codicon-indent';
              moveItem.appendChild(moveIcon);
              var moveSpan = document.createElement('span');
              moveSpan.textContent = 'Move bookmark here\u2026';
              moveItem.appendChild(moveSpan);
              insert(moveItem);
              var newItem = makeExpansionItem(row, 'expansion-bookmark-action expansion-new-bookmark');
              var newIcon = document.createElement('span');
              newIcon.className = 'codicon codicon-add';
              newItem.appendChild(newIcon);
              var newSpan = document.createElement('span');
              newSpan.textContent = 'New bookmark\u2026';
              newItem.appendChild(newSpan);
              insert(newItem);
              if (row.dataset.isPublished) {
                var unpubItem = makeExpansionItem(row, 'expansion-bookmark-action expansion-unpublish');
                var unpubIcon = document.createElement('span');
                unpubIcon.className = 'codicon codicon-cloud-download';
                unpubItem.appendChild(unpubIcon);
                var unpubSpan = document.createElement('span');
                unpubSpan.textContent = 'Unpublish change\u2026';
                unpubItem.appendChild(unpubSpan);
                insert(unpubItem);
              }
              var sepItem = makeExpansionItem(row, 'expansion-separator');
              var sepLine = document.createElement('div');
              sepLine.className = 'expansion-separator-line';
              sepItem.appendChild(sepLine);
              insert(sepItem);
              if (changeId in preloadedFileChanges) {
                insertFileItems(row, preloadedFileChanges[changeId], insert);
              } else {
                var loadingItem = makeExpansionItem(row, 'expansion-loading');
                loadingItem.innerHTML += '<span class="expanded-loading">Loading files\u2026</span>';
                insert(loadingItem);
                vscode.postMessage({ type: 'getFileChanges', changeId: changeId });
              }
            }

            document.addEventListener('click', function(e) {
              if (e.target.closest('.rebase-actions')) return;
              var pushBtn = e.target.closest('.push-btn');
              if (pushBtn) {
                var row = pushBtn.closest('.graph-row');
                if (!row) return;
                var commitMap = {};
                document.querySelectorAll('.graph-row[data-commit-id]').forEach(function(r) {
                  commitMap[r.dataset.commitId] = r;
                });
                var changeIds = [];
                var visited = {};
                var queue = [row.dataset.commitId];
                while (queue.length > 0) {
                  var commitId = queue.shift();
                  if (!commitId || visited[commitId]) continue;
                  visited[commitId] = true;
                  var r = commitMap[commitId];
                  if (r) {
                    if (r.dataset.isImmutable) continue;
                    changeIds.push(r.dataset.changeId);
                    var parents = r.dataset.parents;
                    if (parents) {
                      parents.split(',').forEach(function(p) {
                        if (p && !visited[p]) queue.push(p);
                      });
                    }
                  }
                }
                if (changeIds.length > 0) {
                  vscode.postMessage({ type: 'push', changeIds: changeIds });
                }
                return;
              }
              var deleteBookmarkBtn = e.target.closest('.bookmark-delete-btn');
              if (deleteBookmarkBtn) {
                vscode.postMessage({ type: 'deleteBookmark', bookmarkName: deleteBookmarkBtn.dataset.bookmarkName });
                return;
              }
              var moveAction = e.target.closest('.expansion-move-here');
              if (moveAction) {
                vscode.postMessage({ type: 'moveBookmarkHere', changeId: moveAction.dataset.expansionOf });
                return;
              }
              var newAction = e.target.closest('.expansion-new-bookmark');
              if (newAction) {
                vscode.postMessage({ type: 'newBookmarkHere', changeId: newAction.dataset.expansionOf });
                return;
              }
              var unpubAction = e.target.closest('.expansion-unpublish');
              if (unpubAction) {
                vscode.postMessage({ type: 'unpublishChange', changeId: unpubAction.dataset.expansionOf });
                return;
              }
              var btn = e.target.closest('.file-action-btn');
              if (btn) {
                vscode.postMessage({
                  type: 'openFile',
                  changeId: btn.dataset.changeId,
                  path: btn.dataset.path,
                });
                return;
              }
              var fileItem = e.target.closest('.expansion-file');
              if (fileItem) {
                vscode.postMessage({
                  type: 'openFileChange',
                  changeId: fileItem.dataset.expansionOf,
                  path: fileItem.dataset.path,
                  sourcePath: fileItem.dataset.sourcePath || undefined,
                });
                return;
              }
              var row = e.target.closest('.graph-row:not(.elided)');
              if (!row) return;
              if (row.classList.contains('expanded')) {
                collapseRow(row);
              } else {
                expandRow(row);
              }
              saveExpandedState();
            });

            document.addEventListener('dblclick', (e) => {
              clearPendingRebase();
              const row = e.target.closest('.graph-row:not(.elided)');
              if (row) {
                const changeId = row.dataset.changeId;
                if (changeId) {
                  const hasDescription = !!row.dataset.hasDescription;
                  const isConflict = !!row.dataset.isConflict;
                  vscode.postMessage({ type: 'doubleClick', changeId, hasDescription, isConflict });
                }
              }
            });

            window.addEventListener('message', (event) => {
              const message = event.data;
              if (message.type === 'focusCurrent') {
                const selected = document.querySelector('.graph-row:not(.elided).selected');
                if (selected) {
                  selected.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
              }
              if (message.type === 'expandAll') {
                document.querySelectorAll('.graph-row:not(.elided)').forEach(function(row) {
                  expandRow(row);
                });
                saveExpandedState();
              }
              if (message.type === 'collapseAll') {
                document.querySelectorAll('.graph-row.expanded').forEach(function(row) {
                  collapseRow(row);
                });
                saveExpandedState();
              }
              if (message.type === 'fileChanges' && message.changeId) {
                var row = document.querySelector('.graph-row.expanded[data-change-id="' + message.changeId + '"]');
                if (!row) return;
                document.querySelectorAll('.expansion-loading[data-expansion-of="' + message.changeId + '"]').forEach(function(el) { el.remove(); });
                preloadedFileChanges[message.changeId] = message.files;
                var siblings = document.querySelectorAll('[data-expansion-of="' + message.changeId + '"]');
                var insertAfter = siblings.length ? siblings[siblings.length - 1] : row;
                insertFileItems(row, message.files, function(item) { insertAfter.after(item); insertAfter = item; });
              }
            });

            // --- Drag-and-drop rebase ---
            var draggedChangeId = null;
            var draggedDescendants = null;
            var draggedParents = null;
            var pendingRebase = null;

            function clearPendingRebase() {
              if (!pendingRebase) return;
              pendingRebase.ghostRow.classList.remove('rebase-ghost');
              pendingRebase.previewRow.remove();
              pendingRebase = null;
            }

            function getDescendants(commitId) {
              var descendants = new Set();
              var queue = [commitId];
              while (queue.length > 0) {
                var current = queue.shift();
                document.querySelectorAll('.graph-row:not(.elided)').forEach(function(row) {
                  var parents = (row.dataset.parents || '').split(',');
                  var cid = row.dataset.commitId;
                  if (cid && parents.indexOf(current) !== -1 && !descendants.has(cid)) {
                    descendants.add(cid);
                    descendants.add(row.dataset.changeId);
                    queue.push(cid);
                  }
                });
              }
              return descendants;
            }

            function isValidDropTarget(row) {
              if (!row || !draggedChangeId) return false;
              if (row.dataset.changeId === draggedChangeId) return false;
              if (row.classList.contains('rebase-preview')) return false;
              if (draggedDescendants && draggedDescendants.has(row.dataset.commitId)) return false;
              if (draggedDescendants && draggedDescendants.has(row.dataset.changeId)) return false;
              if (draggedParents && draggedParents.has(row.dataset.commitId)) return false;
              return true;
            }

            document.addEventListener('dragstart', function(e) {
              clearPendingRebase();
              var row = e.target.closest('.graph-row:not(.elided)');
              if (!row) return;
              draggedChangeId = row.dataset.changeId;
              draggedDescendants = getDescendants(row.dataset.commitId);
              draggedParents = new Set((row.dataset.parents || '').split(',').filter(Boolean));
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', draggedChangeId);
            });

            document.addEventListener('dragover', function(e) {
              if (!draggedChangeId) return;
              e.preventDefault();
              document.querySelectorAll('.drop-indicator').forEach(function(el) {
                el.classList.remove('drop-indicator');
              });
              var row = e.target.closest('.graph-row:not(.elided)');
              if (isValidDropTarget(row)) {
                row.classList.add('drop-indicator');
                e.dataTransfer.dropEffect = 'move';
              }
            });

            document.addEventListener('drop', function(e) {
              e.preventDefault();
              document.querySelectorAll('.drop-indicator').forEach(function(el) {
                el.classList.remove('drop-indicator');
              });

              var targetRow = e.target.closest('.graph-row:not(.elided)');
              if (!isValidDropTarget(targetRow)) {
                draggedChangeId = null;
                draggedDescendants = null;
                draggedParents = null;
                return;
              }

              var targetChangeId = targetRow.dataset.changeId;

              var sourceRow = document.querySelector(
                '.graph-row:not(.elided)[data-change-id="' + draggedChangeId + '"]'
              );
              if (!sourceRow) {
                draggedChangeId = null;
                draggedDescendants = null;
                draggedParents = null;
                return;
              }

              clearPendingRebase();

              sourceRow.classList.add('rebase-ghost');

              var depth = parseInt(targetRow.dataset.depth || '0', 10);

              var preview = sourceRow.cloneNode(true);
              preview.classList.remove('rebase-ghost', 'selected');
              preview.classList.add('rebase-preview');
              preview.removeAttribute('draggable');
              preview.removeAttribute('data-vscode-context');

              preview.querySelectorAll('.graph-node, .connector-vertical, svg').forEach(
                function(el) { el.remove(); }
              );
              var node = document.createElement('span');
              node.className = 'graph-node';
              node.setAttribute('aria-hidden', 'true');
              node.style.marginLeft = (20 * depth) + 'px';
              preview.insertBefore(node, preview.firstChild);

              var previewMain = preview.querySelector('.graph-main');
              previewMain.style.paddingLeft = (30 + 20 * depth) + 'px';

              var actions = document.createElement('div');
              actions.className = 'rebase-actions';

              var confirmBtn = document.createElement('button');
              confirmBtn.className = 'rebase-confirm';
              confirmBtn.innerHTML = '&#x2713;';
              confirmBtn.title = 'Confirm rebase';

              var cancelBtn = document.createElement('button');
              cancelBtn.className = 'rebase-cancel';
              cancelBtn.innerHTML = '&#x2715;';
              cancelBtn.title = 'Cancel';

              actions.appendChild(confirmBtn);
              actions.appendChild(cancelBtn);
              preview.appendChild(actions);

              targetRow.parentNode.insertBefore(preview, targetRow);

              var srcId = draggedChangeId;
              var dstId = targetChangeId;

              pendingRebase = {
                sourceChangeId: srcId,
                targetChangeId: dstId,
                ghostRow: sourceRow,
                previewRow: preview,
              };

              confirmBtn.addEventListener('click', function(ev) {
                ev.stopPropagation();
                clearPendingRebase();
                vscode.postMessage({
                  type: 'rebase',
                  sourceChangeId: srcId,
                  targetChangeId: dstId,
                });
              });

              cancelBtn.addEventListener('click', function(ev) {
                ev.stopPropagation();
                clearPendingRebase();
              });

              draggedChangeId = null;
              draggedDescendants = null;
              draggedParents = null;
            });

            document.addEventListener('dragend', function() {
              document.querySelectorAll('.drop-indicator').forEach(function(el) {
                el.classList.remove('drop-indicator');
              });
              draggedChangeId = null;
              draggedDescendants = null;
              draggedParents = null;
            });

            // --- Custom scrollbar ---
            var scrollContainer = document.querySelector('.graph-layout');
            var scrollTrack = document.createElement('div');
            scrollTrack.className = 'scrollbar-track';
            var scrollThumb = document.createElement('div');
            scrollThumb.className = 'scrollbar-thumb';
            scrollTrack.appendChild(scrollThumb);
            document.body.appendChild(scrollTrack);

            var scrollDragging = false;

            function updateScrollbar() {
              var sh = scrollContainer.scrollHeight;
              var ch = scrollContainer.clientHeight;
              if (sh <= ch) {
                scrollTrack.style.display = 'none';
                return;
              }
              scrollTrack.style.display = '';
              var thumbH = Math.max(20, (ch / sh) * ch);
              var ratio = scrollContainer.scrollTop / (sh - ch);
              scrollThumb.style.height = thumbH + 'px';
              scrollThumb.style.top = ratio * (ch - thumbH) + 'px';
            }


            scrollContainer.addEventListener('scroll', function() {
              updateScrollbar();
              var state = vscode.getState() || {};
              state.scrollTop = scrollContainer.scrollTop;
              vscode.setState(state);
            });

            document.body.addEventListener('mouseenter', function() {
              updateScrollbar();
              scrollTrack.classList.add('visible');
            });

            document.body.addEventListener('mouseleave', function() {
              if (!scrollDragging) scrollTrack.classList.remove('visible');
            });

            scrollTrack.addEventListener('pointerdown', function(e) {
              e.preventDefault();
              scrollTrack.setPointerCapture(e.pointerId);
              scrollDragging = true;
              scrollThumb.classList.add('active');

              var sh = scrollContainer.scrollHeight;
              var ch = scrollContainer.clientHeight;
              var thumbH = Math.max(20, (ch / sh) * ch);

              if (e.target !== scrollThumb) {
                scrollContainer.scrollTop = ((e.clientY - thumbH / 2) / (ch - thumbH)) * (sh - ch);
              }

              var dragStartY = e.clientY;
              var dragStartScroll = scrollContainer.scrollTop;

              function onMove(ev) {
                var sh = scrollContainer.scrollHeight;
                var ch = scrollContainer.clientHeight;
                var thumbH = Math.max(20, (ch / sh) * ch);
                scrollContainer.scrollTop = dragStartScroll + (ev.clientY - dragStartY) / (ch - thumbH) * (sh - ch);
              }

              function onUp(ev) {
                scrollTrack.releasePointerCapture(ev.pointerId);
                scrollDragging = false;
                scrollThumb.classList.remove('active');
                scrollTrack.removeEventListener('pointermove', onMove);
                scrollTrack.removeEventListener('pointerup', onUp);
              }

              scrollTrack.addEventListener('pointermove', onMove);
              scrollTrack.addEventListener('pointerup', onUp);
            });


            new MutationObserver(updateScrollbar).observe(scrollContainer, { childList: true, subtree: true });
            window.addEventListener('resize', updateScrollbar);
            updateScrollbar();

            // Restore expansion state and scroll position on refresh
            var savedState = vscode.getState();
            if (savedState && savedState.expandedIds) {
              savedState.expandedIds.forEach(function(changeId) {
                var row = document.querySelector('.graph-row:not(.elided)[data-change-id="' + changeId + '"]');
                if (row) expandRow(row);
              });
            }
            if (savedState && savedState.scrollTop !== undefined) {
              scrollContainer.scrollTop = savedState.scrollTop;
            } else {
              requestAnimationFrame(() => {
                const selected = document.querySelector('.graph-row:not(.elided).selected');
                if (selected) {
                  selected.scrollIntoView({ block: 'center' });
                }
              });
            }

            // --- Push button hover: highlight ancestor graph nodes ---
            document.querySelectorAll('.push-btn').forEach(function(btn) {
              btn.addEventListener('mouseenter', function() {
                var row = btn.closest('.graph-row');
                if (!row) return;
                var commitMap = {};
                document.querySelectorAll('.graph-row[data-commit-id]').forEach(function(r) {
                  commitMap[r.dataset.commitId] = r;
                });
                var visited = {};
                var queue = [row.dataset.commitId];
                while (queue.length > 0) {
                  var commitId = queue.shift();
                  if (!commitId || visited[commitId]) continue;
                  visited[commitId] = true;
                  var r = commitMap[commitId];
                  if (r) {
                    if (r.dataset.isImmutable) continue;
                    r.classList.add('push-highlight');
                    var parents = r.dataset.parents;
                    if (parents) {
                      parents.split(',').forEach(function(p) {
                        if (p && !visited[p]) queue.push(p);
                      });
                    }
                  }
                }
              });
              btn.addEventListener('mouseleave', function() {
                document.querySelectorAll('.push-highlight').forEach(function(r) {
                  r.classList.remove('push-highlight');
                });
              });
            });
          })();
        </script>
      </html>`;
  }
}

function getNonce() {
  let text = "";
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

function ChangeID({ id }: { id: JjShortestIdPrefix }) {
  return (
    <code className="change-id">
      <span className="short-prefix">{id.prefix}</span>
      <span className="rest">{id.rest}</span>
    </code>
  );
}

function GraphNode({ change }: { change: ChangeWithTreeInfo }) {
  const marginLeft = `${20 * change.depth}px`;

  if (change.isElided) {
    return (
      <svg
        className="graph-node elided"
        aria-hidden="true"
        width="14"
        height="14"
        viewBox="0 0 14 14"
        style={{ marginLeft }}
      >
        <path
          d="M 2,8 C 3,6 5,6 7,7 C 9,8 11,8 12,6"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (change.isConflict) {
    return (
      <svg
        className="graph-node conflict"
        aria-hidden="true"
        width="14"
        height="14"
        viewBox="0 0 14 14"
        style={{ marginLeft }}
      >
        <line
          x1="4"
          y1="4"
          x2="10"
          y2="10"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
        <line
          x1="10"
          y1="4"
          x2="4"
          y2="10"
          strokeWidth="2.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (change.isImmutable) {
    return (
      <svg
        className="graph-node immutable"
        aria-hidden="true"
        width="14"
        height="14"
        viewBox="0 0 14 14"
        style={{ marginLeft }}
      >
        <polygon points="7,2 12,7 7,12 2,7" />
      </svg>
    );
  }

  const published = change.bookmarks.some(isPushBookmark);

  return (
    <span
      className={`graph-node${published ? " published" : ""}`}
      aria-hidden="true"
      style={{ marginLeft }}
    />
  );
}

function GraphRow({ change }: { change: ChangeWithTreeInfo }) {
  const gutter = (
    <>
      <GraphNode change={change} />
      {Array(change.depth)
        .fill(undefined)
        .map((_, i) => (
          <span
            key={i}
            className="connector-vertical"
            aria-hidden="true"
            style={{ top: "0", marginLeft: `${20 * i}px`, height: "100%" }}
          />
        ))}
      {!change.hasBelow && change.depth !== 0 && (
        <svg
          aria-hidden="true"
          style={{
            position: "absolute",
            left: "0",
            bottom: "-3px",
            marginLeft: `${20 * (change.depth - 1) + 14}px`,
            zIndex: "2",
          }}
          width="26"
          height="16"
        >
          <path
            stroke={
              "isCurrent" in change && change.isCurrent
                ? "var(--vscode-list-activeSelectionForeground)"
                : "var(--vscode-charts-foreground)"
            }
            strokeWidth="2"
            fill="none"
            d="M 0 16 C 5 3, 16 14, 21 5 L 21 0"
          />
        </svg>
      )}
      {change.hasAbove && (
        <span
          className="connector-vertical connector-above"
          aria-hidden="true"
          style={{ top: "0", marginLeft: `${20 * change.depth}px` }}
        />
      )}
      {change.hasBelow && (
        <span
          className="connector-vertical connector-below"
          aria-hidden="true"
          style={{ bottom: "0", marginLeft: `${20 * change.depth}px` }}
        />
      )}
    </>
  );

  return change.isElided ? (
    <div
      className="graph-row elided"
      data-vscode-context={JSON.stringify({
        webviewSection: "elided",
      })}
    >
      {gutter}
      <div
        className="graph-main"
        style={{ paddingLeft: `${30 + 20 * change.depth}px` }}
      >
        <div className="graph-title">
          <span className="graph-title-text graph-title-special">
            {change.multiplicity === 0 ? (
              <>&nbsp;</>
            ) : (
              `(${change.multiplicity} elided revision${change.multiplicity === 1 ? "" : "s"})`
            )}
          </span>
        </div>
      </div>
    </div>
  ) : (
    <div
      className={`graph-row ${change.isCurrent && "selected"}`}
      data-vscode-context={JSON.stringify({
        webviewSection: "revision",
        changeId: change.changeId,
        commitId: change.commitId,
        isImmutable: change.isImmutable,
        description: change.description,
      })}
      data-change-id={change.changeId}
      data-has-description={change.description !== "" ? "1" : ""}
      data-depth={change.depth}
      data-parents={change.parents.join(",")}
      data-commit-id={change.commitId}
      data-is-conflict={change.isConflict ? "1" : ""}
      data-is-immutable={change.isImmutable ? "1" : ""}
      data-is-published={change.bookmarks.some(isPushBookmark) ? "1" : ""}
      data-bookmarks={JSON.stringify(
        change.bookmarks
          .filter((b) => !b.name.startsWith("push-"))
          .map((b) => ({ ...b, label: bookmarkDisplayName(b) })),
      )}
      draggable={!change.isImmutable}
    >
      {gutter}
      <div
        className="graph-main"
        style={{ paddingLeft: `${30 + 20 * change.depth}px` }}
      >
        {change.changeId !== "z".repeat(change.changeId.length) && (
          <div className="graph-title" title={change.description}>
            <span
              className={`graph-title-text ${change.description === "" ? "graph-title-special" : ""}`}
            >
              {change.description === ""
                ? "(empty description)"
                : change.description}
              {change.isConflict && (
                <span className="conflict-badge">conflict</span>
              )}
            </span>
            {change.bookmarks.filter((b) => !b.name.startsWith("push-"))
              .length > 0 && (
              <span className="graph-badges">
                {change.bookmarks
                  .filter((b) => !b.name.startsWith("push-"))
                  .map((b) => {
                    const label = bookmarkDisplayName(b);
                    return (
                      <span key={label} className="bookmark-badge">
                        {label}
                      </span>
                    );
                  })}
              </span>
            )}
          </div>
        )}
        <div className="graph-meta">
          <ChangeID id={change.shortChangeId} />
          <span>{change.author.name}</span>
        </div>
      </div>
      {change.description !== "" &&
        (change.isUnpushed ||
          change.bookmarks.some((b) => isPushBookmark(b) && b.dirty)) && (
          <button className="push-btn" title="Push">
            <span className="codicon codicon-cloud-upload" />
          </button>
        )}
    </div>
  );
}

type ChangeWithTreeInfo = (
  | (Change & { isElided: false })
  | {
      isElided: true;
    }
) & {
  depth: number;
  hasAbove: boolean;
  hasBelow: boolean;
  multiplicity: number;
  numChildren: number;
};

function renderTree(changes: Change[]) {
  const childrenMap = new Map<string, Set<Change>>();
  const roots = new Set(changes);
  for (const change of changes) {
    const parent = changes.find((x) => x.commitId === change.parents[0]);
    if (parent) {
      roots.delete(change);

      if (!childrenMap.has(parent.commitId)) {
        childrenMap.set(parent.commitId, new Set());
      }
      childrenMap.get(parent.commitId)!.add(change);
    }
  }

  const root = [...roots][0];

  const changesWithTreeInfo: ChangeWithTreeInfo[] = [];

  const recurse = (
    change: Change,
    depth: number,
    prev: ChangeWithTreeInfo | undefined,
  ) => {
    if (prev) {
      prev.hasAbove = true;
    }

    const children = [...(childrenMap.get(change.commitId) ?? new Set())];
    children.sort((a, b) => {
      if (a.description === "" && b.description !== "") {
        return 1;
      }
      if (a.description !== "" && b.description === "") {
        return -1;
      }
      return a.changeId.localeCompare(b.changeId, "en-US");
    });

    const isConsecutiveElision =
      change.isElided && prev?.isElided && prev.numChildren === 1;
    const changeWithTreeInfo: ChangeWithTreeInfo = isConsecutiveElision
      ? prev
      : {
          ...change,
          depth,
          hasAbove: false,
          hasBelow: prev !== undefined,
          multiplicity: 1,
          numChildren: children.length,
        };
    if (isConsecutiveElision) {
      changeWithTreeInfo.multiplicity += 1;
      changeWithTreeInfo.numChildren = children.length;
    } else {
      changesWithTreeInfo.push(changeWithTreeInfo);
    }

    let i = children.length - 1;
    for (const child of children.reverse()) {
      recurse(
        child,
        depth + (i === 0 ? 0 : 1),
        i === 0 ? changeWithTreeInfo : undefined,
      );
      i -= 1;
    }
  };

  recurse(root, 0, undefined);

  changesWithTreeInfo.reverse();

  if (root.changeId !== "z".repeat(root.changeId.length)) {
    changesWithTreeInfo[changesWithTreeInfo.length - 1].hasBelow = true;
    changesWithTreeInfo.push({
      isElided: true,
      hasAbove: true,
      hasBelow: false,
      numChildren: 1,
      multiplicity: 0,
      depth: 0,
    });
  }

  return changesWithTreeInfo;
}

function App({ changes }: { changes: Change[] }) {
  const changesWithTreeInfo: ChangeWithTreeInfo[] = renderTree(changes);

  return (
    <body
      data-vscode-context={JSON.stringify({
        webviewSection: "main",
        preventDefaultContextMenuItems: true,
      })}
    >
      <div className="graph-layout scrollable">
        {changesWithTreeInfo.map((change, i) => (
          <GraphRow key={i} change={change} />
        ))}
      </div>
    </body>
  );
}
