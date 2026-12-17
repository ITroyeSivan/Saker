export function auditSuiteInventory(suites, required) {
  const entries = Array.isArray(suites) ? suites : []
  const names = entries.map((suite) => String(suite?.name || ''))
  const duplicates = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))]
  const present = new Set(names)
  const missing = (Array.isArray(required) ? required : [])
    .filter((name) => !present.has(name))
  const empty = entries.filter((suite) => Number(suite?.nOk) === 0).map((suite) => String(suite?.name || ''))
  return { duplicates, missing, empty }
}
