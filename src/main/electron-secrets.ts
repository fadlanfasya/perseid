import { safeStorage } from 'electron'
import type { SecretCipher } from './secrets'

function assertEncryptionAvailable(): void {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('OS secret encryption is unavailable on this system.')
  }
}

export function createElectronSecretCipher(): SecretCipher {
  return {
    encrypt(value) {
      assertEncryptionAvailable()
      return safeStorage.encryptString(value).toString('base64')
    },
    decrypt(value) {
      assertEncryptionAvailable()
      return safeStorage.decryptString(Buffer.from(value, 'base64'))
    }
  }
}
