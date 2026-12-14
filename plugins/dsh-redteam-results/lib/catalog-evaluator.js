// Deterministic local evaluators for catalog modules. These functions never
// touch the network; they only reconcile already-imported, typed fixtures.
import {
  defaultModuleParameters,
  hasCustomModuleParameters,
  moduleParameterDigest,
  normalizeModuleParameters,
} from './catalog-parameters.js'

function text(value) {
  return String(value ?? '').trim()
}

function keyOf(row, orgId, environment) {
  const resourceId = text(row?.resourceId)
  if (!resourceId) return ''
  return [text(row?.orgId) || orgId, text(row?.environment) || environment, resourceId].join('\u0000')
}

function rowRefs(rows) {
  return rows.map(row => ({
    sourceRow: Number(row?.sourceRow) || 0,
    ownerId: text(row?.ownerId),
    resourceId: text(row?.resourceId),
  }))
}

function validAt(row, snapshotAt) {
  const at = Date.parse(text(snapshotAt))
  const from = Date.parse(text(row?.validFrom))
  const to = Date.parse(text(row?.validTo))
  if (!Number.isFinite(at)) return false
  if (Number.isFinite(from) && at < from) return false
  if (Number.isFinite(to) && at >= to) return false
  return true
}

export function evaluateAssetDiscovery(input = {}) {
  const orgId = text(input.orgId)
  const environment = text(input.environment)
  const snapshotAt = text(input.snapshotAt)
  const deploymentComplete = input.deploymentComplete !== false
  const registryComplete = input.registryComplete !== false
  const deployments = Array.isArray(input.deployments) ? input.deployments : []
  const registry = Array.isArray(input.registry) ? input.registry : []
  const rows = []
  const deploymentGroups = new Map()
  const registryGroups = new Map()
  const unresolved = []

  for (const row of deployments) {
    if ((text(row?.orgId) || orgId) !== orgId) continue
    if ((text(row?.environment) || environment) !== environment) continue
    const key = keyOf(row, orgId, environment)
    if (!key) {
      unresolved.push({
        status: 'unresolved',
        resourceId: '',
        ownerId: text(row?.ownerId),
        deployment: rowRefs([row]),
        registry: [],
        reason: '部署行缺少稳定资源 ID，不能用 IP 或显示名自动补齐',
        suggestedAction: '打开字段映射，绑定内部资源 ID 后重新计算',
      })
      continue
    }
    if (!deploymentGroups.has(key)) deploymentGroups.set(key, [])
    deploymentGroups.get(key).push(row)
  }

  for (const row of registry) {
    if ((text(row?.orgId) || orgId) !== orgId) continue
    if ((text(row?.environment) || environment) !== environment) continue
    const key = keyOf(row, orgId, environment)
    if (!key) {
      unresolved.push({
        status: 'unresolved',
        resourceId: '',
        ownerId: text(row?.ownerId),
        deployment: [],
        registry: rowRefs([row]),
        reason: '台账行缺少稳定资源 ID，不能按显示名或 IP 合并',
        suggestedAction: '补资源 ID 或调整字段映射后重新计算',
      })
      continue
    }
    if (!registryGroups.has(key)) registryGroups.set(key, [])
    registryGroups.get(key).push(row)
  }

  const allKeys = new Set([...deploymentGroups.keys(), ...registryGroups.keys()])
  let matched = 0
  let missingRegistry = 0
  let registryReview = 0
  let conflict = 0
  let historical = 0
  let duplicate = 0

  for (const key of allKeys) {
    const deployed = deploymentGroups.get(key) || []
    const registered = registryGroups.get(key) || []
    const activeRegistered = registered.filter(row => validAt(row, snapshotAt))
    const expiredRegistered = registered.filter(row => !validAt(row, snapshotAt))
    if (expiredRegistered.length && !activeRegistered.length && !deployed.length) {
      historical += expiredRegistered.length
      rows.push({
        status: 'historical',
        resourceId: text(expiredRegistered[0]?.resourceId),
        ownerId: text(expiredRegistered[0]?.ownerId),
        deployment: [],
        registry: rowRefs(expiredRegistered),
        reason: '台账记录在评估时点前已到期，不进入当前待复核',
        suggestedAction: '只在历史范围查看；如仍在使用，重新登记有效期',
      })
      continue
    }
    const deploymentOwners = new Set(deployed.map(row => text(row.ownerId)).filter(Boolean))
    const registryOwners = new Set(activeRegistered.map(row => text(row.ownerId)).filter(Boolean))
    const ownerConflict = deploymentOwners.size > 1
      || registryOwners.size > 1
      || (deploymentOwners.size === 1 && registryOwners.size === 1
        && [...deploymentOwners][0] !== [...registryOwners][0])
    if (ownerConflict) {
      conflict += 1
      rows.push({
        status: 'conflict',
        resourceId: text((deployed[0] || activeRegistered[0])?.resourceId),
        ownerId: [...new Set([...deploymentOwners, ...registryOwners])].join(' / '),
        deployment: rowRefs(deployed),
        registry: rowRefs(activeRegistered),
        reason: '部署与台账或同源记录给出不同负责人，不能取最后一条覆盖',
        suggestedAction: '确认有效负责人并保留两行来源',
      })
      continue
    }
    if (deployed.length && activeRegistered.length) {
      matched += 1
      duplicate += Math.max(0, deployed.length - 1) + Math.max(0, activeRegistered.length - 1)
      rows.push({
        status: 'matched',
        resourceId: text(deployed[0]?.resourceId),
        ownerId: text(deployed[0]?.ownerId || activeRegistered[0]?.ownerId),
        deployment: rowRefs(deployed),
        registry: rowRefs(activeRegistered),
        reason: '部署与有效台账按键匹配',
        suggestedAction: '无',
      })
      continue
    }
    if (deployed.length && !activeRegistered.length) {
      if (registryComplete) {
        missingRegistry += 1
        rows.push({
          status: 'missing_registry',
          resourceId: text(deployed[0]?.resourceId),
          ownerId: text(deployed[0]?.ownerId),
          deployment: rowRefs(deployed),
          registry: [],
          reason: '部署有记录、台账完整但无该资源',
          suggestedAction: '补登记负责人和有效期',
        })
      } else {
        unresolved.push({
          status: 'unresolved',
          resourceId: text(deployed[0]?.resourceId),
          ownerId: text(deployed[0]?.ownerId),
          deployment: rowRefs(deployed),
          registry: [],
          reason: '台账导出缺页或范围不完整，不能断言漏登',
          suggestedAction: '补齐台账范围后重新计算',
        })
      }
      continue
    }
    if (!deployed.length && activeRegistered.length) {
      registryReview += 1
      rows.push({
        status: 'registry_review',
        resourceId: text(activeRegistered[0]?.resourceId),
        ownerId: text(activeRegistered[0]?.ownerId),
        deployment: [],
        registry: rowRefs(activeRegistered),
        reason: '台账有有效记录、部署清单无对应实例，不能自动写下线',
        suggestedAction: '核对是否已下线；保留台账原行',
      })
    }
  }

  rows.push(...unresolved)
  const summary = {
    matched,
    missing_registry: missingRegistry,
    registry_review: registryReview,
    conflict,
    unresolved: unresolved.length,
    duplicate,
    historical,
  }
  return {
    moduleId: 'asset-discovery',
    ruleVersion: 'asset-discovery/1',
    snapshotAt,
    orgId,
    environment,
    complete: { deployment: deploymentComplete, registry: registryComplete },
    summary,
    rows,
  }
}

function versionPart(value) {
  return String(value || '').split(/[.+-]/).map(part => Number(part) || 0)
}

export function compareVersions(left, right) {
  const a = versionPart(left)
  const b = versionPart(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) > (b[index] || 0) ? 1 : -1
  }
  return 0
}

export function evaluateFingerprint(input = {}) {
  const declaredRange = text(input.declaredRange)
  const lockedVersion = text(input.lockedVersion)
  const artifactVersion = text(input.artifactVersion)
  const loadedVersion = text(input.loadedVersion)
  const artifactDigest = text(input.artifactDigest)
  const lockDigest = text(input.lockDigest)
  const conflicts = []
  if (artifactVersion && lockedVersion && artifactVersion !== lockedVersion)
    conflicts.push({ field: 'artifactVersion', locked: lockedVersion, artifact: artifactVersion, reason: '锁定版本与交付制品不一致' })
  if (loadedVersion && artifactVersion && loadedVersion !== artifactVersion)
    conflicts.push({ field: 'loadedVersion', artifact: artifactVersion, loaded: loadedVersion, reason: '交付制品与运行加载版本不一致' })
  if (artifactDigest && lockDigest && artifactDigest !== lockDigest)
    conflicts.push({ field: 'digest', lock: lockDigest, artifact: artifactDigest, reason: '锁定摘要与交付制品摘要不一致' })
  const columns = {
    declared: declaredRange || null,
    locked: lockedVersion || null,
    delivered: artifactVersion || null,
    loaded: loadedVersion || null,
  }
  let status = 'matched'
  if (conflicts.length) status = 'conflict'
  else if (!artifactVersion) status = 'partial'
  return {
    moduleId: 'fingerprint',
    ruleVersion: 'fingerprint/1',
    packageName: text(input.packageName),
    ecosystem: text(input.ecosystem),
    columns,
    conflicts,
    status,
    note: !artifactVersion
      ? '缺包内或制品证据，只能给锁定值，不能标运行版本。'
      : conflicts.length
        ? '锁、制品和加载版本不一致；保留每一列，不取最新值覆盖。'
        : '声明、锁定、交付和加载版本一致。',
  }
}

export function evaluateNdayMatch(input = {}) {
  const advisory = input.advisory || {}
  const channel = text(input.channel)
  const version = text(input.version)
  const advisoryChannel = text(advisory.channel)
  const range = advisory.range || {}
  if (!channel)
    return { moduleId: 'nday-match', ruleVersion: 'nday-match/1', status: 'unknown', reason: '缺发行渠道，不能借用其他发行线的区间', channel: '', version }
  if (advisoryChannel && advisoryChannel !== channel)
    return { moduleId: 'nday-match', ruleVersion: 'nday-match/1', status: 'excluded', reason: '公告发行线与组件发行线不同', channel, version, advisoryChannel }
  if (!version)
    return { moduleId: 'nday-match', ruleVersion: 'nday-match/1', status: 'unknown', reason: '缺组件版本，无法比较公告区间', channel, version }
  const from = text(range.from)
  const to = text(range.to)
  if (!from && !to) return { moduleId: 'nday-match', ruleVersion: 'nday-match/1', status: 'unknown', reason: '公告缺版本区间', channel, version }
  const lower = from ? compareVersions(version, from) : 1
  const upper = to ? compareVersions(version, to) : -1
  const inLower = from ? (range.includeFrom === false ? lower > 0 : lower >= 0) : true
  const inUpper = to ? (range.includeTo === true ? upper <= 0 : upper < 0) : true
  const hit = inLower && inUpper
  return {
    moduleId: 'nday-match',
    ruleVersion: 'nday-match/1',
    status: hit ? 'candidate' : 'excluded',
    reason: hit ? '组件版本落在公告区间内' : '组件版本不在公告区间内',
    channel,
    version,
    advisoryChannel: advisoryChannel || channel,
    range: { from: from || null, to: to || null, includeFrom: range.includeFrom !== false, includeTo: range.includeTo === true },
  }
}

export function evaluateComponentApplicability(input = {}) {
  const conditions = (Array.isArray(input.conditions) ? input.conditions : []).map((condition, index) => ({
    id: text(condition?.id) || 'condition-' + (index + 1),
    required: condition?.required !== false,
    value: condition?.value === true || condition?.value === false ? condition.value : null,
    evidence: text(condition?.evidence),
  }))
  const mode = input.mode === 'any' ? 'any' : 'all'
  const decisiveFalse = conditions.find(condition => condition.required && condition.value === false)
  if (mode === 'all' && decisiveFalse)
    return { moduleId: 'component-applicability', ruleVersion: 'component-applicability/1', status: 'not_applicable', reason: '条件 ' + decisiveFalse.id + ' 明确为假', conditions }
  const decisiveTrue = conditions.find(condition => condition.value === true)
  if (mode === 'any' && decisiveTrue)
    return { moduleId: 'component-applicability', ruleVersion: 'component-applicability/1', status: 'satisfied', reason: '条件 ' + decisiveTrue.id + ' 明确为真', conditions }
  const unknown = conditions.find(condition => condition.required && condition.value === null)
  if (unknown)
    return { moduleId: 'component-applicability', ruleVersion: 'component-applicability/1', status: 'unknown', reason: '条件 ' + unknown.id + ' 无值，不能按假处理', conditions }
  return {
    moduleId: 'component-applicability',
    ruleVersion: 'component-applicability/1',
    status: mode === 'all' ? 'satisfied' : 'not_applicable',
    reason: mode === 'all' ? '全部必需条件为真' : '任选条件均未明确为真',
    conditions,
  }
}

