/** 城市名最大字素数。 */
export const MAX_CITY_NAME_LENGTH = 12;

/** 城市名裁剪后允许的最大 UTF-16 码元数，防止超长输入造成 O(N) 内存放大。 */
export const MAX_CITY_NAME_CODE_UNITS = 96;

/** 单个字素簇允许的最大 Unicode 码点数，防止 Zalgo 与超长 ZWJ 链折叠绕过长度限制。 */
export const MAX_GRAPHEME_CODE_POINTS = 16;

/** 降级默认名中保留的昵称前缀最大字素数（加上“的城市”共 12 字）。 */
const FALLBACK_NICKNAME_MAX_GRAPHEMES = 9;

const ZWJ_CODE_POINT = 0x200d;
const CR_CODE_POINT = 0x000d;
const LF_CODE_POINT = 0x000a;
const RI_START = 0x1f1e6;
const RI_END = 0x1f1ff;

type CodePointRange = readonly [start: number, end: number];

/** 附着在前一个基字符上的扩展码点区间（组合符号、变体选择符、肤色修饰符、旗帜标签）。 */
const EXTEND_RANGES: readonly CodePointRange[] = [
  [0x0300, 0x036f],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f],
  [0xfe20, 0xfe2f],
  [0x1f3fb, 0x1f3ff],
  [0xe0020, 0xe007f],
  [0xe0100, 0xe01ef],
];

/** 可通过 ZWJ 组合成单个表情的象形/表情码点区间。 */
const PICTOGRAPHIC_RANGES: readonly CodePointRange[] = [
  [0x203c, 0x203c],
  [0x2049, 0x2049],
  [0x2122, 0x2122],
  [0x2139, 0x2139],
  [0x2194, 0x2199],
  [0x21a9, 0x21aa],
  [0x231a, 0x23ff],
  [0x24c2, 0x24c2],
  [0x25aa, 0x27bf],
  [0x2934, 0x2935],
  [0x2b05, 0x2b55],
  [0x3030, 0x3030],
  [0x303d, 0x303d],
  [0x3297, 0x3297],
  [0x3299, 0x3299],
  [0x1f000, 0x1faff],
];

export type CityNameInvalidReason = 'empty' | 'control_char' | 'too_long';

export type CityNameValidationResult =
  | { readonly ok: true; readonly normalized: string; readonly length: number }
  | { readonly ok: false; readonly reason: CityNameInvalidReason; readonly length: number };

export interface FallbackCityNameInput {
  readonly playerId: string;
  readonly approvedNickname?: string | null;
}

export interface SystemAvatar {
  readonly id: number;
  readonly key: string;
  readonly name: string;
}

/** 12 种系统动物头像，编号与设计文档一一对应。 */
export const SYSTEM_AVATARS: readonly SystemAvatar[] = [
  { id: 1, key: 'koala', name: '考拉' },
  { id: 2, key: 'otter', name: '水獭' },
  { id: 3, key: 'shiba', name: '柴犬' },
  { id: 4, key: 'penguin', name: '企鹅' },
  { id: 5, key: 'panda', name: '熊猫' },
  { id: 6, key: 'fox', name: '狐狸' },
  { id: 7, key: 'rabbit', name: '兔子' },
  { id: 8, key: 'squirrel', name: '松鼠' },
  { id: 9, key: 'raccoon', name: '浣熊' },
  { id: 10, key: 'seal', name: '海豹' },
  { id: 11, key: 'deer', name: '鹿' },
  { id: 12, key: 'whale', name: '鲸鱼' },
];

/** A2 骰子随机城市名表（共 32 个）。 */
export const RANDOM_CITY_NAMES: readonly string[] = [
  '青川市',
  '临江城',
  '望海镇',
  '云溪市',
  '白鹭湾',
  '星澜港',
  '松风城',
  '翠峰市',
  '明月湾',
  '晴川镇',
  '碧水城',
  '金穗市',
  '安澜港',
  '朝霞城',
  '竹溪镇',
  '清河市',
  '苍梧城',
  '澜沧湾',
  '翠微镇',
  '东篱市',
  '景明城',
  '烟雨湾',
  '鹤鸣市',
  '嘉木城',
  '灵秀镇',
  '南屏市',
  '瑞云城',
  '栖霞湾',
  '芳草镇',
  '长乐市',
  '和风城',
  '远山镇',
];

