const std = @import("std");
const builtin = @import("builtin");

fn releaseTarget(b: *std.Build) std.Build.ResolvedTarget {
    var query = b.standardTargetOptionsQueryOnly(.{});
    const os_tag = query.os_tag orelse builtin.os.tag;
    if (os_tag == .macos and query.os_version_min == null) {
        query.os_tag = .macos;
        query.os_version_min = .{ .semver = .{ .major = 14, .minor = 0, .patch = 0 } };
    }
    return b.resolveTargetQuery(query);
}

/// NDK prebuilt host directory candidates, most specific first.
fn ndkHostCandidates() []const []const u8 {
    return switch (builtin.os.tag) {
        .windows => &.{"windows-x86_64"},
        .linux => if (builtin.cpu.arch == .aarch64)
            &.{ "linux-aarch64", "linux-x86_64" }
        else
            &.{"linux-x86_64"},
        .macos => if (builtin.cpu.arch == .aarch64)
            &.{ "darwin-aarch64", "darwin-x86_64" }
        else
            &.{"darwin-x86_64"},
        else => &.{},
    };
}

/// NDK `usr/lib` directory name (and matching sysroot include directory) for
/// the architecture the core is built for.
fn androidArchTriple(target: std.Build.ResolvedTarget) ?[]const u8 {
    return switch (target.result.cpu.arch) {
        .aarch64 => "aarch64-linux-android",
        .arm => "arm-linux-androideabi",
        .x86_64 => "x86_64-linux-android",
        .x86 => "i686-linux-android",
        else => null,
    };
}

fn normalizePath(b: *std.Build, path: []const u8) []const u8 {
    if (builtin.os.tag != .windows) return path;
    return std.mem.replaceOwned(u8, b.allocator, path, "\\", "/") catch @panic("OOM");
}

fn pathExists(b: *std.Build, path: []const u8) bool {
    std.Io.Dir.cwd().access(b.graph.io, path, .{}) catch return false;
    return true;
}

/// Reads `-Dandroid-ndk`, then the environment variables the Android SDK uses.
fn resolveAndroidNdk(b: *std.Build) ?[]const u8 {
    if (b.option([]const u8, "android-ndk", "Path to the Android NDK (defaults to ANDROID_NDK_HOME or ANDROID_NDK_ROOT)")) |value| {
        if (value.len > 0) return normalizePath(b, value);
    }
    for ([_][]const u8{ "ANDROID_NDK_HOME", "ANDROID_NDK_ROOT", "ANDROID_NDK" }) |name| {
        const value = b.graph.environ_map.get(name) orelse continue;
        if (value.len > 0) return normalizePath(b, value);
    }
    return null;
}

/// Generates the libc configuration Zig needs for an Android target. Android
/// has no libc of its own in Zig, so the NDK sysroot, headers, and API-level
/// crt objects are supplied explicitly through `--libc`.
fn androidLibcFile(b: *std.Build, target: std.Build.ResolvedTarget) ?std.Build.LazyPath {
    if (!target.result.abi.isAndroid()) return null;

    const ndk = resolveAndroidNdk(b) orelse @panic(
        "An Android target needs an NDK: pass -Dandroid-ndk=<path> or set ANDROID_NDK_HOME/ANDROID_NDK_ROOT.",
    );
    const arch_triple = androidArchTriple(target) orelse @panic(
        "Unsupported Android architecture for the Electrobun core.",
    );
    const api: u32 = target.result.os.version_range.linux.android;

    var sysroot: ?[]const u8 = null;
    for (ndkHostCandidates()) |host| {
        const candidate = b.fmt("{s}/toolchains/llvm/prebuilt/{s}/sysroot", .{ ndk, host });
        if (pathExists(b, b.fmt("{s}/usr/include", .{candidate}))) {
            sysroot = candidate;
            break;
        }
    }
    const resolved_sysroot = sysroot orelse @panic(
        "The NDK has no toolchains/llvm/prebuilt directory for this host. Set -Dandroid-ndk to a complete NDK installation.",
    );

    const include_dir = b.fmt("{s}/usr/include", .{resolved_sysroot});
    const sys_include_dir = b.fmt("{s}/usr/include/{s}", .{ resolved_sysroot, arch_triple });
    const lib_dir = b.fmt("{s}/usr/lib/{s}/{d}", .{ resolved_sysroot, arch_triple, api });

    const contents = b.fmt(
        \\include_dir={s}
        \\sys_include_dir={s}
        \\cc_dir={s}
        \\crt_dir={s}
        \\msvc_lib_dir=
        \\kernel32_lib_dir=
        \\darwin_sdk_dir=
        \\
    , .{ include_dir, sys_include_dir, lib_dir, lib_dir });

    const files = b.addWriteFiles();
    return files.add("android-libc.txt", contents);
}

pub fn build(b: *std.Build) void {
    const target = releaseTarget(b);
    const optimize = b.standardOptimizeOption(.{});

    const libc_file = androidLibcFile(b, target);

    const lib = b.addLibrary(.{
        .name = "ElectrobunCore",
        .linkage = .dynamic,
        .root_module = b.createModule(.{
            .root_source_file = b.path("main.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
        }),
    });
    if (libc_file) |file| lib.setLibCFile(file);

    lib.root_module.addCSourceFile(.{ .file = b.path("updater_spawn.c"), .flags = &.{"-std=c11"} });

    b.installArtifact(lib);

    const unit_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("main.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
        }),
    });
    if (libc_file) |file| unit_tests.setLibCFile(file);
    unit_tests.root_module.addCSourceFile(.{ .file = b.path("updater_spawn.c"), .flags = &.{"-std=c11"} });

    const run_unit_tests = b.addRunArtifact(unit_tests);
    // Persist compiler outputs without reusing a previous test execution.
    run_unit_tests.has_side_effects = true;
    const test_step = b.step("test", "Run Electrobun core tests");
    test_step.dependOn(&run_unit_tests.step);

    // Exercise the native queue, consent, delivery controls, encrypted spool,
    // and shared installation identity without building the framework or UI.
    const managed_services_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("insights.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
        }),
    });
    if (libc_file) |file| managed_services_tests.setLibCFile(file);
    const run_managed_services_tests = b.addRunArtifact(managed_services_tests);
    run_managed_services_tests.has_side_effects = true;
    const managed_services_step = b.step("test-managed-services", "Run native Insights and installation identity tests");
    managed_services_step.dependOn(&run_managed_services_tests.step);

    const updater_tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("updater.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
        }),
    });
    if (libc_file) |file| updater_tests.setLibCFile(file);
    updater_tests.root_module.addCSourceFile(.{ .file = b.path("updater_spawn.c"), .flags = &.{"-std=c11"} });
    const run_updater_tests = b.addRunArtifact(updater_tests);
    run_updater_tests.has_side_effects = true;
    const updater_step = b.step("test-updater", "Run native updater controller, transport, handoff, and result tests");
    updater_step.dependOn(&run_updater_tests.step);
}
