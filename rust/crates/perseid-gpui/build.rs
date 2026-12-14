//! Embeds `resources/perseid.manifest.xml` as a native Win32 x64 COFF `.rsrc`
//! `RT_MANIFEST` (ID 1) object file without requiring external `rc.exe` or `windres`.
//! This enables ComCtl32 v6 (`TaskDialogIndirect`), PerMonitorV2 DPI, and SegmentHeap.

use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=resources/perseid.manifest.xml");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    if target_os != "windows" || target_arch != "x86_64" {
        return;
    }

    let manifest_bytes = fs::read("resources/perseid.manifest.xml")
        .expect("failed to read resources/perseid.manifest.xml");
    let obj_bytes = build_win64_manifest_coff(&manifest_bytes);

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
    let obj_path = out_dir.join("perseid_manifest.o");
    fs::write(&obj_path, obj_bytes).expect("failed to write perseid_manifest.o");

    println!("cargo:rustc-link-arg={}", obj_path.display());
}

fn build_win64_manifest_coff(manifest: &[u8]) -> Vec<u8> {
    // Build .rsrc section payload:
    // 0x00: Level 1 directory (RT_MANIFEST = 24) -> 0x18
    // 0x18: Level 2 directory (ID = 1) -> 0x30
    // 0x30: Level 3 directory (LANG = 0x0409) -> 0x48
    // 0x48: IMAGE_RESOURCE_DATA_ENTRY (OffsetToData = 0x58, Size = manifest.len())
    // 0x58: manifest XML bytes (4-byte aligned)
    let mut rsrc = Vec::with_capacity(0x58 + manifest.len() + 4);

    // Level 1: RT_MANIFEST (24)
    push_dir_single_id(&mut rsrc, 24, 0x8000_0018);
    // Level 2: CREATEPROCESS_MANIFEST_RESOURCE_ID (1)
    push_dir_single_id(&mut rsrc, 1, 0x8000_0030);
    // Level 3: LANG_ENGLISH / SUBLANG_ENGLISH_US (0x0409)
    push_dir_single_id(&mut rsrc, 0x0409, 0x0000_0048);

    // IMAGE_RESOURCE_DATA_ENTRY at offset 0x48
    debug_assert_eq!(rsrc.len(), 0x48);
    rsrc.extend_from_slice(&0x0000_0058u32.to_le_bytes()); // OffsetToData (relocated via ADDR32NB)
    rsrc.extend_from_slice(&(manifest.len() as u32).to_le_bytes()); // Size
    rsrc.extend_from_slice(&65001u32.to_le_bytes()); // CodePage (UTF-8)
    rsrc.extend_from_slice(&0u32.to_le_bytes()); // Reserved

    debug_assert_eq!(rsrc.len(), 0x58);
    rsrc.extend_from_slice(manifest);
    while rsrc.len() % 4 != 0 {
        rsrc.push(0);
    }

    let raw_data_offset: u32 = 20 + 40;
    let reloc_offset: u32 = raw_data_offset + rsrc.len() as u32;
    let symtab_offset: u32 = reloc_offset + 10;

    let mut obj = Vec::with_capacity(symtab_offset as usize + 18 + 4);

    // COFF File Header (20 bytes)
    obj.extend_from_slice(&0x8664u16.to_le_bytes()); // Machine: IMAGE_FILE_MACHINE_AMD64
    obj.extend_from_slice(&1u16.to_le_bytes()); // NumberOfSections
    obj.extend_from_slice(&0u32.to_le_bytes()); // TimeDateStamp
    obj.extend_from_slice(&symtab_offset.to_le_bytes()); // PointerToSymbolTable
    obj.extend_from_slice(&1u32.to_le_bytes()); // NumberOfSymbols
    obj.extend_from_slice(&0u16.to_le_bytes()); // SizeOfOptionalHeader
    obj.extend_from_slice(&0u16.to_le_bytes()); // Characteristics

    // Section Header ".rsrc" (40 bytes)
    obj.extend_from_slice(b".rsrc\0\0\0"); // Name
    obj.extend_from_slice(&0u32.to_le_bytes()); // VirtualSize
    obj.extend_from_slice(&0u32.to_le_bytes()); // VirtualAddress
    obj.extend_from_slice(&(rsrc.len() as u32).to_le_bytes()); // SizeOfRawData
    obj.extend_from_slice(&raw_data_offset.to_le_bytes()); // PointerToRawData
    obj.extend_from_slice(&reloc_offset.to_le_bytes()); // PointerToRelocations
    obj.extend_from_slice(&0u32.to_le_bytes()); // PointerToLinenumbers
    obj.extend_from_slice(&1u16.to_le_bytes()); // NumberOfRelocations
    obj.extend_from_slice(&0u16.to_le_bytes()); // NumberOfLinenumbers
    obj.extend_from_slice(&0x4000_0040u32.to_le_bytes()); // CNT_INITIALIZED_DATA | MEM_READ

    // Section raw data
    obj.extend_from_slice(&rsrc);

    // 1 COFF Relocation (10 bytes): patch DataEntry.OffsetToData (0x48) with ADDR32NB of .rsrc
    obj.extend_from_slice(&0x0000_0048u32.to_le_bytes()); // VirtualAddress
    obj.extend_from_slice(&0u32.to_le_bytes()); // SymbolTableIndex (.rsrc)
    obj.extend_from_slice(&0x0003u16.to_le_bytes()); // IMAGE_REL_AMD64_ADDR32NB

    // 1 COFF Symbol (18 bytes): ".rsrc" section symbol
    obj.extend_from_slice(b".rsrc\0\0\0"); // Name
    obj.extend_from_slice(&0u32.to_le_bytes()); // Value
    obj.extend_from_slice(&1i16.to_le_bytes()); // SectionNumber (1-based)
    obj.extend_from_slice(&0u16.to_le_bytes()); // Type
    obj.push(3); // IMAGE_SYM_CLASS_STATIC
    obj.push(0); // NumberOfAuxSymbols

    // Empty COFF String Table (4 bytes)
    obj.extend_from_slice(&4u32.to_le_bytes());

    obj
}

fn push_dir_single_id(buf: &mut Vec<u8>, id: u32, offset_to_data: u32) {
    // IMAGE_RESOURCE_DIRECTORY (16 bytes)
    buf.extend_from_slice(&0u32.to_le_bytes()); // Characteristics
    buf.extend_from_slice(&0u32.to_le_bytes()); // TimeDateStamp
    buf.extend_from_slice(&0u16.to_le_bytes()); // MajorVersion
    buf.extend_from_slice(&0u16.to_le_bytes()); // MinorVersion
    buf.extend_from_slice(&0u16.to_le_bytes()); // NumberOfNamedEntries
    buf.extend_from_slice(&1u16.to_le_bytes()); // NumberOfIdEntries
    // IMAGE_RESOURCE_DIRECTORY_ENTRY (8 bytes)
    buf.extend_from_slice(&id.to_le_bytes());
    buf.extend_from_slice(&offset_to_data.to_le_bytes());
}