function inRanges(cp: number, ranges: readonly CodePointRange[]): boolean {
  for (const [start, end] of ranges) {
    if (cp >= start && cp <= end) return true;
  }
  return false;
}

function codePointAtIndex(chars: readonly string[], index: number): number {
  const ch = chars[index];
  return ch === undefined ? -1 : (ch.codePointAt(0) ?? -1);
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= RI_START && cp <= RI_END;
}

function isExtend(cp: number): boolean {
  return inRanges(cp, EXTEND_RANGES);
}

function isPictographic(cp: number): boolean {
  return inRanges(cp, PICTOGRAPHIC_RANGES);
}

function isAsciiControl(cp: number): boolean {
  return (cp >= 0x0000 && cp <= 0x001f) || cp === 0x007f;
}

function hasAsciiControl(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isAsciiControl(cp)) return true;
  }
  return false;
}

interface ClusterScanResult {
  readonly end: number;
  readonly exceededLimit: boolean;
}

function consumeExtends(chars: readonly string[], start: number, limit: number): number {
  let cursor = start;
  while (cursor < limit && isExtend(codePointAtIndex(chars, cursor))) {
    cursor += 1;
  }
  return cursor;
}

function hasTrailingExtend(chars: readonly string[], cursor: number, limit: number): boolean {
  return cursor === limit && isExtend(codePointAtIndex(chars, cursor));
}

function consumeRegionalIndicator(
  chars: readonly string[],
  start: number,
  limit: number,
): ClusterScanResult {
  let cursor = start;
  if (cursor < limit && isRegionalIndicator(codePointAtIndex(chars, cursor))) {
    cursor += 1;
  }
  cursor = consumeExtends(chars, cursor, limit);
  return { end: cursor, exceededLimit: hasTrailingExtend(chars, cursor, limit) };
}

function consumePictographicTail(
  chars: readonly string[],
  start: number,
  limit: number,
): ClusterScanResult {
  let cursor = start;
  while (
    codePointAtIndex(chars, cursor) === ZWJ_CODE_POINT &&
    isPictographic(codePointAtIndex(chars, cursor + 1))
  ) {
    if (cursor + 2 > limit) {
      return { end: cursor, exceededLimit: true };
    }
    cursor = consumeExtends(chars, cursor + 2, limit);
    if (hasTrailingExtend(chars, cursor, limit)) {
      return { end: cursor, exceededLimit: true };
    }
  }
  return { end: cursor, exceededLimit: false };
}

function consumeCluster(chars: readonly string[], start: number): ClusterScanResult {
  const limit = Math.min(chars.length, start + MAX_GRAPHEME_CODE_POINTS);
  const first = codePointAtIndex(chars, start);
  let cursor = start + 1;

  if (first === CR_CODE_POINT && codePointAtIndex(chars, cursor) === LF_CODE_POINT) {
    return { end: cursor + 1, exceededLimit: false };
  }

  if (isRegionalIndicator(first)) {
    return consumeRegionalIndicator(chars, cursor, limit);
  }

  cursor = consumeExtends(chars, cursor, limit);
  if (hasTrailingExtend(chars, cursor, limit)) {
    return { end: cursor, exceededLimit: true };
  }
  if (!isPictographic(first)) {
    return { end: cursor, exceededLimit: false };
  }
  return consumePictographicTail(chars, cursor, limit);
}

/**
 * 纯 TS 字素聚类切分，不依赖 Intl.Segmenter，两端与旧版微信基础库结果一致。
 * 正确处理代理对、变体选择符、组合附加符号、肤色修饰符、ZWJ 表情、国旗对与键帽序列，
 * 并将单字素簇长度限制在 MAX_GRAPHEME_CODE_POINTS 个码点以内。
 */
