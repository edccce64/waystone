/**
 * Checks for the inbox and startup-audit features (2026-12-24).
 *
 * Run with: npx tsx test/inbox.check.ts
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "waystone-inbox-"));
const memoryDir = path.join(tmpRoot, "memory");
const projectDir = path.join(tmpRoot, "project");

process.env.PI_MEMORY_DIR = memoryDir;
fs.mkdirSync(projectDir, { recursive: true });

const mod = await import("../index.ts");
const {
	_setBaseDir,
	_setAuditCwd,
	_setProjectTrust,
	appendInboxEntry,
	auditContext,
	buildMemoryContext,
	flushAuditLedger,
	readLedger,
	resetAuditLedger,
	startupAuditNotice,
} = mod as typeof import("../index.ts");

_setBaseDir(memoryDir);
_setAuditCwd(projectDir);
_setProjectTrust(false);

const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
const pi = {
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
factory(pi as unknown as Parameters<typeof factory>[0]);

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

function resetLedger() {
	flushAuditLedger();
	resetAuditLedger();
}

// --- inbox storage --------------------------------------------------------

await check("appendInboxEntry writes to inbox, not to the daily log", () => {
	const file = appendInboxEntry("2026-12-24", "first summary");
	assert.equal(file, path.join(memoryDir, "inbox", "2026-12-24.md"));
	assert.equal(fs.readFileSync(file, "utf-8"), "first summary");
	assert.equal(fs.existsSync(path.join(memoryDir, "daily", "2026-12-24.md")), false);
});

await check("appendInboxEntry appends entries separated by a blank line", () => {
	appendInboxEntry("2026-12-24", "second summary");
	const content = fs.readFileSync(path.join(memoryDir, "inbox", "2026-12-24.md"), "utf-8");
	assert.equal(content, "first summary\n\nsecond summary");
});

// --- injection ------------------------------------------------------------

await check("the injected context lists pending inbox files", () => {
	const context = buildMemoryContext("");
	assert.ok(context.includes("## Inbox"), "inbox section should be injected");
	assert.ok(context.includes("2026-12-24.md"), "inbox file should be listed");
	assert.ok(context.includes("target: 'inbox'"), "hint should name the memory_read target");
});

await check("no inbox files means no inbox section", () => {
	fs.rmSync(path.join(memoryDir, "inbox"), { recursive: true, force: true });
	const context = buildMemoryContext("");
	assert.equal(context.includes("## Inbox"), false);
});

await check("auditContext does not record inbox entries in the ledger", () => {
	appendInboxEntry("2026-12-24", "pending summary");
	resetLedger();
	auditContext(buildMemoryContext(""), projectDir);
	const ledger = readLedger();
	const sources = Object.values(ledger.entries).map((e) => e.src);
	assert.equal(sources.includes("inbox"), false);
	assert.equal(sources.includes("unknown"), false);
});

// --- memory_read inbox target --------------------------------------------

await check("memory_read lists inbox files and reads one by name", async () => {
	const tool = tools.get("memory_read");
	assert.ok(tool, "memory_read should be registered");
	const list = await tool!.execute("t1", { target: "inbox" }, undefined, undefined, { cwd: projectDir });
	assert.ok(list.content[0].text.includes("2026-12-24.md"));
	const read = await tool!.execute("t2", { target: "inbox", name: "2026-12-24" }, undefined, undefined, {
		cwd: projectDir,
	});
	assert.ok(read.content[0].text.includes("pending summary"));
});

// --- startup audit notice -------------------------------------------------

await check("startupAuditNotice stays silent on a fresh ledger", () => {
	resetLedger();
	fs.writeFileSync(path.join(memoryDir, "MEMORY.md"), "", "utf-8");
	assert.equal(startupAuditNotice(projectDir), "");
});

await check("readLedger keeps truncatedSources across a reload", () => {
	resetLedger();
	const auditDir = path.join(memoryDir, ".audit");
	fs.mkdirSync(auditDir, { recursive: true });
	fs.writeFileSync(
		path.join(auditDir, "ledger.json"),
		JSON.stringify({
			version: 1,
			injections: 1,
			injectedChars: 100,
			entries: {},
			truncatedSources: ["MEMORY.md"],
		}),
		"utf-8",
	);
	const ledger = readLedger();
	assert.deepEqual(ledger.truncatedSources, ["MEMORY.md"]);
});

await check("startupAuditNotice reports a stale referenced file", () => {
	resetLedger();
	const missing = path.join(tmpRoot, "does-not-exist.txt");
	fs.writeFileSync(
		path.join(memoryDir, "MEMORY.md"),
		["<!-- 2026-12-24 10:00:00 [aaaaaaaa] -->", "#rule see /missing/do-not-exist-anywhere.txt", ""].join("\n"),
		"utf-8",
	);
	const auditDir = path.join(memoryDir, ".audit");
	fs.mkdirSync(auditDir, { recursive: true });
	fs.writeFileSync(
		path.join(auditDir, "ledger.json"),
		JSON.stringify({ version: 1, injections: 3, injectedChars: 50, entries: {}, truncatedSources: [] }),
		"utf-8",
	);
	const notice = startupAuditNotice(projectDir);
	assert.ok(notice.includes("waystone startup check"), `unexpected notice: ${notice}`);
	assert.ok(notice.includes("missing file"), `unexpected notice: ${notice}`);
	assert.ok(!notice.includes(missing), "notice should not dump raw paths");
});

await check("startupAuditNotice can be turned off with an env switch", () => {
	assert.equal(startupAuditNotice(projectDir, { PI_MEMORY_NO_STARTUP_AUDIT: "1" }), "");
});

console.log(`\n${passed} checks passed`);
if (process.exitCode) process.exit(1);
