import KeyvStorage from '@kangfenmao/keyv-storage'
import { loggerService } from '@logger'

import { startAutoSync } from './services/BackupService'
import { startNutstoreAutoSync } from './services/NutstoreService'
import storeSyncService from './services/StoreSyncService'
import { webTraceService } from './services/WebTraceService'
import store from './store'

const apiServerCacheLogger = loggerService.withContext('apiServerCacheInvalidation')

loggerService.initWindowSource('mainWindow')

function initKeyv() {
  window.keyv = new KeyvStorage()
  void window.keyv.init()
}

function initAutoSync() {
  setTimeout(() => {
    const { webdavAutoSync, localBackupAutoSync, s3 } = store.getState().settings
    const { nutstoreAutoSync } = store.getState().nutstore
    if (webdavAutoSync || (s3 && s3.autoSync) || localBackupAutoSync) {
      startAutoSync()
    }
    if (nutstoreAutoSync) {
      void startNutstoreAutoSync()
    }
  }, 8000)
}

function initStoreSync() {
  storeSyncService.subscribe()
}

function initWebTrace() {
  webTraceService.init()
}

/**
 * Subscribe to LLM-provider-list changes and tell main process to drop its 10s
 * provider cache so the API server picks up Redux mutations immediately.
 * Reference equality is enough — Redux Toolkit / Immer return a new providers
 * array whenever any provider field is mutated.
 */
function initApiServerCacheInvalidation() {
  let prevProviders = store.getState().llm.providers
  store.subscribe(() => {
    const next = store.getState().llm.providers
    if (next === prevProviders) return
    prevProviders = next
    window.api?.apiServer?.invalidateProvidersCache?.().catch((err: unknown) => {
      apiServerCacheLogger.debug('Failed to invalidate API-server provider cache', {
        error: err instanceof Error ? err.message : String(err)
      })
    })
  })
}

initKeyv()
initAutoSync()
initStoreSync()
initWebTrace()
initApiServerCacheInvalidation()