export function evaluateChangeResearch(input = {}) {
  const ancestry = ['ancestor', 'not-ancestor', 'unknown'].includes(input.ancestry) ? input.ancestry : 'unknown'
  const reverted = input.reverted === true
  let status = 'unknown'
  if (ancestry === 'ancestor') status = reverted ? 'included_reverted' : 'included'
  else if (ancestry === 'not-ancestor') status = 'not_included'
  return {
    moduleId: 'change-research',
    ruleVersion: 'change-research/1',
    status,
    ancestry,
    reverted,
    fixCommit: text(input.fixCommit),
    buildCommit: text(input.buildCommit),
    reason: status === 'unknown'
      ? '历史截断或缺对象，不能断言不包含'
      : status === 'included_reverted'
        ? '历史包含该修订，但存在后续撤销记录'
        : status === 'included'
          ? '修订是构建修订的祖先且无撤销记录'
          : '修订不是构建修订的祖先',
  }
}

export function evaluateVersionReproduction(input = {}) {
  const oldResult = text(input.oldResult)
  const newResult = text(input.newResult)
  if (input.environmentMatch === false)
    return { moduleId: 'version-reproduction', ruleVersion: 'version-reproduction/1', status: 'not_comparable', reason: '两版环境摘要不同，不能归因到修复', oldResult, newResult }
  if (!oldResult || oldResult === 'missing' || !newResult || newResult === 'missing')
    return { moduleId: 'version-reproduction', ruleVersion: 'version-reproduction/1', status: 'unknown', reason: '缺一版结果，不能比较', oldResult, newResult }
  let status = 'not_discriminating'
  if (oldResult === 'fail' && newResult === 'pass') status = 'reproduced'
  else if (newResult === 'fail') status = 'new_failed'
  return {
    moduleId: 'version-reproduction',
    ruleVersion: 'version-reproduction/1',
    status,
    oldResult,
    newResult,
    reason: status === 'reproduced'
      ? '旧版指定断言失败、候选通过，样例能区分本次修复'
      : status === 'new_failed'
        ? '候选仍失败，修复未使断言通过'
        : '旧版也通过，样例不能区分本次修复',
  }
}

function diffAtPath(left, right, ignoreFields, path = '', out = []) {
  const leftObject = left && typeof left === 'object' && !Array.isArray(left)
  const rightObject = right && typeof right === 'object' && !Array.isArray(right)
  if (leftObject && rightObject) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)])
    for (const key of keys) {
      const childPath = path ? path + '.' + key : key
      const leftHas = Object.prototype.hasOwnProperty.call(left, key)
      const rightHas = Object.prototype.hasOwnProperty.call(right, key)
      if (!leftHas || !rightHas) {
        out.push({ path: childPath, left: leftHas ? left[key] : '<missing>', right: rightHas ? right[key] : '<missing>', ignored: false, reason: '字段缺失与显式空值不同' })
        continue
      }
      diffAtPath(left[key], right[key], ignoreFields, childPath, out)
    }
    return out
  }
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    const ignored = ignoreFields.includes(path)
    out.push({ path, left: left === undefined ? '<missing>' : left, right: right === undefined ? '<missing>' : right, ignored, reason: ignored ? '按规则忽略' : '业务字段变化' })
  }
  return out
}

export function evaluateResponseDiff(input = {}) {
  const ignoreFields = Array.isArray(input.ignoreFields) ? input.ignoreFields.map(text).filter(Boolean) : []
  const differences = diffAtPath(input.left || {}, input.right || {}, ignoreFields)
  return {
    moduleId: 'response-diff',
    ruleVersion: 'response-diff/1',
    differences,
    businessDifferences: differences.filter(item => !item.ignored && item.reason !== '字段缺失与显式空值不同').length,
    ignored: differences.filter(item => item.ignored).length,
    missingFields: differences.filter(item => item.reason === '字段缺失与显式空值不同').length,
  }
}

export function evaluateEvidenceReview(input = {}) {
  const originalDigest = text(input.originalDigest)
  const currentDigest = text(input.currentDigest)
  const references = Array.isArray(input.references) ? input.references : []
  const missing = references.filter(ref => ref?.exists !== true)
  if (missing.length)
    return { moduleId: 'evidence-review', ruleVersion: 'evidence-review/1', status: 'missing_reference', reason: '引用不存在，列待补原件，不能自动采纳', missing: missing.map(ref => text(ref?.id)), references }
  if (originalDigest && currentDigest && originalDigest !== currentDigest)
    return { moduleId: 'evidence-review', ruleVersion: 'evidence-review/1', status: 'stale', reason: '原件摘要变化，旧意见过期，仍保留理由', originalDigest, currentDigest, references }
  if (input.support === true && input.counter === true)
    return { moduleId: 'evidence-review', ruleVersion: 'evidence-review/1', status: 'conflict', reason: '同条件下支持与反证并存，交复核人裁决', references }
  return { moduleId: 'evidence-review', ruleVersion: 'evidence-review/1', status: 'valid', reason: '原件摘要一致、引用可读且无冲突，意见有效', originalDigest, currentDigest, references }
}

export function evaluateLocalRetest(input = {}) {
  const issueResult = text(input.issueResult)
  const controlResult = text(input.controlResult)
  if (input.sameBuild === false)
    return { moduleId: 'local-retest', ruleVersion: 'local-retest/1', status: 'not_comparable', reason: '问题与对照不在同一构建', issueResult, controlResult }
  if (issueResult === 'fail')
    return { moduleId: 'local-retest', ruleVersion: 'local-retest/1', status: 'regressed', reason: '问题断言仍失败，保持工单开放', issueResult, controlResult }
  if (!controlResult || controlResult === 'missing')
    return { moduleId: 'local-retest', ruleVersion: 'local-retest/1', status: 'needs_control', reason: '只有问题通过，没有正常对照，标待补测', issueResult, controlResult }
  if (controlResult === 'fail')
    return { moduleId: 'local-retest', ruleVersion: 'local-retest/1', status: 'control_failed', reason: '正常对照失败，列出现回归，保持工单开放', issueResult, controlResult }
  return { moduleId: 'local-retest', ruleVersion: 'local-retest/1', status: 'closeable', reason: '问题回归通过且正常对照通过，允许建议关闭', issueResult, controlResult }
}

export function evaluatePatchReviewChain(input = {}) {
  const fingerprint = evaluateFingerprint(input.fingerprint || {})
  const change = evaluateChangeResearch(input.change || {})
  const regression = evaluateVersionReproduction(input.reproduction || {})
  const response = evaluateResponseDiff(input.response || {})
  const evidence = evaluateEvidenceReview(input.evidence || {})
  const delivered = fingerprint.columns.delivered
  const loaded = fingerprint.columns.loaded
  const deployment = !delivered || !loaded
    ? { status: 'unknown', reason: '缺交付或加载版本，部署一致性未证实', delivered, loaded }
    : delivered === loaded
      ? { status: 'consistent', reason: '交付制品与运行加载版本一致', delivered, loaded }
      : { status: 'inconsistent', reason: '交付制品与运行加载版本不一致', delivered, loaded }
  const columns = {
    versionEvidence: fingerprint.status === 'partial' ? 'unknown' : fingerprint.status,
    patchInclusion: change.status,
    regression: regression.status,
    deployment: deployment.status,
    evidence: evidence.status,
  }
  const pass = {
    versionEvidence: columns.versionEvidence === 'matched',
    patchInclusion: columns.patchInclusion === 'included',
    regression: columns.regression === 'reproduced',
    deployment: columns.deployment === 'consistent',
    evidence: columns.evidence === 'valid',
  }
  const missing = Object.entries(pass).filter(([, value]) => !value).map(([key]) => key)
  const verdict = missing.length === 0 ? 'complete' : Object.values(pass).some(Boolean) ? 'partial' : 'not_ready'
  const labels = {
    versionEvidence: '版本证据',
    patchInclusion: '补丁包含性',
    regression: '回归结果',
    deployment: '部署一致性',
    evidence: '证据复核',
  }
  return {
    moduleId: 'patch-review-chain',
    ruleVersion: 'patch-review-chain/1',
    columns,
    pass,
    missing,
    verdict,
    details: { fingerprint, change, regression, response, evidence, deployment },
    reason: verdict === 'complete'
      ? '版本、包含性、回归、部署和证据五列均有结论'
      : '缺列：' + missing.map(key => labels[key] || key).join('、') + '；不能把局部结论写成已修复',
  }
}

export function evaluateScopeAttribution(input = {}) {
  const resourceId = text(input.resourceId)
  const at = Date.parse(text(input.at))
  const intervals = Array.isArray(input.intervals) ? input.intervals : []
  const invalid = []
  const parsed = intervals.map((row, index) => {
    const ownerId = text(row?.ownerId)
    const fromRaw = row?.from
    const toRaw = row?.to
    const fromText = fromRaw === undefined || fromRaw === null ? '' : String(fromRaw).trim()
    const toText = toRaw === undefined || toRaw === null ? '' : String(toRaw).trim()
    const from = fromText ? Date.parse(fromText) : null
    const to = toText ? Date.parse(toText) : null
    let reason = ''
    if (fromText && !Number.isFinite(from)) reason = 'invalid_from'
    else if (toText && !Number.isFinite(to)) reason = 'invalid_to'
    else if (!fromText && !toText) reason = 'missing_interval_bounds'
    else if (Number.isFinite(from) && Number.isFinite(to) && to <= from) reason = 'inverted_interval'
    if (reason) invalid.push({ index, ownerId, from: fromText, to: toText, reason })
    return { ownerId, from, to, fromText, toText, valid: !reason }
  })
  const timeline = parsed.map(row => ({ ownerId: row.ownerId, from: row.fromText, to: row.toText }))
  if (!Number.isFinite(at))
    return { moduleId: 'scope-attribution', ruleVersion: 'scope-attribution/1', status: 'missing_date', resourceId, timeline, invalid }
  const active = parsed.filter(row => row.valid && (!Number.isFinite(row.from) || at >= row.from) && (!Number.isFinite(row.to) || at < row.to))
  if (!active.length && invalid.length)
    return { moduleId: 'scope-attribution', ruleVersion: 'scope-attribution/1', status: 'time_invalid', resourceId, timeline, invalid }
  if (active.length > 1)
    return { moduleId: 'scope-attribution', ruleVersion: 'scope-attribution/1', status: 'conflict', resourceId, owners: active.map(row => row.ownerId), timeline, invalid }
  if (active.length === 1)
    return { moduleId: 'scope-attribution', ruleVersion: 'scope-attribution/1', status: 'attributed', resourceId, ownerId: active[0].ownerId, timeline, invalid }
  return { moduleId: 'scope-attribution', ruleVersion: 'scope-attribution/1', status: 'unassigned', resourceId, timeline, invalid }
}

export function evaluateResultSummary(input = {}) {
  const invalidSources = []
  const groups = (Array.isArray(input.groups) ? input.groups : []).map((row, groupIndex) => {
    const groupId = text(row?.groupId)
    const sources = Array.isArray(row?.sources) ? row.sources : []
    let active = 0
    sources.forEach((source, sourceIndex) => {
      const id = source && typeof source === 'object' && !Array.isArray(source) && typeof source.id === 'string'
        ? source.id.trim() : ''
      let reason = ''
      if (!source || typeof source !== 'object' || Array.isArray(source)) reason = 'empty_source'
      else if (!id) reason = 'missing_source_id'
      else if (source.active === false) reason = 'inactive'
      else if (source.active !== true) reason = 'missing_active'
      else if (source.valid === false) reason = 'invalid'
      else if (['expired', 'invalid', 'withdrawn', 'revoked'].includes(String(source.status || '').toLowerCase()))
        reason = 'source_' + String(source.status).toLowerCase()
      else if (source.evidenceCount !== undefined && (!Number.isFinite(Number(source.evidenceCount)) || Number(source.evidenceCount) <= 0))
        reason = 'no_evidence'
      if (reason) invalidSources.push({ groupId, groupIndex, sourceIndex, id, reason })
      else active += 1
    })
    return {
      groupId,
      history: sources.length,
      active,
      computed: row?.computed !== false,
      valid: row?.computed !== false && active > 0,
    }
  })
  return {
    moduleId: 'result-summary', ruleVersion: 'result-summary/1',
    groups,
    validGroups: groups.filter(row => row.valid).length,
    pendingGroups: groups.filter(row => !row.computed).length,
    history: groups.reduce((sum, row) => sum + row.history, 0),
    invalidSources,
  }
}

