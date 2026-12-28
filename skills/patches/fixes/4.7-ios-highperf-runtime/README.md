# Godot 4.7 iOS High-Performance+ Runtime Fixes

This incremental patch targets the adapted `citizenll/godot` 4.7 branch at
`df3cdd9bc9941a20cb5575d781cde6f937637bcb` (used with template
`minigame4.7.0.8.tpz`). Do not apply it to the version-locked 4.6 bundle or
to unmodified upstream Godot.

## Issues Addressed

1. **`WebAssembly.instantiateStreaming` preempts `WXWebAssembly.instantiate`**
   (`platform/web/js/engine/config.js`, `platform/web/js/engine/engine.js`):
   Under WeChat iOS High-Performance+ mode (standalone WebKit process with JIT),
   standard `WebAssembly.instantiateStreaming` is exposed alongside
   `WXWebAssembly.instantiate`. Checking `instantiateStreaming` first bypasses
   `WXWebAssembly.instantiate` for local `.wasm.br` subpackage files and stalls
   startup. Also, `Engine.load()` preloaded `.wasm.br` into the JS heap even when
   `WXWebAssembly` handles loading directly, and `doInit()` assumed `response.data`
   is always present.
   - Check `WXWebAssembly` / `GameGlobal.WXWebAssembly` with `.instantiate` first.
   - Skip `preloader.loadPromise(\`${loadPath}.wasm.br\`)` when `WXWebAssembly.instantiate`
     is available, and guard `response ? response.data : undefined`.
   - Retry `wxWasm.instantiate` once with leading slashes stripped if the initial
     path fails.

2. **`GL.getSource` depends on `UTF8Decoder` and reads `GLint` lengths unsigned**
   (`platform/web/js/patches/patch_em_gl.js`):
   When falling back to standard `webgl2` (with `WXGLX` disabled), the overridden
   `GL.getSource` was only installed in `addOnPostRun`, read OpenGL signed
   `GLint` lengths with `HEAPU32` (turning `-1` null-terminated lengths into
   huge unsigned values), and depended on `UTF8Decoder.decode` (which may be
   absent in WeChat Mini Game environments).
   - Extract an idempotent `wxGLXPatchGetSource()` helper.
   - Read lengths with signed `HEAP32` and decode using Emscripten's built-in
     `UTF8ToString(ptr, len)` / `UTF8ToString(ptr)`.
   - Invoke `wxGLXPatchGetSource()` immediately after `installWXGLXPatches()` and
     keep `addOnPostRun(wxGLXPatchGetSource)`.

## Companion SDK Fix

In `skills/assets/min-runtime/godot-sdk.js`, `fsUtils.localFetch()` now retries
`wx.getFileSystemManager().readFile` once with leading slashes stripped when a
leading-slash subpackage path fails on iOS, and global `WebAssembly` assignment
is guarded with `try / catch` for read-only host properties.

## Apply And Test

From the adapted `citizenll/godot` 4.7 checkout:

```sh
git apply --check <patch>/001-ios-highperf-wasm-and-gl-getsource.patch
git apply <patch>/001-ios-highperf-wasm-and-gl-getsource.patch
```

From this repository root:

```sh
node skills/tests/test_min_runtime_loader.js
node skills/tests/test_godot_process_commit_frame.js
node skills/tests/test_ios_highperf_runtime.js
```

Validated on an iPhone 13 (`iPhone14,5`, WeChat `8.0.75`, base library `3.17.6`)
with `iOSHighPerformance` and `iOSHighPerformance+` enabled (via equivalent
post-export runtime patch on `minigame4.7.0.8.tpz`).
