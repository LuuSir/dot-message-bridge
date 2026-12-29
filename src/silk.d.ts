declare module "*.generated/silk.mjs" {
  export const decode: typeof encode;
  export function encode(
    data: Uint8Array,
    sampleRate: number,
  ): Promise<{ data: Uint8Array; duration: number }>;
}
