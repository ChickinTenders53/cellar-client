// SECURITY.md §7.5: the operator path is metadata-only by construction, not
// by convention. This is the second, independent mechanism alongside
// T-ADMIN-2's manifest/build checks — a package that never declares
// @pane/vault as a dependency could still reach it with a relative import
// that walks out of its own directory; `no-restricted-imports` forbids the
// import by name and by any path that resolves into packages/vault,
// regardless of whether a manifest entry exists.
//
// Each workspace package's eslint.config.mjs imports from here rather than
// declaring its own copy, so the four restricted packages and their rule
// stay in one place. Each package's own config file is what keeps ESLint's
// flat-config `files` globs (resolved relative to that config file's
// directory, i.e. the package) correct without a --config flag pointing
// across directories.
import tsParser from "@typescript-eslint/parser";

// A relative import reaching the vault need not spell "packages" again
// (e.g. from packages/db/src, "../../vault/src" already gets there), so the
// pattern matches on the "vault" path segment itself, not a "packages/"
// prefix. This is defense-in-depth: tests/vault-boundary.test.ts already
// enforces the resolved-path version of this repo-wide, with correct
// semantics for every relative-path shape; this rule only needs to catch
// the common case at edit time.
const vaultPatterns = [
  { group: ["**/vault/**", "**/vault"], message: "SECURITY.md §7.5: this package must not import the vault." },
];

export const languageOptions = {
  parser: tsParser,
  sourceType: "module",
  ecmaVersion: 2022,
};

export const noVault = {
  "no-restricted-imports": [
    "error",
    {
      paths: [{ name: "@pane/vault", message: "SECURITY.md §7.5: this package must not import the vault." }],
      patterns: vaultPatterns,
    },
  ],
};

export const noVaultOrPg = {
  "no-restricted-imports": [
    "error",
    {
      paths: [
        { name: "@pane/vault", message: "SECURITY.md §7.5: this package must not import the vault." },
        { name: "pg", message: "SECURITY.md §7.5: apps/web must not reach Postgres directly." },
        { name: "next/link", message: "CSP is per document: use a plain <a> so crossing to a data page is a real navigation (apps/web/README.md)." },
      ],
      patterns: vaultPatterns,
    },
  ],
  // router.push/replace/prefetch soft-navigate; same CSP problem as next/link. router.refresh() re-renders the same document and stays allowed.
  "no-restricted-syntax": [
    "error",
    {
      selector: 'CallExpression[callee.property.name=/^(push|replace|prefetch)$/][callee.object.name="router"]',
      message: "CSP is per document: use window.location.assign/replace so crossing to a data page is a real navigation (apps/web/README.md).",
    },
  ],
};

// PRI-131 (PRI-24 claim #10): apps/admin-api (PRI-157) is the operator entry and declares no vault
// dependency; this is its defence-in-depth boundary. Beyond the vault import ban it bans the
// two routes the text-based import walk in tests/vault-boundary.test.ts cannot
// see: `import(<non-literal>)` and `createRequire` / `require(...)`.
export const noVaultStrict = {
  "no-restricted-imports": [
    "error",
    {
      paths: [
        ...noVault["no-restricted-imports"][1].paths,
        { name: "module", message: "node:module exposes createRequire, which can reach the vault past the import walk." },
        { name: "node:module", message: "node:module exposes createRequire, which can reach the vault past the import walk." },
      ],
      patterns: vaultPatterns,
    },
  ],
  "no-eval": "error",
  "no-new-func": "error",
  "no-restricted-syntax": [
    "error",
    { selector: "ImportExpression[source.value=/^@pane\\/vault(\\/|$)|(^|\\/)vault(\\/|$)/]", message: "SECURITY.md §7.5: this package must not import the vault." },
    { selector: "Identifier[name='getBuiltinModule']", message: "getBuiltinModule reaches node:module/createRequire past the import walk." },
    { selector: "Literal[value='getBuiltinModule']", message: "getBuiltinModule reaches node:module/createRequire past the import walk." },
    { selector: "TemplateElement[value.cooked='getBuiltinModule']", message: "getBuiltinModule reaches node:module/createRequire past the import walk." },
    { selector: "ImportExpression:not([source.type='Literal'])", message: "Non-literal import() can reach the vault past the import walk." },
    { selector: "ImportSpecifier[imported.name='createRequire']", message: "createRequire can reach the vault past the import walk." },
    { selector: "CallExpression[callee.name='createRequire']", message: "createRequire can reach the vault past the import walk." },
    { selector: "CallExpression[callee.name='require']", message: "require() can reach the vault past the import walk." },
  ],
};

