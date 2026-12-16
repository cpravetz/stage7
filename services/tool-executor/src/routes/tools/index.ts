import { Router } from 'express'
import { requireTenantContext } from '@stage7/shared'
import crudRouter from './crud'
import executeRouter from './execute'
import resolveRouter from './resolve'
import credentialsRouter from './credentials'
import previewRouter from './preview'
import referenceDataRouter from './referenceData'
import checkpointsRouter from './checkpoints'

const router: Router = Router()
router.use(requireTenantContext())
router.use(crudRouter)
router.use(executeRouter)
router.use(resolveRouter)
router.use(credentialsRouter)
router.use(previewRouter)
router.use(referenceDataRouter)
router.use(checkpointsRouter)

export default router
