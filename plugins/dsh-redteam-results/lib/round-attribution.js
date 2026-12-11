import { createHash } from 'node:crypto'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const json = value => {
  if (value && typeof value === 'object') return value
  try { return JSON.parse(value) } catch { return null }
}
const text = (value, max = 2000) => String(value ?? '').trim().slice(0, max)
const timestamp = value => {
  if (value === undefined || value === null || value === '') return 0
  const parsed = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : 0
}

export function roundIdOf(rootId, startedAt) {
  const root = text(rootId)
  const start = Number(startedAt)
  return root && Number.isFinite(start) && start > 0 ? `${root}:${start}` : ''
}

export function targetKeyOf(value) {
  const raw = text(value)
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    const path = parsed.pathname.replace(/\/+$/, '')
    return parsed.origin + (path && path !== '/' ? path : '')
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase()
  }
}

function policyOf(store, rootId) {
  const row = store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(String(rootId || ''))
  return row ? json(row.record) : null
}

function businessRootOf(store, rootId) {
  return store.db.prepare('SELECT project_key FROM saker_business_roots WHERE root_id=?').get(String(rootId || '')) || null
}

function archivedCount(store, rootId) {
  return Number(store.db.prepare('SELECT COUNT(*) AS n FROM task_rounds WHERE session_id=?').get(String(rootId || ''))?.n || 0)
}

export function objectVersionOf(kind, row = {}) {
  if (kind === 'finding') return text(row.updated_at || row.updatedAt || row.revision, 200)
  if (kind === 'material') return text(row.digest || row.object_version || row.objectVersion, 200)
  if (kind === 'request') return text(row.revision || row.requestRevision, 200) || digest(row).slice(0, 24)
  const { sessionId, ownerId, owner_id, object_version, objectVersion, ...content } = row
  return digest(content).slice(0, 24)
}

function normalizeScope(store, rootId, input = {}) {
  const root = text(rootId)
  const policy = input.policy || policyOf(store, root)
  const current = input.current === true
  const startedAt = Number(input.startedAt ?? policy?.startedAt)
  if (!root || !Number.isFinite(startedAt) || startedAt <= 0) return null
  const existing = store.db.prepare('SELECT * FROM saker_round_scopes WHERE root_id=? AND started_at=?').get(root, startedAt)
  const business = businessRootOf(store, root)
  const forceAssociation = input.forceAssociation === true
  const forceLabel = input.forceLabel === true || (forceAssociation && (input.label !== undefined || input.targetLabel !== undefined))
  const keepAssociation = !!existing && !forceAssociation
  const keepLabel = !!existing && !forceLabel
  const targetLabel = keepLabel ? text(existing.label, 500)
    : text(input.label ?? input.targetLabel ?? policy?.targetLabel ?? policy?.primaryTarget ?? policy?.target ?? existing?.label, 500)
  const associationLabel = text(input.target ?? policy?.primaryTarget ?? policy?.target ?? existing?.label ?? targetLabel, 500)
  const targetKey = keepAssociation ? text(existing.target_key, 500)
    : text(input.targetKey ?? policy?.targetKey ?? targetKeyOf(associationLabel), 500)
  const existingBindingSource = existing ? text(existing.binding_source || (existing.source === 'manual-binding' ? 'manual' : ''), 120) : ''
  const existingLabelSource = existing ? text(existing.label_source || (existing.source === 'manual-alias' ? 'manual' : ''), 120) : ''
  const bindingSource = forceAssociation ? 'manual' : (existingBindingSource || (existing ? '' : 'snapshot'))
  const labelSource = forceLabel ? text(input.labelSource || 'manual', 120) : (existingLabelSource || (existing ? '' : 'snapshot'))
  return {
    rootId: root,
    startedAt,
    roundId: roundIdOf(root, startedAt),
    generation: Math.max(1, Number(input.generation) || Number(existing?.generation) || archivedCount(store, root) + 1),
    projectKey: keepAssociation ? text(existing.project_key, 500)
      : text(input.projectKey ?? policy?.projectKey ?? business?.project_key, 500),
    targetKey,
    targetId: keepAssociation ? text(existing.target_id, 500)
      : text(input.targetId ?? policy?.targetId ?? targetKey, 500),
    environmentId: keepAssociation ? text(existing.environment_id, 300) : text(input.environmentId ?? policy?.environmentId, 300),
    hostSessionId: text(input.hostSessionId ?? existing?.host_session_id ?? policy?.hostSessionId ?? root, 500),
    label: targetLabel,
    state: input.state || existing?.state || (current ? 'current' : policy ? 'current' : 'archived'),
    source: forceAssociation ? 'manual-binding'
      : forceLabel ? (bindingSource === 'manual' ? 'manual-binding' : 'manual-alias')
        : existing ? text(existing.source || (current ? 'current-policy' : 'archive'), 120)
          : text(input.source ?? (current ? 'current-policy' : 'archive'), 120),
    bindingSource,
    labelSource,
    bindingRevision: forceAssociation ? Number(input.bindingRevision || input.revision || Date.now()) : Number(existing?.binding_revision) || 0,
    labelRevision: forceLabel ? Number(input.labelRevision || input.revision || Date.now()) : Number(existing?.label_revision) || 0,
    bindingCommandId: forceAssociation ? text(input.commandId || existing?.binding_command_id, 200)
      : text(existing?.binding_command_id || '', 200),
    labelCommandId: forceLabel ? text(input.commandId || existing?.label_command_id, 200)
      : text(existing?.label_command_id || '', 200),
    snapshotRevision: text(input.snapshotRevision || existing?.snapshot_revision || '', 200),
  }
}

