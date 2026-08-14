export const COMMANDS = {
  newChange: "vsjj.newChange",
  refreshRepositories: "vsjj.refreshRepositories",
  sync: "vsjj.sync",
  push: "vsjj.push",
  fetch: "vsjj.fetch",
  checkout: "vsjj.checkout",
  clone: "vsjj.clone",
  openAllChanges: "vsjj.openAllChanges",
  openFileChanges: "vsjj.openFileChanges",
  openFile: "vsjj.openFile",
  discardAll: "vsjj.discardAll",
  discardFile: "vsjj.discardFile",
  discardFolder: "vsjj.discardFolder",
  addToGitignore: "vsjj.addToGitignore",
  addFolderToGitignore: "vsjj.addFolderToGitignore",
  untrack: "vsjj.untrack",
  untrackFolder: "vsjj.untrackFolder",
  openContainingFolder: "vsjj.openContainingFolder",
  revealInExplorer: "vsjj.revealInExplorer",
  graphToggleAuto: "vsjj.graphToggleAuto",
  graphFocusCurrent: "vsjj.graphFocusCurrent",
  graphPush: "vsjj.graphPush",
  graphFetch: "vsjj.graphFetch",
  graphRefresh: "vsjj.graphRefresh",
  graphOpenChanges: "vsjj.openChanges",
  graphNew: "vsjj.graphNew",
  graphEdit: "vsjj.graphEdit",
  graphSquash: "vsjj.graphSquash",
  graphNewChangeId: "vsjj.graphNewChangeId",
  graphRebase: "vsjj.graphRebase",
  graphAbandon: "vsjj.graphAbandon",
  diffChange: "vsjj.diffChange",
  graphFileOpenChanges: "vsjj.graphFileOpenChanges",
  graphFileOpenFile: "vsjj.graphFileOpenFile",
  graphFileOpenContainingFolder: "vsjj.graphFileOpenContainingFolder",
  graphFileRevealInExplorer: "vsjj.graphFileRevealInExplorer",
  graphExpandAll: "vsjj.graphExpandAll",
  graphCollapseAll: "vsjj.graphCollapseAll",
  graphDescribe: "vsjj.graphDescribe",
  graphDuplicate: "vsjj.graphDuplicate",
} as const;

export const SOURCE_CONTROL_ID = "vsjj";
export const SOURCE_CONTROL_LABEL = "Jujutsu";
export const GRAPH_VIEW_ID = "vsjj.graph";
export const JJ_DIRECTORY = ".jj";
export const GIT_EXTENSION_ID = "vscode.git";
export const GIT_CLOSE_COMMAND = "git.close";
