import { test, expect } from "bun:test";
import { TencentCodingPlan } from "../src";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
for (const protocol of ["openai", "anthropic"])
  test(
    protocol + " authentication, streaming, failure and quota handling",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "tc-api-"));
      const old = process.env.XDG_DATA_HOME,
        original = globalThis.fetch;
      process.env.XDG_DATA_HOME = dir;
      try {
        const at = Date.now();
        const plugin = await TencentCodingPlan(
          {},
          {
            protocol,
            models: ["test-model"],
            calibration: {
              at,
              plan: "Lite",
              left: [4, 10, 11],
              weekly: at + 86400000,
              monthly: at + 86400000,
            },
          },
        );
        const api = await plugin.auth.loader(async () => ({
          type: "api",
          key: "sk-sp-test",
        }));
        const anthropic = protocol === "anthropic";
        const endpoint = anthropic
          ? "https://api.lkeap.cloud.tencent.com/coding/anthropic/v1/messages"
          : "https://api.lkeap.cloud.tencent.com/coding/v3/chat/completions";
        const path = anthropic ? "/messages" : "/chat/completions";
        expect(api.baseURL + path).toBe(endpoint);
        let status = 200,
          body = "data: token\n\n".repeat(100),
          calls = 0;
        globalThis.fetch = Object.assign(
          async (url: RequestInfo | URL, init?: RequestInit) => {
            calls++;
            expect(String(url)).toBe(endpoint);
            expect(
              new Headers(init?.headers).get(
                anthropic ? "x-api-key" : "authorization",
              ),
            ).toBe(anthropic ? "sk-sp-test" : "Bearer sk-sp-test");
            if (status === 0) throw Error("timeout");
            return new Response(body, { status });
          },
          { preconnect: original.preconnect },
        ) as typeof fetch;
        const call = () => api.fetch(endpoint, { method: "POST", body: "{}" });
        const used = async () =>
          (await plugin.auth.usage()).windows.map((w) => w.amount);
        expect(
          (await api.fetch("https://example.org", { method: "POST" })).status,
        ).toBe(400);
        expect(await (await call()).text()).toBe(body);
        expect(await used()).toEqual([1197, 8991, 17990]);
        for (status of [401, 400, 429]) {
          body = "rate limited";
          expect((await call()).status).toBe(status);
        }
        expect(await used()).toEqual([1197, 8991, 17990]);
        status = 0;
        await expect(call()).rejects.toThrow("timeout");
        expect((await used())[0]).toBe(1198);
        status = 429;
        body = "weekly quota exceeded";
        await call();
        expect(await used()).toEqual([1198, 9000, 17991]);
        expect((await call()).status).toBe(429);
        expect(calls).toBe(6);
      } finally {
        globalThis.fetch = original;
        if (old === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = old;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
