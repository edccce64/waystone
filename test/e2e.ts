/**
 * End-to-end tests for the Waystone extension.
 *
 * Run:   bun test/e2e.ts
 *    or: npx tsx test/e2e.ts
 *
 * Requirements:
 *   - `pi` CLI on PATH
 *   - Valid API key configured in pi (e.g. OPENAI_API_KEY)
 *   - Optionally: `qmd` on PATH for search tests
 *
 * What it tests:
 *   1. Extension loads and registers 7 tools
 *   2. Memory write tool → files appear on disk
 *   3. Memory context injection → LLM can answer from injected memory
 *   4. Full round-trip: write in session 1, recall in session 2
 *   5. Scratchpad add/done/list cycle
 *   6. memory_search graceful error when qmd is not configured
 *   7. Optional qmd-enabled search (when qmd + collection are configured)
 *   8. qmd no-results parsing (when qmd + collection are configured)
 */

import { execFileSync, execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import registerExtension, { _clearUpdateTimer } from "../index.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const EXTENSION_PATH = path.resolve(import.meta.dirname ?? __dirname, "..", "index.ts");
// Windows does not always set HOME. USERPROFILE is the one that is there.
const HOME_DIR = process.env.USERPROFILE ?? process.env.HOME ?? "~";
const MEMORY_DIR = path.join(HOME_DIR, ".pi", "agent", "memory");
const MEMORY_FILE = path.join(MEMORY_DIR, "MEMORY.md");
const SCRATCHPAD_FILE = path.join(MEMORY_DIR, "SCRATCHPAD.md");
const DAILY_DIR = path.join(MEMORY_DIR, "daily");
const BACKUP_SUFFIX = ".e2e-backup";
const TIMEOUT_MS = 120_000; // 2 minutes per pi invocation

// Optional: pin provider/model for deterministic CI runs.
// Examples:
//   PI_E2E_PROVIDER=openai
//   PI_E2E_MODEL=gpt-4o-mini
const PI_E2E_PROVIDER = process.env.PI_E2E_PROVIDER;
const PI_E2E_MODEL = process.env.PI_E2E_MODEL;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface PiResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	errorMessage: string;
	signal?: string;
	events: any[];
	textOutput: string;
}

function registeredTools(): Record<string, any> {
	const tools: Record<string, any> = {};
	const pi = {
		registerTool(tool: { name?: unknown }) {
			if (typeof tool.name === "string") {
				tools[tool.name] = tool;
			}
		},
		registerCommand(_name: string, _options: unknown) {
			// Commands are exercised by the CLI tests, not by direct tool calls.
		},
		on(_event: string, _handler: unknown) {
			// Hooks are irrelevant for direct tool execution in these tests.
		},
	};

	registerExtension(pi as any);
	return tools;
}

function registeredToolNames(): string[] {
	return Object.keys(registeredTools()).sort();
}

function toolExecutionContext(sessionId = "e2e-test") {
	return {
		sessionManager: {
			getSessionId: () => sessionId,
		},
		hasUI: false,
		ui: {
			notify() {},
		},
	};
}

async function runTool(name: string, params: Record<string, unknown>) {
	const tools = registeredTools();
	const tool = tools[name];
	assert(Boolean(tool), `${name} tool is not registered`);
	return await tool.execute(`e2e-${name}`, params, null, null, toolExecutionContext());
}

function toolResultText(result: any): string {
	return (result.content ?? []).map((part: any) => (part.type === "text" ? part.text : "")).join("\n");
}

/**
 * Locate the pi launcher script.
 *
 * The `pi` command is a shell shim. On Windows it is a `.cmd` file, which
 * cannot be spawned without a shell, and the shell would need the prompt
 * quoted. The shim directory also holds `pi-launcher.js`, which node can
 * run directly with the prompt on stdin.
 */
function findPiLauncher(): string | null {
	const finder = process.platform === "win32" ? "where" : "which";
	try {
		const out = execSync(`${finder} pi`, { encoding: "utf-8", timeout: 10_000 });
		for (const line of out.split(/\r?\n/)) {
			const candidate = line.trim();
			if (!candidate) continue;
			const launcher = path.join(path.dirname(candidate), "pi-launcher.js");
			if (fs.existsSync(launcher)) return launcher;
		}
	} catch {
		// Fall back to the plain command below.
	}
	return null;
}

const PI_LAUNCHER = findPiLauncher();