export function splitGraphemes(text: string): string[] {
  if (text.length === 0) return [];
  const chars = Array.from(text);
  const clusters: string[] = [];
  let index = 0;

  while (index < chars.length) {
    const { end } = consumeCluster(chars, index);
    clusters.push(chars.slice(index, end).join(''));
    index = end;
  }
  return clusters;
}

/** 计算字符串的字素数（表情含组合表情按 1 个字计）。 */
export function countGraphemes(text: string): number {
  return splitGraphemes(text).length;
}

function scanCityNameGraphemes(text: string): { length: number; tooLong: boolean } {
  const chars = Array.from(text);
  let index = 0;
  let count = 0;

  while (index < chars.length) {
    const { end, exceededLimit } = consumeCluster(chars, index);
    if (exceededLimit) {
      return { length: Math.max(count + 1, MAX_CITY_NAME_LENGTH + 1), tooLong: true };
    }
    count += 1;
    if (count > MAX_CITY_NAME_LENGTH) {
      return { length: count, tooLong: true };
    }
    index = end;
  }
  return { length: count, tooLong: false };
}

/** 校验城市名：裁剪首尾空白，拒绝空名、超长码元、超长单字素簇、ASCII 控制字符与超过 12 个字素的名称。 */
export function validateCityName(raw: string): CityNameValidationResult {
  const normalized = raw.trim();
  if (normalized.length === 0) {
    return { ok: false, reason: 'empty', length: 0 };
  }
  if (normalized.length > MAX_CITY_NAME_CODE_UNITS) {
    return { ok: false, reason: 'too_long', length: MAX_CITY_NAME_LENGTH + 1 };
  }

  const { length, tooLong } = scanCityNameGraphemes(normalized);
  if (hasAsciiControl(normalized)) {
    return { ok: false, reason: 'control_char', length };
  }
  if (tooLong) {
    return { ok: false, reason: 'too_long', length };
  }
  return { ok: true, normalized, length };
}

/** FNV-1a 32 位确定性字符串哈希，用于默认名编号与默认头像分配。 */
function hashString32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * 内容安全服务不可用时的降级城市名：
 * - 老玩家已有过审昵称：截断至最多 9 字素 + “的城市”；
 * - 新玩家无过审昵称：按 playerId 32 位哈希确定性生成“规划师<1000..9999>的城市”。
 */
export function buildFallbackCityName({
  playerId,
  approvedNickname,
}: FallbackCityNameInput): string {
  const nickname = approvedNickname?.trim() ?? '';
  if (nickname.length > 0 && !hasAsciiControl(nickname)) {
    const prefix = splitGraphemes(nickname).slice(0, FALLBACK_NICKNAME_MAX_GRAPHEMES).join('');
    return `${prefix}的城市`;
  }
  const code = 1000 + (hashString32(playerId) % 9000);
  return `规划师${String(code)}的城市`;
}

/** 按 playerId 确定性映射初始系统动物头像 ID（1..12）。 */
export function pickDefaultAvatarId(playerId: string): number {
  return (hashString32(playerId) % SYSTEM_AVATARS.length) + 1;
}

const DEFAULT_SYSTEM_AVATAR: SystemAvatar = { id: 1, key: 'koala', name: '考拉' };

/** 按头像编号（1..12）查找系统动物头像，越界时安全回退到 1 号头像（考拉）。 */
export function getSystemAvatarById(avatarId: number): SystemAvatar {
  if (Number.isInteger(avatarId) && avatarId >= 1 && avatarId <= SYSTEM_AVATARS.length) {
    return SYSTEM_AVATARS[avatarId - 1] ?? DEFAULT_SYSTEM_AVATAR;
  }
  return DEFAULT_SYSTEM_AVATAR;
}

/** 城市名被判违规后的默认展示名：<头像动物名>的城市（如“考拉的城市”）。 */
export function buildViolatedCityDisplayName(avatarId: number): string {
  return `${getSystemAvatarById(avatarId).name}的城市`;
}

/** 玩家昵称被判违规后的默认展示名：<头像动物名>市长（如“考拉市长”）。 */
export function buildViolatedNicknameDisplayName(avatarId: number): string {
  return `${getSystemAvatarById(avatarId).name}市长`;
}
