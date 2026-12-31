// One wiring point for the local adapters used by first deliveries and their continuations.
import * as local from './adapters.mjs'
import {runPiCli} from './pi-cli.mjs'

export const standardOps={...local,piSession:runPiCli,deliver:local.deliveryStub}
