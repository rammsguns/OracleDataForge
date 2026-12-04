import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Window } from "happy-dom";
import { sqlFoldRanges } from "../utils/sqlFolding";
import { act, useState, type ComponentProps } from "react";
import { EMPTY_WORKSHEET_FIND, worksheetDecorations, worksheetMatches, worksheetViewportRanges } from "../utils/worksheetMarks";

const browser = new Window({ url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "MutationObserver", "ResizeObserver", "Event", "MouseEvent", "KeyboardEvent", "localStorage"] as const) {
  Object.defineProperty(globalThis, name, { value: name === "window" ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", { value: browser.requestAnimationFrame.bind(browser), configurable: true });
const { createRoot } = await import("react-dom/client");
const { EditorView } = await import("@codemirror/view");
const { foldedRanges, foldable, foldEffect, unfoldEffect } = await import("@codemirror/language");
const { default: SqlEditor } = await import("./SqlEditor");
const { default: CodeEditor } = await import("./CodeEditor");
function TestEditor(props: Omit<ComponentProps<typeof SqlEditor>, "find" | "onFindChange">) {
  const [find, setFind] = useState(EMPTY_WORKSHEET_FIND);
  return <SqlEditor {...props} find={find} onFindChange={setFind} />;
}
after(async () => { await browser.happyDOM.close(); });

test("Ctrl-click and Open DDL leave editing gestures intact and resolve the identifier at the caret", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const references: string[][] = [];
  const source = `select case when count(*) > 0 then 1 end from "Sales Schema".orders join items on items.id = 1 where items.product_id = lookup_id;\r\n-- ignored_table\r\nleftover plain text`;
  const onOpenObjectDdl = ({ parts }: { parts: string[] }) => references.push(parts);
  await act(async () => root.render(<TestEditor value={source} onChange={() => {}} onOpenObjectDdl={onOpenObjectDdl} />));
  const input = host.querySelector("textarea")!;
  const click = (type: string, word: string, ctrlKey = false, metaKey = false) => act(async () => {
    const position = input.value.indexOf(word) + 1;
    input.setSelectionRange(position, position);
    input.dispatchEvent(new browser.MouseEvent(type, { ctrlKey, metaKey, bubbles: true, cancelable: true }));
  });

  await click("click", "orders");
  await click("click", "ignored_table", true);
  for (const word of ["from", "where", "join", "case", "count", "product_id", "lookup_id", "leftover"]) {
    await click("click", word, true);
    await click("contextmenu", word);
    assert.equal(browser.document.body.querySelector('[role="menuitem"]'), null, word);
  }
  assert.deepEqual(references, []);
  await click("click", "orders", true);
  assert.deepEqual(references, [["Sales Schema", "ORDERS"]]);
  await click("click", "orders", false, true);
  assert.deepEqual(references, [["Sales Schema", "ORDERS"], ["Sales Schema", "ORDERS"]]);
  await click("contextmenu", "Sales Schema");
  const item = browser.document.body.querySelector<InstanceType<typeof browser.HTMLButtonElement>>('[role="menuitem"]')!;
  assert.equal(item.textContent, "Open DDL");
  await act(async () => item.click());
  assert.deepEqual(references, [["Sales Schema", "ORDERS"], ["Sales Schema", "ORDERS"], ["Sales Schema", "ORDERS"]]);
  assert.equal(browser.document.body.querySelector('[role="menuitem"]'), null);
});

test("worksheet routine navigation jumps to script source and requests external routine source", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const source = `CREATE OR REPLACE PROCEDURE local_job AS BEGIN NULL; END;\n/\nBEGIN\n  local_job;\n  app.other_pkg.run_job;\nEND;`;
  const requests: unknown[] = [];
  await act(async () => root.render(<TestEditor value={source} onChange={() => {}}
    onOpenObjectDdl={(reference, action) => requests.push([reference.parts, action])} />));
  const input = host.querySelector("textarea")!;
  const click = (name: string, type = "click") => act(async () => {
    const offset = source.lastIndexOf(name) + 1;
    input.setSelectionRange(offset, offset);
    input.dispatchEvent(new browser.MouseEvent(type, { ctrlKey: type === "click", bubbles: true, cancelable: true }));
  });
  await click("local_job");
  assert.equal(input.selectionStart, source.indexOf("local_job"));
  assert.deepEqual(requests, []);
  await click("run_job");
  assert.deepEqual(requests.pop(), [["APP", "OTHER_PKG", "RUN_JOB"], "prefer-routine"]);
  await click("run_job", "contextmenu");
  const sourceItem = [...browser.document.body.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === "Open Routine Source");
  assert.ok(sourceItem);
  await act(async () => (sourceItem as InstanceType<typeof browser.HTMLButtonElement>).click());
  assert.deepEqual(requests.pop(), [["APP", "OTHER_PKG", "RUN_JOB"], "routine"]);
});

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

for (const [name, Editor] of [["Worksheet", TestEditor], ["PL/SQL", CodeEditor]] as const) {
  test(name + " aligns Tab stops and indents selections without replacing code", async t => {
    const host = browser.document.createElement("div");
    browser.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); host.remove(); });
    const source = "BEGIN\n\tNULL;\n NULL;\nEND;";
    function ControlledEditor() {
      const [value, setValue] = useState(source);
      return <Editor value={value} onChange={setValue} />;
    }
    await act(async () => root.render(<ControlledEditor />));
    const editor = host.querySelector("textarea")!;
    await act(async () => editor.focus());
    const press = async (key: string, options = {}) => {
      const event = new browser.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      await act(async () => { editor.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const selection = () => [editor.selectionStart, editor.selectionEnd];

    editor.setSelectionRange(1, 1);
    assert.equal(await press("Tab"), true);
    assert.equal(editor.value, "B EGIN\n\tNULL;\n NULL;\nEND;");
    assert.deepEqual(selection(), [2, 2]);

    const start = editor.value.indexOf("\n") + 1;
    const end = editor.value.indexOf("END;");
    editor.setSelectionRange(start, end, "backward");
    assert.equal(await press("Tab"), true);
    assert.equal(editor.value, "B EGIN\n  \tNULL;\n   NULL;\nEND;");
    assert.deepEqual(selection(), [start, end + 4]);
    assert.equal(editor.selectionDirection, "backward");

    await press("Tab", { shiftKey: true });
    assert.equal(editor.value, "B EGIN\n\tNULL;\n NULL;\nEND;");
    assert.deepEqual(selection(), [start, end]);
    await press("Tab", { shiftKey: true });
    assert.equal(editor.value, "B EGIN\nNULL;\nNULL;\nEND;");
    assert.deepEqual(selection(), [start, end - 2]);

    await press("z", { ctrlKey: true });
    await act(async () => { await new Promise<void>(resolve => browser.requestAnimationFrame(() => resolve())); });
    assert.equal(editor.value, "B EGIN\n\tNULL;\n NULL;\nEND;");
    assert.deepEqual(selection(), [start, end]);

    await press("Escape");
    assert.equal(await press("Tab"), false);
    assert.equal(editor.value, "B EGIN\n\tNULL;\n NULL;\nEND;");
  });
}

for (const [name, Editor] of [["Worksheet", TestEditor], ["PL/SQL", CodeEditor]] as const) {
  test(name + " highlights the parenthesis scope and navigates across CRLF lines", async t => {
    const host = browser.document.createElement("div");
    browser.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); host.remove(); });
    const source = [
      "BEGIN",
      "  outer_call(",
      "    inner_call(q'[it's (data)]', \"quoted)name\"), -- )",
      "    42",
      "  );",
      "  stray);",
      "END;",
    ].join("\r\n");
    const normalized = source.replaceAll("\r\n", "\n");
    const worksheetSelections: [number, number][] = [];
    const onSelectionChange = (start: number, end: number) => worksheetSelections.push([start, end]);
    await act(async () => root.render(<Editor value={source} onChange={() => {}} onSelectionChange={onSelectionChange} />));
    const editor = host.querySelector("textarea")!;
    const jump = [...host.querySelectorAll("button")].find(button => button.textContent === "Jump to match")!;
    const selectInside = [...host.querySelectorAll("button")].find(button => button.textContent === "Select inside")!;
    const mark = (kind: string) => host.querySelector('[data-sql-parenthesis="' + kind + '"]');
    const moveCaret = async (offset: number) => act(async () => {
      editor.focus();
      editor.setSelectionRange(offset, offset);
      editor.dispatchEvent(new browser.KeyboardEvent("keyup", { key: "ArrowRight", bubbles: true }));
    });
    const rawOffset = (kind: string) => Number(mark(kind)?.getAttribute("data-sql-parenthesis-offset"));
    const inside = () => [...host.querySelectorAll('[data-sql-parenthesis="inside"]')].map(item => item.textContent).join("");

    await moveCaret(normalized.indexOf("data"));
    assert.equal(rawOffset("open"), source.indexOf("(", source.indexOf("inner_call")));
    assert.equal(rawOffset("close"), source.indexOf("), --"));
    assert.equal(inside(), "q'[it's (data)]', \"quoted)name\"");
    assert.equal(host.querySelector("[data-sql-current-line]")?.textContent, "3");

    await moveCaret(normalized.indexOf("42"));
    const open = normalized.indexOf("(");
    const close = normalized.indexOf(");");
    assert.equal(rawOffset("open"), source.indexOf("("));
    assert.equal(rawOffset("close"), source.indexOf(");"));
    assert.equal(inside(), source.slice(rawOffset("open") + 1, rawOffset("close")));
    assert.ok(host.querySelector('[aria-label="Line 4, column 5"]'));

    await act(async () => jump.click());
    assert.equal(editor.selectionStart, close);
    assert.equal(host.querySelector("[data-sql-current-line]")?.textContent, "5");
    await act(async () => jump.click());
    assert.equal(editor.selectionStart, open);
    await act(async () => selectInside.click());
    assert.deepEqual([editor.selectionStart, editor.selectionEnd], [open + 1, close]);
    if (name === "Worksheet") assert.deepEqual(worksheetSelections.at(-1), [source.indexOf("(") + 1, source.indexOf(");")]);

    await moveCaret(normalized.indexOf("stray)") + "stray".length);
    assert.equal(mark("unmatched")?.textContent, ")");
    assert.equal(mark("inside"), null);
    assert.equal(jump.disabled, true);
    assert.equal(selectInside.disabled, true);
    assert.equal(host.querySelector("pre code")?.textContent, source + "\n");
  });
}

