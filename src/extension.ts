import * as vscode from "vscode";

import { registerCommands } from "./commands";
import { GRAPH_VIEW_ID } from "./constants";
import { JJ_SCHEME, JujutsuContentProvider } from "./contentProvider";
import { GraphWebviewProvider } from "./graph/GraphWebviewProvider";
import { RepositoryManager } from "./repository/RepositoryManager";

export async function activate(context: vscode.ExtensionContext) {
  const outputChannel = vscode.window.createOutputChannel("vsjj", {
    log: true,
  });
  const repositoryManager = new RepositoryManager(context, outputChannel);
  const graphWebviewProvider = new GraphWebviewProvider(
    context.extensionUri,
    repositoryManager,
  );
  const contentProvider = new JujutsuContentProvider();
  await repositoryManager.initialize();

  // Invalidate cached jj: document content and graph when repository state changes
  repositoryManager.onDidRefresh(() => {
    contentProvider.fireDidChange();
    void graphWebviewProvider.refresh();
  });

  context.subscriptions.push(
    outputChannel,
    repositoryManager,
    contentProvider,
    vscode.window.registerWebviewViewProvider(
      GRAPH_VIEW_ID,
      graphWebviewProvider,
    ),
    vscode.workspace.registerTextDocumentContentProvider(
      JJ_SCHEME,
      contentProvider,
    ),
  );

  registerCommands(context, repositoryManager, graphWebviewProvider);
}

export function deactivate() {}