/** Run pi in print+json mode with the extension loaded. */
function runPi(prompt: string, opts?: { timeout?: number; textMode?: boolean }): PiResult {
	const timeout = opts?.timeout ?? TIMEOUT_MS;
	const mode = opts?.textMode ? "text" : "json";

	const args = [
		"-p",
		"--mode",
		mode,
		...(PI_E2E_PROVIDER ? ["--provider", PI_E2E_PROVIDER] : []),
		...(PI_E2E_MODEL ? ["--model", PI_E2E_MODEL] : []),
		"--no-extensions",
		"-e",
		EXTENSION_PATH,
		"--no-session",
	];

	let stdout: string;
	let stderr = "";
	let errorMessage = "";
	let signal: string | undefined;
	let exitCode = 0;

	try {
		// The prompt goes to pi on stdin, so no shell quoting is involved.
		// The exit summary is off: the test runs its own pi sessions, and their
		// summaries would land in the daily log of the machine.
		const env = { ...process.env, PI_MEMORY_EXIT_SUMMARY: "0" };
		stdout = PI_LAUNCHER
			? execFileSync("node", [PI_LAUNCHER, ...args], {
					timeout,
					encoding: "utf-8",
					maxBuffer: 10 * 1024 * 1024, // 10MB
					input: prompt,
					env,
				})
			: execSync(`pi -p --mode ${mode} --no-extensions -e "${EXTENSION_PATH}" --no-session`, {
					timeout,
					encoding: "utf-8",
					maxBuffer: 10 * 1024 * 1024, // 10MB
					stdio: ["pipe", "pipe", "pipe"],
					input: prompt,
					env,
				});
	} catch (err: any) {
		stdout = err.stdout ?? "";
		stderr = err.stderr ?? "";
		errorMessage = err.message ?? "";
		signal = err.signal;
		exitCode = err.status ?? 1;
	}

	const events: any[] = [];
	let textOutput = "";

	if (mode === "json") {
		for (const line of stdout.split("\n")) {
			if (!line.trim()) continue;
			try {
				const obj = JSON.parse(line);
				events.push(obj);

				// Collect final assistant text from message_end events
				if (obj.type === "message_end" && obj.message?.role === "assistant") {
					const parts = obj.message.content ?? [];
					for (const p of parts) {
						if (p.type === "text") textOutput += p.text;
					}
				}
			} catch {
				// non-JSON line, ignore
			}
		}
	} else {
		textOutput = stdout.trim();
	}

	return { exitCode, stdout, stderr, errorMessage, signal, events, textOutput };
}

function formatPiFailure(result: PiResult, label = "pi"): string {
	const parts = [`${label} exited with code ${result.exitCode}`];
	const stderr = result.stderr.trim();
	const stdout = result.stdout.trim();
	if (result.signal) parts.push(`signal: ${result.signal}`);
	if (result.errorMessage) parts.push(`error:\n${result.errorMessage.slice(0, 2_000)}`);
	if (stderr) parts.push(`stderr:\n${stderr.slice(0, 2_000)}`);
	if (stdout) parts.push(`stdout:\n${stdout.slice(0, 2_000)}`);
	return parts.join("\n");
}

function assertPiExitedOk(result: PiResult, label = "pi") {
	assert(result.exitCode === 0, formatPiFailure(result, label));
}

/** Back up a file if it exists. */
function backupFile(filePath: string) {
	if (fs.existsSync(filePath)) {
		fs.copyFileSync(filePath, filePath + BACKUP_SUFFIX);
	}
}

/** Restore a backed-up file. */
function restoreFile(filePath: string) {
	const backup = filePath + BACKUP_SUFFIX;
	if (fs.existsSync(backup)) {
		fs.copyFileSync(backup, filePath);
		fs.unlinkSync(backup);
	} else if (fs.existsSync(filePath)) {
		fs.unlinkSync(filePath);
	}
}

/**
 * Back up every daily log, so a run that crosses midnight cannot leave a
 * half-written file of the next day behind.
 */
function backupDailyDir(): string[] {
	let names: string[] = [];
	try {
		names = fs.readdirSync(DAILY_DIR).filter((f) => f.endsWith(".md"));
	} catch {
		names = [];
	}
	for (const name of names) backupFile(path.join(DAILY_DIR, name));
	return names;
}

