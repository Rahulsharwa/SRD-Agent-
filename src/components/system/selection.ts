/**
 * A list selection that scales past one page: either explicit ids, or
 * "every row matching the current filter" minus exceptions. The server
 * resolves the second form itself (e.g. POST …/leads/bulk with
 * `{ all: true, except, filter }`), so selecting 5,000 rows sends no ids.
 * Pure and import-free; useSelection wraps it in React state.
 */
export type Selection = { all: false; ids: ReadonlySet<string> } | { all: true; except: ReadonlySet<string> };
export type SelectionPayload = { ids: string[] } | { all: true; except: string[] };

export const emptySelection: Selection = { all: false, ids: new Set() };

export function isSelected(selection: Selection, id: string) {
  return selection.all ? !selection.except.has(id) : selection.ids.has(id);
}

export function toggle(selection: Selection, id: string, checked = !isSelected(selection, id)): Selection {
  const set = new Set(selection.all ? selection.except : selection.ids);
  // In "all" mode the set holds exceptions, so checking removes one.
  if (checked !== selection.all) set.add(id); else set.delete(id);
  return selection.all ? { all: true, except: set } : { all: false, ids: set };
}

export function setMany(selection: Selection, ids: readonly string[], checked: boolean): Selection {
  return ids.reduce((current, id) => toggle(current, id, checked), selection);
}

export function selectAllMatching(): Selection {
  return { all: true, except: new Set() };
}

export function selectedCount(selection: Selection, total: number) {
  return selection.all ? Math.max(0, total - selection.except.size) : selection.ids.size;
}

/** The header checkbox: every row of this page selected, some, or none. */
export function pageState(selection: Selection, pageIds: readonly string[]): "all" | "some" | "none" {
  const picked = pageIds.filter((id) => isSelected(selection, id)).length;
  return picked === 0 ? "none" : picked === pageIds.length ? "all" : "some";
}

export function toPayload(selection: Selection): SelectionPayload {
  return selection.all ? { all: true, except: [...selection.except] } : { ids: [...selection.ids] };
}