export function ensureRoundScope(store, rootId, input = {}) {
  const scope = normalizeScope(store, rootId, input)
  if (!scope) return null
  const now = Date.now()
  store.db.prepare(`INSERT INTO saker_round_scopes(
    root_id,started_at,generation,project_key,target_key,target_id,environment_id,
    host_session_id,label,state,source,binding_source,label_source,binding_revision,label_revision,
    binding_command_id,label_command_id,snapshot_revision,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(root_id,started_at) DO UPDATE SET
    generation=CASE WHEN excluded.generation>0 THEN excluded.generation ELSE generation END,
    project_key=CASE WHEN excluded.project_key<>'' THEN excluded.project_key ELSE project_key END,
    target_key=CASE WHEN excluded.target_key<>'' THEN excluded.target_key ELSE target_key END,
    target_id=CASE WHEN excluded.target_id<>'' THEN excluded.target_id ELSE target_id END,
    environment_id=CASE WHEN excluded.environment_id<>'' THEN excluded.environment_id ELSE environment_id END,
    host_session_id=CASE WHEN excluded.host_session_id<>'' THEN excluded.host_session_id ELSE host_session_id END,
    label=CASE WHEN excluded.label<>'' THEN excluded.label ELSE label END,
    state=excluded.state,
    source=CASE WHEN source IN ('manual-alias','manual-binding') AND excluded.source NOT IN ('manual-alias','manual-binding')
      THEN source ELSE excluded.source END,
    binding_source=CASE WHEN excluded.binding_source='manual' THEN 'manual' ELSE binding_source END,
    label_source=CASE WHEN excluded.label_source='manual' THEN 'manual' ELSE label_source END,
    binding_revision=CASE WHEN excluded.binding_revision>0 THEN excluded.binding_revision ELSE binding_revision END,
    label_revision=CASE WHEN excluded.label_revision>0 THEN excluded.label_revision ELSE label_revision END,
    binding_command_id=CASE WHEN excluded.binding_command_id<>'' THEN excluded.binding_command_id ELSE binding_command_id END,
    label_command_id=CASE WHEN excluded.label_command_id<>'' THEN excluded.label_command_id ELSE label_command_id END,
    snapshot_revision=CASE WHEN excluded.snapshot_revision<>'' THEN excluded.snapshot_revision ELSE snapshot_revision END,
    updated_at=excluded.updated_at`)
    .run(scope.rootId, scope.startedAt, scope.generation, scope.projectKey, scope.targetKey, scope.targetId,
      scope.environmentId, scope.hostSessionId, scope.label, scope.state, scope.source,
      scope.bindingSource, scope.labelSource, scope.bindingRevision, scope.labelRevision,
      scope.bindingCommandId, scope.labelCommandId, scope.snapshotRevision, now)
  return { ...scope, updatedAt: now }
}

export function currentRoundScope(store, rootId, input = {}) {
  const policy = input.policy || policyOf(store, rootId)
  if (!policy) return null
  return ensureRoundScope(store, rootId, { ...input, policy,
    startedAt: Number(policy.startedAt), current: true, state: 'current',
    generation: Number(input.generation) || archivedCount(store, rootId) + 1,
  })
}

export function roundScope(store, rootId, startedAt, input = {}) {
  const root = text(rootId)
  const start = Number(startedAt)
  const stored = store.db.prepare('SELECT * FROM saker_round_scopes WHERE root_id=? AND started_at=?').get(root, start)
  if (stored) return {
    rootId: stored.root_id, startedAt: Number(stored.started_at), roundId: roundIdOf(stored.root_id, stored.started_at),
    generation: Number(stored.generation) || 1, projectKey: stored.project_key, targetKey: stored.target_key,
    targetId: stored.target_id, environmentId: stored.environment_id, hostSessionId: stored.host_session_id,
    label: stored.label, state: stored.state, source: stored.source,
    bindingSource: stored.binding_source || (stored.source === 'manual-binding' ? 'manual' : ''),
    labelSource: stored.label_source || (stored.source === 'manual-alias' ? 'manual' : ''),
    bindingRevision: Number(stored.binding_revision) || 0, labelRevision: Number(stored.label_revision) || 0,
    bindingCommandId: stored.binding_command_id || '', labelCommandId: stored.label_command_id || '',
    snapshotRevision: stored.snapshot_revision || '',
    updatedAt: Number(stored.updated_at) || 0,
  }
  const policy = input.policy || null
  const business = businessRootOf(store, root)
  return {
    rootId: root, startedAt: start, roundId: roundIdOf(root, start),
    generation: Number(input.generation) || 1,
    projectKey: text(policy?.projectKey ?? input.projectKey ?? business?.project_key, 500),
    targetKey: text(input.targetKey ?? targetKeyOf(policy?.primaryTarget || policy?.target), 500),
    targetId: text(input.targetId ?? targetKeyOf(policy?.primaryTarget || policy?.target), 500),
    environmentId: text(input.environmentId ?? policy?.environmentId, 300),
    hostSessionId: text(policy?.hostSessionId ?? root, 500),
    label: text(policy?.primaryTarget || policy?.target, 500),
    state: input.state || 'current', source: input.source || 'policy-fallback',
    bindingSource: '', labelSource: '', bindingRevision: 0, labelRevision: 0,
    bindingCommandId: '', labelCommandId: '', snapshotRevision: '', updatedAt: 0,
  }
}

export function roundScopesForRoot(store, rootId) {
  return store.db.prepare('SELECT * FROM saker_round_scopes WHERE root_id=? ORDER BY started_at')
    .all(String(rootId || '')).map(row => ({
      rootId: row.root_id, startedAt: Number(row.started_at), roundId: roundIdOf(row.root_id, row.started_at),
      generation: Number(row.generation) || 1, projectKey: row.project_key, targetKey: row.target_key,
      targetId: row.target_id, environmentId: row.environment_id, hostSessionId: row.host_session_id,
      label: row.label, state: row.state, source: row.source,
      bindingSource: row.binding_source || (row.source === 'manual-binding' ? 'manual' : ''),
      labelSource: row.label_source || (row.source === 'manual-alias' ? 'manual' : ''),
      bindingRevision: Number(row.binding_revision) || 0, labelRevision: Number(row.label_revision) || 0,
      bindingCommandId: row.binding_command_id || '', labelCommandId: row.label_command_id || '',
      snapshotRevision: row.snapshot_revision || '',
      updatedAt: Number(row.updated_at) || 0,
    }))
}

