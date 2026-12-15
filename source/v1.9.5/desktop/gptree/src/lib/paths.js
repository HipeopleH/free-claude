// Where mutable files live. The app code can ship read-only (bundled into
// another app's install folder), so state can be redirected with GP_STATE_DIR.
// Code and config.json still resolve from the app root.

import { resolve } from "node:path";

export function stateRoot(root) {
  const override = process.env.GP_STATE_DIR;
  return override && override.trim() ? resolve(override.trim()) : root;
}
