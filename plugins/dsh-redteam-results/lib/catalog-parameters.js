import { createHash } from 'node:crypto'

function field(key, label, type, defaultValue, description, extra = {}) {
  return { key, label, type, default: defaultValue, description, ...extra }
}

// Personal copies may tune only the parameters listed here. The evaluator
// remains deterministic and local: every parameter changes recorded output or
// a clearly documented decision rule, never an external request or payload.
export const MODULE_PARAMETER_SPECS = Object.freeze({
  'scope-attribution': [
    field('orgAliases', '组织别名', 'textMap', {}, '把别名映射到同一个组织 ID；同一组织的别名区间不会互相冲突。'),
  ],
  'asset-discovery': [
    field('fieldMap', '字段映射', 'textMap', {}, '键为规范字段（如 resourceId），值为原始字段名（如 asset_id）。'),
  ],
  'subdomain-discovery': [
    field('trimTrailingDot', '尾点归一', 'boolean', true, '开启时 example.invalid. 与 example.invalid 归为一组；关闭时保留尾点差异。'),
  ],
  'dns-origin-analysis': [
    field('evaluatedAt', '评估时点', 'text', '', '可选 ISO 时间；设置后会覆盖输入里的 at 作为评估时点。'),
  ],
  'service-discovery': [
    field('environmentMap', '环境映射', 'textMap', {}, '把目录与服务的环境别名映射到同一规范值。'),
  ],
  'web-liveness': [
    field('maxAgeMinutes', '有效分钟数', 'number', null, '覆盖输入阈值；超过后只能标为记录过期。', { nullable: true, min: 0 }),
  ],
  'surface-discovery': [
    field('deprecatedStatuses', '废弃状态词', 'textList', ['deprecated'], '状态落入此表的路由按已废弃处理。'),
  ],
  'content-discovery': [
    field('caseSensitive', '路径大小写敏感', 'boolean', true, '关闭后按小写路径比较清单与包内容。'),
  ],
  'js-analysis': [
    field('aliasMap', '别名映射', 'textMap', {}, '键为前端别名 ID，值为契约中的规范 ID。'),
  ],
  'api-schema-analysis': [
    field('operationRenames', '操作重命名表', 'textMap', {}, '键为新操作名，值为旧操作名；映射后同名操作会按重复项暂停。'),
  ],
  'fingerprint': [
    field('ecosystemMap', '生态映射', 'textMap', {}, '把声明与制品里的生态别名映射到同一规范值。'),
  ],
  'public-source-research': [
    field('validityDays', '有效期天数', 'number', null, '可选；按核对或发布日期判断参考文献是否仍在有效期。', { nullable: true, min: 0 }),
    field('evaluatedAt', '评估时点', 'text', '', '可选 ISO 时间；用于有效期判断。'),
  ],
  'material-parse': [
    field('columnMap', '解析映射', 'textMap', {}, '把原始列名映射到规范列名，例如 uid → id。'),
  ],
  'business-map': [
    field('roleAliases', '角色同义词', 'textMap', {}, '把角色同义词映射到规范角色后再检查冲突。'),
  ],
  'nday-match': [
    field('channelMap', '渠道映射', 'textMap', {}, '把公告与组件渠道别名映射到同一发行渠道。'),
  ],
  'change-research': [
    field('changeMap', '内部变更单映射', 'textMap', {}, '键为内部变更单号，值为对应提交修订。'),
  ],
  'component-applicability': [
    field('configKeyAliases', '配置键别名', 'textMap', {}, '键为条件 ID，值为配置对象中的实际键名。'),
  ],
  'version-reproduction': [
    field('ignoredEnvironmentTags', '忽略环境标签', 'textList', [], '这些环境差异不阻断两版复现比较。'),
  ],
  'variant-research': [
    field('branchMap', '分支映射', 'textMap', {}, '把分支别名映射到规范分支后再检查重复。'),
  ],
  'template-check': [
    field('defaultFormatVersion', '默认展示模板', 'text', '', '报告缺少 formatVersion 时使用该模板版本。'),
  ],
  'identity-compare': [
    field('roleDisplayNames', '角色显示名', 'textMap', {}, '键为角色 ID，值为界面显示名称。'),
  ],
  'auth-session-test': [
    field('clockSkewSeconds', '允许时钟误差', 'number', 0, '仅忽略在此秒数以内的状态时间偏差。', { min: 0, max: 86400 }),
  ],
  'api-contract-test': [
    field('fieldAliases', '字段命名别名', 'textMap', {}, '把字段别名映射到规范字段后再合并观察类型。'),
  ],
  'injection-test': [
    field('specVersion', '内部规范版本', 'text', '', '设置后只采信带有该规范版本的测试条目。'),
  ],
  'client-side-test': [
    field('whitespacePolicy', '空白等价规则', 'enum', 'preserve', 'preserve 原样比较；trim 去两端；collapse 合并连续空白。', { values: ['preserve', 'trim', 'collapse'] }),
  ],
  'server-fetch-test': [
    field('policyVersionAliases', '策略版本别名', 'textMap', {}, '把策略版本别名映射到同一版本；版本不一致时停止比较。'),
  ],
  'file-boundary-test': [
    field('allowedArtifactKinds', '允许保留的产物类型', 'textList', [], '非空时，残留产物类型超出列表会单独标出。'),
  ],
  'business-logic-test': [
    field('allowedTransitions', '允许的状态迁移', 'textMap', {}, '键为起始状态，值为逗号分隔的允许目标状态。'),
  ],
  'protocol-boundary-test': [
    field('ignoredFields', '允许忽略的展示字段', 'textList', [], '这些字段不参与语义差异比较。'),
  ],
  'config-exposure-test': [
    field('layerOrder', '配置层顺序', 'textList', [], '缺少数字 order 时按此列表从低到高确定优先级。'),
  ],
  'crypto-transport-test': [
    field('warningDays', '提醒天数', 'number', null, '覆盖证书到期提醒阈值。', { nullable: true, min: 0 }),
  ],
  'ai-app-test': [
    field('categoryMap', '类别表', 'textMap', {}, '把预期与实际类别别名映射到规范类别后再评价。'),
  ],
  'targeted-verify': [
    field('ticketStatusMap', '工单状态词表', 'textMap', {}, '把工单状态词映射为 passed / failed / blocked / skipped。'),
  ],
  'impact-proof': [
    field('windowMinutes', '统计窗口分钟', 'number', null, '只统计窗口内的确认与疑似事件。', { nullable: true, min: 0 }),
    field('now', '统计时点', 'text', '', '可选 ISO 时间；未设时使用当前时间。'),
  ],
  'response-diff': [
    field('ignoreFields', '忽略字段表', 'textList', [], '与输入 ignoreFields 合并，这些路径不计为业务差异。'),
  ],
  'evidence-review': [
    field('reviewerRoles', '复核角色', 'textList', [], '非空时仅允许 input.reviewerRole 落在这些角色中。'),
  ],
  'local-retest': [
    field('ticketMap', '工单映射', 'textMap', {}, '键为外部工单号，值为内部问题 ID；用于核对两者指向同一问题。'),
  ],
  'result-summary': [
    field('groupBy', '分组显示维度', 'enum', 'group', 'group 沿用输入分组；owner 按来源 owner 重新分组。', { values: ['group', 'owner'] }),
  ],
  'code-audit': [
    field('fileRenameMap', '文件重命名映射', 'textMap', {}, '键为旧路径，值为重命名后的当前路径。'),
  ],
  'project-check': [
    field('ownerMap', '负责人映射', 'textMap', {}, '把负责人别名映射到同一规范负责人；同 ID 异负责人会暂停。'),
  ],
  'ctf-solve': [
    field('scoreScale', '分值换算', 'number', 1, '有效得分乘以该系数后展示。', { min: 0, max: 1000 }),
    field('competition', '赛制名称', 'text', '', '随结果返回的赛制展示名。'),
  ],
  'js-resource-discovery': [
    field('buildDirectoryMap', '构建目录映射', 'textMap', {}, '把资源目录别名映射到规范构建目录。'),
  ],
  'js-chunk-discovery': [
    field('buildAliases', '构建别名', 'textMap', {}, '把路由的构建别名映射到清单中的规范构建 ID。'),
  ],
  'sourcemap-recovery': [
    field('allowedLicenseSources', '许可来源', 'textList', [], '除 allowed 外，也接受这些明确批准的许可来源。'),
  ],
  'js-deobfuscation': [
    field('stageLabels', '构建阶段标签', 'textMap', {}, '键为原始 stage，值为展示用的构建阶段标签。'),
  ],
  'secret-assessment': [
    field('closeReviewStates', '关闭规则', 'textList', ['passed'], '吊销后只有复核状态在此列表时才标为已处置。'),
  ],
  'jwt-analysis': [
    field('issuerAliases', '发行方别名', 'textMap', {}, '把发行方别名映射到规范发行方。'),
  ],
  'traffic-analysis': [
    field('timePrecision', '时间显示精度', 'enum', 'ms', 'ms / s / minute 仅影响返回时间显示。', { values: ['ms', 's', 'minute'] }),
  ],
  'ad-recon': [
    field('orgAliases', '组织别名', 'textMap', {}, '把主体里的组织别名映射到规范组织 ID。'),
  ],
  'ad-path-review': [
    field('allowedSyncDelayMinutes', '容许同步时长分钟', 'number', null, '审批撤销到登记停用的延迟不超过该值时视为已同步。', { nullable: true, min: 0 }),
  ],
  'host-posture': [
    field('baselineVersion', '基线版本选择', 'text', '', '输入缺少基线或标为 latest 时使用此基线版本。'),
  ],
  'internal-service-review': [
    field('businessGroup', '业务组别', 'text', '', '非空时只核对这个业务组的服务。'),
    field('serviceGroups', '服务归属组', 'textMap', {}, '键为 resourceId，值为业务组别。'),
  ],
  'credential-policy-audit': [
    field('priorityMap', '优先级配置', 'numberMap', {}, '把 P1 / high 这样的优先级词映射为数字。'),
  ],
  'network-path-check': [
    field('maxAgeMinutes', '过期时间分钟', 'number', null, '覆盖输入中的健康记录有效期。', { nullable: true, min: 0 }),
  ],
})