test("jumping to a matching parenthesis reveals it beyond the worksheet highlight window", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });

  const source = "select (\n" + "  1 + 2 +\n".repeat(750) + "  0\n) from dual;";
  await act(async () => root.render(<TestEditor value={source} onChange={() => {}} />));
  const editor = host.querySelector("textarea")!;
  Object.defineProperty(editor, "clientHeight", { value: 300 });
  Object.defineProperty(editor, "clientWidth", { value: 700 });
  await act(async () => {
    editor.focus();
    const open = source.indexOf("(");
    editor.setSelectionRange(open, open);
    editor.dispatchEvent(new browser.KeyboardEvent("keyup", { key: "ArrowRight", bubbles: true }));
  });
  const marked = (kind: string) => host.querySelector('[data-sql-parenthesis="' + kind + '"]');
  assert.ok(marked("open"));
  assert.equal(marked("close"), null);

  const jump = [...host.querySelectorAll("button")].find(button => button.textContent === "Jump to match")!;
  await act(async () => jump.click());
  assert.equal(editor.selectionStart, source.indexOf(")"));
  assert.ok(editor.scrollTop > 0);
  assert.ok(marked("close"));
  assert.equal(marked("open"), null);
  assert.equal(host.querySelector("pre code")?.textContent, source + "\n");
});

