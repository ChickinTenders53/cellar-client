"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { deleteCategoryAndOverrides } from "@/lib/records/user-actions";
import { inApplyOrder, nextPriority, reorder, upsertCategories, validCategory, writeReorder, NAME_MAX, PATTERN_MAX } from "@/lib/records/category-writes";
import type { Category, Override } from "@/lib/records/models";
import type { FetchLike } from "@/lib/records/sealed-api";
import { needsReload, writeErrorKind, writeErrorMessage, writeMessage } from "@/lib/records/write-messages";
import type { SealTarget } from "@/lib/records/write-api";

const fetchSame: FetchLike = (input, init) => fetch(input, init);

interface Props {
  categories: readonly Category[];
  overrides: readonly Override[];
  target: SealTarget;
  /** A re-read is in flight; the list may not show the last write yet, so every control waits. */
  refreshing: boolean;
  /** Called after a write, or a refusal that means the list is out of date; the parent re-reads. */
  onChanged: () => void;
}

const empty = { name: "", pattern: "", caseSensitive: false };

/**
 * The user's category rules: a name, a text pattern and a case flag, sealed in this browser before they are
 * sent. A rule is matched here against opened transactions; the server never learns a name, a pattern or
 * which transaction a rule matched. Higher in the list wins.
 */
export function CategoryEditor({ categories, overrides, target, refreshing, onChanged }: Props) {
  const [form, setForm] = useState(empty);
  const [editing, setEditing] = useState<Category | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  // A row that opened but has no name or pattern cannot be matched or edited; it is left out of the list.
  const rules = categories.filter((c) => c.name !== null && c.pattern !== null);
  const usable = inApplyOrder(rules);
  const valid = validCategory(form) !== null;
  const wait = busy || refreshing;

  async function run(action: () => Promise<string | void>) {
    setBusy(true);
    setMessage(null);
    try {
      const done = await action();
      setMessage(done ? { kind: "ok", text: done } : null);
      onChanged();
    } catch (e) {
      setMessage({ kind: "error", text: writeErrorMessage(e) });
      if (needsReload(writeErrorKind(e))) onChanged();
    } finally {
      setBusy(false);
    }
  }

  const save = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!valid) return setMessage({ kind: "error", text: writeMessage("invalid") });
    return run(async () => {
      if (editing) {
        await upsertCategories(fetchSame, target, [{ id: editing.id, input: form, priority: editing.priority ?? 0, ifSeq: editing.seq }]);
      } else {
        await upsertCategories(fetchSame, target, [{ id: crypto.randomUUID(), input: form, priority: nextPriority(categories), ifSeq: null }]);
      }
      setForm(empty);
      setEditing(null);
      return editing ? "Category saved." : "Category added.";
    });
  };

  const move = (id: string, direction: "up" | "down") =>
    run(async () => {
      const changes = reorder(rules, id, direction);
      if (changes.length === 0) return;
      await writeReorder(fetchSame, target, changes);
    });

  const remove = (id: string) =>
    run(async () => {
      setConfirming(null);
      const { cleanedUp } = await deleteCategoryAndOverrides(fetchSame, id, overrides);
      return cleanedUp ? "Category deleted." : "Category deleted. Some transactions you had set to it will show their rule category instead.";
    });

  return (
    <section aria-labelledby="categories-heading" className="mt-6 rounded-lg border border-border p-4" data-testid="category-editor">
      <h2 id="categories-heading" className="text-lg font-semibold">Categories</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        A rule gives a category to every transaction whose merchant or description contains its text. The rule is saved encrypted and applied in this browser. The first rule in the list that matches wins.
      </p>

      <form className="mt-4 grid gap-3 sm:grid-cols-4" onSubmit={save} aria-label={editing ? "Edit category" : "Add a category"}>
        <div>
          <Label htmlFor="cat-name">Category name</Label>
          <Input id="cat-name" value={form.name} maxLength={NAME_MAX} autoComplete="off" onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="cat-pattern">Text to match</Label>
          <Input id="cat-pattern" value={form.pattern} maxLength={PATTERN_MAX} autoComplete="off" onChange={(e) => setForm({ ...form, pattern: e.target.value })} />
        </div>
        <div className="flex items-end gap-2">
          <input id="cat-case" type="checkbox" className="mb-3 size-4" checked={form.caseSensitive} onChange={(e) => setForm({ ...form, caseSensitive: e.target.checked })} />
          <Label htmlFor="cat-case" className="mb-2.5">Match case</Label>
        </div>
        <div className="flex gap-2 sm:col-span-4">
          <Button type="submit" disabled={wait}>{editing ? "Save category" : "Add category"}</Button>
          {editing && (
            <Button type="button" variant="outline" disabled={wait} onClick={() => { setEditing(null); setForm(empty); }}>
              Cancel
            </Button>
          )}
        </div>
      </form>

      {message && (
        <p role={message.kind === "error" ? "alert" : "status"} className={`mt-3 text-sm ${message.kind === "error" ? "text-destructive" : "text-muted-foreground"}`} data-testid="category-message">
          {message.text}
        </p>
      )}

      {usable.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground" data-testid="no-categories">
          No categories yet. Add one above, or set a category on a single transaction below.
        </p>
      ) : (
        <ol className="mt-4 divide-y divide-border rounded-lg border border-border" aria-label="Categories, highest priority first" data-testid="category-list">
          {usable.map((c, i) => (
            <li key={c.id} className="flex flex-wrap items-center gap-3 px-4 py-2 text-sm" data-testid="category-row">
              <span className="font-medium">{c.name}</span>
              <span className="text-muted-foreground">contains &ldquo;{c.pattern ?? ""}&rdquo;{c.caseSensitive ? " (match case)" : ""}</span>
              <span className="ml-auto flex gap-1">
                <Button type="button" size="sm" variant="ghost" disabled={wait || i === 0} aria-label={`Move ${c.name} up`} onClick={() => move(c.id, "up")}>Up</Button>
                <Button type="button" size="sm" variant="ghost" disabled={wait || i === usable.length - 1} aria-label={`Move ${c.name} down`} onClick={() => move(c.id, "down")}>Down</Button>
                <Button type="button" size="sm" variant="ghost" disabled={wait} aria-label={`Edit ${c.name}`} onClick={() => { setEditing(c); setForm({ name: c.name ?? "", pattern: c.pattern ?? "", caseSensitive: c.caseSensitive }); }}>Edit</Button>
                {confirming === c.id ? (
                  <>
                    <Button type="button" size="sm" variant="outline" disabled={wait} aria-label={`Confirm delete ${c.name}`} onClick={() => remove(c.id)}>Confirm delete</Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(null)}>Keep</Button>
                  </>
                ) : (
                  <Button type="button" size="sm" variant="ghost" disabled={wait} aria-label={`Delete ${c.name}`} onClick={() => setConfirming(c.id)}>Delete</Button>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
