// Adapt silk-wasm 3.7.1 (MIT, idranme) to the Workers runtime. Import the
// compiled module and supply static Embind wrappers for its two signatures.
// No downloaded code, runtime compilation or modifications to node_modules.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";

const dir = "node_modules/silk-wasm/";
let glue = readFileSync(dir + "lib/index.mjs", "utf8");
function replace(pattern, replacement) {
  if (!glue.includes(pattern)) throw Error("Unexpected silk-wasm version");
  glue = glue.replaceAll(pattern, replacement);
}
replace('t=typeof process=="object"', "t=false");
replace(
  "silk_default()",
  "silk_default({instantiateWasm(imports,done){done(new WebAssembly.Instance(wasm, imports),wasm)}})",
);
replace("new Function(...yb,zb)(...z)", "bindSilk(...z)");
replace("new Function(...h,e+`};\n`)(...l)", "bindOutput(...l)");
if (glue.includes("new Function(")) throw Error("Unexpected Embind wrapper");
const prelude = `
import wasm from 'silk-wasm/lib/silk.wasm';
function bindSilk(name, error, invoke, fn, cleanup, ret, self, data, rate, cb, free) {
  return (input, sampleRate, output) => {
    const buf = data.toWireType(null, input)
    try {
      return ret.fromWireType(invoke(fn, buf, rate.toWireType(null, sampleRate), cb.toWireType(null, output)))
    } finally { free(buf) }
  }
}
function bindOutput(ret, arg, finish) {
  return (obj, func, destructors, args) =>
    finish(ret, destructors, func.call(obj, arg.readValueFromPointer(args)))
}
`;
mkdirSync(".generated", { recursive: true });
const license = readFileSync(dir + "LICENSE", "utf8");
writeFileSync(
  ".generated/silk.mjs",
  "/*! " + license + " */\n" + prelude + glue,
);
