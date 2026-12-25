/** 环岛放不下，或者别的东西想占环岛的格子时，写给玩家看的原因。 */

import type { RoundaboutSiteReason } from '@city-link/sim';

/** 路、铁路、设施和站不能占环岛的格子。 */
export const ROUNDABOUT_ERROR_LABEL = '此处是环岛，先换成红绿灯';

export const ROUNDABOUT_SITE_LABELS: Readonly<Record<RoundaboutSiteReason, string>> = {
  NEAR_MAP_EDGE: '靠近城市边缘，放不下',
  NOT_FLAT: '旁边有坡，放不下',
  HAS_WATER: '旁边有水，放不下',
  HAS_OTHER_ROAD: '旁边有别的路，放不下',
  HAS_RAIL: '旁边有铁路，放不下',
  HAS_PUBLIC_BUILDING: '旁边有公共建筑，放不下',
  OVERLAPS_ROUNDABOUT: '旁边有别的环岛，放不下',
  JUNCTIONS_TOO_CLOSE: '两个路口太近，放不下',
  OFF_TILE_CENTER: '路口不在格子中间，放不下',
};