test("Oracle fold ranges pair nested blocks and subqueries while ignoring quoted and commented keywords", () => {
  const source = [
    "BEGIN",
    "  IF true THEN",
    "    FOR rec IN (",
    "      WITH data AS (",
    "        SELECT q'[foo END IF; BEGIN )]' AS txt FROM dual",
    "      )",
    "      SELECT * FROM data -- BEGIN )",
    "    ) LOOP",
    "      x := CASE",
    "        WHEN rec.txt IS NULL THEN 'END LOOP'",
    "        ELSE rec.txt",
    "      END;",
    "    END LOOP;",
    "  END IF;",
    "END;",
    "/",
    "BEGIN",
    "  NULL;",
    "/",
    "END;",
  ].join("\n");
  const ranges = [...sqlFoldRanges(source, true).values()].map(range =>
    [range.firstLine + 1, range.lastLine + 1, range.label],
  ).sort((left, right) => Number(left[0]) - Number(right[0]));
  assert.deepEqual(ranges, [
    [1, 15, "BEGIN/END block"],
    [2, 14, "IF block"],
    [3, 8, "subquery"],
    [4, 6, "subquery"],
    [8, 13, "LOOP block"],
    [9, 12, "CASE block"],
  ]);
});

for (const [name, Editor] of [["Worksheet", TestEditor], ["PL/SQL", CodeEditor]] as const) {
  test(name + " edits visible folded code, protects hidden text, and preserves undo", async t => {
    const host = browser.document.createElement("div");
    browser.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); host.remove(); });
    const source = [
      "BEGIN",
      "\tIF true THEN",
      "\t\tSELECT * FROM employees WHERE dept IN (",
      "\t\t\tSELECT dept FROM hidden_table",
      "\t\t);",
      "\tEND IF;",
      "END;",
    ].join("\r\n");
    let written = source;
    let runs = 0;
    const run = () => { runs++; };
    const selections: [number, number][] = [];
    function ControlledEditor() {
      const [value, setValue] = useState(source);
      return <Editor value={value} onChange={next => { written = next; setValue(next); }} onRun={run} onCompile={run}
        onSelectionChange={(start, end) => { selections.push([start, end]); }} />;
    }
    await act(async () => root.render(<ControlledEditor />));
    const editor = host.querySelector("textarea")!;
    const collapse = host.querySelector('[aria-label="Collapse subquery, lines 3–5"]') as InstanceType<typeof browser.HTMLButtonElement>;
    await act(async () => collapse.click());
    const preview = host.querySelector('[aria-label="Folded code"]')!;
    const view = EditorView.findFromDOM(preview.querySelector(".cm-editor") as unknown as HTMLElement)!;
    assert.ok(view);
    assert.ok(editor.closest("[inert]"));
    assert.equal(view.contentDOM.contentEditable, "true");
    assert.equal(foldedRanges(view.state).size, 1);
    assert.match(preview.textContent, /IN \(… 1 line …/);
    assert.doesNotMatch(preview.textContent, /hidden_table/);

    const insert = (from: number, to: number, text: string) => act(async () => {
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.type" });
    });
    const press = (key: string, options = {}) => act(async () => {
      view.contentDOM.dispatchEvent(new browser.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }) as unknown as KeyboardEvent);
    });
    const waitForSelection = () => act(async () => {
      await new Promise<void>(resolve => browser.requestAnimationFrame(() => resolve()));
    });

    const table = view.state.doc.toString().indexOf("employees");
    await insert(table, table + "employees".length, "staff");
    const renamed = source.replace("employees", "staff");
    assert.equal(written, renamed);
    assert.equal(foldedRanges(view.state).size, 1);
    if (name === "Worksheet") {
      const find = host.querySelector('[role="search"] input') as InstanceType<typeof browser.HTMLInputElement>;
      await act(async () => {
        Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, "value")!.set!.call(find, "staff");
        find.dispatchEvent(new browser.Event("input", { bubbles: true }));
      });
      assert.equal(preview.querySelector('[data-worksheet-find="match"]')?.textContent, "staff");
      await act(async () => {
        find.dispatchEvent(new browser.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      assert.equal(preview.querySelector('[data-worksheet-find="active"]')?.textContent, "staff");
      assert.equal(foldedRanges(view.state).size, 1);
    }
    const end = view.state.doc.toString().lastIndexOf("END;");
    await insert(end, end, "  NULL;\n");
    const added = renamed.replace(/END;$/, "  NULL;\r\nEND;");
    assert.equal(written, added);
    assert.equal(foldedRanges(view.state).size, 1);
    assert.match(preview.textContent, /NULL;/);

    await act(async () => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "overwritten" }, userEvent: "input.type" }));
    assert.equal(written, added);
    assert.equal(foldedRanges(view.state).size, 1);

    await press("z", { ctrlKey: true });
    await waitForSelection();
    assert.equal(written, renamed);
    assert.equal(foldedRanges(view.state).size, 1);
    await press("y", { ctrlKey: true });
    await waitForSelection();
    assert.equal(written, added);
    assert.equal(foldedRanges(view.state).size, 1);

    if (name === "Worksheet") {
      const offset = view.state.doc.toString().indexOf("NULL;");
      await act(async () => view.dispatch({ selection: { anchor: offset, head: offset + 5 } }));
      assert.deepEqual(selections.at(-1), [added.indexOf("NULL;"), added.indexOf("NULL;") + 5]);
    }
    await press("Enter", { ctrlKey: true });
    assert.equal(runs, 1);
    assert.equal(written, added);

    const first = view.state.doc.line(1);
    const outer = foldable(view.state, first.from, first.to)!;
    assert.ok(outer);
    await act(async () => view.dispatch({ effects: foldEffect.of(outer) }));
    assert.equal(foldedRanges(view.state).size, 2);
    await act(async () => view.dispatch({ effects: unfoldEffect.of(outer) }));
    assert.equal(foldedRanges(view.state).size, 1);

    const expand = [...host.querySelectorAll("button")].find(item => item.textContent === "Expand all")!;
    await act(async () => expand.click());
    assert.equal(host.querySelector('[aria-label="Folded code"]'), null);
    assert.equal(editor.closest("[inert]"), null);
    assert.equal(editor.value, added);
    assert.equal(browser.document.activeElement, editor);
  });
}

