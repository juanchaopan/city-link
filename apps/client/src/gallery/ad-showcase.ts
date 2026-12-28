/** 激励视频与广告不可用直接领取效果页场景（B6a、B6b/B6b-exhausted/B6b-loading、A1b-free/A1b-exhausted）。 */

import type { AdRuntime } from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Container } from 'pixi.js';
import {
  type AdClient,
  createRewardedAdController,
  type RewardedAdController,
} from '../game/rewarded-ad-controller';
import { createPreviewScreen } from '../ui/screens/preview-screen';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { createEconomyShowcaseContext } from './economy-showcase';
import { buildGalleryState, GALLERY_FIXED_TIME } from './fixtures';

export const AD_GALLERY_SCREENS = [
  'B6a',
  'B6b',
  'B6b-exhausted',
  'B6b-loading',
  'A1b-free',
  'A1b-exhausted',
] as const;

export type AdGalleryScreenId = (typeof AD_GALLERY_SCREENS)[number];

const SHOWCASE_AD_MONEY_FEN = 360_000;
const SHOWCASE_CITY_MONEY_FEN = 4_820_300;
const SHOWCASE_B6A_PROGRESS = 0.55;

const DEFAULT_AD_LIMITS: Readonly<Record<string, number>> = {
  video_money: 5,
  speed_up_construction: 5,
  reroll_slot: 3,
  double_offline: 2,
  extend_offline: 2,
  double_level_reward: 2,
};

function createNeverResolvingAdClient(): AdClient {
  const pending = <T>() => new Promise<T>(() => undefined);
  return {
    adBegin: () => pending(),
    adComplete: () => pending(),
    adFreeClaim: () => pending(),
    adStatus: () => pending(),
  };
}

function createShowcaseAdController(options: {
  readonly videoAvailable: boolean;
  readonly remainingPatch?: Readonly<Record<string, number>>;
  readonly videoMoneyAmount?: number;
}): RewardedAdController {
  const initialAdRuntime: AdRuntime = {
    adMode: 'fallback',
    freeGrantEnabled: true,
    freeGrantRemaining: { ...DEFAULT_AD_LIMITS, ...options.remainingPatch },
    freeGrantLimits: { ...DEFAULT_AD_LIMITS },
    ...(options.videoMoneyAmount !== undefined
      ? { videoMoneyAmount: options.videoMoneyAmount }
      : {}),
    disabledPurposes: [],
  };
  return createRewardedAdController({
    client: createNeverResolvingAdClient(),
    adPort: {
      isRewardedVideoAdConfigured: () => options.videoAvailable,
      showRewardedVideoAd: () =>
        Promise.resolve({ status: 'unavailable', reason: 'no_unit_id' as const }),
    },
    getPlayerId: () => 'p_gallery',
    now: () => GALLERY_FIXED_TIME,
    initialAdRuntime,
  });
}

function buildB6aPendingMoneyScene(metrics: UiLayoutMetrics): Container {
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: SHOWCASE_CITY_MONEY_FEN,
    withCityHall: true,
    ledgerMode: 'positive',
  });
  const screen = ctx.mount();
  screen.setAdPendingPreview({
    amount: SHOWCASE_AD_MONEY_FEN,
    progress01: SHOWCASE_B6A_PROGRESS,
  });
  return screen.view;
}

function buildB6bDirectClaimScene(
  metrics: UiLayoutMetrics,
  variant: 'available' | 'exhausted' | 'loading',
): Container {
  const remaining = variant === 'exhausted' ? 0 : 2;
  const adController = createShowcaseAdController({
    videoAvailable: false,
    remainingPatch: { video_money: remaining },
    videoMoneyAmount: SHOWCASE_AD_MONEY_FEN,
  });
  if (variant === 'loading') {
    void adController.trigger({
      purpose: 'video_money',
      cityId: 'city-demo-1',
      isOnline: true,
      cityLevel: 4,
    });
  }
  const ctx = createEconomyShowcaseContext({
    metrics,
    level: 4,
    money: SHOWCASE_CITY_MONEY_FEN,
    withCityHall: true,
    ledgerMode: 'positive',
    adController,
  });
  const screen = ctx.mount();
  screen.openEconomyCard();
  return screen.view;
}

function buildA1bAdUnavailableScene(
  metrics: UiLayoutMetrics,
  terrain: TerrainData,
  remaining: number,
): Container {
  const state = buildGalleryState('A1b', terrain);
  if (state.screen !== 'preview') throw new Error('预期构建 A1b 预览态');
  const adController = createShowcaseAdController({
    videoAvailable: false,
    remainingPatch: { reroll_slot: remaining },
  });
  const screen = createPreviewScreen(metrics, state, {
    onConfirmSlot: () => undefined,
    onSelectOffer: () => undefined,
    onRetryTerrain: () => undefined,
    onReturnToEndedCity: () => undefined,
    adController,
  });
  return screen.view;
}

/** 构造激励视频与广告不可用直接领取效果页场景。 */
export function buildAdGalleryShowcase(
  screenId: AdGalleryScreenId,
  metrics: UiLayoutMetrics,
  terrain: TerrainData,
): Container {
  const view =
    screenId === 'B6a'
      ? buildB6aPendingMoneyScene(metrics)
      : screenId === 'B6b'
        ? buildB6bDirectClaimScene(metrics, 'available')
        : screenId === 'B6b-exhausted'
          ? buildB6bDirectClaimScene(metrics, 'exhausted')
          : screenId === 'B6b-loading'
            ? buildB6bDirectClaimScene(metrics, 'loading')
            : screenId === 'A1b-free'
              ? buildA1bAdUnavailableScene(metrics, terrain, 2)
              : buildA1bAdUnavailableScene(metrics, terrain, 0);
  view.label = `gallery-screen-${screenId}`;
  return view;
}
