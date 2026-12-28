import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { productPluginDirectories } from './product-plugins.mjs'

const PRELUDE_DEFINITIONS = [
  ['task-recovery', 'test-task-recovery.mjs', true],
  ['metrics-history', 'test-metrics-history.mjs', false],
  ['cost-budget', 'test-cost-budget.mjs', false],
  ['report-drafts', 'test-report-drafts.mjs', true],
  ['tool-description-budget', 'test-tool-budget.mjs', false],
  ['host-preset-refs', 'test-host-preset-refs.mjs', false],
  ['bundled-skill-registry', 'test-bundled-skill-registry.mjs', false],
  ['preset-visibility', 'test-preset-visibility.mjs', false],
  ['catalog-asset-discovery', 'test-catalog-asset-discovery.mjs', true],
  ['catalog-all-evaluators', 'test-catalog-all-evaluators.mjs', true],
  ['catalog-batch2', 'test-catalog-batch2.mjs', true],
  ['catalog-batch3', 'test-catalog-batch3.mjs', true],
  ['catalog-batch4', 'test-catalog-batch4.mjs', true],
  ['catalog-batch5', 'test-catalog-batch5.mjs', true],
  ['catalog-component-review', 'test-catalog-component-review.mjs', true],
  ['catalog-evidence-chain', 'test-catalog-evidence-chain.mjs', true],
  ['catalog-evaluate-endpoint', 'test-catalog-evaluate-endpoint.mjs', true],
  ['catalog-cases', 'test-catalog-cases.mjs', true],
  ['catalog-personal-parameters', 'test-catalog-personal-parameters.mjs', true],
  ['module-tool-actions', 'test-module-tool-actions.mjs', true],
  ['knowledge-settings-render', 'test-knowledge-settings-render.mjs', true],
  ['knowledge-package-scope', 'test-knowledge-package-scope.mjs', true],
  ['offline-closure', 'test-offline-closure.mjs', true],
  ['plan3-r1-r3', 'test-plan3-r1-r3.mjs', true],
  ['model-reasoning', 'test-model-reasoning.mjs', false],
  ['project-status', 'test-project-status.mjs', false],
  ['report-schema', 'test-report-schema.mjs', false],
  ['asset-inventory', 'test-asset-inventory.mjs', false],
  ['egress-policy', 'test-egress-policy.mjs', false],
  ['egress-consistency', 'test-egress-policy-consistency.mjs', false],
  ['memory-effect', 'test-memory-effect.mjs', false],
  ['repo-hygiene', 'test-repo-hygiene.mjs', false],
  ['pentest-mode-prompts', 'test-pentest-mode-prompts.mjs', false],
]

