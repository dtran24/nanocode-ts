#!/usr/bin/env npx tsx
/** nanocode - minimal claude code alternative */

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { execSync } from "node:child_process";
import { globSync } from "node:fs";

const API_URL = "https://api.anthropic.com/v1/messages";
const MODEL = "claude-opus-4-5";
const [RESET, BOLD, DIM] = ["\x1b[0m", "\x1b[1m", "\x1b[2m"];
const [BLUE, CYAN, GREEN, RED] = ["\x1b[34m", "\x1b[36m", "\x1b[32m", "\x1b[31m"];

type Args = Record<string, any>;
type Tool = [string, Record<string, string>, (a: Args) => string];

// --- Tools: [description, schema, function] ---

const TOOLS: Record<string, Tool> = {
  read: [
    "Read file with line numbers",
    { path: "string", offset: "number?", limit: "number?" },
    (a) => {
      const lines = fs.readFileSync(a.path, "utf-8").split("\n");
      const offset = a.offset ?? 0, limit = a.limit ?? lines.length;
      return lines.slice(offset, offset + limit).map((l, i) => `${offset + i + 1}| ${l}`).join("\n");
    },
  ],
  write: [
    "Write content to file",
    { path: "string", content: "string" },
    (a) => { fs.writeFileSync(a.path, a.content); return "ok"; },
  ],
  edit: [
    "Replace old with new in file (old must be unique unless all=true)",
    { path: "string", old: "string", new: "string", all: "boolean?" },
    (a) => {
      const text = fs.readFileSync(a.path, "utf-8");
      if (!text.includes(a.old)) return "error: old_string not found";
      const count = text.split(a.old).length - 1;
      if (!a.all && count > 1) return `error: old_string appears ${count} times, must be unique`;
      fs.writeFileSync(a.path, a.all ? text.replaceAll(a.old, a.new) : text.replace(a.old, a.new));
      return "ok";
    },
  ],
  glob: [
    "Find files by pattern, sorted by mtime",
    { pat: "string", path: "string?" },
    (a) => {
      const base = a.path ?? ".";
      const files = (globSync(a.pat, { cwd: base }) as string[])
        .map((f) => path.join(base, f))
        .filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } })
        .sort((x, y) => { try { return fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs; } catch { return 0; } });
      return files.join("\n") || "none";
    },
  ],
  grep: [
    "Search files for regex pattern",
    { pat: "string", path: "string?" },
    (a) => {
      const re = new RegExp(a.pat), base = a.path ?? ".", hits: string[] = [];
      for (const f of (globSync("**/*", { cwd: base }) as string[]).map((x) => path.join(base, x))) {
        try {
          fs.readFileSync(f, "utf-8").split("\n").forEach((line, i) => {
            if (re.test(line) && hits.length < 50) hits.push(`${f}:${i + 1}:${line}`);
          });
        } catch {}
      }
      return hits.join("\n") || "none";
    },
  ],
  bash: [
    "Run shell command",
    { cmd: "string" },
    (a) => {
      try {
        return execSync(a.cmd, { encoding: "utf-8", timeout: 30000 }).trim() || "(empty)";
      } catch (e: any) {
        return ((e.stdout ?? "") + (e.stderr ?? "")).trim() || e.message || "error";
      }
    },
  ],
};

function runTool(name: string, args: Args): string {
  try { return TOOLS[name][2](args); } catch (e) { return `error: ${e}`; }
}

function makeSchema() {
  return Object.entries(TOOLS).map(([name, [desc, params]]) => ({
    name,
    description: desc,
    input_schema: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(params).map(([k, v]) => [k, { type: v.replace("?", "") === "number" ? "integer" : v.replace("?", "") }])
      ),
      required: Object.entries(params).filter(([, v]) => !v.endsWith("?")).map(([k]) => k),
    },
  }));
}

async function callApi(messages: any[], systemPrompt: string) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 8192, system: systemPrompt, messages, tools: makeSchema() }),
  });
  if (!res.ok) throw new Error(`API error: ${res.status} ${await res.text()}`);
  return res.json();
}

const separator = () => `${DIM}${"─".repeat(Math.min(process.stdout.columns ?? 80, 80))}${RESET}`;
const render = (t: string) => t.replace(/\*\*(.+?)\*\*/g, `${BOLD}$1${RESET}`);

async function main() {
  const cwd = process.cwd();
  console.log(`${BOLD}nanocode${RESET} | ${DIM}${MODEL} | ${cwd}${RESET}\n`);

  const messages: any[] = [], systemPrompt = `Concise coding assistant. cwd: ${cwd}`;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const prompt = () => new Promise<string>((r) => rl.question(`${BOLD}${BLUE}❯${RESET} `, (a) => r(a.trim())));

  while (true) {
    try {
      console.log(separator());
      const input = await prompt();
      console.log(separator());
      if (!input) continue;
      if (input === "/q" || input === "exit") break;
      if (input === "/c") { messages.length = 0; console.log(`${GREEN}⏺ Cleared${RESET}`); continue; }

      messages.push({ role: "user", content: input });

      while (true) {
        const { content = [] } = await callApi(messages, systemPrompt);
        const results: any[] = [];

        for (const b of content) {
          if (b.type === "text") console.log(`\n${CYAN}⏺${RESET} ${render(b.text)}`);
          if (b.type === "tool_use") {
            const preview = String(Object.values(b.input)[0] ?? "").slice(0, 50);
            console.log(`\n${GREEN}⏺ ${b.name[0].toUpperCase() + b.name.slice(1)}${RESET}(${DIM}${preview}${RESET})`);
            const result = runTool(b.name, b.input);
            const lines = result.split("\n"), p = lines[0].slice(0, 60) + (lines.length > 1 ? ` ... +${lines.length - 1} lines` : lines[0].length > 60 ? "..." : "");
            console.log(`  ${DIM}⎿  ${p}${RESET}`);
            results.push({ type: "tool_result", tool_use_id: b.id, content: result });
          }
        }

        messages.push({ role: "assistant", content });
        if (!results.length) break;
        messages.push({ role: "user", content: results });
      }
      console.log();
    } catch (e: any) {
      if (e.code === "ERR_USE_AFTER_CLOSE") break;
      console.log(`${RED}⏺ Error: ${e}${RESET}`);
    }
  }
  rl.close();
}

main();