const SPEC_KEYS = new Map(Object.entries(MODULE_PARAMETER_SPECS).map(([id, specs]) => [id, specs.filter(row => row && typeof row === 'object' && !Array.isArray(row))]))

function fail(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_DEFINITION' })
}

function cleanText(value, limit = 240) {
  return String(value ?? '').trim().slice(0, limit)
}

function textMap(value, label) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) fail(label + ' 必须是对象')
  const entries = Object.entries(value)
  if (entries.length > 100) fail(label + ' 最多 100 项')
  const out = {}
  for (const [rawKey, rawValue] of entries) {
    const key = cleanText(rawKey, 160)
    const next = cleanText(rawValue, 240)
    if (!key || !next) fail(label + ' 的键和值都不能为空')
    out[key] = next
  }
  return out
}

function numberMap(value, label) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) fail(label + ' 必须是对象')
  const entries = Object.entries(value)
  if (entries.length > 100) fail(label + ' 最多 100 项')
  const out = {}
  for (const [rawKey, rawValue] of entries) {
    const key = cleanText(rawKey, 160)
    const next = Number(rawValue)
    if (!key || !Number.isFinite(next)) fail(label + ' 的键不能为空，值必须是有限数字')
    out[key] = next
  }
  return out
}

function textList(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail(label + ' 必须是字符串数组')
  if (value.length > 50) fail(label + ' 最多 50 项')
  return [...new Set(value.map(item => cleanText(item, 240)).filter(Boolean))]
}

