import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";

const browser = new Window({ url: "http://localhost" });
for (const name of ["window", "document", "navigator", "HTMLElement", "MutationObserver", "ResizeObserver", "Event", "MouseEvent", "KeyboardEvent", "localStorage"] as const) {
  Object.defineProperty(globalThis, name, { value: name === "window" ? browser : browser[name], configurable: true });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
const { createRoot } = await import("react-dom/client");
const { EditorSelection } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { StudioSnapshot, useStudio } = await import("../state/store");
const { default: TextEditor } = await import("./TextEditor");
after(async () => { await browser.happyDOM.close(); });

test("text editor formats JSON, tracks unsaved edits through undo, and handles selected lines", async t => {
  const dirty: boolean[] = [];
  const store = {
    setTabDirty: (_id: string, value: boolean) => dirty.push(value),
  } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  const source = '{"value":90071992547409939}';
  await act(async () => root.render(
    <StudioSnapshot value={store}><TextEditor tab={{ id: "test", title: "data.json", kind: "text", payload: source }} active={false} /></StudioSnapshot>,
  ));
  const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as unknown as HTMLElement);
  assert.ok(view);
  const button = (label: string) => {
    const control = [...host.querySelectorAll("button")].find(candidate =>
      candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label,
    );
    assert.ok(control);
    return control;
  };
  await act(async () => button("Pretty JSON").click());
  assert.equal(view.state.doc.toString(), '{\n  "value": 90071992547409939\n}');
  assert.equal(dirty.at(-1), true);
  await act(async () => button("Undo").click());
  assert.equal(view.state.doc.toString(), source);
  assert.equal(dirty.at(-1), false);

  await act(async () => view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: "a=1\nname=2\noutside=3" },
    selection: EditorSelection.single(0, 11),
  }));
  await act(async () => button("Align").click());
  assert.equal(view.state.doc.toString(), "a    =1\nname =2\noutside=3");
  await act(async () => button("Column selection").click());
  assert.equal(button("Column selection").getAttribute("aria-pressed"), "true");
  await act(async () => button("Pretty JSON").click());
  assert.equal(view.state.doc.toString(), "a    =1\nname =2\noutside=3");
  assert.ok(host.querySelector('[role="status"]')?.textContent);
});

test("only the active text tab handles save shortcuts from outside the editor", async t => {
  const downloads: string[] = [];
  t.mock.method(browser.HTMLAnchorElement.prototype, "click", function (this: InstanceType<typeof browser.HTMLAnchorElement>) {
    downloads.push(this.download);
  });
  const store = { setTabDirty: () => {}, toast: () => {} } as unknown as ReturnType<typeof useStudio>;
  const host = browser.document.createElement("div");
  const outside = browser.document.createElement("button");
  browser.document.body.append(host, outside);
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); outside.remove(); });
  const render = (activeId: string) => act(async () => root.render(
    <StudioSnapshot value={store}>
      <TextEditor tab={{ id: "first", title: "First", kind: "text" }} active={activeId === "first"} />
      <TextEditor tab={{ id: "second", title: "Second", kind: "text" }} active={activeId === "second"} />
    </StudioSnapshot>,
  ));
  const shortcut = async (modifier: "ctrlKey" | "metaKey") => {
    outside.focus();
    const event = new browser.KeyboardEvent("keydown", { key: "s", [modifier]: true, bubbles: true, cancelable: true });
    await act(async () => { outside.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  await render("first");
  assert.equal(await shortcut("ctrlKey"), true);
  await render("second");
  assert.equal(await shortcut("metaKey"), true);
  await render("worksheet");
  assert.equal(await shortcut("ctrlKey"), false);
  assert.deepEqual(downloads, ["First.txt", "Second.txt"]);
});
