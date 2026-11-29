import { languageOptions } from "../../eslint.shared.mjs";

export default [
  { ignores: ["dist/**"] },
  { files: ["**/*.{ts,tsx}"], languageOptions },
];