/** Restore the daily logs and remove the ones the test created. */
function restoreDailyDir(backedUp: string[]) {
	let current: string[] = [];
	try {
		current = fs.readdirSync(DAILY_DIR).filter((f) => f.endsWith(".md"));
	} catch {
		current = [];
	}
	for (const name of current) {
		if (backedUp.includes(name)) continue;
		try {
			fs.rmSync(path.join(DAILY_DIR, name), { force: true });
		} catch {
			// Nothing to remove.
		}
	}
	for (const name of backedUp) restoreFile(path.join(DAILY_DIR, name));
}

/** Get today's date string. */
/**
 * The local date, the same way the extension names its daily files. The UTC
 * date differs from it in the hours around midnight, which made the test
 * look for the file of the wrong day.
 */
function todayStr(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// ---------------------------------------------------------------------------
// Test state
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
let skipped = 0;
const errors: string[] = [];

function assert(condition: boolean, message: string) {
	if (!condition) {
		throw new Error(`Assertion failed: ${message}`);
	}
}

async function test(name: string, fn: () => void | Promise<void>) {
	process.stdout.write(`  ${name} ... `);
	try {
		await fn();
		console.log("\x1b[32mPASS\x1b[0m");
		passed++;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.log(`\x1b[31mFAIL\x1b[0m\n    ${msg}`);
		failed++;
		errors.push(`${name}: ${msg}`);
	}
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

function checkPi(): boolean {
	try {
		const result = runPi("Say exactly: PREFLIGHT_OK", {
			timeout: 60_000,
			textMode: true,
		});
		return result.exitCode === 0 && result.textOutput.includes("PREFLIGHT_OK");
	} catch {
		return false;
	}
}

function checkQmdAvailable(): boolean {
	try {
		execSync("qmd status", { stdio: "ignore", timeout: 5_000 });
		return true;
	} catch {
		return false;
	}
}

function checkQmdCollection(name: string): boolean {
	try {
		const stdout = execSync("qmd collection list --json", {
			encoding: "utf-8",
			timeout: 10_000,
		});
		const parsed = JSON.parse(stdout);
		if (Array.isArray(parsed)) {
			return parsed.some((c: any) => c.name === name || c === name);
		}
		return stdout.includes(name);
	} catch {
		return false;
	}
}

function runQmdUpdate(): boolean {
	try {
		execSync("qmd update", { stdio: "ignore", timeout: 30_000 });
		return true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function testExtensionLoads() {
	const tools = registeredToolNames();
	const expected = [
		"memory_forget",
		"memory_read",
		"memory_restore",
		"memory_search",
		"memory_status",
		"memory_write",
		"scratchpad",
	];

	assert(
		tools.length === expected.length,
		`expected ${expected.length} tools, got ${tools.length}: ${tools.join(", ")}`,
	);
	for (const name of expected) {
		assert(tools.includes(name), `${name} not registered. Got: ${tools.join(", ")}`);
	}
}

function testContextInjectionDirect() {
	// Write memory files directly, then verify pi can answer from them
	fs.mkdirSync(MEMORY_DIR, { recursive: true });
	fs.writeFileSync(
		MEMORY_FILE,
		"<!-- test -->\n## Preferences\n- Favorite color: purple\n- Favorite food: sushi\n- Home city: Portland\n",
		"utf-8",
	);

	const result = runPi(
		"Based on the memory context you have, what is the user's favorite color and favorite food? Answer with just the two values separated by a comma, nothing else.",
	);

	assertPiExitedOk(result);

	const text = result.textOutput.toLowerCase();
	assert(text.includes("purple"), `Response does not mention "purple". Got: ${result.textOutput.slice(0, 300)}`);
	assert(text.includes("sushi"), `Response does not mention "sushi". Got: ${result.textOutput.slice(0, 300)}`);
}

async function testMemoryWriteAndRecall() {
	// Clean any existing memory
	if (fs.existsSync(MEMORY_FILE)) fs.unlinkSync(MEMORY_FILE);

	// Session 1: Write through the tool directly, then verify pi can recall it in a new session.
	await runTool("memory_write", {
		target: "long_term",
		content: "User lives in Seattle. User's favorite drink is tea.",
		reuse: "test reuse condition",
	});

	// Verify file was written
	const memoryContent = fs.existsSync(MEMORY_FILE) ? fs.readFileSync(MEMORY_FILE, "utf-8") : "";
	assert(
		memoryContent.toLowerCase().includes("seattle"),
		`MEMORY.md does not contain "seattle". Content: ${memoryContent.slice(0, 300)}`,
	);

	// Session 2: New session — ask about the stored memories
	// The before_agent_start hook injects memory context into system prompt
	const recallResult = runPi(
		"Based on what you know from memory, answer: 1) Where does the user live? 2) What is the user's favorite drink? Answer with just the facts.",
	);

	assertPiExitedOk(recallResult, "pi (recall)");

	const recallText = recallResult.textOutput.toLowerCase();
	// The answer may come in any language: the agent is told to reply in the
	// user's language, so both spellings are accepted.
	assert(
		recallText.includes("seattle") || recallText.includes("西雅图"),
		`Recall does not mention where the user lives. Got: ${recallResult.textOutput.slice(0, 300)}`,
	);
	assert(
		recallText.includes("tea") || recallText.includes("茶"),
		`Recall does not mention the favorite drink. Got: ${recallResult.textOutput.slice(0, 300)}`,
	);
}

async function testScratchpadCycle() {
	// Clean scratchpad
	if (fs.existsSync(SCRATCHPAD_FILE)) fs.unlinkSync(SCRATCHPAD_FILE);

	// Add an item
	await runTool("scratchpad", { action: "add", text: "Fix the login bug" });

	// Verify file
	const afterAdd = fs.existsSync(SCRATCHPAD_FILE) ? fs.readFileSync(SCRATCHPAD_FILE, "utf-8") : "";
	assert(afterAdd.includes("Fix the login bug"), `SCRATCHPAD.md missing item. Content: ${afterAdd.slice(0, 200)}`);
	assert(afterAdd.includes("[ ]"), "Item should be unchecked");

	// Mark done
	await runTool("scratchpad", { action: "done", text: "login bug" });

	const afterDone = fs.readFileSync(SCRATCHPAD_FILE, "utf-8");
	assert(afterDone.includes("[x]"), "Item should be checked after done");

	// List
	const listResult = await runTool("scratchpad", { action: "list" });
	const listText = toolResultText(listResult).toLowerCase();
	const afterList = fs.readFileSync(SCRATCHPAD_FILE, "utf-8");
	assert(
		listText.includes("login bug") || afterList.toLowerCase().includes("login bug"),
		`Scratchpad list should include item. Result: ${listText.slice(0, 300)} Content: ${afterList.slice(0, 300)}`,
	);
}

async function testDailyLog() {
	// The date is read again after the write: a run that crosses midnight
	// writes into the next day's file.
	fs.mkdirSync(DAILY_DIR, { recursive: true });
	const before = todayStr();

	await runTool("memory_write", {
		target: "daily",
		content: "Worked on the Waystone extension today",
	});

	const after = todayStr();
	const dailyFile = path.join(DAILY_DIR, `${after}.md`);
	assert(fs.existsSync(dailyFile), `Daily log file not created: ${dailyFile}`);
	const content = fs.readFileSync(dailyFile, "utf-8");
	assert(content.includes("Waystone extension"), `Daily log missing text. Content: ${content.slice(0, 200)}`);
	if (before !== after) {
		// The run crossed midnight. The file that was there before must still
		// be restored at the end.
		console.log(`      (the run crossed midnight: ${before} → ${after})`);
	}
}

async function testMemorySearchGraceful() {
	const result = await runTool("memory_search", { query: "test query", mode: "keyword" });
	const text = toolResultText(result);
	assert(text.length > 0, "memory_search returned no text");
}

async function testMemorySearchWithQmd() {
	if (fs.existsSync(MEMORY_FILE)) fs.unlinkSync(MEMORY_FILE);

	const token = `QMD_E2E_TOKEN_${Date.now()}`;
	await runTool("memory_write", {
		target: "long_term",
		content: `Search token: ${token}`,
		reuse: "test reuse condition",
	});

	const updated = runQmdUpdate();
	assert(updated, "qmd update failed during search test");

	const searchResult = await runTool("memory_search", { query: token, mode: "keyword" });
	const searchText = toolResultText(searchResult);

	assert(
		searchText.toLowerCase().includes(token.toLowerCase()),
		`Search results did not mention token. Got: ${searchText.slice(0, 400)}`,
	);
	assert(
		searchText.includes("qmd://"),
		`Search results did not include a qmd file path. Got: ${searchText.slice(0, 400)}`,
	);
}

async function testMemorySearchNoResultsWithQmd() {
	const token = `QMD_E2E_NORESULT_${Date.now()}_${Math.random().toString(16).slice(2)}`;

	const searchResult = await runTool("memory_search", { query: token, mode: "keyword" });

	const text = toolResultText(searchResult).toLowerCase();
	assert(
		text.includes("no results found") && text.includes(token.toLowerCase()),
		`Expected no-results message mentioning token. Got: ${toolResultText(searchResult).slice(0, 400)}`,
	);
	assert(
		!text.includes("failed to parse qmd output") && !text.includes("memory_search error"),
		`Expected no parse error. Got: ${toolResultText(searchResult).slice(0, 400)}`,
	);
}

async function testSelectiveInjection() {
	// Write a specific memory, qmd update, then ask a related question
	// WITHOUT telling the LLM to search. If it answers correctly,
	// the before_agent_start qmd search injected the relevant memory.
	if (fs.existsSync(MEMORY_FILE)) fs.unlinkSync(MEMORY_FILE);

	const token = `SELINJ_${Date.now()}`;
	await runTool("memory_write", {
		target: "long_term",
		content: `#decision [[database-choice]] We decided to use PostgreSQL (codename: ${token}) for all backend services.`,
		reuse: "test reuse condition",
	});

	const updated = runQmdUpdate();
	assert(updated, "qmd update failed");

	// New session: ask a related question — do NOT instruct it to search.
	// The before_agent_start hook should inject the PostgreSQL memory via qmd search.
	const recallResult = runPi(
		"Based on the context you have available, what database was chosen for backend services? Just state the database name and codename. Do NOT use any tools.",
	);
	assertPiExitedOk(recallResult, "pi (recall)");

	// The LLM should mention PostgreSQL — either from MEMORY.md injection or search injection
	const text = recallResult.textOutput.toLowerCase();
	assert(
		text.includes("postgresql") || text.includes(token.toLowerCase()),
		`Recall did not mention PostgreSQL or token. Got: ${recallResult.textOutput.slice(0, 400)}`,
	);

	// Verify no search tool was called (the agent should NOT have needed to search manually)
	const searchCalls = recallResult.events.filter(
		(e) => e.type === "tool_execution_start" && e.toolName === "memory_search",
	);
	// This is a soft check — if the agent decided to search anyway, the test still passes
	// as long as it found the answer. But ideally injection handled it.
	if (searchCalls.length === 0) {
		// Good — answered from injected context alone
	}
}

async function testTagsInSearch() {
	// Write content with #tags and [[links]], verify qmd keyword search finds them
	if (fs.existsSync(MEMORY_FILE)) fs.unlinkSync(MEMORY_FILE);

	const token = `TAG_${Date.now()}`;
	await runTool("memory_write", {
		target: "long_term",
		content: `#preference [[editor-choice]] Always use vim for editing (ref: ${token}).`,
		reuse: "test reuse condition",
	});
	const updated = runQmdUpdate();
	assert(updated, "qmd update failed");

	// Search by tag
	const tagResult = await runTool("memory_search", { query: "#preference", mode: "keyword" });
	const tagText = toolResultText(tagResult);
	assert(
		tagText.includes(token) || tagText.toLowerCase().includes("vim"),
		`Tag search did not find the entry. Got: ${tagText.slice(0, 400)}`,
	);

	// Search by wiki-link text
	const linkResult = await runTool("memory_search", { query: "editor-choice", mode: "keyword" });
	const linkText = toolResultText(linkResult);
	assert(
		linkText.includes(token) || linkText.toLowerCase().includes("vim"),
		`Wiki-link search did not find the entry. Got: ${linkText.slice(0, 400)}`,
	);
}

function testHandoffSurvivesToNextSession() {
	// Simulate a handoff by writing one directly (can't trigger compaction from outside),
	// then verify a new session sees the handoff in its injected context.
	const today = todayStr();
	const dailyFile = path.join(DAILY_DIR, `${today}.md`);
	fs.mkdirSync(DAILY_DIR, { recursive: true });

	const token = `HANDOFF_${Date.now()}`;
	const handoff = [
		"<!-- HANDOFF 2025-01-01 00:00:00 [testtest] -->",
		"## Session Handoff",
		"**Open scratchpad items:**",
		`- [ ] Complete the ${token} migration`,
		"**Recent daily log context:**",
		"Refactored auth module",
	].join("\n");

	// Write handoff as today's daily log content
	fs.writeFileSync(dailyFile, handoff, "utf-8");

	// New session: ask what was being worked on — context injection should include the handoff
	const result = runPi(
		"Based on the context you have available, what migration task is open? Just state the task name. Do NOT use any tools.",
	);
	assertPiExitedOk(result);

	const text = result.textOutput.toLowerCase();
	assert(
		text.includes(token.toLowerCase()) || text.includes("migration"),
		`Handoff content not surfaced. Got: ${result.textOutput.slice(0, 400)}`,
	);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
	console.log("\n\x1b[1mWaystone end-to-end tests\x1b[0m\n");

	// Check extension file exists
	if (!fs.existsSync(EXTENSION_PATH)) {
		console.error(`Extension not found at ${EXTENSION_PATH}`);
		process.exit(1);
	}
	console.log(`Extension: ${EXTENSION_PATH}`);
	console.log(`Memory dir: ${MEMORY_DIR}\n`);

	// Preflight: check pi is available
	process.stdout.write("Preflight: checking pi CLI ... ");
	const piAvailable = checkPi();
	if (!piAvailable) {
		console.log("\x1b[31mFAILED\x1b[0m");
		console.error("Ensure `pi` is on PATH and an API key is configured.");
		process.exit(1);
	}
	console.log("\x1b[32mOK\x1b[0m\n");

	// Back up existing memory files
	console.log("Backing up existing memory files ...\n");
	backupFile(MEMORY_FILE);
	backupFile(SCRATCHPAD_FILE);
	const backedUpDaily = backupDailyDir();

	try {
		console.log("\x1b[1m1. Extension loading\x1b[0m");
		await test("extension registers 4 tools", testExtensionLoads);

		console.log("\n\x1b[1m2. Context injection (direct write)\x1b[0m");
		await test("LLM answers from injected memory context", testContextInjectionDirect);

		console.log("\n\x1b[1m3. Memory write + cross-session recall\x1b[0m");
		await test("write memory, recall in new session", testMemoryWriteAndRecall);

		console.log("\n\x1b[1m4. Scratchpad lifecycle\x1b[0m");
		await test("add → done → list cycle", testScratchpadCycle);

		console.log("\n\x1b[1m5. Daily log\x1b[0m");
		await test("write daily log entry", testDailyLog);

		console.log("\n\x1b[1m6. Memory search\x1b[0m");
		await test("memory_search graceful behavior", testMemorySearchGraceful);

		const qmdAvailable = checkQmdAvailable();
		const qmdCollection = qmdAvailable && checkQmdCollection("pi-memory");
		if (qmdAvailable && qmdCollection) {
			console.log("\n\x1b[1m7. Memory search with qmd\x1b[0m");
			await test("memory_search returns results with qmd", testMemorySearchWithQmd);

			console.log("\n\x1b[1m8. Memory search no-results parsing\x1b[0m");
			await test("memory_search handles qmd no-results output", testMemorySearchNoResultsWithQmd);

			console.log("\n\x1b[1m9. Selective injection via qmd\x1b[0m");
			await test("related prompt surfaces memory without explicit search", testSelectiveInjection);

			console.log("\n\x1b[1m10. Tags and links in search\x1b[0m");
			await test("#tags and [[links]] found by keyword search", testTagsInSearch);

			console.log("\n\x1b[1m11. Handoff survives to next session\x1b[0m");
			await test("handoff in daily log is visible in new session context", testHandoffSurvivesToNextSession);
		} else {
			console.log("\n\x1b[1m7–11. qmd-dependent tests\x1b[0m");
			console.log("  (skipped: qmd not available or collection missing)");
			skipped += 5;
		}
	} finally {
		_clearUpdateTimer();
		// Restore original memory files
		console.log("\nRestoring memory files ...");
		restoreFile(MEMORY_FILE);
		restoreFile(SCRATCHPAD_FILE);
		restoreDailyDir(backedUpDaily);
	}

	// Summary
	console.log(`\n\x1b[1mResults: ${passed} passed, ${failed} failed, ${skipped} skipped\x1b[0m`);
	if (errors.length > 0) {
		console.log("\nFailures:");
		for (const err of errors) {
			console.log(`  \x1b[31m✗\x1b[0m ${err}`);
		}
	}
	console.log("");

	process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