const STUBBED_DEFINITIONS = [
  ['host-compat', 'test-host-compat.mjs'],
  ['module-personalization', 'test-module-personalization.mjs'],
  ['catalog-release-repair', 'test-catalog-release-repair.mjs'],
  ['legacy-knowledge-ref', 'test-legacy-knowledge-ref.mjs'],
  ['desktop-install-boundary', 'test-desktop-install-boundary.mjs'],
  ['desktop-rc5-install', 'test-desktop-rc5-install.mjs'],
  ['test-home-isolation', 'test-test-home-isolation.mjs'],
  ['checked-delivery', 'test-checked-delivery.mjs'],
  ['checked-concurrency', 'test-checked-concurrency.mjs'],
  ['delivery-repair-gaps', 'test-delivery-repair-gaps.mjs'],
  ['delivery-bundle', 'test-delivery-bundle.mjs'],
  ['handoff-panel', 'test-handoff-panel.mjs'],
  ['evidence-resolve', 'test-evidence-resolve.mjs'],
  ['finding-evidence-reviews', 'test-finding-evidence-reviews.mjs'],
  ['review-summary', 'test-review-summary.mjs'],
  ['usage-round', 'test-usage-round.mjs'],
  ['analysis-methods', 'test-analysis-methods.mjs'],
  ['workbench-review-ui', 'test-workbench-review-ui.mjs'],
  ['release-audit-ab', 'test-release-audit-ab.mjs'],
  ['release-integrity', 'test-release-integrity.mjs'],
  ['release-integrity-reverse', 'revcheck-release-integrity.mjs'],
  ['worker-orphan-ownership', 'test-worker-orphan-ownership.mjs'],
  ['task-policy-runtime', 'test-task-policy-runtime.mjs'],
  ['task-scope', 'test-task-scope.mjs'],
  ['user-workflows', 'test-user-workflows.mjs'],
  ['model-budget', 'test-model-budget.mjs'],
  ['model-transport', 'test-model-transport.mjs'],
  ['model-transport-reverse', 'revcheck-model-transport.mjs'],
  ['model-budget-reverse', 'revcheck-model-budget.mjs'],
  ['test-modules', 'test-test-modules.mjs'],
  ['workbench-modules', 'test-workbench-modules.mjs'],
  ['module-capabilities', 'test-module-capabilities.mjs'],
  ['project-files-query', 'test-project-files-query.mjs'],
  ['workflow-target-scope', 'test-workflow-target-scope.mjs'],
  ['exploration-graph', 'test-exploration-graph.mjs'],
  ['coverage-graph', 'test-coverage-graph.mjs'],
  ['client-build', 'test-client-build.mjs'],
  ['execution-detail', 'test-execution-detail.mjs'],
  ['task-dependencies', 'test-task-dependencies.mjs'],
  ['task-effect-benchmark', 'test-task-effect-benchmark.mjs'],
  ['effect-browser-output', 'test-effect-browser-output.mjs'],
  ['effect-qualification-reverse', 'revcheck-effect-qualification.mjs'],
  ['effect-home-isolation', 'test-effect-home-isolation.mjs'],
  ['effect-home-isolation-reverse', 'revcheck-effect-home-isolation.mjs'],
  ['desktop-shortcut', 'test-desktop-shortcut.mjs'],
  ['desktop-shortcut-reverse', 'revcheck-desktop-shortcut.mjs'],
  ['desktop-shortcut-policy', 'test-desktop-shortcut-policy.mjs'],
  ['desktop-shortcut-policy-reverse', 'revcheck-desktop-shortcut-policy.mjs'],
  ['effect-benchmark-driver', 'test-effect-benchmark-driver.mjs'],
  ['effect-benchmark-driver-reverse', 'revcheck-effect-benchmark-driver.mjs'],
  ['desktop-launcher-single-instance', 'test-desktop-launcher-single-instance.mjs'],
  ['desktop-launcher-single-instance-reverse', 'revcheck-desktop-launcher-single-instance.mjs'],
  ['desktop-auth-cookie-prune', 'test-desktop-auth-cookie-prune.mjs'],
  ['row-record', 'test-row-record.mjs'],
  ['row-record-reverse', 'revcheck-row-record.mjs'],
  ['task-policy-corrupt-row', 'test-task-policy-corrupt-row.mjs'],
  ['effect-matrix-summary', 'test-effect-matrix-summary.mjs'],
  ['effect-matrix-summary-reverse', 'revcheck-effect-matrix-summary.mjs'],
  ['store-migration', 'test-store-migration.mjs'],
  ['round-attribution-migration', 'test-round-attribution-migration.mjs'],
  ['store-migration-reverse', 'revcheck-store-migration.mjs'],
  ['store-down-migration', 'test-store-down-migration.mjs'],
  ['store-down-migration-reverse', 'revcheck-store-down-migration.mjs'],
  ['store-corruption', 'test-store-corruption.mjs'],
  ['store-corruption-reverse', 'revcheck-store-corruption.mjs'],
  ['list-path-corrupt-row', 'test-list-path-corrupt-row.mjs'],
  ['list-path-corrupt-row-reverse', 'revcheck-list-path-corrupt-row.mjs'],
  ['task-inputs', 'test-task-inputs.mjs'],
  ['task-inputs-reverse', 'revcheck-task-inputs.mjs'],
  ['model-service-gate', 'test-model-service-gate.mjs'],
  ['task-prompt-cost', 'test-task-prompt-cost.mjs'],
  ['task-prompt-cost-reverse', 'revcheck-task-prompt-cost.mjs'],
  ['tool-startup', 'test-tool-startup.mjs'],
  ['tool-startup-reverse', 'revcheck-tool-startup.mjs'],
  ['task-workspace', 'test-task-workspace.mjs'],
  ['product-pruning', 'test-product-pruning.mjs'],
  ['security-guard', 'test-security-guard.mjs'],
  ['scope-resolution', 'test-scope-resolution.mjs'],
  ['effect-agent-interface', 'test-effect-agent-interface.mjs'],
  ['effect-runtime', 'test-effect-runtime.mjs'],
  ['effect-runtime-reverse', 'revcheck-effect-runtime.mjs'],
  ['task-workspace-reverse', 'revcheck-task-workspace.mjs'],
  ['desktop-tool-schema', 'test-desktop-tool-schema.mjs'],
  ['desktop-contract-tools', 'test-desktop-contract-tools.mjs'],
  ['desktop-contract-tools-reverse', 'revcheck-desktop-contract-tools.mjs'],
  ['task-dependencies-reverse', 'revcheck-task-dependencies.mjs'],
  ['desktop-task-ui', 'test-desktop-task-ui.mjs'],
  ['mode-group-state', 'test-mode-group-state.mjs'],
  ['p0-chat-continuity', 'test-p0-chat-continuity.mjs'],
  ['standard-mode-isolation', 'test-standard-mode-isolation.mjs'],
  ['desktop-task-ui-reverse', 'revcheck-desktop-task-ui.mjs'],
  ['saker-render-boundary', 'test-saker-render-boundary.mjs'],
  ['saker-render-boundary-reverse', 'revcheck-saker-render-boundary.mjs'],
  ['mode-group-csrf', 'test-mode-group-csrf.mjs'],
  ['research-ledger', 'test-research-ledger.mjs'],
  ['execution-receipts', 'test-execution-receipts.mjs'],
  ['ordinary-reports', 'test-ordinary-reports.mjs'],
  ['ordinary-reports-reverse', 'revcheck-ordinary-reports.mjs'],
  ['effect-verifications', 'test-effect-verifications.mjs'],
  ['path-read-effect', 'test-path-read-effect.mjs'],
  ['state-change-effect', 'test-state-change-effect.mjs'],
  ['config-disclosure-effect', 'test-config-disclosure-effect.mjs'],
  ['input-processing-effect', 'test-input-processing-effect.mjs'],
  ['server-side-access-effect', 'test-server-side-access-effect.mjs'],
  ['browser-execution-effect', 'test-browser-execution-effect.mjs'],
  ['retest', 'test-retest.mjs'],
  ['write-failure-rollback', 'test-write-failure-rollback.mjs'],
  ['write-failure-rollback-reverse', 'revcheck-write-failure-rollback.mjs'],
  ['concurrent-fault', 'test-concurrent-fault.mjs'],
  ['concurrent-fault-reverse', 'revcheck-concurrent-fault.mjs'],
  ['child-concurrent-fault', 'test-child-concurrent-fault.mjs'],
  ['child-concurrent-fault-reverse', 'revcheck-child-concurrent-fault.mjs'],
  ['concurrency-ladder', 'test-concurrency-ladder.mjs'],
  ['desktop-backup', 'test-desktop-backup.mjs'],
  ['desktop-backup-reverse', 'revcheck-desktop-backup.mjs'],
  ['desktop-merge', 'test-desktop-merge.mjs'],
  ['desktop-process', 'test-desktop-process.mjs'],
  ['purpose-tasks', 'test-purpose-tasks.mjs'],
  ['worker-dispatch-integrity', 'test-worker-dispatch-integrity.mjs'],
  ['worker-dispatch-integrity-reverse', 'revcheck-worker-dispatch-integrity.mjs'],
  ['architecture-contracts', 'test-architecture-contracts.mjs'],
  ['architecture-contracts-reverse', 'revcheck-architecture-contracts.mjs'],
  ['finding-update-consistency', 'test-finding-update-consistency.mjs'],
  ['finding-update-consistency-reverse', 'revcheck-finding-update-consistency.mjs'],
  ['project-store', 'test-project-store.mjs'],
  ['project-store-reverse', 'revcheck-project-store.mjs'],
  ['project-documents', 'test-project-documents.mjs'],
  ['project-documents-reverse', 'revcheck-project-documents.mjs'],
  ['project-execution', 'test-project-execution.mjs'],
  ['project-execution-reverse', 'revcheck-project-execution.mjs'],
  ['browser-session', 'test-browser-session.mjs'],
  ['project-runtime', 'test-project-runtime.mjs'],
  ['project-runtime-reverse', 'revcheck-project-runtime.mjs'],
  ['project-delivery', 'test-project-delivery.mjs'],
  ['project-delivery-reverse', 'revcheck-project-delivery.mjs'],
  ['project-tools', 'test-project-tools.mjs'],
  ['three-scenes', 'test-three-scenes.mjs'],
  ['three-scenes-remediation', 'test-three-scenes-remediation.mjs'],
  ['architecture-replan-v3-reverse', 'revcheck-architecture-replan-v3.mjs'],
  ['three-scene-routing', 'test-three-scene-routing.mjs'],
  ['three-scene-performance', 'test-three-scene-performance.mjs'],
  ['project-ui', 'test-project-ui.mjs'],
  ['project-live-refresh', 'test-project-live-refresh.mjs'],
  ['project-knowledge', 'test-project-knowledge.mjs'],
  ['project-lifecycle', 'test-project-lifecycle.mjs'],
  ['project-login', 'test-project-login.mjs'],
  ['theme-fallbacks', 'test-theme-fallbacks.mjs'],
  ['typography-tokens', 'test-typography-tokens.mjs'],
  ['theme-fallbacks-reverse', 'revcheck-theme-fallbacks.mjs'],
  ['ui-tokens', 'test-ui-tokens.mjs'],
  ['ui-tokens-reverse', 'revcheck-ui-tokens.mjs'],
  ['ui-spacing', 'test-ui-spacing.mjs'],
  ['ui-spacing-reverse', 'revcheck-ui-spacing.mjs'],
  ['ui-radius', 'test-ui-radius.mjs'],
  ['ui-radius-reverse', 'revcheck-ui-radius.mjs'],
  ['ui-control-metrics', 'test-ui-control-metrics.mjs'],
  ['ui-control-metrics-reverse', 'revcheck-ui-control-metrics.mjs'],
  ['ui-line-height', 'test-ui-line-height.mjs'],
  ['ui-line-height-reverse', 'revcheck-ui-line-height.mjs'],
  ['ui-scope', 'test-ui-scope.mjs'],
  ['ui-scope-reverse', 'revcheck-ui-scope.mjs'],
  ['ui-accent', 'test-ui-accent.mjs'],
  ['ui-accent-reverse', 'revcheck-ui-accent.mjs'],
  ['ui-shadow', 'test-ui-shadow.mjs'],
  ['ui-shadow-reverse', 'revcheck-ui-shadow.mjs'],
  ['ui-severity', 'test-ui-severity.mjs'],
  ['ui-severity-reverse', 'revcheck-ui-severity.mjs'],
  ['ui-kit', 'test-ui-kit.mjs'],
  ['ui-kit-reverse', 'revcheck-ui-kit.mjs'],
  ['http-conflict-status', 'test-http-conflict-status.mjs'],
  ['materials-path-guard', 'test-materials-path-guard.mjs'],
  ['effect-verifications-reverse', 'test-effect-verifications-reverse.mjs'],
  ['effect-jobs-reverse', 'test-effect-jobs-reverse.mjs'],
  ['framework-runtime', 'test-framework-runtime.mjs'],
  ['prompt-library', 'test-prompt-library.mjs'],
  ['settings-persistence', 'test-settings-persistence.mjs'],
  ['reference-routing', 'test-reference-routing.mjs'],
  ['human-holdout-20261110', 'test-human-holdout-20261110.mjs'],
  ['workflow-editor', 'test-workflow-editor.mjs'],
  ['request-import', 'test-request-import.mjs'],
  ['knowledge-curation', 'test-knowledge-curation.mjs'],
  ['knowledge-packages', 'test-knowledge-packages.mjs'],
  ['knowledge-governance', 'test-knowledge-governance.mjs'],
  ['knowledge-boundaries-v2', 'test-knowledge-boundaries-v2.mjs'],
  ['knowledge-v2-final', 'test-knowledge-v2-final.mjs'],
  ['review-072-regressions', 'test-review-072-regressions.mjs'],
  ['knowledge-switch', 'test-knowledge-switch.mjs'],
  ['materials-view', 'test-materials-view.mjs'],
  ['e09-material-task', 'test-material-task-e09.mjs'],
  ['execution-view', 'test-execution-view.mjs'],
  ['request-diagnostics', 'test-request-diagnostics.mjs'],
  ['task-events', 'test-task-events.mjs'],
  ['task-context-schema', 'test-task-context-schema.mjs'],
  ['work-lease', 'test-work-lease.mjs'],
  ['worker-admission', 'test-worker-admission.mjs'],
  ['task-archive', 'test-task-archive.mjs'],
  ['effect-facts', 'test-effect-facts.mjs'],
  ['effect-reset-provenance', 'test-effect-reset-provenance.mjs'],
  ['effect-facts-reverse', 'revcheck-effect-facts.mjs'],
  ['effect-ledger-facts', 'test-effect-ledger-facts.mjs'],
  ['auto-recon', 'test-auto-recon.mjs'],
  ['workflow-acceptance', 'test-workflow-acceptance.mjs'],
  ['workflow-integrity', 'test-workflow-integrity.mjs'],
  ['evidence-refs', 'test-evidence-refs.mjs'],
  ['component-research', 'test-component-research.mjs'],
  ['role-orchestration', 'test-role-orchestration.mjs'],
  ['host-bridge-rc2', 'test-host-bridge-rc2.mjs'],
  ['workbench', 'test-workbench.mjs'],
  ['workbench-cross-process', 'test-workbench-cross-process.mjs'],
  ['workbench-scope', 'test-workbench-scope.mjs'],
  ['workbench-entry-scope', 'test-workbench-entry-scope.mjs'],
  ['workspace-admin', 'test-workspace-admin.mjs'],
  ['v03-adoption', 'test-v03-adoption.mjs'],
  ['command-recovery', 'test-command-recovery.mjs'],
  ['workbench-list-filters', 'test-workbench-list-filters.mjs'],
  ['native-stop', 'test-native-stop.mjs'],
  ['auto-recon-reverse', 'revcheck-auto-recon.mjs'],
  ['execution-receipts-reverse', 'test-execution-receipts-reverse.mjs'],
  ['adaptive-execution-reverse', 'test-adaptive-execution-reverse.mjs'],
  ['verification-basis-reverse', 'test-verification-basis-reverse.mjs'],
  ['delivery-semantics-reverse', 'test-delivery-semantics-reverse.mjs'],
  ['public-content', 'test-public-content.mjs'],
  ['wire-token-count', 'test-wire-token-count.mjs'],
  ['working-directory', 'test-working-directory.mjs'],
  ['preset-root-restore', 'test-preset-root-restore.mjs'],
  ['preset-root-restore-reverse', 'revcheck-preset-root-restore.mjs'],
  ['client-json-response', 'test-client-json-response.mjs'],
  ['suite-preflight', 'test-suite-preflight.mjs'],
  ['release-evidence-binding', 'test-release-evidence-binding.mjs'],
  ['knowledge-paging-ui', 'test-knowledge-paging-ui.mjs'],
  ['finding-presentation', 'test-finding-presentation.mjs'],
  ['finding-list-consistency', 'test-finding-list-consistency.mjs'],
  ['finding-presentation-ui', 'test-finding-presentation-ui.mjs'],
  ['finding-round-safety', 'test-finding-round-safety.mjs'],
  ['finding-p0-remediation', 'test-finding-p0-remediation.mjs'],
  ['finding-secondary-remediation', 'test-finding-secondary-remediation.mjs'],
  ['finding-presentation-batch', 'test-finding-presentation-batch.mjs'],
  ['finding-data-protection', 'test-finding-data-protection.mjs'],
  ['planner-worker-state', 'test-planner-worker-state.mjs'],
  ['settings-desktop-r1-r6', 'test-settings-desktop-r1-r6.mjs'],
  ['settings-desktop-ui-r1-r6', 'test-settings-desktop-ui-r1-r6.mjs'],
  ['planner-single-task', 'test-planner-single-task.mjs'],
  ['worker-receipt-reconcile', 'test-worker-receipt-reconcile.mjs'],
  ['worker-budget-isolation', 'test-worker-budget-isolation.mjs'],
  ['target-rotation', 'test-target-rotation.mjs'],
  ['ui-role-summary', 'test-ui-role-summary.mjs'],
  ['product-experience', 'test-product-experience.mjs'],
  ['product-documents', 'test-product-documents.mjs'],
  ['trace-audit', 'test-trace-audit.mjs'],
  ['session-ledger', 'test-session-ledger.mjs'],
  ['session-ledger-portal', 'test-session-ledger-portal.mjs'],
]

