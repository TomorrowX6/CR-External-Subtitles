// 字幕源配置。API 密钥不写入代码：在扩展设置页填写，存于 chrome.storage.local。
export const CONFIG = {
  API_BASE: 'https://api.opensubtitles.com/api/v1',
  APP_UA: 'CrunchyrollZhSubs v1.2.0',
  // 按顺序尝试：api.assrt.net 部分网络遭 SNI 拦截时自动降级到备用域名
  ASSRT_BASES: ['https://api.assrt.net/v1', 'http://api.makedie.me/v1'],
  ASSRT_RATE_PER_MIN: 5,
  ANILIST_URL: 'https://graphql.anilist.co',
  DEFAULT_LANGS: ['zh-cn', 'zh-tw', 'ze'],
  SUB_CACHE_MAX: 40
};
