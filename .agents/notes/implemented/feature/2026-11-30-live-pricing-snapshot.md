# Agent Note: 用量估价改用公开价格快照

Status: implemented

## Problem

状态栏的费用估算原先用 `src/usage.js` 里写死的正则价格表。价格一变（新模型发布、旧模型降价），估算就悄悄出错。比如 `claude-opus-5-5` 的实际价格是 $4/$20 每百万 token，写死的表却按 opus-5 系列算成 $5/$25，偏高约 25%；`claude-haiku-5-5` 更是被算成 $1/$5，实际是 $0.10/$0.50。缓存读取价格也不总是输入价的 0.1 倍。Anthropic 没有公开的价格 API，所以没有“官方接口”可以直接接。

## Decision

- 价格来源是 LiteLLM 的 `model_prices_and_context_window.json`（ccusage 也用它），地址可通过 `claudeTerminal.usage.pricingUrl` 修改。设为空字符串就完全不联网。
- `src/pricing.js` 负责下载并精简这份快照：只保留**官方价**，即厂商自家 API 对自家模型的报价，换算成每百万 token 的美元价。官方来源是 `OFFICIAL` 表中“LiteLLM provider + 模型家族正则”的组合，例如 `anthropic`→`claude-`、`openai`→`gpt-|o\d…`、`gemini`→`gemini-|gemma-`、`deepseek`、`xai`→`grok-`、`moonshot`→`kimi-`、`zai`→`glm-`、`dashscope`→`qwen…`、`mistral`、`minimax`、`volcengine`→`doubao-` 等。厂商对别家模型的转售（如 DashScope 上架 DeepSeek、Mistral 上架 GLM），以及 Bedrock、Azure、OpenRouter、Novita 等云厂商和网关的报价，一律不用。只收文本模型（`mode` 为 chat/responses/completion）。读取的字段有 `cache_creation_input_token_cost`、`cache_creation_input_token_cost_above_1hr`、`cache_read_input_token_cost` 和 `*_above_200k_tokens` 长上下文价格。快照缺缓存价时，Claude 按 Anthropic 公布的倍率补（写 1.25×、1 小时写 2×、读 0.1×），其他厂商按输入原价计，不套用别家的折扣规则。同一官方 id 有 `provider/model` 重复条目时，以不带前缀的条目为准。
- 模型 id 先统一规范化：去掉 `us.anthropic.` 这类云前缀、`-v1:0` 版本后缀和 `[1m]` 标记。查找顺序是：精确匹配，然后去掉日期后缀再匹配，最后只接受“已知 id + `-YYYYMMDD`”形式的前缀。`claude-opus-5-5` 永远不会回落到 `claude-opus-5` 的价格。
- 价格优先级是 `usage.customPricing` > 快照 > 内置表。内置表只作离线兜底。
- 精简后的表缓存在 `~/.claude/claude-terminal-state/prices.json`，所有窗口共用，卸载时随状态目录一起删除。缓存超过 24 小时才重新下载；下载失败时保留旧表，并且一小时内不再重试。

## Alternatives considered

- **继续手工维护内置表** — 最强理由：零网络依赖，结果可预测。否决原因：每次调价或发新模型都要发一个扩展版本，在用户更新之前估算一直是错的。这次的问题本身就是这样产生的。
- **models.dev 的 `api.json`** — 同样是社区维护、覆盖面广。否决原因：Claude Code 生态（ccusage）已经事实上以 LiteLLM 为准，而且 LiteLLM 有 1 小时缓存写入、200k 以上长上下文这些计费字段，正好是估算需要的。如有需要，用户仍可通过 `pricingUrl` 指向其他同格式快照。
- **每次刷新状态栏都实时拉取** — 价格最新。否决原因：快照约 5 MB，而价格一天变动不了几次。按天刷新再加磁盘缓存已经足够。
- **没有官方价时退而用云厂商或网关的报价** — 最强理由：覆盖面更大，能给更多模型标价。否决原因：转售价与厂商定价不同（例如 Bedrock 区域加价、网关加成），混进来会让同一个模型因调用路径不同而显示不同价格。用户明确要求只用官方定价规则。没有官方价的模型保持“price unknown”，需要时用 `customPricing` 补。

## Consequences

- **收益**：新模型和调价只要上游快照更新就会自动生效，不必发新版本。缓存和长上下文按真实价格计费。
- **代价与已知上限**：多了一个外部依赖，数据正确与否取决于 LiteLLM 社区的维护。如果快照字段改名，估算会静默回落到内置表。若上游改成别的格式，或出现长期错价，需要重新评估数据源。估算依然是“公开 API 列表价”口径，不反映订阅或云厂商的实际账单。`OFFICIAL` 表需要人工维护：新厂商上线，或厂商改了 LiteLLM provider 名、出了新的模型家族前缀时，要补进表里，否则这些模型会显示“price unknown”。

## Verification

`test/core.test.js` 里的 `price snapshot`、`price lookup`、`cost uses custom > snapshot > built-in`、`price book` 四个用例覆盖了解析、id 规范化、优先级、长上下文价格、缓存和失败重试。这些用例在 GitHub Actions CI 中运行。
