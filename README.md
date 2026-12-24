# Magpie × 腾讯 Coding Plan

独立的 Magpie 供应商插件。根据手动校准的基准和经过插件的模型调用，估算腾讯个人套餐的五小时、每周、每订阅月余量。可在 Magpie 的用量卡片查看，并参与分组路由。

**1.0.0-rc.2** · 一台机器、一份订阅。请以腾讯控制台为准。仅用于本人获准使用的交互式编程工具。请先确认使用方式符合[腾讯套餐说明](https://cloud.tencent.com/document/product/1823/130092)，不要共享账户或用于后台批量调用。

## 从本地安装

需要支持 Provider 插件和插件页面的 [Magpie](https://usemagpie.ai/docs/zh/plugins)。已在 Linux 使用 CLI 0.1.6661 和 Bun 1.4.5 联调。桌面端可在插件管理中添加本地目录。使用源码时，在仓库根目录运行 `magpie plugin add "$PWD"`。使用发布包时运行以下命令，保留解压目录供 Magpie 加载。

```sh
mkdir -p magpie-tencent-coding-plan
tar -xzf magpie-tencent-coding-plan-1.0.0-rc.2.tgz -C magpie-tencent-coding-plan --strip-components=1
magpie plugin add "$PWD/magpie-tencent-coding-plan"
```

仓库包含此版本后，也可运行 `magpie plugin add github:jerryliang122/magpie-tencent-coding-plan`。运行时无需安装额外依赖。

1. 打开 **腾讯套餐校准**。复制腾讯控制台提供的实际模型 ID，多个用逗号分隔。插件不预置未经确认的模型，截图中的 example-model 仅作示例。
2. 选择上游协议。默认 OpenAI Chat Completions 使用 `https://api.lkeap.cloud.tencent.com/coding/v3`，Anthropic Messages 使用 `https://api.lkeap.cloud.tencent.com/coding/anthropic`（请求端路径为 `/v1/messages`）。Magpie 负责客户端协议转换，同一时间使用一种上游协议。
3. 选择 Lite 或 Pro，填写三个窗口的**剩余次数**和北京时间下次周、月重置日期与时间。只有刚开通且未使用时才点「填入满额」。勾选确认后点「校准并保存全部设置」。
4. 在供应商中登录 Tencent Coding Plan，或运行 `magpie plugin login tencent-coding-plan`。在 Magpie 的密钥输入框填写专属 sk-sp- 密钥。不要将密钥填进模型、校准设置、命令参数或仓库。
5. 在用量卡片或 `magpie quota` 检查三个窗口。通过 `magpie models` 确认出现 `tencent-coding-plan/模型ID`。把这个成员加入路由组，避免通过另一个内置腾讯供应商绕过计数。

![校准页示例](docs/calibration.png)

## 如何选择路由

- 明确要求先用腾讯、再使用备用供应商时，将腾讯排第一，选择顺序路由 `order`。需要每次请求重新判断时设置 `stays=off`。严格会话绑定可能阻止自动切换。备用供应商可能产生额外费用。
- 需要根据余量选择时使用 `usage`。默认按付费套餐上报。
- 若要优先使用已付套餐内次数，打开「将套餐余量视作免费额度」，使用 `expiring`（免费额度按到期时间优先）或 `free-cheap`。单独的 `free` 策略依据模型免费标记，不读取该套餐开关。改变选项点「保存连接与路由」，不会重置余量。
- 任何窗口为零时，插件在发往腾讯前返回 429 和 Retry-After。多项耗尽取最晚恢复时间。宿主会缓存额度、会话选择和冷却时间。手动校准后用卡片的「重算本地余量」重新读取，必要时刷新或重启 Magpie。已进入冷却的路由不保证立刻切回。

## 估算规则

| 套餐 | 五小时上限 | 每个整点补充 | 每周 | 每订阅月 |
|---|---:|---:|---:|---:|
| Lite | 1,200 | 240 | 9,000 | 18,000 |
| Pro | 6,000 | 1,200 | 45,000 | 90,000 |

Lite 依照用户观察，Pro 的整点补充按上限的五分之一推算。比如零点满额调用 350 次后为 850，01:00 变成 1,090，02:00 达到 1,200。读取或请求时补算关机期间跨过的整点。周周期从填写的时间每七天重置，月周期保留填写的日期，短月取最后一天。若在短月首次校准，之后请核对原订阅日。

### 五小时窗口如何参与路由

Magpie 调用 `auth.usage` 时，插件返回当前真实的本地估算比例、无新增请求时预计回满的整点（`resetsAt`，已满时取下一整点）和可结转次数（`outlasts`）。五小时仍按 18,000 秒上报。整点只补一档，周、月窗口独立计算。若服务端明确表示套餐耗尽但周期不明，仍需手动校准。

以 Lite 为例，剩 850 次时下个整点可补 240 次，850 次都可以结转。剩 1,090 次时只能补 110 次，整点前使用 130 次也能在整点回满，因此按 960 次可结转上报。Magpie 支持结转的策略可以据此衡量应优先消耗的部分。这里假设期间没有其他调用，实际可用次数仍受周、月限制。

插件不会定时推送。Magpie 会在 `resetsAt` 到达时清零缓存的已用比例。例如 Lite 在 10:30 已用 300 次，预计 12:00 回满。11:00 重新读取时已用 60 次（5%），未刷新时可能仍显示旧值。耗尽时插件的本地重试时间仍按下一整点计算，宿主缓存可能延迟路由恢复。每次实际转发前都会在本地重新检查额度。

每次上游调用事务预扣一次，流式分片不重复扣。一次提问可能调用多次。明确的 400、401、402、403、404、413、422、429 拒绝回滚，结果不明的超时、中断和服务端错误保留预扣。普通限流不会清空余额。识别到明确耗尽时锁住对应窗口，无法判断周期的套餐耗尽需要手动校准。错误识别规则仍需真实返回样本验证。

本地数据库位于 `$XDG_DATA_HOME/tencent-coding-plan/quota.sqlite`，默认 `~/.local/share/tencent-coding-plan/quota.sqlite`。保存额度、结算时间和校准历史，不保存密钥和对话。插件选项只保存最近校准基准和连接选项。更换订阅、其他设备产生用量、丢失数据库或发现偏差时请重新校准。数据库异常时停止请求，关闭 Magpie 并备份数据库后再排查。多个登录共用一份额度。

## 开发与验证

```sh
bun install --frozen-lockfile
bun run check
bun run build
bun test tests
MAGPIE_HOST=/path/to/magpie/internal/plugin/host.js bun test tests/host.test.ts
python3 tests/gateway.py
CHROMIUM_PATH=/usr/bin/chromium node tests/page.cjs
bun pm pack
```

- 宿主测试使用上游 b16d0003f12fa524b1cbb0bb42a73ae9275100e4 的 host.js，未设置 MAGPIE_HOST 时跳过。网关测试需要 Linux、Python 3、Bun、Magpie CLI，临时复制插件并替换腾讯地址为本地服务。填入测试密钥，验证备用路由、周重置恢复、免费额度和 Messages 转换。Magpie 自身可能更新公共模型目录。
- 页面测试需要可供 Node 加载的 Playwright 和 Chromium，使用模拟 Magpie 桥接。设置 SCREENSHOT=1 可更新示例截图。
- 未实测腾讯真实账户、桌面端完整操作、真实 Claude Code 会话、GitHub 远程安装。发布前用合规的个人编程工具进行一次交互，核对实际模型、流式输出和三个窗口的扣减，观察整点恢复。不要用真实套餐跑自动测试。
