import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import { attachSearchHistory } from "./searchHistory";

test("Enter makes the current nonblank search most recent even without an input event", async t => {
  const browser = new Window();
  t.after(async () => browser.happyDOM.close());
  const input = browser.document.createElement("input");
  browser.document.body.append(input);
  t.after(attachSearchHistory(input as unknown as HTMLInputElement, "enter-recency"));
  input.focus();
  const enter = () => input.dispatchEvent(new browser.KeyboardEvent("keydown", { key: "Enter" }));
  const suggestions = () => [...input.list!.options].map(option => option.value);

  input.value = "alpha";
  enter();
  input.value = "beta";
  enter();
  assert.deepEqual(suggestions(), ["beta", "alpha"]);

  input.value = "alpha";
  enter();
  input.value = "   ";
  enter();
  assert.deepEqual(suggestions(), ["alpha", "beta"]);
});
