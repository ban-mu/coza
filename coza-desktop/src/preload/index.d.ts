import type { CozaApi } from '@shared/api'

declare global {
  interface Window {
    coza: CozaApi
  }
}

export {}