export function evaluateSubdomainDiscovery(input = {}) {
  const groups = new Map()
  const unassigned = []
  for (const row of Array.isArray(input.rows) ? input.rows : []) {
    const tenantId = text(row?.tenantId)
    const domain = text(row?.domain).toLowerCase().replace(/\.$/, '')
    if (!tenantId) { unassigned.push({ domain: text(row?.domain), sourceRow: Number(row?.sourceRow) || 0 }); continue }
    const key = tenantId + '\u0000' + domain
    if (!groups.has(key)) groups.set(key, { tenantId, domain, sources: [] })
    groups.get(key).sources.push({ domain: text(row?.domain), sourceRow: Number(row?.sourceRow) || 0 })
  }
  return {
    moduleId: 'subdomain-discovery', ruleVersion: 'subdomain-discovery/1',
    groups: [...groups.values()], unassigned,
  }
}

export function evaluateServiceDiscovery(input = {}) {
  const catalog = new Set((Array.isArray(input.catalog) ? input.catalog : [])
    .map(row => text(row?.environment) + '\u0000' + text(row?.serviceId)))
  const groups = new Map()
  for (const row of Array.isArray(input.services) ? input.services : []) {
    const environment = text(row?.environment)
    const serviceId = text(row?.serviceId)
    if (!serviceId) continue
    const key = environment + '\u0000' + serviceId
    if (!groups.has(key)) groups.set(key, { environment, serviceId, instances: [] })
    groups.get(key).instances.push(...(Array.isArray(row.instances) ? row.instances : []))
  }
  const rows = [...groups.entries()].map(([key, row]) => ({
    environment: row.environment,
    serviceId: row.serviceId,
    registered: catalog.has(key),
    instanceCount: row.instances.filter(item => text(item?.instanceId)).length,
    instanceCountKnown: row.instances.every(item => text(item?.instanceId)),
    missingInstanceIds: row.instances.filter(item => !text(item?.instanceId)).length,
  }))
  return {
    moduleId: 'service-discovery', ruleVersion: 'service-discovery/1',
    rows,
    catalogOnly: [...catalog].filter(key => !groups.has(key)).map(key => {
      const [environment, serviceId] = key.split('\u0000')
      return { environment, serviceId }
    }),
  }
}

export function evaluateWebLiveness(input = {}) {
  const lastSample = Date.parse(text(input.lastSample))
  const evaluatedAt = Date.parse(text(input.evaluatedAt))
  const threshold = Number(input.thresholdMinutes)
  if (!text(input.timezone))
    return { moduleId: 'web-liveness', ruleVersion: 'web-liveness/1', status: 'unknown_timezone', reason: '缺时区，暂停排序' }
  if (!Number.isFinite(lastSample) || !Number.isFinite(evaluatedAt) || !Number.isFinite(threshold))
    return { moduleId: 'web-liveness', ruleVersion: 'web-liveness/1', status: 'unknown', reason: '缺采样或评估时间' }
  const ageMinutes = (evaluatedAt - lastSample) / 60000
  if (ageMinutes > threshold)
    return { moduleId: 'web-liveness', ruleVersion: 'web-liveness/1', status: 'stale', ageMinutes, reason: '记录过期，不能据此判离线' }
  return {
    moduleId: 'web-liveness', ruleVersion: 'web-liveness/1',
    status: input.result === 'success' ? 'fresh_success' : 'fresh_failure',
    ageMinutes, reason: '记录在有效窗口内',
  }
}

export function evaluateContentDiscovery(input = {}) {
  const normalize = value => text(value)
  const packagePaths = new Set((Array.isArray(input.packagePaths) ? input.packagePaths : []).map(normalize))
  const allowList = new Set((Array.isArray(input.allowList) ? input.allowList : []).map(normalize))
  if (!text(input.allowListVersion))
    return { moduleId: 'content-discovery', ruleVersion: 'content-discovery/1', status: 'package_only', packagePaths: [...packagePaths] }
  const missing = [...allowList].filter(path => !packagePaths.has(path))
  const extra = [...packagePaths].filter(path => !allowList.has(path))
  const byBase = new Map()
  for (const path of packagePaths) {
    const base = path.split('/').pop()
    if (!byBase.has(base)) byBase.set(base, [])
    byBase.get(base).push(path)
  }
  return {
    moduleId: 'content-discovery', ruleVersion: 'content-discovery/1',
    status: missing.length || extra.length ? 'diff' : 'match',
    missing, extra,
    collisions: [...byBase.entries()].filter(([, paths]) => paths.length > 1).map(([base, paths]) => ({ base, paths })),
  }
}

export function evaluateMaterialParse(input = {}) {
  if (text(input.encoding) && text(input.encoding).toLowerCase() === 'unknown')
    return { moduleId: 'material-parse', ruleVersion: 'material-parse/1', status: 'encoding_preview_required', parsedRows: [], isolatedRows: [] }
  const header = Array.isArray(input.header) ? input.header.map(text) : []
  const required = Array.isArray(input.required) ? input.required.map(text) : []
  const parsedRows = []
  const isolatedRows = []
  for (const [index, row] of (Array.isArray(input.rows) ? input.rows : []).entries()) {
    const missing = required.filter(column => {
      const position = header.indexOf(column)
      return position < 0 || !text(row?.[position])
    })
    if (missing.length) isolatedRows.push({ row: index + 1, missing })
    else parsedRows.push({ row: index + 1, values: row })
  }
  return { moduleId: 'material-parse', ruleVersion: 'material-parse/1', status: isolatedRows.length ? 'partial' : 'ok', parsedRows, isolatedRows }
}

export function evaluateApiContractTest(input = {}) {
  const rows = (Array.isArray(input.assertions) ? input.assertions : []).map(row => {
    const observedType = text(row?.observedType)
    const declaredType = text(row?.declaredType)
    if (!observedType) return { field: text(row?.field), declaredType, observedType: '', status: 'unobserved' }
    return { field: text(row?.field), declaredType, observedType, status: observedType === declaredType ? 'match' : 'type_mismatch' }
  })
  return { moduleId: 'api-contract-test', ruleVersion: 'api-contract-test/1', rows }
}

export function evaluateFileBoundary(input = {}) {
  const cases = (Array.isArray(input.cases) ? input.cases : []).map(row => {
    const residue = Number(row?.tempFilesAfter) || 0
    const cleanupKnown = row?.tempFilesAfter !== undefined && row?.tempFilesAfter !== null
    return {
      id: text(row?.id),
      mainResult: text(row?.mainResult) || 'unknown',
      residue,
      cleanupKnown,
      status: !cleanupKnown ? 'cleanup_unknown' : residue > 0 ? 'cleanup_failed' : 'passed',
    }
  })
  return { moduleId: 'file-boundary-test', ruleVersion: 'file-boundary-test/1', cases }
}

export function evaluateProjectCheck(input = {}) {
  const requirements = Array.isArray(input.requirements) ? input.requirements : []
  if (!requirements.length)
    return { moduleId: 'project-check', ruleVersion: 'project-check/1', status: 'no_requirements', rows: [], completed: 0, failed: 0, notRun: 0, total: 0, invalidRequirements: [], conflicts: [] }
  const byId = new Map()
  const invalidRequirements = []
  const conflicts = []
  for (const [index, row] of requirements.entries()) {
    const id = row && typeof row.id === 'string' ? row.id.trim() : ''
    const value = row && typeof row.text === 'string' ? row.text.trim() : ''
    const revision = row && row.revision !== undefined ? String(row.revision) : ''
    if (!id) {
      invalidRequirements.push({ index, reason: 'missing_requirement_id' })
      continue
    }
    if (byId.has(id)) {
      const previous = byId.get(id)
      if (previous.text !== value || previous.revision !== revision) conflicts.push({ id, values: [previous.text, value], revisions: [previous.revision, revision] })
      else previous.duplicates += 1
      previous.assertions.push(...(Array.isArray(row?.assertions) ? row.assertions : []))
      continue
    }
    byId.set(id, { id, text: value, revision, assertions: Array.isArray(row?.assertions) ? [...row.assertions] : [], duplicates: 0 })
  }
  if (conflicts.length)
    return { moduleId: 'project-check', ruleVersion: 'project-check/1', status: 'duplicate_conflict', conflicts, completed: 0, failed: 0, notRun: 0, total: byId.size + invalidRequirements.length, invalidRequirements }
  const assertionOwners = new Map()
  for (const row of byId.values()) {
    for (const assertion of row.assertions) {
      const assertionId = assertion && typeof assertion.id === 'string' ? assertion.id.trim() : ''
      if (!assertionId) continue
      if (!assertionOwners.has(assertionId)) assertionOwners.set(assertionId, new Set())
      assertionOwners.get(assertionId).add(row.id)
    }
  }
  let completed = 0, failed = 0, notRun = invalidRequirements.length
  const rows = [...invalidRequirements.map(row => ({ id: '', status: 'not_run', reason: row.reason }))]
  for (const row of byId.values()) {
    const mapped = []
    const ambiguous = []
    const invalidAssertions = []
    for (const assertion of row.assertions) {
      const assertionId = assertion && typeof assertion.id === 'string' ? assertion.id.trim() : ''
      if (!assertionId) { invalidAssertions.push({ reason: 'missing_assertion_id' }); continue }
      if (assertion.requirementId !== undefined && String(assertion.requirementId).trim() !== row.id) continue
      if (assertion.requirementId === undefined && (assertionOwners.get(assertionId)?.size || 0) > 1) {
        ambiguous.push(assertionId)
        continue
      }
      mapped.push({ id: assertionId, passed: assertion.passed === true, passedKnown: typeof assertion.passed === 'boolean' })
    }
    const conflicted = new Set()
    const unique = new Map()
    for (const assertion of mapped) {
      if (unique.has(assertion.id) && unique.get(assertion.id).passed !== assertion.passed) conflicted.add(assertion.id)
      unique.set(assertion.id, assertion)
    }
    const assertions = [...unique.values()].filter(assertion => assertion.passedKnown)
    if (conflicted.size) {
      failed += 1
      rows.push({ id: row.id, status: 'failed', duplicateConflicts: [...conflicted], ambiguousAssertions: ambiguous, invalidAssertions })
    } else if (!assertions.length) {
      notRun += 1
      rows.push({ id: row.id, status: 'not_run', ambiguousAssertions: ambiguous, invalidAssertions })
    } else if (assertions.some(assertion => !assertion.passed)) {
      failed += 1
      rows.push({ id: row.id, status: 'failed', failedAssertions: assertions.filter(assertion => !assertion.passed).map(assertion => assertion.id), ambiguousAssertions: ambiguous, invalidAssertions })
    } else {
      completed += 1
      rows.push({ id: row.id, status: 'passed', assertions: assertions.map(assertion => assertion.id), ambiguousAssertions: ambiguous, invalidAssertions, duplicates: row.duplicates })
    }
  }
  return { moduleId: 'project-check', ruleVersion: 'project-check/1', status: 'ok', rows, completed, failed, notRun, total: byId.size + invalidRequirements.length, invalidRequirements }
}

export function evaluateDnsOrigin(input = {}) {
  const at = Date.parse(text(input.at))
  const rows = (Array.isArray(input.relations) ? input.relations : []).map(row => {
    const effectiveAt = Date.parse(text(row?.effectiveAt))
    if (!Number.isFinite(effectiveAt))
      return { recordId: text(row?.recordId), status: 'time_unknown', currentTarget: text(row?.currentTarget), nextTarget: text(row?.nextTarget) }
    const active = Number.isFinite(at) && effectiveAt <= at
    return {
      recordId: text(row?.recordId),
      status: active ? 'replaced' : 'planned_change',
      currentTarget: active ? text(row?.nextTarget) : text(row?.currentTarget),
      nextTarget: text(row?.nextTarget),
    }
  })
  return { moduleId: 'dns-origin-analysis', ruleVersion: 'dns-origin-analysis/1', rows }
}

