// Export counts only. Never copy reasoning, authentication data or the session log.
export const name = 'paes-review-meter'
export function apply(ctx) {
  let calls=0,route
  ctx.on('llm/stream', async function* (options,next) {
    if (++calls!==1) throw Error('PAES review allows a single model request')
    route={provider:options.provider,model:options.model}
    yield* next()
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message') return
    const { usage } = event.data
    const numbers = Object.fromEntries(Object.entries(usage ?? {}).filter(([,n]) => Number.isFinite(n)))
    process.stderr.write('\nPAES_METER ' + JSON.stringify({session:session.id,...route,usage:numbers}) + '\n')
  })
}
