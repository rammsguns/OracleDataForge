import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";

const browser = new Window({ url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "Event"] as const) {
  Object.defineProperty(globalThis, name, { value: name === "window" ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
const { createRoot } = await import("react-dom/client");
const { default: TextCompare } = await import("./TextCompare");
after(async () => browser.happyDOM.close());

test("compares a file with an empty pane and then with edited text", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<TextCompare />));

  const compare = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Compare")!;
  const result = () => host.querySelector('[aria-label="Text comparison"]');
  const left = host.querySelectorAll("textarea")[0];
  const right = host.querySelectorAll("textarea")[1];
  assert.equal(compare.disabled, true);

  const fileInput = host.querySelector('input[type="file"]')!;
  const file = new browser.File(["first\r\nsecond"], "left.txt");
  Object.defineProperty(fileInput, "files", { value: [file] });
  await act(async () => fileInput.dispatchEvent(new browser.Event("change", { bubbles: true })));
  assert.equal(left.value, "first\nsecond");
  await act(async () => compare.click());
  assert.equal(result()?.querySelectorAll('[aria-label^="Removed line"]').length, 2);
  assert.equal(result()?.querySelectorAll('[aria-label^="Added line"]').length, 0);

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(right, "first\nupdated");
    right.dispatchEvent(new browser.Event("input", { bubbles: true }));
  });
  assert.equal(result(), null);
  await act(async () => compare.click());
  assert.ok(result()?.querySelector('[aria-label="Removed line 2"]'));
  assert.ok(result()?.querySelector('[aria-label="Added line 2"]'));
});