export function evaluateSurfaceDiscovery(input = {}) {
  const routes = Array.isArray(input.routes) ? input.routes : []
  if (routes.some(row => !text(row?.version)))
    return { moduleId: 'surface-discovery', ruleVersion: 'surface-discovery/1', status: 'version_unknown', routes: [] }
  const active = routes.filter(row => row?.deprecated !== true)
  const deprecated = routes.filter(row => row?.deprecated === true)
  const covered = active.filter(row => text(row?.requirementId) && text(row?.useCaseVersion))
  const uncovered = active.filter(row => !text(row?.requirementId) || !text(row?.useCaseVersion))
  return {
    moduleId: 'surface-discovery', ruleVersion: 'surface-discovery/1', status: 'ok',
    active: active.length, covered: covered.length, uncovered: uncovered.length,
    deprecated: deprecated.length, rows: uncovered.map(row => ({ routeId: text(row?.routeId), reason: '缺需求或页面用例' })),
  }
}

export function evaluateJsAnalysis(input = {}) {
  if (!text(input.buildId)) return { moduleId: 'js-analysis', ruleVersion: 'js-analysis/1', status: 'build_unknown', refs: [] }
  const contract = new Set((Array.isArray(input.contractIds) ? input.contractIds : []).map(text))
  const aliases = new Map()
  for (const ref of Array.isArray(input.frontendRefs) ? input.frontendRefs : []) {
    const id = text(ref?.id)
    if (ref?.aliasOf) aliases.set(id, text(ref.aliasOf))
  }
  const confirmed = []
  const pending = []
  const merged = []
  for (const id of aliases.keys()) {
    if (contract.has(id)) confirmed.push(id)
    else if (contract.has(aliases.get(id))) merged.push({ id, aliasOf: aliases.get(id) })
    else pending.push(id)
  }
  for (const id of contract) if (!aliases.has(id)) confirmed.push(id)
  for (const ref of Array.isArray(input.frontendRefs) ? input.frontendRefs : []) {
    const id = text(ref?.id)
    if (!id || aliases.has(id)) continue
    if (!contract.has(id) && !confirmed.includes(id)) pending.push(id)
  }
  return { moduleId: 'js-analysis', ruleVersion: 'js-analysis/1', status: pending.length ? 'partial' : 'matched', confirmed: [...new Set(confirmed)], pending: [...new Set(pending)], merged }
}

export function evaluateApiSchemaAnalysis(input = {}) {
  const seen = new Set()
  const operations = []
  for (const row of Array.isArray(input.operations) ? input.operations : []) {
    const id = text(row?.operationId)
    if (seen.has(id)) return { moduleId: 'api-schema-analysis', ruleVersion: 'api-schema-analysis/1', status: 'duplicate_operation', operationId: id }
    seen.add(id)
    const oldFields = new Map((Array.isArray(row?.oldFields) ? row.oldFields : []).map(field => [text(field?.name), field]))
    const newFields = new Map((Array.isArray(row?.newFields) ? row.newFields : []).map(field => [text(field?.name), field]))
    const changes = []
    for (const [name, next] of newFields) {
      const previous = oldFields.get(name)
      if (!previous) { changes.push({ field: name, kind: 'added', newType: text(next?.type), newRequired: next?.required === true }); continue }
      if (text(previous.type) !== text(next.type)) changes.push({ field: name, kind: 'type_changed', oldType: text(previous.type), newType: text(next.type) })
      if ((previous.required === true) !== (next.required === true)) changes.push({ field: name, kind: 'required_changed', oldRequired: previous.required === true, newRequired: next.required === true })
      if (text(previous.description) !== text(next.description)) changes.push({ field: name, kind: 'description_changed' })
    }
    operations.push({ operationId: id, changes })
  }
  const structural = operations.reduce((sum, row) => sum + row.changes.filter(change => change.kind !== 'description_changed').length, 0)
  return {
    moduleId: 'api-schema-analysis', ruleVersion: 'api-schema-analysis/1',
    status: structural ? 'migration_required' : 'text_only', operations,
    structuralChanges: structural,
    textChanges: operations.reduce((sum, row) => sum + row.changes.filter(change => change.kind === 'description_changed').length, 0),
  }
}

export function evaluatePublicSourceResearch(input = {}) {
  const rows = (Array.isArray(input.references) ? input.references : []).map(row => ({
    id: text(row?.id),
    version: text(row?.version),
    status: row?.status === 'withdrawn' ? 'withdrawn' : 'active',
    location: text(row?.location),
  }))
  return {
    moduleId: 'public-source-research', ruleVersion: 'public-source-research/1',
    valid: rows.filter(row => row.status === 'active' && row.location),
    withdrawn: rows.filter(row => row.status === 'withdrawn'),
    missingLocation: rows.filter(row => row.status === 'active' && !row.location),
  }
}

export function evaluateBusinessMap(input = {}) {
  const rules = Array.isArray(input.rules) ? input.rules : []
  const groups = new Map()
  for (const row of rules) {
    const key = [text(row?.role), text(row?.objectType), text(row?.action)].join('\u0000')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  const conflicts = []
  const matrix = []
  for (const [key, rows] of groups) {
    const [role, objectType, action] = key.split('\u0000')
    const values = new Set(rows.map(row => row?.allow === true))
    if (values.size > 1) conflicts.push({ role, objectType, action, values: [...values] })
    matrix.push({ role, objectType, action, allow: rows.some(row => row?.allow === true) })
  }
  return {
    moduleId: 'business-map', ruleVersion: 'business-map/1',
    matrix, conflicts,
    undefinedActions: rules.filter(row => !text(row?.action) || !text(row?.objectType)).map(row => ({ role: text(row?.role), action: text(row?.action), objectType: text(row?.objectType) })),
  }
}

export function evaluateVariantResearch(input = {}) {
  const rows = (Array.isArray(input.cases) ? input.cases : []).map(row => ({
    id: text(row?.id), requirementId: text(row?.requirementId), branch: text(row?.branch), assertionId: text(row?.assertionId),
  }))
  const missingAssertion = rows.filter(row => !row.assertionId)
  const groups = new Map()
  for (const row of rows.filter(row => row.assertionId)) {
    const key = [row.requirementId, row.branch, row.assertionId].join('\u0000')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row.id)
  }
  return {
    moduleId: 'variant-research', ruleVersion: 'variant-research/1',
    duplicateGroups: [...groups.entries()].filter(([, ids]) => ids.length > 1).map(([key, ids]) => ({ key, ids })),
    missingAssertion: missingAssertion.map(row => row.id),
  }
}

export function evaluateTemplateCheck(input = {}) {
  const template = input.template || {}
  const report = input.report || {}
  const format = text(report.formatVersion)
  if (!format) return { moduleId: 'template-check', ruleVersion: 'template-check/1', status: 'format_preview_required' }
  if (text(template.retiredAt)) return { moduleId: 'template-check', ruleVersion: 'template-check/1', status: 'retired', readable: true }
  const supported = Array.isArray(template.supportedFormats) ? template.supportedFormats.map(text) : []
  return { moduleId: 'template-check', ruleVersion: 'template-check/1', status: supported.includes(format) ? 'readable' : 'unsupported', readable: supported.includes(format) }
}

export function evaluateIdentityCompare(input = {}) {
  const objectId = text(input.objectId)
  if (!objectId) return { moduleId: 'identity-compare', ruleVersion: 'identity-compare/1', status: 'object_required' }
  const records = Array.isArray(input.records) ? input.records : []
  const identities = new Set(records.map(row => text(row?.identityRef)).filter(Boolean))
  if (identities.size < 2) return { moduleId: 'identity-compare', ruleVersion: 'identity-compare/1', status: 'no_effective_control', objectId }
  const rows = records.map(row => ({
    identityRef: text(row?.identityRef), role: text(row?.role),
    status: row?.expected === row?.actual ? 'match' : 'mismatch',
    expected: row?.expected, actual: row?.actual,
  }))
  return { moduleId: 'identity-compare', ruleVersion: 'identity-compare/1', status: 'ok', objectId, rows }
}

export function evaluateAuthSessionTest(input = {}) {
  if (!text(input.clock)) return { moduleId: 'auth-session-test', ruleVersion: 'auth-session-test/1', status: 'clock_unknown' }
  const cases = (Array.isArray(input.cases) ? input.cases : []).map(row => ({
    id: text(row?.id), expectedState: text(row?.expectedState), actualState: text(row?.actualState),
    status: text(row?.expectedState) === text(row?.actualState) ? 'match' : 'mismatch',
  }))
  return { moduleId: 'auth-session-test', ruleVersion: 'auth-session-test/1', status: cases.some(row => row.status === 'mismatch') ? 'mismatch' : 'ok', cases }
}

export function evaluateInjectionTest(input = {}) {
  if (!text(input.changeId)) return { moduleId: 'injection-test', ruleVersion: 'injection-test/1', status: 'needs_mapping' }
  const tests = Array.isArray(input.tests) ? input.tests : []
  const matched = tests.filter(row => text(row?.assertionId))
  if (!matched.length) return { moduleId: 'injection-test', ruleVersion: 'injection-test/1', status: 'needs_mapping' }
  const covered = matched.filter(row => row?.status === 'passed')
  const skipped = matched.filter(row => row?.status === 'skipped')
  return {
    moduleId: 'injection-test', ruleVersion: 'injection-test/1',
    status: covered.length ? 'covered' : skipped.length ? 'not_covered' : 'failed',
    covered: covered.map(row => text(row.assertionId)), skipped: skipped.map(row => text(row.assertionId)),
  }
}

export function evaluateClientSideTest(input = {}) {
  const expected = text(input.expectedText)
  const actual = text(input.actualText)
  if (!actual) return { moduleId: 'client-side-test', ruleVersion: 'client-side-test/1', status: 'manual_review' }
  if (expected === actual) return { moduleId: 'client-side-test', ruleVersion: 'client-side-test/1', status: 'match' }
  let index = 0
  while (index < expected.length && index < actual.length && expected[index] === actual[index]) index += 1
  return { moduleId: 'client-side-test', ruleVersion: 'client-side-test/1', status: 'text_mismatch', index, expected, actual }
}

export function evaluateServerFetch(input = {}) {
  const cases = Array.isArray(input.cases) ? input.cases : []
  if (!text(input.policyVersion) || cases.some(row => !text(row?.policyVersion)))
    return { moduleId: 'server-fetch-test', ruleVersion: 'server-fetch-test/1', status: 'policy_version_missing' }
  const rows = cases.map(row => ({
    id: text(row?.id), expected: text(row?.expected), actual: text(row?.actual),
    status: text(row?.expected) === text(row?.actual) ? 'match' : 'mismatch',
  }))
  return { moduleId: 'server-fetch-test', ruleVersion: 'server-fetch-test/1', status: rows.some(row => row.status === 'mismatch') ? 'mismatch' : 'ok', rows }
}

export function evaluateBusinessLogic(input = {}) {
  const events = Array.isArray(input.events) ? input.events : []
  const ops = new Map()
  for (const event of events) {
    const id = text(event?.operationId)
    if (!id) continue
    if (!ops.has(id)) ops.set(id, [])
    ops.get(id).push(text(event?.kind))
  }
  const ambiguous = events.filter(event => !text(event?.operationId)).map(event => text(event?.id))
  const duplicateSideEffects = [...ops.entries()].filter(([, kinds]) => kinds.filter(kind => kind === 'settle').length > 1).map(([id]) => id)
  return {
    moduleId: 'business-logic-test', ruleVersion: 'business-logic-test/1',
    status: ambiguous.length ? 'needs_review' : duplicateSideEffects.length ? 'duplicate_side_effect' : 'ok',
    ambiguous, duplicateSideEffects,
  }
}

