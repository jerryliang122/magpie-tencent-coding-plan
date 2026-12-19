const el = (id) => document.getElementById(id);
const inputs = ["short", "week", "month"].map(el);
const limits = () =>
  el("plan").value === "Lite" ? [1200, 9000, 18000] : [6000, 45000, 90000];
const fmt = (t) => new Date(t + 28800000).toISOString().slice(0, 16);
const stamp = (id) => Date.parse(el(id).value + ":00+08:00");
let opts;
function render() {
  inputs.forEach((input, i) => {
    input.max = limits()[i];
    input.nextElementSibling.textContent =
      "上限 " + input.max + (i === 0 ? " · 整点 +" + input.max / 5 : "");
  });
  el("confirm").checked = false;
}
function summary() {
  const c = opts.calibration;
  el("last").textContent = c
    ? "上次校准（北京时间）" +
      fmt(c.at).replace("T", " ") +
      " · " +
      c.plan +
      " · " +
      c.left.join(" / ") +
      " 次。请重新填入当前余量。"
    : "首次使用请填写当前余量和下次重置时间。";
}
el("plan").onchange = () => {
  inputs.forEach((x) => (x.value = ""));
  render();
};
el("full").onclick = () => {
  inputs.forEach((x) => (x.value = x.max));
  render();
};
async function save(calibrate) {
  const status = el("status");
  const models = [
    ...new Set(
      el("models")
        .value.split(/[,，\s]+/)
        .filter(Boolean),
    ),
  ];
  if (
    !models.length ||
    models.some(
      (m) => !/^[-a-zA-Z0-9][\w./:-]{0,150}$/.test(m) || m.startsWith("-"),
    )
  )
    return (status.textContent = "请填写有效的模型 ID");
  const next = {
    ...opts,
    models,
    protocol: el("protocol").value,
    free: el("free").checked,
  };
  if (calibrate) {
    if (
      [...inputs, el("weekly"), el("monthly")].some((x) => !x.reportValidity())
    )
      return;
    const at = Date.now(),
      weekly = stamp("weekly"),
      monthly = stamp("monthly");
    if (!(weekly > at && monthly > at))
      return (status.textContent = "下次重置时间必须晚于当前时间");
    if (!el("confirm").checked)
      return (status.textContent = "请确认覆盖本地估算");
    next.calibration = {
      at,
      weekly,
      monthly,
      plan: el("plan").value,
      left: inputs.map((x) => Number(x.value)),
    };
  }
  el("settings").disabled = el("save").disabled = true;
  try {
    const current = await magpie.options.get();
    if (current?.calibration?.at !== opts.calibration?.at)
      throw Error("校准记录已变化，请重新打开页面");
    await magpie.options.set(next);
    opts = next;
    if (calibrate) {
      inputs.forEach((x) => (x.value = ""));
      summary();
      render();
    }
    status.textContent = calibrate
      ? "校准已保存，请刷新用量卡片"
      : "已保存连接与路由，未修改余量";
  } catch (e) {
    status.textContent = "保存失败，请稍后重试。" + e.message;
  } finally {
    el("settings").disabled = el("save").disabled = false;
  }
}
el("settings").onclick = () => save(false);
el("save").onclick = () => save(true);
async function init() {
  await magpie.ready;
  opts = (await magpie.options.get()) || {};
  el("models").value = (opts.models || []).join(", ");
  el("protocol").value = opts.protocol || "openai";
  el("free").checked = opts.free === true;
  const c = opts.calibration;
  if (c) {
    el("plan").value = c.plan;
    for (const id of ["weekly", "monthly"])
      if (c[id] > Date.now()) el(id).value = fmt(c[id]);
  }
  render();
  summary();
  el("settings").disabled = el("save").disabled = false;
}
init().catch(
  () => (el("status").textContent = "无法加载设置，请从 Magpie 打开插件页面。"),
);
