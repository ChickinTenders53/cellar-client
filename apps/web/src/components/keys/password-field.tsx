"use client";

import { useId } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** The re-authentication field the key routes ask for (a fresh password, key-model spec §2.1). Paste and password managers work. */
export function PasswordField({ value, onChange, label = "Confirm with your Cellar password", error }: { value: string; onChange: (v: string) => void; label?: string; error?: string | null }) {
  const id = useId();
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="password"
        autoComplete="current-password"
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-err` : undefined}
        className="mt-1 max-w-sm"
      />
      {error && (
        <p id={`${id}-err`} role="alert" className="mt-1 text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
