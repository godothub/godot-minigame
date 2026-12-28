"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const sdkPath = process.argv[2] || path.join(__dirname, "../assets/min-runtime/godot-sdk.js");
const patchPath =
	process.argv[3] ||
	path.join(__dirname, "../patches/fixes/4.7-ios-highperf-runtime/001-ios-highperf-wasm-and-gl-getsource.patch");

function extractAddedLines(patchText, fileMarker, startToken, endToken) {
	const fileIdx = patchText.indexOf(`diff --git a/${fileMarker} b/${fileMarker}`);
	assert.ok(fileIdx >= 0, `Patch must contain ${fileMarker}`);
	const nextFileIdx = patchText.indexOf("\ndiff --git ", fileIdx + 1);
	const section = nextFileIdx >= 0 ? patchText.slice(fileIdx, nextFileIdx) : patchText.slice(fileIdx);
	const lines = section
		.split("\n")
		.filter((line) => (line.startsWith("+") && !line.startsWith("+++")) || line.startsWith(" "))
		.map((line) => line.slice(1))
		.join("\n");
	const startIdx = lines.indexOf(startToken);
	assert.ok(startIdx >= 0, `Extracted ${fileMarker} snippet must contain ${startToken}`);
	const endIdx = endToken ? lines.indexOf(endToken, startIdx) : lines.length;
	assert.ok(endIdx > startIdx, `Extracted ${fileMarker} snippet must contain ${endToken}`);
	return lines.slice(startIdx, endIdx);
}

async function testSdkLocalFetchAndReadOnlyWebAssembly() {
	const calls = [];
	const fakeWxWasm = { instantiate() {} };
	const gameGlobal = { WXWebAssembly: fakeWxWasm };
	const fakeBuffer = new Uint8Array([1, 2, 3, 4]).buffer;

	const root = {
		GameGlobal: gameGlobal,
		console,
		wx: {
			getFileSystemManager() {
				return {
					readFile({ filePath, success, fail }) {
						calls.push(filePath);
						if (filePath.startsWith("/")) {
							fail({ errMsg: "readFile:fail no such file or directory" });
						} else if (filePath === "subpackages/game/demo-pck.bin") {
							success({ data: fakeBuffer });
						} else {
							fail({ errMsg: "readFile:fail missing" });
						}
					},
				};
			},
		},
	};
	Object.defineProperty(root, "WebAssembly", {
		value: { original: true },
		writable: false,
		configurable: false,
	});
	root.window = root;

	const context = vm.createContext(root);
	vm.runInContext(fs.readFileSync(sdkPath, "utf8"), context);

	// Read-only root.WebAssembly must not abort SDK initialization; writable GameGlobal properties still update.
	assert.strictEqual(root.WebAssembly.original, true);
	assert.strictEqual(gameGlobal.WebAssembly, fakeWxWasm);
	assert.strictEqual(gameGlobal.CCWebAssembly, fakeWxWasm);

	const data = await root.fsUtils.localFetch("/subpackages/game/demo-pck.bin");
	assert.strictEqual(data, fakeBuffer);
	assert.deepStrictEqual(calls, ["/subpackages/game/demo-pck.bin", "subpackages/game/demo-pck.bin"]);

	await assert.rejects(
		() => root.fsUtils.localFetch("/subpackages/game/missing.bin"),
		/readFile:fail missing/
	);
}