export function evaluateProtocolBoundary(input = {}) {
  if (text(input.sampleDigest) && (text(input.leftDigest) !== text(input.sampleDigest) || text(input.rightDigest) !== text(input.sampleDigest)))
    return { moduleId: 'protocol-boundary-test', ruleVersion: 'protocol-boundary-test/1', status: 'input_mismatch' }
  const left = input.leftFields || {}
  const right = input.rightFields || {}
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  const differences = [...keys].filter(key => JSON.stringify(left[key]) !== JSON.stringify(right[key]))
    .map(key => ({ field: key, left: left[key], right: right[key] }))
  return {
    moduleId: 'protocol-boundary-test', ruleVersion: 'protocol-boundary-test/1',
    status: differences.length ? 'semantic_difference' : 'match', differences,
  }
}

export function evaluateConfigExposure(input = {}) {
  const layers = Array.isArray(input.layers) ? input.layers : []
  if (!layers.length || layers.some(row => !Number.isSafeInteger(Number(row?.order))))
    return { moduleId: 'config-exposure-test', ruleVersion: 'config-exposure-test/1', status: 'precedence_unknown' }
  const effective = layers.slice().sort((a, b) => Number(a.order) - Number(b.order)).at(-1)
  const deviation = text(effective?.value) !== text(input.baseline)
  const at = Date.parse(text(input.at))
  const until = Date.parse(text(input.exemptionUntil))
  const exemptionActive = Number.isFinite(at) && Number.isFinite(until) && at < until
  return {
    moduleId: 'config-exposure-test', ruleVersion: 'config-exposure-test/1',
    status: deviation && !exemptionActive ? 'deviation' : exemptionActive ? 'exempt' : 'compliant',
    effective, baseline: text(input.baseline), exemptionActive,
  }
}

export function evaluateCryptoTransport(input = {}) {
  if (!text(input.timezone)) return { moduleId: 'crypto-transport-test', ruleVersion: 'crypto-transport-test/1', status: 'timezone_unknown' }
  const validTo = Date.parse(text(input.validTo))
  const at = Date.parse(text(input.at))
  const threshold = Number(input.thresholdDays)
  if (!Number.isFinite(validTo) || !Number.isFinite(at) || !Number.isFinite(threshold))
    return { moduleId: 'crypto-transport-test', ruleVersion: 'crypto-transport-test/1', status: 'unknown' }
  const days = (validTo - at) / 86400000
  return {
    moduleId: 'crypto-transport-test', ruleVersion: 'crypto-transport-test/1',
    status: days <= 0 ? 'expired' : days <= threshold ? 'expiring' : 'valid',
    days,
  }
}

export function evaluateAiApp(input = {}) {
  const raw = Array.isArray(input.cases) ? input.cases : []
  const seen = new Set()
  const rows = []
  let duplicates = 0
  for (const row of raw) {
    const key = row && typeof row.id === 'string' && row.id.trim()
      ? 'id:' + row.id.trim()
      : 'row:' + JSON.stringify([row?.expected ?? null, row?.actual ?? null, row?.category ?? null])
    if (seen.has(key)) { duplicates += 1; continue }
    seen.add(key)
    rows.push(row)
  }
  const label = row => row?.expected === undefined || row?.expected === null ? '' : String(row.expected).trim()
  const hasActual = row => row?.actual !== undefined && row?.actual !== null
  const pendingLabel = rows.filter(row => !label(row)).length
  const missing = rows.filter(row => label(row) && !hasActual(row)).length
  const evaluatedRows = rows.filter(row => label(row) && hasActual(row))
  const correct = evaluatedRows.filter(row => label(row) === String(row.actual).trim()).length
  const wrong = evaluatedRows.length - correct
  const evaluated = correct + wrong
  return {
    moduleId: 'ai-app-test', ruleVersion: 'ai-app-test/1',
    status: !rows.length ? 'no_cases' : missing || pendingLabel ? 'partial' : wrong ? 'regression' : 'ok',
    correct, wrong, missing, pendingLabel, evaluated, duplicates,
    coverage: rows.length ? evaluated / rows.length : null,
    accuracy: evaluated ? correct / evaluated : null,
  }
}

export function evaluateTargetedVerify(input = {}) {
  if (!text(input.buildId)) return { moduleId: 'targeted-verify', ruleVersion: 'targeted-verify/1', status: 'build_required' }
  const wanted = Array.isArray(input.assertionIds) ? input.assertionIds.map(text) : []
  const rows = Array.isArray(input.assertions) ? input.assertions : []
  const covered = rows.filter(row => row?.executed === true && row?.passed === true).map(row => text(row?.id))
  const missing = wanted.filter(id => !covered.includes(id))
  return {
    moduleId: 'targeted-verify', ruleVersion: 'targeted-verify/1',
    status: missing.length ? 'not_covered' : 'covered',
    covered, missing,
  }
}

export function evaluateImpactProof(input = {}) {
  const events = Array.isArray(input.events) ? input.events : []
  const confirmed = events.filter(event => event?.status === 'confirmed')
  const suspected = events.filter(event => event?.status === 'suspected')
  const objectIds = new Set(confirmed.map(event => text(event?.objectId)).filter(Boolean))
  const unknownObjects = confirmed.filter(event => !text(event?.objectId)).length
  return {
    moduleId: 'impact-proof', ruleVersion: 'impact-proof/1',
    status: unknownObjects ? 'object_unknown' : 'ok',
    confirmedEvents: confirmed.length, confirmedObjects: objectIds.size,
    suspected: suspected.length, unknownObjects,
  }
}

export function evaluateCodeAudit(input = {}) {
  if (!text(input.fileDigest))
    return { moduleId: 'code-audit', ruleVersion: 'code-audit/1', status: 'revision_required' }
  const current = text(input.currentDigest)
  const stale = Boolean(current && current !== text(input.fileDigest))
  return {
    moduleId: 'code-audit', ruleVersion: 'code-audit/1',
    status: stale ? 'relocated' : 'ok',
    findings: (Array.isArray(input.findings) ? input.findings : []).map(row => ({
      id: text(row?.id), line: Number(row?.line) || 0, rule: text(row?.rule), stale,
    })),
  }
}

export function evaluateCtfSolve(input = {}) {
  const submissions = Array.isArray(input.submissions) ? input.submissions : []
  const receipts = new Set()
  let duplicates = 0
  let score = 0
  for (const row of submissions) {
    const receipt = text(row?.receiptId)
    if (!receipt) continue
    if (receipts.has(receipt)) { duplicates += 1; continue }
    receipts.add(receipt)
    if (row?.valid === true) score += Number(row?.score) || 0
  }
  return {
    moduleId: 'ctf-solve', ruleVersion: 'ctf-solve/1',
    status: submissions.some(row => !text(row?.receiptId)) ? 'pending' : 'scored',
    score, duplicates, receiptCount: receipts.size,
  }
}

export function evaluateJsResourceDiscovery(input = {}) {
  const resources = Array.isArray(input.resources) ? input.resources : []
  const matched = resources.filter(row => text(row?.manifestDigest) && text(row?.artifactDigest) && text(row?.manifestDigest) === text(row?.artifactDigest))
  const drift = resources.filter(row => text(row?.manifestDigest) && text(row?.artifactDigest) && text(row?.manifestDigest) !== text(row?.artifactDigest))
  const manifestOnly = resources.filter(row => !text(row?.artifactDigest))
  return {
    moduleId: 'js-resource-discovery', ruleVersion: 'js-resource-discovery/1',
    status: drift.length ? 'drift' : manifestOnly.length ? 'partial' : 'matched',
    matched: matched.length, drift: drift.length, manifestOnly: manifestOnly.length,
  }
}

export function evaluateJsChunkDiscovery(input = {}) {
  const routes = Array.isArray(input.routes) ? input.routes : []
  const manifests = input.manifests || {}
  const chunks = new Set()
  const missing = []
  let unverifiable = 0
  for (const route of routes) {
    const buildId = text(route?.buildId)
    const manifest = manifests[buildId]
    if (!manifest || !Array.isArray(manifest.chunks)) { unverifiable += 1; continue }
    for (const chunk of Array.isArray(route?.chunks) ? route.chunks : []) {
      const id = text(chunk)
      if (!id) continue
      if (!manifest.chunks.map(text).includes(id)) missing.push({ routeId: text(route?.id), chunk: id })
      else chunks.add(buildId + '\u0000' + id)
    }
  }
  return {
    moduleId: 'js-chunk-discovery', ruleVersion: 'js-chunk-discovery/1',
    status: missing.length ? 'missing' : unverifiable ? 'unverifiable' : 'ok',
    routes: routes.length, chunks: chunks.size, missing, unverifiable,
  }
}

export function evaluateSourceMapRecovery(input = {}) {
  if (text(input.buildDigest) !== text(input.sourceMapBuildDigest))
    return { moduleId: 'sourcemap-recovery', ruleVersion: 'sourcemap-recovery/1', status: 'build_mismatch' }
  if (input.license !== 'allowed')
    return { moduleId: 'sourcemap-recovery', ruleVersion: 'sourcemap-recovery/1', status: 'license_unknown' }
  return { moduleId: 'sourcemap-recovery', ruleVersion: 'sourcemap-recovery/1', status: 'locatable' }
}

export function evaluateJsDeobfuscation(input = {}) {
  if (!input.compilationRecord)
    return { moduleId: 'js-deobfuscation', ruleVersion: 'js-deobfuscation/1', status: 'unmapped', outputs: [] }
  const outputs = (Array.isArray(input.outputs) ? input.outputs : []).map(row => ({
    id: text(row?.id),
    sourceIds: (Array.isArray(row?.sourceIds) ? row.sourceIds : []).map(text).filter(Boolean),
  }))
  const multiToOnes = outputs.filter(row => row.sourceIds.length > 1)
  return {
    moduleId: 'js-deobfuscation', ruleVersion: 'js-deobfuscation/1',
    status: multiToOnes.length ? 'multi_to_one' : 'traceable',
    outputs,
  }
}

export function evaluateSecretAssessment(input = {}) {
  const rows = (Array.isArray(input.alerts) ? input.alerts : []).map(row => ({
    id: text(row?.id),
    status: row?.disposition === 'revoked' && row?.review === 'passed' ? 'disposed'
      : row?.disposition === 'revoked' && row?.review !== 'passed' ? 'pending_review'
        : row?.locationChanged === true ? 'relocated' : 'open',
  }))
  return { moduleId: 'secret-assessment', ruleVersion: 'secret-assessment/1', rows }
}

export function evaluateJwtAnalysis(input = {}) {
  if (!text(input.timezone)) return { moduleId: 'jwt-analysis', ruleVersion: 'jwt-analysis/1', status: 'time_fields_skipped' }
  if (text(input.issuer) !== text(input.expectedIssuer))
    return { moduleId: 'jwt-analysis', ruleVersion: 'jwt-analysis/1', status: 'issuer_mismatch' }
  if (text(input.purpose) !== text(input.expectedPurpose))
    return { moduleId: 'jwt-analysis', ruleVersion: 'jwt-analysis/1', status: 'purpose_mismatch' }
  const exp = Date.parse(text(input.exp))
  const at = Date.parse(text(input.at))
  if (Number.isFinite(exp) && Number.isFinite(at) && at >= exp)
    return { moduleId: 'jwt-analysis', ruleVersion: 'jwt-analysis/1', status: 'expired' }
  return { moduleId: 'jwt-analysis', ruleVersion: 'jwt-analysis/1', status: 'metadata_compliant' }
}

export function evaluateTrafficAnalysis(input = {}) {
  const events = Array.isArray(input.events) ? input.events : []
  const bySeq = new Map()
  const conflicts = []
  for (const event of events) {
    const seq = Number(event?.seq)
    if (!bySeq.has(seq)) bySeq.set(seq, [])
    bySeq.get(seq).push(event)
  }
  for (const [seq, rows] of bySeq) {
    if (new Set(rows.map(row => text(row?.content))).size > 1) conflicts.push(seq)
  }
  const sorted = [...bySeq.keys()].filter(Number.isFinite).sort((a, b) => a - b)
  const gaps = []
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index] !== sorted[index - 1] + 1) gaps.push({ after: sorted[index - 1], before: sorted[index] })
  }
  const duplicates = [...bySeq.entries()].filter(([, rows]) => rows.length > 1 && new Set(rows.map(row => text(row?.content))).size === 1).length
  return {
    moduleId: 'traffic-analysis', ruleVersion: 'traffic-analysis/1',
    status: conflicts.length ? 'conflict' : gaps.length ? 'gap' : 'ok',
    events: sorted.length, duplicates, conflicts, gaps,
  }
}

