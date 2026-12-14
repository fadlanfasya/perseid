use base64::Engine;

const DPAPI_PREFIX: &str = "dpapi:";

/// Encrypts a secret using Windows DPAPI (`CryptProtectData`) on Windows, returning a
/// prefixed base64 ciphertext string (`dpapi:<base64>`).
pub fn encrypt_secret(plaintext: &str) -> Result<String, String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    #[cfg(windows)]
    {
        let cipher_bytes = win_dpapi::protect(plaintext.as_bytes())?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(cipher_bytes);
        Ok(format!("{DPAPI_PREFIX}{encoded}"))
    }
    #[cfg(not(windows))]
    {
        let encoded = base64::engine::general_purpose::STANDARD.encode(plaintext.as_bytes());
        Ok(format!("b64:{encoded}"))
    }
}

/// Decrypts a secret stored by native Rust (`dpapi:...`).
/// Returns `Ok(None)` if the ciphertext is an Electron `safeStorage` blob that cannot be
/// decrypted without Electron's internal Chromium key (so callers can gracefully preserve it
/// until the user enters a new value).
pub fn decrypt_secret(stored: &str) -> Result<Option<String>, String> {
    if stored.is_empty() {
        return Ok(Some(String::new()));
    }
    if let Some(rest) = stored.strip_prefix(DPAPI_PREFIX) {
        #[cfg(windows)]
        {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(rest)
                .map_err(|e| format!("Invalid DPAPI base64: {e}"))?;
            let plain = win_dpapi::unprotect(&bytes)?;
            let text = String::from_utf8(plain)
                .map_err(|e| format!("Decrypted secret is not valid UTF-8: {e}"))?;
            return Ok(Some(text));
        }
        #[cfg(not(windows))]
        {
            let _ = rest;
            return Ok(None);
        }
    }
    if let Some(rest) = stored.strip_prefix("b64:") {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(rest)
            .map_err(|e| format!("Invalid base64 secret: {e}"))?;
        let text = String::from_utf8(bytes)
            .map_err(|e| format!("Secret UTF-8 error: {e}"))?;
        return Ok(Some(text));
    }
    // Electron safeStorage ciphertext (unprefixed base64) — try raw DPAPI just in case,
    // otherwise return None so we preserve it untouched.
    #[cfg(windows)]
    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(stored) {
        if let Ok(plain) = win_dpapi::unprotect(&bytes) {
            if let Ok(text) = String::from_utf8(plain) {
                return Ok(Some(text));
            }
        }
    }
    Ok(None)
}

pub fn redact_secrets(text: &str, secret_values: &[String]) -> String {
    let mut out = text.to_string();
    for secret in secret_values {
        if secret.len() >= 3 {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    out
}

#[cfg(windows)]
mod win_dpapi {
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let mut input = DataBlob {
            cb_data: data.len() as u32,
            pb_data: data.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &mut input,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err("Windows DPAPI CryptProtectData failed.".to_string());
        }
        let result = unsafe {
            let slice = std::slice::from_raw_parts(output.pb_data, output.cb_data as usize);
            let vec = slice.to_vec();
            LocalFree(output.pb_data as *mut c_void);
            vec
        };
        Ok(result)
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let mut input = DataBlob {
            cb_data: data.len() as u32,
            pb_data: data.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &mut input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err("Windows DPAPI CryptUnprotectData failed.".to_string());
        }
        let result = unsafe {
            let slice = std::slice::from_raw_parts(output.pb_data, output.cb_data as usize);
            let vec = slice.to_vec();
            LocalFree(output.pb_data as *mut c_void);
            vec
        };
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_encrypts_and_decrypts_secret() {
        let cipher = encrypt_secret("super-secret-jwt-123").unwrap();
        assert_ne!(cipher, "super-secret-jwt-123");
        let plain = decrypt_secret(&cipher).unwrap();
        assert_eq!(plain.as_deref(), Some("super-secret-jwt-123"));
    }
}
