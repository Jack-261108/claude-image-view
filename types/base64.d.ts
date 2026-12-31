// Claude Code 提供原生 Base64 方法，插件校验使用的 ES2023 类型库尚未声明它们。
interface Uint8ArrayConstructor {
  fromBase64(input: string): Uint8Array<ArrayBuffer>
}

interface Uint8Array {
  toBase64(): string
}
