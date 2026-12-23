import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { Pool } from "pg";
const exec = promisify(execFile);

const PROBE = "import sys;print(sys.executable)";

async function probeInterpreter(candidate: string): Promise<string | null> {
  try {
    const result = await exec(candidate, ["-c", PROBE], {
      timeout: 4000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    const resolved = String(result.stdout ?? "").trim().split(/\r?\n/)[0]?.trim();
    return resolved || candidate;
  } catch {
    return null;
  }
}

/**
 * 检测可用的 Python 解释器：优先已保存配置，其次镜像内置的搜索虚拟环境，
 * 最后回退系统路径；每个候选都实际执行一次探针确认可用。
 */
export async function detectPythonInterpreter(pool: Pool): Promise<string> {
  const rows = (
    await pool.query(
      "SELECT key,value FROM app_settings WHERE key IN ('settings.python_interpreter','python_interpreter')",
    )
  ).rows;
  const pick = (key: string) => String(rows.find((r) => r.key === key)?.value ?? "").trim();
  const stored = pick("settings.python_interpreter") || pick("python_interpreter");
  const candidates = [
    stored,
    String(process.env.GATYUSHA_SEARCH_PYTHON ?? "").trim(),
    "/usr/bin/python3",
    "/usr/local/bin/python3",
    "python3",
    "python",
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if ((candidate.includes("/") || candidate.includes("\\")) && !existsSync(candidate)) continue;
    const resolved = await probeInterpreter(candidate);
    if (resolved) return resolved;
  }
  return "";
}
