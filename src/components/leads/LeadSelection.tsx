"use client";

import * as Checkbox from "@/components/alignui/checkbox";
import * as Table from "@/components/alignui/table";
import { stop } from "./LeadCells";

export type LeadSelection = {
  selected: ReadonlySet<string>;
  disabled: boolean;
  toggle: (ids: string[], checked: boolean) => void;
};

export function SelectPage({ ids, selection }: { ids: string[]; selection: LeadSelection }) {
  const count = ids.filter((id) => selection.selected.has(id)).length;
  return <Table.Head scope="col" className="w-11 pl-4">
    <Checkbox.Root aria-label="Select all records on this page" disabled={selection.disabled || ids.length === 0}
      checked={count > 0 && (count === ids.length || "indeterminate")}
      onCheckedChange={(checked) => selection.toggle(ids, checked === true)} />
  </Table.Head>;
}

export function SelectLead({ id, name, selection }: { id: string; name: string; selection: LeadSelection }) {
  return <Table.Cell className="pl-4" onClick={stop} onKeyDown={stop}>
    <Checkbox.Root aria-label={`Select ${name}`} checked={selection.selected.has(id)} disabled={selection.disabled}
      onCheckedChange={(checked) => selection.toggle([id], checked === true)} />
  </Table.Cell>;
}
