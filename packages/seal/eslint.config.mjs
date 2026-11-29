import { languageOptions, sealBoundary } from "../../eslint.shared.mjs";

export default [
  { ignores: ["dist/**"] },
  { files: ["**/*.{ts,tsx}"], languageOptions },
  // T-SEAL-1: server code seals, never opens (tests/seal-boundary.test.ts).
  sealBoundary(),
];
