import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { runDoctor } from "../src/cli/doctor.ts";
import { createCronJob } from "../src/cron/store.ts";
import { openDatabase } from "../src/platform/sqlite.ts";
import { runCli } from "../src/main.ts";
import { makeTempDir, writeConfig, writeFileAt } from "./helpers.ts";

const SKILL_MD = [
  "---",
  "name: demo-skill",
  "description: Demo skill for doctor tests.",
  "---",
  "Do the demo.",
].join("\n");

interface FakeNet {
  url: string;
  requests: Array<{ path: string; authorization?: string; apiKey?: string }>;
  providerStatus: number;
  telegramOk: boolean;
  stop: () => void;
}

function startFakeNet(): FakeNet {
  const net: FakeNet = {
    url: "",
    requests: [],
    providerStatus: 200,
    telegramOk: true,
    stop: () => undefined,
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/getMe")) {
        net.requests.push({ path: url.pathname });
        if (net.telegramOk) {
          return Response.json({ ok: true, result: { username: "test_bot" } });
        }
        return Response.json({ ok: false, description: "Unauthorized" }, { status: 401 });
      }
      net.requests.push({
        path: url.pathname,
        authorization: request.headers.get("authorization") ?? undefined,
        apiKey: request.headers.get("x-api-key") ?? undefined,
      });
      if (net.providerStatus >= 400) {
        return new Response("bad auth", { status: net.providerStatus });
      }
      return Response.json({ data: [] });
    },
  });
  net.url = `http://127.0.0.1:${server.port}`;
  net.stop = () => server.stop(true);
  return net;
}

async function preparedHome(configText: string, secretsText = ""): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const tmp = await makeTempDir();
  await writeConfig(tmp.dir, configText);
  for (const dir of ["skills", "memory", "extensions", "tool-output", "workspace"]) {
    await mkdir(path.join(tmp.dir, dir), { recursive: true });
  }
  await writeFileAt(path.join(tmp.dir, "secrets.toml"), secretsText, 0o600);
  return { dir: tmp.dir, cleanup: tmp.cleanup };
}

describe("doctor", () => {
  test("reports skills, extensions, jobs, rows, database size, and foreign keys", async () => {
    const net = startFakeNet();
    const home = await preparedHome(
      [
        "[agent]",
        'provider = "p"',
        'model = "m"',
        "[providers.p]",
        'kind = "openai"',
        `base_url = "${net.url}/v1"`,
        'api_key = ""',
        "[telegram]",
        "enabled = false",
        "[web]",
        "enabled = false",
      ].join("\n"),
    );
    try {
      await writeFileAt(path.join(home.dir, "skills", "demo-skill", "SKILL.md"), SKILL_MD);
      const db = openDatabase(path.join(home.dir, "dirness.db"), {
        synchronous: "normal",
        wal_autocheckpoint_pages: 512,
      });
      db.query("INSERT INTO sessions (id, kind, source, created_at) VALUES (?,?,?,?)").run("s1", "chat", "cli", 1000);
      createCronJob(db, {
        id: "job_test",
        name: "daily",
        cron: "0 9 * * *",
        kind: "shell",
        payload: "echo hi",
        chatKey: "web:main",
        now: Date.UTC(2026, 0, 1, 0, 0),
      });
      db.close();

      const lines: string[] = [];
      const code = await runCli(["doctor"], {
        env: { DIRNESS_HOME: home.dir },
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
      });
      expect(code).toBe(0);
      const text = lines.join("\n");
      expect(text).toMatch(/ok sqlite .* schema=1 integrity=ok foreign_keys=ok size=\d+/);
      expect(text).toContain("ok rows ");
      expect(text).toContain("sessions=1");
      expect(text).toContain("cron_jobs=1");
      expect(text).toContain("ok skills 1");
      expect(text).toContain("ok extensions 0 loaded");
      expect(text).toContain("ok jobs 1 enabled (1 total)");
      expect(lines.at(-1)).toBe("doctor ok");
    } finally {
      net.stop();
      await home.cleanup();
    }
  });

  test("doctor --network checks provider reachability and the Telegram token", async () => {
    const net = startFakeNet();
    const token = "123456:FAKE_TELEGRAM_TOKEN_abcdef";
    const home = await preparedHome(
      [
        "[agent]",
        'provider = "p"',
        'model = "m"',
        "[providers.p]",
        'kind = "openai"',
        `base_url = "${net.url}/v1"`,
        'api_key = "pkey"',
        "[telegram]",
        "enabled = true",
        'token = "telegram_bot"',
        "allow_users = [7]",
        "[web]",
        "enabled = false",
      ].join("\n"),
      `pkey = "provider-secret-value-123"\ntelegram_bot = "${token}"\n`,
    );
    try {
      const lines: string[] = [];
      const code = await runDoctor({
        env: { DIRNESS_HOME: home.dir },
        network: true,
        out: (line) => lines.push(line),
        telegramBaseUrl: net.url,
      });
      expect(code).toBe(0);
      const text = lines.join("\n");
      expect(text).toContain("ok network provider p reachable (HTTP 200)");
      expect(text).toContain("ok network telegram token valid (@test_bot)");
      expect(text).not.toContain("provider-secret-value-123");
      expect(text).not.toContain(token);
      expect(net.requests.some((request) => request.path === "/v1/models")).toBe(true);
      expect(net.requests.some((request) => request.path === `/bot${token}/getMe`)).toBe(true);
      const providerRequest = net.requests.find((request) => request.path === "/v1/models");
      expect(providerRequest?.authorization).toBe("Bearer provider-secret-value-123");

      // 401 from the provider is an auth failure, not reachable; token error stays clean.
      net.providerStatus = 401;
      net.telegramOk = false;
      const failLines: string[] = [];
      const failCode = await runDoctor({
        env: { DIRNESS_HOME: home.dir },
        network: true,
        out: (line) => failLines.push(line),
        telegramBaseUrl: net.url,
      });
      expect(failCode).toBe(1);
      const failText = failLines.join("\n");
      expect(failText).toContain("fail network provider p HTTP 401: authentication rejected");
      expect(failText).toContain("fail network telegram Unauthorized");
      expect(failText).not.toContain("provider-secret-value-123");
      expect(failText).not.toContain(token);
    } finally {
      net.stop();
      await home.cleanup();
    }
  });

  test("a foreign key violation fails doctor", async () => {
    const home = await preparedHome("[telegram]\nenabled = false\n[web]\nenabled = false\n");
    try {
      const db = openDatabase(path.join(home.dir, "dirness.db"), {
        synchronous: "normal",
        wal_autocheckpoint_pages: 512,
      });
      db.exec("PRAGMA foreign_keys = OFF");
      db.query("INSERT INTO entries (id, session_id, seq, type, ts, data) VALUES (?,?,?,?,?,?)").run(
        "e_bad",
        "missing_session",
        1,
        "message",
        1,
        "{}",
      );
      db.close();
      const lines: string[] = [];
      const code = await runCli(["doctor"], {
        env: { DIRNESS_HOME: home.dir },
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain("foreign_key_violations=1");
    } finally {
      await home.cleanup();
    }
  });
});
