# 桌宠诗词内容不更新的修复（TTL 缓存 + 后台刷新）

2026-11-04 · 针对「桌宠在连续运行的情况下似乎不会更新诗词的内容」。

## 根因

旧实现由两个环节叠加导致长驻会话诗词永不更新：

1. **宿主端按自然日缓存**：`fetchedAt` 与「今天」比较，同一天内永远命中缓存，上游请求每自然日至多一次。
2. **客户端只取一次**：`loadPoem()` 在 `ensure()` 的 `started` 守卫内执行，页面不刷新就再也不会请求 `/api/poem`。

## 新机制

### 宿主端（lib/index.js）

- `poem.json` 的 `fetchedAt` 改记**纪元毫秒**；旧格式（字符串日期）无法通过形状校验，视为无缓存自动重新拉取，无需手工迁移。
- 读取策略为 **stale-while-revalidate + 单飞**：
  - 缓存未过期 → 直接返回缓存；
  - 已过期但有缓存 → **立即返回旧内容**，同时后台发起一次刷新（并发读取共享同一个 Promise）；刷新落盘后，下一次读取即返回新内容；
  - 无缓存 → 同步等待拉取（仅此一种情况会阻塞，属于冷启动）。
- 刷新失败只 `console.warn`，**绝不改写缓存文件**；写入仅在解析成功后发生。
- TTL 默认 **24 小时**，可用环境变量 `DSH_TOTORO_POEM_TTL_HOURS` 覆盖（支持小数，如 `0.5`；非法或 ≤0 回落 24 小时）。

### 客户端（lib/client.js）

- 原 `loadPoem()` 改为可重入的 `store.refreshPoem()`：并发调用共享一次请求；**内容未变化不 publish**，避免气泡展示途中因对象身份变化重启停留计时器。
- 触发点：气泡**出现**与**收起**的定时器回调各读一次——触发刷新的那一次气泡照常显示旧内容，符合「当次不阻塞、下次见新」的语义。
- 兜底：诗词仍为空时每 60 秒（`POEM_RETRY_MS`）慢速重试，网络或宿主瞬时故障恢复后无需重启/刷新即可重新出现气泡。

## 验证

- `node --check lib/index.js && node --check lib/client.js` 通过。
- 一次性冒烟测试（mock ctx + mock fetch，测后已删除）15 项断言全部通过：冷启动拉取落盘、TTL 内零请求、过期→回旧+后台刷新→下次回新、刷新失败缓存原样保留、冷启动上游失败降级 `{ poem: null }` 且不写缓存。

## 相关文件

- `lib/index.js`：`POEM_TTL_MS`、`readCachedPoem()`、`fetchPoem()`、`readPoem()`、`/api/poem` 路由
- `lib/client.js`：`POEM_RETRY_MS`、store 内 `refreshPoem()` / `refreshPoemSoon()`、气泡出现/收起触发点
- `README.md`：Daily poem 节、Routes、State 已同步 TTL 语义

## 追加：展开视图显示更新时间 + 手动刷新

2026-11-20 · 针对「在诗词展开后完整内容的最下方增加内容更新时间的显示，同时加入一个更新的图标或按钮，点击之后获取最新的内容并展示」。

- **只出现在展开视图**：页脚是 `poemView === 'full'` 分支的最后一行（`stamp` 节点），收起为引言时随整段完整内容一起卸载。页脚为 10px / 行高 14px，文字 `opacity 0.7`，与作者行同一层级；宽度沿用 1.8× 桌宠宽度、`maxHeight` 为宽度的 3/4，因此窄气泡里也不会撑破布局。
- **长诗也够得着**：`maxHeight` 只有 162px（默认 size 120），《咏荆轲》这类 15 行的诗会把页脚顶到折叠线以下，必须滚到底才能看到。因此页脚用 `position: 'sticky', bottom: 0` 钉在滚动容器底边——前提是它仍是该容器的直接子节点（外层 `overflowY: 'auto'` 的那个 div）。配套三点：自带 `background: var(--dsw-alias-toast-bg)` 遮住从下面经过的诗句；`margin: '0 -12px'` 配 `padding: '4px 12px 6px'` 让色块横向铺满，不露出两侧空隙；展开视图气泡的 `padding` 改为 `6px 12px 0`，底部那 6px 交给页脚，避免钉住时下方多出一条空隙。
- **时间来源**：`/api/poem` 的响应体新增 `fetchedAt`（纪元毫秒，未知为 `null`），客户端 `store.refreshPoem()` 将其单独 publish 到 `state.fetchedAt`；`formatStamp()` 用 `toLocaleString` 渲染成 `11/20 14:05` 这类紧凑格式，非有限值回落 `poem.updatedUnknown`。
- **刷新按钮**：文字符号 `↻`（客户端半身不含内联 SVG，保持一致）。点击读 `/api/poem?fresh=1`：宿主跳过 TTL、等待网络，`readPoem(force = true)` 直接 `await` 共享的 `refreshPoem()` 单飞，失败则回落到原缓存。按钮期间 `refreshing` 置位并降低不透明度，`aria-label`/`title` 走 `poem.refresh`。
- **事件隔离**：气泡自身 `onClick` 在引言/全文之间切换，所以按钮对 `click`、`pointerdown`、`dblclick` 三者都 `stopPropagation()`；否则点刷新会把气泡收起来。
- **同诗刷新仍显示新时间**：`poemSignature()` 忽略 `fetchedAt`，内容未变时不重新 publish `poem`（避免气泡停留计时器重启），但 `fetchedAt` 单独比较、单独 publish，因此「同一首诗 + 新时间」也能立刻反映。
- **强制读取不与普通读取合流**：`refreshPoem(true)` 遇到在飞的普通请求时，`return poemFetch.then(() => refreshPoem(true))` —— 串联而非同步递归，也不会把旧缓存的响应当作强制结果。

验证：`node --check` 两半通过；`zh.json`/`en.json` 键集合一致（各 23 个，含新增 `poem.*` 三项）；`curl -s "$DSH_WEB_URL/dsh-pet-totoro/api/poem"` 与 `?fresh=1` 均返回 `{ poem, fetchedAt }`。