test("consecutive CTEs remain foldable when their closing and opening share a line", () => {
  const source = "WITH a AS (\n  SELECT 1 FROM dual\n), b AS (\n  SELECT 2 FROM dual\n) SELECT * FROM a;";
  const ranges = [...sqlFoldRanges(source, true).values()].map(range => [range.firstLine, range.lastLine]);
  assert.deepEqual(ranges, [[0, 2], [2, 4]]);
});

test("PL/SQL Find and Enter follow the caret while another block is folded", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const source = "BEGIN\n  NULL;\nEND;\n  IF flag THEN\n    flag := 1;\n  END IF;\n  flag := 2;";
  let written = source;
  function ControlledEditor() {
    const [value, setValue] = useState(source);
    return <CodeEditor value={value} onChange={next => { written = next; setValue(next); }} />;
  }
  await act(async () => root.render(<ControlledEditor />));
  const collapse = host.querySelector<InstanceType<typeof browser.HTMLButtonElement>>('[aria-label="Collapse BEGIN/END block, lines 1–3"]')!;
  await act(async () => collapse.click());
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as unknown as HTMLElement)!;
  const find = host.querySelector('[aria-label="Find text"]')!;
  const pressEnter = (element: EventTarget) => act(async () => {
    element.dispatchEvent(new browser.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as KeyboardEvent);
  });
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, "value")!.set!.call(find, "flag");
    find.dispatchEvent(new browser.Event("input", { bubbles: true }));
  });
  await pressEnter(find as unknown as EventTarget);
  assert.equal(view.state.selection.main.from, source.indexOf("flag"));
  await act(async () => view.dispatch({ selection: { anchor: source.indexOf("flag := 1") + 1 } }));
  assert.match(host.textContent, /2 of 3/);
  await pressEnter(find as unknown as EventTarget);
  assert.equal(view.state.selection.main.from, source.lastIndexOf("flag"));

  const end = source.indexOf("THEN") + "THEN".length;
  await act(async () => view.dispatch({ selection: { anchor: end } }));
  await pressEnter(view.contentDOM);
  assert.equal(written, source.slice(0, end) + "\n    " + source.slice(end));
  assert.equal(view.state.selection.main.from, end + 5);
  assert.equal(foldedRanges(view.state).size, 1);
});

