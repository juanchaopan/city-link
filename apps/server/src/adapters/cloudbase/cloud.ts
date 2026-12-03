import cloud from 'wx-server-sdk';

// 官方写法就是传这个常量，但 SDK 的类型声明没有收录它的 symbol 类型。
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV as unknown as string });

export { cloud };
