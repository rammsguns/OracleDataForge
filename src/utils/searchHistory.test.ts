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

test("clearing a live search with consecutive Backspaces saves the complete query", async t => {
  const browser = new Window();
  t.after(async () => browser.happyDOM.close());
  const input = browser.document.createElement("input");
  browser.document.body.append(input);
  t.after(attachSearchHistory(input as unknown as HTMLInputElement, "backspace-history"));
  input.focus();
  const edit = (text: string, inputType: string) => {
    input.dispatchEvent(new browser.InputEvent("beforeinput", { inputType }));
    input.value = text;
    input.dispatchEvent(new browser.InputEvent("input", { inputType }));
  };
  const suggestions = () => [...input.list!.options].map(option => option.value);

  edit("alpha", "insertText");
  for (const text of ["alph", "alp", "al", "a", ""]) edit(text, "deleteContentBackward");
  assert.deepEqual(suggestions(), ["alpha"]);

  edit("beta", "insertText");
  edit("bet", "deleteContentBackward");
  edit("bets", "insertText");
  edit("", "deleteContentBackward");
  assert.deepEqual(suggestions(), ["bets", "alpha"]);

  input.value = "preset";
  edit("prese", "deleteContentBackward");
  edit("", "deleteContentBackward");
  assert.deepEqual(suggestions(), ["preset", "bets", "alpha"]);
});
