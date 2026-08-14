import * as vscode from "vscode";

import { getFileAtRevision } from "./jj";

export const JJ_SCHEME = "jj";

/**
 * URI format: jj:/<revision>/<filePath>?root=<root>
 *
 * The revision is in the path (not the query) so that each
 * revision+file combination has a distinct URI identity in VS Code's
 * ModelService, avoiding "model already exists" collisions.
 */
export function toJjUri(
  filePath: string,
  root: string,
  revision: string,
  version?: number,
  pathLabel?: string,
): vscode.Uri {
  let query = `root=${encodeURIComponent(root)}&rev=${encodeURIComponent(revision)}`;
  if (version !== undefined) {
    query += `&v=${version}`;
  }
  return vscode.Uri.from({
    scheme: JJ_SCHEME,
    path: `/${(pathLabel ?? revision).substring(0, 8)}/${filePath}`,
    query,
  });
}

export function parseJjUri(uri: vscode.Uri): {
  root: string;
  revision: string;
  filePath: string;
} {
  const params = new URLSearchParams(uri.query);
  const root = params.get("root") ?? "";
  const revision = params.get("rev") ?? "";
  // Path format: /<shortRevision>/<filePath...>
  const rest = uri.path.substring(1); // strip leading /
  const slash = rest.indexOf("/");
  const filePath = slash === -1 ? "" : rest.substring(slash + 1);
  return { root, revision, filePath };
}

export class JujutsuContentProvider
  implements vscode.TextDocumentContentProvider
{
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  fireDidChange() {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === JJ_SCHEME) {
        this._onDidChange.fire(doc.uri);
      }
    }
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { root, revision, filePath } = parseJjUri(uri);
    return await getFileAtRevision(root, filePath, revision);
  }

  dispose() {
    this._onDidChange.dispose();
  }
}
