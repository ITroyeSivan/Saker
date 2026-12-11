# dsh-mode-group (模式选择分组)

新建会话屏只显示 **Web 安全测试** 和 **通用对话** 两种 Saker 工作方式。旧会话仍可按原 preset 打开；案例、比赛和代码审计不再出现在新入口。

## 能力

- 模式 chip 单层平铺：`pentest` 显示为 Web 安全测试，宿主 `standard` 显示为通用对话。
- 数据与动作走 `connection.api.agentPresets`，语义与原生 seat 一致：选择 = 暂存 + 空白会话即应用；会话列表变化时补投。
- 视口自适应：悬停预览 + 点击固定，窄屏自动翻转/滚动，无其它界面改动。

## 组成

- `lib/client.js`：`conversation.compose` slot 上的选择 chip（含控制器与弹层定位）。
- `lib/index.js`：宿主半区占位（无宿主侧行为）。

## 相关

模式可见范围仍由 `dsh-saker` 的 `lib/preset-root.js` 决定；本插件只筛选新的创建入口，不删除旧 preset、旧会话或历史数据。

## 安装与卸载

作为 Saker 增量包随 `dsh plugin add` 安装；卸载即移除分组选择器，不影响平台内置模式选择。
