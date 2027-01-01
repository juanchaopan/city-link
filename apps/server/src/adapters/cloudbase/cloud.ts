import cloud from 'wx-server-sdk';

// 官方写法就是传这个常量，但 SDK 的类型声明没有收录它的 symbol 类型。
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV as unknown as string });

/** 云存储 getTempFileURL 单条返回项。 */
export interface CloudTempFileUrlResultItem {
  fileID?: string;
  tempFileURL?: string;
  status?: number;
  errMsg?: string;
}

/** 云存储 getTempFileURL 响应载荷。 */
export interface CloudTempFileUrlResponse {
  fileList?: readonly CloudTempFileUrlResultItem[];
}

/** 云存储基础文件操作 API（补齐 getTempFileURL 类型声明）。 */
export interface CloudStorageFileApi {
  uploadFile(options: { cloudPath: string; fileContent: Buffer }): Promise<{ fileID: string }>;
  downloadFile(options: { fileID: string }): Promise<{ fileContent?: Buffer }>;
  deleteFile(options: { fileList: string[] }): Promise<unknown>;
  getTempFileURL(options: { fileList: string[] }): Promise<CloudTempFileUrlResponse>;
}

export { cloud };
