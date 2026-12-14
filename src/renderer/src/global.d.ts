import type { PerseidBridge } from '../../shared/ipc'

declare global {
  interface Window {
    perseid: PerseidBridge
  }
}
