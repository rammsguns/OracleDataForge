import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { RoutineMember, RoutineMeta, RoutineRunRequest, RoutineRunResult } from "../utils/api";

const browser = new Window({ url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "Event", "MouseEvent", "KeyboardEvent", "ResizeObserver", "localStorage"] as const) {
  Object.defineProperty(globalThis, name, { value: name === "window" ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
browser.HTMLElement.prototype.scrollIntoView = () => {};
const { createRoot } = await import("react-dom/client");
const { StudioSnapshot, useStudio } = await import("../state/store");
const { api } = await import("../utils/api");
const { default: RoutineRunner } = await import("./RoutineRunner");
const { default: RoutineNavigator } = await import("./RoutineNavigator");
after(async () => browser.happyDOM.close());

const param = { name: "P_CUSTOMER", position: 1, direction: "IN", dataType: "NUMBER", hasDefault: false, bindKind: "number", declType: "NUMBER" } as const;
const members: RoutineMember[] = [
  { name: "GET_TOTAL", kind: "FUNCTION", overload: "1", params: [param], returnType: "NUMBER", returnBindKind: "number", returnDeclType: "NUMBER" },
  { name: "GET_TOTAL", kind: "FUNCTION", overload: "2", params: [{ ...param, dataType: "VARCHAR2", bindKind: "string" }], returnType: "NUMBER", returnBindKind: "number", returnDeclType: "NUMBER" },
  { name: "CLOSE_ORDER", kind: "PROCEDURE", overload: null, params: [], returnType: null, returnBindKind: null, returnDeclType: null },
];

function setup(t: TestContext) {
  const host = browser.document.createElement("div"); browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const change = async (label: string, value: string, select = false, scope = host) => {
    const control = scope.querySelector(`[aria-label="${label}"]`)!;
    assert.ok(control, label);
    await act(async () => {
      const prototype = select ? browser.HTMLSelectElement.prototype : control.tagName === "TEXTAREA" ? browser.HTMLTextAreaElement.prototype : browser.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(control, value);
      control.dispatchEvent(new browser.Event(select ? "change" : "input", { bubbles: true }));
    });
  };
  return { host, root, change };
}

test("routine search combines type and signature terms, retains selection and exposes overloads", async t => {
  const { host, root, change } = setup(t);
  const selections: string[] = [];
  await act(async () => root.render(<RoutineNavigator members={members} selected="GET_TOTAL#1" onSelect={key => selections.push(key)} />));
  await change("Search procedures and functions", "get p_customer varchar2");
  assert.match(host.textContent!, /1 of 3 routines/);
  assert.match(host.querySelector('[aria-label="Matching routines"]')!.textContent!, /overload 2/);
  assert.deepEqual(selections, []);
  await act(async () => host.querySelector('[aria-label="Matching routines"] button')!.dispatchEvent(new browser.MouseEvent("click", { bubbles: true })));
  assert.deepEqual(selections, ["GET_TOTAL#2"]);
  await change("Routine type", "PROCEDURE", true);
  assert.match(host.textContent!, /No matching routines/);
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Clear filters")!.click());
  assert.match(host.textContent!, /3 of 3 routines/);
  assert.equal(host.querySelector('[aria-pressed="true"] strong')?.textContent, "GET_TOTAL");
});

test("switching test members preserves typed inputs, and Ctrl+Enter runs only the selected routine", async t => {
  const { host, root, change } = setup(t);
  const metadata = t.mock.method(api, "routine", async (_id: string, _name: string) => ({ name: "ORDERS_PKG", type: "PACKAGE", members } as RoutineMeta));
  const run = t.mock.method(api, "routineRun", async () => ({ ok: true, member: "GET_TOTAL", source: "form", durationMs: 1, returnValue: 12, outParams: [], cursors: [], dbmsOutput: [], error: null, block: "BEGIN NULL; END;" } as Awaited<ReturnType<typeof api.routineRun>>));
  const state = { activeConnId: "other", connections: [{ id: "routine-test", name: "DEV", live: true, readOnly: false }, { id: "other", name: "Other", live: true }], toast: () => {}, askConfirm: () => {} } as unknown as ReturnType<typeof useStudio>;
  await act(async () => root.render(<StudioSnapshot value={state}><RoutineRunner routine="ORDERS_PKG" connectionId="routine-test" /></StudioSnapshot>));
  assert.deepEqual(metadata.mock.calls[0].arguments, ["routine-test", "ORDERS_PKG"]);
  await change("Value for P_CUSTOMER", "42");
  const selectMember = async (name: string) => act(async () => [...host.querySelectorAll('.routine-member-list > button')].find(b => b.textContent?.includes(name))!.dispatchEvent(new browser.MouseEvent("click", { bubbles: true })));
  await selectMember("CLOSE_ORDER");
  assert.match(host.textContent!, /No inputs needed/);
  await selectMember("overload 1");
  assert.equal((host.querySelector('[aria-label="Value for P_CUSTOMER"]') as unknown as HTMLTextAreaElement).value, "42");
  let worksheetShortcuts = 0;
  const listener = () => { worksheetShortcuts++; };
  browser.addEventListener("keydown", listener);
  t.after(() => browser.removeEventListener("keydown", listener));
  await act(async () => host.querySelector('[aria-label="Value for P_CUSTOMER"]')!.dispatchEvent(new browser.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })));
  assert.equal(run.mock.callCount(), 1);
  assert.equal(worksheetShortcuts, 0);
  assert.equal(run.mock.calls[0].arguments[0], "routine-test");
  assert.equal(run.mock.calls[0].arguments[1]!.overload, "1");
  assert.deepEqual(run.mock.calls[0].arguments[1]!.args, [{ name: "P_CUSTOMER", value: "42" }]);
  assert.match(host.textContent!, /EXECUTED/);
});

test("package tests default to 5,000 cursor rows and can display the last page of 100,000 rows", async t => {
  const { host, root, change } = setup(t);
  const member: RoutineMember = {
    name: "GET_ORDERS", kind: "FUNCTION", overload: null, params: [],
    returnType: "REF CURSOR", returnBindKind: "cursor", returnDeclType: "SYS_REFCURSOR",
  };
  t.mock.method(api, "routine", async () => ({ name: "ORDER_CURSOR_PKG", type: "PACKAGE", members: [member] } as RoutineMeta));
  const run = t.mock.method(api, "routineRun", async (_id: string, req: RoutineRunRequest): Promise<RoutineRunResult> => ({
    ok: true, durationMs: 1, block: req.block ?? "BEGIN NULL; END;", source: req.block ? "block" : "form", member: member.name,
    outParams: [], dbmsOutput: [], error: null,
    cursors: [{
      name: "RETURN", columns: ["ORDER_ID"], truncated: true,
      rows: Array.from({ length: req.cursorRowLimit ?? 0 }, (_, i) => [i + 1]),
    }],
  }));
  const state = { activeConnId: "cursor-test", connections: [{ id: "cursor-test", name: "DEV", live: true, readOnly: false }], toast: () => {}, askConfirm: () => {} } as unknown as ReturnType<typeof useStudio>;
  await act(async () => root.render(<StudioSnapshot value={state}><RoutineRunner routine="ORDER_CURSOR_PKG" /></StudioSnapshot>));
  const click = (label: string) => act(async () => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!.click());

  await click("Run test");
  assert.equal(run.mock.calls[0].arguments[1].cursorRowLimit, 5_000);
  assert.ok(host.textContent!.includes(`${(5_000).toLocaleString()} rows loaded · row limit reached`));
  assert.equal(host.querySelectorAll("tbody tr").length, 250);

  await change("Cursor row limit", "100000", true);
  assert.equal(run.mock.callCount(), 1);
  await click("Advanced block");
  await click("Run block");
  assert.equal(run.mock.calls[1].arguments[1].cursorRowLimit, 100_000);
  assert.ok(run.mock.calls[1].arguments[1].block);
  assert.ok(host.textContent!.includes(`${(100_000).toLocaleString()} rows loaded · row limit reached`));
  await change("Page for RETURN", "399", true);
  assert.equal(host.querySelector("tbody tr:last-child td:nth-child(2)")?.textContent, "100000");
  assert.equal(host.querySelectorAll("tbody tr").length, 250);
  assert.equal(run.mock.callCount(), 2);
});

test("package cursor controls sort, filter, inspect and copy loaded rows independently", async t => {
  const { host, root, change } = setup(t);
  const member = members[2];
  t.mock.method(api, "routine", async () => ({ name: "ORDER_OUTPUT_PKG", type: "PACKAGE", members: [member] } as RoutineMeta));
  const run = t.mock.method(api, "routineRun", async (): Promise<RoutineRunResult> => ({
    ok: true, member: member.name, source: "form", durationMs: 1,
    outParams: [], dbmsOutput: [], error: null, block: "BEGIN NULL; END;",
    cursors: [
      { name: "P_ORDERS", columns: ["TOTAL", "CUSTOMER", "CUSTOMER", "CUSTOMER_2"],
        rows: [[10, "Alice", 101, "A"], [2.34567, "Alice", 102, "B"], [4, "Bob", 103, "C"], [null, "Alice", 104, "D"]], truncated: false },
      { name: "P_ARCHIVED", columns: ["CUSTOMER"], rows: [["Carol"]], truncated: false },
    ],
  }));
  const copy = t.mock.method(browser.navigator.clipboard, "writeText", async (_text: string) => {});
  const state = { activeConnId: "cursor-grid-test", connections: [{ id: "cursor-grid-test", name: "DEV", live: true, readOnly: false }], toast: () => {}, askConfirm: () => {} } as unknown as ReturnType<typeof useStudio>;
  await act(async () => root.render(<StudioSnapshot value={state}><RoutineRunner routine="ORDER_OUTPUT_PKG" /></StudioSnapshot>));
  await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Run test")!.click());

  const orders = host.querySelector('[aria-label="Cursor P_ORDERS"]') as typeof host;
  const archived = host.querySelector('[aria-label="Cursor P_ARCHIVED"]')!;
  const click = (selector: string) => act(async () => (orders.querySelector(selector) as typeof host).click());
  const totals = () => [...orders.querySelectorAll("tbody td:nth-child(2)")].map(cell => cell.textContent);

  await click('[aria-label="Sort by TOTAL"]');
  assert.deepEqual(totals(), ["2.34567", "4", "10", "(null)"]);
  await click('[aria-label="Sort by TOTAL"]');
  assert.deepEqual(totals(), ["10", "4", "2.34567", "(null)"]);
  await change("Filter result rows", "ALI", false, orders);
  assert.deepEqual(totals(), ["10", "2.34567", "(null)"]);
  assert.ok(orders.textContent!.includes("3 rows (filtered from 4)"));
  assert.equal(archived.querySelector("tbody td:nth-child(2)")?.textContent, "Carol");

  const columnsButton = '[title="Show / hide columns"]';
  assert.equal(orders.querySelector(columnsButton)?.getAttribute("aria-expanded"), "false");
  await click(columnsButton);
  assert.equal(orders.querySelector(columnsButton)?.getAttribute("aria-expanded"), "true");
  await act(async () => [...orders.querySelectorAll("label")].find(label => label.textContent?.trim() === "CUSTOMER")!.click());
  assert.equal(orders.querySelectorAll('[aria-label="Sort by CUSTOMER"]').length, 1);
  await click(columnsButton);
  assert.equal(orders.querySelector(columnsButton)?.getAttribute("aria-expanded"), "false");
  await click('[aria-label="View details for row 1"]');
  assert.match(host.querySelector('[role="dialog"]')!.textContent!, /Alice/);
  await click('[title="Copy all filtered result rows as JSON"]');
  assert.deepEqual(JSON.parse(copy.mock.calls[0].arguments[0]), [
    { TOTAL: 10, CUSTOMER: "Alice", CUSTOMER_3: 101, CUSTOMER_2: "A" },
    { TOTAL: 2.34567, CUSTOMER: "Alice", CUSTOMER_3: 102, CUSTOMER_2: "B" },
    { TOTAL: null, CUSTOMER: "Alice", CUSTOMER_3: 104, CUSTOMER_2: "D" },
  ]);
  assert.equal(run.mock.callCount(), 1);
});