async function testPatchWasmPriorityAndFallback() {
	const patchText = fs.readFileSync(patchPath, "utf8");
	assert.ok(patchText.includes("const wxWasm = "), "Patch must prefer WXWebAssembly");
	assert.ok(patchText.includes("response ? response.data : undefined"), "Patch must guard response.data");

	const instantiateSnippet = extractAddedLines(
		patchText,
		"platform/web/js/engine/config.js",
		"const wxWasm =",
		"} else {"
	) + "}";

	// Case 1: Both WebAssembly.instantiateStreaming and GameGlobal.WXWebAssembly.instantiate exist (iOS HighPerf+).
	const wxCalls = [];
	let streamingCalls = 0;
	let receivedResult = null;
	const fakeInstance = { id: "inst" };
	const fakeModule = { id: "mod" };
	const donePromise = new Promise((resolve) => {
		const ctx = vm.createContext({
			loadPath: "/engine/godot",
			imports: { env: {} },
			r: { dummy: true },
			done(res) {
				receivedResult = res;
				resolve();
			},
			WebAssembly: {
				instantiateStreaming() {
					streamingCalls++;
					return Promise.reject(new Error("must not call instantiateStreaming"));
				},
				instantiate() {
					return Promise.reject(new Error("must not call standard WebAssembly.instantiate"));
				},
			},
			GameGlobal: {
				WXWebAssembly: {
					instantiate(p) {
						wxCalls.push(p);
						if (p.startsWith("/")) {
							return Promise.reject(new Error("leading slash failed"));
						}
						return Promise.resolve({ instance: fakeInstance, module: fakeModule });
					},
				},
			},
			Promise,
		});
		vm.runInContext(instantiateSnippet, ctx);
	});
	await donePromise;
	assert.strictEqual(streamingCalls, 0);
	assert.deepStrictEqual(wxCalls, ["/engine/godot.wasm.br", "engine/godot.wasm.br"]);
	assert.strictEqual(receivedResult.instance, fakeInstance);
	assert.strictEqual(receivedResult.module, fakeModule);
}

function testPatchGlGetSourceWithoutUtf8Decoder() {
	const patchText = fs.readFileSync(patchPath, "utf8");
	const fnSnippet = extractAddedLines(
		patchText,
		"platform/web/js/patches/patch_em_gl.js",
		"function wxGLXPatchGetSource()",
		"// This file is appended"
	);

	// Memory layout: string bytes starting at offset 64.
	const mem = new Uint8Array(256);
	const view = new DataView(mem.buffer);
	const encoder = Buffer;
	const s1 = encoder.from("hello!", "utf8");
	const s2 = encoder.from("world\0IGNORED", "utf8");
	const s3 = encoder.from("EMPTY_SKIP", "utf8");
	mem.set(s1, 64);
	mem.set(s2, 80);
	mem.set(s3, 112);

	// string pointers array at offset 0 (3 entries).
	view.setUint32(0, 64, true);
	view.setUint32(4, 80, true);
	view.setUint32(8, 112, true);

	// lengths array at offset 32 (positive, -1 signed null-terminated, 0 empty).
	view.setInt32(32, 5, true);
	view.setInt32(36, -1, true);
	view.setInt32(40, 0, true);

	const glObj = {};
	const ctx = vm.createContext({
		GL: glObj,
		HEAPU32: new Uint32Array(mem.buffer),
		HEAP32: new Int32Array(mem.buffer),
		UTF8Decoder: undefined, // Explicitly absent to verify no TextDecoder dependency.
		UTF8ToString(ptr, len) {
			if (typeof len === "number") {
				return Buffer.from(mem.subarray(ptr, ptr + len)).toString("utf8");
			}
			let end = ptr;
			while (end < mem.length && mem[end] !== 0) {
				end++;
			}
			return Buffer.from(mem.subarray(ptr, end)).toString("utf8");
		},
	});
	vm.runInContext(`${fnSnippet}\nwxGLXPatchGetSource();`, ctx);

	assert.strictEqual(typeof glObj.getSource, "function");
	assert.strictEqual(glObj.getSource(1, 3, 0, 32), "helloworld");
	assert.strictEqual(glObj.getSource(1, 1, 4, 0), "world");
}

(async function main() {
	await testSdkLocalFetchAndReadOnlyWebAssembly();
	await testPatchWasmPriorityAndFallback();
	testPatchGlGetSourceWithoutUtf8Decoder();
	console.log("iOS HighPerf+ runtime compatibility tests passed");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});
