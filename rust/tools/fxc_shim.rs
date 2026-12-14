//! Minimal `fxc.exe`-compatible CLI shim that invokes Windows' built-in
//! `d3dcompiler_47.dll` (`D3DCompileFromFile`) so GPUI D3D11 HLSL shaders can be
//! compiled without installing the full Windows SDK.

use std::env;
use std::ffi::{CStr, CString, OsStr, c_char, c_void};
use std::fs;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::process;
use std::ptr;

type HModule = *mut c_void;
type FarProc = *const c_void;
type HResult = i32;

#[repr(C)]
struct ID3DBlobVtbl {
    query_interface: *const c_void,
    add_ref: unsafe extern "system" fn(*mut ID3DBlob) -> u32,
    release: unsafe extern "system" fn(*mut ID3DBlob) -> u32,
    get_buffer_pointer: unsafe extern "system" fn(*mut ID3DBlob) -> *const u8,
    get_buffer_size: unsafe extern "system" fn(*mut ID3DBlob) -> usize,
}

#[repr(C)]
struct ID3DBlob {
    vtbl: *const ID3DBlobVtbl,
}

type D3DCompileFromFileFn = unsafe extern "system" fn(
    p_file_name: *const u16,
    p_defines: *const c_void,
    p_include: *const c_void,
    p_entrypoint: *const c_char,
    p_target: *const c_char,
    flags1: u32,
    flags2: u32,
    pp_code: *mut *mut ID3DBlob,
    pp_error_msgs: *mut *mut ID3DBlob,
) -> HResult;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LoadLibraryA(lp_lib_file_name: *const c_char) -> HModule;
    fn GetProcAddress(h_module: HModule, lp_proc_name: *const c_char) -> FarProc;
}

const D3DCOMPILE_DEBUG: u32 = 1 << 0;
const D3DCOMPILE_SKIP_OPTIMIZATION: u32 = 1 << 2;
const D3DCOMPILE_OPTIMIZATION_LEVEL3: u32 = 1 << 15;
const D3D_COMPILE_STANDARD_FILE_INCLUDE: *const c_void = 1usize as *const c_void;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut profile: Option<String> = None;
    let mut entry: Option<String> = None;
    let mut output: Option<PathBuf> = None;
    let mut input: Option<PathBuf> = None;
    let mut flags1: u32 = 0;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "/nologo" | "-nologo" => {}
            "/T" | "-T" => {
                i += 1;
                profile = args.get(i).cloned();
            }
            "/E" | "-E" => {
                i += 1;
                entry = args.get(i).cloned();
            }
            "/Fo" | "-Fo" => {
                i += 1;
                output = args.get(i).map(PathBuf::from);
            }
            "/Od" | "-Od" => flags1 |= D3DCOMPILE_SKIP_OPTIMIZATION,
            "/Zi" | "-Zi" => flags1 |= D3DCOMPILE_DEBUG,
            "/O3" | "-O3" => flags1 |= D3DCOMPILE_OPTIMIZATION_LEVEL3,
            other if other.starts_with('/') || other.starts_with('-') => {}
            path => input = Some(PathBuf::from(path)),
        }
        i += 1;
    }

    let profile = profile.unwrap_or_else(|| fail("missing /T <profile>"));
    let entry = entry.unwrap_or_else(|| fail("missing /E <entrypoint>"));
    let output = output.unwrap_or_else(|| fail("missing /Fo <output>"));
    let input = input.unwrap_or_else(|| fail("missing input .hlsl path"));

    let mut wide_path: Vec<u16> = OsStr::new(&input).encode_wide().collect();
    wide_path.push(0);

    let c_entry = CString::new(entry).unwrap();
    let c_profile = CString::new(profile).unwrap();
    let c_dll = CString::new("d3dcompiler_47.dll").unwrap();
    let c_sym = CString::new("D3DCompileFromFile").unwrap();

    unsafe {
        let module = LoadLibraryA(c_dll.as_ptr());
        if module.is_null() {
            fail("LoadLibraryA(d3dcompiler_47.dll) failed");
        }
        let proc = GetProcAddress(module, c_sym.as_ptr());
        if proc.is_null() {
            fail("GetProcAddress(D3DCompileFromFile) failed");
        }
        let compile: D3DCompileFromFileFn = std::mem::transmute(proc);

        let mut code_blob: *mut ID3DBlob = ptr::null_mut();
        let mut err_blob: *mut ID3DBlob = ptr::null_mut();

        let hr = compile(
            wide_path.as_ptr(),
            ptr::null(),
            D3D_COMPILE_STANDARD_FILE_INCLUDE,
            c_entry.as_ptr(),
            c_profile.as_ptr(),
            flags1,
            0,
            &mut code_blob,
            &mut err_blob,
        );

        if hr < 0 {
            if !err_blob.is_null() {
                let ptr = ((*(*err_blob).vtbl).get_buffer_pointer)(err_blob);
                let msg = CStr::from_ptr(ptr as *const c_char).to_string_lossy();
                eprintln!("{msg}");
                ((*(*err_blob).vtbl).release)(err_blob);
            }
            fail(&format!("D3DCompileFromFile failed with HRESULT 0x{:08x}", hr as u32));
        }

        if !err_blob.is_null() {
            ((*(*err_blob).vtbl).release)(err_blob);
        }

        let ptr = ((*(*code_blob).vtbl).get_buffer_pointer)(code_blob);
        let len = ((*(*code_blob).vtbl).get_buffer_size)(code_blob);
        let slice = std::slice::from_raw_parts(ptr, len);
        if let Err(e) = fs::write(&output, slice) {
            ((*(*code_blob).vtbl).release)(code_blob);
            fail(&format!("failed writing {}: {e}", output.display()));
        }
        ((*(*code_blob).vtbl).release)(code_blob);
    }
}

fn fail(msg: &str) -> ! {
    eprintln!("fxc-shim error: {msg}");
    process::exit(1);
}