export function moduleParameterSpecs(moduleId) {
  return (SPEC_KEYS.get(String(moduleId || '')) || []).map(row => ({ ...row, default: structuredClone(row.default) }))
}

export function defaultModuleParameters(moduleId) {
  const out = {}
  for (const spec of SPEC_KEYS.get(String(moduleId || '')) || []) out[spec.key] = structuredClone(spec.default)
  return out
}

export function normalizeModuleParameters(moduleId, input) {
  const specs = SPEC_KEYS.get(String(moduleId || ''))
  if (!specs) return {}
  const source = input === undefined || input === null ? {} : input
  if (typeof source !== 'object' || Array.isArray(source)) fail('模块参数必须是对象')
  const known = new Set(specs.map(row => row.key))
  for (const key of Object.keys(source)) if (!known.has(key)) fail('未知的模块参数：' + key)
  const out = {}
  for (const spec of specs) {
    const raw = source[spec.key] === undefined ? structuredClone(spec.default) : source[spec.key]
    if (raw === null && spec.nullable) { out[spec.key] = null; continue }
    if (spec.type === 'text') out[spec.key] = cleanText(raw, 240)
    else if (spec.type === 'boolean') {
      if (typeof raw !== 'boolean') fail(spec.label + ' 必须是 true 或 false')
      out[spec.key] = raw
    } else if (spec.type === 'number') {
      const number = Number(raw)
      if (!Number.isFinite(number)) fail(spec.label + ' 必须是有限数字')
      if (spec.min !== undefined && number < spec.min) fail(spec.label + ' 不能小于 ' + spec.min)
      if (spec.max !== undefined && number > spec.max) fail(spec.label + ' 不能大于 ' + spec.max)
      out[spec.key] = number
    } else if (spec.type === 'enum') {
      const value = cleanText(raw, 80)
      if (!spec.values.includes(value)) fail(spec.label + ' 只能是 ' + spec.values.join(' / '))
      out[spec.key] = value
    } else if (spec.type === 'textList') out[spec.key] = textList(raw, spec.label)
    else if (spec.type === 'textMap') out[spec.key] = textMap(raw, spec.label)
    else if (spec.type === 'numberMap') out[spec.key] = numberMap(raw, spec.label)
    else fail('不支持的参数类型：' + spec.type)
  }
  return out
}

export function hasCustomModuleParameters(moduleId, input) {
  const normalized = normalizeModuleParameters(moduleId, input)
  const defaults = defaultModuleParameters(moduleId)
  return JSON.stringify(normalized) !== JSON.stringify(defaults)
}

export function moduleParameterDigest(moduleId, input) {
  const normalized = normalizeModuleParameters(moduleId, input)
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}