for (const [name, Editor] of [["Worksheet", TestEditor], ["PL/SQL", CodeEditor]] as const) {
  test(name + " keeps visible database errors and live diagnostics while folded", async t => {
    const host = browser.document.createElement("div");
    browser.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); host.remove(); });
    const source = "BEGIN\n  NULL;\nEND;\nSELECT * FROM dual WHERE dummy = NULL;\nSELECT 2 FROM dual;";
    const render = (errorLine: number) => act(async () => root.render(<Editor value={source} errorLine={errorLine} onChange={() => {}} />));
    await render(5);
    const collapse = host.querySelector<InstanceType<typeof browser.HTMLButtonElement>>('[aria-label="Collapse BEGIN/END block, lines 1–3"]')!;
    await act(async () => collapse.click());
    const preview = host.querySelector('[aria-label="Folded code"]')!;
    const gutterLine = (line: string) => [...preview.querySelectorAll(".cm-lineNumbers .cm-gutterElement")].find(item => item.textContent === line);
    assert.ok(gutterLine("4")?.classList.contains("text-warn"));
    assert.ok(gutterLine("5")?.classList.contains("text-err"));
    assert.match(preview.querySelector("[data-sql-error-line]")?.textContent ?? "", /SELECT 2/);
    await render(4);
    assert.ok(gutterLine("4")?.classList.contains("text-err"));
    assert.ok(!gutterLine("5")?.classList.contains("text-err"));
    assert.match(preview.querySelector("[data-sql-error-line]")?.textContent ?? "", /dummy = NULL/);
  });
}

