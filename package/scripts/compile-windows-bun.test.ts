import { expect, test } from "bun:test"
import { compileArgs } from "./compile-windows-bun"

test("Windows Bun compilation contracts", () => {
  expect(compileArgs("compile")).toEqual(["build", "--compile"])
  expect(compileArgs("compile-trim")).toEqual(["build", "--compile", "--trim"])
  expect(compileArgs("aot")).toEqual(["compile", "--aot-allow-code-from-disk"])
  expect(compileArgs("aot-trim")).toEqual(["compile", "--aot-allow-code-from-disk", "--trim"])
  expect(compileArgs("aot-file")).toEqual(["compile", "--aot-allow-code-from-disk", "--no-compile-runtime"])
  expect(() => compileArgs("aot-file-trim")).toThrow()
  expect(() => compileArgs("--help")).toThrow()
})
