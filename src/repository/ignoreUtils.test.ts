import assert from "node:assert/strict";
import test from "node:test";

import { collectAtRiskFiles } from "./ignoreUtils";

test("persistent nested .gitignore can keep ignored files out of the warning", () => {
  assert.deepEqual(
    collectAtRiskFiles({
      currentTrackedFiles: new Set([".gitignore"]),
      currentPathsOnDisk: [".gitignore", ".tmp/.gitignore", ".tmp/instructions.md"],
      currentIgnoreSources: [
        { prefix: "", content: ".tmp/\n" },
        { prefix: ".tmp", content: "*\n" },
      ],
      targetTrackedFiles: new Set(),
      targetIgnoreSources: [],
    }),
    [],
  );
});

test("nested .gitignore can be at risk without also reporting its ignored siblings", () => {
  assert.deepEqual(
    collectAtRiskFiles({
      currentTrackedFiles: new Set([".gitignore"]),
      currentPathsOnDisk: [".gitignore", ".tmp/.gitignore", ".tmp/instructions.md"],
      currentIgnoreSources: [
        { prefix: "", content: ".tmp/\n" },
        { prefix: ".tmp", content: "*\n!.gitignore\n" },
      ],
      targetTrackedFiles: new Set(),
      targetIgnoreSources: [],
    }),
    [".tmp/.gitignore"],
  );
});

test("target-tracked .gitignore content overrides the persisted untracked version", () => {
  assert.deepEqual(
    collectAtRiskFiles({
      currentTrackedFiles: new Set([".gitignore"]),
      currentPathsOnDisk: [".gitignore", ".tmp/.gitignore", ".tmp/instructions.md"],
      currentIgnoreSources: [
        { prefix: "", content: ".tmp/\n" },
        { prefix: ".tmp", content: "*\n" },
      ],
      targetTrackedFiles: new Set([".tmp/.gitignore"]),
      targetIgnoreSources: [{ prefix: ".tmp", content: "instructions.md\n" }],
    }),
    [],
  );
});
