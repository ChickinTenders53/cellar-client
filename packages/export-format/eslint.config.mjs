import { languageOptions, sealBoundary } from "../../eslint.shared.mjs";

// SECURITY.md §20.2: the serializers are pure and write-only. No @pane/vault
// and no @pane/db (T-EXPORT-3), and no driver either.
const message = "SECURITY.md §20.2: @pane/export-format must not depend on the vault, the database or a driver.";

export default [
  { ignores: ["dist/**"] },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: ["@pane/vault", "@pane/db", "pg", "ioredis"].map((name) => ({ name, message })),
          patterns: [{ group: ["**/vault/**", "**/vault", "**/db/**", "**/db"], message }],
        },
      ],
    },
  },
  // T-SEAL-1: server code seals, never opens (tests/seal-boundary.test.ts).
  sealBoundary(),
];