// T-SEAL-1 (user-key-design §2.6, PRI-670): the server can seal, never open. Defence in depth for
// tests/seal-boundary.test.ts, which enforces the same thing repo-wide, including over manifests and
// the lockfile. A plugin rule rather than another no-restricted-imports/no-restricted-syntax entry,
// so it composes with the vault rules above instead of overriding them in a flat config.
// Kept in step with OPEN_NAME in tests/seal-boundary.test.ts.
const OPEN_NAME = /\bcrypto_\w*?_(open|decrypt|pull)\w*/;
const UNSEAL = /^@pane\/unseal(\/|$)|(^|\/)unseal(\/|$|\.)/;

const noOpen = {
  meta: {
    type: "problem",
    schema: [{ type: "object", properties: { allowUseClient: { type: "boolean" } }, additionalProperties: false }],
    messages: {
      open: "T-SEAL-1: server code must not reference a libsodium open/decrypt function ({{name}}). Only @pane/unseal opens, on clients.",
      unseal: "T-SEAL-1: server code must not import @pane/unseal. Only client builds (and \"use client\" modules in apps/web) may.",
    },
  },
  create(context) {
    const allowUseClient = context.options[0]?.allowUseClient === true;
    const first = context.sourceCode.ast.body[0];
    if (allowUseClient && first?.type === "ExpressionStatement" && first.directive === "use client") return {};
    const source = (node) => {
      if (node.source?.type === "Literal" && typeof node.source.value === "string" && UNSEAL.test(node.source.value)) {
        context.report({ node, messageId: "unseal" });
      }
    };
    const name = (node, text) => {
      const m = typeof text === "string" ? text.match(OPEN_NAME) : null;
      if (m) context.report({ node, messageId: "open", data: { name: m[0] } });
    };
    return {
      ImportDeclaration: source,
      ExportNamedDeclaration: source,
      ExportAllDeclaration: source,
      ImportExpression: source,
      Identifier: (node) => name(node, node.name),
      Literal: (node) => name(node, node.value),
      TemplateElement: (node) => name(node, node.value.cooked),
    };
  },
};

/** Append to a server package's flat config. apps/web passes { allowUseClient: true }. */
export function sealBoundary(options = {}) {
  return {
    files: ["**/*.{ts,tsx,js,mjs,cjs}"],
    plugins: { "pane-seal": { rules: { "no-open": noOpen } } },
    rules: { "pane-seal/no-open": ["error", options] },
  };
}

// PRI-1771 (enclave memo section 8.2, Tier A): the ingest boundary. Everything that touches bank
// content or provider credentials goes through apps/api/src/ingest-boundary/. Outside it,
//   - `@pane/akoya` may be imported for types only,
//   - the K_dedup / K_id HMACs (`.dedupHmac(` / `.stableId(`) may not be called, and
//   - the provider-token envelope (`column: "refresh_token_enc"` in a vault call) may not be named.
// tests/ingest-boundary.test.ts asserts this rule exists, fails a fixture file outside the module,
// and pins the allowlist below, so growing it is a reviewed change.
//
// Paths are relative to apps/api. Each entry is a runtime `@pane/akoya` import that is neither
// content nor a credential, so it stays out of the four commands: config wiring at the process
// edge, the authorize URL and CSRF state, the notification path-token check, and the Consent API
// status read in notify-processor (the one credentialed call left outside; a W-later fold-in).
export const INGEST_BOUNDARY_DIR = "src/ingest-boundary/**";
export const AKOYA_RUNTIME_ALLOWLIST = [
  "src/index.ts",
  "src/worker/index.ts",
  "src/export/config.ts",
  "src/akoya/link-route.ts",
  "src/akoya/link-state.ts",
  "src/akoya/notify-route.ts",
  "src/worker/notify-processor.ts",
  "src/akoya/live/**",
];

