import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";

const browser = new Window({ url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "ResizeObserver", "Event", "MouseEvent", "KeyboardEvent", "localStorage"] as const) {
  Object.defineProperty(globalThis, name, { value: name === "window" ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
const { createRoot } = await import("react-dom/client");
const { default: SqlEditor } = await import("./SqlEditor");
after(async () => { await browser.happyDOM.close(); });

test("worksheet marks Find results and double-clicked words in independently chosen colors", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });

  const source = "select customer, SALES_CUSTOMER_ID from CustomerOrders;\n-- customer\nselect v$session, GV$SESSION# from dual;";
  const render = (value: string) => act(async () => root.render(<SqlEditor value={value} onChange={() => {}} />));
  await render(source);
  const editor = host.querySelector("textarea")!;
  const find = host.querySelector('input:not([type="checkbox"]):not([type="range"])') as InstanceType<typeof browser.HTMLInputElement>;
  const color = [...host.querySelectorAll("select")].find(control => control.parentElement?.textContent?.includes("Mark color"))!;
  const button = (label: string) => [...host.querySelectorAll("button")].find(control => control.textContent?.trim() === label)!;
  const decorations = (selector: string) => [...host.querySelectorAll(selector)].map(span => span.textContent);
  const input = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, "value")!.set!.call(find, value);
    find.dispatchEvent(new browser.Event("input", { bubbles: true }));
  });
  const choose = async (value: string) => act(async () => {
    color.value = value;
    color.dispatchEvent(new browser.Event("change", { bubbles: true }));
  });
  const key = async (target: typeof editor | typeof find, value: string, options = {}) => act(async () => {
    target.dispatchEvent(new browser.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...options }));
  });
  const doubleClick = async (start: number, end: number) => act(async () => {
    editor.setSelectionRange(start, end);
    editor.dispatchEvent(new browser.MouseEvent("dblclick", { bubbles: true, detail: 2 }));
  });

  editor.focus();
  await key(editor, "f", { ctrlKey: true });
  assert.equal(browser.document.activeElement, find);
  await input("CUSTOMER");
  assert.deepEqual(decorations('[data-worksheet-find="match"]'), ["customer", "CUSTOMER", "Customer", "customer"]);
  await key(find, "Enter", { shiftKey: true });
  assert.match(host.querySelector('[role="status"]')!.textContent!, /4 of 4/);
  await key(find, "Enter");
  assert.match(host.querySelector('[role="status"]')!.textContent!, /1 of 4/);
  await choose("Green");
  await act(async () => button("Mark all").click());
  await input("v$session");
  assert.deepEqual(decorations('[data-worksheet-mark="Green"]'), ["customer", "CUSTOMER", "Customer", "customer"]);
  assert.deepEqual(decorations('[data-worksheet-find="match"]'), ["v$session", "V$SESSION"]);

  await choose("Pink");
  const start = source.indexOf("customer");
  await doubleClick(start, start + "customer".length);
  assert.deepEqual(decorations('[data-worksheet-mark="Pink"]'), ["customer", "SALES_CUSTOMER_ID", "CustomerOrders", "customer"]);
  assert.equal(editor.selectionStart, start);
  assert.equal(editor.selectionEnd, start + "customer".length);
  await choose("Purple");
  const sessionStart = source.indexOf("session");
  await doubleClick(sessionStart, sessionStart + "session".length);
  assert.deepEqual(decorations('[data-worksheet-mark="Purple"]'), ["v$session", "G", "V$SESSION", "#"]);
  assert.equal(host.querySelector("pre code")!.textContent, source + "\n");

  await render(source + "\n-- CUSTOMER_LAST");
  assert.deepEqual(decorations('[data-worksheet-mark="Pink"]').at(-1), "CUSTOMER_LAST");
  await act(async () => button("Clear marks").click());
  assert.equal(decorations("[data-worksheet-mark]").length, 0);
  assert.deepEqual(decorations('[data-worksheet-find="match"]'), ["v$session", "V$SESSION"]);
});
