"use client";

import { useEffect, useRef, useState } from "react";
import { groupHeading, groupState, toggleAccount, toggleGroup, type PickerGroup } from "@pane/excel-addin";

/** Nested account picker (PRI-641): a tri-state checkbox per connection, its accounts indented underneath. */
export function AccountPicker({ groups, selected, onChange }: { groups: PickerGroup[]; selected: Set<string>; onChange: (next: Set<string>) => void }) {
  return (
    <fieldset className="space-y-2">
      <legend className="font-medium">Accounts</legend>
      {groups.map((g) => (
        <Group key={g.connectionId} group={g} selected={selected} onChange={onChange} />
      ))}
    </fieldset>
  );
}

function Group({ group, selected, onChange }: { group: PickerGroup; selected: Set<string>; onChange: (next: Set<string>) => void }) {
  const [open, setOpen] = useState(true);
  const box = useRef<HTMLInputElement>(null);
  const state = groupState(group, selected);
  const listId = `group-${group.connectionId}`;
  useEffect(() => {
    if (box.current) box.current.indeterminate = state === "mixed";
  }, [state]);
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <button type="button" aria-expanded={open} aria-controls={listId} aria-label={`${open ? "Collapse" : "Expand"} ${group.institution}`} onClick={() => setOpen(!open)} className="flex size-6 items-center justify-center rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
          <span aria-hidden="true" className={open ? "rotate-90 transition-transform" : "transition-transform"}>▸</span>
        </button>
        <input ref={box} id={`${listId}-all`} type="checkbox" className="size-4" checked={state === "all"} aria-checked={state === "mixed" ? "mixed" : state === "all"} onChange={() => onChange(toggleGroup(group, selected))} />
        <label htmlFor={`${listId}-all`} className="font-medium leading-snug">{groupHeading(group, selected)}</label>
      </div>
      <div id={listId} role="group" aria-label={group.institution} hidden={!open} className="ml-8 space-y-1">
        {group.accounts.map((a) => (
          <div key={a.id} className="flex items-center gap-2">
            <input id={`acct-${a.id}`} type="checkbox" className="size-4" checked={selected.has(a.id)} onChange={() => onChange(toggleAccount(a.id, selected))} />
            <label htmlFor={`acct-${a.id}`} className="font-normal leading-snug">{a.label}</label>
          </div>
        ))}
      </div>
    </div>
  );
}
