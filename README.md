# Magpie × 腾讯 Coding Plan 额度估算

不改 Magpie，不新增供应商，不需要把腾讯 Key 填给本项目。录入腾讯控制台的官方余量后，本工具按 Magpie 已保存的本机网关请求计算后续估算值，再用 Magpie 的「额度组」显示。它不是腾讯官方用量 API，也不参与额度拦截或路由。

## Windows 快速开始

需要 Python 3.11+ 和带「额度组」的 Magpie。让 Magpie 网关和本服务运行在**同一台机器**，默认网关是 `http://127.0.0.1:3425`。在本目录打开 PowerShell：

1. 进入[腾讯 Coding Plan 控制台](https://console.cloud.tencent.com/tokenhub/codingplan)，抄下三个窗口的**剩余次数/总次数**。以下数值只是示例。在 Magpie 的「请求」页确认这个自定义供应商的 ID（不是显示名、不是 API Key）。如需确认 ID，可在网关所在机器读 `http://127.0.0.1:3425/v1/magpie/usage/requests?limit=1`，查看对应请求的 `provider` 字段。
2. 录入、检查并启动。Windows 用 `py -3`，macOS/Linux 换成 `python3`：

   ```powershell
   py -3 quota.py calibrate --provider tencent-coding --five-hours 800/1200 --week 6000/9000 --month 15000/18000
   py -3 quota.py status
   py -3 quota.py serve
   ```

   输入官方数据的当下应尽快校准；若已经过一段时间，可以显式加 `--at "2026-12-18T23:40:00+08:00"`，填**当时读取官方数值的时间**。同一个自定义供应商有多个 Key 时，第一版建议只用独立的一个供应商 ID 配这个套餐，或在校准时指定 `--key-id`（Magpie 请求记录中的 `providerKeyId` 指纹，不能填 Key 本身）。网关若改了端口，请给 `serve` 和 `status` 加 `--magpie-url http://127.0.0.1:实际端口`。
3. 编辑现有腾讯**自定义供应商**的额度组，为每行添加一组。URL 都填 `http://127.0.0.1:8765/quota`，方法 **GET**，勾选**仅统计（Statistics only）**。先留空重置时间和周期，不让 Magpie 显示推算的充值时间。不要把此 URL 改成模型 Base URL。

   | 组名 | Used 字段 | Limit 字段 |
   | --- | --- | --- |
   | 5 小时（估算） | `five_hours.used` | `five_hours.limit` |
   | 本周（估算） | `week.used` | `week.limit` |
   | 订阅月（估算） | `month.used` | `month.limit` |

   保存后打开 Magpie 的用量页。Windows 可以访问 `http://127.0.0.1:8765/quota`，或运行 `py -3 quota.py status`，查看剩余次数、最近校准时间及未计入的结果不明请求数。
4. 要更新基准，再运行一次 `calibrate`。服务会读到新值，不必重启。按 Ctrl+C 可停止服务，不影响模型正常调用。

## 口径和限制

- 只统计校准后由选中供应商记录的本机网关成功请求（HTTP 2xx）；外部历史、探测、其他供应商和本地拒绝不算。一次流式请求不会按分片扣。失败或超时并不保证腾讯未扣，部分重试可能没有独立用量行，所以这里展示的始终是估算。
- 5 小时是滑动窗口，单次手填无法恢复校准前请求的过期时刻。三个窗口都**不自动补满**，也不因周/月变化就假装得到新官方余量。尤其超过 5 小时或跨周/月后，请重新从控制台校准。相同 Key 在别处使用不会反映到本机。
- 默认保存到用户目录下的 `.magpie-tencent-coding-plan/state.json`，只保存余量、时间和 Magpie ID，不存推理凭据。额度服务只监听回环地址，不记录 Magpie 发来的请求头。若 Magpie 的余额查询附带供应商头，本服务会忽略且不转发。不要开放服务端口或将额度 URL 替换为第三方域名。
- 网关不可读或响应不兼容时，状态查询报错，不把读取失败当作零消耗。额度组要启用「仅统计」，失败不应导致路由禁用。

## 测试

`python -m unittest -v`。测试使用模拟用量数据和本机 HTTP，不会调用腾讯。

参考：[Magpie 用量接口](https://usemagpie.ai/docs/usage#from-other-programs) · [Magpie 额度组源码](https://github.com/yetone/magpie/blob/main/internal/provider/quota_groups.go) · [腾讯 Coding Plan FAQ](https://cloud.tencent.com/document/product/1823/130103)。