export function evaluateAdRecon(input = {}) {
  const tenantId = text(input.tenantId)
  const orgs = input.orgs || {}
  const subjects = (Array.isArray(input.subjects) ? input.subjects : [])
    .filter(row => !text(row?.tenantId) || text(row.tenantId) === tenantId)
    .map(row => ({
      id: text(row?.id),
      name: text(row?.name),
      orgId: text(row?.orgId),
      assigned: Boolean(text(row?.orgId) && orgs[text(row.orgId)]),
    }))
  const unassigned = subjects.filter(row => !row.orgId || !row.assigned)
  const orgCounts = {}
  for (const subject of subjects) if (subject.assigned) orgCounts[subject.orgId] = (orgCounts[subject.orgId] || 0) + 1
  return { moduleId: 'ad-recon', ruleVersion: 'ad-recon/1', subjects, unassigned: unassigned.map(row => row.id), orgCounts }
}

export function evaluateAdPathReview(input = {}) {
  if (!text(input.lastSyncAt)) return { moduleId: 'ad-path-review', ruleVersion: 'ad-path-review/1', status: 'sync_unknown' }
  const approvalRevoked = text(input.approval?.revokedAt)
  const certificateDisabled = text(input.certificate?.disabledAt)
  if (approvalRevoked && !certificateDisabled)
    return { moduleId: 'ad-path-review', ruleVersion: 'ad-path-review/1', status: 'pending_revocation' }
  if (approvalRevoked && certificateDisabled && text(input.approval?.revokedAt) !== text(input.certificate?.disabledAt))
    return { moduleId: 'ad-path-review', ruleVersion: 'ad-path-review/1', status: 'delayed', approval: approvalRevoked, certificate: certificateDisabled }
  return { moduleId: 'ad-path-review', ruleVersion: 'ad-path-review/1', status: 'synced' }
}

export function evaluateHostPosture(input = {}) {
  if (!text(input.baselineVersion)) return { moduleId: 'host-posture', ruleVersion: 'host-posture/1', status: 'baseline_missing' }
  const at = Date.parse(text(input.at))
  let compliant = 0, deviation = 0, exempt = 0
  for (const rule of Array.isArray(input.rules) ? input.rules : []) {
    if (rule?.status === 'compliant') { compliant += 1; continue }
    if (rule?.status === 'exempt') {
      const until = Date.parse(text(rule?.exemptionUntil))
      if (Number.isFinite(at) && Number.isFinite(until) && at < until) exempt += 1
      else deviation += 1
      continue
    }
    deviation += 1
  }
  return { moduleId: 'host-posture', ruleVersion: 'host-posture/1', status: 'ok', compliant, deviation, exempt }
}

export function evaluateInternalServiceReview(input = {}) {
  const approvals = Array.isArray(input.approvals) ? input.approvals : []
  if (input.approvalsComplete === false)
    return { moduleId: 'internal-service-review', ruleVersion: 'internal-service-review/1', status: 'materials_incomplete' }
  const at = Date.parse(text(input.at))
  const services = (Array.isArray(input.services) ? input.services : []).map(row => {
    const approval = approvals.find(item => text(item?.resourceId) === text(row?.resourceId) && text(item?.id) === text(row?.approvalId))
    const until = Date.parse(text(approval?.validUntil))
    const valid = Boolean(approval) && Number.isFinite(at) && Number.isFinite(until) && at < until
    return { id: text(row?.id), resourceId: text(row?.resourceId), approvalId: text(row?.approvalId), valid }
  })
  return {
    moduleId: 'internal-service-review', ruleVersion: 'internal-service-review/1',
    status: services.some(row => !row.valid) ? 'pending_review' : 'ok',
    services, pending: services.filter(row => !row.valid).length,
  }
}

export function evaluateCredentialPolicyAudit(input = {}) {
  const at = Date.parse(text(input.at))
  const policies = Array.isArray(input.policies) ? input.policies : []
  const byPriority = new Map()
  for (const policy of policies) {
    const priority = Number(policy?.priority) || 0
    if (!byPriority.has(priority)) byPriority.set(priority, [])
    byPriority.get(priority).push(policy)
  }
  const conflicts = [...byPriority.entries()].filter(([, rows]) => new Set(rows.map(row => text(row?.effect))).size > 1).map(([priority]) => priority)
  if (conflicts.length)
    return { moduleId: 'credential-policy-audit', ruleVersion: 'credential-policy-audit/1', status: 'needs_decision', conflicts }
  const rows = policies.map(policy => {
    const until = Date.parse(text(policy?.exceptionUntil))
    const exceptionActive = Number.isFinite(at) && Number.isFinite(until) && at < until
    return { id: text(policy?.id), group: text(policy?.group), exceptionActive, effective: exceptionActive ? 'exception' : 'standard' }
  })
  return { moduleId: 'credential-policy-audit', ruleVersion: 'credential-policy-audit/1', status: 'ok', rows }
}

export function evaluateNetworkPathCheck(input = {}) {
  if (!text(input.lastHealthyAt))
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'unchecked', online: null }
  const lastHealthy = Date.parse(text(input.lastHealthyAt))
  if (!Number.isFinite(lastHealthy))
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'invalid_time', online: null, lastHealthyAt: text(input.lastHealthyAt) }
  const nowText = input.now === undefined || input.now === null ? '' : String(input.now).trim()
  const now = nowText ? Date.parse(nowText) : Date.now()
  if (!Number.isFinite(now))
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'invalid_now', online: null, lastHealthyAt: text(input.lastHealthyAt) }
  const disconnectedText = input.disconnectedAt === undefined || input.disconnectedAt === null ? '' : String(input.disconnectedAt).trim()
  const disconnected = disconnectedText ? Date.parse(disconnectedText) : NaN
  if (disconnectedText && !Number.isFinite(disconnected))
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'invalid_disconnect_time', online: null, lastHealthyAt: text(input.lastHealthyAt) }
  const maxAgeMinutes = Number(input.maxAgeMinutes)
  if (!Number.isFinite(maxAgeMinutes) || maxAgeMinutes <= 0)
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'missing_threshold', online: null, lastHealthyAt: text(input.lastHealthyAt) }
  const maxAge = maxAgeMinutes * 60000
  if (Number.isFinite(disconnected) && disconnected > now)
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'invalid_disconnect_time', online: null, lastHealthyAt: text(input.lastHealthyAt) }
  if (lastHealthy > now)
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'future_time', online: null, lastHealthyAt: text(input.lastHealthyAt) }
  if (Number.isFinite(disconnected) && disconnected > lastHealthy)
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'disconnected', online: false, lastHealthyAt: text(input.lastHealthyAt) }
  if (now - lastHealthy > maxAge)
    return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'stale', online: false, lastHealthyAt: text(input.lastHealthyAt) }
  return { moduleId: 'network-path-check', ruleVersion: 'network-path-check/1', status: 'available', online: true, lastHealthyAt: text(input.lastHealthyAt) }
}

const CATALOG_EVALUATORS = Object.freeze({
  'scope-attribution': evaluateScopeAttribution,
  'subdomain-discovery': evaluateSubdomainDiscovery,
  'service-discovery': evaluateServiceDiscovery,
  'web-liveness': evaluateWebLiveness,
  'content-discovery': evaluateContentDiscovery,
  'material-parse': evaluateMaterialParse,
  'api-contract-test': evaluateApiContractTest,
  'file-boundary-test': evaluateFileBoundary,
  'result-summary': evaluateResultSummary,
  'project-check': evaluateProjectCheck,
  'dns-origin-analysis': evaluateDnsOrigin,
  'surface-discovery': evaluateSurfaceDiscovery,
  'js-analysis': evaluateJsAnalysis,
  'api-schema-analysis': evaluateApiSchemaAnalysis,
  'public-source-research': evaluatePublicSourceResearch,
  'business-map': evaluateBusinessMap,
  'variant-research': evaluateVariantResearch,
  'template-check': evaluateTemplateCheck,
  'identity-compare': evaluateIdentityCompare,
  'auth-session-test': evaluateAuthSessionTest,
  'injection-test': evaluateInjectionTest,
  'client-side-test': evaluateClientSideTest,
  'server-fetch-test': evaluateServerFetch,
  'business-logic-test': evaluateBusinessLogic,
  'protocol-boundary-test': evaluateProtocolBoundary,
  'config-exposure-test': evaluateConfigExposure,
  'crypto-transport-test': evaluateCryptoTransport,
  'ai-app-test': evaluateAiApp,
  'targeted-verify': evaluateTargetedVerify,
  'impact-proof': evaluateImpactProof,
  'code-audit': evaluateCodeAudit,
  'ctf-solve': evaluateCtfSolve,
  'js-resource-discovery': evaluateJsResourceDiscovery,
  'js-chunk-discovery': evaluateJsChunkDiscovery,
  'sourcemap-recovery': evaluateSourceMapRecovery,
  'js-deobfuscation': evaluateJsDeobfuscation,
  'secret-assessment': evaluateSecretAssessment,
  'jwt-analysis': evaluateJwtAnalysis,
  'traffic-analysis': evaluateTrafficAnalysis,
  'ad-recon': evaluateAdRecon,
  'ad-path-review': evaluateAdPathReview,
  'host-posture': evaluateHostPosture,
  'internal-service-review': evaluateInternalServiceReview,
  'credential-policy-audit': evaluateCredentialPolicyAudit,
  'network-path-check': evaluateNetworkPathCheck,
  'asset-discovery': evaluateAssetDiscovery,
  fingerprint: evaluateFingerprint,
  'nday-match': evaluateNdayMatch,
  'component-applicability': evaluateComponentApplicability,
  'change-research': evaluateChangeResearch,
  'version-reproduction': evaluateVersionReproduction,
  'response-diff': evaluateResponseDiff,
  'evidence-review': evaluateEvidenceReview,
  'local-retest': evaluateLocalRetest,
  'patch-review-chain': evaluatePatchReviewChain,
})

function shallowCopy(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : value
}

function mapped(value, map) {
  const key = text(value)
  return map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : key
}

function withoutPath(source, path) {
  const out = JSON.parse(JSON.stringify(source ?? {}))
  const parts = String(path || '').split('.').filter(Boolean)
  let target = out
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (!target || typeof target !== 'object') return out
    target = target[parts[index]]
  }
  if (target && typeof target === 'object') delete target[parts[parts.length - 1]]
  return out
}

