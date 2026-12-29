<div align="center">

# Saker

**DeepSeek Harness Desktop 的安全测试工作台**

![Version](https://img.shields.io/badge/version-0.9.124-6D5DF6)
![Host](https://img.shields.io/badge/dsh%20Desktop-0.3.0--rc.4-2563EB)
![Platform](https://img.shields.io/badge/platform-Windows-111827)
![License](https://img.shields.io/badge/license-MIT-0F766E)

</div>

[![Saker 总览](docs/media/overview-20261210.png)](docs/media/overview-20261210.png)

Saker 是 DeepSeek Harness Desktop 的插件，用来做 Web 安全测试。它把一轮测试的目标、方法、模块、角色、请求、发现和资产关系留在任务里；会话结束、上下文压缩或换人接手后，这些记录仍按当时的版本打开。

会话、模型、权限、工作区和 MCP 由 dsh 管理。新会话选择 Saker 后填写目标即可开始；选择通用对话则只使用 dsh 原生能力，不加载 Saker 方法。

## 为什么做 Saker

安全测试做到后面，真正麻烦的是几天后还能不能解释清楚：

- 当时用的是哪个方法，选了哪些模块？
- 这条发现对应哪份请求、哪个身份、哪个版本？
- 哪些接口已经测过，哪些还没测，哪些被什么条件挡住？
- 人有没有复核过，哪次判断被推翻？

聊天记录会丢失，临时文件会散落在不同目录，模型的上下文也会被压缩。Saker 把这些东西写进任务，对话关掉后仍能按版本打开。

## Saker 怎么做

### 发现回到原件

攻击图把材料、请求、回执、检查、发现和复核按引用关系连起来。点一个发现，可以一路打开它引用的请求、响应和检查；返回时节点、缩放和视野不变。历史轮只读当时的材料、请求和发现，不用当前轮的数据顶替。

没有原件、没有独立复现的结论只进待核对队列，不会自动变成“已验证”。

[![攻击图](docs/media/attack-graph-20261210.png)](docs/media/attack-graph-20261210.png)

### 资产图看的是缺口

资产图把主机、服务、接口和检查放在同一张图里，已测、未测和受阻分开标记。它不把“资产数量”当覆盖，也不在没有已知分母时给出覆盖率。

从接口节点可以打开对应的请求和回执；从回执可以回到原节点。图和表使用同一份执行记录，不维护两套结论。

[![资产图](docs/media/asset-graph-20261210.png)](docs/media/asset-graph-20261210.png)

### 角色按障碍定义

角色按当前障碍定义，职责、目标、工具范围和交付要求都可以改。角色有版本、实例、工作项、消息、停止和释放状态；根任务管范围、并发、预算和回收。

需要并行处理不同障碍时才创建角色，不需要时主代理自己完成。

### 方法管流程，模块管测试

「Web 安全测试」方法规定一次测试怎么推进：授权与目标、信息收集、JS/API 分析、攻击面、最小验证、证据复核和停止条件。

模块给出具体测试合同：输入、前置能力、正常对照、测试矩阵、证据、误报排除和完成条件。方法不写 payload，模块不重复流程。两者都有版本，旧引用按 ID 和版本回读。

当前目录有 54 个模块，按当前事实选择，不一次加载全部正文。个人副本保留来源模块，可以调整各自的字段映射、时间阈值、渠道表或关闭规则等参数；重算由本地判定器完成，旧版本和内置版本保持不变。

## 知识库

知识库分开显示随包资料、本机历史资料、公共导入和当前项目。模型按需查询，引用保留来源、修订、日期和适用条件。

命中公告、复核记录或内置资料，只说明存在相关材料；漏洞是否成立仍要看当前轮的原件和复现。知识与证据分开保存。

知识库还提供“交接文档”和“过程审计”：交接文档保留版本、变化、待核、来源与旧版本，支持并发编辑、丢回包核对、只读控制、预览和下载前校验；过程审计只读核对调用与消息分母、来源、双源事件、版本区段、能力归因、单位分栏、快照与更正记录。

## 一次任务怎么走

1. 新建会话，选择 **Web 安全测试**，填写目标、授权范围、已有材料和要确认的问题。
2. 模型读取当前事实，选择方法和模块；请求、响应和工具结果写入当前轮次。
3. 在工作台查看执行记录、测试路径、发现和资产覆盖。
4. 发现引用原件；没有原件或没有独立复现的结论进入待核对队列。
5. 人工复核后预览报告，再导出。

需要普通对话时选择 **通用对话**。该模式不注入 Saker 方法，也不会自动创建测试任务。

<table>
  <tr>
    <td width="50%"><img src="docs/media/work-mode-20261210.png" alt="工作方式菜单"></td>
    <td width="50%"><img src="docs/media/prompt-sheet-20261210.png" alt="提示词模板浮层"></td>
  </tr>
  <tr>
    <td align="center"><sub>Web 安全测试 / 通用对话</sub></td>
    <td align="center"><sub>提示词模板在输入框上方打开</sub></td>
  </tr>
</table>

## 安装

当前版本 **0.9.124**。

需要 Windows、官方 DeepSeek Harness Desktop **0.3.0-rc.4**（同时保留 0.2.x、0.3.0-rc.1、0.3.0-rc.2 与 0.3.0-rc.3 的兼容声明）和安装器所用 Node.js **24.9+**。新配置首次启动可能要求用户本人完成官方登录或配置 API Key；Saker 不代办登录，也不复制或替代用户凭据。

1. 下载并解压 `Saker-0.9.124-desktop.zip`。
2. 打开一次官方 Desktop，完成模型配置，然后完全退出。
3. 在解压目录执行：

```powershell
node scripts/install-desktop.mjs --desktop-dir "C:/实际安装目录/DeepSeek Harness" --check
node scripts/install-desktop.mjs --desktop-dir "C:/实际安装目录/DeepSeek Harness"
```

内网环境可在命令后加 `--offline`。安装器会先核对 11 个包是否包含全部运行时依赖，确认无外部下载后再调用官方桌面命令；缺项会在改动 profile 前直接报出。

安装完成后，继续从原有的官方 **DeepSeek Harness** 桌面快捷方式启动。安装器不再创建 Saker 专属快捷方式，并会移除历史遗留的 `Saker (dsh Desktop).lnk`。

完整安装、升级和回退说明见 [docs/getting-started.md](docs/getting-started.md)。

## 工具与权限

Saker 沿用 dsh 的工具权限和 MCP 接入方式。MCP 工作台里的每个服务器可以单独选择直连、代理或按工具数量自动决定。工具多的服务器通常走代理入口：

```text
mcp_search → 查找 server / tool / 参数
mcp_call   → 调用选中的工具
```

未连接或读取失败时，工作台会把状态显示为未知，不会把上一次的目录当成当前可用工具。直连服务器会以 `mcp__<名称>__<工具>` 直接出现在工具列表。

目标请求、浏览器、扫描器和 MCP 动作受任务范围、网络开关、只读模式和额度限制；base64、URL 编码等不访问目标的工具单独放行。实际工具数量以工作台「工具清单」和「设置 → MCP 工作台」的当前状态为准。

## 边界

Saker 只用于自有系统、靶场或获得明确授权的安全测试。

任务范围、速率、只读和停止条件应在开始前设置。没有证据的发现进入待核对队列；未测、受阻和未知项保留在结果中，不会自动标记为已完成。

相关文档：[使用边界](docs/boundaries.md) · [安全模型](docs/host-capabilities.md)

## 离线示例

[docs/demo/README.md](docs/demo/README.md) 提供正常、缺证、未归属、受阻和更正五类合成输入及预期输出。示例不联网、不调用模型，也不写入日常库。

## 开发

```powershell
pnpm install
node scripts/build-client.mjs
node scripts/run-all-tests.mjs
```

发布包构建：

```powershell
node scripts/pack-all.mjs
node scripts/pack-desktop-release.mjs
```

目录说明：[架构](docs/architecture.md) · [开发说明](docs/development.md)

## 版本

更新日志：[0.9.124](docs/release-v0.9.124.md)

问题反馈：[GitHub Issues](https://github.com/ITroyeSivan/Saker/issues)

## 参考

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)：宿主、会话、模型和插件运行时。
- [ARTEX](https://github.com/ITroyeSivan/ARTEX)：任务、执行、发现和资产的信息组织参考。
- [sapper-v2](https://github.com/N1nEmAn/sapper-v2) / [SapperLens](https://github.com/inwpu/SapperLens/blob/eebd7ce31c5d6620f1e760b80de774484568c94b/README.md)：复盘、交接和可追溯判断的参考。

## License

[MIT](LICENSE)
