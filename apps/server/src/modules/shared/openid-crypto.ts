/** 订阅通知 openid 密文加解密端口（云端使用 AES-256-GCM，内存后端使用浏览器兼容实现）。 */
export interface OpenidCipher {
  encrypt(openid: string): string;
  decrypt(cipherText: string): string | null;
}
