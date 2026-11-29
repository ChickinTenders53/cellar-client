// Synthetic spreadsheet token for the E2E suite. Built at runtime so no
// full-shape token literal ever sits in source (the secret scan must keep
// flagging one).
export const STUB_TOKEN = "pane_sst_" + "x".repeat(43);
