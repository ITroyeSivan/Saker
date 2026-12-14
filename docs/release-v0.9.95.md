# Saker 0.9.95

这次补丁修复报告预览在官方 Desktop 中的读取失败。

## 报告预览

- `delivery.bundle` 不再直接读取宿主 ctx 上未注入的 `authorizeDelivery`。
- 先通过 `ctx.get('authorizeDelivery')` 尝试读取，缺失或宿主代理拒绝时按“无授权钩子”处理。
- 预览、下载和项目导出继续使用原有快照与权限校验；本次只修复宿主代理上下文导致的 400。

## 验证

- 新增代理上下文回归：ctx 在读取未知属性时抛错，`delivery.bundle` 预览仍能返回快照。
- 真实任务详情打开「导出报告」后能进入预览，不再显示 `cannot get property "authorizeDelivery" without inject`。

## 兼容性

- 不改变任务、发现、资产、知识、方法或 MCP 配置格式。
- 已保存的预览快照、普通报告和归档轮读取行为不变。

## 升级注意

- 覆盖安装后需要重新打开 Desktop 以加载新插件。
