import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
const host = process.env.MAGPIE_HOST;
test.skipIf(!host)(
  "Magpie host loads provider, authenticates and exhausts last request",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-host-"));
    const proc = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(process.cwd(), "tests/upstream.js"),
        host!,
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
        env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir },
      },
    );
    try {
      const lines = createInterface({
        input: require("node:stream").Readable.fromWeb(proc.stdout),
      })[Symbol.asyncIterator]();
      let id = 0;
      async function rpc(method: string, params: unknown) {
        proc.stdin.write(JSON.stringify({ method, params, id: ++id }) + "\n");
        await proc.stdin.flush();
        while (true) {
          const line = await lines.next();
          if (line.done) throw Error("host exited");
          const m = JSON.parse(line.value);
          if (m.id !== id) continue;
          if (m.error) throw Error(JSON.stringify(m.error));
          return m.result ?? m;
        }
      }
      const at = Date.now(),
        provider = "tencent-coding-plan",
        model = "test-model";
      const options = {
        models: [model],
        calibration: {
          at,
          plan: "Lite",
          left: [1, 9000, 18000],
          weekly: at + 86400000,
          monthly: at + 86400000,
        },
      };
      const init = await rpc("init", {
        authPath: join(dir, "auth.json"),
        plugins: [{ spec: "test", target: process.cwd(), path: true, options }],
      });
      expect(init.plugins[0].error).toBeUndefined();
      const login = await rpc("apiKey", {
        provider,
        method: 0,
        key: "sk-sp-test",
      });
      const who = { provider, account: login.account };
      expect(JSON.stringify(await rpc("providers", {}))).toContain(model);
      const short = (await rpc("usage", who)).windows[0];
      expect(short.amount).toBe(1199);
      expect(short.outlasts).toBe(1);
      expect(Date.parse(short.resetsAt) % 3600000).toBe(0);
      expect((await rpc("action", { ...who, id: "check" })).message).toContain(
        "重算",
      );
      const req = {
        ...who,
        model,
        url: "https://api.lkeap.cloud.tencent.com/coding/v3/chat/completions",
        body: "e30=",
      };
      expect((await rpc("fetch", req)).status).toBe(200);
      expect((await rpc("usage", who)).windows[0].used).toBe(100);
      expect((await rpc("fetch", req)).status).toBe(429);
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
