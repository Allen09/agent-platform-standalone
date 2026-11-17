// 第三方无类型声明的模块（mammoth 未随包提供 .d.ts）

declare module 'mammoth' {
  export interface MammothMessage {
    type: string;
    message: string;
  }
  export interface MammothResult {
    value: string;
    messages: MammothMessage[];
  }
  export function extractRawText(input: { path?: string; buffer?: Buffer }): Promise<MammothResult>;
}