for (const [name, Editor] of [["Worksheet", TestEditor], ["PL/SQL", CodeEditor]] as const) {
  test(name + " keeps completions and parenthesis highlighting in visible folded code", async t => {
    const host = browser.document.createElement("div");
    browser.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); host.remove(); });
    const source = "BEGIN\n  NULL;\nEND;\nSELECT NVL(2, 0), DBMS_OUTPUT.P FROM dual;";
    let written = source;
    function ControlledEditor() {
      const [value, setValue] = useState(source);
      return <Editor value={value} onChange={next => { written = next; setValue(next); }} />;
    }
    await act(async () => root.render(<ControlledEditor />));
    const collapse = host.querySelector('[aria-label="Collapse BEGIN/END block, lines 1–3"]') as InstanceType<typeof browser.HTMLButtonElement>;
    await act(async () => collapse.click());
    const preview = host.querySelector('[aria-label="Folded code"]')!;
    const view = EditorView.findFromDOM(preview.querySelector(".cm-editor") as unknown as HTMLElement)!;
    view.coordsAtPos = () => ({ left: 20, right: 21, top: 30, bottom: 48 });
    const press = (key: string, options = {}) => act(async () => {
      view.contentDOM.dispatchEvent(new browser.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }) as unknown as KeyboardEvent);
    });
    await act(async () => view.dispatch({ selection: { anchor: source.indexOf("2,") + 1 } }));
    assert.equal(preview.querySelector('[data-sql-parenthesis="open"]')?.textContent, "(");
    assert.equal([...preview.querySelectorAll('[data-sql-parenthesis="inside"]')].map(mark => mark.textContent).join(""), "2, 0");
    assert.equal(preview.querySelector('[data-sql-parenthesis="close"]')?.textContent, ")");

    const caret = source.indexOf("OUTPUT.P") + "OUTPUT.P".length;
    await act(async () => view.dispatch({ selection: { anchor: caret } }));
    assert.equal(preview.querySelector('[data-sql-parenthesis="open"]'), null);
    await press(" ", { code: "Space", ctrlKey: true });
    assert.match(preview.querySelector('[role="listbox"]')?.textContent ?? "", /PUT_LINE/);
    await press("Escape");
    assert.equal(preview.querySelector('[role="listbox"]'), null);

    await act(async () => {
      view.dispatch({ changes: { from: caret, insert: "U" }, selection: { anchor: caret + 1 }, userEvent: "input.type" });
      await new Promise<void>(resolve => browser.requestAnimationFrame(() => resolve()));
    });
    assert.match(preview.querySelector('[role="listbox"]')?.textContent ?? "", /PUT_LINE/);
    await press("Tab");
    assert.equal(written, source.replace("OUTPUT.P", "OUTPUT.PUT_LINE"));
    assert.equal(preview.querySelector('[role="listbox"]'), null);
    assert.equal(foldedRanges(view.state).size, 1);

    if (name === "Worksheet") {
      const word = written.lastIndexOf("dual");
      await act(async () => {
        view.dispatch({ selection: { anchor: word, head: word + 4 } });
        view.contentDOM.dispatchEvent(new browser.MouseEvent("dblclick", { bubbles: true }) as unknown as MouseEvent);
      });
      assert.equal(preview.querySelector('[data-worksheet-mark]')?.textContent, "dual");
    }
  });
}

