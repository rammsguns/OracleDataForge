import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Window } from "happy-dom";
import { act, useState, type ComponentProps } from "react";
import { EMPTY_WORKSHEET_FIND, worksheetDecorations, worksheetMatches, worksheetViewportRanges } from "../utils/worksheetMarks";

const browser = new Window({ url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "ResizeObserver", "Event", "MouseEvent", "KeyboardEvent", "localStorage"] as const) {
  Object.defineProperty(globalThis, name, { value: name === "window" ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
const { createRoot } = await import("react-dom/client");
const { default: SqlEditor } = await import("./SqlEditor");
function TestEditor(props: Omit<ComponentProps<typeof SqlEditor>, "find" | "onFindChange">) {
  const [find, setFind] = useState(EMPTY_WORKSHEET_FIND);
  return <SqlEditor {...props} find={find} onFindChange={setFind} />;
}
after(async () => { await browser.happyDOM.close(); });

test("worksheet marks Find results and double-clicked words in independently chosen colors", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });

  const source = "select customer, SALES_CUSTOMER_ID from CustomerOrders;\n-- customer\nselect v$session, GV$SESSION# from dual;";
  const selections: [number, number][] = [];
  let worksheetRuns = 0;
  let globalRuns = 0;
  const globalKey = (event: InstanceType<typeof browser.Event>) => {
    if (event instanceof browser.KeyboardEvent && event.key === "Enter" && event.ctrlKey) globalRuns++;
  };
  browser.addEventListener("keydown", globalKey);
  t.after(() => browser.removeEventListener("keydown", globalKey));
  const render = (value: string) => act(async () => root.render(
    <TestEditor value={value} onChange={() => {}} onRun={() => worksheetRuns++} onSelectionChange={(start, end) => selections.push([start, end])} />,
  ));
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
  await key(find, "Enter", { ctrlKey: true });
  assert.equal(worksheetRuns, 1);
  assert.equal(globalRuns, 0);
  await input("CUSTOMER");
  assert.deepEqual(decorations('[data-worksheet-find="match"]'), ["customer", "CUSTOMER", "Customer", "customer"]);
  await key(find, "Enter", { shiftKey: true });
  assert.match(host.querySelector('[role="status"]')!.textContent!, /4 of 4/);
  const lastCustomer = source.lastIndexOf("customer");
  assert.deepEqual(selections.at(-1), [lastCustomer, lastCustomer]);
  assert.equal(editor.selectionEnd, lastCustomer);
  assert.equal(browser.document.activeElement, find);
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

test("Find keeps dense highlights bounded and still navigates to the final match", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });

  const longLine = "-- " + "a ".repeat(50_000);
  const source = longLine + "\n-- a";
  await act(async () => root.render(<TestEditor value={source} onChange={() => {}} />));
  const editor = host.querySelector("textarea")!;
  const find = host.querySelector('[role="search"] input') as InstanceType<typeof browser.HTMLInputElement>;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, "value")!.set!.call(find, "a");
    find.dispatchEvent(new browser.Event("input", { bubbles: true }));
  });
  assert.equal(host.querySelector('[role="status"]')!.textContent, "50,001 matches");
  const secondLine = [...host.querySelectorAll("pre code > span")].find(span => span.textContent === "-- a");
  assert.equal(secondLine?.querySelector('[data-worksheet-find="match"]')?.textContent, "a");
  assert.ok(host.querySelectorAll("[data-worksheet-find]").length < 4_001);
  const previous = host.querySelector<InstanceType<typeof browser.HTMLButtonElement>>('button[aria-label^="Previous match"]')!;
  await act(async () => previous.click());
  assert.equal(host.querySelector('[role="status"]')!.textContent, "50,001 of 50,001");
  await act(async () => previous.click());
  assert.equal(host.querySelector('[role="status"]')!.textContent, "50,000 of 50,001");
  assert.equal(host.querySelector('[data-worksheet-find="active"]')!.textContent, "a");
  assert.equal(editor.selectionStart, longLine.lastIndexOf("a"));
  assert.equal(editor.selectionEnd, editor.selectionStart);
  assert.equal(host.querySelector("pre code")!.textContent, source + "\n");
});

test("repeating Find scrolls back to a single result on a long line", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });

  const source = "-- " + " ".repeat(200) + "target";
  await act(async () => root.render(<TestEditor value={source} onChange={() => {}} />));
  const editor = host.querySelector("textarea")!;
  const find = host.querySelector('[role="search"] input') as InstanceType<typeof browser.HTMLInputElement>;
  Object.defineProperty(editor, "clientWidth", { value: 500 });
  const originalRect = browser.HTMLElement.prototype.getBoundingClientRect;
  t.mock.method(browser.HTMLElement.prototype, "getBoundingClientRect", function (this: InstanceType<typeof browser.HTMLElement>) {
    if (this.getAttribute("data-worksheet-find") === "active") {
      return new browser.DOMRect(1_600 - editor.scrollLeft, 0, 48, 20);
    }
    return originalRect.call(this);
  });
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, "value")!.set!.call(find, "target");
    find.dispatchEvent(new browser.Event("input", { bubbles: true }));
  });
  const next = host.querySelector<InstanceType<typeof browser.HTMLButtonElement>>('button[aria-label^="Next match"]')!;
  await act(async () => next.click());
  const matchScroll = editor.scrollLeft;
  assert.equal(matchScroll, 1_588);
  editor.scrollLeft = 0;
  await act(async () => next.click());
  assert.equal(editor.scrollLeft, matchScroll);
});

test("dense horizontal columns keep wide and combining Unicode matches in view", () => {
  const measureText = (text: string) => {
    let width = 0;
    for (const character of text) width += character === "界" ? 16 : character === "\u0301" ? 0 : 8;
    return width;
  };
  for (const [prefix, column] of [["界".repeat(1_000), 2_004], ["e\u0301".repeat(1_000), 1_004]] as const) {
    const line = "-- " + prefix + "\t" + "a ".repeat(5_000);
    const ranges = worksheetViewportRanges([line], [0], 20,
      { top: 0, left: column * 8 + 12, width: 500, height: 200, cellWidth: 8 }, measureText);
    const highlighted = worksheetDecorations([], worksheetMatches(line, "a"), -1, 0, line.length, ranges);
    assert.equal(highlighted[0]?.start, line.indexOf("a"));
    assert.ok(highlighted.length < 100);
  }
});
