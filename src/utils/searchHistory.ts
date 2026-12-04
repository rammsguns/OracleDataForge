const MAX_RECENT_SEARCHES = 10;
// Keep history for the lifetime of this app page, including when a tool is reopened.
const recentSearches = new Map<string, string[]>();
let nextListId = 0;

export function attachSearchHistory(input: HTMLInputElement, key: string) {
  const doc = input.ownerDocument;
  let list: HTMLDataListElement | undefined;
  let pending = "";
  let beforeDeletion = "";

  function showHistory() {
    if (!list) {
      list = doc.createElement("datalist");
      list.id = `recent-searches-${++nextListId}`;
      doc.body.append(list);
      input.setAttribute("list", list.id);
    }
    list.replaceChildren(...(recentSearches.get(key) ?? []).map(value => {
      const option = doc.createElement("option");
      option.value = value;
      return option;
    }));
  }

  function remember(query = pending) {
    pending = "";
    beforeDeletion = "";
    if (!query) return;
    const previous = recentSearches.get(key) ?? [];
    recentSearches.set(key, [query, ...previous.filter(value => value !== query)].slice(0, MAX_RECENT_SEARCHES));
  }

  function onBeforeInput(event: Event) {
    // Keep the full query from before the first deletion, even if it was already submitted.
    if ((event as InputEvent).inputType?.startsWith("delete") && input.value.trim()) {
      beforeDeletion ||= input.value;
    }
  }

  function onInput(event: Event) {
    if (input.value.trim()) {
      if (!(event as InputEvent).inputType?.startsWith("delete")) beforeDeletion = "";
      pending = input.value;
    } else {
      remember(beforeDeletion || pending);
      showHistory();
    }
  }

  function onBlur() {
    remember();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Enter" || event.isComposing) return;
    if (input.value.trim()) pending = input.value;
    remember();
    showHistory();
  }

  input.setAttribute("autocomplete", "off");
  input.addEventListener("focus", showHistory);
  input.addEventListener("beforeinput", onBeforeInput);
  input.addEventListener("input", onInput);
  input.addEventListener("blur", onBlur);
  input.addEventListener("keydown", onKeyDown);
  if (doc.activeElement === input) showHistory();

  return () => {
    remember();
    input.removeEventListener("focus", showHistory);
    input.removeEventListener("beforeinput", onBeforeInput);
    input.removeEventListener("input", onInput);
    input.removeEventListener("blur", onBlur);
    input.removeEventListener("keydown", onKeyDown);
    input.removeAttribute("list");
    list?.remove();
  };
}
