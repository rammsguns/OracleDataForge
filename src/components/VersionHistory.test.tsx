import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { VersionFile, VersionSummary } from "../utils/api";

const browser = new Window({ url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "Event", "MouseEvent", "localStorage"] as const) {
  Object.defineProperty(globalThis, name, { value: name === "window" ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
const { createRoot } = await import("react-dom/client");
const { StudioSnapshot, useStudio } = await import("../state/store");
const { api } = await import("../utils/api");
const { default: VersionHistory } = await import("./VersionHistory");
after(async () => browser.happyDOM.close());

test("Version History compares arbitrary versions and navigates filtered, line-numbered changes", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });

  const at = "2026-12-02T12:00:00Z";
  const object: VersionSummary = { name: "EXAMPLE_PKG", type: "PACKAGE BODY", versionCount: 3, latestVersion: 3, latestAt: at, latestAction: "REPLACE" };
  const original = ["PACKAGE BODY example_pkg AS", "  total := 10;", ...Array.from({ length: 20 }, (_, i) => `  -- context ${i}`), "  END;"];
  const prior = [...original];
  prior[1] = "  total := 20;";
  const latest = [...prior];
  latest[1] = "  total := 30;";
  latest[22] = "    END;";
  const versions = [original, prior, latest].map((lines, index) => ({ version: index + 1, at, action: "REPLACE", source: lines.join("\n") }));
  t.mock.method(api, "versions", async () => ({ objects: [object] }));
  t.mock.method(api, "changelog", async () => ({ entries: [] }));
  t.mock.method(api, "versionsOf", async () => ({ name: object.name, type: object.type, versions } as VersionFile));
  const studio = { activeConnId: "test", connections: [{ id: "test", name: "DEV", live: true }] } as unknown as ReturnType<typeof useStudio>;
  await act(async () => root.render(<StudioSnapshot value={studio}><VersionHistory /></StudioSnapshot>));

  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll("button")).find(b => b.getAttribute("aria-label") === label || b.textContent?.trim() === label);
    assert.ok(button, label);
    await act(async () => button.click());
  };
  const select = async (label: string, value: string) => {
    const field = Array.from(host.querySelectorAll("label")).find(element => element.textContent?.startsWith(label))?.querySelector("select");
    assert.ok(field, label);
    await act(async () => {
      field.value = value;
      field.dispatchEvent(new browser.Event("change", { bubbles: true }));
    });
  };

  const objectButton = host.querySelector('button[title^="PACKAGE BODY EXAMPLE_PKG"]');
  assert.ok(objectButton);
  await act(async () => objectButton.dispatchEvent(new browser.MouseEvent("click", { bubbles: true })));
  await click("Compare versions");
  assert.match(host.textContent!, /Base v2/);
  assert.match(host.textContent!, /Selected v3/);
  await select("Compare against", "0");
  assert.match(host.textContent!, /Base v1/);
  assert.deepEqual(Array.from(host.querySelectorAll("mark"), mark => mark.textContent), ["1", "3", "  "]);
  assert.match(host.textContent!, /matching lines hidden/);

  await select("Show", "all");
  assert.equal(host.querySelectorAll("[data-diff-row]").length, latest.length);
  await select("Show", "changes");
  assert.equal(host.querySelectorAll("[data-diff-row]").length, 2);
  assert.ok(host.querySelector('[aria-label="Added line 23"]'));

  const visited: string[] = [];
  t.mock.method(browser.HTMLElement.prototype, "scrollIntoView", function (this: InstanceType<typeof browser.HTMLElement>) {
    visited.push(this.getAttribute("data-diff-row")!);
  });
  await click("Next change");
  await click("Next change");
  assert.match(host.textContent!, /2 of 2/);
  await click("Previous change");
  assert.deepEqual(visited, ["1", "22", "1"]);

  await act(async () => host.querySelector('input[type="checkbox"]')!.dispatchEvent(new browser.MouseEvent("click", { bubbles: true })));
  assert.equal(host.querySelectorAll("[data-diff-row]").length, 1);
  assert.match(host.textContent!, /1 change/);
  await click("v1");
  assert.match(host.textContent!, /Base v2/);
  assert.match(host.textContent!, /Selected v1/);
});
