// Only loaded in the isolated host test. Never contact the network.
globalThis.fetch = Object.assign(
  async (url, init) => {
    const headers = new Headers(init.headers);
    if (
      !String(url).startsWith("https://api.lkeap.cloud.tencent.com/coding/") ||
      (headers.get("authorization") !== "Bearer sk-sp-test" &&
        headers.get("x-api-key") !== "sk-sp-test")
    )
      throw Error("unexpected upstream");
    return new Response("data: [DONE]\\n\\n", {
      headers: { "content-type": "text/event-stream" },
    });
  },
  { preconnect() {} },
);