const REQUIRED_SCRIPT_NAMES = `
task-recovery metrics-history cost-budget report-drafts tool-description-budget host-preset-refs
bundled-skill-registry preset-visibility catalog-asset-discovery catalog-all-evaluators catalog-batch2
catalog-batch3 catalog-batch4 catalog-batch5 catalog-component-review catalog-evidence-chain
catalog-evaluate-endpoint catalog-cases catalog-personal-parameters module-tool-actions
knowledge-settings-render knowledge-package-scope offline-closure plan3-r1-r3 model-reasoning
project-status report-schema asset-inventory egress-policy egress-consistency memory-effect
repo-hygiene pentest-mode-prompts host-compat module-personalization catalog-release-repair
legacy-knowledge-ref desktop-install-boundary desktop-rc5-install test-home-isolation
checked-delivery checked-concurrency delivery-repair-gaps delivery-bundle handoff-panel
evidence-resolve finding-evidence-reviews review-summary usage-round analysis-methods
workbench-review-ui release-audit-ab release-integrity release-integrity-reverse
worker-orphan-ownership task-policy-runtime task-scope user-workflows model-budget model-transport
model-transport-reverse model-budget-reverse test-modules workbench-modules module-capabilities
project-files-query workflow-target-scope exploration-graph coverage-graph client-build
execution-detail task-dependencies task-effect-benchmark effect-browser-output
effect-qualification-reverse effect-home-isolation effect-home-isolation-reverse desktop-shortcut
desktop-shortcut-reverse desktop-shortcut-policy desktop-shortcut-policy-reverse
effect-benchmark-driver effect-benchmark-driver-reverse desktop-launcher-single-instance
desktop-launcher-single-instance-reverse desktop-auth-cookie-prune row-record row-record-reverse
task-policy-corrupt-row effect-matrix-summary effect-matrix-summary-reverse store-migration
round-attribution-migration store-migration-reverse store-down-migration store-down-migration-reverse
store-corruption store-corruption-reverse list-path-corrupt-row list-path-corrupt-row-reverse
task-inputs task-inputs-reverse model-service-gate task-prompt-cost task-prompt-cost-reverse
tool-startup tool-startup-reverse task-workspace product-pruning security-guard scope-resolution
effect-agent-interface effect-runtime effect-runtime-reverse task-workspace-reverse
desktop-tool-schema desktop-contract-tools desktop-contract-tools-reverse task-dependencies-reverse
 desktop-task-ui mode-group-state p0-chat-continuity standard-mode-isolation desktop-task-ui-reverse saker-render-boundary
saker-render-boundary-reverse mode-group-csrf research-ledger execution-receipts ordinary-reports
ordinary-reports-reverse effect-verifications path-read-effect state-change-effect
config-disclosure-effect input-processing-effect server-side-access-effect browser-execution-effect
retest write-failure-rollback write-failure-rollback-reverse concurrent-fault concurrent-fault-reverse
child-concurrent-fault child-concurrent-fault-reverse concurrency-ladder desktop-backup
desktop-backup-reverse desktop-merge desktop-process purpose-tasks worker-dispatch-integrity
worker-dispatch-integrity-reverse architecture-contracts architecture-contracts-reverse
finding-update-consistency finding-update-consistency-reverse project-store project-store-reverse
project-documents project-documents-reverse project-execution project-execution-reverse browser-session
project-runtime project-runtime-reverse project-delivery project-delivery-reverse project-tools
three-scenes three-scenes-remediation architecture-replan-v3-reverse three-scene-routing
three-scene-performance project-ui project-live-refresh project-knowledge project-lifecycle project-login
theme-fallbacks typography-tokens theme-fallbacks-reverse ui-tokens ui-tokens-reverse ui-spacing
ui-spacing-reverse ui-radius ui-radius-reverse ui-control-metrics ui-control-metrics-reverse
ui-line-height ui-line-height-reverse ui-scope ui-scope-reverse ui-accent ui-accent-reverse ui-shadow
ui-shadow-reverse ui-severity ui-severity-reverse ui-kit ui-kit-reverse http-conflict-status
materials-path-guard effect-verifications-reverse effect-jobs-reverse framework-runtime prompt-library
settings-persistence reference-routing human-holdout-20261110 workflow-editor request-import
knowledge-curation knowledge-packages knowledge-governance knowledge-boundaries-v2 knowledge-v2-final
review-072-regressions knowledge-switch materials-view e09-material-task execution-view
request-diagnostics task-events task-context-schema work-lease worker-admission task-archive effect-facts
effect-reset-provenance effect-facts-reverse effect-ledger-facts auto-recon workflow-acceptance
workflow-integrity evidence-refs component-research role-orchestration host-bridge-rc2 workbench
workbench-cross-process workbench-scope workbench-entry-scope workspace-admin v03-adoption command-recovery
workbench-list-filters native-stop auto-recon-reverse execution-receipts-reverse
adaptive-execution-reverse verification-basis-reverse delivery-semantics-reverse public-content
wire-token-count working-directory preset-root-restore preset-root-restore-reverse
 client-json-response suite-preflight release-evidence-binding knowledge-paging-ui
finding-presentation finding-list-consistency finding-presentation-ui finding-round-safety finding-p0-remediation finding-secondary-remediation finding-presentation-batch finding-data-protection
planner-worker-state settings-desktop-r1-r6 settings-desktop-ui-r1-r6 planner-single-task worker-receipt-reconcile worker-budget-isolation target-rotation ui-role-summary product-experience product-documents trace-audit session-ledger session-ledger-portal
`.trim().split(/\s+/)

