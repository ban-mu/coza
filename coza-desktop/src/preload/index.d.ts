import type { CoastApi } from '@shared/api'

declare global {
  interface Window {
    coast: CoastApi
  }
}

export {}