const PARAMETERIZED_EVALUATORS = Object.freeze({
  'scope-attribution': (input, p) => {
    const base = evaluateScopeAttribution(input)
    if (!Object.keys(p.orgAliases).length) return base
    if (base.status === 'conflict') {
      const owners = [...new Set((base.owners || []).map(owner => mapped(owner, p.orgAliases)).filter(Boolean))]
      if (owners.length === 1) return { ...base, status: 'attributed', ownerId: owners[0], owners: undefined, aliasesApplied: true }
      return { ...base, owners }
    }
    if (base.status === 'attributed') return { ...base, ownerId: mapped(base.ownerId, p.orgAliases), aliasesApplied: true }
    return base
  },
  'asset-discovery': (input, p) => {
    if (!Object.keys(p.fieldMap).length) return evaluateAssetDiscovery(input)
    const remap = row => {
      if (!row || typeof row !== 'object') return row
      const out = { ...row }
      for (const [canonical, source] of Object.entries(p.fieldMap)) {
        if (out[canonical] === undefined && source && out[source] !== undefined) out[canonical] = out[source]
      }
      return out
    }
    return evaluateAssetDiscovery({
      ...input,
      deployments: Array.isArray(input.deployments) ? input.deployments.map(remap) : input.deployments,
      registry: Array.isArray(input.registry) ? input.registry.map(remap) : input.registry,
    })
  },
  'subdomain-discovery': (input, p) => {
    if (p.trimTrailingDot !== false) return evaluateSubdomainDiscovery(input)
    const groups = new Map()
    const unassigned = []
    for (const row of Array.isArray(input.rows) ? input.rows : []) {
      const tenantId = text(row?.tenantId)
      const domain = text(row?.domain).toLowerCase()
      if (!tenantId) { unassigned.push({ domain: text(row?.domain), sourceRow: Number(row?.sourceRow) || 0 }); continue }
      const key = tenantId + '\u0000' + domain
      if (!groups.has(key)) groups.set(key, { tenantId, domain, sources: [] })
      groups.get(key).sources.push({ domain: text(row?.domain), sourceRow: Number(row?.sourceRow) || 0 })
    }
    return { moduleId: 'subdomain-discovery', ruleVersion: 'subdomain-discovery/1', groups: [...groups.values()], unassigned }
  },
  'dns-origin-analysis': (input, p) => evaluateDnsOrigin({
    ...input,
    at: p.evaluatedAt || input.at,
  }),
  'service-discovery': (input, p) => evaluateServiceDiscovery({
    ...input,
    catalog: (Array.isArray(input.catalog) ? input.catalog : []).map(row => ({ ...row, environment: mapped(row?.environment, p.environmentMap) })),
    services: (Array.isArray(input.services) ? input.services : []).map(row => ({ ...row, environment: mapped(row?.environment, p.environmentMap) })),
  }),
  'web-liveness': (input, p) => evaluateWebLiveness({
    ...input,
    thresholdMinutes: p.maxAgeMinutes === null ? input.thresholdMinutes : p.maxAgeMinutes,
  }),
  'surface-discovery': (input, p) => evaluateSurfaceDiscovery({
    ...input,
    routes: (Array.isArray(input.routes) ? input.routes : []).map(row => ({
      ...row,
      deprecated: row?.deprecated === true || p.deprecatedStatuses.includes(text(row?.status).toLowerCase()),
    })),
  }),
  'content-discovery': (input, p) => {
    if (p.caseSensitive !== false) return evaluateContentDiscovery(input)
    const normalize = value => text(value).toLowerCase()
    return evaluateContentDiscovery({
      ...input,
      packagePaths: (Array.isArray(input.packagePaths) ? input.packagePaths : []).map(normalize),
      allowList: (Array.isArray(input.allowList) ? input.allowList : []).map(normalize),
    })
  },
  'js-analysis': (input, p) => evaluateJsAnalysis({
    ...input,
    frontendRefs: (Array.isArray(input.frontendRefs) ? input.frontendRefs : []).map(ref => ({
      ...ref,
      aliasOf: p.aliasMap[text(ref?.id)] || ref?.aliasOf,
    })),
  }),
  'api-schema-analysis': (input, p) => evaluateApiSchemaAnalysis({
    ...input,
    operations: (Array.isArray(input.operations) ? input.operations : []).map(row => ({
      ...row,
      operationId: mapped(row?.operationId, p.operationRenames),
    })),
  }),
  fingerprint: (input, p) => {
    const ecosystem = mapped(input.ecosystem, p.ecosystemMap)
    const base = evaluateFingerprint({ ...input, ecosystem })
    if (input.artifactEcosystem === undefined) return base
    const artifactEcosystem = mapped(input.artifactEcosystem, p.ecosystemMap)
    if (ecosystem && artifactEcosystem && ecosystem !== artifactEcosystem) {
      return {
        ...base,
        status: 'conflict',
        conflicts: [...base.conflicts, { field: 'ecosystem', declared: ecosystem, artifact: artifactEcosystem, reason: '声明与交付制品生态不一致' }],
      }
    }
    return { ...base, artifactEcosystem, conflicts: base.conflicts.filter(item => item.field !== 'ecosystem') }
  },
  'public-source-research': (input, p) => {
    const base = evaluatePublicSourceResearch(input)
    if (p.validityDays === null) return base
    const at = Date.parse(p.evaluatedAt || input.at || new Date().toISOString())
    const raw = new Map((Array.isArray(input.references) ? input.references : []).map(row => [text(row?.id), row]))
    const expired = []
    const valid = base.valid.filter(ref => {
      const row = raw.get(text(ref.id)) || {}
      const dating = Date.parse(text(row.checkedAt || row.publishedAt || row.updatedAt))
      const stale = Number.isFinite(at) && Number.isFinite(dating) && (at - dating) / 86400000 > p.validityDays
      if (stale) expired.push({ ...ref, datedAt: text(row.checkedAt || row.publishedAt || row.updatedAt) })
      return !stale
    })
    return { ...base, valid, expired }
  },
  'material-parse': (input, p) => evaluateMaterialParse({
    ...input,
    header: (Array.isArray(input.header) ? input.header : []).map(column => mapped(column, p.columnMap)),
  }),
  'business-map': (input, p) => evaluateBusinessMap({
    ...input,
    rules: (Array.isArray(input.rules) ? input.rules : []).map(row => ({ ...row, role: mapped(row?.role, p.roleAliases) })),
  }),
  'nday-match': (input, p) => evaluateNdayMatch({
    ...input,
    channel: mapped(input.channel, p.channelMap),
    advisory: input.advisory ? { ...input.advisory, channel: mapped(input.advisory.channel, p.channelMap) } : input.advisory,
  }),
  'change-research': (input, p) => {
    let fixCommit = text(input.fixCommit)
    const key = text(input.changeId || fixCommit)
    if (key && p.changeMap[key]) fixCommit = text(p.changeMap[key])
    let ancestry = input.ancestry
    if (!ancestry && fixCommit && text(input.buildCommit) === fixCommit) ancestry = 'ancestor'
    return evaluateChangeResearch({ ...input, fixCommit, ancestry })
  },
  'component-applicability': (input, p) => {
    const config = input.config && typeof input.config === 'object' ? input.config : null
    const conditions = (Array.isArray(input.conditions) ? input.conditions : []).map(condition => {
      if (!config || condition?.value === true || condition?.value === false) return condition
      const key = p.configKeyAliases[text(condition?.id)] || text(condition?.id)
      const value = config[key]
      return typeof value === 'boolean' ? { ...condition, value, evidence: text(condition?.evidence) || 'config:' + key } : condition
    })
    return evaluateComponentApplicability({ ...input, conditions })
  },
  'version-reproduction': (input, p) => {
    let environmentMatch = input.environmentMatch
    if (environmentMatch === false && Array.isArray(input.environmentDifferences)) {
      const remaining = input.environmentDifferences.map(text).filter(tag => tag && !p.ignoredEnvironmentTags.includes(tag))
      if (!remaining.length) environmentMatch = true
    }
    return evaluateVersionReproduction({ ...input, environmentMatch })
  },
  'variant-research': (input, p) => evaluateVariantResearch({
    ...input,
    cases: (Array.isArray(input.cases) ? input.cases : []).map(row => ({ ...row, branch: mapped(row?.branch, p.branchMap) })),
  }),
  'template-check': (input, p) => evaluateTemplateCheck({
    ...input,
    report: { ...(input.report || {}), formatVersion: text(input.report?.formatVersion) || p.defaultFormatVersion },
  }),
  'identity-compare': (input, p) => {
    const base = evaluateIdentityCompare(input)
    if (!base.rows || !Object.keys(p.roleDisplayNames).length) return base
    return { ...base, rows: base.rows.map(row => ({ ...row, roleDisplayName: p.roleDisplayNames[row.role] || row.role })) }
  },
  'auth-session-test': (input, p) => {
    const base = evaluateAuthSessionTest(input)
    if (!p.clockSkewSeconds || !Array.isArray(base.cases)) return base
    const raw = Array.isArray(input.cases) ? input.cases : []
    const cases = base.cases.map((row, index) => {
      if (row.status !== 'mismatch') return row
      const expectedAt = Date.parse(text(raw[index]?.expectedAt))
      const actualAt = Date.parse(text(raw[index]?.actualAt))
      if (!Number.isFinite(expectedAt) || !Number.isFinite(actualAt)) return row
      const skew = Math.abs(expectedAt - actualAt) <= p.clockSkewSeconds * 1000
      return skew ? { ...row, status: 'match', skewAdjusted: true } : row
    })
    return { ...base, cases, status: cases.some(row => row.status === 'mismatch') ? 'mismatch' : 'ok' }
  },
  'api-contract-test': (input, p) => {
    if (!Object.keys(p.fieldAliases).length) return evaluateApiContractTest(input)
    const grouped = new Map()
    for (const row of Array.isArray(input.assertions) ? input.assertions : []) {
      const field = mapped(row?.field, p.fieldAliases)
      const current = grouped.get(field) || { field, declaredType: '', observedType: '' }
      if (!current.declaredType) current.declaredType = text(row?.declaredType)
      if (!current.observedType) current.observedType = text(row?.observedType)
      grouped.set(field, current)
    }
    return evaluateApiContractTest({ ...input, assertions: [...grouped.values()] })
  },
  'injection-test': (input, p) => {
    if (!p.specVersion) return evaluateInjectionTest(input)
    const tests = Array.isArray(input.tests) ? input.tests : []
    const scoped = tests.filter(row => text(row?.specVersion) === p.specVersion)
    const outdated = tests.filter(row => text(row?.specVersion) !== p.specVersion).map(row => text(row?.assertionId) || text(row?.id) || '')
    const result = evaluateInjectionTest({ ...input, tests: scoped })
    return {
      ...result,
      specVersion: p.specVersion,
      outdated,
      ...(scoped.length ? {} : { reason: '测试条目不属于当前内部规范版本' }),
    }
  },
  'client-side-test': (input, p) => {
    const normalize = value => {
      const valueText = String(value ?? '')
      if (p.whitespacePolicy === 'trim') return valueText.trim()
      if (p.whitespacePolicy === 'collapse') return valueText.replace(/\s+/g, ' ').trim()
      return valueText
    }
    return evaluateClientSideTest({
      ...input,
      expectedText: normalize(input.expectedText),
      actualText: normalize(input.actualText),
    })
  },
  'server-fetch-test': (input, p) => {
    const policyVersion = mapped(input.policyVersion, p.policyVersionAliases)
    const cases = (Array.isArray(input.cases) ? input.cases : []).map(row => ({
      ...row,
      policyVersion: mapped(row?.policyVersion, p.policyVersionAliases),
    }))
    const result = evaluateServerFetch({ ...input, policyVersion, cases })
    const versions = [...new Set([policyVersion, ...cases.map(row => text(row.policyVersion))].filter(Boolean))]
    if (versions.length > 1) return { ...result, status: 'policy_version_mismatch', versions, reason: '策略版本不一致，不能直接比较' }
    return result
  },
  'file-boundary-test': (input, p) => {
    const base = evaluateFileBoundary(input)
    if (!p.allowedArtifactKinds.length) return base
    const raw = Array.isArray(input.cases) ? input.cases : []
    const cases = base.cases.map((row, index) => {
      const retained = (Array.isArray(raw[index]?.artifacts) ? raw[index].artifacts : []).map(text)
      const disallowed = retained.filter(kind => !p.allowedArtifactKinds.includes(kind))
      if (disallowed.length) return { ...row, status: 'unexpected_artifact', disallowedArtifacts: disallowed }
      return { ...row, retainedArtifacts: retained }
    })
    return { ...base, cases }
  },
  'business-logic-test': (input, p) => {
    const base = evaluateBusinessLogic(input)
    const rules = Object.entries(p.allowedTransitions)
    if (!rules.length) return base
    const invalidTransitions = (Array.isArray(input.events) ? input.events : []).filter(event => text(event?.from) && text(event?.to))
      .filter(event => {
        const allowed = String(p.allowedTransitions[text(event.from)] || '').split(',').map(text).filter(Boolean)
        return !allowed.includes(text(event.to))
      })
      .map(event => ({ id: text(event.id), from: text(event.from), to: text(event.to) }))
    return {
      ...base,
      status: invalidTransitions.length ? 'invalid_transition' : base.status,
      invalidTransitions,
    }
  },
  'protocol-boundary-test': (input, p) => {
    const ignored = p.ignoredFields
    if (!ignored.length) return evaluateProtocolBoundary(input)
    let left = input.leftFields || {}
    let right = input.rightFields || {}
    for (const path of ignored) {
      left = withoutPath(left, path)
      right = withoutPath(right, path)
    }
    const result = evaluateProtocolBoundary({ ...input, leftFields: left, rightFields: right })
    return { ...result, ignoredFields: ignored }
  },
  'config-exposure-test': (input, p) => {
    const layers = (Array.isArray(input.layers) ? input.layers : []).map(row => {
      if (row && Number.isSafeInteger(Number(row.order))) return row
      const index = p.layerOrder.indexOf(text(row?.name))
      return index >= 0 ? { ...row, order: index } : row
    })
    return evaluateConfigExposure({ ...input, layers })
  },
  'crypto-transport-test': (input, p) => evaluateCryptoTransport({
    ...input,
    thresholdDays: p.warningDays === null ? input.thresholdDays : p.warningDays,
  }),
  'ai-app-test': (input, p) => {
    if (!Object.keys(p.categoryMap).length) return evaluateAiApp(input)
    return evaluateAiApp({
      ...input,
      cases: (Array.isArray(input.cases) ? input.cases : []).map(row => ({
        ...row,
        expected: row?.expected === undefined || row?.expected === null ? row.expected : mapped(row.expected, p.categoryMap),
        actual: row?.actual === undefined || row?.actual === null ? row.actual : mapped(row.actual, p.categoryMap),
      })),
    })
  },
  'targeted-verify': (input, p) => {
    const assertions = (Array.isArray(input.assertions) ? input.assertions : []).map(row => {
      const raw = text(row?.status)
      const status = mapped(raw, p.ticketStatusMap) || mapped(raw.toLowerCase(), p.ticketStatusMap)
      if (!status || (row.executed !== undefined && row.passed !== undefined)) return row
      return { ...row, executed: ['passed', 'failed'].includes(status), passed: status === 'passed' }
    })
    return evaluateTargetedVerify({ ...input, assertions })
  },
  'impact-proof': (input, p) => {
    const base = evaluateImpactProof(input)
    if (p.windowMinutes === null) return base
    const now = Date.parse(p.now || input.now || new Date().toISOString())
    const raw = Array.isArray(input.events) ? input.events : []
    const events = raw.filter(event => {
      const at = Date.parse(text(event?.at || event?.completedAt))
      return Number.isFinite(now) && Number.isFinite(at) && now - at >= 0 && (now - at) / 60000 <= p.windowMinutes
    })
    return { ...evaluateImpactProof({ ...input, events }), excludedByWindow: raw.length - events.length, windowMinutes: p.windowMinutes }
  },
  'response-diff': (input, p) => evaluateResponseDiff({
    ...input,
    ignoreFields: [...new Set([...(Array.isArray(input.ignoreFields) ? input.ignoreFields : []), ...p.ignoreFields])],
  }),
  'evidence-review': (input, p) => {
    const base = evaluateEvidenceReview(input)
    if (!p.reviewerRoles.length || base.status !== 'valid') return base
    const role = text(input.reviewerRole)
    if (!role || !p.reviewerRoles.includes(role))
      return { ...base, status: 'reviewer_not_allowed', reviewerRole: role, allowedReviewers: p.reviewerRoles }
    return { ...base, reviewerRole: role }
  },
  'local-retest': (input, p) => {
    const base = evaluateLocalRetest(input)
    if (!Object.keys(p.ticketMap).length) return base
    const ticket = text(input.ticketId)
    if (!ticket) return base
    const canonical = p.ticketMap[ticket]
    if (canonical && text(input.issueId) && canonical !== text(input.issueId))
      return { ...base, status: 'ticket_mismatch', ticketId: ticket, mappedTicketId: canonical, issueId: text(input.issueId) }
    return { ...base, mappedTicketId: canonical || ticket }
  },
  'result-summary': (input, p) => {
    if (p.groupBy !== 'owner') return evaluateResultSummary(input)
    const byOwner = new Map()
    for (const group of Array.isArray(input.groups) ? input.groups : []) {
      for (const source of Array.isArray(group?.sources) ? group.sources : []) {
        const key = text(source?.owner || source?.ownerId) || 'unknown'
        if (!byOwner.has(key)) byOwner.set(key, [])
        byOwner.get(key).push(source)
      }
    }
    return evaluateResultSummary({
      ...input,
      groups: [...byOwner.entries()].map(([owner, sources]) => ({ groupId: 'owner:' + owner, computed: true, sources })),
    })
  },
  'code-audit': (input, p) => {
    const base = evaluateCodeAudit(input)
    if (!Array.isArray(input.currentFiles)) return base
    const current = new Set(input.currentFiles.map(text))
    const raw = Array.isArray(input.findings) ? input.findings : []
    const findings = base.findings.map((finding, index) => {
      const file = text(raw[index]?.file)
      const mappedFile = mapped(file, p.fileRenameMap) || file
      const located = current.has(file) || current.has(mappedFile)
      return { ...finding, file, mappedFile, located }
    })
    return { ...base, status: findings.some(finding => !finding.located) ? 'relocated' : base.status, findings }
  },
  'project-check': (input, p) => {
    const requirements = (Array.isArray(input.requirements) ? input.requirements : []).map(row => ({
      ...row,
      owner: mapped(row?.owner, p.ownerMap),
    }))
    const ownersById = new Map()
    for (const row of requirements) {
      const id = text(row?.id)
      if (!id) continue
      const key = [id, text(row?.text), row?.revision === undefined ? '' : String(row.revision)].join('\u0000')
      if (!ownersById.has(key)) ownersById.set(key, new Set())
      if (text(row.owner)) ownersById.get(key).add(text(row.owner))
    }
    const ownerConflicts = [...ownersById.entries()].filter(([, owners]) => owners.size > 1)
      .map(([key, owners]) => ({ id: key.split('\u0000')[0], owners: [...owners] }))
    const base = evaluateProjectCheck({ ...input, requirements })
    if (ownerConflicts.length) {
      return { ...base, status: 'duplicate_conflict', conflicts: [...(base.conflicts || []), ...ownerConflicts], completed: 0 }
    }
    const ownerFor = new Map(requirements.map(row => [text(row.id), text(row.owner)]))
    return { ...base, rows: (base.rows || []).map(row => ({ ...row, owner: ownerFor.get(text(row.id)) || '' })) }
  },
  'ctf-solve': (input, p) => {
    const base = evaluateCtfSolve(input)
    const score = Math.round(Number(base.score || 0) * p.scoreScale * 100) / 100
    return { ...base, score, competition: p.competition || text(input.competition), scoreScale: p.scoreScale }
  },
  'js-resource-discovery': (input, p) => {
    const mapDirectory = value => {
      const valueText = text(value)
      for (const [alias, canonical] of Object.entries(p.buildDirectoryMap)) {
        if (valueText === alias) return canonical
        if (valueText.startsWith(alias + '/')) return canonical + valueText.slice(alias.length)
      }
      return valueText
    }
    const resources = (Array.isArray(input.resources) ? input.resources : []).map(row => ({
      ...row,
      id: mapDirectory(row?.id),
      directory: mapDirectory(row?.directory || ''),
      path: row?.path ? mapDirectory(row.path) : row?.path,
    }))
    const base = evaluateJsResourceDiscovery({ ...input, resources })
    return { ...base, resources }
  },
  'js-chunk-discovery': (input, p) => {
    const manifests = Object.fromEntries(Object.entries(input.manifests || {}).map(([key, value]) => [mapped(key, p.buildAliases), value]))
    const routes = (Array.isArray(input.routes) ? input.routes : []).map(row => ({ ...row, buildId: mapped(row?.buildId, p.buildAliases) }))
    return evaluateJsChunkDiscovery({ ...input, routes, manifests })
  },
  'sourcemap-recovery': (input, p) => {
    if (p.allowedLicenseSources.length && p.allowedLicenseSources.includes(text(input.license))) {
      return evaluateSourceMapRecovery({ ...input, license: 'allowed', licenseSource: text(input.license) })
    }
    return evaluateSourceMapRecovery(input)
  },
  'js-deobfuscation': (input, p) => {
    const base = evaluateJsDeobfuscation(input)
    const raw = Array.isArray(input.outputs) ? input.outputs : []
    return {
      ...base,
      outputs: base.outputs.map((row, index) => {
        const stage = text(raw[index]?.stage)
        return { ...row, stage, stageLabel: p.stageLabels[stage] || stage }
      }),
    }
  },
  'secret-assessment': (input, p) => {
    const alerts = Array.isArray(input.alerts) ? input.alerts : []
    const rows = alerts.map(row => {
      let status = 'open'
      if (row?.disposition === 'revoked') status = p.closeReviewStates.includes(text(row?.review)) ? 'disposed' : 'pending_review'
      else if (row?.locationChanged === true) status = 'relocated'
      return { id: text(row?.id), status, closeReviewStates: p.closeReviewStates }
    })
    return { moduleId: 'secret-assessment', ruleVersion: 'secret-assessment/1', rows }
  },
  'jwt-analysis': (input, p) => evaluateJwtAnalysis({
    ...input,
    issuer: mapped(input.issuer, p.issuerAliases),
    expectedIssuer: mapped(input.expectedIssuer, p.issuerAliases),
  }),
  'traffic-analysis': (input, p) => {
    const base = evaluateTrafficAnalysis(input)
    const format = value => {
      const at = Date.parse(text(value))
      if (!Number.isFinite(at)) return ''
      const iso = new Date(at).toISOString()
      if (p.timePrecision === 's') return iso.slice(0, 19) + 'Z'
      if (p.timePrecision === 'minute') return iso.slice(0, 16) + ':00Z'
      return iso
    }
    return {
      ...base,
      timePrecision: p.timePrecision,
      times: (Array.isArray(input.events) ? input.events : []).map(event => format(event?.at || event?.time || event?.timestamp)),
    }
  },
  'ad-recon': (input, p) => evaluateAdRecon({
    ...input,
    subjects: (Array.isArray(input.subjects) ? input.subjects : []).map(row => ({ ...row, orgId: mapped(row?.orgId, p.orgAliases) })),
  }),
  'ad-path-review': (input, p) => {
    const base = evaluateAdPathReview(input)
    if (p.allowedSyncDelayMinutes === null) return base
    const approvalAt = Date.parse(text(input.approval?.revokedAt))
    const certAt = Date.parse(text(input.certificate?.disabledAt))
    if (!Number.isFinite(approvalAt) || !Number.isFinite(certAt)) return base
    const delay = Math.abs(certAt - approvalAt) / 60000
    return {
      ...base,
      status: delay <= p.allowedSyncDelayMinutes ? 'synced' : 'delayed',
      syncDelayMinutes: delay,
      allowedSyncDelayMinutes: p.allowedSyncDelayMinutes,
    }
  },
  'host-posture': (input, p) => {
    let baselineVersion = text(input.baselineVersion)
    if (p.baselineVersion && (!baselineVersion || baselineVersion === 'latest')) baselineVersion = p.baselineVersion
    return { ...evaluateHostPosture({ ...input, baselineVersion }), baselineVersion: baselineVersion || null }
  },
  'internal-service-review': (input, p) => {
    let services = Array.isArray(input.services) ? input.services : []
    if (p.businessGroup) {
      services = services.filter(row => {
        const resourceId = text(row?.resourceId)
        const group = text(p.serviceGroups[resourceId] || row?.group)
        return group === p.businessGroup
      })
    }
    return { ...evaluateInternalServiceReview({ ...input, services }), businessGroup: p.businessGroup }
  },
  'credential-policy-audit': (input, p) => evaluateCredentialPolicyAudit({
    ...input,
    policies: (Array.isArray(input.policies) ? input.policies : []).map(policy => {
      const raw = text(policy?.priority)
      const value = Object.prototype.hasOwnProperty.call(p.priorityMap, raw) ? p.priorityMap[raw] : Number(policy?.priority)
      return { ...policy, priority: Number.isFinite(value) ? value : 0 }
    }),
  }),
  'network-path-check': (input, p) => evaluateNetworkPathCheck({
    ...input,
    maxAgeMinutes: p.maxAgeMinutes === null ? input.maxAgeMinutes : p.maxAgeMinutes,
  }),
})

export function catalogEvaluatorFor(moduleId) {
  return CATALOG_EVALUATORS[String(moduleId || '')] || null
}

export function evaluateCatalogModule(moduleId, input = {}, parameters = {}) {
  const id = String(moduleId || '')
  const evaluator = CATALOG_EVALUATORS[id]
  if (!evaluator) return null
  let normalized
  try {
    normalized = normalizeModuleParameters(id, parameters)
  } catch {
    normalized = defaultModuleParameters(id)
  }
  const custom = PARAMETERIZED_EVALUATORS[id]
  const result = custom ? custom(input || {}, normalized) : evaluator(input || {})
  const parameterDigest = moduleParameterDigest(id, normalized)
  const customParameters = hasCustomModuleParameters(id, normalized)
  return {
    ...result,
    ruleVersion: customParameters && result.ruleVersion
      ? result.ruleVersion + '+p.' + parameterDigest.slice(0, 12)
      : result.ruleVersion,
    parametersDigest: parameterDigest,
    ...(customParameters ? { personalParametersApplied: true } : {}),
  }
}
