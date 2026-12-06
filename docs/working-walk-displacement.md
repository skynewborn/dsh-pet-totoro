# 工作状态走动改为真实位移

2026-11-06 · 针对「工作中（working）状态的 Totoro 只是原地播放走路动画，没有位移」。

## 现象

会话处于 `running` 时，桌宠停在原地播放第 7 行（`running`）走路动画，并用
`scaleX(-1)` 镜像出向左的版本；方向每 3.2–8 秒在 400 ms 的 `idle` 过渡里翻转，
但整只宠物从未移动过。

## 原因

位移机制只存在于 `useIdleQuirks`（待机散步）里：它测量到 overlay 边缘的余量、
用 rAF 直接改写 wrapper 的 `style.left`、走完折返并回到原位。工作状态用的
`useWorkFacing` 只维护 `facing` / `turning` 两个状态，没有任何位置写入，所以
只能原地播放。

## 实现

- **抽出共用走动驱动 `createWalkDriver`**：负责三件事——测量 `base` 到 overlay
  左右边缘的余量（非对称，靠近边缘时一侧几乎没有空间）、把 `base% + offset`
  写进 wrapper 的 `left`、用 rAF 以恒定速度把 offset 步进到目标值。待机散步与
  工作走动现在共用同一套测量/绘制/夹取逻辑，速度常量合并为 `WALK_SPEED`。
- **新增 `useWorkWalk`**：工作状态持续走动。每一段（leg）走 1.5–3.5 个字宽，
  但总位移被 `WORK_RANGE_CELLS`（默认 1.5）限制在摆放位置左右各 1.5 个字宽以内，
  并继续受 overlay 边缘余量裁剪；到点后用与待机散步相同的 400 ms `idle` 节拍转身，
  再向另一侧走，如此往复直到会话不再 `running`。向右用第 7 行原图，向左是该行的
  镜像；过渡帧与手势姿势不镜像。
- **工作结束走回原位**：摆放位置（`position`）永不因走动而改变。会话结束时若
  offset 不为 0，桌宠继续保持第 7 行走路姿势走回放置点，offset 归零后才停；多次
  工作不会累计漂移，用户设定位置也不被改写。实现要点：驱动实例在宠物生命周期内
  只创建一次（`useRef`），offset 因此能跨「工作结束 → 走回」「手势暂停 → 继续」
  「工作再次开始」延续；效果只按 `[working, dragging, gesturing, size]` 重跑。
- **手势只是暂停**：点击手势期间停止步进但保留 offset，手势结束从原地继续走；
  只有拖动才会 `reset()`（吸附回摆放点）。
- **拖动优先**：`useIdleQuirks` / `useWorkWalk` 都因 `dragging` / 手势而挂起。
  拖动开始时 `onPointerDown` 先通过 `stopWalk` ref **同步**停掉 rAF，再吸附回
  `position` 并测量拖拽偏移——React 的 effect cleanup 是被动的，晚一帧就会把
  走动位移重新画上去，盖掉吸附结果。
- `prefers-reduced-motion` 下仍不位移（精灵帧本身被冻结，移动会读成滑动）。

## 验证

`node --check lib/index.js && node --check lib/client.js` 通过。

另用一次性 headless 冒烟脚本（真实 `lib/client.js` + 极简 React 运行时 +
假 overlay DOM + 虚拟时钟，测后未入库）跑了 22 项断言，全部通过，覆盖：

- 待机停在保存位置、播放第 0 行；
- `running` 后真实位移（2 秒 52 px）、持续走动、第 7 行、向左时镜像且只有走路行被镜像；
- 长跑 48 秒后位移始终在摆放点 ±1.5 个字宽内（实测 [-180.0, +87.8] px，
  右侧先被 overlay 边缘的 87.8 px 余量裁掉），中心点也始终留在 overlay 内；
- 一段之内出现 `idle` 转身节拍；
- 工作结束（offset -9.2 px）后走回摆放点，最终精确回到 1452.2 px、停住不动，
  走回过程全程 row 7（不会 idle 图平移），且不写 `/api/config`；
- 工作中拖动：同步停走、吸附回 base、松手后继续走；
- 待机散步仍然走出再回到原位（peak 87.8 px，回到 home）；
- 散步去程/回程各自播放 row 1/2（各 210 帧），不会出现「idle 图平移」。

## 修复记录

**2026-11-06 回程滑行**：抽出 `createWalkDriver` 后，走动只负责位移，姿势改由调用方
按段设置。待机散步只在去程 `setQuirk('running-right'/'running-left')`，回程那段
一直带着转身时的 `idle` 姿势，于是回程变成「idle 图平移」。修复为回程启动前按
`-direction` 重设 `running-left`/`running-right`；`useWorkWalk` 的每段本来就会
重设 `turning: false` + 新朝向，没有此问题。冒烟脚本补了一条回归断言：散步期间
每段移动的帧必须是 row 1/2，连续 3 帧以上「moving 且 row 0」即失败（修复前整段
回程都会命中）。

## 相关文件

- `lib/client.js`：`createWalkDriver`、`useWorkWalk`、`useIdleQuirks`、
  `WALK_SPEED`、`WORK_LEG_*`、`WORK_RANGE_CELLS`、`stopWalk`
- `README.md`：running 走动段落与待机散步段落
- `AGENTS.md`：走动驱动的 render 纯净性规则与 transient offset 规则