export function repairRoundScopeAssociations(store) {
  const manualCommands = new Map()
  for (const row of store.db.prepare(`SELECT command_id,kind,status,result,updated_at FROM saker_command_records
    WHERE kind IN ('directory.round.bind','directory.round.rename')
      AND status IN ('completed','accepted') ORDER BY updated_at`).all()) {
    const raw = json(row.result)
    const value = raw && typeof raw === 'object' && raw.result && typeof raw.result === 'object' ? raw.result : raw
    const roundId = text(value?.roundId, 200)
    if (!roundId) continue
    const current = manualCommands.get(roundId) || {}
    const next = {
      commandId: row.command_id, kind: row.kind, value,
      revision: Number(row.updated_at) || Date.parse(String(row.updated_at)) || Date.now(),
    }
    if (row.kind === 'directory.round.bind') current.binding = next
    else current.label = next
    manualCommands.set(roundId, current)
  }
  const updateScope = (rootId, startedAt, existing, desired) => {
    const now = Date.now()
    if (!existing) {
      store.db.prepare(`INSERT INTO saker_round_scopes(
        root_id,started_at,generation,project_key,target_key,target_id,environment_id,
        host_session_id,label,state,source,binding_source,label_source,binding_revision,label_revision,
        binding_command_id,label_command_id,snapshot_revision,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        rootId, startedAt, desired.generation || 1, desired.projectKey || '', desired.targetKey || '',
        desired.targetId || '', desired.environmentId || '', desired.hostSessionId || rootId,
        desired.label || '', desired.state || 'archived', desired.source || 'archive-snapshot',
        desired.bindingSource || '', desired.labelSource || '', desired.bindingRevision || 0,
        desired.labelRevision || 0, desired.bindingCommandId || '', desired.labelCommandId || '',
        desired.snapshotRevision || '', now,
      )
      return
    }
    const unchanged = String(existing.project_key || '') === String(desired.projectKey || '')
      && String(existing.target_key || '') === String(desired.targetKey || '')
      && String(existing.target_id || '') === String(desired.targetId || '')
      && String(existing.environment_id || '') === String(desired.environmentId || '')
      && String(existing.label || '') === String(desired.label || '')
      && String(existing.state || '') === String(desired.state || '')
      && String(existing.source || '') === String(desired.source || '')
      && String(existing.binding_source || '') === String(desired.bindingSource || '')
      && String(existing.label_source || '') === String(desired.labelSource || '')
      && Number(existing.binding_revision || 0) === Number(desired.bindingRevision || 0)
      && Number(existing.label_revision || 0) === Number(desired.labelRevision || 0)
      && String(existing.binding_command_id || '') === String(desired.bindingCommandId || '')
      && String(existing.label_command_id || '') === String(desired.labelCommandId || '')
      && String(existing.snapshot_revision || '') === String(desired.snapshotRevision || '')
    if (unchanged) return
    store.db.prepare(`UPDATE saker_round_scopes SET project_key=?,target_key=?,target_id=?,environment_id=?,
      host_session_id=?,label=?,state=?,source=?,binding_source=?,label_source=?,binding_revision=?,label_revision=?,
      binding_command_id=?,label_command_id=?,snapshot_revision=?,updated_at=?
      WHERE root_id=? AND started_at=?`).run(
      desired.projectKey || '', desired.targetKey || '', desired.targetId || '', desired.environmentId || '',
      desired.hostSessionId || rootId, desired.label || '', desired.state || 'archived',
      desired.source || 'archive-snapshot', desired.bindingSource || '', desired.labelSource || '',
      desired.bindingRevision || 0, desired.labelRevision || 0, desired.bindingCommandId || '',
      desired.labelCommandId || '', desired.snapshotRevision || '', now,
      rootId, startedAt,
    )
  }

  const policies = store.db.prepare("SELECT session_id,record FROM task_policy WHERE parent_session=''").all()
  for (const root of policies) {
    const policy = json(root.record) || {}
    const startedAt = Number(policy.startedAt)
    if (!startedAt) continue
    const existing = store.db.prepare('SELECT * FROM saker_round_scopes WHERE root_id=? AND started_at=?')
      .get(root.session_id, startedAt)
    const bindingSource = existing?.binding_source || (existing?.source === 'manual-binding' ? 'manual' : '')
    const labelSource = existing?.label_source || (existing?.source === 'manual-alias' ? 'manual' : '')
    const manual = manualCommands.get(roundIdOf(root.session_id, startedAt)) || {}
    const bindingTrusted = bindingSource === 'manual' || !!manual.binding
    const existingLabel = text(existing?.label, 500)
    const normalizedSnapshotTarget = targetKeyOf(policy.primaryTarget || policy.target)
    const existingLabelIsUrl = existingLabel && normalizedSnapshotTarget
      && (targetKeyOf(existingLabel) === normalizedSnapshotTarget || existingLabel === policy.primaryTarget || existingLabel === policy.target)
    const labelTrusted = labelSource === 'manual' || existing?.source === 'manual-alias'
      || (existing?.source === 'manual-binding' && !!existingLabel && !existingLabelIsUrl)
      || !!manual.label
    const binding = manual.binding?.value || {}
    const targetLabel = text(manual.label?.value?.label || (labelTrusted ? existingLabel : '')
      || policy.targetLabel || policy.primaryTarget || policy.target || policy.targetId, 500)
    const targetKey = text(binding.targetKey
      || (bindingTrusted ? existing.target_key : existing?.target_key || policy.targetKey || targetKeyOf(policy.primaryTarget || policy.target)), 500)
    const targetId = text(binding.targetId || policy.targetId || targetKey, 500)
    const business = businessRootOf(store, root.session_id)
    updateScope(root.session_id, startedAt, existing, {
      generation: Number(existing?.generation) || archivedCount(store, root.session_id) + 1,
      projectKey: binding.projectKey || (bindingTrusted ? existing.project_key : text(policy.projectKey || business?.project_key || '', 500)),
      targetKey: binding.targetKey || (bindingTrusted ? existing.target_key : targetKey),
      targetId: binding.targetId || (bindingTrusted ? existing.target_id : targetId),
      environmentId: binding.environmentId ?? (bindingTrusted ? existing.environment_id : text(policy.environmentId || '', 300)),
      hostSessionId: text(existing?.host_session_id || policy.hostSessionId || root.session_id, 500),
      label: targetLabel,
      state: 'current',
      source: bindingTrusted ? 'manual-binding' : labelTrusted ? 'manual-alias' : 'current-policy',
      bindingSource: bindingTrusted ? 'manual' : '',
      labelSource: labelTrusted ? 'manual' : '',
      bindingRevision: Number(manual.binding?.revision || existing?.binding_revision) || 0,
      labelRevision: Number(manual.label?.revision || existing?.label_revision) || 0,
      bindingCommandId: manual.binding?.commandId || existing?.binding_command_id || '',
      labelCommandId: manual.label?.commandId || existing?.label_command_id || '',
      snapshotRevision: digest(policy),
    })
  }

  const archives = store.db.prepare("SELECT session_id,started_at,record FROM task_rounds ORDER BY session_id,started_at").all()
  const generationByRoot = new Map()
  for (const row of archives) {
    const rootId = row.session_id
    const generation = (generationByRoot.get(rootId) || 0) + 1
    generationByRoot.set(rootId, generation)
    const policy = json(row.record) || {}
    const startedAt = Number(row.started_at || policy.startedAt)
    const existing = store.db.prepare('SELECT * FROM saker_round_scopes WHERE root_id=? AND started_at=?')
      .get(rootId, startedAt)
    const bindingSource = existing?.binding_source || (existing?.source === 'manual-binding' ? 'manual' : '')
    const labelSource = existing?.label_source || (existing?.source === 'manual-alias' ? 'manual' : '')
    const manual = manualCommands.get(roundIdOf(rootId, startedAt)) || {}
    const bindingTrusted = bindingSource === 'manual' || !!manual.binding
    const existingLabel = text(existing?.label, 500)
    const normalizedSnapshotTarget = targetKeyOf(policy.primaryTarget || policy.target)
    const existingLabelIsUrl = existingLabel && normalizedSnapshotTarget
      && (targetKeyOf(existingLabel) === normalizedSnapshotTarget || existingLabel === policy.primaryTarget || existingLabel === policy.target)
    const labelTrusted = labelSource === 'manual' || existing?.source === 'manual-alias'
      || (existing?.source === 'manual-binding' && !!existingLabel && !existingLabelIsUrl)
      || !!manual.label
    const binding = manual.binding?.value || {}
    const targetLabel = text(manual.label?.value?.label || (labelTrusted ? existingLabel : '')
      || policy.targetLabel || policy.primaryTarget || policy.target || policy.targetId, 500)
    const targetKey = text(binding.targetKey
      || (bindingTrusted ? existing.target_key : existing?.target_key || policy.targetKey || targetKeyOf(policy.primaryTarget || policy.target)), 500)
    const targetId = text(binding.targetId || policy.targetId || targetKey, 500)
    updateScope(rootId, startedAt, existing, {
      generation: Number(existing?.generation) || generation,
      projectKey: binding.projectKey || (bindingTrusted ? existing.project_key : text(policy.projectKey || '', 500)),
      targetKey: binding.targetKey || (bindingTrusted ? existing.target_key : targetKey),
      targetId: binding.targetId || (bindingTrusted ? existing.target_id : targetId),
      environmentId: binding.environmentId ?? (bindingTrusted ? existing.environment_id : text(policy.environmentId || '', 300)),
      hostSessionId: text(existing?.host_session_id || policy.hostSessionId || rootId, 500),
      label: targetLabel,
      state: 'archived',
      source: bindingTrusted ? 'manual-binding' : labelTrusted ? 'manual-alias' : 'archive-snapshot',
      bindingSource: bindingTrusted ? 'manual' : '',
      labelSource: labelTrusted ? 'manual' : '',
      bindingRevision: Number(manual.binding?.revision || existing?.binding_revision) || 0,
      labelRevision: Number(manual.label?.revision || existing?.label_revision) || 0,
      bindingCommandId: manual.binding?.commandId || existing?.binding_command_id || '',
      labelCommandId: manual.label?.commandId || existing?.label_command_id || '',
      snapshotRevision: digest(policy),
    })
  }
}

function roundObjectIndexValues(kind, payload, objectId, mappedUpdatedAt) {
  const sortAt = kind === 'finding'
    ? text(payload.updatedAt || payload.updated_at || new Date(mappedUpdatedAt).toISOString(), 100)
    : String(mappedUpdatedAt)
  const searchText = kind === 'finding'
    ? [objectId, payload.title, payload.summary, payload.target, payload.description].filter(Boolean).join('\n')
    : kind === 'request'
      ? [kind, objectId, payload.url, payload.endpoint, payload.name, payload.authContext, payload.format].filter(Boolean).join('\n')
      : [kind, objectId, payload.url, payload.endpoint, payload.name, payload.format, payload.sourceUrl, payload.site].filter(Boolean).join('\n')
  return {
    sortAt,
    status: text(payload.status, 80),
    mode: text(payload.mode, 80),
    severity: text(payload.severity, 80),
    searchText,
    primaryText: text(payload.url || payload.endpoint || payload.name || objectId, 1000),
  }
}

function putRoundObject(store, scope, kind, row, attribution, record = null) {
  const objectId = text(row.id || row.object_id || row.objectId, 500)
  if (!scope || !objectId) return null
  const version = objectVersionOf(kind, row)
  const ownerId = text(row.sessionId || row.session_id || row.ownerId || row.owner_id || scope.rootId, 500)
  const payload = record || row
  const mappedUpdatedAt = Date.now()
  const index = roundObjectIndexValues(kind, payload, objectId, mappedUpdatedAt)
  store.db.prepare(`INSERT INTO saker_round_objects(
    root_id,started_at,object_kind,owner_id,object_id,object_version,attribution,record,
    sort_at,display_status,display_mode,display_severity,search_text,primary_text,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(root_id,started_at,object_kind,owner_id,object_id,object_version) DO UPDATE SET
    attribution=excluded.attribution,record=excluded.record,sort_at=excluded.sort_at,
    display_status=excluded.display_status,display_mode=excluded.display_mode,
    display_severity=excluded.display_severity,search_text=excluded.search_text,
    primary_text=excluded.primary_text,updated_at=excluded.updated_at`)
    .run(scope.rootId, scope.startedAt, kind, ownerId, objectId, version, attribution,
      JSON.stringify(payload), index.sortAt, index.status, index.mode, index.severity,
      index.searchText, index.primaryText, mappedUpdatedAt)
  return { kind, ownerId, id: objectId, version }
}

export function attributeTaskContext(store, rootId, context, previous = null) {
  if (!context || typeof context !== 'object') return []
  const scope = currentRoundScope(store, rootId)
  if (!scope) return []
  const hadHistory = archivedCount(store, rootId) > 0
  const written = []
  for (const kind of ['asset', 'request']) {
    const field = kind === 'asset' ? 'assets' : 'requests'
    const rows = Array.isArray(context[field]) ? context[field] : []
    const priorRows = Array.isArray(previous?.[field]) ? previous[field] : []
    const priorByIdentity = new Map(priorRows.map(row => [
      kind === 'request' ? String(row.id) + '\0' + String(row.revision || '') : String(row.id), row,
    ]))
    for (const row of rows) {
      const identity = kind === 'request' ? String(row.id) + '\0' + String(row.revision || '') : String(row.id)
      const version = objectVersionOf(kind, row)
      const old = priorByIdentity.get(identity)
      const changed = !old || objectVersionOf(kind, old) !== version
      const currentMapping = store.db.prepare(`SELECT 1 FROM saker_round_objects
        WHERE root_id=? AND started_at=? AND object_kind=? AND object_id=? AND object_version=? LIMIT 1`)
        .get(scope.rootId, scope.startedAt, kind, String(row.id), version)
      const anyMapping = store.db.prepare(`SELECT 1 FROM saker_round_objects
        WHERE root_id=? AND object_kind=? AND object_id=? AND object_version=? LIMIT 1`)
        .get(scope.rootId, kind, String(row.id), version)
      if (!changed && (currentMapping || (hadHistory === false && anyMapping))) continue
      const mapping = putRoundObject(store, scope, kind, { ...row, sessionId: scope.rootId }, 'context-save', row)
      if (mapping) written.push(mapping)
    }
  }
  return written
}

export function attributedObjectRows(store, scope, kind) {
  if (!scope) return []
  const rows = store.db.prepare(`SELECT object_kind,owner_id,object_id,object_version,attribution,record,updated_at
    FROM saker_round_objects WHERE root_id=? AND started_at=? AND object_kind=? ORDER BY updated_at,object_kind,object_id,object_version`)
    .all(scope.rootId, scope.startedAt, kind).map(row => ({
      kind: row.object_kind, ownerId: row.owner_id, id: row.object_id, version: row.object_version,
      attribution: row.attribution, updatedAt: Number(row.updated_at) || 0,
      record: json(row.record) || {},
    }))
  store.roundAttributionReadStats ||= { fullReads: 0, metadataReads: 0 }
  store.roundAttributionReadStats.fullReads += rows.length
  return rows
}

export function attributedObjectMetaRows(store, scope, kind, { text = '' } = {}) {
  if (!scope) return []
  store.roundAttributionReadStats ||= { fullReads: 0, metadataReads: 0 }
  store.roundAttributionReadStats.metadataReads += 1
  const term = String(text || '')
  const rows = store.db.prepare(`SELECT rowid AS entry_id,object_kind,owner_id,object_id,object_version,attribution,updated_at,
    sort_at,display_status,display_mode,display_severity,search_text,primary_text
    FROM saker_round_objects WHERE root_id=? AND started_at=? AND object_kind=?
    ORDER BY rowid`).all(scope.rootId, scope.startedAt, kind).map(row => ({
      entryId: Number(row.entry_id) || 0, kind: row.object_kind, ownerId: row.owner_id, id: row.object_id,
      version: row.object_version, attribution: row.attribution, updatedAt: Number(row.updated_at) || 0,
      sortAt: row.sort_at, status: row.display_status || '', severity: row.display_severity || '',
      mode: row.display_mode || '', searchText: row.search_text || '', primaryText: row.primary_text || '',
      textMatch: !term || String(row.search_text || '').toLowerCase().includes(term.toLowerCase()),
    }))
  return rows
}

export function attributedObjectRecordsByEntryId(store, metas = []) {
  const ids = metas.map(meta => Number(meta.entryId)).filter(id => Number.isSafeInteger(id) && id > 0)
  if (!ids.length) return new Map()
  const rows = store.db.prepare(`SELECT rowid AS entry_id,record FROM saker_round_objects
    WHERE rowid IN (${ids.map(() => '?').join(',')})`).all(...ids)
  store.roundAttributionReadStats ||= { fullReads: 0, metadataReads: 0 }
  store.roundAttributionReadStats.fullReads += rows.length
  return new Map(rows.map(row => [Number(row.entry_id), json(row.record) || {}]))
}

const TRIGGER_SQL = `
DROP TRIGGER IF EXISTS saker_round_material_insert;
DROP TRIGGER IF EXISTS saker_round_material_update;
DROP TRIGGER IF EXISTS saker_round_finding_insert;
DROP TRIGGER IF EXISTS saker_round_finding_update;
CREATE TRIGGER IF NOT EXISTS saker_round_material_insert
AFTER INSERT ON business_materials
BEGIN
  INSERT INTO saker_round_objects(
    root_id,started_at,object_kind,owner_id,object_id,object_version,attribution,record,
    sort_at,display_status,display_mode,display_severity,search_text,primary_text,updated_at
  )
  SELECT NEW.session_id,CAST(json_extract(p.record,'$.startedAt') AS INTEGER),'material',
    NEW.session_id,NEW.id,NEW.digest,'write',NEW.record,
    CAST(strftime('%s','now') AS TEXT)||'000','','','',
    NEW.id||char(10)||COALESCE(json_extract(NEW.record,'$.name'),json_extract(NEW.record,'$.displayName'),'')||char(10)||
      COALESCE(json_extract(NEW.record,'$.url'),'')||char(10)||COALESCE(json_extract(NEW.record,'$.endpoint'),'')||char(10)||
      COALESCE(json_extract(NEW.record,'$.format'),json_extract(NEW.record,'$.kind'),'')||char(10)||
      COALESCE(json_extract(NEW.record,'$.sourceUrl'),'')||char(10)||COALESCE(json_extract(NEW.record,'$.site'),''),
    COALESCE(json_extract(NEW.record,'$.url'),json_extract(NEW.record,'$.endpoint'),json_extract(NEW.record,'$.name'),NEW.id),
    CAST(strftime('%s','now') AS INTEGER)*1000
  FROM task_policy p
  WHERE p.session_id=NEW.session_id AND json_valid(p.record)
    AND CAST(json_extract(p.record,'$.startedAt') AS INTEGER)>0
  ON CONFLICT(root_id,started_at,object_kind,owner_id,object_id,object_version) DO UPDATE SET
    attribution=excluded.attribution,record=excluded.record,sort_at=excluded.sort_at,
    display_status=excluded.display_status,display_mode=excluded.display_mode,display_severity=excluded.display_severity,
    search_text=excluded.search_text,primary_text=excluded.primary_text,updated_at=excluded.updated_at;
END;
CREATE TRIGGER IF NOT EXISTS saker_round_material_update
AFTER UPDATE OF digest,record ON business_materials
BEGIN
  INSERT INTO saker_round_objects(
    root_id,started_at,object_kind,owner_id,object_id,object_version,attribution,record,
    sort_at,display_status,display_mode,display_severity,search_text,primary_text,updated_at
  )
  SELECT NEW.session_id,CAST(json_extract(p.record,'$.startedAt') AS INTEGER),'material',
    NEW.session_id,NEW.id,NEW.digest,'write',NEW.record,
    CAST(strftime('%s','now') AS TEXT)||'000','','','',
    NEW.id||char(10)||COALESCE(json_extract(NEW.record,'$.name'),json_extract(NEW.record,'$.displayName'),'')||char(10)||
      COALESCE(json_extract(NEW.record,'$.url'),'')||char(10)||COALESCE(json_extract(NEW.record,'$.endpoint'),'')||char(10)||
      COALESCE(json_extract(NEW.record,'$.format'),json_extract(NEW.record,'$.kind'),'')||char(10)||
      COALESCE(json_extract(NEW.record,'$.sourceUrl'),'')||char(10)||COALESCE(json_extract(NEW.record,'$.site'),''),
    COALESCE(json_extract(NEW.record,'$.url'),json_extract(NEW.record,'$.endpoint'),json_extract(NEW.record,'$.name'),NEW.id),
    CAST(strftime('%s','now') AS INTEGER)*1000
  FROM task_policy p
  WHERE p.session_id=NEW.session_id AND json_valid(p.record)
    AND CAST(json_extract(p.record,'$.startedAt') AS INTEGER)>0
  ON CONFLICT(root_id,started_at,object_kind,owner_id,object_id,object_version) DO UPDATE SET
    attribution=excluded.attribution,record=excluded.record,sort_at=excluded.sort_at,
    display_status=excluded.display_status,display_mode=excluded.display_mode,display_severity=excluded.display_severity,
    search_text=excluded.search_text,primary_text=excluded.primary_text,updated_at=excluded.updated_at;
END;
CREATE TRIGGER IF NOT EXISTS saker_round_finding_insert
AFTER INSERT ON findings
BEGIN
  INSERT INTO saker_round_objects(
    root_id,started_at,object_kind,owner_id,object_id,object_version,attribution,record,
    sort_at,display_status,display_mode,display_severity,search_text,primary_text,updated_at
  )
  SELECT NEW.session_id,CAST(json_extract(p.record,'$.startedAt') AS INTEGER),'finding',
    NEW.session_id,NEW.id,NEW.updated_at,'write',
    json_object('id',NEW.id,'sessionId',NEW.session_id,'seq',NEW.seq,'mode',NEW.mode,'title',NEW.title,
      'severity',NEW.severity,'status',NEW.status,'evidenceLevel',NEW.evidence_level,'type',NEW.type,
      'target',NEW.target,'summary',NEW.summary,'description',NEW.description,'poc',NEW.poc,'chain',NEW.chain,
      'evidence',NEW.evidence,'fix',NEW.fix,'verifyNote',NEW.verify_note,'createdAt',NEW.created_at,
      'updatedAt',NEW.updated_at,'verifiedAt',NEW.verified_at,'sourceOrigin',NEW.source_origin,
      'baseline',NEW.baseline,'diffEvidence',NEW.diff_evidence,'markerEcho',NEW.marker_echo,'impact',NEW.impact,
      'cvss',NEW.cvss,'retestNote',NEW.retest_note,'retestAt',NEW.retest_at,'requestPacket',NEW.request_pkt,
      'responsePacket',NEW.response_pkt,'snippetEntry',NEW.snippet_entry,'snippetSink',NEW.snippet_sink,
      'chainTracer',NEW.chain_tracer,'chainVerdict',NEW.chain_verdict,'cwe',NEW.cwe,'patch',NEW.patch,
      'sampleHash',NEW.sample_hash,'family',NEW.family,'packer',NEW.packer,'iocs',NEW.iocs,
      'detectionRule',NEW.detection_rule,'timelineAt',NEW.timeline_at,'entry',NEW.entry,'identity',NEW.identity,
      'permission',NEW.permission,'resource',NEW.resource,'auditMode',NEW.audit_mode,
      'secondRating',NEW.second_rating,'secondRatingNote',NEW.second_rating_note,'proofKind',NEW.proof_kind,
      'reproduction',NEW.reproduction,'evidenceRefs',json(NEW.evidence_refs)),
    NEW.updated_at,NEW.status,NEW.mode,NEW.severity,
    NEW.id||char(10)||NEW.title||char(10)||NEW.summary||char(10)||NEW.target||char(10)||NEW.description,
    NEW.target,
    CAST(strftime('%s','now') AS INTEGER)*1000
  FROM task_policy p
  WHERE p.session_id=NEW.session_id AND json_valid(p.record)
    AND CAST(json_extract(p.record,'$.startedAt') AS INTEGER)>0
  ON CONFLICT(root_id,started_at,object_kind,owner_id,object_id,object_version) DO UPDATE SET
    attribution=excluded.attribution,record=excluded.record,sort_at=excluded.sort_at,
    display_status=excluded.display_status,display_mode=excluded.display_mode,display_severity=excluded.display_severity,
    search_text=excluded.search_text,primary_text=excluded.primary_text,updated_at=excluded.updated_at;
END;
CREATE TRIGGER IF NOT EXISTS saker_round_finding_update
AFTER UPDATE OF updated_at ON findings
BEGIN
  INSERT INTO saker_round_objects(
    root_id,started_at,object_kind,owner_id,object_id,object_version,attribution,record,
    sort_at,display_status,display_mode,display_severity,search_text,primary_text,updated_at
  )
  SELECT NEW.session_id,CAST(json_extract(p.record,'$.startedAt') AS INTEGER),'finding',
    NEW.session_id,NEW.id,NEW.updated_at,'write',
    json_object('id',NEW.id,'sessionId',NEW.session_id,'seq',NEW.seq,'mode',NEW.mode,'title',NEW.title,
      'severity',NEW.severity,'status',NEW.status,'evidenceLevel',NEW.evidence_level,'type',NEW.type,
      'target',NEW.target,'summary',NEW.summary,'description',NEW.description,'poc',NEW.poc,'chain',NEW.chain,
      'evidence',NEW.evidence,'fix',NEW.fix,'verifyNote',NEW.verify_note,'createdAt',NEW.created_at,
      'updatedAt',NEW.updated_at,'verifiedAt',NEW.verified_at,'sourceOrigin',NEW.source_origin,
      'baseline',NEW.baseline,'diffEvidence',NEW.diff_evidence,'markerEcho',NEW.marker_echo,'impact',NEW.impact,
      'cvss',NEW.cvss,'retestNote',NEW.retest_note,'retestAt',NEW.retest_at,'requestPacket',NEW.request_pkt,
      'responsePacket',NEW.response_pkt,'snippetEntry',NEW.snippet_entry,'snippetSink',NEW.snippet_sink,
      'chainTracer',NEW.chain_tracer,'chainVerdict',NEW.chain_verdict,'cwe',NEW.cwe,'patch',NEW.patch,
      'sampleHash',NEW.sample_hash,'family',NEW.family,'packer',NEW.packer,'iocs',NEW.iocs,
      'detectionRule',NEW.detection_rule,'timelineAt',NEW.timeline_at,'entry',NEW.entry,'identity',NEW.identity,
      'permission',NEW.permission,'resource',NEW.resource,'auditMode',NEW.audit_mode,
      'secondRating',NEW.second_rating,'secondRatingNote',NEW.second_rating_note,'proofKind',NEW.proof_kind,
      'reproduction',NEW.reproduction,'evidenceRefs',json(NEW.evidence_refs)),
    NEW.updated_at,NEW.status,NEW.mode,NEW.severity,
    NEW.id||char(10)||NEW.title||char(10)||NEW.summary||char(10)||NEW.target||char(10)||NEW.description,
    NEW.target,
    CAST(strftime('%s','now') AS INTEGER)*1000
  FROM task_policy p
  WHERE p.session_id=NEW.session_id AND json_valid(p.record)
    AND CAST(json_extract(p.record,'$.startedAt') AS INTEGER)>0
  ON CONFLICT(root_id,started_at,object_kind,owner_id,object_id,object_version) DO UPDATE SET
    attribution=excluded.attribution,record=excluded.record,sort_at=excluded.sort_at,
    display_status=excluded.display_status,display_mode=excluded.display_mode,display_severity=excluded.display_severity,
    search_text=excluded.search_text,primary_text=excluded.primary_text,updated_at=excluded.updated_at;
END;
`

export function installRoundAttributionTriggers(store) {
  store.db.exec(TRIGGER_SQL)
}

export function backfillRoundObjectIndexes(store) {
  const rows = store.db.prepare(`SELECT root_id,started_at,object_kind,owner_id,object_id,object_version,record,updated_at
    FROM saker_round_objects`).all()
  const update = store.db.prepare(`UPDATE saker_round_objects SET sort_at=?,display_status=?,display_mode=?,
    display_severity=?,search_text=?,primary_text=? WHERE root_id=? AND started_at=? AND object_kind=?
    AND owner_id=? AND object_id=? AND object_version=?`)
  for (const row of rows) {
    const payload = json(row.record) || {}
    const index = roundObjectIndexValues(row.object_kind, payload, row.object_id, Number(row.updated_at) || Date.now())
    update.run(index.sortAt, index.status, index.mode, index.severity, index.searchText, index.primaryText,
      row.root_id, row.started_at, row.object_kind, row.owner_id, row.object_id, row.object_version)
  }
}

function materialTime(record) {
  return timestamp(record.importedAt || record.savedAt || record.createdAt || record.receivedAt || record.at || record.updatedAt)
}

function findingSnapshot(row) {
  return {
    id: row.id, sessionId: row.session_id, seq: row.seq, mode: row.mode, title: row.title,
    severity: row.severity, status: row.status, evidenceLevel: row.evidence_level, type: row.type,
    target: row.target, summary: row.summary, description: row.description, createdAt: row.created_at,
    updatedAt: row.updated_at, verifiedAt: row.verified_at, sourceOrigin: row.source_origin,
    evidenceRefs: json(row.evidence_refs) || [],
  }
}

export function backfillRoundAttributions(store) {
  const rootIds = new Set(store.db.prepare(`SELECT session_id AS root_id FROM task_policy WHERE parent_session=''
    UNION SELECT session_id FROM task_rounds
    UNION SELECT session_id FROM task_context`).all().map(row => row.root_id).filter(Boolean))
  for (const rootId of rootIds) {
    const policyRow = store.db.prepare("SELECT record FROM task_policy WHERE session_id=? AND parent_session=''").get(rootId)
    const policy = policyRow ? json(policyRow.record) : null
    const archives = store.db.prepare('SELECT session_id,started_at,record FROM task_rounds WHERE session_id=? ORDER BY started_at')
      .all(rootId).map(row => ({ ...row, policy: json(row.record) || {} }))
    if (!policy?.startedAt && !archives.length) continue
    const currentScope = policy?.startedAt
      ? currentRoundScope(store, rootId, { policy, generation: archives.length + 1 }) : null
    for (let index = 0; index < archives.length; index += 1) {
      const row = archives[index]
      const archivedPolicy = row.policy
      ensureRoundScope(store, rootId, {
        policy: archivedPolicy, startedAt: Number(row.started_at), current: false,
        generation: index + 1, state: 'archived', source: 'archive',
        projectKey: archivedPolicy.projectKey || '',
        label: archivedPolicy.primaryTarget || archivedPolicy.target,
      })
    }
    if (currentScope) ensureRoundScope(store, rootId, { ...currentScope, generation: archives.length + 1, state: 'current' })

    const scopes = roundScopesForRoot(store, rootId)
    if (!scopes.length) continue
    if (archives.length === 0 && currentScope) {
      const contextRow = store.db.prepare('SELECT record FROM task_context WHERE session_id=?').get(rootId)
      const context = contextRow ? json(contextRow.record) : null
      const scope = scopes[0]
      if (context) {
        for (const kind of ['asset', 'request']) {
          const field = kind === 'asset' ? 'assets' : 'requests'
          for (const row of context[field] || []) putRoundObject(store, scope, kind, { ...row, sessionId: rootId },
            'legacy-single-round', row)
        }
      }
    }

    const intervals = scopes.map(scope => {
      const archived = archives.find(row => Number(row.started_at) === scope.startedAt)
      return { ...scope, endedAt: Number(archived?.policy?.endedAt) || Infinity }
    }).sort((left, right) => left.startedAt - right.startedAt)
    const candidateScope = (at, target) => {
      if (!at) return null
      const matches = intervals.filter(scope => at >= scope.startedAt && at < scope.endedAt
        && (!target || !scope.targetKey || targetKeyOf(target) === scope.targetKey))
      return matches.length === 1 ? matches[0] : null
    }
    for (const row of store.db.prepare('SELECT * FROM findings WHERE session_id=?').all(rootId)) {
      const exists = store.db.prepare(`SELECT 1 FROM saker_round_objects WHERE root_id=? AND object_kind='finding'
        AND object_id=? AND object_version=? LIMIT 1`).get(rootId, row.id, row.updated_at)
      if (exists) continue
      const scope = candidateScope(timestamp(row.created_at), row.target)
      const updatedScope = candidateScope(timestamp(row.updated_at), row.target)
      if (scope && updatedScope?.roundId === scope.roundId)
        putRoundObject(store, scope, 'finding', { ...row, sessionId: rootId }, 'legacy-time-target', findingSnapshot(row))
    }
    for (const row of store.db.prepare('SELECT id,digest,record FROM business_materials WHERE session_id=?').all(rootId)) {
      const record = json(row.record) || {}
      const exists = store.db.prepare(`SELECT 1 FROM saker_round_objects WHERE root_id=? AND object_kind='material'
        AND object_id=? AND object_version=? LIMIT 1`).get(rootId, row.id, objectVersionOf('material', { digest: row.digest }))
      if (exists) continue
      const at = materialTime(record)
      const scope = candidateScope(at, record.target || record.url)
      if (scope) putRoundObject(store, scope, 'material', { ...record, id: row.id, sessionId: rootId },
        'legacy-time-target', record)
    }
  }
}
