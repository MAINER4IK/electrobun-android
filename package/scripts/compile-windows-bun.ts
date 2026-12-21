import { readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { BUN_VERSION } from "../src/shared/bun-version"

export const modes = ["compile", "compile-trim", "aot", "aot-trim", "aot-file"] as const

export function compileArgs(mode: string) {
  if (!modes.some(m => m === mode)) throw new Error("Unknown Bun compilation mode: " + mode)
  const args = mode.startsWith("aot") ? ["compile", "--aot-allow-code-from-disk"] : ["build", "--compile"]
  if (mode.endsWith("-trim")) args.push("--trim")
  if (mode === "aot-file") args.push("--no-compile-runtime")
  return args
}

// Входной файл Electrobun загружает приложение через Worker с диска.
// Для trim анализируем и основной Worker, иначе пропадает bun:sqlite.
export async function compileWindowsBun(wrapper: string, mode: string, worker?: string) {
  const args = compileArgs(mode)
  if (process.platform !== "win32" || process.arch !== "x64" || Bun.version !== BUN_VERSION)
    throw new Error("Expected Windows x64 and Bun " + BUN_VERSION)
  const resources = join(resolve(wrapper), "Resources")
  const metadata = join(resources, "build.json")
  const build = JSON.parse(await readFile(metadata, "utf8"))
  const runtime = join(resolve(wrapper), "bin", "bun.exe")
  const revision = Bun.spawnSync([runtime, "--revision"])
  if (build.mainProcess !== "bun" || build.runtimeVersions?.bun !== BUN_VERSION || revision.exitCode ||
      revision.stdout.toString().trim() !== Bun.version + "+" + Bun.revision.slice(0, 9))
    throw new Error("Expected matching uncompiled Bun payload")
  const sidecar = mode === "aot-file"
  const icon = join(resources, "app.ico")
  if (!sidecar && await Bun.file(icon).exists()) args.push("--windows-icon=" + icon)
  const output = sidecar ? join(resources, "main.aot") : join(resolve(wrapper), "bin", "compiled.exe")
  const entry = join(resources, "main.js")
  const shim = join(resources, "compiled-entry-" + crypto.randomUUID() + ".js")
  const dispatch = !sidecar && !!worker
  if (dispatch) {
    if (!/^[a-zA-Z0-9_-]+\.js$/.test(worker)) throw new Error("Expected worker filename")
    const relative = "../Resources/app/bun/workers/" + worker
    if (!await Bun.file(join(resources, "app/bun/workers", worker)).exists()) throw new Error("Missing worker")
    await writeFile(shim, `
      import path from "node:path"
      if (typeof process.send === "function" && process.argv.includes("--electrobun-worker")) {
        await import(path.resolve(path.dirname(process.execPath), ${JSON.stringify(relative)}))
      } else {
        process.env.ELECTROBUN_COMPILED = process.execPath
        await import("./main.js")
      }
    `, { flag: "wx" })
  }
  try {
    const entries = [dispatch ? shim : entry]
    if (mode === "aot-trim") entries.push(join(resources, "app", "bun", "index.js"))
    const child = Bun.spawn([process.execPath, ...args, ...entries, "--outfile", output],
      { stdout: "inherit", stderr: "inherit" })
    if (await child.exited !== 0) throw new Error("Bun compilation failed: " + mode)
  } finally {
    if (dispatch) await unlink(shim)
  }
  if (!sidecar) await rename(output, runtime)
  build.mainProcess = sidecar ? "bun_aot_file" : "bun_executable"
  build.bunCompilation = mode
  await writeFile(metadata, JSON.stringify(build))
}

if (import.meta.main) {
  const [wrapper, mode, worker] = Bun.argv.slice(2)
  if (!wrapper || !mode) throw new Error("Expected staged wrapper and compilation mode")
  await compileWindowsBun(wrapper, mode, worker)
}
