'use strict';

// Minimal Node prelude for the multi-profile harness. The harness
// itself is pure Node, but the verifier loads this file with
// `--require` so we provide a stable browser-like `window` shim in
// case future helper imports probe it.

if (globalThis.window == null) {
  globalThis.window = globalThis;
}

if (globalThis.window.SignalContext == null) {
  globalThis.window.SignalContext = {
    getPath() {
      return process.cwd();
    },
  };
}
