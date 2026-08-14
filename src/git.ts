import * as vscode from "vscode";

export interface GitRepository {
  readonly rootUri: vscode.Uri;
}

export interface GitAPI {
  readonly repositories: readonly GitRepository[];
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
}

export interface GitExtension {
  getAPI(version: 1): GitAPI;
}
