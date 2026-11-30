/**
 * 项目相关链接（纯静态配置，不发网络请求；点击才会在新标签页打开）
 * - SPONSOR_LINKS: 可选自愿支持链接（url 为空则不显示；labelKey 走本地化文案，region 决定排序优先级）
 * - PROJECT_URL: 项目主页
 * - SUPPORT_URL: 问题反馈/支持页
 */
export const SPONSOR_LINKS = [
  {
    url: 'https://ifdian.net/a/fbread',
    label: '爱发电',
    labelKey: 'sponsorAifadian', // 英文界面显示为 Aifadian (China)，避免看不懂
    region: 'cn',
  },
  {
    url: 'https://ko-fi.com/fbread',
    label: 'Ko-fi',
    region: 'global',
  },
  // GitHub Sponsors 需要 Stripe 收款（不支持中国大陆银行账户），暂不开通；
  // 以后若开通，加一行 { url: 'https://github.com/sponsors/<用户名>', label: 'GitHub Sponsors', region: 'global' } 即可
];
export const PROJECT_URL = 'https://github.com/wstszx/chrome-local-translate';
export const SUPPORT_URL = 'https://github.com/wstszx/chrome-local-translate/issues';

/**
 * 按界面语言排序：中文界面优先国内渠道（爱发电），其他语言优先 Ko-fi。
 * 返回新数组，不改 SPONSOR_LINKS 本身。
 */
export function orderedSponsorLinks(uiLang = '') {
  const zh = /^zh\b|^zh[-_]/i.test(String(uiLang || ''));
  return SPONSOR_LINKS.filter((item) => item && item.url).slice().sort((a, b) => {
    const aCn = a.region === 'cn' ? 0 : 1;
    const bCn = b.region === 'cn' ? 0 : 1;
    return zh ? aCn - bCn : bCn - aCn;
  });
}