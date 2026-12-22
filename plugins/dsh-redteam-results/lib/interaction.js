// Routine questions are configurable; task scope and stop conditions are not.
//
// v6 第 5.5 节的稳定值：询问时机 auto / confirm-data-change / confirm-step；
// 汇报频率 end / notable / step。旧值 continuous/milestone、confirm、guided 与
// summary/milestone 只在读取时迁移，写入一律规范化到新值。
export const INTERACTION_VALUES = Object.freeze(['auto', 'confirm-data-change', 'confirm-step']);
export const INTERACTION_LABELS = {
  auto: '自行推进',
  'confirm-data-change': '改动网站数据前问我',
  'confirm-step': '每个检查步骤前问我',
};
export const REPORTING_VALUES = Object.freeze(['end', 'notable', 'step']);
export const REPORTING_LABELS = { end: '任务结束时', notable: '发现问题或需要帮助时', step: '每完成一个检查步骤时' };
export const EXECUTION_MODES = Object.freeze(['normal', 'collaborative']);
export const EXECUTION_MODE_LABELS = Object.freeze({ normal: '普通', collaborative: '协作' });
const LEGACY_INTERACTION = { continuous: 'auto', milestone: 'auto', confirm: 'confirm-step', guided: 'confirm-step' };
const LEGACY_REPORTING = { summary: 'end', milestone: 'step' };
// 反查表：界面和系统提示词里给模型看到的是中文标签（`自行推进` 等），
// 聊天里要求改偏好时模型自然会照抄标签。这里让标签与稳定值等价，而不是让它去猜 ID。
const INTERACTION_BY_LABEL = Object.fromEntries(Object.entries(INTERACTION_LABELS).map(([value, label]) => [label, value]));
const REPORTING_BY_LABEL = Object.fromEntries(Object.entries(REPORTING_LABELS).map(([value, label]) => [label, value]));
export const MAX_SITE_WORKERS = 16;
export function normalizeInteraction(value = 'auto') {
  const raw = value === undefined || value === null || value === '' ? 'auto' : (typeof value === 'string' ? value.trim() : value);
  const canonical = LEGACY_INTERACTION[raw] ?? INTERACTION_BY_LABEL[raw] ?? raw;
  // 错误里带上合法取值：模型改偏好时被拒，至少能照着提示重试一次。
  if (!INTERACTION_VALUES.includes(canonical)) throw new Error('invalid interaction frequency：可选 '
    + INTERACTION_VALUES.map((item) => `${item}（${INTERACTION_LABELS[item]}）`).join('、'));
  return canonical;
}
export function normalizeReporting(value = 'end') {
  const raw = typeof value === 'string' ? value.trim() : value;
  const canonical = LEGACY_REPORTING[raw] ?? REPORTING_BY_LABEL[raw] ?? raw;
  if (!REPORTING_VALUES.includes(canonical)) throw Error('invalid progress reporting：可选 '
    + REPORTING_VALUES.map((item) => `${item}（${REPORTING_LABELS[item]}）`).join('、'));
  return canonical;
}
export function normalizeExecutionMode(value = 'normal') {
  const raw = value === undefined || value === null || value === '' ? 'normal' : (typeof value === 'string' ? value.trim() : value);
  const canonical = raw === 'off' || raw === 'single' ? 'normal'
    : raw === 'internal-deterministic' || raw === 'plan' ? 'collaborative' : raw;
  if (!EXECUTION_MODES.includes(canonical)) throw Error('invalid execution mode：可选 normal（普通）、collaborative（协作）');
  return canonical;
}
export function plannerModeFor(executionMode) {
  return normalizeExecutionMode(executionMode) === 'collaborative' ? 'internal-deterministic' : 'off';
}
export function reportingFor(preference) {
  const explicit = preference?.reporting;
  if (explicit !== undefined && explicit !== null && explicit !== '') return normalizeReporting(explicit);
  // 旧“阶段性简报”偏好迁移为 step；其余默认 end。
  return normalizeReporting(preference?.interaction === 'milestone' ? 'step' : 'end');
}
export function requiresCheckpoint(value) { return ['confirm-data-change', 'confirm-step'].includes(normalizeInteraction(value)); }
export function interactionPrompt(value, child = false, reporting, { scopeUnrestricted = true } = {}) {
  const mode = normalizeInteraction(value);
  const text = mode === 'confirm-step'
    ? '每个检查步骤前问我：先说明本步骤要检查什么，确认后执行该步骤内必要调用；不为底层每条请求重复弹窗。步骤、范围、影响或身份有实质变化时重新确认。用 ask_user_question 提供“继续 / 停止”选项并等待用户选择；不自行进入下一步。'
    : mode === 'confirm-data-change'
      ? '改动网站数据前问我：已授权读取和分析继续；提交、修改或删除业务数据前先用 ask_user_question 说明当前操作、预计影响和“继续 / 停止”选项，等待用户选择；不自行改动数据。'
      : scopeUnrestricted
        ? '自行推进：按用户授权目标自行选择有依据的下一步，连续研究；目标变化、范围扩大直接推进并记录，不要求用户反复确认；只在确需登录、验证码或外部人工动作时集中询问具体事项，并继续其余可做部分。'
        : '自行推进：在用户锁定的目标范围和已设置的任务限制内连续研究，不反复确认范围内步骤；确需扩大范围或解除用户限制时，先说明具体目标或限制并等待用户确认。';
  const reports = normalizeReporting(reporting ?? reportingFor({ interaction: mode }));
  const reportText = reports === 'step' ? '进度汇报：每完成一个检查步骤时给一句进展。'
    : reports === 'notable' ? '进度汇报：发现问题、受阻或需要你补充时立即汇报；其余静默推进。'
      : '进度汇报：任务结束时集中汇总；进度、错误和必须提问一直可见。';
  return '询问时机：' + INTERACTION_LABELS[mode] + '。' + (child
    ? '子任务向主代理report，用户交互与阶段确认由主代理负责。'
    : text + reportText)
    + '沿具体入口、JS或请求建立业务假设，按证据反复核对；记录已审与未审、支持与反证，不用第一遍未发现问题推断全站安全。人的新怀疑点优先纳入下一步。'
    + (scopeUnrestricted
      ? '范围不清或通用安全顾虑不是停止理由；不能以当前目标受阻、缺少新目标、0 个成果、搜索暂时无结果或需要继续换方法为由使用“需要用户处理：”；应继续自行轮换检索词、资产来源、历史入口和验证路径。仅在确需用户手动登录、验证码、外部凭据或目标明确拒绝访问时说明具体事项，并继续其余可做路径；询问与汇报偏好不改变任务目标和证据要求。'
      : '用户显式设置的范围、消耗和动作限制由程序执行；触发时说明具体限制并继续其他可做路径，用户调整后再继续；仅在确需用户手动登录、验证码或外部凭据时集中询问。')
    + '用户后续消息会重开同一任务并继续，复用原有目标、证据和记录，不要求新建会话。';
}
