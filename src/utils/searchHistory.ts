const MAX_RECENT_SEARCHES = 10;
// Keep history for the lifetime of this app page, including when a tool is reopened.
const recentSearches = new Map<string, string[]>();
let nextListId = 0;

export function attachSearchHistory(input: HTMLInputElement, key: string) {
  const doc = input.ownerDocument;
  let list: HTMLDataListElement | undefined;
  let pending = "";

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

  function remember() {
    if (!pending) return;
    const previous = recentSearches.get(key) ?? [];
    recentSearches.set(key, [pending, ...previous.filter(query => query !== pending)].slice(0, MAX_RECENT_SEARCHES));
    pending = "";
  }

  function onInput() {
    if (input.value.trim()) {
      pending = input.value;
    } else {
      remember();
      showHistory();
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Enter" || event.isComposing) return;
    if (input.value.trim()) pending = input.value;
    remember();
    showHistory();
  }

  input.setAttribute("autocomplete", "off");
  input.addEventListener("focus", showHistory);
  input.addEventListener("input", onInput);
  input.addEventListener("blur", remember);
  input.addEventListener("keydown", onKeyDown);
  if (doc.activeElement === input) showHistory();

  return () => {
    remember();
    input.removeEventListener("focus", showHistory);
    input.removeEventListener("input", onInput);
    input.removeEventListener("blur", remember);
    input.removeEventListener("keydown", onKeyDown);
    input.removeAttribute("list");
    list?.remove();
  };
}
