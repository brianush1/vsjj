import ignore, { Ignore } from "ignore";

export interface IgnoreRuleSource {
  prefix: string;
  content: string;
}

export interface IgnoreRule extends IgnoreRuleSource {
  filter: Ignore;
}

export interface AtRiskFilesInput {
  currentTrackedFiles: ReadonlySet<string>;
  currentPathsOnDisk: Iterable<string>;
  currentIgnoreSources: Iterable<IgnoreRuleSource>;
  targetTrackedFiles: ReadonlySet<string>;
  targetIgnoreSources: Iterable<IgnoreRuleSource>;
}

export function buildIgnoreRules(
  sources: Iterable<IgnoreRuleSource>,
): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const source of sources) {
    rules.push({
      ...source,
      filter: ignore().add(source.content),
    });
  }
  return rules;
}

export function collectTrackedDirs(files: Iterable<string>): Set<string> {
  const dirs = new Set<string>();
  for (const file of files) {
    let dir = pathDirname(file);
    while (dir) {
      if (dirs.has(dir)) {
        break;
      }
      dirs.add(dir);
      dir = pathDirname(dir);
    }
  }
  return dirs;
}

export function gitignorePathForPrefix(prefix: string): string {
  return prefix ? `${prefix}/.gitignore` : ".gitignore";
}

export function isIgnoredPath(
  relativePath: string,
  rules: ReadonlyArray<IgnoreRule>,
): boolean {
  for (const { prefix, filter } of rules) {
    if (prefix) {
      const prefixWithSlash = `${prefix}/`;
      if (!relativePath.startsWith(prefixWithSlash)) {
        continue;
      }
      if (filter.ignores(relativePath.slice(prefixWithSlash.length))) {
        return true;
      }
      continue;
    }
    if (filter.ignores(relativePath)) {
      return true;
    }
  }
  return false;
}

export function collectAtRiskFiles(input: AtRiskFilesInput): string[] {
  const currentRules = buildIgnoreRules(input.currentIgnoreSources);

  const nextIgnoreSources = new Map<string, IgnoreRuleSource>();
  for (const source of input.targetIgnoreSources) {
    nextIgnoreSources.set(source.prefix, source);
  }

  for (const source of input.currentIgnoreSources) {
    const gitignorePath = gitignorePathForPrefix(source.prefix);
    if (input.currentTrackedFiles.has(gitignorePath)) {
      continue;
    }
    if (nextIgnoreSources.has(source.prefix)) {
      continue;
    }
    nextIgnoreSources.set(source.prefix, source);
  }

  const nextRules = buildIgnoreRules(nextIgnoreSources.values());
  const atRisk = new Set<string>();

  for (const relativePath of input.currentPathsOnDisk) {
    if (input.currentTrackedFiles.has(relativePath)) {
      continue;
    }
    if (input.targetTrackedFiles.has(relativePath)) {
      continue;
    }
    if (!isIgnoredPath(relativePath, currentRules)) {
      continue;
    }
    if (isIgnoredPath(relativePath, nextRules)) {
      continue;
    }
    atRisk.add(relativePath);
  }

  return [...atRisk].sort();
}

function pathDirname(filePath: string): string {
  const slashIndex = filePath.lastIndexOf("/");
  return slashIndex > 0 ? filePath.slice(0, slashIndex) : "";
}
