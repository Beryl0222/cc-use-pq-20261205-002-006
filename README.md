# 复数张量算子实验台

用合成复数格点复查衍射网络的 CPU 前向算子。验证候选的行列 FFT、频域传播、空间调制、阶段融合及分区能量读出。支持 Float32、Float64，参考路径使用 Float64 DFT。软件只模拟有限网格上的算子，不测量仪器。

## 启动

需要 Node.js 22。首次开发可按锁文件通过 `npm ci` 准备编译工具。运行 `npm run build`，再用 `node dist/cli.js --help` 查看命令。 `npm test` 运行数值和交付测试；`npm run acceptance` 运行合成实验并验证交付。

`fixtures/bench.json` 展示矩形网格、合成帧、传播和增益以及多个检测区域。各尺寸均是 2–128 的二次幂；长度和波长用米。坐标从零开始，区域右、下边界不包含在内。相位用弧度，空间频率使用整数频点。卷绕频点的 Nyquist 边界使用负号。传播采用周期网格，去除轴向公共相位，截止圆外的频率被滤掉。逆变换除以格点数。

- `inspect` 查看融合边界、常驻缓冲和理论运算量。 `verify` 将候选与无融合的 DFT 逐帧比较，`focus` 让指定阶段保留独立结果。
- `trace` 拆开每个阶段，查找能量约束与数值偏差首次失败的位置。 `mode` 用平面波帧检验传播、倾斜和增益的解析预期。部分裁切会产生多个频率，单频检查明确拒绝。
- `adjoint` 比较两个复数内积，检查空间和频域顺序的反转、共轭及归一化。报告中的额外探针缓冲独立于前向预算。
- `compare` 用同一组误差阈值比较候选精度、融合和预算，列出通过阈值的非劣解。 `measure` 在精度已通过时测量候选的批次执行时间，另列初始化和实际统计；不同机器上计时结果可以不同。
- `strategy` 为 Float32 设备上线给出选择性高精度运行策略：在 `memoryBytes` 上限内决定哪些帧/段保留 Float64 检查点或从可信起点重算 Float64 路径，并对最终总能量与每个区域（含暗区）分别裁决可靠性、定位到输入帧与运算段。带第二个参数（上次策略报告）时重放并比对精度决定摘要与规范化报告。别名 `precision`。
- `issue` 把原输入、报告和文件清单放进新目录，父目录须已存在。相同证据可重提。 `check` 校验文件及可选的独立清单 SHA-256。 `replay` 会重新执行实验并比对报告；以相同 Node 版本、平台和架构重放最可比。失败报告也能保留，其结论为 `passed: false`。
- 退出码 0 表示完成，2 表示用法、输入或文件错误（含预算连 Float32 必备核心都放不下的 `budget`），3 表示结果超差、策略存在 `unconfirmed`/`failed` 读出量或重放决定不一致。

能量定义为复数模方的总和。重叠区域各自计数，未观测能量只计算所有区域的并集之外。暗区为零时不给峰值和重心。 `memoryBytes` 计算候选实虚缓冲、FFT 计划及常驻传递表的字节数，独立参考、JSON 输入和输出另计。工作区须使用支持硬链接、同步和目录重命名的本地文件系统。

## 选择性精度策略（`strategy`）

`fixtures/cancellation.json` 是上线前精度策略的核对实验：三帧分别覆盖高能区（`high-energy` 脉冲）、弱信号（`weak-signal` 振幅 1e-4 平面波）和相位抵消（`cancel-pair` 用 `samples` 给出两个等幅平面分量在 `(2,1)` 暗格近完全相消的叠加）。链路为两段融合传播组 `wave-a/wave-b` 与 `wave-c/wave-d`、8 倍能量增益的 `boost`（`focus: ["boost"]` 使它成为独立升级边界）和 `steer` 倾斜；检测区含单格暗区 `dark-cell` 与全格 `lumen`。

`node dist/cli.js strategy fixtures/cancellation.json` 的报告分两层：

1. **离线侦察（探针缓冲不计入预算）**：锁步运行 Float64 参照（逐阶段 DFT）与基线精度的逐段诊断，记录每个读出量（`total`、`unobserved`、各区域）在每个阶段边界的能量误差、增量轨迹、归因段，以及两类标记：暗区均方根幅度比低于 `strategy.cancellationRatio` 的 `cancellation`，单段能量增益达到 `strategy.amplificationGain` 的 `amplification`（`boost` 的能量增益为 64）。
2. **预算化策略执行**：官方 Float32 候选按 `settings.memoryBytes` 完成全轨；对风险帧在预算内选择高精度路径：
   - `retain-checkpoint`：从可信 Float64 输入重算前缀，在升级边界保留一份 Float64 检查点（`retained` 列出 id、边界阶段、字节与来源），再从该同精度检查点重算风险段与后缀；
   - `recompute-input`：检查点成本放不下时，直接从原始模式填充的 Float64 起点整链重算；
   - `unconfirmed`：连最便宜的必要复查工作集（一个 Float64 实虚场加 Float64 FFT 计划，`budget.recheckBytes`）与基线峰值之和都超过预算时，相关读出量标 `unconfirmed`，报告 `passed: false`、`confirmation: "incomplete"`、退出码 3；
   - `none-needed`：基线已是 Float64 或所有读出量直接通过判据且无抵消风险。

每个读出量独立给出状态：`reliable`（低精度读数对照 Float64 探针满足判据）、`upgraded`（低精度不满足暗区/能量判据，预算内高精度路径重算后确认）、`unconfirmed`（预算不支持必要复查）、`failed`（高精度重算仍不满足判据）。暗区使用 `strategy.darkEnergy` 绝对能量判据（默认 1e-7），其余读出量沿用 `tolerances.energy` 的全局能量判据；`strategy.darkFraction`（默认 1e-3）界定暗区。结论的 `provenance` 同时给出帧 id 与归因/抵消/放大所在的分组和阶段 id，`trajectory` 保留逐段误差。高精度重算的起点只接受原始模式或同精度检查点；`PrecisionTrack.copyFrom` 遇到 Float32 场会以 `trust_origin` 拒绝，防止把已丢有效位的中间场升精度冒充可信起点。

预算核算为 `budget.peakBytes = lowPlan.peakBytes`（Float32 场、FFT 计划与按预算常驻的传递表）+ 风险帧高精度峰值（重算工作集，保留模式另加检查点），并保证 `peakBytes <= memoryBytes`；`budget.independentProbeBytes` 单列独立参照与诊断缓冲。把 `memoryBytes` 改为 1500 可观察回退到 `recompute-input`（峰值 1360），改为 900 可观察 `unconfirmed`（必要复查 696 字节无法容纳），低于 Float32 必备核心 408 字节时命令以 `budget` 错误退出码 2。报告不含时间与随机量，同一实验重复运行字节一致；`strategy EXPERIMENT.json PREVIOUS.json` 比对 `decisionDigest`（全部精度决定的规范 SHA-256）与整份报告哈希，任一不一致即退出码 3。`tests/strategy-lab.test.mjs` 与 `tests/acceptance.mjs` 覆盖上述边界、来源信任和重放一致性。
