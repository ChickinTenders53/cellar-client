"use client";

import { Button } from "@/components/ui/button";

// Shows nothing from the error itself: messages can carry request details.
export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <section role="alert">
      <h1 className="text-2xl font-semibold tracking-tight">Something went wrong</h1>
      <p className="mt-2 text-sm text-muted-foreground">We couldn&apos;t show this page. Nothing was changed.</p>
      <Button className="mt-4" onClick={reset}>
        Try again
      </Button>
    </section>
  );
}
