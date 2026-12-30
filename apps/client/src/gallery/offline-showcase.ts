/** 离线回来效果页场景（B2、B2a、B2b、B2c、B2d、B2e、B2f）。 */

import type { OfflineClaimSummary } from '@city-link/protocol';
import type { Container } from 'pixi.js';
import {
  buildOfflineCardViewModel,
  type OfflineCardTitleKind,
  type OfflineCardViewModel,
} from '../game/offline-card-model';
import type { AdTouchpointViewState } from '../game/rewarded-ad-controller';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { createEconomyShowcaseContext } from './economy-showcase';
import { GALLERY_FIXED_TIME } from './fixtures';

export const OFFLINE_GALLERY_SCREENS = ['B2', 'B2a', 'B2b', 'B2c', 'B2d', 'B2e', 'B2f'] as const;

export type OfflineGalleryScreenId = (typeof OFFLINE_GALLERY_SCREENS)[number];

const MINUTE_MS = 60_000;
const SHOWCASE_CITY_MONEY_FEN = 4_820_300;
const B2A_PROGRESS_PERCENT = 62;
const B2F_FLIGHT_PROGRESS = 0.5;
const B2F_NET_AMOUNT_FEN = 294_000;
const B2F_FLASH_BUILDING_IDS: readonly number[] = [3101, 3102, 3201, 3301];

const VIDEO_DOUBLE_TP: AdTouchpointViewState = {
  purpose: 'double_offline',
  mode: 'video',
  busy: false,
};

const VIDEO_EXTEND_TP: AdTouchpointViewState = {
  purpose: 'extend_offline',
  mode: 'video',
  busy: false,
};

const FREE_DOUBLE_TP: AdTouchpointViewState = {
  purpose: 'double_offline',
  mode: 'free_claim',
  busy: false,
  remaining: 2,
  limit: 2,
};

const EXHAUSTED_EXTEND_TP: AdTouchpointViewState = {
  purpose: 'extend_offline',
  mode: 'disabled',
  busy: false,
  remaining: 0,
  limit: 2,
  disabledReason: 'limit_reached',
};

function makeShowcaseClaim(
  id: string,
  awayMinutes: number,
  amounts: {
    readonly taxTotal: number;
    readonly maintenance: number;
    readonly tollsShown: number;
    readonly doubled?: boolean;
  },
): OfflineClaimSummary {
  const resTax = Math.round(amounts.taxTotal * 0.45);
  const comTax = Math.round(amounts.taxTotal * 0.28);
  const indTax = Math.round(amounts.taxTotal * 0.22);
  const agrTax = amounts.taxTotal - resTax - comTax - indTax;
  return {
    id,
    fromTime: GALLERY_FIXED_TIME - awayMinutes * MINUTE_MS,
    toTime: GALLERY_FIXED_TIME,
    capHours: 480,
    taxByClass: {
      residential: resTax,
      commercial: comTax,
      industrial: indTax,
      agricultural: agrTax,
    },
    maintenance: amounts.maintenance,
    tollsShown: amounts.tollsShown,
    doubled: Boolean(amounts.doubled),
    extended: false,
    extraHours: 0,
  };
}

function buildShowcaseCardVm(
  screenId: Exclude<OfflineGalleryScreenId, 'B2a' | 'B2f'>,
): OfflineCardViewModel {
  let claim: OfflineClaimSummary;
  let titleKind: OfflineCardTitleKind = 'away';
  let doubleTouchpoint = VIDEO_DOUBLE_TP;
  let extendTouchpoint = VIDEO_EXTEND_TP;

  if (screenId === 'B2b') {
    claim = makeShowcaseClaim('gallery-b2b', 192, {
      taxTotal: 128_000,
      maintenance: 41_000,
      tollsShown: 0,
    });
  } else if (screenId === 'B2e') {
    titleKind = 'network_recovered';
    claim = makeShowcaseClaim('gallery-b2e', 20, {
      taxTotal: 15_200,
      maintenance: 4_700,
      tollsShown: 0,
    });
  } else {
    claim = makeShowcaseClaim(`gallery-${screenId.toLowerCase()}`, 570, {
      taxTotal: 364_000,
      maintenance: 112_000,
      tollsShown: 42_000,
      doubled: screenId === 'B2c',
    });
    if (screenId === 'B2d') {
      doubleTouchpoint = FREE_DOUBLE_TP;
      extendTouchpoint = EXHAUSTED_EXTEND_TP;
    }
  }

  return buildOfflineCardViewModel({
    claim,
    titleKind,
    doubleTouchpoint,
    extendTouchpoint,
    doublePurposeEnabled: true,
    extendPurposeEnabled: true,
    confirmingAction: null,
    shakeFeedback: null,
  });
}

function buildB2aCatchUpScene(metrics: UiLayoutMetrics): Container {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: SHOWCASE_CITY_MONEY_FEN,
    withCityHall: true,
    ledgerMode: 'positive',
    pendingMailCount: 3,
    hasNewBuildCards: true,
    cityInteractionLocked: true,
  });
  const screen = ctx.mount();
  screen.setOfflineCatchUpPreview(B2A_PROGRESS_PERCENT);
  return screen.view;
}

function buildB2fCollectFxScene(metrics: UiLayoutMetrics): Container {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: SHOWCASE_CITY_MONEY_FEN,
    withCityHall: true,
    ledgerMode: 'positive',
    pendingMailCount: 3,
    hasNewBuildCards: true,
  });
  ctx.session.triggerStarUpgradeFlashes(B2F_FLASH_BUILDING_IDS, GALLERY_FIXED_TIME);
  const screen = ctx.mount();
  screen.setOfflineCollectFxPreview({
    netAmount: B2F_NET_AMOUNT_FEN,
    progress01: B2F_FLIGHT_PROGRESS,
    shouldFlyCoins: true,
    flashBuildingIds: B2F_FLASH_BUILDING_IDS,
  });
  return screen.view;
}

function buildCardScene(
  metrics: UiLayoutMetrics,
  screenId: Exclude<OfflineGalleryScreenId, 'B2a' | 'B2f'>,
): Container {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: SHOWCASE_CITY_MONEY_FEN,
    withCityHall: true,
    ledgerMode: 'positive',
    pendingMailCount: 3,
  });
  const screen = ctx.mount();
  screen.setOfflineCardPreview(buildShowcaseCardVm(screenId));
  return screen.view;
}

/** 构造离线回来七张效果页场景（B2、B2a–B2f）。 */
export function buildOfflineGalleryShowcase(
  screenId: OfflineGalleryScreenId,
  metrics: UiLayoutMetrics,
): Container {
  const view =
    screenId === 'B2a'
      ? buildB2aCatchUpScene(metrics)
      : screenId === 'B2f'
        ? buildB2fCollectFxScene(metrics)
        : buildCardScene(metrics, screenId);
  view.label = `gallery-screen-${screenId}`;
  return view;
}
