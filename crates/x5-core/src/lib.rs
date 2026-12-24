//! `x5-core` — pure-Rust, `#![forbid(unsafe_code)]`, WASM-ready core library implementing the
//! Fujifilm X half (`FINEPIX X-HF1`) `Ver.2.00` zero-teardown sidecar `.RAW` installer, safety
//! gates (`I1`–`I6`, `G1`–`G8`), offline Adobe DNG 1.4 encoder (`raw2dng`), and non-PII
//! diagnostic snapshot serializer specified in `SPEC.md` (`§1`–`§8`).

#![forbid(unsafe_code)]

pub mod constants;
pub mod diagnostics;
pub mod dng;
pub mod error;
pub mod exif;
pub mod fif1;
pub mod firmware;
pub mod installer;
pub mod patch_v1;
pub mod registry;
pub mod usb;
pub mod zip;

pub use diagnostics::{
    ActiveView, AppVersion, BrowserFamily, CoarseBrowser, CoarseOs, CpuArch,
    DiagnosticCapabilities, DiagnosticsSnapshot, FirmwareDiagStatus, FirmwareSupportReport, GateId,
    GateOutcome, IssueCategory, LastGate, OsFamily, SelectedMode, build_firmware_support_issue_url,
    build_firmware_support_mailto_url, build_github_issue_url, build_mailto_fallback_url,
    is_windows_platform,
};
pub use dng::{
    CfaPattern, DngOptions, IcatchTrailer, ParsedRaw, Raw2DngInputs, Raw2DngOutput,
    VerifiedDngSummary, convert_raw_to_dng, encode_icatch_trailer, encode_opcode_list2_gain_maps,
    encode_opcode_list3_warp_rectilinear, parse_raw_file, verify_dng_integrity,
};
pub use error::{DiagnosticErrorCode, Result, X5Error};
pub use exif::{ExifMetadata, GpsMetadata, SRational, URational, parse_exif_tiff, parse_jpeg_exif};
pub use fif1::{
    ColdBinInfo, Fif1Archive, Fif1Entry, Fif1EntryMeta, LdcTable, LeniqArchive, LscArchive,
    LscTable, WarpRectilinearParams, decode_minifloat_4e12m,
};
pub use firmware::{
    BrnChecksumHasher, BrnReadbackReceipt, BuiltinPatchId, FirmwareVerificationReport,
    PatchProfile, PatchedBrnReceipt, PatchedDramReceipt, RecoveryBrnReceipt, StreamingBrnPatcher,
    StreamingBrnReadbackVerifier, StreamingExactReadbackVerifier, StreamingFirmwareVerifier,
    StreamingRecoveryBrnBuilder, VerifiedStockFirmware, WordPatch, brn_sum_u32,
    build_patched_brn_streaming, build_patched_dram_streaming, build_recovery_brn_streaming,
    copy_verified_stock_fpupdate, parse_and_verify_hdr3, recompute_brn_checksum,
    verify_brn_readback, verify_exact_readback, verify_iab_footer, verify_master_header,
    verify_stock_fpupdate,
};
pub use installer::{
    ApprovedInstallPlan, BackupFileRecord, BackupManifest, BackupVerificationInput,
    BinaryArtifactRecord, ColdBackupSummary, ControlTransportKind, DUMP_MTD_SCRIPT, GateCheck,
    GateReport, HDR3_RESTORE_VERIFY_REL_DIR, Hdr3FileDigest, Hdr3RestoreReceipt, InstallMode,
    LinuxRootBridge, LsciqBackupSummary, Md5Hasher, MtdDeviceDigest, MtdDoneSentinel,
    MtdPartitionRecord, MtdReceiptAlgorithm, ObservedMtdPartition, ObservedVfsFile, Path2aReceipt,
    Path2bReceipt, PreflightInput, ProcMtdEntry, StagedInstallArtifact, Tier0CommandReceipt,
    Tier0Config, Tier0RawReceipt, Tier1DumpConfig, Tier1DumpReceipt, build_backup_manifest,
    check_sd_root_clean, evaluate_preflight_gates, execute_hdr3_restore,
    execute_path_2a_restore_stock_fw1, execute_tier0_trial, execute_tier1_camera_dump,
    execute_tier2_path_2a, execute_tier2_path_2b, expected_hdr3_restore_files, md5_bytes,
    parse_md5sums, parse_mtd_done_sentinel, parse_proc_mtd, parse_sha256sums,
    plan_hdr3_restore_commands, plan_hdr3_restore_readback_commands, validate_enable_test_sentinel,
    verify_hdr3_restore_readback, verify_hdr3_restore_sources, verify_path_2a_readback,
    verify_tier0_raw_capture,
};
pub use registry::{
    FirmwareIdentifier, FirmwareMatch, FirmwareRegistry, FirmwareSupportEntry, ParsedFfsdBanner,
    identify_firmware, identify_firmware_bytes, parse_ffsd_brn_banner, parse_x5_release_tag,
};
pub use usb::{
    CommandSession, Ep0InRequest, Ep0OutTransfer, GDbgCompletion, GDbgStatus, Linux5Token,
    LinuxCmd, PollPolicy, ThreadxCmd, UsbCameraMode, UsbDeviceInfo, UsbTransport, UvcCmd,
    exec_uvc_command, linux_mount_diskd_cmds, linux_run_mtd_backup_cmd,
    linux5_run_mtd_backup_token, matches_clbt_boot_key, path_2b_ram_stub_cmds,
};
pub use zip::{
    Crc32Hasher, StoreZipWriter, ZipCentralDirectorySpan, ZipCentralEntry, crc32_bytes,
    locate_zip_central_directory, parse_zip_central_directory, resolve_zip_entry_data_offset,
    validate_zip_entry_path,
};
