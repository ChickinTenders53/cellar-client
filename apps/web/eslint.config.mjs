import { languageOptions, noVaultOrPg, sealBoundary } from "../../eslint.shared.mjs";

export default [
  { ignores: ["dist/**", ".next/**"] },
  { files: ["**/*.{ts,tsx}"], languageOptions, rules: noVaultOrPg },
  // T-SEAL-1: only "use client" modules may open sealed records (tests/seal-boundary.test.ts).
  sealBoundary({ allowUseClient: true }),
];