for (const [name, Editor] of [["Worksheet", TestEditor], ["PL/SQL", CodeEditor]] as const) {
  test(name + " restores separate nested folds after switching tabs and remounting", async t => {
    const host = browser.document.createElement("div");
    browser.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); host.remove(); });
    const source = "BEGIN\n  SELECT * FROM (\n    SELECT 1 FROM dual\n  );\nEND;";
    const first = name + "-first";
    const second = name + "-second";
    const render = (key: string, value = source) => act(async () => {
      root.render(<Editor value={value} historyKey={key} onChange={() => {}} />);
    });
    const view = () => {
      const element = host.querySelector(".cm-editor");
      return element ? EditorView.findFromDOM(element as unknown as HTMLElement) : undefined;
    };
    const collapse = async (label: string) => {
      const button = host.querySelector('[aria-label="' + label + '"]') as InstanceType<typeof browser.HTMLButtonElement>;
      assert.ok(button);
      await act(async () => button.click());
    };
    const ranges = () => {
      const folded = view();
      assert.ok(folded);
      const spans: [number, number][] = [];
      foldedRanges(folded.state).between(0, folded.state.doc.length, (from, to) => { spans.push([from, to]); });
      return spans;
    };

    await render(first);
    await collapse("Collapse subquery, lines 2–4");
    const nested = ranges();
    const activeView = view()!;
    const outer = foldable(activeView.state, 0, activeView.state.doc.line(1).to)!;
    await act(async () => activeView.dispatch({ effects: foldEffect.of(outer) }));
    const both = ranges();
    assert.equal(both.length, 2);
    const end = activeView.state.doc.line(5);
    const firstSelection = { anchor: end.to, head: end.from };
    await act(async () => activeView.dispatch({ selection: firstSelection }));
    activeView.scrollDOM.scrollTop = 22;
    activeView.scrollDOM.scrollLeft = 36;

    await render(second);
    assert.equal(view(), undefined);
    await collapse("Collapse BEGIN/END block, lines 1–5");
    const outerOnly = ranges();
    assert.equal(outerOnly.length, 1);
    const secondView = view()!;
    await act(async () => secondView.dispatch({ selection: { anchor: 1 } }));
    secondView.scrollDOM.scrollLeft = 15;
    await render(first);
    assert.deepEqual(ranges(), both);
    assert.equal(view()!.state.selection.main.anchor, firstSelection.anchor);
    assert.equal(view()!.state.selection.main.head, firstSelection.head);
    assert.equal(view()!.scrollDOM.scrollTop, 22);
    assert.equal(view()!.scrollDOM.scrollLeft, 36);
    await render(second);
    assert.deepEqual(ranges(), outerOnly);
    assert.equal(view()!.state.selection.main.head, 1);
    assert.equal(view()!.scrollDOM.scrollLeft, 15);

    await act(async () => root.render(null));
    await render(first, "");
    assert.equal(view(), undefined);
    await render(first, source.replaceAll("\n", "\r\n"));
    assert.deepEqual(ranges(), both);
    assert.equal(view()!.state.selection.main.anchor, firstSelection.anchor);
    assert.equal(view()!.state.selection.main.head, firstSelection.head);
    assert.equal(view()!.scrollDOM.scrollTop, 22);
    assert.equal(view()!.scrollDOM.scrollLeft, 36);
    await act(async () => view()!.dispatch({ effects: unfoldEffect.of(outer) }));
    assert.deepEqual(ranges(), nested);

    const expand = [...host.querySelectorAll("button")].find(item => item.textContent === "Expand all")!;
    await act(async () => expand.click());
    assert.equal(view(), undefined);
    await act(async () => root.render(null));
    await render(first);
    assert.equal(view(), undefined);
    await render(second);
    assert.deepEqual(ranges(), outerOnly);
  });
}

test("reopening a SQL file restores its folds even when the tab ID changes", async t => {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const source = "BEGIN\n  NULL;\nEND;";
  const render = (key: string, value: string) => act(async () =>
    root.render(<TestEditor value={value} historyKey={key} fileName="reopen.sql" onChange={() => {}} />),
  );
  const view = () => {
    const element = host.querySelector(".cm-editor");
    return element ? EditorView.findFromDOM(element as unknown as HTMLElement) : undefined;
  };
  await render("file-first", source);
  const collapse = host.querySelector('[aria-label="Collapse BEGIN/END block, lines 1–3"]') as InstanceType<typeof browser.HTMLButtonElement>;
  await act(async () => collapse.click());
  assert.equal(foldedRanges(view()!.state).size, 1);

  const edited = source.replace("NULL", "NULL /* saved */");
  const folded = view()!;
  const end = folded.state.doc.line(3).to;
  // Reopen the original from disk independently of the existing editor.
  await act(async () => root.render(null));
  await render("file-other", edited);
  assert.equal(view(), undefined);
  await render("file-reopened", source);
  assert.equal(foldedRanges(view()!.state).size, 1);
  assert.equal(view()!.state.doc.length, end);
});