const TYPES_ONLY_MESSAGE =
  "PRI-1771: only apps/api/src/ingest-boundary/ may import @pane/akoya at runtime (types are fine). Call the boundary's link / sync / refresh / revoke instead.";

export const ingestBoundaryRules = {
  "no-restricted-imports": [
    "error",
    {
      paths: [{ name: "@pane/akoya", message: TYPES_ONLY_MESSAGE, allowTypeImports: true }],
      patterns: [{ group: ["@pane/akoya/*"], message: TYPES_ONLY_MESSAGE, allowTypeImports: true }],
    },
  ],
  "no-restricted-syntax": [
    "error",
    {
      selector: "CallExpression[callee.property.name=/^(dedupHmac|stableId)$/]",
      message: "PRI-1771: the K_dedup / K_id HMACs are computed only inside apps/api/src/ingest-boundary/.",
    },
    {
      selector: "ImportExpression[source.value=/^@pane\\/akoya/]",
      message: TYPES_ONLY_MESSAGE,
    },
    {
      selector: "Property[key.name='column'][value.value='refresh_token_enc']",
      message: "PRI-1771: the provider-token envelope is opened and sealed only inside apps/api/src/ingest-boundary/.",
    },
  ],
};

/** Flat-config blocks for apps/api: the rule on production sources, off inside the boundary and on the allowlist. */
export function ingestBoundary(languageOptions) {
  return [
    {
      files: ["src/**/*.ts"],
      ignores: [INGEST_BOUNDARY_DIR, "src/**/*.test.ts", "src/**/test-support.ts", "src/**/*-test-support.ts", "src/worker/test-seed.ts"],
      languageOptions,
      rules: ingestBoundaryRules,
    },
    {
      // The allowlisted files keep the import, but still may not call the HMACs or name the token column.
      files: AKOYA_RUNTIME_ALLOWLIST,
      ignores: ["src/**/*.test.ts"],
      languageOptions,
      rules: { ...ingestBoundaryRules, "no-restricted-imports": "off" },
    },
  ];
}

// PRI-1772 (enclave memo section 8.2): the enclave program writes no logs and holds no vault. Production
// source in apps/enclave may not
//   - import the logger, the vault, the database or the HTTP-server packages (the enclave has no console,
//     no database, and its only keys come over the scope bridge until W3), or
//   - touch `console`, `process.stdout` or `process.stderr` (the only things that leave it are the fixed
//     error-code enum and the audit record, over the socket).
// tests/enclave-boundary.test.ts asserts this rule exists and fails a fixture.
export const ENCLAVE_QUIET_MESSAGE =
  "PRI-1772: apps/enclave writes no logs and imports no logger, vault or database. Output is the response schema over the socket.";
export const enclaveQuietRules = {
  "no-restricted-imports": [
    "error",
    {
      paths: ["@pane/log", "@pane/vault", "@pane/db", "pg", "bullmq", "ioredis"].map((name) => ({ name, message: ENCLAVE_QUIET_MESSAGE })),
      patterns: [{ group: ["@pane/log/*", "@pane/vault/*", "@pane/db/*"], message: ENCLAVE_QUIET_MESSAGE }],
    },
  ],
  "no-restricted-syntax": [
    "error",
    { selector: "MemberExpression[object.name='console']", message: ENCLAVE_QUIET_MESSAGE },
    { selector: "MemberExpression[object.object.name='process'][object.property.name=/^(stdout|stderr)$/]", message: ENCLAVE_QUIET_MESSAGE },
    { selector: "MemberExpression[object.name='process'][property.name=/^(stdout|stderr)$/]", message: ENCLAVE_QUIET_MESSAGE },
  ],
};

/** Flat-config block for apps/enclave: the quiet rules on production sources. */
export function enclaveQuiet(languageOptions) {
  return {
    files: ["src/**/*.ts"],
    ignores: ["src/**/*.test.ts"],
    languageOptions,
    rules: enclaveQuietRules,
  };
}
