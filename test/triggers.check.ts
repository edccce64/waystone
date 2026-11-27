/**
 * Checks for the project-trigger and durable-write features (2026-11-28).
 *
 * Run with: npx tsx test/triggers.check.ts
 *
 * The bun unit suite covers the same functions; this file exists so the
 * features can be verified without bun installed.
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "waystone-triggers-"));
const memoryDir = path.join(tmpRoot, "memory");

process.env.PI_MEMORY_DIR = memoryDir;

for (const dir of ["daily", "recovery", "wiki", "topics", "transcripts", ".audit"]) {
	fs.mkdirSync(path.join(memoryDir, dir), { recursive: true });
}

const mod = await import("../index.ts");
const {
	_setBaseDir,
	formatProjectMemoryBlock,
	matchProjectTriggers,
	parseProjectTriggers,
	readProjectMemory,
	stampReuseCondition,
	validateDurableWrite,
} = mod as typeof import("../index.ts");

_setBaseDir(memoryDir);

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
	try {
		await fn();
		passed++;
		console.log(`ok  - ${name}`);
	} catch (error) {
		console.error(`FAIL - ${name}`);
		console.error(error);
		process.exitCode = 1;
	}
}

// --- trigger parsing ------------------------------------------------------

await check("projects.json is parsed into trigger entries", () => {
	const triggers = parseProjectTriggers(
		JSON.stringify({
			projects: [
				{ name: "Demo", keywords: ["Demo", "demo"], files: ["C:/mem/demo.md"] },
				{ name: "NoKeywords", files: ["x.md"] },
			],
		}),
	);
	assert.equal(triggers.length, 1);
	assert.equal(triggers[0].name, "Demo");
	assert.deepEqual(triggers[0].keywords, ["Demo", "demo"]);
});

await check("a malformed trigger file yields no triggers", () => {
	assert.deepEqual(parseProjectTriggers("{not json"), []);
	assert.deepEqual(parseProjectTriggers("{}"), []);
});

await check("keywords match case-insensitively anywhere in the prompt", () => {
	const triggers = parseProjectTriggers(
		JSON.stringify({ projects: [{ name: "Demo", keywords: ["Demo", "LANTERN"], files: [] }] }),
	);
	assert.equal(matchProjectTriggers("继续Demo的开发", triggers).length, 1);
	assert.equal(matchProjectTriggers("继续 LANTERN 的开发", triggers).length, 1);
	assert.equal(matchProjectTriggers("做点别的", triggers).length, 0);
});

// --- project memory reading ----------------------------------------------

await check("project memory files are read, missing files skipped, length capped", () => {
	const file = path.join(tmpRoot, "project.md");
	fs.writeFileSync(file, "# Project\n\nsome facts", "utf-8");
	const trigger = { name: "P", keywords: ["p"], files: [file, path.join(tmpRoot, "missing.md")] };
	const body = readProjectMemory(trigger);
	assert.ok(body.includes("some facts"));
	assert.ok(body.includes(file));
	assert.ok(!body.includes("missing.md"));
	assert.ok(readProjectMemory(trigger, 10).length < 120);
});

await check("the injected block names the project and marks its origin", () => {
	const file = path.join(tmpRoot, "project2.md");
	fs.writeFileSync(file, "facts here", "utf-8");
	const block = formatProjectMemoryBlock([{ name: "Demo", keywords: ["Demo"], files: [file] }]);
	assert.ok(block.includes("项目记忆：Demo"));
	assert.ok(block.includes("facts here"));
	assert.ok(block.includes("不是用户本次发言"));
	assert.equal(formatProjectMemoryBlock([]), "");
});

// --- durable write gate ---------------------------------------------------

await check("durable targets refuse a write without a reuse condition", () => {
	assert.ok(validateDurableWrite("long_term", undefined)?.includes("reuse"));
	assert.ok(validateDurableWrite("topic", "   ")?.includes("reuse"));
	assert.ok(validateDurableWrite("wiki", undefined)?.includes("reuse"));
});

await check("a reuse condition or a non-durable target passes the gate", () => {
	assert.equal(validateDurableWrite("long_term", "when the user asks"), null);
	assert.equal(validateDurableWrite("daily", undefined), null);
	assert.equal(validateDurableWrite("project", undefined), null);
});

await check("the reuse condition is stamped onto the entry", () => {
	assert.ok(stampReuseCondition("body", "when asked").includes("复用条件：when asked"));
	assert.equal(stampReuseCondition("body", undefined), "body");
});

// --- the tool refuses the write -------------------------------------------

const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
const piStub = {
	on() {
		return () => {};
	},
	registerTool(tool: { name: string; execute: (...args: any[]) => Promise<any> }) {
		tools.set(tool.name, tool);
	},
	registerCommand() {},
	registerShortcut() {},
	registerFlag() {},
	registerProvider() {},
	registerVirtualModel() {},
	registerMcpServer() {},
	registerToolRenderer() {},
	appendEntry() {},
	sendMessage() {},
	sendUserMessage() {},
	setActiveTools() {},
	getActiveTools: () => [],
	getAllTools: () => [],
	events: { on: () => () => {}, emit: () => {} },
	exec: () => Promise.resolve({ stdout: "", stderr: "", code: 0 }),
};

const factory = (mod as typeof import("../index.ts")).default;
factory(piStub as unknown as Parameters<typeof factory>[0]);

await check("memory_write refuses a long_term write without reuse", async () => {
	const result = await tools
		.get("memory_write")
		?.execute("call-1", { target: "long_term", content: "one-off note" }, null, null, {
			sessionManager: { getSessionId: () => "test-session" },
		} as any);
	assert.ok(result?.isError, "the write should be refused");
	assert.ok(result?.content[0].text.includes("reuse"));
	assert.equal(fs.existsSync(path.join(memoryDir, "MEMORY.md")), false);
});

await check("memory_write accepts a long_term write with reuse", async () => {
	const result = await tools
		.get("memory_write")
		?.execute(
			"call-2",
			{ target: "long_term", content: "durable fact", reuse: "when the user asks about it" },
			null,
			null,
			{ sessionManager: { getSessionId: () => "test-session" } } as any,
		);
	assert.equal(result?.isError, undefined);
	const content = fs.readFileSync(path.join(memoryDir, "MEMORY.md"), "utf-8");
	assert.ok(content.includes("durable fact"));
	assert.ok(content.includes("复用条件：when the user asks about it"));
});

console.log(`
${passed} checks passed`);
