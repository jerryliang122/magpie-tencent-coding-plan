import { homedir } from "node:os";
import { join } from "node:path";
import { Ledger, report, type Calibration } from "./quota";

const provider = "tencent-coding-plan";
const base = "https://api.lkeap.cloud.tencent.com/coding/";
type Options = {
  calibration?: Calibration;
  free?: boolean;
  models?: string[];
  protocol?: string;
};
type Auth = () => Promise<{ type: string; key: string }>;
function exhausted(text: string) {
  if (
    !/quota[_ .-]*(?:exceeded|exhausted)|(?:额度|用量|配额).{0,10}(?:耗尽|用尽|超限|上限)/i.test(
      text,
    )
  )
    return;
  if (/week|周/i.test(text)) return 1;
  if (/month|月/i.test(text)) return 2;
  if (/hour|小时/i.test(text)) return 0;
  return -1;
}

export const TencentCodingPlan = async (
  _input: unknown,
  opts: Options = {},
) => {
  const anthropic = opts.protocol === "anthropic";
  const api = base + (anthropic ? "anthropic/v1" : "v3");
  const endpoint = api + (anthropic ? "/messages" : "/chat/completions");
  const modelIds = (opts.models ?? []).filter(
    (id) => typeof id === "string" && /^[a-zA-Z0-9][\w./:-]{0,150}$/.test(id),
  );
  let db: Ledger;
  function ledger() {
    db ??= new Ledger(
      join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
        provider,
        "quota.sqlite",
      ),
    );

    return db;
  }
  return {
    async config(cfg: { provider?: Record<string, unknown> }) {
      cfg.provider ??= {};
      cfg.provider[provider] = {
        name: "Tencent Coding Plan",
        npm: anthropic ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible",
        api,
        models: Object.fromEntries(
          modelIds.map((id) => [id, { name: id, tool_call: true }]),
        ),
      };
    },
    auth: {
      provider,
      methods: [
        {
          type: "api",
          label: "腾讯 Coding Plan API Key",
          placeholder: "sk-sp-…",
        },
      ],
      async usage() {
        try {
          return {
            ...report(ledger().read(opts.calibration), opts.free === true),
            actions: [{ id: "check", label: "重算本地余量" }],
          };
        } catch {
          return {
            error: "请在腾讯套餐校准页设置余量，或检查本地数据库",
            windows: [],
          };
        }
      },
      async action(_getAuth: Auth, _provider: unknown, { id }: { id: string }) {
        if (id !== "check") throw Error("未知操作");
        ledger().read(opts.calibration);
        return { message: "已按当前时间重算，校准请打开腾讯套餐校准页" };
      },
      async loader(getAuth: Auth) {
        const auth = await getAuth();
        if (auth?.type !== "api" || !auth.key)
          throw Error("请先登录腾讯 Coding Plan");
        return {
          baseURL: api,
          async fetch(input: RequestInfo | URL, init: RequestInit = {}) {
            const url = new URL(
              input instanceof Request ? input.url : String(input),
            );
            if (
              url.origin + url.pathname !== endpoint ||
              init.method !== "POST"
            )
              return new Response("Unsupported model endpoint", {
                status: 400,
              });
            const headers = new Headers(init.headers);
            for (const h of [
              "authorization",
              "x-api-key",
              "cookie",
              "host",
              "proxy-authorization",
            ])
              headers.delete(h);
            if (anthropic) {
              headers.set("x-api-key", auth.key);
              if (!headers.has("anthropic-version"))
                headers.set("anthropic-version", "2023-06-01");
            } else headers.set("authorization", "Bearer " + auth.key);
            init.signal?.throwIfAborted();
            const store = ledger(),
              ticket = store.reserve(opts.calibration);
            if (!ticket.ok) {
              const retry = ticket.until
                ? Math.max(1, Math.ceil((ticket.until - Date.now()) / 1000))
                : 60;
              return Response.json(
                {
                  error: {
                    code: "quota_exceeded",
                    message: ticket.blocked
                      ? "Quota exceeded, recalibrate Tencent plan"
                      : "Tencent Coding Plan quota exceeded",
                  },
                },
                { status: 429, headers: { "Retry-After": String(retry) } },
              );
            }
            // An ambiguous network failure leaves the debit in place.
            const res = await fetch(endpoint + url.search, {
              ...init,
              headers,
              redirect: "error",
            });
            if ([400, 401, 402, 403, 404, 413, 422, 429].includes(res.status)) {
              const text = [400, 402, 403, 429].includes(res.status)
                ? await res
                    .clone()
                    .text()
                    .catch(() => "")
                : "";
              store.reject(ticket.state, exhausted(text));
            }
            return res;
          },
        };
      },
    },
  };
};
