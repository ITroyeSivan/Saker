export function evaluatePresetExpression(expression, baseUrl, ctx) {
  const scope = new Proxy({}, {
    has(_target, property) {
      return property === 'baseUrl' || (ctx != null && property in Object(ctx))
    },
    get(_target, property) {
      if (property === 'baseUrl') return baseUrl
      const value = ctx?.[property]
      return typeof value === 'function' ? value.bind(ctx) : value
    },
  })
  return Function('scope', `with (scope) { return (${expression}) }`)(scope)
}

export function materializePresetValue(value, baseUrl, ctx) {
  if (Array.isArray(value)) return value.map((item) => materializePresetValue(item, baseUrl, ctx))
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length === 1 && typeof value.__jsExpr === 'string') {
      return evaluatePresetExpression(value.__jsExpr, baseUrl, ctx)
    }
    const out = {}
    for (const key of keys) out[key] = materializePresetValue(value[key], baseUrl, ctx)
    return out
  }
  return value
}