export function createSakerSuitePlan({
  root,
  nodeExecutable = process.execPath,
  stubPath = join(root, 'scripts', 'test-stub-register.mjs'),
} = {}) {
  if (!root) throw new Error('root is required')
  const plan = []
  for (const pluginName of productPluginDirectories(root)) {
    const pluginDir = join(root, 'plugins', pluginName)
    const runner = join(pluginDir, 'test', 'run.mjs')
    plan.push({
      name: pluginName,
      runner,
      command: nodeExecutable,
      args: ['--import', '../../scripts/test-stub-register.mjs', 'test/run.mjs'],
      options: { cwd: pluginDir, encoding: 'utf8', windowsHide: true },
      environmentVariant: 'plugin-default',
      minAssertions: 1,
    })
  }
  const stubUrl = pathToFileURL(stubPath).href
  const addScript = (name, file, stub) => {
    const runner = join(root, 'scripts', file)
    plan.push({
      name,
      runner,
      command: nodeExecutable,
      args: stub ? ['--import', stubUrl, runner] : [runner],
      options: { cwd: root, encoding: 'utf8', windowsHide: true },
      environmentVariant: stub ? 'stub-default' : 'direct-default',
      minAssertions: 1,
    })
  }
  for (const [name, file, stub] of PRELUDE_DEFINITIONS) addScript(name, file, stub)
  for (const [name, file] of STUBBED_DEFINITIONS) addScript(name, file, true)
  return plan
}

export function requiredSuitesFor(root) {
  return [...productPluginDirectories(root), ...REQUIRED_SCRIPT_NAMES]
}

export const REQUIRED_SCRIPT_SUITE_NAMES = Object.freeze([...REQUIRED_SCRIPT_NAMES])
