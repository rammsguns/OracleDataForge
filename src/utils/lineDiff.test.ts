import assert from "node:assert/strict";
import test from "node:test";
import { diffLines, type DiffLine } from "./lineDiff";

function assertSources(lines: DiffLine[], oldLines: string[], newLines: string[]) {
  assert.deepEqual(lines.filter(({ kind }) => kind !== "add").map(({ text }) => text), oldLines);
  assert.deepEqual(lines.filter(({ kind }) => kind !== "del").map(({ text }) => text), newLines);
}

test("compares distant edits in a large package body", () => {
  const oldLines = ["CREATE OR REPLACE PACKAGE BODY example AS"];
  for (let i = 0; i < 1800; i++) {
    oldLines.push(`  PROCEDURE p_${i} IS`, "  BEGIN", "    NULL;", "  END;", "");
  }
  oldLines.push("END example;", "/", "");
  const newLines = [...oldLines];
  newLines[3] = "    raise_application_error(-20000, 'Missing value');";
  newLines.splice(newLines.length - 6, 0, "    validate_value;");

  const { lines, groupedChanges } = diffLines(oldLines.join("\n"), newLines.join("\n"));
  assert.equal(groupedChanges, false);
  assert.deepEqual(lines.filter(({ kind }) => kind !== "same"), [
    { kind: "del", text: "    NULL;" },
    { kind: "add", text: "    raise_application_error(-20000, 'Missing value');" },
    { kind: "add", text: "    validate_value;" },
  ]);
  assertSources(lines, oldLines, newLines);
});

test("keeps unchanged large versions and whitespace edits visible in the diff", () => {
  const oldLines = Array(3000).fill("  END;");
  const same = diffLines(oldLines.join("\n"), oldLines.join("\n"));
  assert.equal(same.groupedChanges, false);
  assert.equal(same.lines.length, oldLines.length);
  assert.ok(same.lines.every(({ kind }) => kind === "same"));

  const newLines = [...oldLines];
  newLines[1500] = "    END;";
  const changed = diffLines(oldLines.join("\n"), newLines.join("\n"));
  assert.deepEqual(changed.lines.filter(({ kind }) => kind !== "same"), [
    { kind: "del", text: "  END;" },
    { kind: "add", text: "    END;" },
  ]);
  assertSources(changed.lines, oldLines, newLines);
});

test("shows both versions when a large section has no matching anchors", () => {
  const oldLines = ["BEGIN", ...Array(3000).fill("  a();"), "END;"];
  const newLines = ["BEGIN", ...Array(3000).fill("  b();"), "END;"];
  const { lines, groupedChanges } = diffLines(oldLines.join("\n"), newLines.join("\n"));
  assert.equal(groupedChanges, true);
  assert.deepEqual(lines.filter(({ kind }) => kind === "same").map(({ text }) => text), ["BEGIN", "END;"]);
  assertSources(lines, oldLines, newLines);
});
